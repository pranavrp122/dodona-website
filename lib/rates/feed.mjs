/** Supplier posted-rate feed: an append-only record of each supplier's on-demand rate per GPU model and region (spec D2, WS2 item 1). */
import { get, insert, newId } from '../db.mjs';
import { PlatformError, invalid, number, text } from '../validate.mjs';

export const REFERENCE_TYPE = 'supplier_posted';
export const DEFAULT_MAX_RATE_AGE_HOURS = 24;
const HOUR_MS = 3600 * 1000;

/** The spec 4.9 rejection for a quote whose posted rate is too old (or missing). */
export const rateStale = message => new PlatformError(422, 'RATE_STALE', message);

function isoTime(value, name) {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw invalid(`${name} must be a valid time.`);
  return new Date(ms).toISOString();
}

function feedKey({ supplierId, gpuModel, region }) {
  return { supplierId: text(supplierId, 'Supplier'), gpuModel: text(gpuModel, 'GPU model'), region: text(region, 'Region') };
}

const view = row => (row ? {
  id: row.id, supplierId: row.supplier_id, gpuModel: row.gpu_model, region: row.region, rateMicro: row.rate_micro,
  indicative: row.indicative === 1, effectiveAt: row.effective_at, label: row.label, createdAt: row.created_at,
} : null);

const LATEST_SQL = `SELECT * FROM rate_feed_entries WHERE supplier_id = ? AND gpu_model = ? AND region = ?`;

/** The newest entry for a supplier, GPU model and region regardless of its effective time, or null. */
export function newestEntry(db, key) {
  const k = feedKey(key);
  return view(get(db, `${LATEST_SQL} ORDER BY effective_at DESC, rowid DESC LIMIT 1`, k.supplierId, k.gpuModel, k.region));
}

/**
 * Appends a posted rate. Effective times must move forward per supplier, GPU model and region, so history is never
 * rewritten: an entry dated at or before the newest one is refused. `indicative` marks a fixed-strike supplier's level.
 * With `fill` (shared sample suppliers only) the entry may go in before later-dated entries, as long as it takes effect
 * after the entry in effect at its time. The caller keeps it from taking effect in the past, so no past answer changes. A sample supplier whose feed
 * holds an entry far ahead (from a console clock or a visitor) can then still post the rate for now.
 */
export function publishRate(db, { supplierId, gpuModel, region, rateMicro, indicative = false, effectiveAt, label = '' }, at = new Date().toISOString(), { fill = false } = {}) {
  const k = feedKey({ supplierId, gpuModel, region });
  number(rateMicro, 'Posted rate in micro-dollars', { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true });
  if (typeof indicative !== 'boolean') throw invalid('Indicative must be true or false.');
  const effective = isoTime(effectiveAt ?? at, 'Effective time');
  const before = fill ? rateAt(db, k, effective) : newestEntry(db, k);
  if (before && effective <= before.effectiveAt) throw invalid('A posted rate must take effect after the newest one for this GPU model and region.', 'rate_backdated');
  const row = {
    id: newId('rate'), supplier_id: k.supplierId, gpu_model: k.gpuModel, region: k.region, rate_micro: rateMicro,
    indicative: indicative ? 1 : 0, effective_at: effective, label: text(label, 'Label', { min: 0, max: 80 }),
  };
  insert(db, 'rate_feed_entries', row, isoTime(at, 'Created time'));
  return fill ? rateAt(db, k, effective) : newestEntry(db, k);
}

/** The entry in effect at `time`: the latest one whose effective time is at or before it. Null before the first entry. */
export function rateAt(db, key, time) {
  const k = feedKey(key);
  return view(get(db, `${LATEST_SQL} AND effective_at <= ? ORDER BY effective_at DESC, rowid DESC LIMIT 1`, k.supplierId, k.gpuModel, k.region, isoTime(time, 'Time')));
}

/** The entry in effect now (or at `at`), indicative entries included, since they feed the forward. */
export const latestRate = (db, key, at = Date.now()) => rateAt(db, key, at);

/** Throws RATE_STALE when there is no entry or it took effect more than `maxRateAgeHours` before `at`. Returns the entry. */
export function assertFresh(entry, { at = Date.now(), maxRateAgeHours = DEFAULT_MAX_RATE_AGE_HOURS } = {}) {
  number(maxRateAgeHours, 'Maximum rate age in hours', { min: 0 });
  if (!entry) throw rateStale('This supplier has not posted a rate for this GPU model and region.');
  const ageMs = Date.parse(isoTime(at, 'Time')) - Date.parse(entry.effectiveAt);
  if (ageMs > maxRateAgeHours * HOUR_MS) throw rateStale(`The latest posted rate is older than ${maxRateAgeHours} hours.`);
  return entry;
}

/** The latest entry, refused with RATE_STALE when it is too old to quote on. */
export const freshRate = (db, key, { at = Date.now(), maxRateAgeHours = DEFAULT_MAX_RATE_AGE_HOURS } = {}) =>
  assertFresh(latestRate(db, key, at), { at, maxRateAgeHours });

/**
 * The rate to bill an hour at: the entry in effect at the start of that hour (spec 3.2). Billing never reads an
 * indicative entry, because a fixed-strike supplier's hours bill at the cap; such an entry, or none at all, is an error.
 */
export function billingRateAt(db, key, hourStart) {
  const entry = rateAt(db, key, hourStart);
  if (!entry) throw new PlatformError(409, 'RATE_MISSING', 'No posted rate was in effect at the start of this hour.');
  if (entry.indicative) throw new PlatformError(409, 'RATE_INDICATIVE', 'An indicative rate is never used for billing.');
  return entry;
}

/** The feed as a `ReferenceRateProvider` of type `supplier_posted`, bound to one database. */
export function referenceRateProvider(db, { maxRateAgeHours = DEFAULT_MAX_RATE_AGE_HOURS } = {}) {
  return Object.freeze({
    type: REFERENCE_TYPE,
    publish: (entry, at) => publishRate(db, entry, at),
    latest: (key, at) => latestRate(db, key, at),
    rateAt: (key, time) => rateAt(db, key, time),
    fresh: (key, at = Date.now()) => freshRate(db, key, { at, maxRateAgeHours }),
    billingRateAt: (key, hourStart) => billingRateAt(db, key, hourStart),
  });
}
