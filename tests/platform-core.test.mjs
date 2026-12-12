import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { openDatabase, all } from '../lib/db.mjs';
import { verifyPassword } from '../lib/auth.mjs';
import { luhn, brandOf } from '../lib/payments.mjs';
import { applySchema, SCHEMA_VERSION } from '../lib/schema.mjs';
import { ceilMicro } from '../lib/money.mjs';
import { DatabaseSync } from 'node:sqlite';

const BUYER = 'demo@dodona.markets';
const card = (number = '4242 4242 4242 4242') => ({ number, expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' });

async function setup(t, options) {
  const f = await platformFixture(options);
  t.after(() => f.cleanup());
  return f;
}

async function firstOffer(client, kind = 'cap') {
  const { data } = await client.get(`/api/offers?kind=${kind}`);
  return data.offers[0];
}

test('seeded accounts sign in and are routed to their console by role', async t => {
  const f = await setup(t);
  const homes = { 'demo@dodona.markets': '/dashboard', 'credit@meridian.example': '/dashboard', 'ops@northwind.example': '/provider', 'admin@dodona.markets': '/admin' };
  for (const [email, home] of Object.entries(homes)) {
    const response = await f.anonymous.post('/api/auth/sign-in', { email, password: 'demo-dodona-2026' });
    assert.equal(response.status, 200, email);
    assert.equal(response.data.ok, true);
    assert.equal(response.data.home, home);
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /^dodona_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/, 'no Secure outside production');
  }
  const buyer = await f.as(BUYER);
  const { data } = await buyer.get('/api/account');
  assert.deepEqual(Object.keys(data.account).sort(), ['company', 'createdAt', 'demoNow', 'email', 'home', 'id', 'kyb', 'lastActiveAt', 'neocloud', 'phone', 'role', 'scenario', 'stage']);
  assert.equal(data.account.company, 'Sample Labs');
  assert.equal(data.account.kyb, 'verified');
  assert.equal(data.account.demoNow, '2026-10-23T12:00:00.000Z');
  const provider = await f.as('ops@northwind.example');
  const nw = (await provider.get('/api/account')).data.account;
  assert.deepEqual(nw.neocloud.name, 'Northwind Compute');
  assert.ok(!('autoConfirm' in nw), 'no confirm step: booking reserves capacity');
});

test('sign-in failures, sign-out and the signed-out state', async t => {
  const f = await setup(t);
  const bad = await f.anonymous.post('/api/auth/sign-in', { email: BUYER, password: 'wrong-password' });
  assert.equal(bad.status, 401);
  assert.deepEqual(bad.data, { ok: false, error: { code: 'bad_credentials', message: 'That email and password do not match an account.' } });
  assert.equal((await f.anonymous.post('/api/auth/sign-in', { email: 'nobody@example.com', password: 'whatever1' })).status, 401);
  assert.equal((await f.anonymous.get('/api/account')).status, 401);
  const buyer = await f.as(BUYER);
  const out = await buyer.post('/api/auth/sign-out');
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await buyer.get('/api/account')).status, 401, 'the session row is gone');
});

test('sign-in is rate limited to ten tries per ten minutes per address', async t => {
  const f = await setup(t);
  for (let i = 0; i < 10; i++) await f.anonymous.post('/api/auth/sign-in', { email: BUYER, password: 'wrong-password' });
  const limited = await f.anonymous.post('/api/auth/sign-in', { email: BUYER, password: 'demo-dodona-2026' });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('one-click entry opens the seeded buyer, lender and provider without a password and logs a sign-in', async t => {
  const f = await setup(t);
  const homes = { buyer: ['demo@dodona.markets', '/dashboard'], lender: ['credit@meridian.example', '/dashboard'], provider: ['ops@northwind.example', '/provider'] };
  for (const [role, [email, home]] of Object.entries(homes)) {
    const response = await f.anonymous.post('/api/auth/demo', { role });
    assert.equal(response.status, 200, role);
    assert.equal(response.data.home, home);
    assert.equal(response.data.account.email, email);
    const [session, pass] = response.headers.getSetCookie();
    assert.match(session, /^dodona_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/);
    assert.match(pass, /^dodona_demo=demo-[a-z]+\.\d{13}\.[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800$/);
    const account = (await f.client(session.split(';')[0]).get('/api/account')).data.account;
    assert.deepEqual([account.email, account.role], [email, role]);
  }
  const admin = await f.as('admin@dodona.markets');
  const buyerId = (await admin.get('/api/admin/accounts')).data.accounts.find(a => a.email === BUYER).id;
  const rows = (await admin.get(`/api/admin/accounts/${buyerId}/activity?kind=auth`)).data.rows;
  assert.ok(rows.some(r => r.ok && r.detail.path === '/api/auth/demo'), 'the one-click entry is an auth row under the buyer');
});

test('a one-click session works on another server instance with its own database', async t => {
  const tokenSecret = 'shared-secret-'.repeat(3);
  const first = await setup(t, { tokenSecret });
  const second = await setup(t, { tokenSecret });
  const stranger = await setup(t, { tokenSecret: 'a-different-secret-'.repeat(2) });
  const opened = await first.anonymous.post('/api/auth/demo', { role: 'lender' });
  const cookies = opened.headers.getSetCookie().map(cookie => cookie.split(';')[0]);
  assert.equal(cookies.length, 2);
  const both = cookies.join('; ');
  const elsewhere = await second.client(both).get('/api/account');
  assert.equal(elsewhere.status, 200, 'the second instance adopts the session');
  assert.equal(elsewhere.data.account.email, 'credit@meridian.example');
  assert.equal((await second.client(both).get('/api/account')).status, 200, 'and keeps it');
  assert.equal((await second.client(cookies[0]).get('/api/account')).status, 200, 'now stored there, the session alone is enough');
  assert.notEqual((await stranger.client(both).get('/api/account')).status, 200, 'a pass signed with another secret is refused');
  const tampered = both.replace(/dodona_demo=demo-lender/, 'dodona_demo=demo-buyer');
  assert.notEqual((await stranger.client(tampered).get('/api/account')).status, 200, 'a pass naming another account is refused');
  const third = await setup(t, { tokenSecret });
  assert.notEqual((await third.client(tampered).get('/api/account')).status, 200, 'a pass naming another account is refused with the right secret too');
  assert.notEqual((await third.client(cookies[1]).get('/api/account')).status, 200, 'the pass alone opens nothing');
  const signedOut = await first.client(both).post('/api/auth/sign-out', {});
  assert.ok(signedOut.headers.getSetCookie().some(cookie => /^dodona_demo=; .*Max-Age=0/.test(cookie)), 'sign-out clears the pass');
});

test('one-click entry refuses the admin, unknown roles, extra keys and a missing body, and is rate limited', async t => {
  const f = await setup(t);
  const cases = [[{ role: 'admin' }], [{ role: 'trader' }], [{ role: 'buyer', email: 'admin@dodona.markets' }], [{}], [undefined], ['', { 'Content-Type': 'application/json' }]];
  for (const [body, headers] of cases) {
    const response = await f.anonymous.post('/api/auth/demo', body, headers);
    assert.ok(response.status >= 400 && response.status < 500, `${JSON.stringify(body)} answered ${response.status}`);
    assert.equal(response.headers.get('set-cookie'), null, JSON.stringify(body));
  }
  assert.equal((await f.anonymous.post('/api/auth/demo', { role: 'buyer' }, { Origin: 'https://evil.example' })).status, 403);
  // The four JSON bodies above reached the route and count toward its thirty tries; the rest stopped before it.
  for (let i = 0; i < 26; i++) assert.equal((await f.anonymous.post('/api/auth/demo', { role: 'buyer' })).status, 200, `try ${i}`);
  const limited = await f.anonymous.post('/api/auth/demo', { role: 'buyer' });
  assert.equal(limited.status, 429);
});

test('in production with no seed password the app starts, one-click entry works and the published password opens nothing', async t => {
  const { createApp } = await import('../server.mjs');
  const productionApp = extra => createApp({ store: null, production: true, origin: 'https://demo.example', tokenSecret: 'x'.repeat(32), platform: true, db: ':memory:', ...extra });
  assert.throws(() => productionApp({ seedPassword: 'too-short' }), /DEMO_SEED_PASSWORD/);
  productionApp({}).close();
  const site = { Origin: 'https://demo.example' };
  const f = await setup(t, { production: true, origin: 'https://demo.example', tokenSecret: 'x'.repeat(32) });
  for (const email of ['demo@dodona.markets', 'credit@meridian.example', 'ops@northwind.example', 'admin@dodona.markets']) {
    assert.equal((await f.anonymous.post('/api/auth/sign-in', { email, password: 'demo-dodona-2026' }, site)).status, 401, email);
  }
  const opened = await f.anonymous.post('/api/auth/demo', { role: 'provider' }, site);
  assert.equal(opened.status, 200);
  assert.equal(opened.data.home, '/provider');
  assert.match(opened.headers.get('set-cookie'), /; Secure/);
  assert.equal((await f.anonymous.post('/api/auth/demo', { role: 'admin' }, site)).status, 400);
});

test('in production a seed password of 12 or more characters still signs in the admin', async t => {
  const site = { Origin: 'https://demo.example' };
  const f = await setup(t, { production: true, origin: 'https://demo.example', tokenSecret: 'x'.repeat(32), seedPassword: 'a-long-private-password' });
  const admin = await f.anonymous.post('/api/auth/sign-in', { email: 'admin@dodona.markets', password: 'a-long-private-password' }, site);
  assert.equal(admin.status, 200);
  assert.equal(admin.data.home, '/admin');
});

test('sign-up validates input, sets the cookie and gives a provider its own neocloud', async t => {
  const f = await setup(t);
  const cases = [
    [{ email: 'not-an-email', password: 'longenough', company: 'Acme', role: 'buyer' }, 'invalid_email'],
    [{ email: 'a@acme.example', password: 'short', company: 'Acme', role: 'buyer' }, 'invalid_password'],
    [{ email: 'a@acme.example', password: 'longenough', company: 'Acme', role: 'admin' }, 'invalid'],
    [{ email: 'a@acme.example', password: 'longenough', company: '', role: 'buyer' }, 'invalid'],
  ];
  for (const [body, code] of cases) {
    const response = await f.anonymous.post('/api/auth/sign-up', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.data.error.code, code);
  }
  const made = await f.anonymous.post('/api/auth/sign-up', { email: 'Ops@Acme.example', password: 'longenough', company: 'Acme GPU', role: 'provider' });
  assert.equal(made.status, 201);
  assert.equal(made.data.account.email, 'ops@acme.example');
  assert.equal(made.data.account.neocloud.name, 'Acme GPU');
  assert.equal(made.data.account.home, '/provider');
  assert.ok(!('password' in made.data.account) && !('passwordHash' in made.data.account));
  const again = await f.anonymous.post('/api/auth/sign-up', { email: 'ops@acme.example', password: 'longenough', company: 'Acme', role: 'buyer' });
  assert.equal(again.status, 409);
  const acme = f.client(made.headers.get('set-cookie').split(';')[0]);
  const emails = (await acme.get('/api/emails')).data.emails;
  assert.deepEqual(emails.map(e => e.subject), ['Welcome to Dodona']);
});

test('passwords are scrypt hashes with their own salts and compare in constant time', async () => {
  const { hashPassword } = await import('../lib/auth.mjs');
  const [a, b] = [await hashPassword('same-password'), await hashPassword('same-password')];
  assert.match(a, /^scrypt\$16384\$8\$1\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
  assert.notEqual(a, b, 'per-user salt');
  assert.equal(await verifyPassword('same-password', a), true);
  assert.equal(await verifyPassword('other-password', a), false);
  assert.equal(await verifyPassword('same-password', undefined), false, 'unknown account still runs scrypt and fails');
});

test('every platform POST refuses another origin and a cross-site fetch', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const evil = await buyer.post('/api/orders', { offerId: 'x', count: 8 }, { Origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  assert.equal(evil.data.error.code, 'bad_origin');
  assert.equal((await f.anonymous.post('/api/auth/sign-in', { email: BUYER, password: 'demo-dodona-2026' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const text = await buyer.post('/api/orders', 'offerId=x', { 'Content-Type': 'text/plain' });
  assert.equal(text.status, 415, 'a simple form post cannot create an order');
});

test('the offer board lists caps, floors and locks from both neoclouds with filters', async t => {
  const f = await setup(t);
  const { data } = await f.anonymous.get('/api/offers');
  assert.equal(data.offers.length, 14);
  assert.deepEqual(new Set(data.offers.map(o => o.kind)), new Set(['cap', 'floor', 'lock']));
  assert.deepEqual(new Set(data.offers.map(o => o.neocloud.name)), new Set(['Northwind Compute', 'Helix Cloud']));
  assert.deepEqual(new Set(data.offers.map(o => o.gpu)), new Set(['H100', 'H200', 'B200', 'A100']));
  for (const offer of data.offers) {
    assert.ok(Date.parse(offer.start) >= Date.parse('2026-10-30T00:00:00Z') && Date.parse(offer.start) <= Date.parse('2027-01-15T00:00:00Z'), offer.start);
    if (offer.kind === 'lock') assert.equal(offer.premiumPerGpuHour, 0);
    else assert.ok(offer.premiumPerGpuHour >= 0.01, `${offer.kind} premium`);
    assert.ok(offer.availableGpus > 0 && offer.availableGpus <= offer.maxGpus);
  }
  assert.ok(data.offers.filter(o => o.kind === 'floor').every(o => o.indicative && !o.bookable && /indicative/i.test(o.note)));
  const h100 = (await f.anonymous.get('/api/offers?gpu=H100&kind=cap')).data.offers;
  assert.ok(h100.length >= 3 && h100.every(o => o.gpu === 'H100' && o.kind === 'cap'));
  const one = await f.anonymous.get(`/api/offers/${h100[0].id}`);
  assert.equal(one.data.offer.id, h100[0].id);
  assert.equal((await f.anonymous.get('/api/offers/of_missing')).status, 404);
});

test('an order from an offer carries the full breakdown; a cap pays its fee now and a fixed price its deposit', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const offer = await firstOffer(buyer, 'cap');
  const created = await buyer.post('/api/orders', { offerId: offer.id, count: 16 });
  assert.equal(created.status, 201);
  const order = created.data.order;
  const hours = 16 * (Date.parse(offer.end) - Date.parse(offer.start)) / 3600000;
  assert.equal(order.status, 'pending_payment');
  assert.equal(order.gpuHours, hours);
  // the engine's fee for these hours, rounded up to the micro-dollar; Dodona's 15% share comes out of it at a terminal state
  assert.equal(order.breakdown.premiumTotal, ceilMicro(offer.premiumPerGpuHour * hours) / 1e6);
  assert.match(order.quoteId, /^q_/);
  assert.ok(Math.abs(order.breakdown.platformFee - order.breakdown.premiumTotal * 0.15) < 1e-5);
  assert.ok(!('bookingFee' in order.breakdown), 'no flat per-order fee');
  assert.equal(order.breakdown.payNow, order.breakdown.premiumTotal, 'a cap pays its fee up front and nothing else');
  assert.equal(order.breakdown.breakEven, Math.round((offer.strike + offer.premiumPerGpuHour) * 100) / 100);
  assert.equal(order.payNow, order.breakdown.payNow, 'flat copy of the breakdown');
  const lockOffer = await firstOffer(buyer, 'lock');
  assert.ok(lockOffer.depositPerGpu > 0, 'a fixed-price offer shows its deposit');
  const lock = (await buyer.post('/api/orders', { offerId: lockOffer.id, count: 8 })).data.order;
  assert.equal(lock.premiumTotal, 0);
  assert.ok(Math.abs(lock.payNow - lockOffer.depositPerGpu * 8) < 0.01, 'a fixed price pays its deposit at booking');
  assert.equal(lock.breakEven, null);
  const floor = await firstOffer(buyer, 'floor');
  assert.deepEqual([floor.indicative, floor.bookable], [true, false]);
  const refused = await buyer.post('/api/orders', { offerId: floor.id, count: 8 });
  assert.deepEqual([refused.status, refused.data.error.code], [422, 'FLOOR_NOT_BOOKABLE']);
  for (const [body, status] of [[{ offerId: offer.id, count: 4 }, 400], [{ offerId: offer.id, count: 129 }, 400], [{ offerId: 'of_nope', count: 8 }, 404], [{ offerId: offer.id, count: 8, extra: 1 }, 400]]) {
    assert.equal((await buyer.post('/api/orders', body)).status, status, JSON.stringify(body));
  }
  const listed = (await buyer.get('/api/orders')).data.orders;
  assert.equal(listed[0].status, 'pending_payment');
});

test('a custom order is priced like /api/quote at the demo clock and checked at the boundary', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const custom = { gpu: 'H100', count: 8, start: '2026-11-20T00:00:00Z', end: '2026-11-27T00:00:00Z', kind: 'cap', strike: 3.5 };
  const made = await buyer.post('/api/orders', { custom });
  assert.equal(made.status, 201);
  assert.equal(made.data.order.kind, 'cap');
  assert.equal(made.data.order.neocloud.name, 'Northwind Compute');
  assert.equal(made.data.order.breakEven, Math.round((3.5 + made.data.order.premiumPerGpuHour) * 100) / 100);
  const floor = await buyer.post('/api/orders', { custom: { ...custom, kind: 'floor', strike: 2.5 } });
  assert.deepEqual([floor.status, floor.data.error.code], [422, 'FLOOR_NOT_BOOKABLE'], 'a floor is indicative only');
  assert.equal((await buyer.post('/api/orders', { custom: { ...custom, count: 0 } })).status, 400);
  const soon = await buyer.post('/api/orders', { custom: { ...custom, start: '2026-10-24T00:00:00Z', end: '2026-10-31T00:00:00Z' } });
  assert.deepEqual([soon.status, soon.data.error.code], [422, 'CLAIM_BY_INVALID'], 'the default claim-by would already have passed');
  const long = await buyer.post('/api/orders', { custom: { ...custom, end: '2026-12-25T00:00:00Z' } });
  assert.deepEqual([long.status, long.data.error.code], [422, 'WINDOW_INVALID'], 'longer than 31 days');
  assert.equal((await buyer.post('/api/orders', { custom: { ...custom, kind: 'swap' } })).status, 400);
  const noSupplier = await buyer.post('/api/orders', { custom: { ...custom, region: 'Europe', gpu: 'A100' } });
  assert.deepEqual([noSupplier.status, noSupplier.data.error.code], [400, 'no_supplier'], 'no supplier posts an A100 rate in Europe');
  const admin = await f.as('admin@dodona.markets');
  assert.equal((await admin.post('/api/orders', { custom })).status, 403, 'admins do not buy');
});

test('payment books a contract: capacity reserved, the fee held and the advance released; declines answer 402 and leave the order unpaid', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const offer = await firstOffer(buyer, 'cap');
  const order = (await buyer.post('/api/orders', { offerId: offer.id, count: 8 })).data.order;
  const declined = await buyer.post(`/api/orders/${order.ref}/pay`, { card: card('4000000000000002') });
  assert.equal(declined.status, 402);
  assert.equal(declined.data.error.code, 'card_declined');
  assert.equal((await buyer.post(`/api/orders/${order.ref}/pay`, { card: card('4000000000009995') })).data.error.code, 'insufficient_funds');
  assert.equal((await buyer.post(`/api/orders/${order.ref}/pay`, { card: card('4242424242424241') })).data.error.code, 'invalid_card');
  assert.equal((await buyer.post(`/api/orders/${order.ref}/pay`, { card: { ...card(), expYear: 2025 } })).data.error.code, 'invalid_card');
  assert.equal((await buyer.get(`/api/orders/${order.ref}`)).data.order.status, 'pending_payment');
  const paid = await buyer.post(`/api/orders/${order.ref}/pay`, { card: card() });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.order.status, 'booked');
  assert.match(paid.data.order.contractId, /^ct_/);
  assert.deepEqual(paid.data.order.payment, { method: 'card', brand: 'Visa', last4: '4242' });
  assert.equal((await buyer.post(`/api/orders/${order.ref}/pay`, { card: card() })).status, 409, 'cannot pay twice');
  const detail = (await buyer.get(`/api/orders/${order.ref}`)).data;
  assert.deepEqual(detail.events.map(e => [e.type, e.to]), [['contract.booked', 'booked']]);
  assert.deepEqual(detail.movements.map(m => m.memo), ['fee', 'advance']);
  const c = detail.contract;
  assert.equal(c.feeTotal, order.premiumTotal);
  assert.equal(c.claimIncrementGpus, 8);
  assert.equal(c.advanceFraction, 0.25);
  assert.ok(Math.abs(c.held + c.advanced - c.feeTotal) < 1e-6, 'everything not advanced stays held');
  assert.equal(c.released, 0, 'Dodona and the supplier are paid only at a terminal state');
  assert.deepEqual(detail.emails.map(e => e.subject), [`Booked ${c.id}`]);
  const other = await f.as('credit@meridian.example');
  assert.equal((await other.get(`/api/orders/${order.ref}`)).status, 404, 'other accounts cannot see it');
  assert.equal((await other.post(`/api/orders/${order.ref}/pay`, { card: card() })).status, 404);
});

test('a fixed price takes its deposit by card at booking and goes straight to booked', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const lock = (await buyer.post('/api/orders', { offerId: (await firstOffer(buyer, 'lock')).id, count: 8 })).data.order;
  assert.ok(lock.payNow > 0);
  assert.equal((await buyer.post(`/api/orders/${lock.ref}/pay`, {})).data.error.code, 'invalid_card', 'the deposit needs a card');
  const confirmed = await buyer.post(`/api/orders/${lock.ref}/pay`, { card: card() });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.order.status, 'booked');
  const detail = (await buyer.get(`/api/orders/${lock.ref}`)).data;
  assert.deepEqual(detail.movements.map(m => m.memo), ['deposit']);
  assert.equal(detail.contract.deposit, lock.payNow);
  assert.equal(detail.contract.claimedGpus, 8, 'both sides are committed at booking');
  assert.equal(detail.contract.claimBy, null);
  assert.ok(detail.emails[0].body.includes('Deposit held until delivery'));
});

test('no card number or CVC is stored or logged anywhere', async t => {
  const db = openDatabase(':memory:');
  const f = await setup(t, { db });
  const buyer = await f.as(BUYER);
  const offer = await firstOffer(buyer, 'cap');
  for (const number of ['4000000000000002', '4242424242424242', '5555555555554444']) {
    const order = (await buyer.post('/api/orders', { offerId: offer.id, count: 8 })).data.order;
    await buyer.post(`/api/orders/${order.ref}/pay`, { card: { ...card(number), cvc: '987' } });
  }
  const dump = all(db, "SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => JSON.stringify(all(db, `SELECT * FROM ${name}`))).join('\n');
  for (const secret of ['4000000000000002', '4242424242424242', '5555555555554444', '"987"']) assert.ok(!dump.includes(secret), `database holds ${secret}`);
  assert.ok(dump.includes('"last4":"4444"') && dump.includes('"brand":"Mastercard"'), 'brand and last4 are kept');
  assert.ok(!f.logs.join('\n').match(/\d{12,19}/), 'nothing card-like in the logs');
});

test('Luhn check and card brands', () => {
  assert.equal(luhn('4242424242424242'), true);
  assert.equal(luhn('4242424242424241'), false);
  assert.deepEqual(['4242424242424242', '5555555555554444', '2223003122003222', '378282246310005', '6011111111111117'].map(brandOf), ['Visa', 'Mastercard', 'Mastercard', 'Amex', 'Card']);
});

test('GET /api/portfolio reads the signed-in account’s contracts from the database', async t => {
  const f = await setup(t);
  assert.equal((await f.anonymous.get('/api/portfolio')).status, 401);
  const buyer = await f.as(BUYER);
  const { status, data } = await buyer.get('/api/portfolio');
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  for (const key of ['asOf', 'account', 'kpis', 'positions', 'history', 'alerts']) assert.ok(key in data, key);
  assert.equal(data.asOf, '2026-10-23');
  assert.equal(data.positions.length, 6, 'the seeded contracts the account still holds or settled');
  for (const p of data.positions) assert.match(p.orderRef, /^DOD-[A-Z]{6}$/);
  assert.deepEqual(new Set(data.positions.map(p => p.orderStatus)), new Set(['settled', 'lapsed', 'delivering', 'claimed', 'booked']));
  assert.ok(data.positions.every(p => p.contract && /^ct_/.test(p.contract.id)), 'each position carries its contract');
  assert.equal(data.account.organisation, 'Sample Labs');
  const text = JSON.stringify(data);
  for (const banned of [/buyback/i, /window average/i, /index-mark/i]) assert.doesNotMatch(text, banned);
  const lender = await f.as('credit@meridian.example');
  const book = (await lender.get('/api/portfolio')).data;
  assert.equal(book.positions.length, 0, 'the lender holds no contracts');
});

test('GET /api/index and /api/prices are off unless INDEX_DISPLAY_LICENSED is on', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  assert.equal((await buyer.get('/api/index?gpu=H100&from=2026-10-10')).status, 404);
  assert.equal((await f.anonymous.get('/api/index?gpu=H100')).status, 404);
  assert.equal((await f.anonymous.get('/api/prices')).status, 404);
  const footer = (await buyer.get('/orders')).data;
  assert.match(footer, /posted rate/);
  assert.doesNotMatch(footer, /Ornn/, 'the console footer names the index only when its display is licensed');
});

test('with INDEX_DISPLAY_LICENSED on, GET /api/index flags synthetic prints after the real as-of date and stops at the demo clock', async t => {
  process.env.INDEX_DISPLAY_LICENSED = 'true';
  t.after(() => { delete process.env.INDEX_DISPLAY_LICENSED; });
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const { data } = await buyer.get('/api/index?gpu=H100&from=2026-10-10');
  assert.equal(data.points.at(-1).date, '2026-10-23');
  assert.deepEqual(data.points.filter(p => p.synthetic).map(p => p.date), ['2026-10-18', '2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23']);
  assert.deepEqual((await buyer.get('/api/index?gpu=H100&from=2026-10-10')).data.points, data.points, 'prints are stored and reused');
  assert.equal((await buyer.get('/api/index?gpu=TPU')).status, 400);
  assert.ok((await f.anonymous.get('/api/index?gpu=H100')).data.points.every(p => !p.synthetic), 'signed out sees real prints only');
  assert.equal((await f.anonymous.get('/api/prices')).status, 200);
  assert.match((await buyer.get('/orders')).data, /Ornn daily index, for display only/);
});

test('with the platform off every platform route and page is a 404 and the dashboard shows an in-progress page', async t => {
  const f = await setup(t, { platform: false });
  for (const path of ['/api/auth/sign-in', '/api/auth/demo', '/api/orders', '/api/demo/advance', '/api/provider/overview', '/api/admin/accounts']) {
    assert.equal((await f.anonymous.post(path, {})).status, 404, path);
  }
  for (const path of ['/api/offers', '/api/account', '/api/emails', '/api/statements', '/api/statements.csv', '/api/integration/events', '/api/portfolio', '/sign-in', '/offers', '/orders/DOD-ABCDEF', '/provider', '/admin', '/docs/neocloud-api']) {
    assert.equal((await f.anonymous.get(path)).status, 404, path);
  }
  const page = await f.anonymous.get('/dashboard');
  assert.equal(page.status, 200);
  assert.match(page.data, /<h1>Dashboard in progress<\/h1>/);
  assert.match(page.data, /href="\/#early-access"/);
  assert.match(page.data, /<meta name="robots" content="noindex">/);
  assert.match(page.data, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.doesNotMatch(page.data, /demo platform/i);
  assert.equal((await f.anonymous.get('/')).status, 200, 'the public site is untouched');
});

test('the platform is on by default outside production and needs DEMO_PLATFORM=1 in production', async () => {
  const { platformEnabled } = await import('../lib/platform.mjs');
  assert.equal(platformEnabled({ production: false, environment: {} }), true);
  assert.equal(platformEnabled({ production: true, environment: {} }), false);
  assert.equal(platformEnabled({ production: true, environment: { DEMO_PLATFORM: '1' } }), true);
  assert.equal(platformEnabled({ production: false, environment: { DEMO_PLATFORM: '0' } }), false);
});

test('an older database loses the flat fee column once, keeps its rows and amounts, and a second run changes nothing', () => {
  const db = new DatabaseSync(':memory:');
  applySchema(db, '2026-10-01T00:00:00.000Z');
  db.exec("ALTER TABLE orders ADD COLUMN booking_fee REAL NOT NULL DEFAULT 2");
  db.exec("UPDATE schema_version SET version = 2");
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(`INSERT INTO orders (ref, account_id, neocloud_id, gpu, config, region, kind, count, start, end, strike, premium_per_gpu_hour, premium_total, platform_fee, pay_now, gpu_hours, status, ordered_at, created_at, updated_at)
    VALUES ('DOD-OLD', 'acc_1', 'nc_1', 'H100', 'SXM-IB', 'US East', 'cap', 8, '2026-11-01', '2026-11-08', 2.5, 0.1, 134.4, 20.16, 136.4, 1344, 'paid', '2026-10-01', '2026-10-01', '2026-10-01')`).run();
  db.prepare("INSERT INTO payments (id, order_ref, account_id, amount, brand, last4, status, at, created_at, updated_at) VALUES ('pay_old', 'DOD-OLD', 'acc_1', 136.4, 'Visa', '4242', 'succeeded', '2026-10-01', '2026-10-01', '2026-10-01')").run();
  db.exec('PRAGMA foreign_keys = ON');
  const columns = () => db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  assert.ok(columns().includes('booking_fee'));
  applySchema(db, '2026-10-24T00:00:00.000Z');
  assert.ok(!columns().includes('booking_fee'), 'the column is dropped');
  assert.equal(db.prepare('SELECT version FROM schema_version').get().version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 11);
  assert.equal(db.prepare("SELECT pay_now FROM orders WHERE ref = 'DOD-OLD'").get().pay_now, 136.4, 'recorded amounts stay as they were');
  assert.equal(db.prepare("SELECT amount FROM payments WHERE id = 'pay_old'").get().amount, 136.4);
  applySchema(db, '2026-10-25T00:00:00.000Z');
  assert.deepEqual(columns().filter(c => c === 'booking_fee'), [], 'running again is a no-op');
  db.close();
});
