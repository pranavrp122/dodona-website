/**
 * Marks for held contracts, from the supplier's posted rate at the account clock and nothing else (spec D2, WS5 item 5).
 * Model value is the engine's option leg per GPU-hour at current inputs (the remaining window, the claim-by and the
 * forward curve in use) times the GPU-hours still to come. It is indicative and is not a bid. Billing follows the
 * contract, never this module: a cap bills min(cap, posted rate), a fixed strike bills the cap, a fixed price its rate.
 */
import { all } from './db.mjs';
import { rateAt } from './rates/feed.mjs';
import { resolveParams } from './rates/params-store.mjs';
import { activeCurve } from './rates/curves.mjs';
import { engineInput, runEngine } from './booking/quote-terms.mjs';
import { manualCurve } from './engine/capstrip.mjs';

export const MODEL_VALUE_LABEL = 'Model value (indicative, not a bid)';
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const OPEN = ['booked', 'claimed', 'delivering'];
// a held contract is marked inside or after its booking window, so the booking guardrails do not apply to a mark
const MARK_LIMITS = Object.freeze({ max_window_days: 1e6, max_start_days_ahead: 1e6, min_lead_hours: 0, min_cap_ratio: 0, max_cap_ratio: 1e9 });

const iso = ms => new Date(ms).toISOString();
export const marketKey = c => ({ supplierId: c.supplierId, gpuModel: c.gpuModel, region: c.region });

/** GPUs still to be delivered: all booked GPUs before a claim, the claimed GPUs after it, none once the contract is closed. */
export function remainingGpus(c) {
  if (!OPEN.includes(c.status)) return 0;
  return c.kind === 'cap' && c.status === 'booked' ? c.gpus : c.claimedGpus;
}

/** GPU-hours from `atMs` (or the window start, if later) to the window end. */
export function remainingGpuHours(c, atMs) {
  const from = Math.max(atMs, Date.parse(c.windowStart));
  return remainingGpus(c) * Math.max(0, Date.parse(c.windowEnd) - from) / HOUR_MS;
}

/** The rate an hour bills at when the supplier's posted rate is `rate`. */
export function billedRateAt(c, rate) {
  if (c.kind === 'fixed') return c.fixedRate;
  if (c.referenceType === 'fixed_strike') return c.capRate;
  return Math.min(c.capRate, rate);
}

/** The engine's cap output for what is left of the contract at `atMs`, or null when nothing is left to price. */
function capOutput(db, c, atMs, rateMicro, forwardPoints) {
  const gpus = remainingGpus(c);
  const startMs = Math.max(atMs, Date.parse(c.windowStart));
  if (c.kind !== 'cap' || !gpus || startMs >= Date.parse(c.windowEnd)) return null;
  const key = marketKey(c);
  const claimBy = c.status === 'booked' && Date.parse(c.claimBy) > atMs ? Math.min(Date.parse(c.claimBy), startMs) : atMs;
  const terms = { kind: 'cap', gpus, windowStart: iso(startMs), windowEnd: c.windowEnd, claimBy: iso(claimBy), capRate: c.capRate, referenceType: c.referenceType ?? 'supplier_posted', claimIncrementGpus: 1 };
  const input = engineInput(terms, { asOf: atMs, rateMicro, forwardPoints }, resolveParams(db, { ...key, at: atMs }));
  return runEngine('cap', { ...input, limits: { ...MARK_LIMITS } });
}

/**
 * The mark of one contract (dollars, from lib/orders.mjs contractTerms) at `atMs`: the posted rate in effect then,
 * the billed rate, the saving per GPU-hour against no cap, and for a cap the option leg and the model value.
 */
export function contractMark(db, c, atMs) {
  const key = marketKey(c);
  const entry = rateAt(db, key, atMs);
  const forwardPoints = activeCurve(db, key, atMs);
  const hours = remainingGpuHours(c, atMs);
  const strike = c.kind === 'fixed' ? c.fixedRate : c.capRate;
  const base = { remainingGpuHours: hours, strike, forward: forwardPoints ? 'manual' : 'flat' };
  if (!entry) return { ...base, postedRate: null, rateAsOf: null, billedRate: null, savingPerGpuHour: null, optionLegPerGpuHour: null, modelValue: null, forwardAvg: null, modelId: null, paramsVersion: null };
  const posted = entry.rateMicro / 1e6;
  const billed = billedRateAt(c, posted);
  const out = capOutput(db, c, atMs, entry.rateMicro, forwardPoints);
  return {
    ...base, postedRate: posted, rateAsOf: entry.effectiveAt, billedRate: billed, savingPerGpuHour: posted - billed,
    optionLegPerGpuHour: out ? out.option_leg : null, modelValue: c.kind === 'cap' ? (out ? out.option_leg * hours : 0) : null,
    forwardAvg: out ? out.f_avg : posted, modelId: out?.model_id ?? null, paramsVersion: out?.params_version ?? null,
  };
}

/** Daily marks from `fromMs` to `toMs` (the latest `maxPoints` kept), each at the end of its UTC day or at `toMs`. */
export function markHistory(db, c, fromMs, toMs, maxPoints = 60) {
  const points = [];
  for (let day = Math.floor(fromMs / DAY_MS) * DAY_MS; day <= toMs; day += DAY_MS) {
    const at = Math.min(day + DAY_MS - 1, toMs);
    if (at < fromMs) continue;
    const mark = contractMark(db, c, at);
    points.push({ date: iso(at).slice(0, 10), postedRate: mark.postedRate, billedRate: mark.billedRate, remainingGpuHours: mark.remainingGpuHours, value: mark.modelValue ?? 0 });
  }
  return points.slice(-maxPoints);
}

/**
 * What the delivered hours saved against no cap, up to `atMs`: per usage record, the GPU-hours made available times
 * the posted rate in effect at the start of that hour less the rate the hour billed at. A fixed price can save less than nothing.
 */
export function savingToDate(db, contractId, c, atMs) {
  if (!contractId) return 0;
  const key = marketKey(c);
  const rows = all(db, 'SELECT hour_start, available_gpu_hours FROM usage_records WHERE contract_id = ? AND hour_start < ? ORDER BY hour_start', contractId, iso(atMs));
  return rows.reduce((total, row) => {
    const entry = rateAt(db, key, row.hour_start);
    if (!entry) return total;
    const posted = entry.rateMicro / 1e6;
    return total + row.available_gpu_hours * (posted - billedRateAt(c, posted));
  }, 0);
}

/** The supplier's posted-rate history from the feed (the newest `limit` entries up to `atMs`), oldest first. */
export function postedRateHistory(db, key, atMs, limit = 120) {
  return all(db, 'SELECT effective_at, rate_micro, indicative FROM rate_feed_entries WHERE supplier_id = ? AND gpu_model = ? AND region = ? AND effective_at <= ? ORDER BY effective_at DESC, rowid DESC LIMIT ?',
    key.supplierId, key.gpuModel, key.region, iso(atMs), limit)
    .reverse().map(row => ({ at: row.effective_at, rate: row.rate_micro / 1e6, indicative: row.indicative === 1 }));
}

/** The forward curve in use at `atMs` for one market: flat at the posted rate, or the supplier's manual points, as dated rates. */
export function forwardInUse(db, key, atMs, days = [0, 7, 14, 30, 60, 90]) {
  const entry = rateAt(db, key, atMs);
  const points = activeCurve(db, key, atMs);
  const type = points ? 'manual' : 'flat';
  if (!entry) return { type, spot: null, points: [] };
  const spot = entry.rateMicro / 1e6;
  const curve = points ? manualCurve(spot, points) : () => spot;
  return { type, spot, points: days.map(d => ({ daysAhead: d, date: iso(atMs + d * DAY_MS).slice(0, 10), rate: curve(d / 365) })) };
}
