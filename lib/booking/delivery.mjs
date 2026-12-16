/**
 * Delivery, usage and settlement of a contract (spec 3.2, 3.3, 3.5, 3.6). The supplier confirms access at window start
 * or reports a failure; it records the GPU-hours it made available each hour; the holder may dispute a record within
 * dispute_window_hours; settlement runs after window_end plus that window. Availability below min_availability is a
 * delivery failure, remedied by a pro rata fee refund and make-whole, both netted against the supplier.
 */
import { get, update } from '../db.mjs';
import { LIFECYCLE_PARAMS } from './config.mjs';
import { billContract, checkUsage, disputeWindowStart, openDisputes, upsertUsage, usageRow } from './billing.mjs';
import { computeSplit, failureFeeRefund } from './money-flows.mjs';
import { assertActor, contractView, fail, invalidState, isoAt, loadContract, msOf, payoutHook, runTransition, terminalMoves } from './contract-core.mjs';

const HOUR_MS = 3600 * 1000;
const DISPUTE_MS = LIFECYCLE_PARAMS.dispute_window_hours.value * HOUR_MS;
const IN_DELIVERY = ['delivering', 'delivery_failed'];

/** When a contract can settle: window_end plus the dispute window. */
export const settlesAt = contract => msOf(contract.window_end) + DISPUTE_MS;

// the latest stored result of an hour-level event, so a repeat returns it
function priorForHour(db, contractId, type, hourStart) {
  const row = get(db, `SELECT result_json FROM contract_events WHERE contract_id = ? AND type = ? AND json_extract(result_json, '$.usage.hour_start') = ?
    ORDER BY rowid DESC LIMIT 1`, contractId, type, hourStart);
  return row ? JSON.parse(row.result_json) : null;
}

/** claimed (or a booked fixed price) → delivering, from window start, when the supplier confirms access. */
export function startDelivery(db, contractId, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'delivery.started', key: idempotencyKey, at }, (c, when) => {
    const ready = c.kind === 'cap' ? c.status === 'claimed' : c.status === 'booked';
    if (!ready) throw invalidState(`A ${c.status} contract cannot start delivery.`);
    if (msOf(when) < msOf(c.window_start)) throw invalidState('Delivery starts at the window start.');
    return { type: 'delivery.started', to: 'delivering', webhooks: [{ type: 'delivery.started' }], summary: `Contract ${c.id} delivery started` };
  });
}

/** claimed or delivering → delivery_failed: the supplier cannot provide the claimed GPUs. Remedies are paid at settlement. */
export function reportDeliveryFailure(db, contractId, { reason = 'supplier_reported' } = {}, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'delivery.failed', key: idempotencyKey, at }, c => {
    const failing = c.kind === 'cap' ? ['claimed', 'delivering'] : ['booked', 'delivering'];
    if (!failing.includes(c.status)) throw invalidState(`A ${c.status} contract cannot fail delivery.`);
    return { type: 'delivery.failed', to: 'delivery_failed', extra: { reason }, webhooks: [{ type: 'delivery.failed', data: { reason } }], emails: [{ template: 'contract_delivery_failed' }], summary: `Contract ${c.id} delivery failed` };
  });
}

/** The holder documents the rate it paid for replacement capacity; make-whole uses it, capped by rate_cap_multiple. */
export function documentReplacement(db, contractId, { rateMicro, by = null }, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'contract.replacement_documented', once: false, key: idempotencyKey, at }, c => {
    assertActor(by, c.holder_id, 'holder');
    if (!IN_DELIVERY.includes(c.status)) throw invalidState('A replacement rate applies only while the contract is in delivery.');
    if (!Number.isSafeInteger(rateMicro) || rateMicro <= 0) throw fail(400, 'INVALID_REQUEST', 'The replacement rate must be whole micro-dollars above zero.');
    return { type: 'contract.replacement_documented', fields: { replacement_rate_micro: rateMicro }, summary: `Contract ${c.id} replacement rate documented` };
  });
}

/** One hour's availability from the supplier, upserted. The same value again changes nothing and returns the first result. */
export function recordUsage(db, contractId, { hourStart, availableGpuHours }, { at, idempotencyKey = null }) {
  const contract = loadContract(db, contractId);
  const record = checkUsage(contract, { hourStart, availableGpuHours });
  const existing = usageRow(db, contractId, record.hourStart);
  if (idempotencyKey == null && existing?.available_gpu_hours === record.availableGpuHours) {
    return priorForHour(db, contractId, 'usage.recorded', record.hourStart) ?? { contract: contractView(contract), usage: existing, webhook_event_ids: [] };
  }
  return runTransition(db, contractId, { type: 'usage.recorded', once: false, key: idempotencyKey, at }, (c, when) => {
    if (!IN_DELIVERY.includes(c.status)) throw invalidState(`Usage cannot be recorded on a ${c.status} contract.`);
    const { row } = upsertUsage(db, c, record, when);
    return { type: 'usage.recorded', extra: { usage: row }, webhooks: [{ type: 'usage.recorded', data: { usage: row } }] };
  });
}

/**
 * The holder disputes one hour's record within dispute_window_hours of it, optionally saying how many GPU-hours it
 * believes were available. Settlement waits until it is resolved.
 */
export function disputeUsage(db, contractId, { hourStart, reason = '', availableGpuHours = null, by = null }, { at, idempotencyKey = null }) {
  const contract = loadContract(db, contractId);
  const { hourStart: hour, hourEnd } = checkUsage(contract, { hourStart, availableGpuHours: 0 });
  const claimed = availableGpuHours == null ? null : checkUsage(contract, { hourStart: hour, availableGpuHours }).availableGpuHours;
  const row = usageRow(db, contractId, hour);
  if (idempotencyKey == null && row?.disputed) return priorForHour(db, contractId, 'usage.disputed', hour);
  return runTransition(db, contractId, { type: 'usage.disputed', once: false, key: idempotencyKey, at }, (c, when) => {
    assertActor(by, c.holder_id, 'holder');
    if (!IN_DELIVERY.includes(c.status)) throw invalidState(`A ${c.status} contract cannot be disputed.`);
    if (!row) throw invalidState('There is no record for that hour to dispute.');
    if (msOf(when) > msOf(disputeWindowStart(row, hourEnd)) + DISPUTE_MS) throw invalidState('The dispute window for this hour has closed.');
    update(db, 'usage_records', { contract_id: c.id, hour_start: hour }, { disputed: 1, dispute_reason: String(reason).slice(0, 200), dispute_gpu_hours: claimed, resolved_at: null }, when);
    return { type: 'usage.disputed', extra: { usage: usageRow(db, c.id, hour) }, summary: `Contract ${c.id} usage disputed` };
  });
}

/** Resolves a disputed hour with the agreed availability and unlocks it. */
export function resolveDispute(db, contractId, { hourStart, availableGpuHours }, { at, idempotencyKey = null }) {
  return runTransition(db, contractId, { type: 'usage.resolved', once: false, key: idempotencyKey, at }, (c, when) => {
    const record = checkUsage(c, { hourStart, availableGpuHours });
    if (!usageRow(db, c.id, record.hourStart)?.disputed) throw invalidState('That hour is not disputed.');
    update(db, 'usage_records', { contract_id: c.id, hour_start: record.hourStart }, { available_gpu_hours: record.availableGpuHours, disputed: 0, resolved_at: when }, when);
    const row = usageRow(db, c.id, record.hourStart);
    return { type: 'usage.resolved', extra: { usage: row }, webhooks: [{ type: 'usage.recorded', data: { usage: row } }], summary: `Contract ${c.id} usage dispute resolved` };
  });
}

const belowAvailability = (contract, bill) => bill.claimedGpuHours > 0 && bill.deliveredGpuHours / bill.claimedGpuHours < contract.min_availability;

/** The window's figures at settlement: billing, remedies when delivery failed, and who is paid what. */
function settlement(db, c) {
  const bill = billContract(db, c);
  const failed = c.status === 'delivery_failed';
  const fixed = c.kind === 'fixed';
  const feeRefund = failed && !fixed ? failureFeeRefund(c.fee_total_micro, bill.undeliveredGpuHours, c.quantity_gpu_hours) : 0;
  const makeWhole = failed ? bill.makeWholeMicro : 0;
  const compute = computeSplit(bill.billedMicro);
  const payIn = fixed ? Math.max(bill.billedMicro - c.deposit_micro, 0) : bill.billedMicro;
  const depositReturn = fixed ? Math.max(c.deposit_micro - bill.billedMicro, 0) : 0;
  const { moves, fee, payout } = terminalMoves(db, c, { refundsMicro: feeRefund, makeWholeMicro: makeWhole, billedPlatformMicro: compute.platform, payInMicro: payIn, depositReturnMicro: depositReturn });
  const statement = {
    failed, billedMicro: bill.billedMicro, claimedGpuHours: bill.claimedGpuHours, deliveredGpuHours: bill.deliveredGpuHours, undeliveredGpuHours: bill.undeliveredGpuHours,
    feeRefundMicro: feeRefund, makeWholeMicro: makeWhole, depositCreditMicro: fixed ? Math.min(c.deposit_micro, bill.billedMicro) : 0, depositReturnMicro: depositReturn,
    retainedFeeMicro: fee.retained, platformFeeMicro: fee.platform, supplierFeeMicro: fee.supplier, computePlatformMicro: compute.platform, computeSupplierMicro: compute.supplier,
    buyerPaidMicro: payIn, supplierPaidMicro: payout.toSupplier, buyerRemedyPaidMicro: payout.toBuyer, receivableMicro: payout.receivable,
    // hours whose rate in effect was indicative, billed on the last posted rate instead
    indicativeFallbackHours: bill.indicativeFallbackHours,
  };
  return { moves, statement };
}

/**
 * delivering or delivery_failed → settled, after window_end plus the dispute window with no open dispute. A delivering
 * contract whose availability fell below min_availability first records its delivery failure.
 */
export function settleContract(db, contractId, { at, idempotencyKey = null }) {
  const when = isoAt(at);
  const current = loadContract(db, contractId);
  const due = msOf(when) >= settlesAt(current) && !openDisputes(db, contractId);
  if (current.status === 'delivering' && due && belowAvailability(current, billContract(db, current))) {
    reportDeliveryFailure(db, contractId, { reason: 'availability_below_minimum' }, { at: when });
  }
  return runTransition(db, contractId, { type: 'contract.settled', key: idempotencyKey, at: when }, c => {
    if (!IN_DELIVERY.includes(c.status)) throw invalidState(`A ${c.status} contract cannot settle.`);
    if (msOf(when) < settlesAt(c)) throw fail(409, 'SETTLEMENT_NOT_DUE', 'A contract settles after its window ends and the dispute window closes.');
    if (openDisputes(db, c.id)) throw fail(409, 'DISPUTE_OPEN', 'A usage record is disputed; resolve it before settlement.');
    const { moves, statement } = settlement(db, c);
    return {
      type: 'contract.settled', to: 'settled', moves, extra: { statement },
      webhooks: [{ type: 'contract.settled', data: { statement } }, ...payoutHook(statement.supplierPaidMicro, 'settled')],
      emails: [{ template: 'contract_settled', statement }], summary: `Contract ${c.id} settled`,
    };
  });
}
