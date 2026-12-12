/**
 * GET /api/quote, priced by the quote service on the cap-strip engine (lib/booking/quotes.mjs), and the v0 index marks.
 * The marks (Black-76 on the index forward, average-price adjusted) value held positions in lib/portfolio.mjs only and
 * never price a new quote; they move off the index in the next stage.
 */
import { performance } from 'node:perf_hooks';
import { marketStats, forwardPrice, basisFactor, DISCOUNT_RATE } from './valuation.mjs';
import { PLATFORM_FEE_SHARE } from './booking/config.mjs';
import { quoteStandIn } from './booking/quotes.mjs';
import { PlatformError, invalid, isoTime } from './validate.mjs';

export { PLATFORM_FEE_SHARE };
export const MARK_METHOD = 'index-mark-v0';
export const LOCK_MARGIN = 0.02;
export const MIN_PREMIUM = 0.01;
export const MAX_STRIKE = 1000;
export const ALLOWED_COUNTS = Object.freeze([1, 2, 4, 8, 16, 32, 64, 128, 256]);

const HOUR_MS = 60 * 60 * 1000;
const YEAR_MS = 365 * 24 * HOUR_MS;
const MIN_LEAD_MS = 48 * HOUR_MS;
const MAX_LEAD_MS = 365 * 24 * HOUR_MS;
const MIN_WINDOW_MS = 4 * HOUR_MS;
const MIN_T_EFF = 1 / 52;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const roundCents = value => Math.round(value * 100) / 100;
// Rounds up to the next cent; the epsilon stops float noise from adding a cent to exact values.
const ceilCents = value => Math.ceil(value * 100 - 1e-9) / 100;

/**
 * Standard normal CDF via Abramowitz and Stegun 7.1.26 for erf.
 * That erf approximation has absolute error at most 1.5e-7, so N(x) is within 7.5e-8.
 */
export function normalCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Effective variance time for an average-price option over [tStart, tEnd], floored at one week. */
export function effectiveTime(tStart, tEnd) {
  return Math.max(MIN_T_EFF, tStart + (tEnd - tStart) / 3);
}

/** Black-76 call on a forward, discounted to the end of the window. */
export function black76Call({ forward, strike, vol, tEff, tEnd, rate = DISCOUNT_RATE }) {
  const discount = Math.exp(-rate * tEnd);
  const sd = vol * Math.sqrt(tEff);
  if (!(sd > 0)) return discount * Math.max(forward - strike, 0);
  const d1 = (Math.log(forward / strike) + sd * sd / 2) / sd;
  return discount * (forward * normalCdf(d1) - strike * normalCdf(d1 - sd));
}

/** Black-76 put through put-call parity: P = C - e^(-r tEnd) (F - K). */
export function black76Put(args) {
  const rate = args.rate ?? DISCOUNT_RATE;
  return black76Call(args) - Math.exp(-rate * args.tEnd) * (args.forward - args.strike);
}

function parseTime(value, name) {
  if (typeof value !== 'string' || !ISO_DATETIME.test(value)) throw new RangeError(`${name} must be an ISO date and time, for example 2026-11-02T09:00:00Z.`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`${name} is not a real date.`);
  return ms;
}

// Booking rules (lead time, horizon, minimum window) apply to new quotes, not to marking existing positions.
function validWindow({ start, end }, nowMs, skipBookingRules) {
  const startMs = parseTime(start, 'Start');
  const endMs = parseTime(end, 'End');
  if (endMs <= startMs) throw new RangeError('End must be after the start.');
  if (skipBookingRules) return { startMs, endMs };
  if (startMs < nowMs + MIN_LEAD_MS) throw new RangeError('Start must be at least 48 hours from now.');
  if (startMs > nowMs + MAX_LEAD_MS) throw new RangeError('Start must be within the next 12 months.');
  if (endMs - startMs < MIN_WINDOW_MS) throw new RangeError('The window must be at least 4 hours.');
  return { startMs, endMs };
}

// The valuation clock: epoch milliseconds or an ISO date or date-time (a bare date means 00:00 UTC).
function clockMs(now) {
  const ms = typeof now === 'string' ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(now) ? now + 'T00:00:00Z' : now) : now;
  if (!Number.isFinite(ms)) throw new RangeError('The valuation date is not a real date.');
  return ms;
}

function validBasis(region, config) {
  try { basisFactor(region, config); }
  catch (error) { throw new RangeError(error.message + '.'); }
}

function validStrike(strike) {
  if (typeof strike !== 'number' || !Number.isFinite(strike) || strike <= 0 || strike > MAX_STRIKE) {
    throw new RangeError('Strike must be a positive price per GPU-hour.');
  }
  return strike;
}

/** Strike for "at today's price": the forward rounded to the nearest $0.05. */
export const atTheMoneyStrike = forward => roundCents(Math.round(forward / 0.05) * 0.05);

// Shared market inputs for one window, from the same statistics the valuation uses.
// With skipBookingRules (marking held positions), a window already under way keeps only its remaining
// part for volatility and discounting, and an expired window has no time value left.
function marketInputs(input, series, { now = Date.now(), skipBookingRules = false } = {}) {
  if (!input || typeof input !== 'object') throw new RangeError('Quote details are missing.');
  const { gpu, count, region = 'US East', config = 'SXM-IB' } = input;
  if (typeof gpu !== 'string' || !gpu) throw new RangeError('Choose a GPU.');
  const countOk = skipBookingRules ? Number.isInteger(count) && count > 0 : ALLOWED_COUNTS.includes(count);
  if (!countOk) throw new RangeError(`GPU count must be one of ${ALLOWED_COUNTS.join(', ')}.`);
  if (!Array.isArray(series) || series.length < 2) throw new RangeError(`No price history for ${gpu}.`);
  validBasis(region, config);
  const nowMs = clockMs(now);
  const { startMs, endMs } = validWindow(input, nowMs, skipBookingRules);
  const stats = marketStats(series);
  const tStart = (startMs - nowMs) / YEAR_MS;
  const tEnd = (endMs - nowMs) / YEAR_MS;
  const tMid = (Math.max(tStart, 0) + Math.max(tEnd, 0)) / 2;
  return {
    gpu, count, region, config, stats, tStart, tMid,
    tEnd: Math.max(tEnd, 0),
    tEff: tEnd <= 0 ? 0 : effectiveTime(Math.max(tStart, 0), tEnd),
    forward: forwardPrice(stats.spot, stats.drift, tMid),
    gpuHours: count * (endMs - startMs) / HOUR_MS,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    nowIso: new Date(nowMs).toISOString(),
  };
}

function shape(market, { type, strike, premiumPerGpuHour, costPerGpuHour, breakEven }) {
  const premiumTotal = roundCents(premiumPerGpuHour * market.gpuHours);
  return {
    gpuHours: market.gpuHours,
    type,
    strike,
    premiumPerGpuHour,
    premiumTotal,
    platformFee: roundCents(premiumTotal * PLATFORM_FEE_SHARE),
    payNow: premiumTotal,
    costIfUsed: roundCents(costPerGpuHour * market.gpuHours),
    breakEven,
    forward: market.forward,
    spot: market.stats.spot,
    vol: market.stats.vol,
    volSampling: market.stats.volSampling,
    tYears: market.tEnd,
    tEffYears: market.tEff,
    method: MARK_METHOD,
    asOf: market.stats.asOf,
    inputs: {
      gpu: market.gpu, count: market.count, start: market.start, end: market.end, type, strike,
      region: market.region, config: market.config, now: market.nowIso,
      drift: market.stats.drift, rate: DISCOUNT_RATE, tStartYears: market.tStart, tMidYears: market.tMid,
      ...(type === 'lock' ? { lockMargin: LOCK_MARGIN } : {}),
    },
  };
}

const optionPremium = value => Math.max(MIN_PREMIUM, ceilCents(value));

/**
 * Quote a price cap (a call) or a fixed-price lock on a block of GPU-hours.
 * A missing call strike defaults to the forward rounded to $0.05. Throws RangeError on invalid input.
 * Options: `now` (epoch ms or ISO, the valuation date; default Date.now()) and `skipBookingRules`
 * (marking held positions: skips the lead-time, 12-month, minimum-window and count-ladder checks).
 * The forward is the raw index forward; no region or config basis is applied.
 */
export function quoteCap(input, series, options = {}) {
  const type = input?.type ?? 'call';
  if (type !== 'call' && type !== 'lock') throw new RangeError('Type must be call or lock.');
  const market = marketInputs(input, series, options);
  if (type === 'lock') {
    const fixed = roundCents(market.forward * (1 + LOCK_MARGIN));
    return shape(market, { type, strike: fixed, premiumPerGpuHour: 0, costPerGpuHour: fixed, breakEven: null });
  }
  const strike = input.strike == null ? atTheMoneyStrike(market.forward) : validStrike(input.strike);
  const premium = optionPremium(black76Call({ forward: market.forward, strike, vol: market.stats.vol, tEff: market.tEff, tEnd: market.tEnd }));
  return shape(market, { type, strike, premiumPerGpuHour: premium, costPerGpuHour: strike, breakEven: roundCents(strike + premium) });
}

/** Quote a price floor (a put) with the same shape; costIfUsed is the floor revenue, strike times GPU-hours. */
export function quotePut(input, series, options = {}) {
  const market = marketInputs(input, series, options);
  const strike = input.strike == null ? atTheMoneyStrike(market.forward) : validStrike(input.strike);
  const premium = optionPremium(black76Put({ forward: market.forward, strike, vol: market.stats.vol, tEff: market.tEff, tEnd: market.tEnd }));
  return shape(market, { type: 'put', strike, premiumPerGpuHour: premium, costPerGpuHour: strike, breakEven: roundCents(strike - premium) });
}

// query `type`: the v0 names stay accepted next to the contract kinds
const QUOTE_KIND = Object.freeze({ call: 'cap', cap: 'cap', lock: 'fixed', fixed: 'fixed', put: 'floor_indicative', floor: 'floor_indicative' });
const CONFIGS = Object.freeze(['SXM-IB', 'PCIe']);
const REFERENCE_TYPES = Object.freeze(['supplier_posted', 'fixed_strike']);

/**
 * Reads GET /api/quote query parameters into a quote-service request: gpu, count, start, end, type (call or cap, lock
 * or fixed, put or floor), strike (default the posted rate), region (default US East), config, claim_by (default
 * 24 hours before the start) and reference_type (supplier_posted or fixed_strike).
 */
export function quoteRequestFromQuery(params) {
  const number = name => {
    const raw = params.get(name);
    if (raw == null || raw === '') return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw invalid(`${name} must be a number.`);
    return value;
  };
  const time = (name, label) => isoTime(params.get(name) || '', label);
  const kind = QUOTE_KIND[params.get('type') || 'call'];
  if (!kind) throw invalid('Type must be call, lock or put.');
  if (!CONFIGS.includes(params.get('config') || 'SXM-IB')) throw invalid(`Config must be one of ${CONFIGS.join(', ')}.`);
  const referenceType = params.get('reference_type') || undefined;
  if (referenceType && !REFERENCE_TYPES.includes(referenceType)) throw invalid(`Reference type must be one of ${REFERENCE_TYPES.join(', ')}.`);
  const strike = number('strike');
  return {
    kind, gpuModel: params.get('gpu') || '', region: params.get('region') || 'US East', gpus: number('count'),
    windowStart: time('start', 'Start'), windowEnd: time('end', 'End'),
    ...(kind === 'cap' ? { capRate: strike, claimBy: params.get('claim_by') ? time('claim_by', 'Claim by') : undefined, referenceType } : {}),
    ...(kind === 'floor_indicative' ? { floorRate: strike } : {}),
  };
}

/** Route body for GET /api/quote at real time; `db()` resolves the database the quotes are stored in. Returns { status, body }. */
export async function quoteRoute(url, { db, now = Date.now }) {
  try {
    const request = quoteRequestFromQuery(url.searchParams);
    const store = await db();
    const started = performance.now();
    const quote = quoteStandIn(store, request, { at: now() });
    return { status: 200, body: { ...quote, computeMs: Math.round((performance.now() - started) * 1000) / 1000 } };
  } catch (error) {
    if (error instanceof PlatformError) return { status: error.status, body: { error: error.message, code: error.code } };
    throw error;
  }
}
