// Security fixes on the console and booking side: only sample-console contracts run on an account clock; usage only for
// hours that have ended; one failing contract never stalls the others; sample capacity and the per-account allowance;
// transfers of contracts with no console order; transfer answers that do not reveal accounts; former holders' views.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { openDatabase, get, all } from '../lib/db.mjs';
import { createQuote } from '../lib/booking/quotes.mjs';
import { bookContract, claimContract, offerTransfer } from '../lib/booking/contracts.mjs';
import { recordUsage, disputeUsage, startDelivery } from '../lib/booking/delivery.mjs';
import { isConsoleContract } from '../lib/booking/contract-core.mjs';
import { advanceRealTime } from '../lib/booking/console-clock.mjs';
import { publishRate } from '../lib/rates/feed.mjs';
import { setCapacity } from '../lib/provider-api/capacity.mjs';
import { assertLedgerInvariants } from './fixtures/booking.mjs';

const BUYER = 'demo@dodona.markets';
const HOUR = 3600 * 1000;
const AS_OF = '2026-12-12T15:00:00Z';
const CASE_A = { gpu: 'H100', region: 'US East', count: 64, kind: 'cap', strike: 3.5, start: '2026-12-28T00:00:00Z', end: '2027-01-04T00:00:00Z', claimBy: '2026-12-25T00:00:00Z' };
const card = () => ({ number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' });
const iso = ms => new Date(ms).toISOString();

async function setup(t, options = {}) {
  const db = openDatabase(':memory:');
  const f = await platformFixture({ db, start: AS_OF, contractTimerMs: 0, ...options });
  t.after(() => f.cleanup());
  return { f, db, buyer: await f.as(BUYER) };
}

async function signUp(f, email) {
  const made = await f.anonymous.post('/api/auth/sign-up', { email, password: 'a-long-password', company: email.split('@')[0], role: 'buyer' });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  return { client: f.client(made.headers.get('set-cookie').split(';')[0]), id: made.data.account.id };
}

async function bookA(client, custom = {}) {
  const made = await client.post('/api/orders', { custom: { ...CASE_A, ...custom } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const paid = await client.post(`/api/orders/${made.data.order.ref}/pay`, { card: card() });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  return paid.data.order;
}

/** A contract booked outside the console (as /v1 or the hosted page would), on Northwind, for `buyerId`. */
function bookOutside(db, buyerId) {
  // the supplier's own capacity for the window, as PUT /v1/capacity would set it
  const days = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'].map(day => ({ day, reservable: 2048 }));
  setCapacity(db, 'nc_northwind', { gpuModel: 'H100', region: 'US East', days }, AS_OF);
  const quote = createQuote(db, { kind: 'cap', supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East', gpus: 8, windowStart: CASE_A.start, windowEnd: CASE_A.end, claimBy: CASE_A.claimBy, capRate: 3.5, claimIncrementGpus: 8 }, { at: AS_OF });
  return bookContract(db, { quoteId: quote.id, buyerId }, { at: AS_OF, idempotencyKey: `v1:${quote.id}` }).contract;
}

test('item 1 and 6: an account clock drives only sample-console contracts; others move on real time with no supplier usage or dispute answers', async t => {
  const { f, db, buyer } = await setup(t);
  const sampleId = get(db, "SELECT id FROM accounts WHERE seed_key = 'demo-buyer'").id;
  const own = await bookA(buyer);
  assert.equal(isConsoleContract(db, own.contractId), true);
  const outside = bookOutside(db, sampleId);
  assert.equal(isConsoleContract(db, outside.id), false, 'booked outside the console');
  claimContract(db, outside.id, { gpus: 8 }, { at: AS_OF });
  await buyer.post(`/api/orders/${own.ref}/claim`, { gpus: 64 });
  await buyer.post('/api/demo/advance', { to: '2027-01-20T00:00:00Z' });
  assert.equal((await buyer.get(`/api/orders/${own.ref}`)).data.order.status, 'settled', 'the sample contract ran on the account clock');
  assert.equal(get(db, 'SELECT status FROM contracts WHERE id = ?', outside.id).status, 'claimed', 'the account clock never moved the outside contract');
  assert.equal(get(db, 'SELECT COUNT(*) AS n FROM usage_records WHERE contract_id = ?', outside.id).n, 0, 'nobody posted usage for its supplier');
  // on real time the outside contract starts; only its supplier posts usage, and a dispute waits for the supplier or an admin
  advanceRealTime(db, Date.parse(CASE_A.start) + 2 * HOUR);
  assert.equal(get(db, 'SELECT status FROM contracts WHERE id = ?', outside.id).status, 'delivering');
  recordUsage(db, outside.id, { hourStart: CASE_A.start, availableGpuHours: 8 }, { at: iso(Date.parse(CASE_A.start) + HOUR) });
  disputeUsage(db, outside.id, { hourStart: CASE_A.start, reason: 'idle', availableGpuHours: 0, by: sampleId }, { at: iso(Date.parse(CASE_A.start) + 2 * HOUR) });
  await buyer.post('/api/demo/advance', { to: '2027-02-20T00:00:00Z' });
  advanceRealTime(db, Date.parse('2027-02-20T00:00:00Z'));
  const row = get(db, 'SELECT * FROM usage_records WHERE contract_id = ?', outside.id);
  assert.deepEqual([row.disputed, row.available_gpu_hours], [1, 8], 'the holder’s figure is never accepted automatically');
  assert.equal(get(db, 'SELECT status FROM contracts WHERE id = ?', outside.id).status, 'delivering', 'an open dispute holds settlement');
  const admin = await f.as('admin@dodona.markets');
  const resolved = await admin.post(`/api/admin/contracts/${outside.id}/resolve`, { hourStart: CASE_A.start, availableGpuHours: 6 });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
  assertLedgerInvariants(db);
});

test('item 1: a sample account cannot take on a contract from outside the console; a new account can, at real time', async t => {
  const { f, db, buyer } = await setup(t);
  const seller = await signUp(f, 'seller@outside.example');
  const outside = bookOutside(db, seller.id);
  const sampleId = get(db, "SELECT id FROM accounts WHERE seed_key = 'demo-buyer'").id;
  const toSample = offerTransfer(db, outside.id, { toAccountId: sampleId, priceMicro: 0 }, { at: AS_OF }).transfer;
  const refused = await buyer.post(`/api/transfers/${toSample.id}/accept`, {});
  assert.deepEqual([refused.status, refused.data.error.code], [409, 'INVALID_STATE']);
  // item 5: the seller has no console order, and the accept still works
  const newco = await signUp(f, 'ops@newco.example');
  const toNew = offerTransfer(db, outside.id, { toAccountId: newco.id, priceMicro: 1_000_000 }, { at: AS_OF }).transfer;
  const accepted = await newco.client.post(`/api/transfers/${toNew.id}/accept`, { card: card() });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.order.contractId, outside.id);
  assert.equal(accepted.data.order.kind, 'cap');
  assert.equal(get(db, 'SELECT holder_id FROM contracts WHERE id = ?', outside.id).holder_id, newco.id);
});

test('item 2: usage is refused for an hour that has not ended, and the dispute window opens at the later of the hour end and the first posting', async t => {
  const { db, buyer } = await setup(t);
  const order = await bookA(buyer);
  await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 64 });
  const id = order.contractId;
  startDelivery(db, id, { at: CASE_A.start });
  const ahead = () => recordUsage(db, id, { hourStart: '2026-12-30T00:00:00.000Z', availableGpuHours: 64 }, { at: CASE_A.start });
  assert.throws(ahead, error => error.status === 400 && /not ended/.test(error.message), 'a whole window cannot be posted on day one');
  // a late posting, 100 hours after the hour ended, still gives the holder the full 72 hours from the posting
  const late = Date.parse(CASE_A.start) + 101 * HOUR;
  recordUsage(db, id, { hourStart: CASE_A.start, availableGpuHours: 64 }, { at: iso(late) });
  disputeUsage(db, id, { hourStart: CASE_A.start, reason: 'idle nodes' }, { at: iso(late + 71 * HOUR) });
  assert.equal(get(db, 'SELECT disputed FROM usage_records WHERE contract_id = ?', id).disputed, 1);
});

test('item 3: a contract that throws at settlement is recorded for an admin and never stalls the other contracts', async t => {
  const { f, db, buyer } = await setup(t);
  const stuck = await bookA(buyer);
  const fine = await bookA(buyer);
  for (const order of [stuck, fine]) await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 64 });
  db.exec(`CREATE TRIGGER stuck_settle BEFORE INSERT ON ledger_entries WHEN NEW.contract_id = '${stuck.contractId}' AND NEW.memo = 'platform_fee' BEGIN SELECT RAISE(ABORT, 'stuck'); END`);
  const advanced = await buyer.post('/api/demo/advance', { to: '2027-01-08T00:00:00Z' });
  assert.equal(advanced.status, 200, JSON.stringify(advanced.data));
  assert.equal((await buyer.get(`/api/orders/${fine.ref}`)).data.order.status, 'settled', 'the other contract settled');
  assert.equal((await buyer.get(`/api/orders/${stuck.ref}`)).data.order.status, 'delivering');
  await buyer.post('/api/demo/advance', { to: '2027-01-09T00:00:00Z' });
  const failures = (await (await f.as('admin@dodona.markets')).get('/api/admin/contract-failures')).data.failures;
  assert.deepEqual(failures.map(x => [x.contractId, x.job]), [[stuck.contractId, 'settle']], 'recorded once, for an admin to see');
  db.exec('DROP TRIGGER stuck_settle');
  await buyer.post('/api/demo/advance', { to: '2027-01-10T00:00:00Z' });
  assert.equal((await buyer.get(`/api/orders/${stuck.ref}`)).data.order.status, 'settled', 'it settles once the fault is gone');
  assertLedgerInvariants(db);
});

test('item 3: an indicative entry never bills; the hour bills on the last posted rate and is flagged', async t => {
  const { db, buyer } = await setup(t);
  const supplier = { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East' };
  const order = await bookA(buyer);
  await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 64 });
  publishRate(db, { ...supplier, rateMicro: 3_000_000, effectiveAt: CASE_A.start }, CASE_A.start);
  for (let t = Date.parse('2026-12-31T00:00:00Z'); t <= Date.parse('2027-01-09T00:00:00Z'); t += 12 * HOUR) {
    publishRate(db, { ...supplier, rateMicro: 9_000_000, indicative: true, effectiveAt: iso(t) }, iso(t));
  }
  await buyer.post('/api/demo/advance', { to: '2027-01-08T00:00:00Z' });
  const d = (await buyer.get(`/api/orders/${order.ref}`)).data;
  assert.equal(d.order.status, 'settled');
  assert.equal(d.contract.statement.indicativeFallbackHours, 96, 'four days of hours fell back');
  assert.equal(d.contract.statement.billedMicro, 10_752 * 3_000_000, 'every hour billed on the last posted $3.00, never the indicative $9.00');
});

test('item 4: one account holds at most 256 sample GPUs, and its orders never empty the board for another visitor', async t => {
  const { f, buyer } = await setup(t);
  const other = await signUp(f, 'second@visitor.example');
  const offer = (await other.client.get('/api/offers?kind=cap&gpu=H100&region=US%20East')).data.offers[0];
  for (const count of [128, 128]) {
    const made = await other.client.post('/api/orders', { custom: { ...CASE_A, count } });
    assert.equal((await other.client.post(`/api/orders/${made.data.order.ref}/pay`, { card: card() })).status, 200);
  }
  const refused = await other.client.post('/api/orders', { custom: { ...CASE_A, count: 8 } });
  assert.deepEqual([refused.status, refused.data.error.code], [409, 'sample_limit']);
  assert.equal((await other.client.get(`/api/offers/${offer.id}`)).data.offer.availableGpus, 0, 'this visitor has used its allowance');
  assert.ok((await buyer.get(`/api/offers/${offer.id}`)).data.offer.availableGpus > 0, 'another visitor still sees the board');
  const order = await bookA(buyer, { count: 64 });
  assert.equal(order.status, 'booked', 'sample capacity tops up, so another visitor can still book');
});

test('item 7: a transfer answers the same whether or not the email has an account, and offers only to one that exists', async t => {
  const { db, buyer } = await setup(t);
  const order = await bookA(buyer);
  const known = await buyer.post(`/api/orders/${order.ref}/transfer`, { email: 'credit@meridian.example', price: 10 });
  const unknown = await buyer.post(`/api/orders/${order.ref}/transfer`, { email: 'nobody@nowhere.example', price: 10 });
  assert.deepEqual([known.status, unknown.status], [200, 200]);
  assert.deepEqual(Object.keys(known.data).sort(), Object.keys(unknown.data).sort());
  assert.equal(JSON.stringify(known.data).includes('Meridian'), false, 'the answer names no one');
  assert.equal(all(db, 'SELECT to_account_id FROM transfers').length, 1, 'only the existing account got an offer');
});

test('item 8: a former holder sees the contract’s events only up to its transfer', async t => {
  const { f, db, buyer } = await setup(t);
  const order = await bookA(buyer);
  const lender = await f.as('credit@meridian.example');
  await buyer.post(`/api/orders/${order.ref}/transfer`, { email: 'credit@meridian.example', price: 0 });
  const incoming = (await lender.get('/api/transfers')).data.incoming[0];
  const mine = (await lender.post(`/api/transfers/${incoming.id}/accept`, {})).data.order;
  await lender.post(`/api/orders/${mine.ref}/claim`, { gpus: 64 });
  const seen = (await buyer.get(`/api/integration/events?orderRef=${order.ref}`)).data.events.map(e => e.type);
  assert.deepEqual(seen, ['contract.booked', 'contract.transferred'], 'nothing after the transfer');
  const detail = (await buyer.get(`/api/orders/${order.ref}`)).data;
  assert.ok(!detail.events.some(e => e.type === 'contract.claimed'), 'the new holder’s claim is not on the former holder’s timeline');
  assert.ok((await lender.get(`/api/integration/events?orderRef=${mine.ref}`)).data.events.some(e => e.type === 'contract.claimed'), 'the current holder sees everything');
  assertLedgerInvariants(db);
});
