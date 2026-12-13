// Supplier endpoints of /v1: key kinds and scopes, posted rates, capacity, webhook endpoints, events, signed deliveries,
// retries, forgery guards, rate limits and the OpenAPI document built from the route table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformFixture } from './fixture.mjs';
import { startReceiver } from './fixtures/webhook-receiver.mjs';
import { openDatabase, all, get, insert } from '../lib/db.mjs';
import { createAccount } from '../lib/auth.mjs';
import { createApiKey } from '../lib/api/keys.mjs';
import { apiRoutes } from '../lib/api/routes.mjs';
import { ACTIONS_PER_TEN_MINUTES, MAX_BODY_BYTES } from '../lib/api/dispatcher.mjs';
import { rateAt } from '../lib/rates/feed.mjs';
import { PUBLIC_SUPPLIER_ID } from '../lib/booking/stand-ins.mjs';
import { reserve, release, setCapacity, listCapacity } from '../lib/provider-api/capacity.mjs';
import {
  emit, deliverDue, verifySignature, signatureHeader, isBlockedAddress, retryDelayMs, RETRY_WINDOW_MS, MAX_PAYLOAD_BYTES,
} from '../lib/provider-api/webhooks.mjs';

const PROVIDER = 'ops@northwind.example';
const BUYER = 'demo@dodona.markets';
const START = Date.parse('2026-10-23T12:00:00Z');
const MINUTE = 60 * 1000;
const day = offset => new Date(START + offset * 24 * 60 * MINUTE).toISOString().slice(0, 10);
// golden case A moved to the fixture clock: 64 H100 for a week starting 15 days 9 hours out, claim-by three days before, cap $3.50
const WINDOW = { window_start: '2026-11-07T21:00:00Z', window_end: '2026-11-14T21:00:00Z' };
const CAP = { kind: 'cap', gpu_model: 'H100', region: 'US East', gpus: 64, ...WINDOW, claim_by: '2026-11-04T21:00:00Z', cap_rate_micro: 3_500_000 };

let idem = 0;
async function setup(t, options = {}) {
  const db = openDatabase(':memory:');
  const f = await platformFixture({ computeReconcileMs: 0, webhookWorkerMs: 0, db, ...options });
  t.after(() => f.cleanup());
  assert.equal((await f.anonymous.get('/api/offers')).status, 200, 'boots and seeds the database');
  const api = key => async (method, path, body, headers = {}) => {
    const sent = { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers };
    if (method === 'POST' && !('Idempotency-Key' in headers)) sent['Idempotency-Key'] = `auto-${++idem}`;
    if (body !== undefined && !('Content-Type' in headers)) sent['Content-Type'] = 'application/json';
    for (const [name, value] of Object.entries(sent)) if (value === null) delete sent[name];
    const response = await fetch(f.origin + path, { method, headers: sent, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  const at = new Date(START).toISOString();
  const account = email => get(db, 'SELECT * FROM accounts WHERE email = ?', email);
  const keyFor = (email, body = {}) => createApiKey(db, account(email), { name: 'Test', ...body }, at).secret;
  // a second supplier: a provider account on the seeded Helix neocloud
  createAccount(db, { email: 'ops@helix.example', passwordHash: 'not-a-real-hash', company: 'Helix Cloud', role: 'provider', neocloudId: 'nc_helix', at });
  const northwind = api(keyFor(PROVIDER));
  const helix = api(keyFor('ops@helix.example'));
  // two suppliers of the test's own, with no seeded contracts, events or capacity, each with a posted H100 rate
  const fresh = {};
  for (const [id, name, email] of [['nc_alpha', 'Alpha Cloud', 'ops@alpha.example'], ['nc_beta', 'Beta Cloud', 'ops@beta.example']]) {
    insert(db, 'neoclouds', { id, name }, at);
    createAccount(db, { email, passwordHash: 'not-a-real-hash', company: name, role: 'provider', neocloudId: id, at });
    fresh[id] = api(keyFor(email));
    assert.equal((await fresh[id]('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 })).status, 200);
  }
  return { f, db, api, keyFor, northwind, helix, alpha: fresh.nc_alpha, beta: fresh.nc_beta, at };
}

const assertError = (response, status, code, param) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.deepEqual(Object.keys(response.data.error).sort(), ['code', 'message', 'param']);
  assert.equal(response.data.error.code, code);
  if (param !== undefined) assert.equal(response.data.error.param, param);
  assert.match(response.headers.get('request-id'), /^req_[0-9a-f]{24}$/);
};

/* ---------- keys and scopes ---------- */
test('a provider key acts for its own neocloud; publishable keys reach only quote routes; buyer keys and live keys are refused', async t => {
  const s = await setup(t);
  const provider = await s.f.as(PROVIDER);
  const secret = await provider.post('/api/provider/api-keys', { name: 'Ops', kind: 'secret' });
  assert.equal(secret.status, 201);
  assert.match(secret.data.secret, /^sk_test_[0-9A-Za-z]{40}$/);
  const publishable = await provider.post('/api/provider/api-keys', { name: 'Widget', kind: 'publishable' });
  assert.match(publishable.data.secret, /^pk_test_[0-9A-Za-z]{40}$/);
  const live = await provider.post('/api/provider/api-keys', { name: 'Live', mode: 'live' });
  assert.deepEqual([live.status, live.data.error.code], [403, 'LIVE_KEYS_UNAVAILABLE']);
  const sk = s.api(secret.data.secret);
  const pk = s.api(publishable.data.secret);
  assert.deepEqual((await sk('GET', '/v1/account')).data.supplier_id, 'nc_northwind');
  assertError(await pk('GET', '/v1/account'), 403, 'PUBLISHABLE_KEY_NOT_ALLOWED');
  assertError(await pk('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 }), 403, 'PUBLISHABLE_KEY_NOT_ALLOWED');
  assertError(await pk('GET', '/v1/webhook_endpoints'), 403, 'PUBLISHABLE_KEY_NOT_ALLOWED');
  const priced = await pk('POST', '/v1/quotes', CAP, { 'Idempotency-Key': null });
  assert.equal(priced.status, 201, 'a publishable key may quote without an Idempotency-Key');
  assert.equal((await pk('GET', `/v1/quotes/${priced.data.id}`)).data.id, priced.data.id);
  assertError(await sk('POST', '/v1/quotes', CAP, { 'Idempotency-Key': null }), 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key');
  const buyerKey = s.api(s.keyFor(BUYER));
  for (const [method, path] of [['PUT', '/v1/rates'], ['PUT', '/v1/capacity'], ['GET', '/v1/capacity'], ['GET', '/v1/webhook_endpoints'], ['GET', '/v1/events'], ['POST', '/v1/quotes']]) {
    assertError(await buyerKey(method, path, method === 'GET' ? undefined : {}), 403, 'ACCOUNT_NOT_ALLOWED');
  }
  assert.ok(!JSON.stringify(all(s.db, 'SELECT * FROM api_keys')).includes(secret.data.secret), 'only hashes are stored');
});

/* ---------- rates ---------- */
test('PUT /v1/rates appends the posted rate to the feed for the key’s supplier only', async t => {
  const s = await setup(t);
  // the seeded sample rates were posted at START, so a supplier's own post comes a minute later
  s.f.advance(MINUTE);
  const now = START + MINUTE;
  const put = await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_250_000 });
  assert.equal(put.status, 200);
  assert.deepEqual(Object.keys(put.data), ['object', 'id', 'gpu_model', 'region', 'rate_micro', 'indicative', 'effective_at', 'created_at']);
  assert.deepEqual([put.data.object, put.data.rate_micro, put.data.indicative, put.data.effective_at], ['rate', 3_250_000, false, new Date(now).toISOString()]);
  assert.equal(rateAt(s.db, { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East' }, now).rateMicro, 3_250_000);
  assert.equal(rateAt(s.db, { supplierId: 'nc_helix', gpuModel: 'H100', region: 'US East' }, now), null, 'nothing reached another supplier');
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_300_000 }), 409, 'RATE_BACKDATED', 'effective_at');
  const later = new Date(START + 2 * 60 * MINUTE).toISOString();
  // a supplier of its own may date a rate ahead; a shared sample supplier may not (tests/supplier-consent.test.mjs)
  const fixed = await s.alpha('PUT', '/v1/rates', { gpu_model: 'H100', region: 'Europe', rate_micro: 3_190_000, indicative: true, effective_at: later });
  assert.deepEqual([fixed.status, fixed.data.indicative, fixed.data.effective_at], [200, true, later]);
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3.19 }), 400, 'INVALID_REQUEST', 'rate_micro');
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: '', region: 'US East', rate_micro: 1 }), 400, 'INVALID_REQUEST', 'gpu_model');
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 1, supplier_id: 'nc_helix' }), 400, 'INVALID_REQUEST', 'supplier_id');
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 1, indicative: 'yes' }), 400, 'INVALID_REQUEST', 'indicative');
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US West', rate_micro: 1, effective_at: '2026-01-01T00:00:00Z' }), 400, 'INVALID_REQUEST', 'effective_at');
  assertError(await s.northwind('PUT', '/v1/rates', '{not json'), 400, 'INVALID_JSON');
  assertError(await s.northwind('PUT', '/v1/rates', '[1]'), 400, 'INVALID_JSON');
  assertError(await s.northwind('PUT', '/v1/rates', 'gpu_model=H100', { 'Content-Type': 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  assertError(await s.northwind('PUT', '/v1/rates', JSON.stringify({ gpu_model: 'x'.repeat(MAX_BODY_BYTES) })), 413, 'BODY_TOO_LARGE');
  assertError(await s.northwind('DELETE', '/v1/rates'), 405, 'METHOD_NOT_ALLOWED');
});

/* ---------- capacity ---------- */
test('PUT and GET /v1/capacity set and read days for the key’s supplier only, and never drop below what is reserved', async t => {
  const s = await setup(t);
  const body = { gpu_model: 'H100', region: 'US East', days: [{ day: day(10), reservable: 64 }, { day: day(11), reservable: 64 }] };
  const put = await s.alpha('PUT', '/v1/capacity', body);
  assert.equal(put.status, 200);
  assert.deepEqual(put.data.data.map(d => [d.object, d.day, d.reservable, d.reserved, d.available]), [['capacity_day', day(10), 64, 0, 64], ['capacity_day', day(11), 64, 0, 64]]);
  assert.equal((await s.alpha('PUT', '/v1/capacity', body)).status, 200, 'PUT is naturally idempotent');
  assert.equal((await s.alpha('GET', `/v1/capacity?gpu_model=H100&from=${day(11)}`)).data.data.length, 1);
  assert.deepEqual((await s.beta('GET', '/v1/capacity')).data.data, [], 'another supplier sees nothing');
  reserve(s.db, { supplierId: 'nc_alpha', gpuModel: 'H100', region: 'US East', windowStart: `${day(10)}T00:00:00Z`, windowEnd: `${day(12)}T00:00:00Z`, gpus: 48 });
  assertError(await s.alpha('PUT', '/v1/capacity', { ...body, days: [{ day: day(10), reservable: 32 }] }), 409, 'INVALID_STATE', 'days[0].reservable');
  assert.equal((await s.alpha('GET', '/v1/capacity')).data.data[0].available, 16);
  assertError(await s.alpha('PUT', '/v1/capacity', { ...body, days: [{ day: '2026-02-30', reservable: 1 }] }), 400, 'INVALID_REQUEST', 'days[0].day');
  assertError(await s.alpha('PUT', '/v1/capacity', { ...body, days: [{ day: day(10), reservable: -1 }] }), 400, 'INVALID_REQUEST', 'days[0].reservable');
  assertError(await s.alpha('PUT', '/v1/capacity', { ...body, days: [] }), 400, 'INVALID_REQUEST', 'days');
  assertError(await s.alpha('PUT', '/v1/capacity', { ...body, days: [{ day: day(10), reservable: 1 }, { day: day(10), reservable: 2 }] }), 400, 'INVALID_REQUEST', 'days');
  assertError(await s.alpha('GET', '/v1/capacity?from=soon'), 400, 'INVALID_REQUEST', 'from');
});

test('reserve takes every day of the window or none, release gives it back', () => {
  const db = openDatabase(':memory:');
  const request = { supplierId: 'nc_a', gpuModel: 'H100', region: 'US East', windowStart: '2027-01-01T12:00:00Z', windowEnd: '2027-01-03T06:00:00Z', gpus: 40 };
  setCapacity(db, 'nc_a', { gpuModel: 'H100', region: 'US East', days: [{ day: '2027-01-01', reservable: 64 }, { day: '2027-01-02', reservable: 64 }, { day: '2027-01-03', reservable: 32 }] });
  assert.throws(() => reserve(db, request), e => e.code === 'CAPACITY_UNAVAILABLE' && e.status === 422 && e.param === 'gpus');
  assert.deepEqual(listCapacity(db, 'nc_a').map(d => d.reserved), [0, 0, 0], 'nothing was taken from the days that had room');
  assert.deepEqual(reserve(db, { ...request, gpus: 32 }), ['2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepEqual(listCapacity(db, 'nc_a').map(d => d.available), [32, 32, 0]);
  assert.throws(() => reserve(db, { ...request, windowEnd: '2027-01-05T00:00:00Z', gpus: 1 }), e => e.code === 'CAPACITY_UNAVAILABLE', 'a day with no row has no room');
  assert.throws(() => release(db, { ...request, gpus: 33 }), e => e.code === 'INVALID_STATE');
  release(db, { ...request, gpus: 32 });
  assert.deepEqual(listCapacity(db, 'nc_a').map(d => d.reserved), [0, 0, 0]);
  assert.throws(() => reserve(db, { ...request, gpus: 0 }), e => e.param === 'gpus');
  assert.throws(() => reserve(db, { ...request, windowEnd: request.windowStart }), e => e.param === 'window_end');
});

test('two concurrent reservations for the last GPUs on separate connections give exactly one success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'capacity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'race.sqlite');
  const db = openDatabase(file);
  setCapacity(db, 'nc_a', { gpuModel: 'H100', region: 'US East', days: [{ day: '2027-01-01', reservable: 64 }, { day: '2027-01-02', reservable: 64 }] });
  db.close();
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const request = { supplierId: 'nc_a', gpuModel: 'H100', region: 'US East', windowStart: '2027-01-01T00:00:00Z', windowEnd: '2027-01-03T00:00:00Z', gpus: 64 };
  const code = `
    const { workerData, parentPort } = require('node:worker_threads');
    (async () => {
      const { openDatabase } = await import(workerData.dbUrl);
      const { reserve } = await import(workerData.capacityUrl);
      const db = openDatabase(workerData.file);
      Atomics.add(workerData.flag, 0, 1);
      while (Atomics.load(workerData.flag, 0) < 2) {}
      try { reserve(db, workerData.request); parentPort.postMessage({ ok: true }); }
      catch (error) { parentPort.postMessage({ ok: false, code: error.code }); }
      finally { db.close(); }
    })();`;
  const workerData = { file, flag, request, dbUrl: new URL('../lib/db.mjs', import.meta.url).href, capacityUrl: new URL('../lib/provider-api/capacity.mjs', import.meta.url).href };
  const run = () => new Promise((resolve, reject) => { const w = new Worker(code, { eval: true, workerData }); w.once('message', resolve); w.once('error', reject); });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(r => (r.ok ? 'ok' : r.code)).sort(), ['CAPACITY_UNAVAILABLE', 'ok']);
  const check = openDatabase(file);
  assert.deepEqual(listCapacity(check, 'nc_a').map(d => d.reserved), [64, 64]);
  check.close();
});

/* ---------- webhook endpoints and events ---------- */
test('webhook endpoints are created with a secret shown once, listed, deleted, capped, and kept per supplier', async t => {
  const s = await setup(t, { webhookOptions: { allowPrivateHosts: true } });
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const made = await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url });
  assert.equal(made.status, 201);
  assert.match(made.data.secret, /^whsec_[0-9a-f]{64}$/);
  assert.deepEqual([made.data.object, made.data.url, made.data.enabled], ['webhook_endpoint', receiver.url, true]);
  const listed = (await s.alpha('GET', '/v1/webhook_endpoints')).data;
  assert.deepEqual(listed.data.map(e => e.id), [made.data.id]);
  assert.ok(!JSON.stringify(listed).includes(made.data.secret), 'the secret is never listed');
  assert.deepEqual((await s.beta('GET', '/v1/webhook_endpoints')).data.data, []);
  assertError(await s.beta('DELETE', `/v1/webhook_endpoints/${made.data.id}`), 404, 'RESOURCE_MISSING', 'id');
  assertError(await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url, events: ['all'] }), 400, 'INVALID_REQUEST', 'events');
  for (let i = 2; i <= 5; i++) assert.equal((await s.alpha('POST', '/v1/webhook_endpoints', { url: `${receiver.url}/${i}` })).status, 201);
  assertError(await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url }), 409, 'TOO_MANY_ENDPOINTS');
  const deleted = await s.alpha('DELETE', `/v1/webhook_endpoints/${made.data.id}`);
  assert.deepEqual(deleted.data, { object: 'webhook_endpoint', id: made.data.id, deleted: true });
  assert.equal((await s.alpha('GET', '/v1/webhook_endpoints')).data.data.length, 4);
});

test('the forgery guard refuses loopback, private, link-local and metadata hosts, credentials, other schemes, and http in production', async t => {
  const s = await setup(t);
  for (const url of ['http://127.0.0.1/hook', 'http://localhost/hook', 'http://10.0.0.5/hook', 'http://192.168.1.10/hook', 'http://172.20.0.1/hook', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]/hook', 'http://[fd00::1]/hook', 'http://[::ffff:127.0.0.1]/hook', 'http://0.0.0.0/hook', 'http://100.64.0.1/hook']) {
    assertError(await s.alpha('POST', '/v1/webhook_endpoints', { url }), 400, 'INVALID_REQUEST', 'url');
  }
  for (const url of ['ftp://example.com/x', 'https://user:pass@example.com/x', 'not a url', `https://example.com/${'x'.repeat(2100)}`]) {
    assertError(await s.alpha('POST', '/v1/webhook_endpoints', { url }), 400, 'INVALID_REQUEST', 'url');
  }
  assert.equal(all(s.db, 'SELECT id FROM webhook_endpoints').length, 0);
  const prod = await setup(t, { production: true, origin: 'https://dodona.test', tokenSecret: 'p'.repeat(40), webhookOptions: { allowPrivateHosts: true } });
  assertError(await prod.alpha('POST', '/v1/webhook_endpoints', { url: 'http://127.0.0.1:9/hook' }), 400, 'INVALID_REQUEST', 'url');
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '224.0.0.1', 'nonsense']) assert.equal(isBlockedAddress(address), true, address);
  for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isBlockedAddress(address), false, address);
});

test('GET /v1/events lists the supplier’s events oldest first with a cursor, and nothing of another supplier', async t => {
  const s = await setup(t);
  const events = [1, 2, 3].map(n => emit(s.db, { type: 'test.ping', supplierId: 'nc_alpha', data: { n } }, s.at));
  emit(s.db, { type: 'test.ping', supplierId: 'nc_beta', data: { n: 99 } }, s.at);
  const page = (await s.alpha('GET', '/v1/events?limit=2')).data;
  assert.deepEqual([page.data.map(e => e.id), page.has_more], [events.slice(0, 2).map(e => e.id), true]);
  assert.deepEqual(page.data[0], { object: 'event', id: events[0].id, type: 'test.ping', created_at: s.at, data: { n: 1 } });
  const rest = (await s.alpha('GET', `/v1/events?starting_after=${page.data[1].id}`)).data;
  assert.deepEqual([rest.data.map(e => e.id), rest.has_more], [[events[2].id], false]);
  assert.deepEqual((await s.beta('GET', '/v1/events')).data.data.map(e => e.data.n), [99]);
  assertError(await s.beta('GET', `/v1/events?starting_after=${events[0].id}`), 400, 'INVALID_REQUEST', 'starting_after');
  assertError(await s.alpha('GET', '/v1/events?limit=0'), 400, 'INVALID_REQUEST', 'limit');
  assert.throws(() => emit(s.db, { type: 'Not A Type', supplierId: 'nc_alpha' }));
  assert.throws(() => emit(s.db, { type: 'test.ping', supplierId: 'nc_alpha', data: { blob: 'x'.repeat(MAX_PAYLOAD_BYTES) } }), /too large/);
});

/* ---------- delivery ---------- */
test('a delivery is signed, verified by a sample receiver, keeps its event id across a retry, and ignores the answer body', async t => {
  const s = await setup(t, { webhookOptions: { allowPrivateHosts: true } });
  const receiver = await startReceiver({ statuses: [500] });
  t.after(() => receiver.close());
  const made = (await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url })).data;
  receiver.setSecret(made.secret);
  const event = emit(s.db, { type: 'test.ping', supplierId: 'nc_alpha', data: { hello: 'world' } }, new Date(START).toISOString());
  assert.equal(await deliverDue(s.db, { nowMs: START, allowPrivateHosts: true }), 1);
  let row = get(s.db, 'SELECT * FROM webhook_deliveries WHERE event_id = ?', event.id);
  assert.deepEqual([row.attempts, row.last_status, row.delivered_at, row.next_attempt_at], [1, 500, null, new Date(START + MINUTE).toISOString()]);
  assert.equal(await deliverDue(s.db, { nowMs: START + 30 * 1000, allowPrivateHosts: true }), 0, 'not due yet');
  assert.equal(await deliverDue(s.db, { nowMs: START + MINUTE, allowPrivateHosts: true }), 1);
  row = get(s.db, 'SELECT * FROM webhook_deliveries WHERE event_id = ?', event.id);
  assert.deepEqual([row.attempts, row.last_status, row.delivered_at], [2, 200, new Date(START + MINUTE).toISOString()]);
  assert.equal(receiver.received.length, 2);
  for (const delivery of receiver.received) {
    assert.equal(delivery.headers['dodona-event-id'], event.id);
    assert.match(delivery.headers['dodona-signature'], /^t=\d+,v1=[0-9a-f]{64}$/);
    assert.deepEqual(JSON.parse(delivery.body), { object: 'event', id: event.id, type: 'test.ping', created_at: event.created_at, data: { hello: 'world' } });
  }
  // signatures carry the fixture clock's time, so each is verified at the time it was made
  assert.ok(verifySignature(receiver.received[0].headers['dodona-signature'], receiver.received[0].body, made.secret, { nowMs: START }));
  assert.ok(verifySignature(receiver.received[1].headers['dodona-signature'], receiver.received[1].body, made.secret, { nowMs: START + MINUTE }));
  assert.equal(await deliverDue(s.db, { nowMs: START + 10 * MINUTE, allowPrivateHosts: true }), 0, 'a delivered event is not sent again');
});

test('a sample receiver on the wall clock verifies a live delivery', async t => {
  const s = await setup(t, { now: Date.now, webhookOptions: { allowPrivateHosts: true } });
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const made = (await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url })).data;
  receiver.setSecret(made.secret);
  emit(s.db, { type: 'test.ping', supplierId: 'nc_alpha', data: {} }, new Date().toISOString());
  await deliverDue(s.db, { nowMs: Date.now(), allowPrivateHosts: true });
  assert.ok(await receiver.waitFor(1));
  assert.equal(receiver.received[0].verified, true);
});

test('without a timer, a supplier’s own API call delivers its pending events', async t => {
  const s = await setup(t, { webhookOptions: { allowPrivateHosts: true } });
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const made = (await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url })).data;
  emit(s.db, { type: 'test.ping', supplierId: 'nc_alpha', data: {} }, new Date(START).toISOString());
  await s.beta('GET', '/v1/events');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(receiver.received.length, 0, 'another supplier’s call does not deliver Northwind’s events');
  await s.alpha('GET', '/v1/events');
  assert.ok(await receiver.waitFor(1), 'delivered after the call');
  assert.ok(verifySignature(receiver.received[0].headers['dodona-signature'], receiver.received[0].body, made.secret, { nowMs: START }));
});

test('failures retry with doubling delays, capped, and stop after 24 hours', async () => {
  const db = openDatabase(':memory:');
  const at = new Date(START).toISOString();
  db.exec('PRAGMA foreign_keys = OFF');
  insert(db, 'webhook_endpoints', { id: 'we_1', account_id: 'acc_1', supplier_id: 'nc_a', url: 'https://hooks.example/x', secret: 'whsec_test', enabled: 1 }, at);
  const event = emit(db, { type: 'test.ping', supplierId: 'nc_a', data: {} }, at);
  const times = [];
  let now = START;
  const post = async () => { times.push(now); return 503; };
  for (let i = 0; i < 100; i++) {
    await deliverDue(db, { nowMs: now, post });
    const row = get(db, 'SELECT * FROM webhook_deliveries WHERE event_id = ?', event.id);
    if (row.failed_at) break;
    now = Date.parse(row.next_attempt_at);
  }
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  assert.deepEqual(gaps, gaps.map((_, i) => retryDelayMs(i + 1)), 'each wait is the backoff for that attempt');
  assert.deepEqual(gaps.slice(0, 4), [MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE]);
  assert.ok(gaps.every(g => g <= 6 * 60 * MINUTE), 'no wait is longer than six hours');
  assert.ok(times.at(-1) - START <= RETRY_WINDOW_MS, 'no attempt after 24 hours');
  const row = get(db, 'SELECT * FROM webhook_deliveries WHERE event_id = ?', event.id);
  assert.deepEqual([row.attempts, row.last_status, row.last_error, row.next_attempt_at, row.delivered_at], [times.length, 503, 'HTTP_503', null, null]);
  assert.ok(row.failed_at && times.at(-1) + retryDelayMs(times.length) > START + RETRY_WINDOW_MS, 'it gave up once the next attempt would pass 24 hours');
  assert.equal(await deliverDue(db, { nowMs: START + 2 * RETRY_WINDOW_MS, post }), 0, 'a failed delivery is never tried again');
});

test('deliveries never follow redirects, give up on a silent endpoint, and re-check the address on every attempt', async t => {
  const s = await setup(t, { webhookOptions: { allowPrivateHosts: true } });
  const target = await startReceiver();
  const redirecting = await startReceiver({ redirectTo: target.url });
  const silent = await startReceiver({ hang: true });
  t.after(async () => { await target.close(); await redirecting.close(); await silent.close(); });
  await s.alpha('POST', '/v1/webhook_endpoints', { url: redirecting.url });
  await s.alpha('POST', '/v1/webhook_endpoints', { url: silent.url });
  const event = emit(s.db, { type: 'test.ping', supplierId: 'nc_alpha', data: {} }, new Date(START).toISOString());
  await deliverDue(s.db, { nowMs: START, allowPrivateHosts: true, timeoutMs: 300 });
  const rows = all(s.db, 'SELECT d.*, e.url FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id WHERE event_id = ?', event.id);
  const byUrl = Object.fromEntries(rows.map(r => [r.url, r]));
  assert.deepEqual([byUrl[redirecting.url].last_status, byUrl[redirecting.url].delivered_at], [302, null]);
  assert.equal(target.received.length, 0, 'the redirect was not followed');
  assert.deepEqual([byUrl[silent.url].last_status, byUrl[silent.url].last_error], [null, 'TIMEOUT']);
  // the same endpoints are refused once private hosts are not allowed, though they were accepted when created
  await deliverDue(s.db, { nowMs: START + 10 * MINUTE });
  for (const row of all(s.db, 'SELECT * FROM webhook_deliveries WHERE event_id = ?', event.id)) assert.equal(row.last_error, 'BLOCKED_ADDRESS');
  s.db.prepare("UPDATE webhook_endpoints SET url = 'http://localhost:9/hook'").run();
  await deliverDue(s.db, { nowMs: START + 60 * MINUTE });
  for (const row of all(s.db, 'SELECT * FROM webhook_deliveries WHERE event_id = ?', event.id)) assert.equal(row.last_error, 'BLOCKED_ADDRESS', 'a name that resolves to loopback is refused at connect time');
});

test('verifySignature accepts only a fresh, matching signature', () => {
  const secret = 'whsec_abc';
  const body = '{"id":"evt_1"}';
  const t0 = 1_800_000_000;
  const header = signatureHeader(secret, body, t0);
  const at = ms => ({ nowMs: t0 * 1000 + ms });
  assert.equal(verifySignature(header, body, secret, at(0)), true);
  assert.equal(verifySignature(header, Buffer.from(body), secret, at(0)), true, 'raw bytes work too');
  assert.equal(verifySignature(header, body, secret, at(5 * MINUTE)), true, 'five minutes is within tolerance');
  assert.equal(verifySignature(header, body, secret, at(5 * MINUTE + 1000)), false, 'older than five minutes');
  assert.equal(verifySignature(header, body, secret, at(-6 * MINUTE)), false, 'too far in the future');
  assert.equal(verifySignature(header, `${body} `, secret, at(0)), false, 'a changed body');
  assert.equal(verifySignature(header, body, 'whsec_other', at(0)), false, 'another secret');
  assert.equal(verifySignature(`${header},v1=${'0'.repeat(64)}`, body, secret, at(0)), true, 'any matching v1 counts during rotation');
  for (const bad of [null, '', 'v1=abc', `t=${t0}`, `t=abc,v1=${'a'.repeat(64)}`, header.replace(/v1=[0-9a-f]+/, 'v1=xyz')]) assert.equal(verifySignature(bad, body, secret, at(0)), false, String(bad));
});

/* ---------- limits, OpenAPI ---------- */
test('supplier writes are rate limited per key with 429 and Retry-After', async t => {
  const s = await setup(t);
  // setup's rate post was the first write
  for (let i = 1; i < ACTIONS_PER_TEN_MINUTES; i++) {
    const response = await s.alpha('PUT', '/v1/capacity', { gpu_model: 'H100', region: 'US East', days: [{ day: day(10), reservable: i }] });
    assert.equal(response.status, 200, `write ${i + 1}`);
  }
  const limited = await s.alpha('PUT', '/v1/capacity', { gpu_model: 'H100', region: 'US East', days: [{ day: day(10), reservable: 1 }] });
  assertError(limited, 429, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await s.beta('PUT', '/v1/capacity', { gpu_model: 'H100', region: 'Europe', days: [{ day: day(10), reservable: 1 }] })).status, 200, 'another key has its own budget');
});

test('the OpenAPI document parses, lists every route in the table, and every documented path is served', async t => {
  const s = await setup(t);
  const response = await s.api(null)('GET', '/v1/openapi.json');
  assert.equal(response.status, 200);
  const doc = response.data;
  assert.equal(doc.openapi, '3.1.0');
  const documented = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map(method => `${method.toUpperCase()} ${path}`));
  const table = apiRoutes().map(r => `${r.method} ${r.path}`);
  assert.deepEqual(documented.sort(), [...table].sort());
  for (const name of ['PUT /v1/rates', 'PUT /v1/capacity', 'GET /v1/capacity', 'POST /v1/webhook_endpoints', 'GET /v1/webhook_endpoints', 'DELETE /v1/webhook_endpoints/{id}', 'GET /v1/events',
    'GET /v1/account', 'GET /v1/gpu_types', 'GET /v1/leases', 'GET /v1/leases/{id}', 'POST /v1/leases/{id}/start', 'POST /v1/leases/{id}/stop', 'GET /v1/openapi.json']) {
    assert.ok(documented.includes(name), name);
  }
  for (const entry of documented) {
    const [method, path] = entry.split(' ');
    const served = await s.api(null)(method, path.replace('{id}', 'abc'), method === 'GET' ? undefined : {});
    assert.equal(served.status, path === '/v1/openapi.json' ? 200 : 401, `${entry} is served and asks for a key`);
  }
  const refs = JSON.stringify(doc).match(/#\/components\/schemas\/\w+/g) || [];
  for (const ref of refs) assert.ok(doc.components.schemas[ref.split('/').pop()], `${ref} resolves`);
  for (const [path, ops] of Object.entries(doc.paths)) {
    if (ops.post) assert.ok(ops.post.parameters.some(p => p.name === 'Idempotency-Key' && p.required === !['/v1/quotes', '/v1/quotes/presets'].includes(path)), `${path} Idempotency-Key`);
  }
  for (const name of ['POST /v1/quotes', 'POST /v1/quotes/presets', 'GET /v1/quotes/{id}']) assert.ok(documented.includes(name), name);
  assert.deepEqual(doc.paths['/v1/leases/{id}/start'].post.parameters.map(p => p.name), ['id', 'Idempotency-Key']);
  assert.equal(doc.paths['/v1/rates'].put.requestBody.content['application/json'].schema.$ref, '#/components/schemas/RateInput');
  assert.deepEqual(doc.components.schemas.Error.properties.error.required, ['code', 'message', 'param']);
});

/* ---------- quotes ---------- */
test('POST /v1/quotes prices a cap on the key’s supplier, returns the breakdown, emits quote.created, and reads back only for that supplier', async t => {
  const s = await setup(t);
  const made = await s.alpha('POST', '/v1/quotes', CAP);
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const q = made.data;
  assert.deepEqual([q.object, q.kind, q.supplier_id, q.gpu_model, q.gpus, q.cap_rate_micro, q.posted_rate_micro], ['quote', 'cap', 'nc_alpha', 'H100', 64, 3_500_000, 3_190_000]);
  assert.equal(q.model_id, 'capstrip-ou-jump-v1');
  assert.match(q.params_version, /^model:H100\/US East@default;supplier:nc_alpha\[/);
  assert.equal(q.fee.total_micro, 2_802_245_965, 'golden case A');
  assert.deepEqual([q.fee.platform_fee_micro, q.fee.supplier_fee_micro], [420_336_895, 2_381_909_070]);
  assert.equal(q.fee.price_cap_micro + q.fee.capacity_reservation_micro, q.fee.total_micro);
  assert.equal(q.quantity_gpu_hours, 10_752);
  assert.ok(q.warnings.some(w => w.code === 'PLACEHOLDER_PARAMS' && w.message));
  assert.equal(q.expires_at, new Date(START + 900 * 1000).toISOString());
  assert.deepEqual(Object.keys(q.breakdown).filter(k => ['option_leg', 'reservation_leg', 'gross', 'intrinsic'].includes(k)).sort(), ['gross', 'intrinsic', 'option_leg', 'reservation_leg']);
  assert.deepEqual((await s.alpha('GET', `/v1/quotes/${q.id}`)).data, q);
  assertError(await s.beta('GET', `/v1/quotes/${q.id}`), 404, 'RESOURCE_MISSING', 'id');
  assertError(await s.alpha('GET', '/v1/quotes/q_nope'), 404, 'RESOURCE_MISSING');
  const events = (await s.alpha('GET', '/v1/events')).data.data;
  assert.deepEqual(events.map(e => [e.type, e.data.quote_id, e.data.fee_total_micro]), [['quote.created', q.id, 2_802_245_965]]);
  const fixed = await s.alpha('POST', '/v1/quotes', { kind: 'fixed', gpu_model: 'H100', region: 'US East', gpus: 64, ...WINDOW });
  assert.equal(fixed.status, 201);
  assert.deepEqual([fixed.data.fixed_rate_micro, fixed.data.deposit_micro, fixed.data.fee], [3_290_000, 3_537_408_000, null]);
});

test('quote guardrails answer 422 with the spec codes, and bad fields name themselves', async t => {
  const s = await setup(t);
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, window_end: '2026-12-20T00:00:00Z' }), 422, 'WINDOW_INVALID');
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, claim_by: '2026-11-07T20:00:00Z' }), 422, 'CLAIM_BY_INVALID');
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, cap_rate_micro: 20_000_000 }), 422, 'CAP_OUT_OF_RANGE');
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, kind: 'floor_indicative' }), 400, 'INVALID_REQUEST', 'kind');
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, gpus: 0 }), 400, 'INVALID_REQUEST', 'gpus');
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, window_start: 'soon' }), 400, 'INVALID_REQUEST', 'window_start');
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, supplier_id: 'nc_helix' }), 400, 'INVALID_REQUEST', 'supplier_id');
  assertError(await s.northwind('POST', '/v1/quotes', { kind: 'fixed', gpu_model: 'H100', region: 'US East', gpus: 8, ...WINDOW, cap_rate_micro: 1 }), 400, 'INVALID_REQUEST', 'cap_rate_micro');
  assertError(await s.helix('POST', '/v1/quotes', CAP), 422, 'RATE_STALE', null);
  s.f.advance(25 * 60 * MINUTE);
  assertError(await s.northwind('POST', '/v1/quotes', { ...CAP, window_start: '2026-11-10T00:00:00Z', window_end: '2026-11-17T00:00:00Z', claim_by: undefined }), 422, 'RATE_STALE');
});

/* ---------- public prices cannot be moved by a sample login ---------- */
test('public quotes price on the public supplier, which has no login, and a sample supplier can publish only within half and double its sample rate', async t => {
  const s = await setup(t);
  assert.equal(PUBLIC_SUPPLIER_ID, 'nc_reference');
  assert.equal(get(s.db, 'SELECT COUNT(*) AS n FROM accounts WHERE neocloud_id = ?', PUBLIC_SUPPLIER_ID).n, 0, 'nobody can sign in as the public supplier');
  assert.ok(get(s.db, 'SELECT 1 AS x FROM neoclouds WHERE id = ?', PUBLIC_SUPPLIER_ID), 'it is a seeded neocloud');
  s.f.advance(MINUTE);
  assert.equal((await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 6_380_000 })).status, 200, 'double is allowed');
  const query = '/api/quote?type=call&gpu=H100&region=US%20East&count=8&start=2026-11-07T21:00:00Z&end=2026-11-14T21:00:00Z&strike=3.5';
  const publicQuote = (await s.f.anonymous.get(query)).data;
  assert.deepEqual([publicQuote.supplierId, publicQuote.rateMicro], ['nc_reference', 3_190_000], 'the sample login moved nothing the public sees');
  s.f.advance(MINUTE);
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 6_380_001 }), 422, 'RATE_OUT_OF_RANGE', 'rate_micro');
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 1_594_999 }), 422, 'RATE_OUT_OF_RANGE', 'rate_micro');
  const bounded = await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 1 });
  assert.match(bounded.data.error.message, /between \$1\.595 and \$6\.38, half and double its sample rate of \$3\.19/);
  assertError(await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'Mars', rate_micro: 3_190_000 }), 422, 'RATE_OUT_OF_RANGE', 'gpu_model');
  assert.equal((await s.northwind('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 1_595_000 })).status, 200, 'half is allowed');
  // a supplier that is not seeded sample data is not bounded
  createAccount(s.db, { email: 'ops@new-cloud.example', passwordHash: 'not-a-real-hash', company: 'New Cloud', role: 'provider', capacity: [['H100', 'US East', 64]], at: s.at });
  assert.equal((await s.api(s.keyFor('ops@new-cloud.example'))('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 20_000_000 })).status, 200);
});
