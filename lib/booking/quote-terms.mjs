/**
 * Pure quote helpers shared by the server's quote service and the browser calculators, so both price the same way:
 * parameter assembly and params_version, the engine input, the fee lines, claim-by options and a summary of a quote.
 * No I/O, no clock. Safe to load as a browser module.
 */
import { MODEL_PARAMS, RESERVATION_PARAMS, COMMERCIAL_PARAMS, LIMITS, LIFECYCLE_PARAMS, PARAMS_VERSION, valuesOf } from './config.mjs';
import { priceCap, priceFixed, priceFloorIndicative } from '../engine/engine.mjs';
import { roundHalfUp, ceilMicro, toMicro } from '../money.mjs';

export const QUOTE_KINDS = Object.freeze(['cap', 'fixed', 'floor_indicative']);
export const MODEL_PARAM_NAMES = Object.freeze(Object.keys(MODEL_PARAMS));
export const SUPPLIER_PARAM_NAMES = Object.freeze(['p_no_show', 'loss_max', 'tau_days', 'supplier_markup', 'forward_margin', 'deposit_rate']);
const PLATFORM_PARAM_NAMES = ['take', 'min_fee'];
const LIMIT_NAMES = ['max_window_days', 'max_start_days_ahead', 'min_lead_hours', 'min_cap_ratio', 'max_cap_ratio'];
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;

/** Claim-by presets the calculators offer, in days before the window; 1 day is the latest a claim can be. */
export const CLAIM_PRESET_DAYS = Object.freeze([1, 3, 7, 14]);
export const DEFAULT_CLAIM_LEAD_HOURS = LIFECYCLE_PARAMS.default_claim_lead_hours.value;
export const QUOTE_TTL_SECONDS = LIMITS.quote_ttl_seconds.value;

const SUPPLIER_DEFAULTS = { ...valuesOf(RESERVATION_PARAMS), ...valuesOf(COMMERCIAL_PARAMS) };
const tag = version => (version == null ? 'default' : `v${version}`);

/**
 * The parameters for one supplier, GPU model and region: model values (one stored row or the defaults), supplier values
 * (each a stored row or its default) and the platform values, with each value's source and a params_version naming
 * exactly which rows were used.
 */
export function assembleParams({ supplierId, gpuModel, region, model = null, supplier = null }) {
  const modelParams = model ? model.params : valuesOf(MODEL_PARAMS);
  const modelSource = model ? model.source : MODEL_PARAMS.sigma.source;
  const values = {};
  const sources = {};
  for (const name of SUPPLIER_PARAM_NAMES) {
    const stored = supplier?.versions?.[name] != null;
    values[name] = stored ? supplier.values[name] : SUPPLIER_DEFAULTS[name];
    sources[name] = stored ? supplier.sources[name] : 'placeholder';
  }
  const platform = Object.fromEntries(PLATFORM_PARAM_NAMES.map(name => [name, COMMERCIAL_PARAMS[name].value]));
  const allSources = {
    ...Object.fromEntries(MODEL_PARAM_NAMES.map(name => [name, modelSource])),
    ...sources,
    ...Object.fromEntries(PLATFORM_PARAM_NAMES.map(name => [name, COMMERCIAL_PARAMS[name].source])),
  };
  // platform values always come from the defaults, so the defaults version is always part of the string
  const paramsVersion = [
    `model:${gpuModel}/${region}@${tag(model?.version)}`,
    `supplier:${supplierId}[${SUPPLIER_PARAM_NAMES.map(name => `${name}@${tag(supplier?.versions?.[name])}`).join(',')}]`,
    `defaults:${PARAMS_VERSION}`,
  ].join(';');
  return {
    modelParams: { ...modelParams },
    commercialParams: { ...values, ...platform },
    sources: allSources,
    placeholders: Object.values(allSources).includes('placeholder'),
    paramsVersion,
  };
}

/** The engine's limits from section 5. */
export const engineLimits = () => Object.fromEntries(LIMIT_NAMES.map(name => [name, LIMITS[name].value]));

const iso = ms => new Date(ms).toISOString();
const timeMs = (value, name) => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`${name} must be a valid time.`);
  return ms;
};

/**
 * The engine input for a quote, a plain JSON object that replays to the same output.
 * terms: { kind, gpus, windowStart, windowEnd, claimBy?, capRate?, floorRate?, referenceType?, claimIncrementGpus?, supplierFeePerGpuHour?,
 * cancellationSchedule? (the supplier's schedule; all zeros by default) }
 * market: { asOf, rateMicro, forwardPoints? }, params: from assembleParams.
 */
export function engineInput(terms, market, params) {
  if (!QUOTE_KINDS.includes(terms.kind)) throw new RangeError(`Kind must be one of ${QUOTE_KINDS.join(', ')}.`);
  const start = timeMs(terms.windowStart, 'Window start');
  const input = {
    as_of: iso(timeMs(market.asOf, 'Quote time')),
    window_start: iso(start),
    window_end: iso(timeMs(terms.windowEnd, 'Window end')),
    gpus: terms.gpus,
    posted_rate: market.rateMicro / 1e6,
    forward: market.forwardPoints ? { manual_points: market.forwardPoints } : 'flat',
    model_params: params.modelParams,
    commercial_params: params.commercialParams,
    limits: engineLimits(),
    param_sources: params.sources,
    params_version: params.paramsVersion,
  };
  // with no cap or floor given, the strike is the supplier's posted rate to the cent
  const posted = Math.round(market.rateMicro / 1e4) / 100;
  if (terms.kind === 'fixed') return input;
  if (terms.kind === 'floor_indicative') return { ...input, floor_rate: terms.floorRate ?? posted };
  const claimBy = terms.claimBy == null ? start - DEFAULT_CLAIM_LEAD_HOURS * HOUR_MS : timeMs(terms.claimBy, 'Claim-by time');
  return {
    ...input,
    reference_type: terms.referenceType ?? 'supplier_posted',
    claim_by: iso(claimBy),
    claim_increment_gpus: terms.claimIncrementGpus ?? 1,
    cap_rate: terms.capRate ?? posted,
    cancellation_schedule: (terms.cancellationSchedule ?? LIFECYCLE_PARAMS.cancellation_schedule.value).map(row => ({ ...row })),
    ...(terms.supplierFeePerGpuHour == null ? {} : { supplier_fee_per_gpu_hour: terms.supplierFeePerGpuHour }),
  };
}

/** Runs the engine for an input built by engineInput. */
export function runEngine(kind, input) {
  if (kind === 'cap') return priceCap(input);
  if (kind === 'fixed') return priceFixed(input);
  if (kind === 'floor_indicative') return priceFloorIndicative(input);
  throw new RangeError(`Kind must be one of ${QUOTE_KINDS.join(', ')}.`);
}

/** The cap fee split into the price-cap part and the capacity-reservation part (by option share), and Dodona's share. */
export function feeLines(output) {
  const total = output.fee_total_micro;
  const priceCapMicro = output.option_share == null ? 0 : roundHalfUp(total * output.option_share);
  return { totalMicro: total, priceCapMicro, reservationMicro: total - priceCapMicro, platformMicro: output.platform_fee_micro, supplierMicro: output.supplier_fee_micro };
}

/** The same cap priced at each claim-by preset; a preset outside the claim-by limits is marked unavailable. */
export function claimOptions(input, days = CLAIM_PRESET_DAYS) {
  const start = Date.parse(input.window_start);
  return days.map(d => {
    const claimBy = iso(start - d * DAY_MS);
    try {
      const out = priceCap({ ...input, claim_by: claimBy });
      return { days: d, claimBy, available: true, feeTotalMicro: out.fee_total_micro, gross: out.gross };
    } catch (error) {
      if (error.code !== 'CLAIM_BY_INVALID') throw error;
      return { days: d, claimBy, available: false, feeTotalMicro: null, gross: null };
    }
  });
}

/** Plain words for each engine warning, used on every surface that shows a quote. */
export const WARNING_TEXT = Object.freeze({
  IN_THE_MONEY: 'This cap is below the supplier’s current rate, so part of the fee pays for savings you would see from the first hour.',
  PLACEHOLDER_PARAMS: 'Some model settings are not yet calibrated on real supplier data, so treat this fee as an illustration.',
  REFUND_NOT_PRICED: 'The cancellation schedule refunds part of the fee, and the model does not price that refund.',
});

/** Every value a calculator, the API or an agent shows for a quote, from the stored input and output. */
export function quoteSummary({ id = null, kind, input, output, supplierId, gpuModel, region, rateMicro, rateAsOf, expiresAt = null, bookable = kind !== 'floor_indicative' }) {
  const gpuHours = kind === 'floor_indicative'
    ? input.gpus * (Date.parse(input.window_end) - Date.parse(input.window_start)) / HOUR_MS
    : output.quantity_gpu_hours;
  const strike = kind === 'cap' ? input.cap_rate : kind === 'fixed' ? output.fixed_rate_micro / 1e6 : input.floor_rate;
  const fee = kind === 'cap' ? { ...feeLines(output), perGpuHour: output.gross, source: output.fee_source }
    : kind === 'floor_indicative' ? { totalMicro: ceilMicro(output.per_hour * gpuHours), perGpuHour: output.per_hour, indicative: true }
      : null;
  const computeIfUsedMicro = roundHalfUp(toMicro(strike) * gpuHours);
  return {
    id, kind, bookable, modelId: output.model_id, paramsVersion: output.params_version,
    supplierId, gpu: gpuModel, region, count: input.gpus, start: input.window_start, end: input.window_end,
    claimBy: input.claim_by ?? null, claimLeadDays: output.lead_days ?? null, referenceType: input.reference_type ?? null,
    gpuHours, postedRate: rateMicro / 1e6, rateMicro, rateAsOf, forward: output.f_avg, strike,
    fee, payNowMicro: kind === 'cap' ? fee.totalMicro : 0, depositMicro: output.deposit_micro ?? null,
    computeIfUsedMicro, breakEven: kind === 'cap' ? output.break_even : kind === 'floor_indicative' ? strike - output.per_hour : null,
    paramSource: output.warnings.some(w => w.code === 'PLACEHOLDER_PARAMS') ? 'placeholder' : 'calibrated',
    warnings: output.warnings.map(w => ({ code: w.code, text: WARNING_TEXT[w.code] || w.message })),
    asOf: input.as_of, expiresAt,
    claimOptions: kind === 'cap' ? claimOptions(input) : null,
    output,
  };
}
