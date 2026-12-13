// Contract endpoints of /v1 over the contract service: every endpoint called once in test mode with a real key, the
// webhook events a sample receiver verifies, ownership, idempotency, guardrails, exposure, and scenarios S7 and S8.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { platformFixture } from './fixture.mjs';
import { openDatabase, get, insert } from '../lib/db.mjs';
import { createAccount } from '../lib/auth.mjs';
import { createApiKey } from '../lib/api/keys.mjs';
import { apiRoutes } from '../lib/api/routes.mjs';
import { compileRoutes } from '../lib/api/dispatcher.mjs';
import { signatureHeader } from '../lib/provider-api/webhooks.mjs';
import { verify, webhookHandler } from '../docs/examples/webhook-receiver.mjs';
import { grantMandate } from '../lib/provider-api/mandates.mjs';
import { accountRef } from '../lib/provider-api/views.mjs';

const START = Date.parse('2026-10-23T12:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const WINDOW = { window_start: '2026-11-07T21:00:00Z', window_end: '2026-11-14T21:00:00Z' };
const CAP = { kind: 'cap', gpu_model: 'H100', region: 'US East', gpus: 64, ...WINDOW, claim_by: '2026-11-04T21:00:00Z', cap_rate_micro: 3_500_000 };
const WINDOW_DAYS = ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'];

let idem = 0;
async function setup(t, options = {}) {
  const db = openDatabase(':memory:');
  let time = START;
  const f = await platformFixture({ computeReconcileMs: 0, webhookWorkerMs: 0, db, webhookOptions: { allowPrivateHosts: true }, ...options });
  t.after(() => f.cleanup());
  assert.equal((await f.anonymous.get('/api/offers')).status, 200, 'boots and seeds the database');
  const hits = [];
  const api = key => async (method, path, body, headers = {}) => {
    const sent = { Authorization: `Bearer ${key}`, ...headers };
    if (method === 'POST' && !('Idempotency-Key' in headers)) sent['Idempotency-Key'] = `contract-test-${++idem}`;
    if (body !== undefined) sent['Content-Type'] = 'application/json';
    for (const [name, value] of Object.entries(sent)) if (value === null) delete sent[name];
    hits.push([method, path.split('?')[0]]);
    const response = await fetch(f.origin + path, { method, headers: sent, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  const at = new Date(START).toISOString();
  const account = email => get(db, 'SELECT * FROM accounts WHERE email = ?', email);
  const keyFor = (email, body = {}) => createApiKey(db, account(email), { name: 'Test', ...body }, at).secret;
  // two suppliers of the test's own, so seeded sample contracts, capacity and rates never interfere
  for (const [id, name, email] of [['nc_alpha', 'Alpha Cloud', 'ops@alpha.example'], ['nc_beta', 'Beta Cloud', 'ops@beta.example']]) {
    insert(db, 'neoclouds', { id, name }, at);
    createAccount(db, { email, passwordHash: 'not-a-real-hash', company: name, role: 'provider', neocloudId: id, at });
  }
  createAccount(db, { email: 'team@second.example', passwordHash: 'not-a-real-hash', company: 'Second Labs', role: 'buyer', at });
  const alpha = api(keyFor('ops@alpha.example'));
  const posted = await alpha('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  return {
    f, db, hits, api, keyFor, alpha,
    beta: api(keyFor('ops@beta.example')),
    buyerId: account('demo@dodona.markets').id,
    secondId: account('team@second.example').id,
    // both buyers let Alpha act for all their contracts, as they would by ticking both boxes on the hosted booking page
    buyerRef: consent(db, account('demo@dodona.markets').id, 'nc_alpha', at),
    secondRef: consent(db, account('team@second.example').id, 'nc_alpha', at),
    now: () => time,
    advance(ms) { f.advance(ms); time += ms; },
    advanceTo(iso) { this.advance(Date.parse(iso) - time); },
  };
}

function consent(db, buyerId, supplierId, at) {
  grantMandate(db, { buyerId, supplierId, scope: 'all' }, at);
  return accountRef(db, supplierId, buyerId, at);
}

const assertError = (response, status, code, param) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.equal(response.data.error.code, code, JSON.stringify(response.data));
  if (param !== undefined) assert.equal(response.data.error.param, param);
};

async function capacity(s, reservable, days = WINDOW_DAYS) {
  const set = await s.alpha('PUT', '/v1/capacity', { gpu_model: 'H100', region: 'US East', days: days.map(day => ({ day, reservable })) });
  assert.equal(set.status, 200, JSON.stringify(set.data));
}

async function quote(s, body = CAP) {
  const made = await s.alpha('POST', '/v1/quotes', body);
  assert.equal(made.status, 201, JSON.stringify(made.data));
  return made.data;
}

async function book(s, buyerRef = s.buyerRef, body = CAP) {
  const q = await quote(s, body);
  return s.alpha('POST', '/v1/contracts', { quote_id: q.id, buyer_ref: buyerRef });
}

// a local receiver whose handler is the sample's, built once the endpoint's secret is known
async function sampleReceiver(t, now) {
  const events = [];
  let handle = (request, response) => { response.writeHead(503); response.end(); };
  const server = createServer((request, response) => handle(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return {
    events, url: `http://127.0.0.1:${server.address().port}/hooks`,
    useSecret(secret) { handle = webhookHandler({ secret, now, onEvent: event => events.push(event) }); },
  };
}

/* ---------- every endpoint, and the events a sample receiver verifies ---------- */
test('every /v1 endpoint answers a real test-mode key, and the sample receiver verifies contract.booked', async t => {
  const s = await setup(t);
  const receiver = await sampleReceiver(t, s.now);
  const hook = await s.alpha('POST', '/v1/webhook_endpoints', { url: receiver.url });
  assert.equal(hook.status, 201);
  receiver.useSecret(hook.data.secret);
  assert.equal((await s.alpha('GET', '/v1/webhook_endpoints')).status, 200);

  assert.equal((await s.alpha('GET', '/v1/account')).data.supplier_id, 'nc_alpha');
  assert.equal((await s.alpha('GET', '/v1/openapi.json')).status, 200);
  assert.equal((await s.alpha('GET', '/v1/gpu_types')).status, 200, 'a provider account can also lease compute');
  assert.equal((await s.alpha('GET', '/v1/leases')).status, 200);
  for (const [method, path] of [['GET', '/v1/leases/lease_missing'], ['POST', '/v1/leases/lease_missing/start'], ['POST', '/v1/leases/lease_missing/stop']]) {
    assertError(await s.alpha(method, path, method === 'POST' ? {} : undefined), 404, 'RESOURCE_MISSING');
  }
  s.advance(MINUTE);
  const posted = await s.alpha('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  await capacity(s, 256);
  assert.equal((await s.alpha('GET', '/v1/capacity?gpu_model=H100')).data.data.length, WINDOW_DAYS.length);

  const q = await quote(s);
  assert.equal((await s.alpha('GET', `/v1/quotes/${q.id}`)).data.id, q.id);
  const presets = await s.alpha('POST', '/v1/quotes/presets', { gpu_model: 'H100', region: 'US East', gpus: 64, ...WINDOW, claim_by: CAP.claim_by });
  assert.equal(presets.status, 201, JSON.stringify(presets.data));
  assert.deepEqual(presets.data.data.map(p => [p.name, p.quote?.cap_rate_micro ?? p.error.code]), [['posted_rate', 3_190_000], ['plus_10', 3_510_000], ['plus_20', 3_830_000]]);
  const booked = await s.alpha('POST', '/v1/contracts', { quote_id: q.id, buyer_ref: s.buyerRef });
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const a = booked.data;
  assert.deepEqual([a.object, a.kind, a.status, a.supplier_id, a.buyer_ref, a.holder_ref], ['contract', 'cap', 'booked', 'nc_alpha', s.buyerRef, s.buyerRef]);
  assert.ok(!JSON.stringify(a).includes(s.buyerId) && !('fee_plan' in a), 'no internal account id and no fee plan');
  assert.deepEqual([a.fee_total_micro, a.platform_fee_micro, a.supplier_fee_micro], [q.fee.total_micro, q.fee.platform_fee_micro, q.fee.supplier_fee_micro]);
  assert.equal(a.cap_rate_micro, 3_500_000);
  assert.equal(a.escrow.held_micro + a.escrow.advanced_micro, a.fee_total_micro, 'the fee is held, less the advance');
  assert.equal(a.model_id, 'capstrip-ou-jump-v1');
  for (const [name, value] of Object.entries(a)) if (/_at$|^window_|^claim_by$/.test(name) && value !== null) assert.match(value, /Z$/, `${name} is UTC`);

  const b = (await book(s)).data;
  const c = (await book(s)).data;
  const offered = await s.alpha('POST', `/v1/contracts/${b.id}/transfer`, { to_ref: s.secondRef, price_micro: 2_000_000_000 });
  assert.equal(offered.status, 201, JSON.stringify(offered.data));
  assert.deepEqual([offered.data.object, offered.data.status, offered.data.price_micro], ['transfer', 'offered', 2_000_000_000]);
  const accepted = await s.alpha('POST', `/v1/transfers/${offered.data.id}/accept`, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.deepEqual([accepted.data.status, accepted.data.seller_receives_micro, accepted.data.platform_fee_micro], ['accepted', 1_900_000_000, 100_000_000]);
  assert.equal(accepted.data.contract.holder_ref, s.secondRef, 'the holder changes and the terms do not');
  assert.equal(accepted.data.contract.cap_rate_micro, b.cap_rate_micro);

  const cancelled = await s.alpha('POST', `/v1/contracts/${c.id}/cancel`, {});
  assert.deepEqual([cancelled.status, cancelled.data.status, cancelled.data.refund_micro], [200, 'cancelled', 0], 'the fee is kept by default');

  const claimed = await s.alpha('POST', `/v1/contracts/${a.id}/claim`, { gpus: 32 });
  assert.deepEqual([claimed.status, claimed.data.status, claimed.data.claimed_gpus], [200, 'claimed', 32]);
  s.advanceTo(WINDOW.window_start);
  const started = await s.alpha('POST', `/v1/contracts/${a.id}/delivery`, { status: 'started' });
  assert.deepEqual([started.status, started.data.status], [200, 'delivering']);
  s.advance(HOUR);
  const usage = await s.alpha('POST', '/v1/usage', { records: [{ contract_id: a.id, hour_start: WINDOW.window_start, available_gpu_hours: 32 }] });
  assert.equal(usage.status, 200, JSON.stringify(usage.data));
  assert.deepEqual(usage.data.data.map(u => [u.object, u.contract_id, u.available_gpu_hours]), [['usage_record', a.id, 32]]);

  const exposure = await s.alpha('GET', '/v1/exposure?from=2026-11-07&to=2026-11-14');
  assert.equal(exposure.status, 200);
  assert.equal(exposure.data.data.length, 8);
  const first = exposure.data.data[0];
  assert.deepEqual([first.object, first.day, first.reservable_gpus], ['exposure_day', '2026-11-07', 256]);
  assert.equal(first.claimed_gpus, 32);
  assert.equal(first.reserved_gpus, 32 + 64, 'the claimed half of one contract and all of the transferred one stay reserved');
  // three hours of 2026-11-07 are in the window, 32 claimed GPUs and 64 booked GPUs at the $3.50 cap
  assert.equal(first.capped_notional_micro, (32 + 64) * 3 * 3_500_000);
  const contracts = (await s.alpha('GET', '/v1/contracts')).data;
  assert.deepEqual(contracts.data.map(x => x.id), [a.id, b.id, c.id]);
  const held = exposure.data.data.reduce((sum, d) => sum + d.fee_held_micro, 0);
  assert.equal(held, contracts.data.reduce((sum, x) => sum + x.escrow.held_micro, 0), 'held money adds up across the days');
  assert.equal((await s.alpha('GET', `/v1/contracts/${a.id}`)).data.status, 'delivering');

  const types = (await s.alpha('GET', '/v1/events?limit=100')).data.data.map(e => e.type);
  for (const type of ['quote.created', 'contract.booked', 'contract.transferred', 'contract.cancelled', 'payout.released', 'contract.claimed', 'delivery.started', 'usage.recorded']) {
    assert.ok(types.includes(type), type);
  }
  // each supplier call starts a delivery pass for that supplier's pending events, so keep calling until they are all out
  const bookedEvents = () => receiver.events.filter(e => e.type === 'contract.booked');
  for (let i = 0; i < 50 && bookedEvents().length < 3; i++) {
    await s.alpha('GET', '/v1/webhook_endpoints');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const verified = bookedEvents();
  assert.equal(verified.length, 3, 'each booking reached the sample receiver with a valid signature');
  assert.deepEqual(verified.map(e => e.data.contract.id).sort(), [a.id, b.id, c.id].sort());
  assert.equal((await s.alpha('DELETE', `/v1/webhook_endpoints/${hook.data.id}`)).status, 200);

  const missed = compileRoutes(apiRoutes()).filter(route => !s.hits.some(([method, path]) => method === route.method && route.pattern.test(path))).map(r => `${r.method} ${r.path}`);
  assert.deepEqual(missed, [], 'every route in the table was called');
});

test('the sample receiver refuses a forged, altered or stale signature', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'contract.booked', data: {} });
  const header = signatureHeader('whsec_right', body, Math.floor(START / 1000));
  assert.equal(verify(header, body, 'whsec_right', START), true);
  assert.equal(verify(header, body, 'whsec_wrong', START), false);
  assert.equal(verify(header, `${body} `, 'whsec_right', START), false);
  assert.equal(verify(header, body, 'whsec_right', START + 6 * MINUTE), false, 'outside the five-minute tolerance');
  assert.equal(verify(undefined, body, 'whsec_right', START), false);
});

/* ---------- ownership, keys and idempotency ---------- */
test('a supplier touches only its own contracts, publishable keys cannot book, and a repeated Idempotency-Key replays', async t => {
  const s = await setup(t);
  await capacity(s, 128);
  const q = await quote(s);
  const body = { quote_id: q.id, buyer_ref: s.buyerRef };
  assertError(await s.alpha('POST', '/v1/contracts', body, { 'Idempotency-Key': null }), 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key');
  const first = await s.alpha('POST', '/v1/contracts', body, { 'Idempotency-Key': 'book-once' });
  const again = await s.alpha('POST', '/v1/contracts', body, { 'Idempotency-Key': 'book-once' });
  assert.equal(first.status, 201);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(again.data, first.data);
  const other = await s.alpha('POST', '/v1/contracts', body, { 'Idempotency-Key': 'book-twice' });
  assert.equal(other.data.id, first.data.id, 'one contract per quote, whatever the key');
  const id = first.data.id;

  assertError(await s.beta('GET', `/v1/contracts/${id}`), 404, 'RESOURCE_MISSING', 'id');
  for (const action of ['claim', 'cancel']) assertError(await s.beta('POST', `/v1/contracts/${id}/${action}`, {}), 404, 'RESOURCE_MISSING', 'id');
  assertError(await s.beta('POST', `/v1/contracts/${id}/delivery`, { status: 'started' }), 404, 'RESOURCE_MISSING', 'id');
  assertError(await s.beta('POST', `/v1/contracts/${id}/transfer`, { to_ref: s.secondRef, price_micro: 1 }), 404, 'RESOURCE_MISSING', 'id');
  assertError(await s.beta('POST', '/v1/usage', { records: [{ contract_id: id, hour_start: WINDOW.window_start, available_gpu_hours: 1 }] }), 404, 'RESOURCE_MISSING', 'records[0].contract_id');
  assert.deepEqual((await s.beta('GET', '/v1/contracts')).data.data, []);
  assertError(await s.beta('POST', '/v1/contracts', body), 404, 'RESOURCE_MISSING', 'quote_id');
  const offer = await s.alpha('POST', `/v1/contracts/${id}/transfer`, { to_ref: s.secondRef, price_micro: 5 });
  assert.equal(offer.status, 201);
  assertError(await s.beta('POST', `/v1/transfers/${offer.data.id}/accept`, {}), 404, 'RESOURCE_MISSING', 'id');

  const pk = s.api(s.keyFor('ops@alpha.example', { kind: 'publishable' }));
  assertError(await pk('POST', '/v1/contracts', body), 403, 'PUBLISHABLE_KEY_NOT_ALLOWED');
  assertError(await pk('GET', '/v1/exposure'), 403, 'PUBLISHABLE_KEY_NOT_ALLOWED');
  assertError(await s.api(s.keyFor('demo@dodona.markets'))('GET', '/v1/contracts'), 403, 'ACCOUNT_NOT_ALLOWED');

  const q2 = await quote(s);
  assertError(await s.alpha('POST', '/v1/contracts', { quote_id: q2.id, buyer_ref: 'acct_00000000000000000000' }), 403, 'BUYER_CONSENT_REQUIRED', 'buyer_ref');
  assertError(await s.alpha('POST', '/v1/contracts', { quote_id: q2.id, buyer_ref: s.buyerId }), 403, 'BUYER_CONSENT_REQUIRED', 'buyer_ref', 'an internal account id is not a reference');
  assertError(await s.alpha('POST', `/v1/contracts/${id}/transfer`, { to_ref: 'acct_00000000000000000000', price_micro: 1 }), 404, 'RESOURCE_MISSING', 'to_ref');
  assertError(await s.alpha('POST', '/v1/contracts', { ...body, extra: 1 }), 400, 'INVALID_REQUEST', 'extra');
  assertError(await s.alpha('POST', `/v1/contracts/${id}/delivery`, { status: 'maybe' }), 400, 'INVALID_REQUEST', 'status');
  assertError(await s.alpha('GET', '/v1/contracts?status=open'), 400, 'INVALID_REQUEST', 'status');
  assertError(await s.alpha('GET', '/v1/exposure?from=2026-13-01'), 400, 'INVALID_REQUEST', 'from');
});

/* ---------- guardrails ---------- */
test('guardrails answer 422 with the spec codes, and a refused usage record writes none of the call', async t => {
  const s = await setup(t);
  await capacity(s, 128);
  const a = (await book(s)).data;
  assertError(await s.alpha('POST', `/v1/contracts/${a.id}/claim`, { gpus: 65 }), 422, 'CLAIM_QUANTITY_INVALID');
  assertError(await s.alpha('POST', `/v1/contracts/${a.id}/delivery`, { status: 'started' }), 409, 'INVALID_STATE');
  const late = await quote(s);
  s.advance(16 * MINUTE);
  assertError(await s.alpha('POST', '/v1/contracts', { quote_id: late.id, buyer_ref: s.buyerRef }), 422, 'QUOTE_EXPIRED');
  s.advanceTo(CAP.claim_by);
  s.advance(MINUTE);
  assertError(await s.alpha('POST', `/v1/contracts/${a.id}/claim`, {}), 422, 'CLAIM_BY_INVALID');

  const s2 = await setup(t);
  await capacity(s2, 128);
  const b = (await book(s2)).data;
  assert.equal((await s2.alpha('POST', `/v1/contracts/${b.id}/claim`, {})).data.claimed_gpus, 64);
  s2.advanceTo(WINDOW.window_start);
  assert.equal((await s2.alpha('POST', `/v1/contracts/${b.id}/delivery`, { status: 'started' })).status, 200);
  // an hour is reported once it has ended
  s2.advance(HOUR);
  const refused = await s2.alpha('POST', '/v1/usage', { records: [
    { contract_id: b.id, hour_start: WINDOW.window_start, available_gpu_hours: 64 },
    { contract_id: b.id, hour_start: '2026-12-01T00:00:00Z', available_gpu_hours: 64 },
  ] });
  assert.ok([400, 409, 422].includes(refused.status), JSON.stringify(refused.data));
  assert.equal(refused.data.error.param, 'records[1]');
  assert.equal(get(s2.db, 'SELECT COUNT(*) AS n FROM usage_records WHERE contract_id = ?', b.id).n, 0, 'all or none');
  const failed = await s2.alpha('POST', `/v1/contracts/${b.id}/delivery`, { status: 'failed', reason: 'rack power loss' });
  assert.equal(failed.data.status, 'delivery_failed');
});

/* ---------- scenarios ---------- */
test('S7 a posted rate 25 hours old gives RATE_STALE on a quote', async t => {
  const s = await setup(t);
  s.advance(MINUTE);
  const posted = await s.alpha('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 });
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  s.advance(25 * HOUR);
  const later = { ...CAP, window_start: '2026-11-08T21:00:00Z', window_end: '2026-11-15T21:00:00Z', claim_by: '2026-11-05T21:00:00Z' };
  assertError(await s.alpha('POST', '/v1/quotes', later), 422, 'RATE_STALE');
});

test('S8 a second overlapping booking of 64 on 64 reservable GPUs gets CAPACITY_UNAVAILABLE, and of two concurrent bookings for the last GPUs exactly one succeeds', async t => {
  const s = await setup(t);
  await capacity(s, 64, [...WINDOW_DAYS, '2026-11-15', '2026-11-16', '2026-11-17']);
  const firstBooking = await book(s);
  assert.equal(firstBooking.status, 201, JSON.stringify(firstBooking.data));
  const overlapping = { ...CAP, window_start: '2026-11-10T21:00:00Z', window_end: '2026-11-17T21:00:00Z', claim_by: '2026-11-07T21:00:00Z' };
  assertError(await book(s, s.buyerRef, overlapping), 422, 'CAPACITY_UNAVAILABLE');
  assert.equal((await s.alpha('GET', '/v1/contracts')).data.data.length, 1);

  const race = await setup(t);
  await capacity(race, 128);
  const raceFirst = await book(race);
  assert.equal(raceFirst.status, 201, JSON.stringify(raceFirst.data));
  const quotes = [await quote(race), await quote(race)];
  const results = await Promise.all(quotes.map(q => race.alpha('POST', '/v1/contracts', { quote_id: q.id, buyer_ref: race.buyerRef })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 422]);
  assert.equal(results.find(r => r.status === 422).data.error.code, 'CAPACITY_UNAVAILABLE');
  const days = (await race.alpha('GET', '/v1/capacity?gpu_model=H100')).data.data;
  assert.ok(days.every(d => d.reserved === 128), 'never over-reserved');
});
