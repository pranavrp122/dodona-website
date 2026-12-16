/**
 * Pricing and booking parameters from spec section 5, each with its source, plus feature flags and fee rates.
 * Every parameter marked placeholder is uncalibrated. Only the flags can be overridden from the environment.
 */

export const PARAMS_VERSION = 'defaults-v1-2026-12-12';

// value sources: placeholder (uncalibrated default), site (current published figure), calibrated, manual, or a decision id
const param = (value, source, overrideBy, note) => Object.freeze(note ? { value, source, override_by: overrideBy, note } : { value, source, override_by: overrideBy });

/** Model parameters, per GPU model and region. */
export const MODEL_PARAMS = Object.freeze({
  sigma: param(0.50, 'placeholder', 'calibration, admin'),
  kappa: param(1.0, 'placeholder', 'calibration, admin'),
  lam: param(2.0, 'placeholder', 'calibration, admin', 'jumps per year'),
  mu_j: param(0.05, 'placeholder', 'calibration, admin'),
  delta_j: param(0.10, 'placeholder', 'calibration, admin'),
});

/** Reservation parameters, per supplier. */
export const RESERVATION_PARAMS = Object.freeze({
  p_no_show: param(0.25, 'placeholder', 'supplier, calibrator'),
  loss_max: param(0.35, 'placeholder', 'supplier'),
  tau_days: param(5, 'placeholder', 'supplier'),
});

/** Commercial parameters. take, delivered_fee_rate and resale_fee_rate are the site's current fees. */
export const COMMERCIAL_PARAMS = Object.freeze({
  supplier_markup: param(0.10, 'placeholder', 'supplier'),
  take: param(0.15, 'site', 'admin'),
  delivered_fee_rate: param(0.01, 'site', 'admin'),
  resale_fee_rate: param(0.05, 'site', 'admin'),
  min_fee: param(0.005, 'placeholder', 'admin', 'dollars per GPU-hour'),
  forward_margin: param(0.03, 'placeholder', 'supplier'),
  deposit_rate: param(0.10, 'placeholder', 'supplier'),
});

/** Contract lifecycle parameters. */
export const LIFECYCLE_PARAMS = Object.freeze({
  advance_tiers: param(Object.freeze([
    Object.freeze({ min_clean_deliveries: 0, fraction: 0.25 }),
    Object.freeze({ min_clean_deliveries: 3, fraction: 0.50 }),
    Object.freeze({ min_clean_deliveries: 10, fraction: 0.75 }),
  ]), 'placeholder', 'admin'),
  cancellation_schedule: param(Object.freeze([Object.freeze({ min_days_before_claim_by: 0, refund_fraction: 0 })]), 'D4', 'supplier', 'all zeros, non-refundable'),
  claim_increment_gpus: param(null, 'D3', 'supplier', 'null means gpus_per_node; 1 for SKUs sold by the single GPU'),
  rate_cap_multiple: param(2.0, 'placeholder', 'admin'),
  min_availability: param(0.99, 'placeholder', 'supplier'),
  dispute_window_hours: param(72, 'placeholder', 'admin'),
  default_claim_lead_hours: param(24, 'placeholder', 'buyer, within limits', 'repo default claim-by is 24 h before start, so the spec 72 h does not apply'),
});

/** Quote and booking limits. */
export const LIMITS = Object.freeze({
  quote_ttl_seconds: param(900, 'site', 'admin', 'matches the 15-minute MCP quotes'),
  max_rate_age_hours: param(24, 'placeholder', 'admin'),
  requote_threshold: param(0.01, 'placeholder', 'admin'),
  min_lead_hours: param(24, 'placeholder', 'supplier'),
  max_window_days: param(31, 'site', 'admin', 'one month is the longest preset'),
  max_start_days_ahead: param(120, 'placeholder', 'admin'),
  min_cap_ratio: param(0.5, 'placeholder', 'admin'),
  max_cap_ratio: param(3.0, 'placeholder', 'admin'),
});

/** Dodona's fee rates (D6): share of retained fee, of billed compute, and of a transfer price. */
export const FEE_RATES = Object.freeze({
  take: COMMERCIAL_PARAMS.take.value,
  delivered_fee_rate: COMMERCIAL_PARAMS.delivered_fee_rate.value,
  resale_fee_rate: COMMERCIAL_PARAMS.resale_fee_rate.value,
});

export const PLATFORM_FEE_SHARE = FEE_RATES.take;

export const FEE_PLANS = Object.freeze(['take_rate', 'bps_notional']);

export const DEFAULT_FLAGS = Object.freeze({
  INDEX_DISPLAY_LICENSED: false,
  FLOOR_BOOKABLE: false,
  RESALE_BOARD_ENABLED: false,
  ALLOW_INDIVIDUAL_BUYERS: true,
  FEE_PLAN: 'take_rate',
});

const BOOLEAN_TEXT = Object.freeze({ true: true, '1': true, false: false, '0': false });

function readBoolean(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return DEFAULT_FLAGS[name];
  const parsed = BOOLEAN_TEXT[String(raw).trim().toLowerCase()];
  if (parsed === undefined) throw new Error(`${name} must be true, false, 1 or 0, got "${raw}"`);
  return parsed;
}

/** Feature flags with overrides from the given environment object (for example process.env). */
export function readFlags(env = {}) {
  const feePlan = env.FEE_PLAN === undefined || env.FEE_PLAN === '' ? DEFAULT_FLAGS.FEE_PLAN : String(env.FEE_PLAN).trim();
  if (!FEE_PLANS.includes(feePlan)) throw new Error(`FEE_PLAN must be one of ${FEE_PLANS.join(', ')}, got "${env.FEE_PLAN}"`);
  return Object.freeze({
    INDEX_DISPLAY_LICENSED: readBoolean(env, 'INDEX_DISPLAY_LICENSED'),
    FLOOR_BOOKABLE: readBoolean(env, 'FLOOR_BOOKABLE'),
    RESALE_BOARD_ENABLED: readBoolean(env, 'RESALE_BOARD_ENABLED'),
    ALLOW_INDIVIDUAL_BUYERS: readBoolean(env, 'ALLOW_INDIVIDUAL_BUYERS'),
    FEE_PLAN: feePlan,
  });
}

/** Plain { name: value } object from a parameter group. */
export function valuesOf(group) {
  return Object.fromEntries(Object.entries(group).map(([name, entry]) => [name, entry.value]));
}

/** Plain { name: source } object from one or more parameter groups. */
export function sourcesOf(...groups) {
  return Object.fromEntries(groups.flatMap(group => Object.entries(group).map(([name, entry]) => [name, entry.source])));
}

const pick = (values, names) => Object.fromEntries(names.map(name => [name, values[name]]));

/** Engine inputs built from the defaults: model and commercial params, limits, sources and the params version. */
export function engineDefaults() {
  const commercial = { ...valuesOf(RESERVATION_PARAMS), ...valuesOf(COMMERCIAL_PARAMS) };
  return {
    params_version: PARAMS_VERSION,
    model_params: valuesOf(MODEL_PARAMS),
    commercial_params: pick(commercial, ['p_no_show', 'loss_max', 'tau_days', 'supplier_markup', 'take', 'min_fee', 'forward_margin', 'deposit_rate']),
    limits: pick(valuesOf(LIMITS), ['max_window_days', 'max_start_days_ahead', 'min_lead_hours', 'min_cap_ratio', 'max_cap_ratio']),
    param_sources: sourcesOf(MODEL_PARAMS, RESERVATION_PARAMS, COMMERCIAL_PARAMS),
    cancellation_schedule: LIFECYCLE_PARAMS.cancellation_schedule.value.map(row => ({ ...row })),
  };
}
