// /v1 lease endpoints: API keys from the dashboard, bearer-only auth, the lease endpoints, the one error shape,
// required idempotency, rate limits and the leak scan. The supplier endpoints are in provider-api.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { openDatabase, all, get } from '../lib/db.mjs';
import { createApiKey, hashKey, KEY_PATTERN, generateKey } from '../lib/api/keys.mjs';
import { saveKey, buyLease } from '../lib/compute/leases.mjs';
import { createSimulatedBackend } from '../lib/compute/simulated.mjs';
import { createBackendSet } from '../lib/compute/backend.mjs';
import { REQUESTS_PER_MINUTE } from '../lib/api/dispatcher.mjs';

const BUYER = 'demo@dodona.markets';
const LENDER = 'credit@meridian.example';
const card = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' };
const SSH_KEY = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64')} sam@laptop`;
const LEAKS = /simulated|dstack|northwind|helix|neocloud|provider|run_?ref|runRef|sim-[0-9a-f]|resources|key_hash|[0-9a-f]{64}/i;

// a backend that counts launches and can hold each launch open for `delay` ms
function countingBackend(delay = 0) {
  const inner = createSimulatedBackend({ sshHost: 'ssh.compute.invalid' });
  const calls = { launch: 0 };
  return { calls, backend: { ...inner, launch: async input => { calls.launch++; if (delay) await new Promise(r => setTimeout(r, delay)); return inner.launch(input); } } };
}

let idem = 0;
async function setup(t, options = {}) {
  const db = openDatabase(':memory:');
  const f = await platformFixture({ computeReconcileMs: 0, webhookWorkerMs: 0, db, ...options });
  t.after(() => f.cleanup());
  // a bearer-only client: no cookie and no Origin header, as a server-to-server call would send; every POST gets a fresh
  // Idempotency-Key unless the test names one (or passes null to send none)
  const api = key => async (method, path, headers = {}) => {
    const sent = { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers };
    if (method === 'POST' && !('Idempotency-Key' in headers)) sent['Idempotency-Key'] = `auto-${++idem}`;
    for (const [name, value] of Object.entries(sent)) if (value === null) delete sent[name];
    const response = await fetch(f.origin + path, { method, headers: sent });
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

const assertError = (response, status, code, param) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.deepEqual(Object.keys(response.data.error).sort(), ['code', 'message', 'param']);
  assert.equal(response.data.error.code, code);
  if (param !== undefined) assert.equal(response.data.error.param, param);
  assert.match(response.headers.get('request-id'), /^req_[0-9a-f]{24}$/);
};

/* ---------- keys ---------- */
test('a buyer key is sk_test_, shown once, listed without its secret, stored only as a hash, revocable, and capped at five', async t => {
  const s = await setup(t);
  const { dashboard, secret, key, call } = await buyerWithKey(s);
  assert.match(secret, KEY_PATTERN);
  assert.match(secret, /^sk_test_[0-9A-Za-z]{40}$/);
  assert.deepEqual([key.kind, key.mode, key.prefix, key.last4], ['secret', 'test', secret.slice(0, 13), secret.slice(-4)]);
  for (const path of ['/api/compute/keys', '/api/compute']) {
    const text = JSON.stringify((await dashboard.get(path)).data);
    assert.ok(!text.includes(secret) && !text.includes(hashKey(secret)) && !/"secret":/.test(text), path);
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
  assertError(await call('GET', '/v1/account'), 401, 'INVALID_API_KEY', null);
  assert.equal((await dashboard.post('/api/compute/keys', { name: 'Room again' })).status, 201, 'revoking frees a place');
  assert.equal((await s.f.anonymous.get('/api/compute/keys')).status, 401);
});

test('a buyer cannot get a live key or a publishable key', async t => {
  const s = await setup(t);
  const dashboard = await s.f.as(BUYER);
  const live = await dashboard.post('/api/compute/keys', { name: 'Live', mode: 'live' });
  assert.equal(live.status, 403);
  assert.equal(live.data.error.code, 'LIVE_KEYS_UNAVAILABLE');
  assert.equal((await dashboard.post('/api/compute/keys', { name: 'Widget', kind: 'publishable' })).status, 400);
  assert.equal((await dashboard.post('/api/compute/keys', { name: 'Odd', kind: 'admin' })).status, 400);
  assert.equal(all(s.db, 'SELECT id FROM api_keys').length, 0);
});

test('generated keys use the whole base62 alphabet with no character favoured', () => {
  const counts = new Map();
  for (let i = 0; i < 2000; i++) for (const ch of generateKey().slice('sk_test_'.length)) counts.set(ch, (counts.get(ch) || 0) + 1);
  assert.equal(counts.size, 62);
  const expected = 2000 * 40 / 62;
  for (const [ch, n] of counts) assert.ok(Math.abs(n - expected) < expected * 0.15, `${ch} appears ${n} times`);
  assert.match(generateKey('publishable', 'live'), /^pk_live_[0-9A-Za-z]{40}$/);
});

/* ---------- auth ---------- */
test('the API refuses a missing, malformed, unknown or revoked key and a session cookie; a provider key sees only its own leases', async t => {
  const s = await setup(t);
  const { dashboard } = await buyerWithKey(s);
  assertError(await s.api(null)('GET', '/v1/leases'), 401, 'MISSING_API_KEY');
  for (const header of ['Basic abc', 'Bearer', 'Bearer  two spaces', 'sk_test_abc']) assertError(await s.api(null)('GET', '/v1/leases', { Authorization: header }), 401, 'INVALID_API_KEY');
  assertError(await s.api(`sk_test_${'A'.repeat(40)}`)('GET', '/v1/leases'), 401, 'INVALID_API_KEY');
  assertError(await s.api(`dod_sk_${'A'.repeat(40)}`)('GET', '/v1/leases'), 401, 'INVALID_API_KEY', null);
  const cookieOnly = await fetch(s.f.origin + '/v1/leases', { headers: { Cookie: dashboard.cookie, Origin: s.f.origin } });
  assert.equal(cookieOnly.status, 401, 'a session cookie never authenticates /v1');
  const provider = get(s.db, "SELECT * FROM accounts WHERE email = 'ops@northwind.example'");
  const { secret } = createApiKey(s.db, provider, { name: 'Supplier script' }, new Date().toISOString());
  // providers are a buying role here (they can lease compute too), so their key reads their own leases, none of Sample Labs'
  assert.deepEqual((await s.api(secret)('GET', '/v1/leases')).data.data, []);
  const admin = get(s.db, "SELECT * FROM accounts WHERE email = 'admin@dodona.markets'");
  assert.throws(() => createApiKey(s.db, admin, { name: 'Admin script' }, new Date().toISOString()), e => e.code === 'ACCOUNT_NOT_ALLOWED');
  const response = await s.api(null)('GET', '/v1/leases');
  assert.equal(response.headers.get('access-control-allow-origin'), null, 'no CORS headers');
});

test('in production a POST with a valid key, an Idempotency-Key and no Origin header works', async t => {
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
  for (const bad of ['limit=0', 'limit=101', 'limit=abc', 'starting_after=CMP-NOPENO']) assertError(await me.call('GET', `/v1/leases?${bad}`), 400, 'INVALID_REQUEST', bad.split('=')[0]);
  const one = (await me.call('GET', `/v1/leases/${refs[0]}`)).data;
  assert.deepEqual(Object.keys(one), ['object', 'id', 'gpu_type', 'status', 'hours', 'seconds_purchased', 'seconds_used', 'seconds_left', 'ssh', 'created_at', 'ended_at']);
  assert.equal(one.status, 'ready');
  const started = (await me.call('POST', `/v1/leases/${refs[0]}/start`)).data;
  assert.equal(started.status, 'running');
  assert.match(started.ssh.command, /^ssh \S+@ssh\.compute\.invalid$/);
  assertError(await me.call('POST', `/v1/leases/${refs[0]}/start`), 409, 'INVALID_STATE');
  assertError(await me.call('POST', `/v1/leases/${refs[1]}/start`), 503, 'POOL_UNAVAILABLE');
  s.f.advance(15 * 60 * 1000);
  const stopped = (await me.call('POST', `/v1/leases/${refs[0]}/stop`)).data;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.seconds_used, 900);
  assertError(await me.call('POST', `/v1/leases/${refs[0]}/stop`), 409, 'INVALID_STATE');
  const other = await buyerWithKey(s, LENDER);
  for (const [method, path] of [['GET', `/v1/leases/${refs[0]}`], ['POST', `/v1/leases/${refs[0]}/start`], ['POST', `/v1/leases/${refs[0]}/stop`]]) assertError(await other.call(method, path), 404, 'RESOURCE_MISSING');
  assert.equal((await other.call('GET', '/v1/leases')).data.data.length, 0);
  assertError(await me.call('GET', '/v1/nothing'), 404, 'RESOURCE_MISSING');
  const wrongMethod = await me.call('DELETE', '/v1/leases');
  assertError(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  const account = (await me.call('GET', '/v1/account')).data;
  assert.deepEqual(account, { object: 'account', company: 'Sample Labs', supplier_id: null, key: { name: 'Build server', kind: 'secret', mode: 'test', prefix: me.key.prefix, last4: me.key.last4 } });
});

test('every response carries a distinct Request-Id', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  const ids = new Set();
  for (const response of [await me.call('GET', '/v1/leases'), await me.call('GET', '/v1/leases/CMP-NOPENO'), await s.api(null)('GET', '/v1/openapi.json')]) {
    assert.match(response.headers.get('request-id'), /^req_[0-9a-f]{24}$/);
    ids.add(response.headers.get('request-id'));
  }
  assert.equal(ids.size, 3);
  assertError(await me.call('POST', '/v1/leases/CMP-NOPENO/start'), 404, 'RESOURCE_MISSING');
});

/* ---------- idempotency ---------- */
test('every POST needs an Idempotency-Key; a replay returns the first answer and a different request is refused', async t => {
  const { calls, backend } = countingBackend();
  const s = await setup(t, { sampleCompute: backend });
  const me = await buyerWithKey(s);
  const [a, b] = [await me.buy(), await me.buy()];
  assertError(await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': null }), 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key');
  assert.equal(calls.launch, 0, 'nothing ran without the key');
  const first = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-1' });
  const again = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-1' });
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.deepEqual(again.data, first.data);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.equal(first.headers.get('idempotent-replayed'), null);
  assert.notEqual(again.headers.get('request-id'), first.headers.get('request-id'));
  assert.equal(calls.launch, 1, 'the backend was asked once');
  assertError(await me.call('POST', `/v1/leases/${b}/start`, { 'Idempotency-Key': 'start-a-1' }), 409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key');
  assertError(await me.call('POST', `/v1/leases/${a}/stop`, { 'Idempotency-Key': 'start-a-1' }), 409, 'IDEMPOTENCY_CONFLICT');
  assertError(await me.call('POST', `/v1/leases/${a}/stop`, { 'Idempotency-Key': 'x'.repeat(256) }), 400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key');
  const conflict = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-2' });
  assert.equal(conflict.status, 409);
  const replayedError = await me.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-2' });
  assert.deepEqual(replayedError.data, conflict.data, 'an error answer replays too');
  const other = await buyerWithKey(s, LENDER);
  assertError(await other.call('POST', `/v1/leases/${a}/start`, { 'Idempotency-Key': 'start-a-1' }), 404, 'RESOURCE_MISSING');
});

test('two concurrent requests with the same Idempotency-Key run once', async t => {
  const { calls, backend } = countingBackend(150);
  const s = await setup(t, { sampleCompute: backend });
  const me = await buyerWithKey(s);
  const ref = await me.buy();
  const [x, y] = await Promise.all([me.call('POST', `/v1/leases/${ref}/start`, { 'Idempotency-Key': 'same' }), me.call('POST', `/v1/leases/${ref}/start`, { 'Idempotency-Key': 'same' })]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal([x, y].find(r => r.status === 409).data.error.code, 'IDEMPOTENCY_CONFLICT');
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
  assert.equal(reused.data.error.code, 'INVALID_STATE', 'the old claim was gone, so this ran as a new request');
  assert.deepEqual(all(s.db, 'SELECT path FROM api_idempotency').map(r => r.path), [`/v1/leases/${b}/stop`]);
});

/* ---------- limits, leaks ---------- */
test('each key is rate limited and gets 429 with Retry-After', async t => {
  const s = await setup(t);
  const me = await buyerWithKey(s);
  for (let i = 0; i < REQUESTS_PER_MINUTE; i++) assert.equal((await me.call('GET', '/v1/account')).status, 200, `request ${i + 1}`);
  const limited = await me.call('GET', '/v1/account');
  assertError(limited, 429, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  const other = await buyerWithKey(s, LENDER);
  assert.equal((await other.call('GET', '/v1/account')).status, 200, 'another key has its own budget');
});

test('no /v1 lease answer names a provider, backend kind, run reference or key hash', async t => {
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

test('with the platform off /v1 is not served', async t => {
  const s = await setup(t, { platform: false });
  assert.equal((await fetch(s.f.origin + '/v1/openapi.json')).status, 404);
});
