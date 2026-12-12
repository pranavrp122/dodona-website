/**
 * Quote service: prices a cap, fixed price or indicative floor through the engine and stores the quote with its full
 * input and output, so it can be read back and replayed to the same result. Time is always passed in by the caller
 * (the console uses each account's own clock; the public calculator, the API and agents use real time).
 */
import { get, insert, newId } from '../db.mjs';
import { PlatformError, invalid, notFound, text, isoTime } from '../validate.mjs';
import { freshRate } from '../rates/feed.mjs';
import { resolveParams } from '../rates/params-store.mjs';
import { activeCurve } from '../rates/curves.mjs';
import { seedPostedRates } from '../rates/neocloud-rates.mjs';
import { PricingError } from '../engine/engine.mjs';
import { LIMITS } from './config.mjs';
import { engineInput, runEngine, quoteSummary, QUOTE_KINDS } from './quote-terms.mjs';
import { standInFor } from './stand-ins.mjs';

// a boundary guard so fee totals stay far inside safe integers; larger blocks go through a quote request
export const MAX_QUOTE_GPUS = 10_000;

const iso = ms => new Date(ms).toISOString();

function atMs(at) {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) throw invalid('The quote time is not a valid time.');
  return ms;
}

/** An engine rejection as the platform's error: HTTP 422 with the spec 4.9 code. */
function rejection(error) {
  if (error instanceof PricingError) return Object.assign(new PlatformError(422, error.code, error.message), { param: error.param });
  if (error instanceof RangeError) return invalid(error.message);
  return error;
}

function terms(request) {
  if (!request || typeof request !== 'object') throw invalid('Quote details are missing.');
  if (!QUOTE_KINDS.includes(request.kind)) throw invalid(`Kind must be one of ${QUOTE_KINDS.join(', ')}.`);
  const gpus = request.gpus;
  if (!Number.isSafeInteger(gpus) || gpus < 1 || gpus > MAX_QUOTE_GPUS) throw invalid(`GPU count must be a whole number from 1 to ${MAX_QUOTE_GPUS}.`);
  const instant = (value, name) => (typeof value === 'number' && Number.isFinite(value) ? iso(value) : isoTime(value, name));
  return {
    ...request, gpuModel: text(request.gpuModel, 'GPU model', { max: 40 }), region: text(request.region, 'Region', { max: 40 }),
    windowStart: instant(request.windowStart, 'Start'), windowEnd: instant(request.windowEnd, 'End'),
    claimBy: request.claimBy == null ? undefined : instant(request.claimBy, 'Claim by'),
  };
}

/**
 * Prices and stores a quote. request: { kind ('cap' | 'fixed' | 'floor_indicative'), gpuModel, region, gpus, windowStart,
 * windowEnd, supplierId?, claimBy?, capRate?, floorRate?, referenceType?, claimIncrementGpus?, supplierFeePerGpuHour? }.
 * With no supplier the stand-in for that GPU model and region is used. A missing cap or floor rate is the posted rate.
 * Throws RATE_STALE when the posted rate is older than `max_rate_age_hours`, and the engine's 4.9 codes, all as HTTP 422.
 */
export function createQuote(db, request, { at, accountId = null }) {
  const t = terms(request);
  const nowMs = atMs(at);
  const supplierId = t.supplierId ?? standInFor(t.gpuModel, t.region)?.supplierId;
  if (!supplierId) throw invalid(`No supplier posts a rate for ${t.gpuModel} in ${t.region}.`, 'no_supplier');
  const key = { supplierId, gpuModel: t.gpuModel, region: t.region };
  const rate = freshRate(db, key, { at: nowMs, maxRateAgeHours: LIMITS.max_rate_age_hours.value });
  const params = resolveParams(db, { ...key, at: nowMs });
  const market = { asOf: nowMs, rateMicro: rate.rateMicro, forwardPoints: activeCurve(db, key, nowMs) };
  let input;
  let output;
  try {
    input = engineInput(t, market, params);
    output = runEngine(t.kind, input);
  } catch (error) { throw rejection(error); }
  const row = {
    id: newId('q'), kind: t.kind, supplier_id: supplierId, account_id: accountId, gpu_model: t.gpuModel, region: t.region,
    input_json: JSON.stringify(input), output_json: JSON.stringify(output), model_id: output.model_id, params_version: output.params_version,
    rate_micro: rate.rateMicro, rate_effective_at: rate.effectiveAt,
    fee_total_micro: output.fee_total_micro ?? null, platform_fee_micro: output.platform_fee_micro ?? null, supplier_fee_micro: output.supplier_fee_micro ?? null,
    fixed_rate_micro: output.fixed_rate_micro ?? null, deposit_micro: output.deposit_micro ?? null,
    bookable: t.kind === 'floor_indicative' ? 0 : 1, as_of: input.as_of, expires_at: iso(nowMs + LIMITS.quote_ttl_seconds.value * 1000),
  };
  insert(db, 'quotes', row, input.as_of);
  return quoteView(get(db, 'SELECT * FROM quotes WHERE id = ?', row.id));
}

/** Tops up the stand-in suppliers' sample rates at `at` (their feed keeps pace with any clock), then prices and stores. */
export function quoteStandIn(db, request, { at, accountId = null }) {
  seedPostedRates(db, atMs(at));
  return createQuote(db, request, { at, accountId });
}

/** A stored quote as every surface shows it: the summary plus who asked and when it was stored. */
export function quoteView(row) {
  return {
    ...quoteSummary({
      id: row.id, kind: row.kind, input: JSON.parse(row.input_json), output: JSON.parse(row.output_json), supplierId: row.supplier_id,
      gpuModel: row.gpu_model, region: row.region, rateMicro: row.rate_micro, rateAsOf: row.rate_effective_at, expiresAt: row.expires_at, bookable: row.bookable === 1,
    }),
    accountId: row.account_id, createdAt: row.created_at,
  };
}

const quoteRow = (db, id) => (typeof id === 'string' && id.length <= 40 ? get(db, 'SELECT * FROM quotes WHERE id = ?', id) : null);

/** Reads a stored quote. */
export function getQuote(db, id) {
  const row = quoteRow(db, id);
  if (!row) throw notFound('No quote with that id.');
  return quoteView(row);
}

/** Re-prices a stored quote from its stored input. `identical` is true when the output matches the stored one byte for byte. */
export function replayQuote(db, id) {
  const row = quoteRow(db, id);
  if (!row) throw notFound('No quote with that id.');
  const output = JSON.stringify(runEngine(row.kind, JSON.parse(row.input_json)));
  return { id: row.id, identical: output === row.output_json, output: JSON.parse(output) };
}

/** Booking-time check: refuses a quote used after `quote_ttl_seconds` with QUOTE_EXPIRED. */
export function assertQuoteLive(quote, at) {
  if (atMs(at) > Date.parse(quote.expiresAt)) throw new PlatformError(422, 'QUOTE_EXPIRED', 'This quote has expired. Ask for a new one.');
  return quote;
}

/** Booking-time check: refuses with REQUOTE_REQUIRED when the posted rate has moved more than `requote_threshold` since the quote. */
export function assertRateUnmoved(db, quote, at) {
  const key = { supplierId: quote.supplierId, gpuModel: quote.gpu, region: quote.region };
  const latest = freshRate(db, key, { at: atMs(at), maxRateAgeHours: LIMITS.max_rate_age_hours.value });
  const moved = Math.abs(latest.rateMicro - quote.rateMicro) / quote.rateMicro;
  if (moved > LIMITS.requote_threshold.value) throw new PlatformError(422, 'REQUOTE_REQUIRED', 'The supplier’s posted rate has moved since this quote. Ask for a new one.');
  return latest;
}
