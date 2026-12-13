/**
 * The seeded neoclouds: who they are, their total GPUs per model and region, and what the capacity ledger
 * (`capacity_days`, written by booking) leaves free. A booking reserves capacity for every day of its window in one
 * transaction; there is no separate confirm step.
 */
import { insert, all, get, newId, parseJson } from './db.mjs';
import { setCapacity, windowDays } from './provider-api/capacity.mjs';
import { conflict } from './validate.mjs';
import { SAMPLE_SUPPLIER_IDS } from './booking/contract-core.mjs';

export const DEFAULT_CAPACITY = Object.freeze([['H100', 'US East', 512], ['H200', 'US East', 128], ['B200', 'US East', 64], ['A100', 'US East', 256]]);
const DAY_MS = 24 * 3600 * 1000;

/** Creates a neocloud with capacity rows [[gpu, region, total], ...]. */
export function createNeocloud(db, { id = newId('nc'), name, capacity = DEFAULT_CAPACITY, ownerAccountId = null, at }) {
  const regions = [...new Set(capacity.map(([, region]) => region))];
  insert(db, 'neoclouds', { id, name, regions_json: JSON.stringify(regions), auto_confirm: 1, webhook_url: '', owner_account_id: ownerAccountId }, at);
  for (const [gpu, region, total] of capacity) insert(db, 'capacity', { neocloud_id: id, gpu, region, total }, at);
  return id;
}

const totalOf = (db, neocloudId, gpu, region) => get(db, 'SELECT total FROM capacity WHERE neocloud_id = ? AND gpu = ? AND region = ?', neocloudId, gpu, region)?.total ?? 0;
const dayRows = (db, neocloudId, gpu, region, days) => new Map(all(db, `SELECT day, reservable, reserved FROM capacity_days WHERE supplier_id = ? AND gpu_model = ? AND region = ?
  AND day >= ? AND day <= ?`, neocloudId, gpu, region, days[0], days.at(-1)).map(r => [r.day, r]));

/** Free GPUs of one model and region across a whole window: the tightest day, a day with no ledger row counting its total. */
export function freeFor(db, neocloudId, { gpu, region, start, end }) {
  const days = windowDays(start, end);
  const total = totalOf(db, neocloudId, gpu, region);
  const rows = dayRows(db, neocloudId, gpu, region, days);
  return Math.min(...days.map(day => (rows.has(day) ? rows.get(day).reservable - rows.get(day).reserved : total)));
}

/**
 * Gets a sample supplier's capacity ledger ready for a console booking of `count` GPUs: days with no row get the
 * neocloud's total, and a day another visitor has filled is raised just enough to fit, so one visitor can never use
 * up the sample board for everyone. Only seeded sample suppliers; a real supplier's capacity is never touched.
 */
export function ensureCapacityDays(db, neocloudId, { gpu, region, start, end, count = 0 }, at) {
  if (!SAMPLE_SUPPLIER_IDS.includes(neocloudId)) return;
  const days = windowDays(start, end);
  const rows = dayRows(db, neocloudId, gpu, region, days);
  const total = totalOf(db, neocloudId, gpu, region);
  const changes = days.flatMap(day => {
    const row = rows.get(day);
    if (!row) return [{ day, reservable: Math.max(total, count) }];
    return row.reservable - row.reserved < count ? [{ day, reservable: row.reserved + count }] : [];
  });
  if (changes.length) setCapacity(db, neocloudId, { gpuModel: gpu, region, days: changes }, at);
}

/**
 * Capacity per (gpu, region) from `from` (a day) to `to` (default one day later): the total, the most reserved on any of
 * those days, and what is free.
 */
export function capacityOf(db, neocloudId, from, to = new Date(Date.parse(from) + DAY_MS).toISOString()) {
  return all(db, 'SELECT gpu, region, total FROM capacity WHERE neocloud_id = ? ORDER BY gpu, region', neocloudId).map(row => {
    const days = windowDays(from, to);
    const reserved = Math.max(0, ...[...dayRows(db, neocloudId, row.gpu, row.region, days).values()].map(r => r.reserved));
    return { gpu: row.gpu, region: row.region, total: row.total, reserved, free: Math.max(row.total - reserved, 0) };
  });
}

/** The sample supplier for a custom order: the first that posts a rate for that GPU and region and has the capacity free. */
export function pickNeocloud(db, { gpu, region, count, start, end }) {
  const candidates = all(db, `SELECT DISTINCT c.neocloud_id AS id FROM capacity c WHERE c.gpu = ? AND c.region = ?
    AND c.neocloud_id IN (${SAMPLE_SUPPLIER_IDS.map(() => '?').join(',')})
    AND EXISTS (SELECT 1 FROM rate_feed_entries r WHERE r.supplier_id = c.neocloud_id AND r.gpu_model = c.gpu AND r.region = c.region)
    ORDER BY c.neocloud_id`, gpu, region, ...SAMPLE_SUPPLIER_IDS);
  // the first with the room free; a sample supplier's capacity tops up at booking, so any of them can take it
  const found = candidates.find(c => freeFor(db, c.id, { gpu, region, start, end }) >= count) ?? candidates[0];
  if (!found) throw conflict(`No neocloud offers ${gpu} in ${region}.`, 'no_capacity');
  return found.id;
}

// API keys for a neocloud are the supplier keys in lib/api/keys.mjs; the old api_key columns here are no longer written.
export function neocloudView(row) {
  return row ? { id: row.id, name: row.name, regions: parseJson(row.regions_json, []) } : null;
}

/** The older webhook-shaped log rows (kept for history); new events are contract events and supplier webhooks. */
export const eventView = row => ({
  id: row.id, orderRef: row.order_ref, direction: row.direction, type: row.type,
  payload: typeof row.payload_json === 'string' ? parseJson(row.payload_json, {}) : row.payload_json, httpStatus: row.http_status, at: row.at,
});
