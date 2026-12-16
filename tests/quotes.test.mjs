// Quote service: stored, replayable quotes on the engine; RATE_STALE, the booking-time checks, and one pricing implementation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import { openDatabase, all } from '../lib/db.mjs';
import { createQuote, quoteStandIn, getQuote, replayQuote, assertQuoteLive, assertRateUnmoved } from '../lib/booking/quotes.mjs';
import { offlineQuote } from '../lib/booking/offline-quote.mjs';
import { publishRate } from '../lib/rates/feed.mjs';
import { publishCurve } from '../lib/rates/curves.mjs';
import { writeModelParams } from '../lib/rates/params-store.mjs';
import { seedPostedRates } from '../lib/rates/neocloud-rates.mjs';
import { PUBLIC_SUPPLIER_ID } from '../lib/booking/stand-ins.mjs';

const golden = JSON.parse(readFileSync(new URL('./golden/capstrip-v1.json', import.meta.url), 'utf8'));
const A = golden.cap_quotes[0];
const NOW = Date.parse(A.inputs.as_of);
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
// a quote with no named supplier prices on the public supplier, which has no login account
const H100 = { supplierId: PUBLIC_SUPPLIER_ID, gpuModel: 'H100', region: 'US East' };
const capA = { kind: 'cap', gpuModel: 'H100', region: 'US East', gpus: A.inputs.gpus, windowStart: A.inputs.window_start, windowEnd: A.inputs.window_end, claimBy: A.inputs.claim_by, capRate: A.inputs.cap };

const fresh = () => {
  const db = openDatabase(':memory:');
  seedPostedRates(db, NOW);
  return db;
};

function rejects(fn, code) {
  assert.throws(fn, error => error.status === 422 && error.code === code, `expected ${code}`);
}

test('a stored cap quote carries its full input and output, model id, params version and integer money', () => {
  const db = fresh();
  const q = createQuote(db, capA, { at: NOW, accountId: 'acc_1' });
  assert.equal(q.fee.totalMicro, A.outputs.fee_total_micro);
  const [row] = all(db, 'SELECT * FROM quotes');
  assert.deepEqual([row.id, row.kind, row.supplier_id, row.account_id, row.model_id, row.bookable], [q.id, 'cap', PUBLIC_SUPPLIER_ID, 'acc_1', 'capstrip-ou-jump-v1', 1]);
  assert.deepEqual([row.fee_total_micro, row.platform_fee_micro, row.supplier_fee_micro], [A.outputs.fee_total_micro, A.outputs.platform_fee_micro, A.outputs.supplier_fee_micro]);
  assert.equal(row.rate_micro, 3190000);
  assert.equal(row.as_of, A.inputs.as_of.replace('Z', '.000Z'));
  assert.equal(Date.parse(row.expires_at) - NOW, 900 * 1000, 'quote_ttl_seconds');
  assert.equal(JSON.parse(row.input_json).params_version, row.params_version);
  assert.deepEqual(getQuote(db, q.id), q);
  assert.throws(() => db.prepare('UPDATE quotes SET fee_total_micro = 0').run(), /cannot be changed/);
  // schema version 12: a quote no contract, order or offer was made from may be purged; a booked one may not (tests/supplier-consent.test.mjs)
  assert.doesNotThrow(() => db.prepare('DELETE FROM quotes WHERE id = ?').run(q.id));
  db.close();
});

test('RATE_STALE when the latest posted rate is older than max_rate_age_hours (scenario S7)', () => {
  const db = openDatabase(':memory:');
  publishRate(db, { ...H100, rateMicro: 3190000, effectiveAt: new Date(NOW - 25 * HOUR).toISOString() }, new Date(NOW - 25 * HOUR).toISOString());
  rejects(() => createQuote(db, capA, { at: NOW }), 'RATE_STALE');
  assert.equal(all(db, 'SELECT id FROM quotes').length, 0, 'a refused quote is not stored');
  assert.ok(createQuote(db, capA, { at: NOW - 2 * HOUR }).id, 'the same rate 23 hours old still quotes');
  rejects(() => createQuote(db, { ...capA, gpuModel: 'H200' }, { at: NOW }), 'RATE_STALE');
  db.close();
});

test('the booking-time checks: QUOTE_EXPIRED after the TTL, REQUOTE_REQUIRED when the posted rate moved more than 1%', () => {
  const db = fresh();
  const q = createQuote(db, capA, { at: NOW });
  assert.equal(assertQuoteLive(q, Date.parse(q.expiresAt)), q);
  rejects(() => assertQuoteLive(q, Date.parse(q.expiresAt) + 1), 'QUOTE_EXPIRED');
  assert.equal(assertRateUnmoved(db, q, NOW + HOUR).rateMicro, 3190000);
  publishRate(db, { ...H100, rateMicro: 3215000, effectiveAt: new Date(NOW + HOUR).toISOString() }, new Date(NOW + HOUR).toISOString());
  assert.equal(assertRateUnmoved(db, q, NOW + 2 * HOUR).rateMicro, 3215000, 'a 0.8% move is inside the threshold');
  publishRate(db, { ...H100, rateMicro: 3260000, effectiveAt: new Date(NOW + 3 * HOUR).toISOString() }, new Date(NOW + 3 * HOUR).toISOString());
  rejects(() => assertRateUnmoved(db, q, NOW + 4 * HOUR), 'REQUOTE_REQUIRED');
  db.close();
});

// mulberry32, so the replay set is the same on every run
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('100 varied stored quotes each replay from their stored input to byte-identical output', () => {
  const db = fresh();
  const rand = seeded(42);
  const pick = list => list[Math.floor(rand() * list.length)];
  publishCurve(db, { ...H100, points: [[0, 1], [120, 1.088]] }, new Date(NOW - DAY).toISOString());
  writeModelParams(db, { gpuModel: 'B200', region: 'US East', params: { sigma: 0.42, kappa: 2.1, lam: 1.5, mu_j: 0.04, delta_j: 0.12 }, source: 'calibrated' }, new Date(NOW - DAY).toISOString());
  const ids = [];
  for (let i = 0; i < 100; i++) {
    const [gpuModel, region] = pick([['H100', 'US East'], ['H100', 'Europe'], ['H200', 'US West'], ['B200', 'US East'], ['A100', 'US West']]);
    const startDay = 2 + Math.floor(rand() * 100);
    const start = Math.floor(NOW / DAY) * DAY + startDay * DAY + Math.floor(rand() * 24) * HOUR;
    const end = start + (1 + Math.floor(rand() * 30 * 24)) * HOUR;
    const kind = pick(['cap', 'cap', 'cap', 'fixed', 'floor_indicative']);
    const request = { kind, gpuModel, region, gpus: 1 + Math.floor(rand() * 64), windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString() };
    if (kind === 'cap') {
      Object.assign(request, { referenceType: pick(['supplier_posted', 'fixed_strike']), claimBy: new Date(start - (1 + Math.floor(rand() * Math.min(14, startDay - 1))) * DAY).toISOString() });
      if (rand() < 0.8) request.capRate = Math.round(100 * (0.6 + rand() * 1.6) * { H100: 3.19, H200: 3.79, B200: 5.49, A100: 1.79 }[gpuModel]) / 100;
      if (rand() < 0.1) request.supplierFeePerGpuHour = Math.round(rand() * 50) / 100 + 0.01;
    } else if (kind === 'floor_indicative' && rand() < 0.8) request.floorRate = Math.round(100 * (0.6 + rand()) * { H100: 3.19, H200: 3.79, B200: 5.49, A100: 1.79 }[gpuModel]) / 100;
    ids.push(createQuote(db, request, { at: NOW + i * 60000 }).id);
  }
  const rows = all(db, 'SELECT kind, input_json FROM quotes');
  assert.equal(rows.length, 100);
  assert.deepEqual(new Set(rows.map(r => r.kind)), new Set(['cap', 'fixed', 'floor_indicative']));
  assert.ok(rows.some(r => JSON.parse(r.input_json).forward !== 'flat'), 'a manual curve is among them');
  assert.ok(rows.some(r => JSON.parse(r.input_json).reference_type === 'fixed_strike'), 'fixed strike is among them');
  for (const id of ids) assert.equal(replayQuote(db, id).identical, true, id);
  db.close();
});

test('a supplier’s manual curve drives the forward (golden case E) and a newer stored model row changes the params version', () => {
  const db = fresh();
  const e = golden.cap_quotes.find(c => c.name === 'E_month_8gpu_curve');
  const request = { kind: 'cap', gpuModel: 'H100', region: 'US East', gpus: e.inputs.gpus, windowStart: e.inputs.window_start, windowEnd: e.inputs.window_end, claimBy: e.inputs.claim_by, capRate: e.inputs.cap };
  const flat = createQuote(db, request, { at: NOW });
  assert.equal(flat.fee.totalMicro, golden.cap_quotes.find(c => c.name === 'C_month_8gpu').outputs.fee_total_micro, 'flat until a curve is published');
  publishCurve(db, { ...H100, points: e.inputs.forward.manual_points }, new Date(NOW - HOUR).toISOString());
  const curved = createQuote(db, request, { at: NOW });
  assert.equal(curved.fee.totalMicro, e.outputs.fee_total_micro);
  assert.ok(Math.abs(curved.forward - e.outputs.f_avg) <= golden.tolerance.per_hour_abs);
  writeModelParams(db, { gpuModel: 'H100', region: 'US East', params: golden.model_params, source: 'calibrated', effectiveFrom: new Date(NOW - HOUR).toISOString() }, new Date(NOW - HOUR).toISOString());
  const calibrated = createQuote(db, request, { at: NOW });
  assert.match(calibrated.paramsVersion, /^model:H100\/US East@v1;/);
  assert.equal(calibrated.fee.totalMicro, e.outputs.fee_total_micro, 'same values, now from a stored row');
  assert.deepEqual(calibrated.output.warnings.find(w => w.code === 'PLACEHOLDER_PARAMS').params, ['p_no_show', 'loss_max', 'tau_days', 'supplier_markup', 'min_fee']);
  db.close();
});

test('fixed and floor quotes are stored; a floor is flagged not bookable', () => {
  const db = fresh();
  const base = { gpuModel: 'H100', region: 'US East', gpus: 64, windowStart: A.inputs.window_start, windowEnd: A.inputs.window_end };
  const fixed = createQuote(db, { ...base, kind: 'fixed' }, { at: NOW });
  assert.deepEqual([fixed.output.fixed_rate_micro, fixed.depositMicro, fixed.bookable], [golden.fixed_quote.outputs.fixed_rate_micro, golden.fixed_quote.outputs.deposit_micro, true]);
  const floor = createQuote(db, { ...base, kind: 'floor_indicative', floorRate: golden.floor_indicative.inputs.floor }, { at: NOW });
  assert.equal(floor.bookable, false);
  assert.ok(Math.abs(floor.output.per_hour - golden.floor_indicative.outputs.per_hour) <= golden.tolerance.per_hour_abs);
  assert.equal(all(db, "SELECT bookable FROM quotes WHERE kind = 'floor_indicative'")[0].bookable, 0);
  db.close();
});

test('the browser’s offline quote and the service price the same inputs to the same result', () => {
  const db = fresh();
  for (const request of [capA, { ...capA, referenceType: 'fixed_strike' }, { ...capA, kind: 'fixed' }, { ...capA, kind: 'floor_indicative', floorRate: 2.9 }, { ...capA, gpuModel: 'B200', region: 'Europe', capRate: 6 }]) {
    const server = quoteStandIn(db, request, { at: NOW });
    const browser = offlineQuote(request, NOW);
    assert.equal(JSON.stringify(browser.output), JSON.stringify(server.output), request.kind);
    const strip = ({ id, expiresAt, rateAsOf, accountId, createdAt, offline, ...rest }) => rest;
    assert.deepEqual(strip(browser), strip(server));
  }
  db.close();
});

test('the stand-in feed keeps pace with account clocks, so a quote at any clock between finds a fresh rate', () => {
  const db = fresh();
  const later = { ...capA, windowStart: '2027-01-20T00:00:00Z', windowEnd: '2027-01-27T00:00:00Z', claimBy: '2027-01-17T00:00:00Z' };
  assert.ok(quoteStandIn(db, later, { at: NOW + 20 * DAY }).id, 'an account far ahead');
  assert.ok(createQuote(db, capA, { at: NOW + 5 * DAY }).id, 'an account between real time and the far clock still has a rate in effect');
  db.close();
});

test('no file outside docs/pricing-v0.md and the planning notes names the retired model id', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const retired = ['black76', 'asian', 'v0'].join('-');
  const skipDirs = new Set(['node_modules', '.git', '.vercel', 'artifacts', 'spec']);
  const allowed = new Set([join('docs', 'pricing-v0.md')]);
  const hits = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const rel = relative(root, path);
      if (statSync(path).isDirectory()) { if (!skipDirs.has(name)) walk(path); continue; }
      if (allowed.has(rel) || !/\.(m?js|html|md|json|css|txt|sql)$/.test(name)) continue;
      if (readFileSync(path, 'utf8').includes(retired)) hits.push(rel.split(sep).join('/'));
    }
  };
  walk(root);
  assert.deepEqual(hits, []);
});
