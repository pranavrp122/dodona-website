/** GPU classes of the compute pool: the seeded class, the buyer's view of the pool, and the operator's create and update. */
import { all, get, insert, update, getMeta, setMeta, parseJson } from '../db.mjs';
import { invalid, number, text, onlyKeys } from '../validate.mjs';

const SEED_FLAG = 'compute_seeded_v1';
const KEY = /^[a-z0-9][a-z0-9-]{1,39}$/;
const MAX_RESOURCES = 2000;
export const LIVE_STATUSES = Object.freeze(['starting', 'running']);

export const SEED_CLASSES = Object.freeze([
  { key: 'rtx5090-32', label: 'RTX 5090, 32 GB', gpu_model: 'RTX 5090', vram_gb: 32, gpu_count: 1, hourly_price: 0.89, resources_json: JSON.stringify({ gpu: { name: ['RTX5090'], count: 1 } }), slots: 1, enabled: 1 },
]);

/** Adds the seeded class once; a class the operator later edits or disables stays as they left it. */
export function seedComputeClasses(db, at) {
  if (getMeta(db, SEED_FLAG)) return;
  for (const row of SEED_CLASSES) if (!get(db, 'SELECT 1 AS x FROM compute_classes WHERE key = ?', row.key)) insert(db, 'compute_classes', row, at);
  setMeta(db, SEED_FLAG, at, at);
}

// a lease holds its slot while it is live and while a stop is still owed to the backend, so no two buyers share a machine
export const inUse = (db, key) => get(db, `SELECT COUNT(*) AS n FROM compute_leases WHERE class_key = ? AND (status IN (${LIVE_STATUSES.map(() => '?').join(',')}) OR stop_pending = 1)`, key, ...LIVE_STATUSES).n;

const specs = row => ({ key: row.key, label: row.label, gpuModel: row.gpu_model, vramGb: row.vram_gb, gpuCount: row.gpu_count, hourlyPrice: row.hourly_price });

/** Enabled classes as a buyer sees them: specs, the price per hour and how many are free. Nothing about where they run. */
export function listPool(db) {
  return all(db, 'SELECT * FROM compute_classes WHERE enabled = 1 ORDER BY hourly_price, key').map(row => ({ ...specs(row), available: Math.max(0, row.slots - inUse(db, row.key)) }));
}

/** Every class with its operator fields, for the admin console. */
export function adminClasses(db) {
  return all(db, 'SELECT * FROM compute_classes ORDER BY key').map(row => ({ ...specs(row), slots: row.slots, inUse: inUse(db, row.key), enabled: row.enabled === 1, resources: parseJson(row.resources_json, {}), updatedAt: row.updated_at }));
}

export function loadClass(db, key) {
  const row = typeof key === 'string' ? get(db, 'SELECT * FROM compute_classes WHERE key = ?', key) : null;
  if (!row) throw invalid('Choose one of the GPU classes in the pool.', 'unknown_class');
  return row;
}

function resourcesJson(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Resources must be an object such as {"gpu":{"name":["RTX5090"],"count":1}}.');
  const json = JSON.stringify(value);
  if (json.length > MAX_RESOURCES) throw invalid(`Resources must be under ${MAX_RESOURCES} characters of JSON.`);
  return json;
}

// the fields a create or update may set, checked one by one
const FIELDS = {
  label: v => ['label', text(v, 'Label', { max: 60 })],
  gpuModel: v => ['gpu_model', text(v, 'GPU model', { max: 40 })],
  vramGb: v => ['vram_gb', number(v, 'VRAM', { min: 1, max: 4096, integer: true })],
  gpuCount: v => ['gpu_count', number(v, 'GPU count', { min: 1, max: 64, integer: true })],
  hourlyPrice: v => ['hourly_price', number(v, 'Hourly price', { min: 0.01, max: 10000 })],
  slots: v => ['slots', number(v, 'Slots', { min: 0, max: 10000, integer: true })],
  enabled: v => { if (typeof v !== 'boolean') throw invalid('Enabled must be true or false.'); return ['enabled', v ? 1 : 0]; },
  resources: v => ['resources_json', resourcesJson(v)],
};
const REQUIRED = ['label', 'gpuModel', 'vramGb', 'gpuCount', 'hourlyPrice', 'slots', 'resources'];

/** POST /api/admin/compute/classes: creates the class when `key` is new (every field needed), otherwise updates the fields sent. */
export function saveClass(db, body, at) {
  onlyKeys(body, ['key', ...Object.keys(FIELDS)]);
  if (typeof body.key !== 'string' || !KEY.test(body.key)) throw invalid('Key must be 2 to 40 lowercase letters, digits or dashes, such as rtx5090-32.');
  const fields = Object.fromEntries(Object.keys(FIELDS).filter(name => body[name] !== undefined).map(name => FIELDS[name](body[name])));
  const existing = get(db, 'SELECT 1 AS x FROM compute_classes WHERE key = ?', body.key);
  if (existing) {
    if (!Object.keys(fields).length) throw invalid('Send at least one field to change.');
    update(db, 'compute_classes', { key: body.key }, fields, at);
  } else {
    const missing = REQUIRED.filter(name => body[name] === undefined);
    if (missing.length) throw invalid(`A new class needs ${missing.join(', ')}.`);
    insert(db, 'compute_classes', { key: body.key, enabled: 1, ...fields }, at);
  }
  return adminClasses(db).find(c => c.key === body.key);
}
