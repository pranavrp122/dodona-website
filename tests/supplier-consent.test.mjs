// Security of the supplier API: a supplier acts for a buyer only with that buyer's mandate, accounts are opaque
// references, webhook payloads are the public contract object, sample suppliers cannot hold webhook endpoints, old rows
// are purged, deliveries run per endpoint, the address guard covers tunnelled IPv4, and sample rates cannot be starved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { openDatabase, get, all, insert } from '../lib/db.mjs';
import { createAccount } from '../lib/auth.mjs';
import { createApiKey } from '../lib/api/keys.mjs';
import { publishRate, rateAt } from '../lib/rates/feed.mjs';
import { seedPostedRates } from '../lib/rates/neocloud-rates.mjs';
import { emit, deliverDue, isBlockedAddress, ENDPOINT_CONCURRENCY } from '../lib/provider-api/webhooks.mjs';
import { maintain, purgeOld } from '../lib/provider-api/maintenance.mjs';
import { accountRef } from '../lib/provider-api/views.mjs';
import { CONSOLE_CONTRACT_SQL } from '../lib/booking/contract-core.mjs';

const START = Date.parse('2026-10-23T12:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WINDOW = { window_start: '2026-11-07T21:00:00Z', window_end: '2026-11-14T21:00:00Z' };
const CAP = { kind: 'cap', gpu_model: 'H100', region: 'US East', gpus: 8, ...WINDOW, claim_by: '2026-11-04T21:00:00Z', cap_rate_micro: 3_500_000 };
const DAYS = ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'];
const VICTIM = 'demo@dodona.markets';
const OTHER = 'credit@meridian.example';

let idem = 0;
async function setup(t) {
  const db = openDatabase(':memory:');
  const f = await platformFixture({ computeReconcileMs: 0, webhookWorkerMs: 0, db, webhookOptions: { allowPrivateHosts: true } });
  t.after(() => f.cleanup());
  assert.equal((await f.anonymous.get('/api/offers')).status, 200);
  const at = new Date(START).toISOString();
  insert(db, 'neoclouds', { id: 'nc_alpha', name: 'Alpha Cloud' }, at);
  // any visitor can sign up as a provider, so the attacker is an ordinary provider account
  createAccount(db, { email: 'ops@alpha.example', passwordHash: 'not-a-real-hash', company: 'Alpha Cloud', role: 'provider', neocloudId: 'nc_alpha', at });
  const keyOf = email => createApiKey(db, get(db, 'SELECT * FROM accounts WHERE email = ?', email), { name: `Key ${++idem}` }, at).secret;
  const api = key => async (method, path, body) => {
    const response = await fetch(f.origin + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(method === 'POST' ? { 'Idempotency-Key': `consent-${++idem}` } : {}) },
    });
    return { status: response.status, data: await response.json() };
  };
  const alpha = api(keyOf('ops@alpha.example'));
  assert.equal((await alpha('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 })).status, 200);
  assert.equal((await alpha('PUT', '/v1/capacity', { gpu_model: 'H100', region: 'US East', days: DAYS.map(day => ({ day, reservable: 512 })) })).status, 200);
  const quote = async (body = CAP) => (await alpha('POST', '/v1/quotes', body)).data;
  // the buyer books on the hosted page, choosing what the supplier may do for it
  const hosted = async (client, mandate = 'none') => {
    const q = await quote();
    const made = await client.post(`/api/offers/quote/${q.id}/book`, { mandate });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    return (await alpha('GET', `/v1/contracts/${made.data.contract.id}`)).data;
  };
  const idOf = email => get(db, 'SELECT id FROM accounts WHERE email = ?', email).id;
  return { f, db, at, api, keyOf, alpha, victim: await f.as(VICTIM), other: await f.as(OTHER), quote, hosted, idOf };
}

const assertError = (response, status, code) => {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.equal(response.data.error.code, code);
};

test('the reviewer’s attack is refused at the first step, and every holder action needs the holder’s mandate', async t => {
  const s = await setup(t);
  // the victim once booked with this supplier and allowed nothing, so the supplier knows a reference for it
  const own = await s.hosted(s.victim, 'none');
  const victimRef = own.holder_ref;
  assert.match(victimRef, /^acct_[0-9a-f]{20}$/);
  const q = await s.quote({ ...CAP, gpus: 64 });
  assertError(await s.alpha('POST', '/v1/contracts', { quote_id: q.id, buyer_ref: victimRef }), 403, 'BUYER_CONSENT_REQUIRED');
  assert.equal(get(s.db, 'SELECT COUNT(*) AS n FROM contracts WHERE quote_id = ?', q.id).n, 0, 'nothing was booked');
  for (const action of ['claim', 'cancel']) assertError(await s.alpha('POST', `/v1/contracts/${own.id}/${action}`, {}), 403, 'BUYER_CONSENT_REQUIRED');
  assertError(await s.alpha('POST', `/v1/contracts/${own.id}/transfer`, { to_ref: victimRef, price_micro: 1_000_000_000_000 }), 403, 'BUYER_CONSENT_REQUIRED');
  assert.equal(get(s.db, 'SELECT COUNT(*) AS n FROM transfers').n, 0);
  // supplier-only actions need no mandate
  assert.equal((await s.alpha('GET', '/v1/exposure?from=2026-11-07&to=2026-11-08')).status, 200);
  assertError(await s.alpha('POST', `/v1/contracts/${own.id}/delivery`, { status: 'started' }), 409, 'INVALID_STATE');
});

test('a mandate for one contract covers that contract only, and a mandate for all lets the supplier book', async t => {
  const s = await setup(t);
  const one = await s.hosted(s.victim, 'contract');
  const plain = await s.hosted(s.victim, 'none');
  assert.equal((await s.alpha('POST', `/v1/contracts/${one.id}/claim`, { gpus: 4 })).status, 200);
  assertError(await s.alpha('POST', `/v1/contracts/${plain.id}/claim`, {}), 403, 'BUYER_CONSENT_REQUIRED');
  const q = await s.quote();
  assertError(await s.alpha('POST', '/v1/contracts', { quote_id: q.id, buyer_ref: one.holder_ref }), 403, 'BUYER_CONSENT_REQUIRED');
  await s.hosted(s.victim, 'all');
  const booked = await s.alpha('POST', '/v1/contracts', { quote_id: q.id, buyer_ref: one.holder_ref });
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  assert.equal((await s.alpha('POST', `/v1/contracts/${plain.id}/claim`, {})).status, 200, 'all covers every contract with this supplier');
  assert.equal((await s.victim.post(`/api/offers/quote/${(await s.quote()).id}/book`, { mandate: 'everything' })).status, 400);
});

test('a transfer needs the holder’s mandate to offer and the named account’s to accept, and then the new holder’s counts', async t => {
  const s = await setup(t);
  const c = await s.hosted(s.victim, 'contract');
  const otherRef = (await s.hosted(s.other, 'none')).holder_ref;
  const offer = await s.alpha('POST', `/v1/contracts/${c.id}/transfer`, { to_ref: otherRef, price_micro: 1_000_000 });
  assert.equal(offer.status, 201, JSON.stringify(offer.data));
  assert.deepEqual([offer.data.from_holder_ref, offer.data.to_ref], [c.holder_ref, otherRef]);
  assertError(await s.alpha('POST', `/v1/transfers/${offer.data.id}/accept`, {}), 403, 'BUYER_CONSENT_REQUIRED');
  await s.hosted(s.other, 'all');
  const accepted = await s.alpha('POST', `/v1/transfers/${offer.data.id}/accept`, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.contract.holder_ref, otherRef);
  // the former holder's contract mandate no longer counts; the new holder's mandate does, until it is revoked
  const mandates = (await s.other.get('/api/account/mandates')).data.mandates;
  assert.deepEqual(mandates.map(m => [m.supplierName, m.scope]), [['Alpha Cloud', 'all']]);
  assert.equal((await s.victim.post(`/api/account/mandates/${mandates[0].id}/revoke`, {})).status, 404, 'only the buyer revokes its own mandate');
  assert.equal((await s.other.post(`/api/account/mandates/${mandates[0].id}/revoke`, {})).status, 200);
  assert.deepEqual((await s.other.get('/api/account/mandates')).data.mandates, []);
  assertError(await s.alpha('POST', `/v1/contracts/${c.id}/claim`, {}), 403, 'BUYER_CONSENT_REQUIRED');
  assertError(await s.alpha('POST', '/v1/contracts', { quote_id: (await s.quote()).id, buyer_ref: otherRef }), 403, 'BUYER_CONSENT_REQUIRED');
});

test('contract objects and webhook payloads name accounts by reference and match each other', async t => {
  const s = await setup(t);
  const c = await s.hosted(s.victim, 'all');
  const events = (await s.alpha('GET', '/v1/events?limit=100')).data.data;
  const booked = events.find(e => e.type === 'contract.booked');
  assert.deepEqual(booked.data.contract, c, 'the payload is the public contract object');
  const text = JSON.stringify(events);
  for (const secret of [s.idOf(VICTIM), VICTIM, 'fee_plan', 'escrow_held_micro', 'holder_id', 'buyer_id']) assert.ok(!text.includes(secret), secret);
  insert(s.db, 'neoclouds', { id: 'nc_beta', name: 'Beta Cloud' }, s.at);
  assert.notEqual(accountRef(s.db, 'nc_beta', s.idOf(VICTIM)), c.buyer_ref, 'another supplier sees another reference for the same buyer');
});

test('a shared sample supplier cannot hold webhook endpoints, and any it has are removed', async t => {
  const s = await setup(t);
  const sample = s.api(s.keyOf('ops@northwind.example'));
  const refused = await sample('POST', '/v1/webhook_endpoints', { url: 'https://example.com/hook' });
  assertError(refused, 403, 'SAMPLE_SUPPLIER_NO_WEBHOOKS');
  assert.match(refused.data.error.message, /Sign up for a provider account/);
  const owner = s.idOf('ops@northwind.example');
  insert(s.db, 'webhook_endpoints', { id: 'we_left_over', account_id: owner, supplier_id: 'nc_northwind', url: 'https://example.com/old', secret: 'whsec_x', enabled: 1 }, s.at);
  assert.ok(maintain(s.db, START + 2 * DAY).sampleEndpoints >= 1);
  assert.equal(get(s.db, "SELECT COUNT(*) AS n FROM webhook_endpoints WHERE supplier_id = 'nc_northwind'").n, 0);
});

test('expired unbooked quotes and old finished deliveries are purged, and a booked quote is kept', async t => {
  const s = await setup(t);
  const booked = await s.hosted(s.victim, 'none');
  const loose = await s.quote();
  insert(s.db, 'webhook_endpoints', { id: 'we_alpha', account_id: s.idOf('ops@alpha.example'), supplier_id: 'nc_alpha', url: 'https://example.com/hook', secret: 'whsec_x', enabled: 1 }, s.at);
  const done = emit(s.db, { type: 'test.done', supplierId: 'nc_alpha', data: {} }, s.at);
  const pending = emit(s.db, { type: 'test.pending', supplierId: 'nc_alpha', data: {} }, s.at);
  s.db.prepare('UPDATE webhook_deliveries SET delivered_at = ?, next_attempt_at = NULL WHERE event_id = ?').run(s.at, done.id);
  assert.deepEqual(purgeOld(s.db, START + DAY), { quotes: 0, deliveries: 0, events: 0 }, 'nothing is old enough yet');
  const removed = purgeOld(s.db, START + 40 * DAY);
  assert.ok(removed.quotes >= 1 && removed.deliveries >= 1 && removed.events >= 1, JSON.stringify(removed));
  assert.equal(get(s.db, 'SELECT COUNT(*) AS n FROM quotes WHERE id = ?', loose.id).n, 0);
  assert.equal(get(s.db, 'SELECT COUNT(*) AS n FROM quotes WHERE id = ?', booked.quote_id).n, 1, 'a booked quote stays for replay');
  assert.throws(() => s.db.prepare('DELETE FROM quotes WHERE id = ?').run(booked.quote_id), /cannot be removed/);
  assert.equal(get(s.db, 'SELECT COUNT(*) AS n FROM api_events WHERE id = ?', pending.id).n, 1, 'an event still being delivered stays');
});

test('deliveries run per endpoint, so a slow endpoint does not hold up others, and no attempt starts after the deadline', async () => {
  const db = openDatabase(':memory:');
  const at = new Date(START).toISOString();
  createAccount(db, { email: 'p@x.example', passwordHash: 'x', company: 'P', role: 'buyer', at });
  const owner = get(db, 'SELECT id FROM accounts').id;
  for (const n of [1, 2, 3, 4, 5]) insert(db, 'webhook_endpoints', { id: `we_${n}`, account_id: owner, supplier_id: `nc_${n}`, url: `https://hook${n}.example.com/x`, secret: 'whsec_x', enabled: 1 }, at);
  for (const n of [1, 2, 3, 4, 5]) for (let i = 0; i < 2; i++) emit(db, { type: 'test.ping', supplierId: `nc_${n}`, data: { i } }, at);
  const order = [];
  const post = async url => {
    if (url.hostname.startsWith('hook1')) await new Promise(resolve => setTimeout(resolve, 150));
    order.push(url.hostname);
    return 200;
  };
  assert.equal(await deliverDue(db, { nowMs: START, post }), 10);
  assert.ok(ENDPOINT_CONCURRENCY < 5);
  assert.ok(order.indexOf('hook1.example.com') > order.indexOf('hook2.example.com'), 'the slow endpoint finished after a fast one');
  assert.equal(get(db, 'SELECT COUNT(*) AS n FROM webhook_deliveries WHERE delivered_at IS NULL').n, 0);
  emit(db, { type: 'test.ping', supplierId: 'nc_2', data: {} }, at);
  assert.equal(await deliverDue(db, { nowMs: START, post, deadline: Date.now() - 1 }), 0, 'past the deadline nothing starts');
});

test('the address guard refuses IPv4-compatible, 6to4 and Teredo addresses', () => {
  for (const address of ['::127.0.0.1', '::10.0.0.1', '::8.8.8.8', '2002:7f00:1::1', '2002:a9fe:a9fe::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2']) assert.equal(isBlockedAddress(address), true, address);
  for (const address of ['2606:4700:4700::1111', '8.8.8.8']) assert.equal(isBlockedAddress(address), false, address);
});

test('a sample supplier’s rate takes effect now, and seeding reposts when the rate in effect is stale whatever lies ahead', async t => {
  const s = await setup(t);
  const sample = s.api(s.keyOf('ops@northwind.example'));
  s.f.advance(MINUTE);
  const refused = await sample('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000, effective_at: new Date(START + 30 * DAY).toISOString() });
  assert.equal(refused.status, 400);
  assert.equal(refused.data.error.param, 'effective_at');
  // an entry far ahead, as a console clock run 400 days forward would leave
  const key = { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East' };
  const far = new Date(START + 400 * DAY).toISOString();
  publishRate(s.db, { ...key, rateMicro: 3_000_000, effectiveAt: far }, far);
  const posted = await sample('PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_200_000 });
  assert.equal(posted.status, 200, `the supplier can still post the rate for now ${JSON.stringify(posted.data)}`);
  const later = START + 3 * DAY;
  assert.ok(seedPostedRates(s.db, later) >= 1);
  assert.ok(Date.parse(rateAt(s.db, key, later).effectiveAt) > later - 12 * HOUR, 'a fresh rate is in effect again');
  s.f.advance(3 * DAY);
  const quoted = await sample('POST', '/v1/quotes', { kind: 'cap', gpu_model: 'H100', region: 'US East', gpus: 8, window_start: '2026-11-10T21:00:00Z', window_end: '2026-11-17T21:00:00Z', claim_by: '2026-11-07T21:00:00Z' });
  assert.equal(quoted.status, 201, JSON.stringify(quoted.data));
  assert.ok(all(s.db, 'SELECT id FROM rate_feed_entries WHERE supplier_id = ?', 'nc_northwind').length > 2);
});

test('a contract booked in the sample console is never changed through /v1', async t => {
  const s = await setup(t);
  const consoleContract = get(s.db, `SELECT * FROM contracts WHERE ${CONSOLE_CONTRACT_SQL} ORDER BY rowid LIMIT 1`);
  assert.ok(consoleContract, 'the seed books console contracts on a sample supplier');
  const sample = s.api(s.keyOf('ops@northwind.example'));
  assert.equal((await sample('GET', `/v1/contracts/${consoleContract.id}`)).status, 200, 'it can still be read');
  const holderRef = accountRef(s.db, consoleContract.supplier_id, consoleContract.holder_id);
  for (const [path, body] of [['claim', {}], ['cancel', {}], ['transfer', { to_ref: holderRef, price_micro: 1 }], ['delivery', { status: 'started' }]]) {
    const refused = await sample('POST', `/v1/contracts/${consoleContract.id}/${path}`, body);
    assertError(refused, 409, 'INVALID_STATE');
    assert.equal(refused.data.error.message, 'This contract belongs to the sample console.');
  }
  assertError(await sample('POST', '/v1/usage', { records: [{ contract_id: consoleContract.id, hour_start: consoleContract.window_start, available_gpu_hours: 1 }] }), 409, 'INVALID_STATE');
  insert(s.db, 'transfers', { id: 'tr_console', contract_id: consoleContract.id, from_holder_id: consoleContract.holder_id, to_account_id: s.idOf(OTHER), price_micro: 1, status: 'offered' }, s.at);
  assertError(await sample('POST', '/v1/transfers/tr_console/accept', {}), 409, 'INVALID_STATE');
  assert.equal(get(s.db, 'SELECT status FROM contracts WHERE id = ?', consoleContract.id).status, consoleContract.status, 'nothing changed');
});
