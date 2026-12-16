// Developer API v1: API keys from the dashboard, bearer-only auth, the lease endpoints, error shape, idempotency,
// rate limits, the leak scan and the OpenAPI document.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { openDatabase, all, get } from '../lib/db.mjs';
import { createApiKey, hashKey, KEY_PATTERN, generateKey } from '../lib/compute/api-keys.mjs';
import { saveKey, buyLease } from '../lib/compute/leases.mjs';
import { createSimulatedBackend } from '../lib/compute/simulated.mjs';
import { createBackendSet } from '../lib/compute/backend.mjs';
import { REQUESTS_PER_MINUTE } from '../lib/compute/api.mjs';

const BUYER = 'demo@dodona.markets';
const LENDER = 'credit@meridian.example';
const card = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' };
const SSH_KEY = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64')} sam@laptop`;
const LEAKS = /simulated|dstack|northwind|helix|neocloud|provider|run_?ref|runRef|sim-[0-9a-f]|resources|key_hash|[0-9a-f]{64}/i;
const V1_ROUTES = ['GET /v1/account', 'GET /v1/gpu_types', 'GET /v1/leases', 'GET /v1/leases/{id}', 'POST /v1/leases/{id}/start', 'POST /v1/leases/{id}/stop', 'GET /v1/openapi.json'];

// a backend that counts launches and can hold each launch open for `delay` ms
function countingBackend(delay = 0) {
  const inner = createSimulatedBackend({ sshHost: 'ssh.compute.invalid' });
  const calls = { launch: 0 };
  return { calls, backend: { ...inner, launch: async input => { calls.launch++; if (delay) await new Promise(r => setTimeout(r, delay)); return inner.launch(input); } } };
}

async function setup(t, options = {}) {
  const db = openDatabase(':memory:');
  const f = await platformFixture({ computeReconcileMs: 0, db, ...options });
  t.after(() => f.cleanup());
  // a bearer-only client: no cookie and no Origin header, as a server-to-server call would send
  const api = (key, extra = {}) => async (method, path, headers = {}) => {
    const response = await fetch(f.origin + path, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...extra, ...headers } });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  return { f, db, api };
}

async function buyerWithKey(s, email = BUYER) {
  const dashboard = await s.f.as(email);
  const made = await dashboard.post('/api/compute/keys', { name: 'Build server' });
  assert.equal(made.status, 201);
  await dashboard.post('/api/compute/key', { publicKey: SSH_KEY });
  const buy = async (hours = 1) => (await dashboard.post('/api/compute/leases', { classKey: 'rtx5090-32', hours, card })).data.lease.ref;
  return { dashboard, secret: made.data.secret, key: made.data.key, call: s.api(made.data.secret), buy };
}

const assertError = (response, status, type, code) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.deepEqual(Object.keys(response.data.error).sort(), ['code', 'message', 'request_id', 'type']);
  assert.equal(response.data.error.type, type);
  assert.equal(response.data.error.code, code);
  assert.equal(response.data.error.request_id, response.headers.get('request-id'));
};

/* ---------- keys ---------- */
test('a key is shown once, listed without its secret, stored only as a hash, revocable, and capped at five', async t => {
  const s = await setup(t);
  const { dashboard, secret, key, call } = await buyerWithKey(s);
  assert.match(secret, KEY_PATTERN);
  assert.equal(key.prefix, secret.slice(0, 12));
  assert.equal(key.last4, secret.slice(-4));
  for (const path of ['/api/compute/keys', '/api/compute']) {
    const text = JSON.stringify((await dashboard.get(path)).data);
    assert.ok(!text.includes(secret) && !text.includes(hashKey(secret)) && !/secret/i.test(text), path);
  }
  const dump = JSON.stringify(all(s.db, 'SELECT * FROM api_keys'));
  assert.ok(dump.includes(hashKey(secret)) && !dump.includes(secret), 'only the hash is stored');
  assert.equal((await call('GET', '/v1/account')).status, 200);
  for (let i = 2; i <= 5; i++) assert.equal((await dashboard.post('/api/compute/keys', { name: `Key ${i}` })).status, 201);
  const sixth = await dashboard.post('/api/compute/keys', { name: 'One too many' });
  assert.equal(sixth.status, 409);
  assert.equal(sixth.data.error.code, 'too_many_keys');
  assert.equal((await dashboard.post('/api/compute/keys', { name: '' })).status, 400);
  const other = await s.f.as(LENDER);
  assert.equal((await other.post(`/api/compute/keys/${key.id}/revoke`)).status, 404, 'another account cannot revoke it');
  assert.equal((await dashboard.post(`/api/compute/keys/${key.id}/revoke`)).status, 200);
  assertError(await call('GET', '/v1/account'), 401, 'authentication_error', 'invalid_api_key');
  assert.equal((await dashboard.post('/api/compute/keys', { name: 'Room again' })).status, 201, 'revoking frees a place');
  assert.equal((await s.f.anonymous.get('/api/compute/keys')).status, 401);
});

test('generated keys use the whole base62 alphabet with no character favoured', () => {
  const counts = new Map();
  for (let i = 0; i < 2000; i++) for (const ch of generateKey().slice(7)) counts.set(ch, (counts.get(ch) || 0) + 1);
  assert.equal(counts.size, 62);
  const expected = 2000 * 40 / 62;
  for (const [ch, n] of counts) assert.ok(Math.abs(n - expected) < expected * 0.15, `${ch} appears ${n} times`);
});

/* ---------- auth ---------- */
test('the API refuses a missing, malformed, unknown or revoked key, a non-buyer account and a session cookie', async t => {
  const s = await setup(t);
  const { dashboard } = await buyerWithKey(s);
  assertError(await s.api(null)('GET', '/v1/leases'), 401, 'authentication_error', 'missing_api_key');
  for (const header of ['Basic abc', 'Bearer', 'Bearer  two spaces', 'dod_sk_abc']) assertError(await s.api(null)('GET', '/v1/leases', { Authorization: header }), 401, 'authentication_error', 'invalid_api_key');
  assertError(await s.api(`dod_sk_${'A'.repeat(40)}`)('GET', '/v1/leases'), 401, 'authentication_error', 'invalid_api_key');
  assertError(await s.api('dod_sk_short')('GET', '/v1/leases'), 401, 'authentication_error', 'invalid_api_key');
  const cookieOnly = await fetch(s.f.origin + '/v1/leases', { headers: { Cookie: dashboard.cookie, Origin: s.f.origin } });
  assert.equal(cookieOnly.status, 401, 'a session cookie never authenticates /v1');
  const admin = get(s.db, "SELECT * FROM accounts WHERE email = 'admin@dodona.markets'");
  const { secret } = createApiKey(s.db, admin, { name: 'Admin script' }, new Date().toISOString());
  assertError(await s.api(secret)('GET', '/v1/leases'), 403, 'authentication_error', 'account_not_allowed');
  const response = await s.api(null)('GET', '/v1/leases');
  assert.equal(response.headers.get('access-control-allow-origin'), null, 'no CORS headers');
});

test('in production a POST with a valid key and no Origin header works', async t => {
  const s = await setup(t, { production: true, origin: 'https://dodona.test', tokenSecret: 'p'.repeat(40) });
  assert.equal((await s.f.anonymous.get('/api/offers')).status, 200, 'boots and seeds the database');
  const buyer = get(s.db, 'SELECT * FROM accounts WHERE email = ?', BUYER);
  const now = Date.parse('2026-10-23T12:00:00Z');
  const { secret } = createApiKey(s.db, buyer, { name: 'Prod' }, new Date(now).toISOString());
  saveKey(s.db, buyer, SSH_KEY, now);
  const lease = buyLease(s.db, createBackendSet({ main: createSimulatedBackend(), sample: createSimulatedBackend() }), buyer, { classKey: 'rtx5090-32', hours: 1, card }, now);
  const started = await s.api(secret)('POST', `/v1/leases/${lease.ref}/start`);
  assert.equal(started.status, 200);
  assert.equal(started.data.status, 'running');
  const platformPost = await fetch(s.f.origin + '/api/compute/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(platformPost.status, 403, 'the cookie routes still demand an Origin in production');
});

/* ---------- leases ---------- */
test('list, paginate, read, start and stop leases, scoped to the key’s account', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  const refs = [await me.buy(), await me.buy(2), await me.buy(3)];
  const types = (await me.call('GET', '/v1/gpu_types')).data;
  assert.deepEqual(types.data.map(g => [g.object, g.id, g.gpu_model, g.vram_gb, g.available]), [['gpu_type', 'rtx5090-32', 'RTX 5090', 32, 1]]);
  const all3 = (await me.call('GET', '/v1/leases')).data;
  assert.equal(all3.object, 'list');
  assert.equal(all3.has_more, false);
  assert.deepEqual(all3.data.map(l => l.id).sort(), [...refs].sort());
  const first = (await me.call('GET', '/v1/leases?limit=2')).data;
  assert.equal(first.data.length, 2);
  assert.equal(first.has_more, true);
  const second = (await me.call('GET', `/v1/leases?limit=2&starting_after=${first.data[1].id}`)).data;
  assert.equal(second.has_more, false);
  assert.deepEqual([...first.data, ...second.data].map(l => l.id), all3.data.map(l => l.id), 'pages cover the list in order');
  for (const bad of ['limit=0', 'limit=101', 'limit=abc', 'starting_after=CMP-NOPENO']) assertError(await me.call('GET', `/v1/leases?${bad}`), 400, 'invalid_request_error', bad.startsWith('limit') ? 'parameter_invalid' : 'resource_missing');
  const one = (await me.call('GET', `/v1/leases/${refs[0]}`)).data;
  assert.deepEqual(Object.keys(one), ['object', 'id', 'gpu_type', 'status', 'hours', 'seconds_purchased', 'seconds_used', 'seconds_left', 'ssh', 'created_at', 'ended_at']);
  assert.equal(one.status, 'ready');
  const started = (await me.call('POST', `/v1/leases/${refs[0]}/start`)).data;
  assert.equal(started.status, 'running');
  assert.match(started.ssh.command, /^ssh \S+@ssh\.compute\.invalid$/);
  assertError(await me.call('POST', `/v1/leases/${refs[0]}/start`), 409, 'invalid_request_error', 'invalid_state');
  assertError(await me.call('POST', `/v1/leases/${refs[1]}/start`), 503, 'api_error', 'capacity_unavailable');
  s.f.advance(15 * 60 * 1000);
  const stopped = (await me.call('POST', `/v1/leases/${refs[0]}/stop`)).data;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.seconds_used, 900);
  assertError(await me.call('POST', `/v1/leases/${refs[0]}/stop`), 409, 'invalid_request_error', 'invalid_state');
  const other = await buyerWithKey(s, LENDER);
  for (const [method, path] of [['GET', `/v1/leases/${refs[0]}`], ['POST', `/v1/leases/${refs[0]}/start`], ['POST', `/v1/leases/${refs[0]}/stop`]]) assertError(await other.call(method, path), 404, 'invalid_request_error', 'resource_missing');
  assert.equal((await other.call('GET', '/v1/leases')).data.data.length, 0);
  assertError(await me.call('GET', '/v1/nothing'), 404, 'invalid_request_error', 'resource_missing');
  assert.equal((await me.call('DELETE', '/v1/leases')).status, 405);
  const account = (await me.call('GET', '/v1/account')).data;
  assert.deepEqual(account, { object: 'account', company: 'Sample Labs', key: { name: 'Build server', prefix: me.key.prefix, last4: me.key.last4 } });
});

test('every response carries a Request-Id, and errors use one shape', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  const ids = new Set();
  for (const response of [await me.call('GET', '/v1/leases'), await me.call('GET', '/v1/leases/CMP-NOPENO'), await s.api(null)('GET', '/v1/openapi.json')]) {
    assert.match(response.headers.get('request-id'), /^req_[0-9a-f]{24}$/);
    ids.add(response.headers.get('request-id'));
  }
  assert.equal(ids.size, 3);
  assertError(await me.call('POST', '/v1/leases/CMP-NOPENO/start'), 404, 'invalid_request_error', 'resource_missing');
});

/* ---------- idempotency ---------- */
test('an Idempotency-Key replays the stored answer without acting twice, and refuses a different request', async t => {
  const { calls, backend } = countingBackend();
  const s = await setup(t, { sampleCompute: backend });
  const me = await buyerWithKey(s);
  const [a, b] = [await me.buy(), await me.buy()];
  const first = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-1' });
  const again = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-1' });
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.deepEqual(again.data, first.data);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.equal(first.headers.get('idempotent-replayed'), null);
  assert.notEqual(again.headers.get('request-id'), first.headers.get('request-id'));
  assert.equal(calls.launch, 1, 'the backend was asked once');
  assertError(await me.call('POST', `/v1/leases/${b}/start`, { 'Idempotency-Key': 'start-a-1' }), 409, 'invalid_request_error', 'idempotency_error');
  assertError(await me.call('POST', `/v1/leases/${a}/stop`, { 'Idempotency-Key': 'start-a-1' }), 409, 'invalid_request_error', 'idempotency_error');
  assertError(await me.call('POST', `/v1/leases/${a}/stop`, { 'Idempotency-Key': 'x'.repeat(256) }), 400, 'invalid_request_error', 'idempotency_key_invalid');
  const conflict = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-2' });
  assert.equal(conflict.status, 409);
  const replayedError = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-2' });
  assert.deepEqual(replayedError.data, conflict.data, 'an error answer replays too');
  const other = await buyerWithKey(s, LENDER);
  assertError(await other.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-1' }), 404, 'invalid_request_error', 'resource_missing');
});

test('two concurrent requests with the same Idempotency-Key run once', async t => {
  const { calls, backend } = countingBackend(150);
  const s = await setup(t, { sampleCompute: backend });
  const me = await buyerWithKey(s);
  const ref = await me.buy();
  const [x, y] = await Promise.all([me.call('POST', `/v1/leases/${ref}/start`, { 'Idempotency-Key': 'same' }), me.call('POST', `/v1/leases/${ref}/start`, { 'Idempotency-Key': 'same' })]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal([x, y].find(r => r.status === 409).data.error.code, 'idempotency_error');
  assert.equal(calls.launch, 1);
  const later = await me.call('POST', `/v1/leases/${ref}/start`, { 'Idempotency-Key': 'same' });
  assert.equal(later.status, 200);
  assert.equal(later.headers.get('idempotent-replayed'), 'true');
});

test('stored answers older than 24 hours are purged', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  const [a, b] = [await me.buy(), await me.buy()];
  await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'daily' });
  assert.equal(all(s.db, 'SELECT * FROM api_idempotency').length, 1);
  s.f.advance(25 * 60 * 60 * 1000);
  const reused = await me.call('POST', `/v1/leases/${b}/stop`, { 'Idempotency-Key': 'daily' });
  assert.equal(reused.status, 409);
  assert.equal(reused.data.error.code, 'invalid_state', 'the old claim was gone, so this ran as a new request');
  assert.deepEqual(all(s.db, 'SELECT path FROM api_idempotency').map(r => r.path), [`/v1/leases/${b}/stop`]);
});

/* ---------- limits, leaks, OpenAPI ---------- */
test('each key is rate limited and gets 429 with Retry-After', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  for (let i = 0; i < REQUESTS_PER_MINUTE; i++) assert.equal((await me.call('GET', '/v1/account')).status, 200, `request ${i + 1}`);
  const limited = await me.call('GET', '/v1/account');
  assertError(limited, 429, 'rate_limit_error', 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  const other = await buyerWithKey(s, LENDER);
  assert.equal((await other.call('GET', '/v1/account')).status, 200, 'another key has its own budget');
});

test('no /v1 answer names a provider, backend kind, run reference or key hash', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  const ref = await me.buy();
  const reads = [await me.call('GET', '/v1/account'), await me.call('GET', '/v1/gpu_types'), await me.call('POST', `/v1/leases/${ref}/start`), await me.call('GET', '/v1/leases'), await me.call('GET', `/v1/leases/${ref}`), await me.call('POST', `/v1/leases/${ref}/stop`)];
  const runRef = get(s.db, 'SELECT run_ref FROM compute_leases WHERE ref = ?', ref).run_ref;
  for (const { status, data } of reads) {
    assert.equal(status, 200);
    const text = JSON.stringify(data);
    assert.doesNotMatch(text, LEAKS);
    assert.ok(!text.includes(runRef) && !text.includes(me.secret));
  }
});

test('the OpenAPI document parses, lists every /v1 route, and every documented path is served', async t => {
  const s = await setup(t);
  const response = await s.api(null)('GET', '/v1/openapi.json');
  assert.equal(response.status, 200);
  const doc = response.data;
  assert.equal(doc.openapi, '3.1.0');
  const documented = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map(method => `${method.toUpperCase()} ${path}`));
  assert.deepEqual(documented.sort(), [...V1_ROUTES].sort());
  for (const entry of documented) {
    const [method, path] = entry.split(' ');
    const served = await s.api(null)(method, path.replace('{id}', 'CMP-ABCDEF'));
    assert.equal(served.status, path === '/v1/openapi.json' ? 200 : 401, `${entry} is served and asks for a key`);
  }
  for (const [path, ops] of Object.entries(doc.paths)) for (const op of Object.values(ops)) for (const schema of JSON.stringify(op).match(/#\/components\/schemas\/\w+/g) || []) assert.ok(doc.components.schemas[schema.split('/').pop()], `${path} uses ${schema}`);
  assert.deepEqual(doc.paths['/v1/leases/{id}/start'].post.parameters.map(p => p.name), ['id', 'Idempotency-Key']);
});

test('with the platform off /v1 is not served', async t => {
  const s = await setup(t, { platform: false });
  assert.equal((await fetch(s.f.origin + '/v1/openapi.json')).status, 404);
});
