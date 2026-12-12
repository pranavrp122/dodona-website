// The embeddable widget's files, CORS on the quote routes only and for publishable keys only, the hosted booking page
// (not frameable, books for a signed-in buyer, sends contract.booked) and the admin-only fee plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { platformFixture } from './fixture.mjs';
import { openDatabase, get, insert } from '../lib/db.mjs';
import { createAccount } from '../lib/auth.mjs';
import { createApiKey } from '../lib/api/keys.mjs';
import { webhookHandler } from '../docs/examples/webhook-receiver.mjs';

const START = Date.parse('2026-10-23T12:00:00Z');
const CAP = { kind: 'cap', gpu_model: 'H100', region: 'US East', gpus: 8, window_start: '2026-11-07T21:00:00Z', window_end: '2026-11-14T21:00:00Z', claim_by: '2026-11-04T21:00:00Z' };
const DAYS = ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'];
const ELSEWHERE = 'http://shop.example';

async function setup(t) {
  const db = openDatabase(':memory:');
  const f = await platformFixture({ computeReconcileMs: 0, webhookWorkerMs: 0, db, webhookOptions: { allowPrivateHosts: true } });
  t.after(() => f.cleanup());
  assert.equal((await f.anonymous.get('/api/offers')).status, 200);
  const at = new Date(START).toISOString();
  insert(db, 'neoclouds', { id: 'nc_alpha', name: 'Alpha Cloud' }, at);
  createAccount(db, { email: 'ops@alpha.example', passwordHash: 'not-a-real-hash', company: 'Alpha Cloud', role: 'provider', neocloudId: 'nc_alpha', at });
  const account = get(db, 'SELECT * FROM accounts WHERE email = ?', 'ops@alpha.example');
  const secret = createApiKey(db, account, { name: 'Server' }, at).secret;
  const publishable = createApiKey(db, account, { name: 'Widget', kind: 'publishable' }, at).secret;
  const call = async (key, method, path, body, headers = {}) => {
    const response = await fetch(f.origin + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  assert.equal((await call(secret, 'PUT', '/v1/rates', { gpu_model: 'H100', region: 'US East', rate_micro: 3_190_000 })).status, 200);
  assert.equal((await call(secret, 'PUT', '/v1/capacity', { gpu_model: 'H100', region: 'US East', days: DAYS.map(day => ({ day, reservable: 64 })) })).status, 200);
  return { f, db, secret, publishable, call };
}

test('the widget files are served for other origins to load, with no dependencies and one global', async t => {
  const s = await setup(t);
  for (const [path, type] of [['/widget/lock-rate.js', 'text/javascript'], ['/widget/lock-rate.css', 'text/css']]) {
    const response = await fetch(s.f.origin + path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get('content-type').startsWith(type));
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin');
  }
  const source = await (await fetch(`${s.f.origin}/widget/lock-rate.js`)).text();
  assert.ok(!/\bimport\b|\brequire\(/.test(source), 'no dependencies');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), 'text only through textContent');
  assert.deepEqual([...source.matchAll(/window\.(\w+)\s*=/g)].map(m => m[1]), ['DodonaLockRate'], 'one global');
  assert.match(source, /attachShadow\(\{ mode: 'closed' \}\)/);
  assert.match(source, /rel = 'noopener noreferrer'/);
  const css = await (await fetch(`${s.f.origin}/widget/lock-rate.css`)).text();
  assert.match(css, /:host\{all:initial !important/, 'host styles reset so the page cannot reach in');
});

test('CORS is answered only on the quote routes and only for publishable keys', async t => {
  const s = await setup(t);
  const preflight = await fetch(`${s.f.origin}/v1/quotes`, { method: 'OPTIONS', headers: { Origin: ELSEWHERE, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null, 'never with credentials');
  const one = await fetch(`${s.f.origin}/v1/quotes/q_anything`, { method: 'OPTIONS', headers: { Origin: ELSEWHERE } });
  assert.equal(one.headers.get('access-control-allow-methods'), 'GET');
  for (const path of ['/v1/contracts', '/v1/rates', '/v1/usage', '/v1/account', '/v1/exposure']) {
    const refused = await fetch(s.f.origin + path, { method: 'OPTIONS', headers: { Origin: ELSEWHERE } });
    assert.notEqual(refused.status, 204, path);
    assert.equal(refused.headers.get('access-control-allow-origin'), null, path);
  }

  const fromPage = await s.call(s.publishable, 'POST', '/v1/quotes', CAP, { Origin: ELSEWHERE });
  assert.equal(fromPage.status, 201);
  assert.equal(fromPage.headers.get('access-control-allow-origin'), '*');
  const read = await s.call(s.publishable, 'GET', `/v1/quotes/${fromPage.data.id}`, undefined, { Origin: ELSEWHERE });
  assert.equal(read.headers.get('access-control-allow-origin'), '*');
  const leaked = await s.call(s.secret, 'POST', '/v1/quotes', CAP, { Origin: ELSEWHERE, 'Idempotency-Key': 'leaked' });
  assert.deepEqual([leaked.status, leaked.data.error.code], [403, 'SECRET_KEY_IN_BROWSER']);
  const server = await s.call(s.secret, 'POST', '/v1/quotes', CAP, { 'Idempotency-Key': 'server' });
  assert.equal(server.status, 201);
  assert.equal(server.headers.get('access-control-allow-origin'), null, 'no CORS headers for a secret key');
  const contracts = await s.call(s.secret, 'GET', '/v1/contracts', undefined, { Origin: ELSEWHERE });
  assert.equal(contracts.status, 200);
  assert.equal(contracts.headers.get('access-control-allow-origin'), null, 'the rest of /v1 sends no CORS headers');
  const pkElsewhere = await s.call(s.publishable, 'GET', '/v1/contracts', undefined, { Origin: ELSEWHERE });
  assert.equal(pkElsewhere.status, 403);
  assert.equal(pkElsewhere.headers.get('access-control-allow-origin'), null);
});

test('the hosted booking page cannot be framed, books for a signed-in buyer and sends contract.booked', async t => {
  const s = await setup(t);
  const page = await fetch(`${s.f.origin}/book?quote=x`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.ok(!(await page.text()).includes('<!-- COPY:'), 'the terms are filled from the site copy');
  assert.equal((await fetch(`${s.f.origin}/book.js`)).status, 200);

  const events = [];
  let handle = (request, response) => { response.writeHead(503); response.end(); };
  const receiver = createServer((request, response) => handle(request, response));
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { receiver.closeAllConnections(); receiver.close(resolve); }));
  const hook = await s.call(s.secret, 'POST', '/v1/webhook_endpoints', { url: `http://127.0.0.1:${receiver.address().port}/hooks` }, { 'Idempotency-Key': 'hook' });
  handle = webhookHandler({ secret: hook.data.secret, now: () => START, onEvent: event => events.push(event) });

  const quote = (await s.call(s.publishable, 'POST', '/v1/quotes', CAP)).data;
  const shown = await s.f.anonymous.get(`/api/offers/quote/${quote.id}`);
  assert.equal(shown.status, 200);
  assert.deepEqual([shown.data.signedIn, shown.data.canBook, shown.data.booked, shown.data.supplier.name], [false, false, false, 'Alpha Cloud']);
  assert.equal(shown.data.quote.fee.total_micro, quote.fee.total_micro);
  assert.equal((await s.f.anonymous.post(`/api/offers/quote/${quote.id}/book`)).status, 401);

  const buyer = await s.f.as('demo@dodona.markets');
  const made = await buyer.post(`/api/offers/quote/${quote.id}/book`);
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.deepEqual([made.data.contract.status, made.data.contract.supplier_id, made.data.contract.fee_total_micro], ['booked', 'nc_alpha', quote.fee.total_micro]);
  const again = await buyer.post(`/api/offers/quote/${quote.id}/book`);
  assert.deepEqual([again.status, again.data.contract.id], [200, made.data.contract.id], 'booking twice returns the same contract');
  const lender = await s.f.as('credit@meridian.example');
  assert.equal((await lender.post(`/api/offers/quote/${quote.id}/book`)).status, 409, 'another account cannot book it');
  assert.equal((await lender.get(`/api/offers/quote/${quote.id}`)).data.contract, null, 'nor see the contract');
  assert.equal((await buyer.post(`/api/offers/quote/${quote.id}/book`, undefined, { Origin: ELSEWHERE })).status, 403, 'the platform origin check applies');

  for (let i = 0; i < 50 && !events.some(e => e.type === 'contract.booked'); i++) await new Promise(resolve => setTimeout(resolve, 20));
  const delivered = events.find(e => e.type === 'contract.booked');
  assert.ok(delivered, 'the supplier received contract.booked, verified by the sample receiver');
  assert.equal(delivered.data.contract.id, made.data.contract.id);
  assert.equal((await s.f.anonymous.get('/api/offers/quote/q_missing')).status, 404);
});

test('a public signed-out quote, with no supplier key behind it, cannot be booked on the hosted page', async t => {
  const s = await setup(t);
  const publicQuote = await s.f.anonymous.get('/api/quote?gpu=H100&count=8&start=2026-11-07T21:00:00Z&end=2026-11-14T21:00:00Z&type=call&strike=3.50&region=US%20East');
  assert.equal(publicQuote.status, 200, JSON.stringify(publicQuote.data));
  const id = publicQuote.data.quoteId ?? publicQuote.data.quote?.id ?? publicQuote.data.id;
  assert.ok(id, JSON.stringify(publicQuote.data).slice(0, 300));
  assert.equal((await s.f.anonymous.get(`/api/offers/quote/${id}`)).status, 404);
});

test('only an admin sets a supplier’s fee plan, and the next booking uses it', async t => {
  const s = await setup(t);
  const buyer = await s.f.as('demo@dodona.markets');
  assert.equal((await buyer.post('/api/admin/fee-plans/nc_alpha', { plan: 'bps_notional', bps: 50 })).status, 403);
  const provider = await s.f.as('ops@northwind.example');
  assert.equal((await provider.post('/api/admin/fee-plans/nc_northwind', { plan: 'bps_notional', bps: 0 })).status, 403);
  const admin = await s.f.as('admin@dodona.markets');
  assert.equal((await admin.post('/api/admin/fee-plans/nc_missing', { plan: 'take_rate' })).status, 404);
  assert.equal((await admin.post('/api/admin/fee-plans/nc_alpha', { plan: 'bps_notional', bps: 20_000 })).status, 400);
  const set = await admin.post('/api/admin/fee-plans/nc_alpha', { plan: 'bps_notional', bps: 50 });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.deepEqual(set.data.feePlan, { supplierId: 'nc_alpha', plan: 'bps_notional', bps: 50 });
  assert.ok((await admin.get('/api/admin/fee-plans')).data.feePlans.some(p => p.supplierId === 'nc_alpha' && p.plan === 'bps_notional'));
  const quote = (await s.call(s.secret, 'POST', '/v1/quotes', CAP, { 'Idempotency-Key': 'q' })).data;
  const buyerId = get(s.db, 'SELECT id FROM accounts WHERE email = ?', 'demo@dodona.markets').id;
  const contract = await s.call(s.secret, 'POST', '/v1/contracts', { quote_id: quote.id, buyer_account_id: buyerId }, { 'Idempotency-Key': 'c' });
  assert.equal(contract.status, 201, JSON.stringify(contract.data));
  assert.deepEqual(contract.data.fee_plan, { plan: 'bps_notional', bps: 50 });
  const notional = contract.data.cap_rate_micro * contract.data.quantity_gpu_hours;
  assert.equal(contract.data.platform_fee_micro, Math.min(Math.round(notional * 50 / 10_000), contract.data.fee_total_micro), 'Dodona’s share is 50 bps of the cap notional');
});
