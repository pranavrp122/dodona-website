// The seed builds Sample Labs' contracts on its own clock, so it must work at any start time: the wall clock, late in a
// UTC day, at month and year ends, and a year ahead. Every public and console read answers 200, and the sample
// contracts come out in their spread of states.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';

const DAY = 24 * 3600 * 1000;
const ROLES = { buyer: '/dashboard', lender: '/dashboard', provider: '/provider' };
const SPREAD = ['booked', 'claimed', 'delivering', 'delivering', 'lapsed', 'settled'];

async function checkBoot(t, options) {
  const f = await platformFixture(options);
  t.after(() => f.cleanup());
  const nowMs = options.now ? options.now() : Date.parse(options.start);
  const offers = await f.anonymous.get('/api/offers');
  assert.equal(offers.status, 200, 'offers');
  assert.ok(offers.data.offers.length > 0);
  const start = new Date(Math.floor(nowMs / DAY) * DAY + 14 * DAY).toISOString();
  const end = new Date(Date.parse(start) + 7 * DAY).toISOString();
  const quote = await f.anonymous.get(`/api/quote?type=call&gpu=H100&count=8&start=${start}&end=${end}&strike=3.5`);
  assert.equal(quote.status, 200, `quote ${JSON.stringify(quote.data).slice(0, 200)}`);
  for (const [role, home] of Object.entries(ROLES)) {
    const entry = await f.anonymous.post('/api/auth/demo', { role });
    assert.equal(entry.status, 200, `one-click ${role}`);
    assert.equal(entry.data.home, home);
  }
  const buyer = await f.as('demo@dodona.markets');
  const orders = await buyer.get('/api/orders');
  assert.equal(orders.status, 200);
  assert.deepEqual(orders.data.orders.map(o => o.status).sort(), SPREAD, 'the sample contracts in their spread of states');
  assert.equal((await buyer.get('/api/portfolio')).status, 200, 'portfolio');
  assert.equal((await buyer.get('/api/account')).data.account.demoNow, new Date(nowMs).toISOString(), 'the sample clock ends at the seed time');
  const provider = await f.as('ops@northwind.example');
  for (const path of ['/api/provider/overview', '/api/provider/exposure', '/api/provider/orders', '/api/provider/contracts', '/api/provider/payouts']) {
    assert.equal((await provider.get(path)).status, 200, path);
  }
  assert.deepEqual(f.logs.filter(line => line.includes('[seed]')), [], 'nothing was left out of the seed');
}

test('the seed and every read work on the wall clock', async t => {
  const frozen = Date.now();
  await checkBoot(t, { now: () => frozen });
});

for (const start of ['2026-12-12T23:30:00Z', '2026-12-31T23:59:00Z', '2027-01-31T23:00:00Z', '2027-02-28T22:15:00Z', '2026-10-23T00:00:00Z', '2027-12-12T23:45:00Z']) {
  test(`the seed and every read work when the server starts at ${start}`, async t => {
    await checkBoot(t, { start });
  });
}

test('a sample contract that cannot be built is logged and left out, and the public reads, sign-in and the rest still work', async t => {
  const { openDatabase } = await import('../lib/db.mjs');
  const { setCapacity } = await import('../lib/provider-api/capacity.mjs');
  const db = openDatabase(':memory:');
  const start = Date.parse('2026-12-12T23:30:00Z');
  // both suppliers of H100 in US East have room for only 8 a day, so the 16-GPU sample contracts cannot book
  const days = Array.from({ length: 60 }, (_, i) => ({ day: new Date(start + (i - 20) * DAY).toISOString().slice(0, 10), reservable: 8 }));
  for (const supplier of ['nc_northwind', 'nc_reference']) setCapacity(db, supplier, { gpuModel: 'H100', region: 'US East', days }, new Date(start).toISOString());
  const f = await platformFixture({ db, start: '2026-12-12T23:30:00Z' });
  t.after(() => f.cleanup());
  assert.equal((await f.anonymous.get('/api/offers')).status, 200);
  assert.equal((await f.anonymous.post('/api/auth/demo', { role: 'buyer' })).status, 200);
  const buyer = await f.as('demo@dodona.markets');
  const statuses = (await buyer.get('/api/orders')).data.orders.map(o => o.status);
  assert.ok(statuses.length > 0 && statuses.length < 6, `some sample contracts were built: ${statuses}`);
  assert.ok(f.logs.some(line => line.includes('[seed] A sample')), f.logs.join('\n'));
});
