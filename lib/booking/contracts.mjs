/**
 * Contract service (spec 3.5, 3.6): booking a quote, claiming, lapsing, cancelling, direct transfer to a named account,
 * and a fixed-price buyer default. Each transition runs in one transaction through contract-core, is idempotent and is
 * recorded, emitted and audited there. Time is always passed in by the caller. Nothing here pays anyone from a market
 * price, and there is no buyback.
 */
import { all, get, insert, newId, update } from '../db.mjs';
import { notFound } from '../validate.mjs';
import { toMicro } from '../money.mjs';
import { reserve, release } from '../provider-api/capacity.mjs';
import { getQuote, assertQuoteLive, assertRateUnmoved } from './quotes.mjs';
import { LIFECYCLE_PARAMS } from './config.mjs';
import { feePlanFor } from './fee-plans.mjs';
import { advanceAmount, advanceFraction, cancellationRefund, platformShare, refundFraction, tierFraction, transferSplit } from './money-flows.mjs';
import { assertActor, cleanDeliveries, fail, invalidState, loadContract, msOf, payoutHook, runCreation, runTransition, terminalMoves } from './contract-core.mjs';

const DAY_MS = 24 * 3600 * 1000;

const capacityOf = (c, gpus) => ({ supplierId: c.supplier_id, gpuModel: c.gpu_model, region: c.region, windowStart: c.window_start, windowEnd: c.window_end, gpus });

function account(db, id, what) {
  if (!get(db, 'SELECT 1 AS x FROM accounts WHERE id = ?', id)) throw notFound(`No ${what} account with that id.`);
  return id;
}

function checkSchedule(schedule) {
  const ok = Array.isArray(schedule) && schedule.length > 0 && schedule.every(row => Number.isInteger(row?.min_days_before_claim_by) && row.min_days_before_claim_by >= 0
    && typeof row.refund_fraction === 'number' && row.refund_fraction >= 0 && row.refund_fraction <= 1);
  if (!ok) throw fail(400, 'INVALID_REQUEST', 'A cancellation schedule is a list of { min_days_before_claim_by, refund_fraction } rows.');
  return schedule;
}

/** The contract row a quote books into, with the supplier's fee plan and advance tier applied. */
function contractRow(db, quote, input, { buyerId, gpusPerNode, minAvailability }) {
  const cap = quote.kind === 'cap';
  const increment = cap ? input.claim_increment_gpus ?? 1 : 1;
  if (quote.count % increment !== 0) throw fail(422, 'CLAIM_QUANTITY_INVALID', `GPUs must be a multiple of the claim increment (${increment}).`);
  const schedule = cap ? checkSchedule(input.cancellation_schedule ?? LIFECYCLE_PARAMS.cancellation_schedule.value) : [];
  const plan = cap ? feePlanFor(db, quote.supplierId) : { plan: 'take_rate', bps: null };
  const fee = cap ? quote.fee.totalMicro : 0;
  const capRate = cap ? toMicro(input.cap_rate) : null;
  const platform = cap ? platformShare(fee, { ...plan, notionalMicro: capRate * quote.gpuHours }) : 0;
  const fraction = cap ? advanceFraction(tierFraction(cleanDeliveries(db, quote.supplierId)), schedule) : 0;
  return {
    id: newId('ct'), kind: quote.kind, status: 'booked', supplier_id: quote.supplierId, buyer_id: buyerId, holder_id: buyerId,
    gpu_model: quote.gpu, gpus: quote.count, gpus_per_node: gpusPerNode ?? increment, claim_increment_gpus: increment, region: quote.region,
    min_availability: minAvailability ?? LIFECYCLE_PARAMS.min_availability.value,
    window_start: quote.start, window_end: quote.end, claim_by: cap ? quote.claimBy : null, quantity_gpu_hours: quote.gpuHours,
    claimed_gpus: cap ? 0 : quote.count, cap_rate_micro: capRate, fixed_rate_micro: cap ? null : quote.output.fixed_rate_micro,
    reference_type: cap ? quote.referenceType : null, rate_feed_id: `feed:${quote.supplierId}:${quote.gpu}:${quote.region}`,
    fee_total_micro: fee, platform_fee_micro: platform, supplier_fee_micro: fee - platform, fee_plan: plan.plan, fee_plan_bps: plan.bps,
    deposit_micro: cap ? 0 : quote.depositMicro, advance_fraction: fraction,
    cancellation_schedule_json: JSON.stringify(schedule), make_whole_json: JSON.stringify({ rate_cap_multiple: LIFECYCLE_PARAMS.rate_cap_multiple.value }),
    quote_id: quote.id, model_id: quote.modelId, params_version: quote.paramsVersion,
  };
}

/**
 * quoted → booked. Re-checks the quote (QUOTE_EXPIRED, REQUOTE_REQUIRED), refuses floors (FLOOR_NOT_BOOKABLE), reserves
 * capacity for every day of the window, takes the fee (or a fixed price's deposit) into escrow and advances the supplier.
 * One contract per quote: booking the same quote again returns the first result.
 */
export function bookContract(db, { quoteId, buyerId, gpusPerNode = null, minAvailability = null }, { at, idempotencyKey = null }) {
  const quote = getQuote(db, quoteId);
  if (quote.kind === 'floor_indicative' || !quote.bookable) throw fail(422, 'FLOOR_NOT_BOOKABLE', 'A price floor is indicative only and cannot be booked. Ask for a quote request instead.');
  return runCreation(db, { type: 'contract.booked', key: idempotencyKey, at, existing: () => get(db, 'SELECT id FROM contracts WHERE quote_id = ?', quote.id)?.id }, when => {
    assertQuoteLive(quote, when);
    assertRateUnmoved(db, quote, when);
    account(db, buyerId, 'buyer');
    const input = JSON.parse(get(db, 'SELECT input_json FROM quotes WHERE id = ?', quote.id).input_json);
    const row = contractRow(db, quote, input, { buyerId, gpusPerNode, minAvailability });
    insert(db, 'contracts', row, when);
    reserve(db, capacityOf(row, row.gpus), when);
    const advance = advanceAmount(row.advance_fraction, row.supplier_fee_micro);
    const moves = row.kind === 'cap'
      ? [{ from: 'buyer', to: 'escrow_held', amount: row.fee_total_micro, fromParty: buyerId, memo: 'fee' },
        { from: 'escrow_held', to: 'supplier', amount: advance, toParty: row.supplier_id, memo: 'advance' }]
      : [{ from: 'buyer', to: 'escrow_held', amount: row.deposit_micro, fromParty: buyerId, memo: 'deposit' }];
    return {
      contract: row,
      step: { type: 'contract.booked', moves, webhooks: [{ type: 'contract.booked' }], emails: [{ template: 'contract_booked' }], extra: { advance_micro: advance }, summary: `Contract ${row.id} booked` },
    };
  });
}

/**
 * booked → claimed, by claim_by, for all of the GPUs or part of them in multiples of claim_increment_gpus. The unclaimed
 * part lapses: its capacity is released and its fee is kept.
 */
export function claimContract(db, contractId, { gpus, by = null }, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'contract.claimed', key: idempotencyKey, at }, (c, when) => {
    assertActor(by, c.holder_id, 'holder');
    if (c.kind !== 'cap' || c.status !== 'booked') throw invalidState(`A ${c.status} contract cannot be claimed.`);
    if (msOf(when) > msOf(c.claim_by)) throw fail(422, 'CLAIM_BY_INVALID', 'The claim-by time has passed.');
    if (!Number.isSafeInteger(gpus) || gpus < c.claim_increment_gpus || gpus > c.gpus || gpus % c.claim_increment_gpus !== 0) {
      throw fail(422, 'CLAIM_QUANTITY_INVALID', `Claim a multiple of ${c.claim_increment_gpus} GPUs, up to ${c.gpus}.`);
    }
    if (gpus < c.gpus) release(db, capacityOf(c, c.gpus - gpus), when);
    return { type: 'contract.claimed', to: 'claimed', fields: { claimed_gpus: gpus }, webhooks: [{ type: 'contract.claimed' }], emails: [{ template: 'contract_claimed' }], summary: `Contract ${c.id} claimed ${gpus} of ${c.gpus} GPUs` };
  });
}

/** Terminal fee split for a contract that ends before delivery (lapse or cancellation), with its capacity released. */
function endBeforeDelivery(db, c, when, refundsMicro) {
  release(db, capacityOf(c, c.gpus), when);
  return terminalMoves(db, c, { refundsMicro });
}

/** booked → lapsed once claim_by has passed with no claim. Capacity released; the fee is kept and split. */
export function lapseContract(db, contractId, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'contract.lapsed', key: idempotencyKey, at }, (c, when) => {
    if (c.kind !== 'cap' || c.status !== 'booked') throw invalidState(`A ${c.status} contract cannot lapse.`);
    if (msOf(when) <= msOf(c.claim_by)) throw invalidState('The claim-by time has not passed.');
    const { moves, payout } = endBeforeDelivery(db, c, when, 0);
    return { type: 'contract.lapsed', to: 'lapsed', moves, webhooks: [{ type: 'contract.lapsed' }, ...payoutHook(payout.toSupplier, 'lapsed')], emails: [{ template: 'contract_lapsed' }], summary: `Contract ${c.id} lapsed` };
  });
}

/** booked → cancelled by the holder before claim_by, refunded per the contract's schedule (zero by default). */
export function cancelContract(db, contractId, { by = null } = {}, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'contract.cancelled', key: idempotencyKey, at }, (c, when) => {
    assertActor(by, c.holder_id, 'holder');
    if (c.kind !== 'cap' || c.status !== 'booked') throw invalidState(`A ${c.status} ${c.kind === 'cap' ? 'cap' : 'fixed price'} cannot be cancelled.`);
    if (msOf(when) > msOf(c.claim_by)) throw invalidState('The claim-by time has passed.');
    const daysBefore = (msOf(c.claim_by) - msOf(when)) / DAY_MS;
    const refund = cancellationRefund(c.fee_total_micro, refundFraction(JSON.parse(c.cancellation_schedule_json), daysBefore));
    const { moves, payout } = endBeforeDelivery(db, c, when, refund);
    return {
      type: 'contract.cancelled', to: 'cancelled', moves, extra: { refund_micro: refund },
      webhooks: [{ type: 'contract.cancelled', data: { refund_micro: refund } }, ...payoutHook(payout.toSupplier, 'cancelled')],
      emails: [{ template: 'contract_cancelled', refundMicro: refund }], summary: `Contract ${c.id} cancelled`,
    };
  });
}

/** Fixed price: the buyer defaults before delivery. The deposit is forfeited to the supplier and capacity released. */
export function recordBuyerDefault(db, contractId, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'contract.defaulted', key: idempotencyKey, at }, (c, when) => {
    if (c.kind !== 'fixed' || c.status !== 'booked') throw invalidState('Only a booked fixed price can be defaulted.');
    release(db, capacityOf(c, c.gpus), when);
    const forfeit = { from: 'escrow_held', to: 'supplier', amount: c.deposit_micro, toParty: c.supplier_id, memo: 'deposit_forfeit' };
    return {
      type: 'contract.defaulted', to: 'cancelled', moves: [forfeit], extra: { forfeited_micro: c.deposit_micro },
      webhooks: [{ type: 'contract.cancelled', data: { reason: 'buyer_default' } }, ...payoutHook(c.deposit_micro, 'deposit_forfeit')],
      emails: [{ template: 'contract_cancelled', refundMicro: 0 }], summary: `Contract ${c.id} deposit forfeited on buyer default`,
    };
  });
}

/** The holder offers the contract to a named account at a price, before claim_by. Nothing moves until it accepts. */
export function offerTransfer(db, contractId, { toAccountId, priceMicro, by = null }, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'contract.transfer_offered', once: false, key: idempotencyKey, at }, (c, when) => {
    assertActor(by, c.holder_id, 'holder');
    if (c.kind !== 'cap' || c.status !== 'booked' || msOf(when) >= msOf(c.claim_by)) throw invalidState('A contract can be transferred only while booked and before claim-by.');
    if (!Number.isSafeInteger(priceMicro) || priceMicro < 0) throw fail(400, 'INVALID_REQUEST', 'The price must be whole micro-dollars, zero or more.');
    if (account(db, toAccountId, 'receiving') === c.holder_id) throw fail(400, 'INVALID_REQUEST', 'Name another account to transfer to.');
    const transfer = { id: newId('tr'), contract_id: c.id, from_holder_id: c.holder_id, to_account_id: toAccountId, price_micro: priceMicro, status: 'offered' };
    insert(db, 'transfers', transfer, when);
    return { type: 'contract.transfer_offered', extra: { transfer }, summary: `Contract ${c.id} offered to another account` };
  });
}

/**
 * The named account accepts and pays. The seller gets the price less resale_fee_rate, Dodona the rest; the holder
 * changes and the terms do not. The supplier is notified by contract.transferred.
 */
export function acceptTransfer(db, transferId, { by = null } = {}, { at, idempotencyKey = null }) {
  const transfer = get(db, 'SELECT * FROM transfers WHERE id = ?', transferId);
  if (!transfer) throw notFound('No transfer with that id.');
  const key = idempotencyKey ?? `transfer:${transfer.id}`;
  return runTransition(db, transfer.contract_id, { type: 'contract.transferred', once: false, key, at }, (c, when) => {
    assertActor(by, transfer.to_account_id, 'named account');
    const live = transfer.status === 'offered' && transfer.from_holder_id === c.holder_id;
    if (!live || c.status !== 'booked' || msOf(when) >= msOf(c.claim_by)) throw invalidState('This transfer can no longer be accepted.');
    const split = transferSplit(transfer.price_micro);
    update(db, 'transfers', { id: transfer.id }, { status: 'accepted', accepted_at: when }, when);
    const moves = [
      { from: 'buyer', to: 'escrow_held', amount: transfer.price_micro, fromParty: transfer.to_account_id, memo: 'transfer_price' },
      { from: 'escrow_held', to: 'buyer', amount: split.seller, toParty: transfer.from_holder_id, memo: 'transfer_proceeds' },
      { from: 'escrow_held', to: 'platform', amount: split.platform, memo: 'resale_fee' },
    ];
    return {
      type: 'contract.transferred', fields: { holder_id: transfer.to_account_id }, moves,
      extra: { transfer: { ...transfer, status: 'accepted', accepted_at: when }, seller_micro: split.seller, platform_micro: split.platform },
      webhooks: [{ type: 'contract.transferred', data: { transfer_id: transfer.id, from_holder_id: transfer.from_holder_id } }],
      summary: `Contract ${c.id} transferred to a named account`,
    };
  });
}

/** Contracts as stored, for jobs and views. */
export const contractsWhere = (db, sql, ...args) => all(db, `SELECT * FROM contracts WHERE ${sql} ORDER BY created_at, id`, ...args);
export { loadContract, cleanDeliveries };
