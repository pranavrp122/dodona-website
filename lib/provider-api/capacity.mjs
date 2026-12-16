/**
 * Capacity ledger (spec WS4): reservable and reserved GPUs per supplier, GPU model, region and UTC day. A booking reserves
 * every day of its window in one transaction or none of them; lapse, cancellation and unclaimed quantity release it.
 */
import { all, get, insert, transaction, update } from '../db.mjs';
import { PlatformError } from '../validate.mjs';

const DAY_MS = 24 * 3600 * 1000;
export const MAX_DAYS_PER_CALL = 400;
export const MAX_GPUS = 1_000_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const fail = (status, code, message, param = null) => Object.assign(new PlatformError(status, code, message), { param });
const bad = (message, param) => fail(400, 'INVALID_REQUEST', message, param);

function name(value, param) {
  if (typeof value !== 'string' || !value.trim() || value.length > 60) throw bad(`${param} must be 1 to 60 characters.`, param);
  return value.trim();
}

function dayOf(value, param) {
  if (typeof value !== 'string' || !DAY.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw bad(`${param} must be a date written as YYYY-MM-DD.`, param);
  return value;
}

function count(value, param, min = 0) {
  if (!Number.isInteger(value) || value < min || value > MAX_GPUS) throw bad(`${param} must be a whole number from ${min} to ${MAX_GPUS}.`, param);
  return value;
}

const view = row => ({ gpuModel: row.gpu_model, region: row.region, day: row.day, reservable: row.reservable, reserved: row.reserved, available: row.reservable - row.reserved });

/**
 * Sets reservable GPUs for days of one GPU model and region. A day already reserved above the new figure is refused
 * with INVALID_STATE and nothing is written.
 */
export function setCapacity(db, supplierId, { gpuModel, region, days }, at = new Date().toISOString()) {
  const model = name(gpuModel, 'gpu_model');
  const place = name(region, 'region');
  if (!Array.isArray(days) || days.length === 0 || days.length > MAX_DAYS_PER_CALL) throw bad(`days must list 1 to ${MAX_DAYS_PER_CALL} days.`, 'days');
  const rows = days.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some(k => !['day', 'reservable'].includes(k))) throw bad('Each day has only day and reservable.', `days[${i}]`);
    return { day: dayOf(entry.day, `days[${i}].day`), reservable: count(entry.reservable, `days[${i}].reservable`) };
  });
  if (new Set(rows.map(r => r.day)).size !== rows.length) throw bad('Each day may appear once.', 'days');
  return transaction(db, () => rows.map(({ day, reservable }, i) => {
    const key = { supplier_id: supplierId, gpu_model: model, region: place, day };
    const existing = get(db, 'SELECT * FROM capacity_days WHERE supplier_id = ? AND gpu_model = ? AND region = ? AND day = ?', supplierId, model, place, day);
    if (!existing) insert(db, 'capacity_days', { ...key, reservable, reserved: 0 }, at);
    else if (reservable < existing.reserved) throw fail(409, 'INVALID_STATE', `${existing.reserved} GPUs are already reserved on ${day}.`, `days[${i}].reservable`);
    else update(db, 'capacity_days', key, { reservable }, at);
    return view(get(db, 'SELECT * FROM capacity_days WHERE supplier_id = ? AND gpu_model = ? AND region = ? AND day = ?', supplierId, model, place, day));
  }));
}

/** Days of one supplier's capacity, optionally for one GPU model and region and between two days inclusive. */
export function listCapacity(db, supplierId, { gpuModel, region, from, to } = {}) {
  const where = ['supplier_id = ?'];
  const args = [supplierId];
  if (gpuModel != null) { where.push('gpu_model = ?'); args.push(name(gpuModel, 'gpu_model')); }
  if (region != null) { where.push('region = ?'); args.push(name(region, 'region')); }
  if (from != null) { where.push('day >= ?'); args.push(dayOf(from, 'from')); }
  if (to != null) { where.push('day <= ?'); args.push(dayOf(to, 'to')); }
  return all(db, `SELECT * FROM capacity_days WHERE ${where.join(' AND ')} ORDER BY gpu_model, region, day LIMIT ${MAX_DAYS_PER_CALL}`, ...args).map(view);
}

/** Every UTC day that [windowStart, windowEnd) touches. */
export function windowDays(windowStart, windowEnd) {
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  if (!Number.isFinite(start)) throw bad('window_start must be a valid time.', 'window_start');
  if (!Number.isFinite(end) || end <= start) throw bad('window_end must be after window_start.', 'window_end');
  const days = [];
  for (let d = Math.floor(start / DAY_MS) * DAY_MS; d < end; d += DAY_MS) days.push(new Date(d).toISOString().slice(0, 10));
  if (days.length > MAX_DAYS_PER_CALL) throw bad(`A window may cover at most ${MAX_DAYS_PER_CALL} days.`, 'window_end');
  return days;
}

function shift(db, { supplierId, gpuModel, region, windowStart, windowEnd, gpus }, sign, at) {
  const model = name(gpuModel, 'gpu_model');
  const place = name(region, 'region');
  const n = count(gpus, 'gpus', 1);
  const days = windowDays(windowStart, windowEnd);
  const guard = sign > 0 ? 'reserved + ? <= reservable' : 'reserved >= ?';
  return transaction(db, () => {
    for (const day of days) {
      const changes = db.prepare(`UPDATE capacity_days SET reserved = reserved + ?, updated_at = ? WHERE supplier_id = ? AND gpu_model = ? AND region = ? AND day = ? AND ${guard}`)
        .run(sign * n, at, supplierId, model, place, day, n).changes;
      if (changes === 1) continue;
      if (sign > 0) throw fail(422, 'CAPACITY_UNAVAILABLE', `Not enough reservable GPUs on ${day}.`, 'gpus');
      throw fail(409, 'INVALID_STATE', `Fewer than ${n} GPUs are reserved on ${day}.`, 'gpus');
    }
    return days;
  });
}

/** Reserves `gpus` on every day of the window, or throws CAPACITY_UNAVAILABLE and reserves nothing. Returns the days. */
export const reserve = (db, request, at = new Date().toISOString()) => shift(db, request, 1, at);

/** Gives back `gpus` on every day of the window; releasing more than is reserved throws INVALID_STATE and changes nothing. */
export const release = (db, request, at = new Date().toISOString()) => shift(db, request, -1, at);
