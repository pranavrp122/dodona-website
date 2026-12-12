/**
 * Usage and billing (spec 3.2, 3.3). One usage record per contract-hour holds the GPU-hours the supplier made available,
 * whether or not the buyer ran jobs (take-or-pay). A cap hour bills at min(cap, the supplier's posted rate in effect at
 * the start of the hour), read through the feed's billing lookup, which never returns an indicative entry. A fixed-strike
 * cap bills the cap; a fixed price bills the fixed rate.
 */
import { all, get, insert, update } from '../db.mjs';
import { PlatformError } from '../validate.mjs';
import { roundHalfUp } from '../money.mjs';
import { billingRateAt } from '../rates/feed.mjs';
import { makeWholeHour, roundDown } from './money-flows.mjs';

const HOUR_MS = 3600 * 1000;
const fail = (status, code, message) => new PlatformError(status, code, message);

/** The contract's hours: [{ hourStart, hours }] from window start, the last one shorter if the window ends mid-hour. */
export function hourSlots(windowStart, windowEnd) {
  const slots = [];
  const end = Date.parse(windowEnd);
  for (let t = Date.parse(windowStart); t < end; t += HOUR_MS) slots.push({ hourStart: new Date(t).toISOString(), hours: (Math.min(t + HOUR_MS, end) - t) / HOUR_MS });
  return slots;
}

/** Checks a usage record against the contract: an hour of the window, between zero and the claimed GPUs. */
export function checkUsage(contract, { hourStart, availableGpuHours }) {
  const ms = Date.parse(hourStart);
  const slot = Number.isFinite(ms) ? hourSlots(contract.window_start, contract.window_end).find(s => Date.parse(s.hourStart) === ms) : null;
  if (!slot) throw fail(400, 'INVALID_REQUEST', 'hour_start must be the start of an hour inside the window.');
  if (typeof availableGpuHours !== 'number' || !Number.isFinite(availableGpuHours) || availableGpuHours < 0 || availableGpuHours > contract.claimed_gpus * slot.hours) {
    throw fail(400, 'INVALID_REQUEST', `available_gpu_hours must be from 0 to ${contract.claimed_gpus * slot.hours}.`);
  }
  return { hourStart: slot.hourStart, availableGpuHours };
}

export const usageRow = (db, contractId, hourStart) => get(db, 'SELECT * FROM usage_records WHERE contract_id = ? AND hour_start = ?', contractId, hourStart);

/** Inserts or changes one record. Returns { row, changed }; the same value again changes nothing. A disputed hour is locked. */
export function upsertUsage(db, contract, record, at) {
  const { hourStart, availableGpuHours } = checkUsage(contract, record);
  const existing = usageRow(db, contract.id, hourStart);
  if (existing && existing.available_gpu_hours === availableGpuHours) return { row: existing, changed: false };
  if (existing?.disputed) throw fail(409, 'INVALID_STATE', 'This hour is disputed; it changes only when the dispute is resolved.');
  if (existing) update(db, 'usage_records', { contract_id: contract.id, hour_start: hourStart }, { available_gpu_hours: availableGpuHours }, at);
  else insert(db, 'usage_records', { contract_id: contract.id, hour_start: hourStart, available_gpu_hours: availableGpuHours, disputed: 0 }, at);
  return { row: usageRow(db, contract.id, hourStart), changed: true };
}

export const usageFor = (db, contractId) => all(db, 'SELECT * FROM usage_records WHERE contract_id = ? ORDER BY hour_start', contractId);
export const openDisputes = (db, contractId) => get(db, 'SELECT COUNT(*) AS n FROM usage_records WHERE contract_id = ? AND disputed = 1', contractId).n;

/** The rate an hour bills at, in micro-dollars per GPU-hour. */
function billedRate(db, contract, hourStart) {
  if (contract.kind === 'fixed') return contract.fixed_rate_micro;
  if (contract.reference_type === 'fixed_strike') return contract.cap_rate_micro;
  const posted = billingRateAt(db, { supplierId: contract.supplier_id, gpuModel: contract.gpu_model, region: contract.region }, hourStart);
  return Math.min(contract.cap_rate_micro, posted.rateMicro);
}

/**
 * The window's bill from its usage records: per hour the claimed and available GPU-hours, the billed rate and amount;
 * totals; undelivered claimed GPU-hours; and make-whole when a replacement rate is documented (rounded down).
 */
export function billContract(db, contract) {
  const records = new Map(usageFor(db, contract.id).map(r => [r.hour_start, r.available_gpu_hours]));
  const strike = contract.kind === 'fixed' ? contract.fixed_rate_micro : contract.cap_rate_micro;
  const terms = { replacementRateMicro: contract.replacement_rate_micro, capRateMicro: strike, rateCapMultiple: JSON.parse(contract.make_whole_json).rate_cap_multiple };
  let billedMicro = 0, claimed = 0, delivered = 0, makeWhole = 0;
  const hours = hourSlots(contract.window_start, contract.window_end).map(({ hourStart, hours: length }) => {
    const claimedGpuHours = contract.claimed_gpus * length;
    const available = Math.min(records.get(hourStart) ?? 0, claimedGpuHours);
    const rate = billedRate(db, contract, hourStart);
    const billed = roundHalfUp(available * rate);
    billedMicro += billed;
    claimed += claimedGpuHours;
    delivered += available;
    makeWhole += makeWholeHour(claimedGpuHours - available, rate, terms);
    return { hourStart, claimedGpuHours, availableGpuHours: available, billedRateMicro: rate, billedMicro: billed };
  });
  return { hours, billedMicro, claimedGpuHours: claimed, deliveredGpuHours: delivered, undeliveredGpuHours: claimed - delivered, makeWholeMicro: roundDown(makeWhole) };
}
