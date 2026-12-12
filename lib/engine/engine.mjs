/**
 * Pricing engine interface (spec 4.1): priceCap, priceFixed, priceFloorIndicative over `capstrip-ou-jump-v1`.
 * Inputs are plain JSON objects with ISO 8601 instants, so a stored input replays to byte-identical output.
 * Pure: no I/O, no clock reads, no randomness. Limits and parameters come only from the input.
 */
import {
  buckets, quoteCap, quoteCapFixedStrike, quoteFixed, floorIndicative, manualCurve, impliedFlatVol,
} from './capstrip.mjs';
import { ceilMicro, roundHalfUp } from '../money.mjs';

export const MODEL_ID = 'capstrip-ou-jump-v1';
export const REFERENCE_TYPES = Object.freeze(['supplier_posted', 'fixed_strike']);

export const ERROR_CODES = Object.freeze({
  WINDOW_INVALID: 'WINDOW_INVALID',
  CLAIM_BY_INVALID: 'CLAIM_BY_INVALID',
  CAP_OUT_OF_RANGE: 'CAP_OUT_OF_RANGE',
  CLAIM_QUANTITY_INVALID: 'CLAIM_QUANTITY_INVALID',
  INPUT_INVALID: 'INPUT_INVALID',
});

export const WARNING_CODES = Object.freeze({
  IN_THE_MONEY: 'IN_THE_MONEY',
  PLACEHOLDER_PARAMS: 'PLACEHOLDER_PARAMS',
  REFUND_NOT_PRICED: 'REFUND_NOT_PRICED',
});

/** A rejected quote: HTTP 422 with a spec 4.9 code and the offending input field. */
export class PricingError extends Error {
  constructor(code, message, param = null) {
    super(message);
    this.name = 'PricingError';
    this.code = code;
    this.param = param;
    this.status = 422;
  }
}

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const MODEL_NAMES = ['sigma', 'kappa', 'lam', 'mu_j', 'delta_j'];
const CAP_COMMERCIAL_NAMES = ['p_no_show', 'loss_max', 'tau_days', 'supplier_markup', 'take', 'min_fee'];
const FIXED_COMMERCIAL_NAMES = ['forward_margin', 'deposit_rate'];
const LIMIT_NAMES = ['max_window_days', 'max_start_days_ahead', 'min_lead_hours', 'min_cap_ratio', 'max_cap_ratio'];

const invalid = (message, param) => new PricingError(ERROR_CODES.INPUT_INVALID, message, param);

function instant(value, name) {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) throw invalid(`${name} must be an ISO 8601 instant with a zone`, name);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw invalid(`${name} is not a valid instant`, name);
  return ms;
}

function number(value, name, { min = -Infinity, max = Infinity, minExclusive = false, maxExclusive = false } = {}) {
  const ok = typeof value === 'number' && Number.isFinite(value)
    && (minExclusive ? value > min : value >= min) && (maxExclusive ? value < max : value <= max);
  if (!ok) throw invalid(`${name} must be a number in ${minExclusive ? '(' : '['}${min}, ${max}${maxExclusive ? ')' : ']'}, got ${value}`, name);
  return value;
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid(`${name} must be a positive integer, got ${value}`, name);
  return value;
}

function paramsVersion(input) {
  if (typeof input.params_version !== 'string' || input.params_version === '') throw invalid('params_version is required', 'params_version');
  return input.params_version;
}

function group(input, key, names) {
  const source = input[key];
  if (!source || typeof source !== 'object') throw invalid(`${key} is required`, key);
  return Object.fromEntries(names.map(name => [name, source[name]]));
}

function modelParams(input) {
  const p = group(input, 'model_params', MODEL_NAMES);
  for (const name of ['sigma', 'kappa', 'lam', 'delta_j']) number(p[name], `model_params.${name}`, { min: 0 });
  number(p.mu_j, 'model_params.mu_j');
  return p;
}

function capCommercial(input) {
  const c = group(input, 'commercial_params', CAP_COMMERCIAL_NAMES);
  number(c.p_no_show, 'commercial_params.p_no_show', { min: 0, max: 1 });
  number(c.loss_max, 'commercial_params.loss_max', { min: 0, max: 1 });
  number(c.tau_days, 'commercial_params.tau_days', { min: 0, minExclusive: true });
  number(c.supplier_markup, 'commercial_params.supplier_markup', { min: 0 });
  number(c.take, 'commercial_params.take', { min: 0, max: 1, maxExclusive: true });
  number(c.min_fee, 'commercial_params.min_fee', { min: 0 });
  return c;
}

function limits(input) {
  const l = group(input, 'limits', LIMIT_NAMES);
  for (const name of LIMIT_NAMES) number(l[name], `limits.${name}`, { min: 0 });
  return l;
}

/** Forward curve from posted_rate and forward ('flat' or { manual_points }). futures_ratio needs a licensed feed. */
function forwardCurve(input) {
  const spot = number(input.posted_rate, 'posted_rate', { min: 0, minExclusive: true });
  const spec = input.forward ?? 'flat';
  if (spec === 'flat') return () => spot;
  if (spec === 'futures_ratio' || spec?.type === 'futures_ratio') throw invalid('futures_ratio forward needs a licensed index feed, none is configured', 'forward');
  const points = spec?.manual_points;
  if (!Array.isArray(points) || points.length === 0) throw invalid('forward must be "flat" or { manual_points: [[days_ahead, multiplier], ...] }', 'forward');
  points.forEach((point, i) => {
    if (!Array.isArray(point)) throw invalid(`forward.manual_points[${i}] must be [days_ahead, multiplier]`, 'forward');
    number(point[0], `forward.manual_points[${i}][0]`, { min: i === 0 ? 0 : points[i - 1][0], minExclusive: i > 0 });
    number(point[1], `forward.manual_points[${i}][1]`, { min: 0, minExclusive: true });
  });
  return manualCurve(spot, points);
}

function checkWindow(asOf, start, end, l) {
  if (!(start < end)) throw new PricingError(ERROR_CODES.WINDOW_INVALID, 'window_start must be before window_end', 'window_end');
  if (start < asOf) throw new PricingError(ERROR_CODES.WINDOW_INVALID, 'window_start is in the past', 'window_start');
  if (end - start > l.max_window_days * DAY_MS) throw new PricingError(ERROR_CODES.WINDOW_INVALID, `window is longer than ${l.max_window_days} days`, 'window_end');
  if (start - asOf > l.max_start_days_ahead * DAY_MS) throw new PricingError(ERROR_CODES.WINDOW_INVALID, `window_start is more than ${l.max_start_days_ahead} days ahead`, 'window_start');
}

function checkClaimBy(asOf, start, claimBy, l) {
  if (claimBy < asOf) throw new PricingError(ERROR_CODES.CLAIM_BY_INVALID, 'claim_by is before as_of', 'claim_by');
  if (claimBy > start - l.min_lead_hours * HOUR_MS) throw new PricingError(ERROR_CODES.CLAIM_BY_INVALID, `claim_by must be at least ${l.min_lead_hours} hours before window_start`, 'claim_by');
}

function checkStrike(rate, fAvg, l, name) {
  if (rate < l.min_cap_ratio * fAvg || rate > l.max_cap_ratio * fAvg) {
    throw new PricingError(ERROR_CODES.CAP_OUT_OF_RANGE, `${name} must be between ${l.min_cap_ratio} and ${l.max_cap_ratio} times the forward ${fAvg}`, name);
  }
}

function windowForwardAverage(asOf, start, end, fwd) {
  return buckets(asOf, start, end).reduce((acc, [t, w]) => acc + w * fwd(t), 0);
}

function placeholderWarning(input, names) {
  const sources = input.param_sources ?? {};
  // a parameter with no recorded source is treated as uncalibrated
  const flagged = names.filter(name => (sources[name] ?? 'placeholder') === 'placeholder');
  return flagged.length === 0 ? [] : [{ code: WARNING_CODES.PLACEHOLDER_PARAMS, message: 'Some parameters are uncalibrated placeholders, so this fee is an illustration.', params: flagged }];
}

function refundWarning(input) {
  const schedule = input.cancellation_schedule ?? [];
  if (!Array.isArray(schedule)) throw invalid('cancellation_schedule must be an array', 'cancellation_schedule');
  schedule.forEach((row, i) => number(row?.refund_fraction, `cancellation_schedule[${i}].refund_fraction`, { min: 0, max: 1 }));
  return schedule.some(row => row.refund_fraction !== 0)
    ? [{ code: WARNING_CODES.REFUND_NOT_PRICED, message: 'The cancellation schedule refunds part of the fee, and the model does not price that refund.' }]
    : [];
}

/** Parses and checks a cap input in guardrail order: input shape, window, claim-by, quantity, cap range. */
function capInput(input) {
  const referenceType = input.reference_type ?? 'supplier_posted';
  if (!REFERENCE_TYPES.includes(referenceType)) throw invalid(`reference_type must be one of ${REFERENCE_TYPES.join(', ')}`, 'reference_type');
  const v = {
    referenceType,
    asOf: instant(input.as_of, 'as_of'),
    start: instant(input.window_start, 'window_start'),
    end: instant(input.window_end, 'window_end'),
    claimBy: instant(input.claim_by, 'claim_by'),
    gpus: positiveInteger(input.gpus, 'gpus'),
    increment: positiveInteger(input.claim_increment_gpus, 'claim_increment_gpus'),
    K: number(input.cap_rate, 'cap_rate', { min: 0, minExclusive: true }),
    fwd: forwardCurve(input),
    p: modelParams(input),
    c: capCommercial(input),
    paramsVersion: paramsVersion(input),
  };
  const l = limits(input);
  checkWindow(v.asOf, v.start, v.end, l);
  checkClaimBy(v.asOf, v.start, v.claimBy, l);
  if (v.gpus % v.increment !== 0) throw new PricingError(ERROR_CODES.CLAIM_QUANTITY_INVALID, `gpus must be a multiple of claim_increment_gpus (${v.increment})`, 'gpus');
  checkStrike(v.K, windowForwardAverage(v.asOf, v.start, v.end, v.fwd), l, 'cap_rate');
  return v;
}

/** Supplier-set fee per GPU-hour (4.6): charged amounts, with the model's own fee kept beside them. */
function overrideFee(q, input, take, implied) {
  const gross = number(input.supplier_fee_per_gpu_hour, 'supplier_fee_per_gpu_hour', { min: 0, minExclusive: true });
  const feeTotal = ceilMicro(gross * q.quantity_gpu_hours, 'fee_total');
  const platform = roundHalfUp(feeTotal * take);
  return {
    charged: { gross, fee_total_micro: feeTotal, platform_fee_micro: platform, supplier_fee_micro: feeTotal - platform, implied_flat_vol: implied(gross) },
    model_fee: {
      gross: q.gross, fee_total_micro: q.fee_total_micro, platform_fee_micro: q.platform_fee_micro,
      supplier_fee_micro: q.supplier_fee_micro, break_even: q.break_even, implied_flat_vol: q.implied_flat_vol,
    },
  };
}

/**
 * Prices a price cap. reference_type supplier_posted bills each hour at min(cap, posted rate);
 * fixed_strike bills a claimed hour at the cap with one claim decision at claim_by (spec 4.5a).
 */
export function priceCap(input) {
  const { referenceType, asOf, start, end, claimBy, gpus, K, fwd, p, c, paramsVersion: version } = capInput(input);
  const fixedStrike = referenceType === 'fixed_strike';
  const q = fixedStrike ? quoteCapFixedStrike(asOf, start, end, claimBy, gpus, K, fwd, p, c) : quoteCap(asOf, start, end, claimBy, gpus, K, fwd, p, c);
  const implied = target => (fixedStrike
    ? impliedFlatVol([[q.t_claim_years, 1]], () => q.f_avg, K, target)
    : impliedFlatVol(buckets(asOf, start, end), fwd, K, target));
  const hasOverride = input.supplier_fee_per_gpu_hour !== undefined && input.supplier_fee_per_gpu_hour !== null;
  const override = hasOverride ? overrideFee(q, input, c.take, implied) : null;
  const fee = override ? override.charged : q;
  const warnings = [
    ...(q.in_the_money ? [{ code: WARNING_CODES.IN_THE_MONEY, message: 'The cap is below the expected rate, so part of the fee is intrinsic value.' }] : []),
    ...placeholderWarning(input, [...MODEL_NAMES, ...CAP_COMMERCIAL_NAMES]),
    ...refundWarning(input),
  ];
  return {
    model_id: MODEL_ID, params_version: version, kind: 'cap', reference_type: referenceType,
    fee_source: override ? 'supplier_override' : 'model',
    quantity_gpu_hours: q.quantity_gpu_hours, n_buckets: q.n_buckets, f_avg: q.f_avg, lead_days: q.lead_days,
    t_claim_years: fixedStrike ? q.t_claim_years : null,
    option_leg: q.option_leg, reservation_leg: q.reservation_leg, cost: q.cost, gross: fee.gross,
    option_share: q.option_share, break_even: K + fee.gross,
    fee_total_micro: fee.fee_total_micro, platform_fee_micro: fee.platform_fee_micro, supplier_fee_micro: fee.supplier_fee_micro,
    intrinsic: q.intrinsic, in_the_money: q.in_the_money, implied_flat_vol: fee.implied_flat_vol,
    delta: q.delta, vega: q.vega,
    p_itm: fixedStrike ? q.p_itm : null, p_unclaimed: fixedStrike ? q.p_unclaimed : null,
    model_fee: override ? override.model_fee : null,
    warnings,
  };
}

/** Prices a fixed-price contract: forward plus margin, rounded up to the cent, and the buyer's deposit. */
export function priceFixed(input) {
  const asOf = instant(input.as_of, 'as_of');
  const start = instant(input.window_start, 'window_start');
  const end = instant(input.window_end, 'window_end');
  const gpus = positiveInteger(input.gpus, 'gpus');
  const fwd = forwardCurve(input);
  const c = group(input, 'commercial_params', FIXED_COMMERCIAL_NAMES);
  number(c.forward_margin, 'commercial_params.forward_margin', { min: 0 });
  number(c.deposit_rate, 'commercial_params.deposit_rate', { min: 0, max: 1 });
  const version = paramsVersion(input);
  checkWindow(asOf, start, end, limits(input));

  const q = quoteFixed(asOf, start, end, gpus, fwd, c.forward_margin, c.deposit_rate);
  return {
    model_id: MODEL_ID, params_version: version, kind: 'fixed',
    quantity_gpu_hours: q.quantity_gpu_hours, f_avg: q.f_avg,
    fixed_rate_micro: q.fixed_rate_micro, deposit_micro: q.deposit_micro,
    warnings: placeholderWarning(input, FIXED_COMMERCIAL_NAMES),
  };
}

/** Indicative price-floor value per GPU-hour. Never bookable in v1 (D7). */
export function priceFloorIndicative(input) {
  const asOf = instant(input.as_of, 'as_of');
  const start = instant(input.window_start, 'window_start');
  const end = instant(input.window_end, 'window_end');
  const K = number(input.floor_rate, 'floor_rate', { min: 0, minExclusive: true });
  const fwd = forwardCurve(input);
  const p = modelParams(input);
  const version = paramsVersion(input);
  const l = limits(input);
  checkWindow(asOf, start, end, l);
  const fAvg = windowForwardAverage(asOf, start, end, fwd);
  checkStrike(K, fAvg, l, 'floor_rate');

  return {
    model_id: MODEL_ID, params_version: version, kind: 'floor_indicative', indicative: true, bookable: false,
    f_avg: fAvg, per_hour: floorIndicative(asOf, start, end, K, fwd, p),
    warnings: placeholderWarning(input, MODEL_NAMES),
  };
}
