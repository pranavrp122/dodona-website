/**
 * Console orders: offers on the board, order creation from an offer or a custom quote, and the views the consoles read.
 * Paying an order books a contract from its stored quote (lib/payments.mjs); from then on its status, amounts and
 * statement come from the contract and its ledger. Price floors are indicative only and cannot be ordered.
 */
import { all, get, insert, newRef, parseJson } from './db.mjs';
import { PlatformError } from './validate.mjs';
import { quoteStandIn } from './booking/quotes.mjs';
import { contractView } from './booking/contract-core.mjs';
import { escrowSummary } from './booking/escrow.mjs';
import { cleanDeliveries } from './booking/contract-core.mjs';
import { pickNeocloud } from './neocloud.mjs';
import { CONSOLE_CONTRACT_SQL } from './booking/contract-core.mjs';
import * as v from './validate.mjs';
import { windowLabel } from '../dashboard-view.js';

export const KINDS = Object.freeze(['cap', 'floor', 'lock']);
/** Kinds a buyer can order; a floor is quoted as an indication only (D7). */
export const ORDERABLE_KINDS = Object.freeze(['cap', 'lock']);
/** The quote-service kind each order kind is priced as. A floor is priced as an indication. */
export const QUOTE_KIND = Object.freeze({ cap: 'cap', floor: 'floor_indicative', lock: 'fixed' });
/** An unpaid order, an unpaid order that expired, a transferred one, or the status of its contract. */
export const STATUSES = Object.freeze(['pending_payment', 'expired', 'booked', 'claimed', 'delivering', 'delivery_failed', 'settled', 'lapsed', 'cancelled', 'transferred']);
export const PAID_STATUSES = Object.freeze(['booked', 'claimed', 'delivering', 'delivery_failed', 'settled', 'lapsed']);
const HOUR_MS = 3600 * 1000;
const MIN_LEAD_MS = 48 * HOUR_MS;
const MAX_PENDING = 50;
const MAX_PAID = 200;
const REGIONS = ['US East', 'US West', 'Europe'];
const CONFIGS = ['SXM-IB', 'PCIe'];
const GPUS_PER_NODE = 8;
const dollars = micro => (micro == null ? null : micro / 1e6);

const neocloudName = (db, id) => get(db, 'SELECT name FROM neoclouds WHERE id = ?', id)?.name ?? null;
/** The most GPUs one account may hold on sample contracts at a time, so no visitor can take the sample board for itself. */
export const MAX_SAMPLE_GPUS_HELD = 256;
const OPEN_CONTRACTS = ['booked', 'claimed', 'delivering', 'delivery_failed'];

/** GPUs the account holds on open sample-console contracts. */
export const sampleGpusHeld = (db, accountId) => get(db, `SELECT COALESCE(SUM(CASE WHEN status = 'booked' THEN gpus ELSE claimed_gpus END), 0) AS n FROM contracts
  WHERE holder_id = ? AND status IN (${OPEN_CONTRACTS.map(() => '?').join(',')}) AND ${CONSOLE_CONTRACT_SQL}`, accountId, ...OPEN_CONTRACTS).n;

const soldTo = (db, offerId, accountId) => (accountId ? get(db, `SELECT COALESCE(SUM(count), 0) AS n FROM orders WHERE offer_id = ? AND account_id = ? AND status IN (${PAID_STATUSES.map(() => '?').join(',')})`, offerId, accountId, ...PAID_STATUSES).n : 0);

/**
 * GPUs a viewer can still take on an offer: its own limit less what this viewer bought on it, within the viewer's
 * sample allowance. Sample capacity tops up at booking, so one visitor's orders never empty the board for another.
 */
export const availableOn = (db, row, accountId = null) => Math.max(0, Math.min(row.max_gpus - soldTo(db, row.id, accountId), MAX_SAMPLE_GPUS_HELD - (accountId ? sampleGpusHeld(db, accountId) : 0)));

function checkAllowance(db, account, count) {
  const held = sampleGpusHeld(db, account.id);
  if (held + count > MAX_SAMPLE_GPUS_HELD) throw v.conflict(`A sample account can hold at most ${MAX_SAMPLE_GPUS_HELD} GPUs at a time and holds ${held}. Let some contracts end, or reset the account.`, 'sample_limit');
}

/** The deposit a fixed-price offer takes at booking, from its stored quote, in dollars per GPU (the quote is for 8 GPUs). */
function quoteFigures(db, quoteId) {
  const row = quoteId ? get(db, 'SELECT kind, output_json FROM quotes WHERE id = ?', quoteId) : null;
  const out = row ? parseJson(row.output_json, {}) : {};
  return { priceCapShare: row?.kind === 'cap' ? out.option_share ?? null : null, depositRate: row?.kind === 'fixed' && out.deposit_micro ? out.deposit_micro / (out.fixed_rate_micro * out.quantity_gpu_hours) : null };
}

export function offerView(db, row, accountId = null) {
  const { priceCapShare, depositRate } = quoteFigures(db, row.quote_id);
  const gpuHoursPerGpu = (Date.parse(row.end) - Date.parse(row.start)) / HOUR_MS;
  return {
    id: row.id, neocloud: { id: row.neocloud_id, name: neocloudName(db, row.neocloud_id) }, gpu: row.gpu, config: row.config, region: row.region,
    kind: row.kind, start: row.start, end: row.end, strike: row.strike, premiumPerGpuHour: row.premium_per_gpu_hour,
    breakEven: row.kind === 'cap' ? v.roundCents(row.strike + row.premium_per_gpu_hour) : row.kind === 'floor' ? v.roundCents(row.strike - row.premium_per_gpu_hour) : null,
    minGpus: row.min_gpus, maxGpus: row.max_gpus, availableGpus: availableOn(db, row, accountId), note: row.note, quoteId: row.quote_id ?? null,
    priceCapShare, indicative: row.kind === 'floor', bookable: row.kind !== 'floor',
    depositPerGpu: depositRate == null ? null : v.roundCents(depositRate * row.strike * gpuHoursPerGpu),
  };
}

/** Offers still open at the viewer's clock (start at least 48 hours ahead), filtered by gpu, region and kind. */
export function listOffers(db, { gpu, region, kind } = {}, viewerNowIso, accountId = null) {
  const earliest = new Date(Date.parse(viewerNowIso) + MIN_LEAD_MS).toISOString();
  return all(db, 'SELECT * FROM offers WHERE start >= ? ORDER BY start, gpu, id', earliest)
    .filter(row => (!gpu || row.gpu === gpu) && (!region || row.region === region) && (!kind || row.kind === kind))
    .map(row => offerView(db, row, accountId));
}

/**
 * An order's money terms from a stored quote, in dollars at the order boundary. A cap pays its fee at booking; a fixed
 * price pays its deposit (spec 3.3). `platformFee` is Dodona's share of the fee, taken only at a terminal state.
 */
export function termsFromQuote(kind, quote) {
  const fee = kind === 'cap' ? quote.fee : null;
  const premiumTotal = fee ? fee.totalMicro / 1e6 : 0;
  const deposit = kind === 'lock' ? (quote.depositMicro ?? 0) / 1e6 : 0;
  return {
    quote_id: quote.id, strike: quote.strike, premiumPerGpuHour: fee ? fee.perGpuHour : 0, premiumTotal, platformFee: fee ? fee.platformMicro / 1e6 : 0,
    payNow: kind === 'cap' ? premiumTotal : deposit, computeCostIfUsed: v.roundCents(quote.computeIfUsedMicro / 1e6), gpuHours: quote.gpuHours,
    breakEven: kind === 'cap' ? v.roundCents(quote.strike + fee.perGpuHour) : null,
  };
}

const floorRefused = () => new PlatformError(422, 'FLOOR_NOT_BOOKABLE', 'A price floor is indicative only and cannot be booked. Send a quote request instead.');

const quoteFor = (db, account, kind, request) =>
  quoteStandIn(db, { ...request, kind: QUOTE_KIND[kind] }, { at: account.demo_now, accountId: account.id });

function fromOffer(db, account, { offerId, count }) {
  const offer = typeof offerId === 'string' ? get(db, 'SELECT * FROM offers WHERE id = ?', offerId) : null;
  if (!offer) throw v.notFound('That offer does not exist.');
  if (offer.kind === 'floor') throw floorRefused();
  if (Date.parse(offer.start) < Date.parse(account.demo_now) + MIN_LEAD_MS) throw v.conflict('That offer has closed because its window starts within 48 hours.', 'offer_closed');
  v.number(count, 'GPU count', { min: offer.min_gpus, max: offer.max_gpus, integer: true });
  checkAllowance(db, account, count);
  if (count > availableOn(db, offer, account.id)) throw v.conflict(`Only ${availableOn(db, offer, account.id)} GPUs are left on this offer.`, 'no_capacity');
  const quote = quoteFor(db, account, offer.kind, {
    supplierId: offer.neocloud_id, gpuModel: offer.gpu, region: offer.region, gpus: count, windowStart: offer.start, windowEnd: offer.end,
    ...(offer.kind === 'cap' ? { capRate: offer.strike, claimIncrementGpus: GPUS_PER_NODE } : {}),
  });
  return { offer_id: offer.id, neocloud_id: offer.neocloud_id, gpu: offer.gpu, config: offer.config, region: offer.region, kind: offer.kind, count,
    start: offer.start, end: offer.end, ...termsFromQuote(offer.kind, quote) };
}

function fromCustom(db, account, custom) {
  if (!custom || typeof custom !== 'object' || Array.isArray(custom)) throw v.invalid('custom must be an object.');
  v.onlyKeys(custom, ['gpu', 'count', 'start', 'end', 'kind', 'strike', 'region', 'config', 'claimBy']);
  const kind = v.oneOf(custom.kind, KINDS, 'Kind');
  if (kind === 'floor') throw floorRefused();
  const region = custom.region == null ? 'US East' : v.oneOf(custom.region, REGIONS, 'Region');
  const config = custom.config == null ? 'SXM-IB' : v.oneOf(custom.config, CONFIGS, 'Config');
  const windowStart = v.isoTime(custom.start, 'Start');
  const windowEnd = v.isoTime(custom.end, 'End');
  // claims come in whole 8-GPU nodes when the count allows it, else by the GPU (D3)
  const increment = Number.isInteger(custom.count) && custom.count % GPUS_PER_NODE === 0 ? GPUS_PER_NODE : 1;
  const capTerms = kind === 'cap' ? { capRate: custom.strike, claimIncrementGpus: increment, ...(custom.claimBy == null ? {} : { claimBy: v.isoTime(custom.claimBy, 'Claim by') }) } : {};
  const request = { gpuModel: custom.gpu, region, gpus: custom.count, windowStart, windowEnd, ...capTerms };
  if (Number.isInteger(custom.count)) checkAllowance(db, account, custom.count);
  let quote = quoteFor(db, account, kind, request);
  const neocloudId = pickNeocloud(db, { gpu: quote.gpu, region, count: quote.count, start: windowStart, end: windowEnd });
  // the public supplier priced the quote; the supplier holding the capacity prices it instead
  if (neocloudId !== quote.supplierId) quote = quoteFor(db, account, kind, { ...request, supplierId: neocloudId });
  return { offer_id: null, neocloud_id: neocloudId, gpu: quote.gpu, config, region, kind, count: quote.count, start: windowStart, end: windowEnd, ...termsFromQuote(kind, quote) };
}

/** POST /api/orders: a pending_payment order priced through the quote service from an offer or a custom request, at the account's clock. */
export function createOrder(db, account, body) {
  v.onlyKeys(body, ['offerId', 'count', 'custom']);
  const pending = get(db, "SELECT COUNT(*) AS n FROM orders WHERE account_id = ? AND status = 'pending_payment'", account.id).n;
  if (pending >= MAX_PENDING) throw v.conflict('Too many unpaid orders. Pay or let some lapse first.', 'too_many_pending');
  const paid = get(db, 'SELECT COUNT(*) AS n FROM orders WHERE account_id = ? AND contract_id IS NOT NULL', account.id).n;
  if (paid >= MAX_PAID) throw v.conflict(`An account can hold at most ${MAX_PAID} paid orders. Reset the account from the date menu to start again.`, 'too_many_orders');
  const terms = body.custom !== undefined ? fromCustom(db, account, body.custom) : fromOffer(db, account, body);
  const at = account.demo_now;
  const ref = newRef();
  insert(db, 'orders', {
    ref, account_id: account.id, offer_id: terms.offer_id, neocloud_id: terms.neocloud_id, gpu: terms.gpu, config: terms.config, region: terms.region,
    kind: terms.kind, count: terms.count, start: terms.start, end: terms.end, strike: terms.strike, premium_per_gpu_hour: terms.premiumPerGpuHour,
    premium_total: terms.premiumTotal, platform_fee: terms.platformFee, pay_now: terms.payNow, gpu_hours: terms.gpuHours,
    compute_cost_if_used: terms.computeCostIfUsed, break_even: terms.breakEven, status: 'pending_payment', ordered_at: at, quote_id: terms.quote_id,
  }, at);
  return get(db, 'SELECT * FROM orders WHERE ref = ?', ref);
}

/** The contract behind a paid order, as the consoles show it (dollars, with the escrow figures as held and released). */
export function contractTerms(db, contractId) {
  const row = contractId ? get(db, 'SELECT * FROM contracts WHERE id = ?', contractId) : null;
  if (!row) return null;
  const c = contractView(row);
  const money = escrowSummary(db, row.id);
  const settled = get(db, "SELECT result_json FROM contract_events WHERE contract_id = ? AND type = 'contract.settled'", row.id);
  return {
    id: c.id, kind: c.kind, status: c.status, supplierId: c.supplier_id, holderId: c.holder_id, buyerId: c.buyer_id,
    gpuModel: c.gpu_model, gpus: c.gpus, gpusPerNode: c.gpus_per_node, claimIncrementGpus: c.claim_increment_gpus, region: c.region,
    minAvailability: c.min_availability, windowStart: c.window_start, windowEnd: c.window_end, claimBy: c.claim_by,
    quantityGpuHours: c.quantity_gpu_hours, claimedGpus: c.claimed_gpus, capRate: dollars(c.cap_rate_micro), fixedRate: dollars(c.fixed_rate_micro),
    referenceType: c.reference_type, feeTotal: dollars(c.fee_total_micro), platformFee: dollars(c.platform_fee_micro), supplierFee: dollars(c.supplier_fee_micro),
    feePlan: c.fee_plan, deposit: dollars(c.deposit_micro), advanceFraction: c.advance_fraction,
    held: dollars(money.held), advanced: dollars(money.advanced), released: dollars(money.released), refunded: dollars(money.refunded),
    cancellationSchedule: c.cancellation_schedule, refundable: c.cancellation_schedule.some(r => r.refund_fraction > 0),
    makeWhole: { rateCapMultiple: c.make_whole.rate_cap_multiple, replacementRate: dollars(c.replacement_rate_micro) },
    modelId: c.model_id, paramsVersion: c.params_version, quoteId: c.quote_id, bookedAt: c.created_at,
    statement: settled ? JSON.parse(settled.result_json).statement : null,
  };
}

/** The status an order shows: its own while unpaid, else its contract's, or transferred once another account holds it. */
function statusOf(row, contract) {
  if (!contract) return row.status;
  return contract.holderId === row.account_id ? contract.status : 'transferred';
}

/** The order as the consoles see it. The breakdown sits both nested and flat for convenience. */
export function orderView(db, row) {
  const payment = get(db, "SELECT brand, last4 FROM payments WHERE order_ref = ? AND status IN ('succeeded', 'refunded') ORDER BY at DESC LIMIT 1", row.ref);
  const contract = contractTerms(db, row.contract_id);
  const terms = {
    premiumPerGpuHour: row.premium_per_gpu_hour, premiumTotal: row.premium_total, platformFee: row.platform_fee,
    payNow: row.pay_now, computeCostIfUsed: row.compute_cost_if_used, breakEven: row.break_even, gpuHours: row.gpu_hours,
  };
  return {
    ref: row.ref, accountId: row.account_id, offerId: row.offer_id, neocloud: { id: row.neocloud_id, name: neocloudName(db, row.neocloud_id) },
    gpu: row.gpu, config: row.config, region: row.region, kind: row.kind, count: row.count, start: row.start, end: row.end, strike: row.strike,
    status: statusOf(row, contract), statusReason: row.status_reason, contractId: row.contract_id ?? null, contract,
    settlement: parseJson(row.settlement_json),
    ...terms, breakdown: terms, payment: payment ? { method: payment.brand ? 'card' : 'none', brand: payment.brand, last4: payment.last4 } : null,
    paidAt: row.paid_at, orderedAt: row.ordered_at, createdAt: row.created_at, updatedAt: row.updated_at, quoteId: row.quote_id ?? null,
    priceCapShare: quoteFigures(db, row.quote_id).priceCapShare,
  };
}

export const listOrders = (db, accountId) => all(db, 'SELECT * FROM orders WHERE account_id = ? ORDER BY ordered_at DESC, created_at DESC', accountId).map(row => orderView(db, row));

/** Loads an order the account may see: its own, or any order on a provider's neocloud, or anything for an admin. */
export function loadOrder(db, account, ref) {
  const row = typeof ref === 'string' && /^[A-Z0-9-]{3,40}$/.test(ref) ? get(db, 'SELECT * FROM orders WHERE ref = ?', ref) : null;
  const visible = row && (row.account_id === account.id || account.role === 'admin' || (account.role === 'provider' && row.neocloud_id === account.neocloud_id));
  if (!visible) throw v.notFound('No order with that reference on this account.');
  return row;
}

export function loadOwnOrder(db, account, ref) {
  const row = loadOrder(db, account, ref);
  if (row.account_id !== account.id) throw v.forbidden('Only the account that placed this order can change it.');
  return row;
}

const POSITION_KIND = Object.freeze({ cap: 'call', floor: 'put', lock: 'lock' });
const KIND_WORD = Object.freeze({ call: 'price cap', put: 'price floor', lock: 'fixed price', offtake: 'offtake' });
const TERM_TYPE = Object.freeze({ call: 'call', put: 'put', lock: 'take-or-pay', offtake: 'take-or-pay' });

/** A paid order as a dashboard position, with its contract. */
export function orderPosition(db, row) {
  const meta = parseJson(row.meta_json, {});
  const kind = meta.positionKind || POSITION_KIND[row.kind];
  const contract = contractTerms(db, row.contract_id);
  return {
    id: meta.positionId || row.ref, orderRef: row.ref, kind, source: 'order',
    label: meta.label || `${row.count} ${row.gpu} · ${KIND_WORD[kind]} · ${windowLabel(row.start, row.end)}`,
    gpu: row.gpu, count: row.count, pricePerGpuHour: row.strike, start: row.start, end: row.end, region: row.region, config: row.config,
    provider: meta.provider || { label: `${neocloudName(db, row.neocloud_id)} · reserved capacity`, creditTier: 'Delivery-backed', bondPriceCents: 100 },
    termType: meta.termType || TERM_TYPE[kind], status: meta.status || 'held',
    premiumPerGpuHour: row.premium_per_gpu_hour, boughtOn: (row.paid_at || row.ordered_at).slice(0, 10),
    utilisation: meta.utilisation ?? (kind === 'call' ? 1 : null), note: meta.note || 'Order placed on Dodona.',
    orderStatus: statusOf(row, contract), contract, settlement: parseJson(row.settlement_json),
  };
}

export const orderPositions = (db, accountId) =>
  all(db, `SELECT * FROM orders WHERE account_id = ? AND status IN (${PAID_STATUSES.map(() => '?').join(',')}) ORDER BY rowid`, accountId, ...PAID_STATUSES)
    .map(row => orderPosition(db, row));

const FINAL = ['settled', 'lapsed', 'cancelled', 'transferred'];

/**
 * Brings each linked order's stored status (and its settlement statement) up to date with its contract, so lists,
 * counts and the CRM mirror read the contract's state. Runs after every console action and clock advance.
 */
export function syncOrders(db, at) {
  const rows = all(db, `SELECT * FROM orders WHERE contract_id IS NOT NULL AND status NOT IN (${FINAL.map(() => '?').join(',')})`, ...FINAL);
  for (const row of rows) {
    const contract = contractTerms(db, row.contract_id);
    const status = statusOf(row, contract);
    const settlement = contract.statement && status === 'settled' ? JSON.stringify(contract.statement) : row.settlement_json;
    if (status !== row.status || settlement !== row.settlement_json) {
      db.prepare('UPDATE orders SET status = ?, settlement_json = ?, updated_at = ? WHERE ref = ?').run(status, settlement, at, row.ref);
    }
  }
}

/** Supplier's clean-delivery count, re-exported for the provider view. */
export { cleanDeliveries };
