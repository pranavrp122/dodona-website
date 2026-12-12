/**
 * GET /api/quote, priced by the quote service on the cap-strip engine (lib/booking/quotes.mjs). The old index marks
 * (Black-76 on the index forward) are gone: held contracts are marked on the supplier's posted rate in lib/model-value.mjs.
 */
import { performance } from 'node:perf_hooks';
import { PLATFORM_FEE_SHARE } from './booking/config.mjs';
import { quoteStandIn } from './booking/quotes.mjs';
import { PlatformError, invalid, isoTime } from './validate.mjs';

export { PLATFORM_FEE_SHARE };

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
