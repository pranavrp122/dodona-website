// The console on contracts, end to end through the HTTP routes and each account's own clock: spec section 7 scenarios
// S1, S3, S4a, S6 and S10 with the same figures as the service-level tests, the clock, reset, the portals, and the
// grep gates (no buyback, window average or index mark in console pages and API JSON; no payout from a market price).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { platformFixture } from './fixture.mjs';
import { openDatabase, all, get } from '../lib/db.mjs';
import { publishRate } from '../lib/rates/feed.mjs';
import { balance } from '../lib/booking/escrow.mjs';
import { assertLedgerInvariants } from './fixtures/booking.mjs';

const BUYER = 'demo@dodona.markets';
const LENDER = 'credit@meridian.example';
const PROVIDER = 'ops@northwind.example';
const ADMIN = 'admin@dodona.markets';
const card = (number = '4242424242424242') => ({ number, expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' });
const HOUR = 3600 * 1000;
// golden case A (spec 4.11) on the console: Northwind posts $3.19 for H100 in US East, quoted at the golden as-of time
const AS_OF = '2026-12-12T15:00:00Z';
const CASE_A = { gpu: 'H100', region: 'US East', count: 64, kind: 'cap', strike: 3.5, start: '2026-12-28T00:00:00Z', end: '2027-01-04T00:00:00Z', claimBy: '2026-12-25T00:00:00Z' };
const SETTLE_AT = '2027-01-07T00:00:00Z';
const F = 2_802_245_965;

async function setup(t, options) {
  const f = await platformFixture(options);
  t.after(() => f.cleanup());
  return f;
}

async function golden(t) {
  const db = openDatabase(':memory:');
  const f = await setup(t, { db, start: AS_OF, contractTimerMs: 0 });
  return { f, db, buyer: await f.as(BUYER) };
}

/** Orders case A (or a variant) at the buyer's clock and pays the fee by card; returns the paid order. */
async function bookA(client, custom = {}) {
  const made = await client.post('/api/orders', { custom: { ...CASE_A, ...custom } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const paid = await client.post(`/api/orders/${made.data.order.ref}/pay`, { card: card() });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  return paid.data.order;
}

/** Northwind posts `rateMicro` for H100 in US East every 12 hours from window start until after settlement. */
function postWindowRate(db, rateMicro) {
  for (let t = Date.parse(CASE_A.start); t <= Date.parse(SETTLE_AT) + 24 * HOUR; t += 12 * HOUR) {
    const at = new Date(t).toISOString();
    publishRate(db, { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East', rateMicro, effectiveAt: at }, at);
  }
}

const paidTo = (db, contractId, account, memo) => get(db, "SELECT COALESCE(SUM(amount), 0) AS n FROM ledger_entries WHERE contract_id = ? AND account = ? AND direction = 'debit' AND memo = ?", contractId, account, memo).n;
const detail = async (client, ref) => (await client.get(`/api/orders/${ref}`)).data;

test('S1 on the console: book case A, claim all, the clock runs the window at $4.00, and it settles at the $3.50 cap', async t => {
  const { db, buyer } = await golden(t);
  const order = await bookA(buyer);
  const c = order.contract;
  assert.deepEqual([c.feeTotal, c.platformFee, c.supplierFee, c.claimIncrementGpus, c.advanceFraction], [2802.245965, 420.336895, 2381.90907, 8, 0.25]);
  assert.equal(paidTo(db, c.id, 'supplier', 'advance'), 595_477_268);
  postWindowRate(db, 4_000_000);
  const claimed = await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 64 });
  assert.equal(claimed.data.order.status, 'claimed');
  const advanced = await buyer.post('/api/demo/advance', { to: SETTLE_AT });
  assert.equal(advanced.status, 200);
  assert.ok(advanced.data.fired.some(e => e.type === 'delivery.started') && advanced.data.fired.some(e => e.type === 'contract.settled'));
  const d = await detail(buyer, order.ref);
  assert.equal(d.order.status, 'settled');
  assert.equal(d.contract.statement.billedMicro, 37_632_000_000);
  assert.equal(d.usage.length, 168, 'the supplier posted every hour of availability on the same clock');
  assert.equal(paidTo(db, c.id, 'platform', 'platform_fee'), 420_336_895);
  assert.equal(paidTo(db, c.id, 'platform', 'compute_platform'), 376_320_000);
  assert.equal(balance(db, c.id, 'supplier'), 2_381_909_070 + 37_255_680_000);
  assert.equal(balance(db, c.id, 'escrow_held'), 0);
  assert.deepEqual(d.events.map(e => e.type).filter(type => !type.startsWith('contract.claim_reminder')), ['contract.booked', 'contract.claimed', 'delivery.started', 'contract.settled']);
  assert.ok(d.emails.some(e => e.subject === `Statement for ${c.id}`) && d.emails.some(e => e.subject === `Claimed ${c.id}`));
  const statement = (await buyer.get('/api/statements')).data;
  assert.ok(statement.rows.some(r => r.type === 'computeBills' && r.amount === -37632), 'the compute invoice is on the statement');
  assertLedgerInvariants(db);
});

test('S3 on the console: no claim by claim-by, the clock lapses it, releases capacity and keeps the fee', async t => {
  const { db, buyer } = await golden(t);
  const order = await bookA(buyer);
  const reserved = () => get(db, "SELECT MAX(reserved) AS n FROM capacity_days WHERE supplier_id = 'nc_northwind' AND gpu_model = 'H100' AND region = 'US East' AND day = '2027-01-02'").n;
  // a day no seeded sample contract touches
  assert.equal(reserved(), 64);
  const before = reserved();
  const reminded = await buyer.post('/api/demo/advance', { to: '2026-12-24T12:00:00Z' });
  assert.deepEqual(reminded.data.fired.filter(e => e.type === 'email' && e.message.includes(order.contract.id)).map(e => e.message), [`Email sent · Claim ${order.contract.id} within 72 hours`, `Email sent · Claim ${order.contract.id} within 24 hours`]);
  await buyer.post('/api/demo/advance', { to: '2026-12-25T01:00:00Z' });
  const d = await detail(buyer, order.ref);
  assert.equal(d.order.status, 'lapsed');
  assert.equal(reserved(), before - 64, 'capacity released');
  assert.equal(reserved(), 0);
  assert.equal(balance(db, d.contract.id, 'supplier'), 2_381_909_070);
  assert.equal(balance(db, d.contract.id, 'platform'), 420_336_895);
  assertLedgerInvariants(db);
});

test('S4a on the console: default schedule, cancelled 12 days before claim-by, refunds nothing and releases capacity', async t => {
  const { db, buyer } = await golden(t);
  const order = await bookA(buyer);
  assert.equal(order.contract.refundable, false, 'all zeros, so no "Cancel for a refund"');
  await buyer.post('/api/demo/advance', { to: '2026-12-13T00:00:00Z' });
  const cancelled = await buyer.post(`/api/orders/${order.ref}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.order.status, 'cancelled');
  assert.equal(paidTo(db, order.contract.id, 'buyer', 'refund'), 0);
  assert.equal(balance(db, order.contract.id, 'supplier'), 2_381_909_070);
  assert.equal(balance(db, order.contract.id, 'platform'), 420_336_895);
  assert.equal((await buyer.post(`/api/orders/${order.ref}/cancel`)).data.order.status, 'cancelled', 'a repeat changes nothing');
  assertLedgerInvariants(db);
});

test('S6 on the console: transfer to a named account for $2,000, which accepts, pays and claims from its own console; then as S1', async t => {
  const { f, db, buyer } = await golden(t);
  const order = await bookA(buyer);
  const lender = await f.as(LENDER);
  const offered = await buyer.post(`/api/orders/${order.ref}/transfer`, { email: LENDER, price: 2000 });
  assert.equal(offered.status, 200);
  const incoming = (await lender.get('/api/transfers')).data.incoming;
  assert.deepEqual(incoming.map(x => [x.price, x.from, x.order.ref]), [[2000, 'Sample Labs', order.ref]]);
  assert.equal((await buyer.post(`/api/transfers/${incoming[0].id}/accept`, { card: card() })).status, 404, 'only the named account accepts');
  const accepted = await lender.post(`/api/transfers/${incoming[0].id}/accept`, { card: card() });
  assert.equal(accepted.status, 200);
  const mine = accepted.data.order;
  assert.equal(mine.status, 'booked');
  assert.equal(mine.contractId, order.contractId, 'the same contract, on the same terms');
  assert.equal((await detail(buyer, order.ref)).order.status, 'transferred');
  assert.equal(paidTo(db, order.contractId, 'buyer', 'transfer_proceeds'), 1_900_000_000);
  assert.equal(paidTo(db, order.contractId, 'platform', 'resale_fee'), 100_000_000);
  assert.equal((await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 64 })).status, 403, 'the seller can no longer claim');
  postWindowRate(db, 4_000_000);
  assert.equal((await lender.post(`/api/orders/${mine.ref}/claim`, { gpus: 64 })).data.order.status, 'claimed');
  await lender.post('/api/demo/advance', { to: SETTLE_AT });
  const d = await detail(lender, mine.ref);
  assert.equal(d.order.status, 'settled');
  assert.equal(d.contract.statement.billedMicro, 37_632_000_000);
  assert.equal(paidTo(db, order.contractId, 'platform', 'platform_fee'), 420_336_895);
  assert.equal(paidTo(db, order.contractId, 'platform', 'compute_platform'), 376_320_000);
  assert.equal(balance(db, order.contractId, 'supplier'), 2_381_909_070 + 37_255_680_000);
  assertLedgerInvariants(db);
});

test('S10 on the console: claim increment 8, claim 32 of 64 releases 32; a claim of 30 is refused', async t => {
  const { db, buyer } = await golden(t);
  const order = await bookA(buyer);
  const other = await bookA(buyer);
  const reserved = () => get(db, "SELECT MAX(reserved) AS n FROM capacity_days WHERE supplier_id = 'nc_northwind' AND gpu_model = 'H100' AND region = 'US East' AND day = '2026-12-30'").n;
  const before = reserved();
  postWindowRate(db, 4_000_000);
  const refused = await buyer.post(`/api/orders/${other.ref}/claim`, { gpus: 30 });
  assert.deepEqual([refused.status, refused.data.error.code], [422, 'CLAIM_QUANTITY_INVALID']);
  assert.equal((await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 32 })).data.order.contract.claimedGpus, 32);
  assert.equal(reserved(), before - 32, 'capacity for 32 GPUs released at claim');
  await buyer.post('/api/demo/advance', { to: SETTLE_AT });
  const d = await detail(buyer, order.ref);
  assert.equal(d.contract.statement.billedMicro, 18_816_000_000);
  assert.equal(paidTo(db, order.contractId, 'platform', 'compute_platform'), 188_160_000);
  assert.equal(paidTo(db, order.contractId, 'platform', 'platform_fee'), 420_336_895, 'the fee split is unchanged');
  assert.equal(d.contract.statement.failed, false);
  assert.equal((await detail(buyer, other.ref)).order.status, 'lapsed', 'the other one was never claimed');
  assertLedgerInvariants(db);
});

test('a dispute raised from the console is answered by the supplier on the account clock, and the contract settles on the adjusted hours', async t => {
  const { db, buyer } = await golden(t);
  const order = await bookA(buyer);
  postWindowRate(db, 4_000_000);
  await buyer.post(`/api/orders/${order.ref}/claim`, { gpus: 64 });
  await buyer.post('/api/demo/advance', { to: '2026-12-28T06:00:00Z' });
  const usage = (await detail(buyer, order.ref)).usage;
  assert.equal(usage.length, 6, 'six ended hours posted');
  const hour = usage.at(-1).hourStart;
  const disputed = await buyer.post(`/api/orders/${order.ref}/dispute`, { hourStart: hour, reason: 'Half the nodes were unreachable.', availableGpuHours: 32 });
  assert.equal(disputed.status, 200);
  assert.deepEqual([usage.length, (await detail(buyer, order.ref)).usage.find(u => u.hourStart === hour).disputed], [6, true]);
  assert.equal((await buyer.post(`/api/orders/${order.ref}/dispute`, { hourStart: usage[0].hourStart, reason: '' })).status, 400);
  assert.equal((await buyer.post(`/api/orders/${order.ref}/dispute`, { hourStart: usage[0].hourStart, reason: 'x', availableGpuHours: 65 })).status, 400, 'no more than the claimed GPUs');
  await buyer.post('/api/demo/advance', { to: '2026-12-28T12:00:00Z' });
  assert.equal((await detail(buyer, order.ref)).usage.find(u => u.hourStart === hour).disputed, true, 'not answered before 24 hours');
  const advanced = await buyer.post('/api/demo/advance', { to: SETTLE_AT });
  assert.ok(advanced.data.fired.some(e => e.type === 'usage.resolved'));
  const d = await detail(buyer, order.ref);
  const row = d.usage.find(u => u.hourStart === hour);
  assert.deepEqual([row.disputed, row.availableGpuHours], [false, 32], 'the supplier accepted the holder’s figure');
  assert.deepEqual(d.events.map(e => e.type).filter(type => type.startsWith('usage.')), ['usage.disputed', 'usage.resolved'], 'both are on the timeline');
  assert.equal(d.order.status, 'settled');
  assert.equal(d.contract.statement.deliveredGpuHours, 10_752 - 32);
  assert.equal(d.contract.statement.billedMicro, (10_752 - 32) * 3_500_000);
  assert.equal(d.contract.statement.failed, false, '99.7% available is above min_availability');
  assertLedgerInvariants(db);
});

test('the demo clock validates its input and stays within 400 days of today', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  for (const body of [{}, { days: 1, until: 'settlement' }, { days: -1 }, { days: 401 }, { to: 'tomorrow' }, { until: 'forever' }, { to: '2026-10-01T00:00:00Z' }]) {
    assert.equal((await buyer.post('/api/demo/advance', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await buyer.post('/api/demo/advance', { to: '2027-12-01T00:00:00Z' })).status, 400, 'more than 400 days ahead');
  assert.equal((await buyer.post('/api/demo/scenario', { scenario: 'crash' })).status, 400);
  assert.equal((await buyer.post('/api/demo/scenario', { scenario: 'rise' })).data.scenario, 'rise');
  assert.equal((await f.anonymous.post('/api/demo/advance', { days: 1 })).status, 401);
});

test('a provider’s clock moves only its own view; the buyer’s clock runs the buyer’s contracts', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const provider = await f.as(PROVIDER);
  const booked = (await buyer.get('/api/orders')).data.orders.find(o => o.status === 'booked');
  await provider.post('/api/demo/advance', { days: 60 });
  assert.equal((await buyer.get(`/api/orders/${booked.ref}`)).data.order.status, 'booked');
  const next = await buyer.post('/api/demo/advance', { until: 'next-event' });
  assert.ok(next.data.firedCount > 0, 'something was due on the buyer’s contracts');
});

test('reset closes the contracts the account holds, gives capacity back and seeds the sample contracts again', async t => {
  const db = openDatabase(':memory:');
  const f = await setup(t, { db });
  const buyer = await f.as(BUYER);
  const offer = (await buyer.get('/api/offers?kind=cap&gpu=H100&region=US%20East')).data.offers[0];
  const order = (await buyer.post('/api/orders', { offerId: offer.id, count: 8 })).data.order;
  await buyer.post(`/api/orders/${order.ref}/pay`, { card: card() });
  await buyer.post('/api/demo/advance', { days: 3 });
  const reset = await buyer.post('/api/demo/reset');
  assert.equal(reset.data.account.demoNow, '2026-10-23T12:00:00.000Z');
  assert.equal(reset.data.account.scenario, 'market');
  const orders = (await buyer.get('/api/orders')).data.orders;
  assert.deepEqual(orders.map(o => o.status).sort(), ['booked', 'claimed', 'delivering', 'delivering', 'lapsed', 'settled']);
  const closed = all(db, "SELECT DISTINCT contract_id FROM contract_events WHERE type = 'contract.closed_on_reset'");
  assert.ok(closed.length >= 5, 'every open contract it held was closed');
  for (const { contract_id: id } of closed) assert.equal(balance(db, id, 'escrow_held'), 0, 'nothing left held');
  assertLedgerInvariants(db);
});

test('role gating: buyers cannot reach provider or admin routes, and each portal is its own', async t => {
  const f = await setup(t);
  const [buyer, provider, admin] = [await f.as(BUYER), await f.as(PROVIDER), await f.as(ADMIN)];
  const providerPaths = ['/api/provider/overview', '/api/provider/exposure', '/api/provider/orders', '/api/provider/contracts', '/api/provider/settlements', '/api/provider/payouts', '/api/provider/events', '/api/provider/settings'];
  const adminPaths = ['/api/admin/accounts', '/api/admin/accounts.csv', '/api/admin/orders', '/api/admin/neoclouds', '/api/admin/events', '/api/admin/sync'];
  for (const path of providerPaths) {
    assert.equal((await buyer.get(path)).status, 403, `buyer ${path}`);
    assert.equal((await admin.get(path)).status, 403, `admin ${path}`);
    assert.equal((await f.anonymous.get(path)).status, 401, `signed out ${path}`);
    assert.equal((await provider.get(path)).status, 200, `provider ${path}`);
  }
  for (const path of adminPaths) {
    assert.equal((await buyer.get(path)).status, 403, `buyer ${path}`);
    assert.equal((await provider.get(path)).status, 403, `provider ${path}`);
    assert.equal((await admin.get(path)).status, 200, `admin ${path}`);
  }
  for (const [path, body] of [['/api/provider/api-keys', { name: 'Mine' }], ['/api/provider/settings', { company: 'X' }], ['/api/admin/sync'], ['/api/admin/accounts', { email: 'x@y.example', password: 'longenough', company: 'X', role: 'buyer' }]]) {
    const response = await buyer.post(path, body);
    assert.equal(response.status, 403, path);
    assert.equal(response.data.error.code, 'forbidden');
  }
  assert.equal((await admin.post('/api/orders/DOD-ABCDEF/claim', { gpus: 8 })).status, 403, 'admins hold no contracts');
});

test('provider portal: capacity, exposure by day, fee held against released, advance tier, clean deliveries and a key shown once', async t => {
  const db = openDatabase(':memory:');
  const f = await setup(t, { db });
  const buyer = await f.as(BUYER);
  const provider = await f.as(PROVIDER);
  const offer = (await buyer.get('/api/offers?kind=cap&gpu=H100&region=US%20East')).data.offers[0];
  const order = (await buyer.post('/api/orders', { offerId: offer.id, count: 64 })).data.order;
  await buyer.post(`/api/orders/${order.ref}/pay`, { card: card() });
  const overview = (await provider.get('/api/provider/overview')).data;
  assert.deepEqual([overview.advanceTier.cleanDeliveries, overview.advanceTier.fraction], [1, 0.25], 'one seeded contract settled clean');
  assert.ok(overview.fees.held > 0 && overview.fees.released > 0);
  const exposure = (await provider.get('/api/provider/exposure')).data.days;
  const day = exposure.find(x => x.day === offer.start.slice(0, 10));
  assert.ok(day.reservedGpus >= 64 && day.cappedNotional > 0 && day.feeHeld > 0, JSON.stringify(day));
  const contracts = (await provider.get('/api/provider/contracts')).data.contracts;
  const sold = contracts.find(x => x.orderRef === order.ref);
  assert.deepEqual([sold.status, sold.buyer, sold.gpus], ['booked', 'Sample Labs', 64]);
  assert.ok(!('value' in sold) && !('expectedWindowAverage' in sold), 'nothing valued on an index');
  const releases = (await provider.get('/api/provider/payouts')).data.payouts;
  assert.ok(releases.some(p => p.orderRef === order.ref && p.direction === 'advance'));
  assert.equal((await provider.post('/api/provider/settings', { webhookUrl: 'javascript:alert(1)' })).status, 400);
  const made = await provider.post('/api/provider/api-keys', { name: 'Ops', kind: 'secret' });
  assert.equal(made.status, 201);
  assert.match(made.data.secret, /^sk_test_[0-9A-Za-z]{40}$/);
  const stored = JSON.stringify([...all(db, 'SELECT * FROM neoclouds'), ...all(db, 'SELECT * FROM api_keys')]);
  assert.ok(!stored.includes(made.data.secret), 'only a hash of the key is kept');
  assert.equal((await provider.post('/api/provider/api-keys', { name: 'Live', mode: 'live' })).data.error.code, 'LIVE_KEYS_UNAVAILABLE');
  const events = (await provider.get('/api/provider/events')).data.events;
  assert.ok(events.some(e => e.type === 'contract.booked' && e.payload.contract.id === sold.id), 'the supplier gets contract.booked');
});

test('admin portal: accounts, detail from the ledger, notes, stage, orders, neoclouds, events and sync status', async t => {
  const f = await setup(t);
  const admin = await f.as(ADMIN);
  const accounts = (await admin.get('/api/admin/accounts')).data.accounts;
  assert.equal(accounts.length, 4);
  const sample = accounts.find(a => a.company === 'Sample Labs');
  assert.equal(sample.ordersCount, 6);
  const d = (await admin.get(`/api/admin/accounts/${sample.id}`)).data;
  assert.equal(d.orders.length, 6);
  assert.ok(d.payments.every(p => !('number' in p) && p.last4 === '4242'));
  assert.ok(d.payouts.some(p => p.direction === 'Fee held until delivery'), 'money movements come from the ledger');
  assert.ok(d.emails.length > 6 && d.events.length > 6);
  const note = await admin.post(`/api/admin/accounts/${sample.id}/notes`, { text: 'Walked through the cap flow on the call.' });
  assert.equal(note.status, 201);
  const changed = await admin.post(`/api/admin/accounts/${sample.id}`, { stage: 'kyb', phone: '+1 415 555 0100' });
  assert.deepEqual([changed.data.account.stage, changed.data.account.phone], ['kyb', '+1 415 555 0100']);
  assert.ok((await admin.get('/api/admin/orders?status=settled')).data.orders.every(o => o.status === 'settled'));
  assert.equal((await admin.get('/api/admin/orders?status=reserving')).status, 400, 'the old reservation states are gone');
  const neoclouds = (await admin.get('/api/admin/neoclouds')).data.neoclouds;
  assert.deepEqual(neoclouds.map(n => n.name), ['Helix Cloud', 'Northwind Compute', 'Reference Cloud']);
  assert.equal((await admin.get('/api/admin/events?limit=5')).data.events.length, 5);
  const sync = (await admin.get('/api/admin/sync')).data;
  assert.deepEqual([sync.configured, sync.tables.accounts, sync.tables.orders], [false, 4, 6]);
  assert.equal((await admin.post('/api/admin/sync')).status, 409);
  const reset = await admin.post(`/api/admin/accounts/${sample.id}/reset`);
  assert.equal(reset.data.account.demoNow, '2026-10-23T12:00:00.000Z');
});

test('integration events: an account sees its own contracts’ webhooks, an admin sees everything', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const lender = await f.as(LENDER);
  const admin = await f.as(ADMIN);
  const settled = (await buyer.get('/api/orders')).data.orders.find(o => o.status === 'settled');
  const own = (await buyer.get(`/api/integration/events?orderRef=${settled.ref}`)).data.events;
  assert.deepEqual(own.map(e => e.type).filter(type => type !== 'usage.recorded'), ['contract.booked', 'contract.claimed', 'delivery.started', 'contract.settled', 'payout.released']);
  assert.deepEqual(Object.keys(own[0]).sort(), ['at', 'direction', 'httpStatus', 'id', 'orderRef', 'payload', 'type']);
  assert.equal((await lender.get(`/api/integration/events?orderRef=${settled.ref}`)).status, 404);
  assert.equal((await lender.get('/api/integration/events')).data.events.length, 0);
  assert.ok((await admin.get('/api/integration/events')).data.events.length > 10);
});

test('review fixes: a short DEMO_SEED_PASSWORD fails in production, failed sign-ins lock an email, providers see no buyer ids', async t => {
  const { createApp } = await import('../server.mjs');
  const productionApp = extra => createApp({ store: null, production: true, origin: 'https://demo.example', tokenSecret: 'x'.repeat(32), platform: true, db: ':memory:', ...extra });
  assert.throws(() => productionApp({ seedPassword: 'too-short' }), /DEMO_SEED_PASSWORD/);
  productionApp({ seedPassword: 'a-long-private-password' }).close();
  const f = await setup(t, { seedPassword: 'another-private-pass', trustedProxyCidrs: '127.0.0.1/32' });
  const from = i => ({ 'X-Forwarded-For': `203.0.113.${i}` });
  assert.equal((await f.anonymous.post('/api/auth/sign-in', { email: BUYER, password: 'demo-dodona-2026' }, from(1))).status, 401, 'the published password no longer works');
  assert.equal((await f.anonymous.post('/api/auth/sign-in', { email: BUYER, password: 'another-private-pass' }, from(2))).status, 200);
  for (let i = 0; i < 10; i++) await f.anonymous.post('/api/auth/sign-in', { email: PROVIDER, password: 'wrong-password' }, from(10 + i));
  const locked = await f.anonymous.post('/api/auth/sign-in', { email: PROVIDER, password: 'another-private-pass' }, from(50));
  assert.equal(locked.status, 429, 'ten failures for one email lock it, whatever the address');
  const g = await setup(t);
  const nw = await g.as(PROVIDER);
  const b = await g.as(BUYER);
  const settled = (await b.get('/api/orders')).data.orders.find(o => o.status === 'settled');
  assert.ok(!('accountId' in (await nw.get(`/api/orders/${settled.ref}`)).data.order), 'no buyer account id on the provider view');
  const stages = (await nw.get('/api/provider/orders')).data;
  assert.ok(['booked', 'active', 'settled', 'closed'].flatMap(k => stages[k]).every(o => !('accountId' in o) && !('holder_id' in o)));
  assert.equal((await nw.post('/api/provider/settings', { webhookUrl: 'http://hooks.northwind.example' })).status, 400, 'https only');
  assert.equal((await b.get('/api/statementsXcsv')).status, 404, 'a dot in a route is literal');
});

/* ---------- grep gates ---------- */

const BANNED_CONSOLE = [/buyback/i, /buy back/i, /window average/i, /window-average/i, /index-mark/i];

test('grep gate: no buyback, window average or index mark in rendered console pages or console API JSON', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const provider = await f.as(PROVIDER);
  const admin = await f.as(ADMIN);
  const ref = (await buyer.get('/api/orders')).data.orders[0].ref;
  const reads = [
    [buyer, ['/dashboard', '/offers', '/orders', `/orders/${ref}`, '/checkout', '/api/portfolio', '/api/orders', `/api/orders/${ref}`, '/api/offers', '/api/statements', '/api/emails', '/api/transfers', '/api/integration/events']],
    [provider, ['/provider', '/api/provider/overview', '/api/provider/exposure', '/api/provider/orders', '/api/provider/contracts', '/api/provider/settlements', '/api/provider/payouts', '/api/provider/events']],
    [admin, ['/admin', '/api/admin/accounts', '/api/admin/orders', '/api/admin/events']],
  ];
  for (const [client, paths] of reads) {
    for (const path of paths) {
      const response = await client.get(path);
      assert.equal(response.status, 200, path);
      const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      for (const banned of BANNED_CONSOLE) assert.doesNotMatch(text, banned, `${path} ${banned}`);
    }
  }
});

test('grep gate: no console money path reads a market price or the index, so no payout comes from one', () => {
  // make-whole is the only price-based amount, and it lives in lib/booking/billing.mjs
  for (const file of ['lib/orders.mjs', 'lib/payments.mjs', 'lib/clock.mjs', 'lib/console-contracts.mjs', 'lib/settlement.mjs', 'lib/provider.mjs', 'lib/booking/console-clock.mjs', 'lib/neocloud.mjs']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /billingRateAt|rateAt\(|latestRate|freshRate|valuation\.mjs|prices\.mjs|windowAverage|composedSeries/, file);
    assert.doesNotMatch(source, /buyback|buy back|floor_to_holder|resale_to_holder/i, file);
  }
});

test('the real-time timer moves contracts of accounts that are not sample accounts, and leaves sample accounts and clocks ahead alone', async t => {
  const { createContractTimer } = await import('../lib/clock.mjs');
  const { db, f, buyer } = await golden(t);
  const signup = await f.anonymous.post('/api/auth/sign-up', { email: 'ops@newco.example', password: 'a-long-password', company: 'NewCo', role: 'buyer' });
  assert.equal(signup.status, 201);
  const newco = f.client(signup.headers.get('set-cookie').split(';')[0]);
  const mine = await bookA(newco);
  const sample = await bookA(buyer);
  const later = Date.parse('2026-12-25T06:00:00Z');
  const timer = createContractTimer({ now: () => later, intervalMs: 0, logger: { error() {} } });
  assert.ok(timer.runOnce(db) >= 1);
  assert.equal((await detail(newco, mine.ref)).order.status, 'lapsed', 'a new account’s contract lapses on real time');
  assert.equal((await detail(buyer, sample.ref)).order.status, 'booked', 'the sample account runs only on its own clock');
  assertLedgerInvariants(db);
});
