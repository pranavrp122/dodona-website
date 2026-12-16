import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fixture } from './fixture.mjs';
import * as view from '../provider-view.js';

const PAGES = ['/provider', '/docs/neocloud-api'];
const ASSETS = [['/provider.js', 'text/javascript'], ['/provider-view.js', 'text/javascript'], ['/provider.css', 'text/css']];
const BANNED = /\b(buyback|buy-back|book-out|cash settlement|sell back|rating|offshore)\b/i;
// the old confirm-or-decline flow and index valuation are gone from the portal
const REMOVED = /auto-confirm|confirm or decline|window average|expected average|floors bought/i;

const contract = (over = {}) => ({
  id: 'ct_1', orderRef: 'DOD-AAA111', kind: 'cap', status: 'booked', buyer: 'Sample Labs', gpu: 'H100', region: 'US East', gpus: 16, claimedGpus: 0,
  claimIncrementGpus: 8, start: '2026-11-02T00:00:00.000Z', end: '2026-11-09T00:00:00.000Z', claimBy: '2026-11-01T00:00:00.000Z', capRate: 3.5, fixedRate: null,
  referenceType: 'supplier_posted', feeTotal: 500, supplierFee: 425, deposit: 0, feeHeld: 393.75, feeReleased: 106.25, advanceFraction: 0.25, statement: null, ...over,
});

test('the provider portal and the neocloud guide are served with no inline script, style or handler', async t => {
  const f = await fixture({ platform: true });
  t.after(() => f.cleanup());
  for (const path of PAGES) {
    const response = await fetch(f.origin + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
    const html = await response.text();
    assert.ok(html.split('<script').slice(1).every(tag => tag.split('>')[0].includes(' src=')), `${path}: no inline scripts`);
    assert.doesNotMatch(html, /\son[a-z]+="|\sstyle="/, `${path}: no handlers or style attributes`);
    assert.doesNotMatch(html.replace(/<[^>]+>/g, ' '), BANNED, `${path}: wording`);
    assert.ok(html.includes('Demo'), `${path}: demo banner`);
  }
  for (const [path, type] of ASSETS) {
    const response = await fetch(f.origin + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), new RegExp(type));
  }
});

test('the portal ships the gate, the console shell and every screen, with capacity, exposure, fees and the advance tier', async t => {
  const f = await fixture({ platform: true });
  t.after(() => f.cleanup());
  const html = await (await fetch(f.origin + '/provider')).text();
  assert.ok(html.includes('id="p-gate"') && html.includes('Sign in as a provider'));
  assert.ok(html.includes('class="c-top"') && html.includes('class="d-rail"') && html.includes('/dashboard.css'));
  for (const screen of view.SCREENS) assert.ok(html.includes(`data-screens="${screen}"`), screen);
  for (const id of ['i-key', 'i-webhook', 'i-layout-dashboard', 'i-gauge']) assert.ok(html.includes(`id="${id}"`), id);
  for (const id of ['p-capacity', 'p-fees', 'p-tier', 'p-exposure', 'p-tiers']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!html.includes('id="p-auto"') && !html.includes('data-act="confirm"'), 'no confirm, decline or auto-confirm');
  // The demo clock and account chip come from the shared console shell, as on the buyer pages.
  assert.ok(html.includes('id="p-clock"') && html.includes('id="p-acct"') && html.includes('href="/platform.css"'));
});

test('the guide describes the /v1 endpoints, keys, signed webhooks and every event type, and settlement on the posted rate', async t => {
  const f = await fixture({ platform: true });
  t.after(() => f.cleanup());
  const html = await (await fetch(f.origin + '/docs/neocloud-api')).text();
  const { CONTRACT_ROUTES } = await import('../lib/provider-api/contracts.mjs');
  const { COPY } = await import('../lib/site-copy.mjs');
  for (const type of ['quote.created', 'contract.booked', 'contract.claimed', 'contract.cancelled', 'contract.lapsed', 'contract.transferred', 'delivery.started', 'delivery.failed',
    'usage.recorded', 'contract.settled', 'payout.released']) assert.ok(html.includes(type), type);
  for (const route of CONTRACT_ROUTES) assert.ok(html.includes(route.path.replace('/v1/contracts/{id}', '')) || html.includes(route.path), route.path);
  for (const words of ['sk_test_', 'pk_test_', 'Dodona-Signature', 'HMAC-SHA256', 'Idempotency-Key']) assert.ok(html.includes(words), words);
  assert.ok(html.includes(COPY.settlement), 'the shared settlement sentence');
  assert.ok(!/window average|one webhook|one api key/i.test(html), 'no window-average settlement and no planned single key');
  assert.ok(html.includes('Money moves through the escrow agent (simulated). Dodona never holds funds.'), 'the sample banner stays');
});

test('platform pages answer 404 when the demo platform is off', async t => {
  const f = await fixture({ platform: false });
  t.after(() => f.cleanup());
  for (const [path] of [...PAGES.map(p => [p]), ...ASSETS]) assert.equal((await fetch(f.origin + path)).status, 404, path);
  assert.equal((await fetch(f.origin + '/')).status, 200, 'the public site stays up');
});

test('only provider accounts get the portal; everyone else gets the sign-in-as-provider page', () => {
  assert.equal(view.gateFor({ role: 'provider' }), 'portal');
  for (const role of ['buyer', 'lender', 'admin']) assert.equal(view.gateFor({ role }), 'signin', role);
  assert.equal(view.gateFor(null), 'signin');
});

test('the event log escapes types, refs and JSON payloads, and names the contract when there is no order', () => {
  const html = view.eventRows({ events: [{
    id: 'e1', orderRef: '<img src=x onerror=alert(1)>', direction: 'dodona_to_neocloud', type: '<script>alert(1)</script>',
    payload: { note: '</code></pre><script>alert(2)</script>', nested: { a: '"quoted" & <b>' } }, httpStatus: 200, at: '2026-11-02T14:00:00.000Z',
  }] });
  assert.doesNotMatch(html, /<script>|<img|<b>/);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;alert(2)'));
  assert.ok(html.includes('\\&quot;quoted\\&quot; &amp; &lt;b&gt;'));
  assert.ok(html.includes('<details>') && html.includes('HTTP 200'));
  const bare = view.eventRows([{ orderRef: null, direction: 'dodona_to_neocloud', type: 'contract.booked', payload: { contract: { id: 'ct_abc' } }, httpStatus: 200, at: '2026-11-02T14:00:00.000Z' }]);
  assert.ok(bare.includes('<span class="p-ev-ref">ct_abc</span>'));
});

test('contract, exposure and payout rows escape buyer-controlled text', () => {
  const evil = '<svg onload=alert(1)>';
  const orders = view.bucketOrders({ booked: [contract({ orderRef: evil, region: evil, buyer: evil })], active: [], settled: [], closed: [] });
  assert.equal(orders.booked.length, 1);
  const html = view.bookedRows(orders.booked) + view.contractRows(orders.booked) + view.payoutRows([{ orderRef: evil, what: evil, amount: 1, paidAt: '2026-11-01T00:00:00Z' }])
    + view.exposureRows([{ day: evil, reservedGpus: 8, claimedGpus: 0, cappedNotional: 1, feeHeld: 1, feeReleased: 1, contracts: 1 }]);
  assert.doesNotMatch(html, /<svg onload/);
});

test('contracts are bucketed into booked, claimed or delivering, and closed', () => {
  const data = {
    booked: [contract({ id: 'a' })], active: [contract({ id: 'b', status: 'claimed' }), contract({ id: 'c', status: 'delivering' })],
    settled: [contract({ id: 'd', status: 'settled' })], closed: [contract({ id: 'e', status: 'lapsed' }), contract({ id: 'f', status: 'cancelled' })],
  };
  const { booked, active, closed } = view.bucketOrders(data);
  assert.deepEqual([booked.map(c => c.id), active.map(c => c.id), closed.map(c => c.id)], [['a'], ['b', 'c'], ['d', 'e', 'f']]);
  const fixed = view.normalizeContract(contract({ kind: 'fixed', capRate: null, fixedRate: 3.29, deposit: 442.18 }));
  assert.equal(fixed.kind, 'fixed');
  assert.equal(fixed.rate, 3.29);
  assert.match(view.contractRows([fixed]), /\$442\.18<span class="d-sub">deposit/);
});

test('the overview shows the fee held against released, the advance tier and income from the ledger', () => {
  const o = view.normalizeOverview({
    capacity: [{ gpu: 'H100', region: 'US East', total: 1024, reserved: 16, free: 1008 }],
    advanceTier: { cleanDeliveries: 1, fraction: 0.25, next: { at: 3, fraction: 0.5 }, tiers: [{ min_clean_deliveries: 0, fraction: 0.25 }, { min_clean_deliveries: 3, fraction: 0.5 }] },
    fees: { held: 1131.55, released: 576.73 },
    income: { thisMonth: { advances: 283.7, releasedAtSettlement: 2112.09, depositsForfeited: 0 }, toDate: { advances: 283.7, releasedAtSettlement: 2112.09, depositsForfeited: 0 } },
    nextDeliveries: [contract()], awaitingClaim: 1,
  });
  const fees = view.feeSplit(o.fees);
  assert.ok(fees.includes('$576.73') && fees.includes('$1,131.55') && fees.includes('data-w="34"'));
  const tier = view.advanceTierHtml(o.advanceTier);
  assert.ok(tier.includes('25%') && tier.includes('1 clean delivery') && tier.includes('2 more clean deliveries move you to 50%'));
  assert.ok(view.advanceTierHtml({ ...o.advanceTier, next: null }).includes('top tier'));
  const income = view.incomeList(o.income);
  assert.ok(income.includes('Advances at booking') && income.includes('$2,395.79'));
  assert.match(view.deliveryList(o.nextDeliveries), /up to 16 × H100 for Sample Labs/);
  assert.equal((view.tierRows(o.advanceTier.tiers).match(/<tr>/g) || []).length, 2);
});

test('exposure lists only days with something reserved, and statements read from the contract statement', () => {
  const days = view.normalizeExposure({ days: [
    { day: '2026-10-23', reservedGpus: 16, claimedGpus: 16, cappedNotional: 1305.6, feeHeld: 588.29, feeReleased: 39.43, contracts: 2 },
    { day: '2026-10-29', reservedGpus: 0, claimedGpus: 0, cappedNotional: 0, feeHeld: 0, feeReleased: 0, contracts: 0 },
  ] });
  const html = view.exposureRows(days);
  assert.equal((html.match(/<tr>/g) || []).length, 1);
  assert.ok(html.includes('$1,305.60') && html.includes('$588.29'));
  assert.match(view.exposureRows([]), /Nothing is reserved/);
  const settled = view.normalizeContract(contract({ status: 'settled', statement: { billed: 1837.44, deliveredGpuHours: 576, claimedGpuHours: 576, supplierPaid: 2038.67, feeRefund: 0, makeWhole: 0, receivable: 0, failed: false } }));
  const lapsed = view.normalizeContract(contract({ status: 'lapsed', feeReleased: 97.9 }));
  const rows = view.settlementRows([settled, lapsed]);
  assert.ok(rows.includes('$1,837.44') && rows.includes('$2,038.67') && rows.includes('$97.90') && rows.includes('nothing claimed'));
});

test('the statement CSV keeps formulas inert and quotes commas', () => {
  const csv = view.statementCsv([view.normalizeContract(contract({ orderRef: '=HYPERLINK("x")', status: 'settled', statement: { billed: -12.5, deliveredGpuHours: 1, claimedGpuHours: 1, supplierPaid: 1, feeRefund: 0, makeWhole: 0, receivable: 0 } }))],
    { payouts: [{ orderRef: 'A,B', what: 'Advance released to the supplier', amount: 10, paidAt: '2026-10-13T12:00:00Z' }] });
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(csv.includes(',-12.5,'));
  assert.ok(csv.includes('"A,B"'));
});

test('portal source files avoid banned wording and the removed confirm and index flows', async () => {
  for (const file of ['provider.html', 'provider.js', 'provider-view.js', 'neocloud-api.html']) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text.replace(/<symbol[^]*?<\/symbol>/g, ''), BANNED, file);
  }
  for (const file of ['provider.html', 'provider.js', 'provider-view.js']) {
    assert.doesNotMatch(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'), REMOVED, file);
  }
});

test('real accounts: the Northwind login opens the portal, the seeded buyer and a signed-out visitor get the gate', async t => {
  const { platformFixture } = await import('./fixture.mjs');
  const f = await platformFixture();
  t.after(() => f.cleanup());
  const provider = (await (await f.as('ops@northwind.example')).get('/api/account')).data.account;
  assert.equal(view.gateFor(provider), 'portal');
  assert.match(provider.neocloud.name, /Northwind/);
  assert.equal(provider.home, '/provider');
  const buyer = (await (await f.as('demo@dodona.markets')).get('/api/account')).data.account;
  assert.equal(view.gateFor(buyer), 'signin');
  assert.equal((await f.anonymous.get('/api/account')).status, 401);
  assert.equal((await f.anonymous.get('/provider')).status, 200, 'the page itself is public; the script shows the gate');
});

test('real provider API: contracts, exposure, overview and settings normalise for the portal', async t => {
  const { platformFixture } = await import('./fixture.mjs');
  const f = await platformFixture();
  t.after(() => f.cleanup());
  const nw = await f.as('ops@northwind.example');
  const orders = view.bucketOrders((await nw.get('/api/provider/orders')).data);
  const all = [...orders.booked, ...orders.active, ...orders.closed];
  assert.ok(all.length > 0 && all.every(c => c.ref && c.buyer === 'Sample Labs'), 'buyer company comes through');
  assert.ok(orders.booked.every(c => c.status === 'booked' && c.claimBy), 'booked contracts carry their claim-by');
  const contracts = view.normalizeContracts((await nw.get('/api/provider/contracts')).data);
  assert.ok(contracts.length > 0 && contracts.every(c => ['cap', 'fixed'].includes(c.kind) && c.rate > 0));
  const overview = view.normalizeOverview((await nw.get('/api/provider/overview')).data);
  assert.ok(overview.fees.held > 0 && overview.fees.released > 0);
  assert.ok(overview.advanceTier.fraction > 0 && overview.advanceTier.tiers.length >= 2);
  const exposure = view.normalizeExposure((await nw.get('/api/provider/exposure')).data);
  assert.ok(exposure.some(d => d.reservedGpus > 0 && d.cappedNotional > 0));
  const payouts = (await nw.get('/api/provider/payouts')).data.payouts;
  assert.ok(payouts.length && payouts.every(p => p.what && p.amount > 0), 'payouts are ledger releases with their words');
  const settings = view.normalizeSettings((await nw.get('/api/provider/settings')).data);
  assert.equal(typeof settings.webhookUrl, 'string');
  assert.equal((await nw.post('/api/provider/settings', { webhookUrl: 'http://ops.example/hook' })).status, 400, 'http webhook refused');
  assert.equal((await nw.post('/api/provider/settings', { webhookUrl: 'https://ops.example/hook' })).status, 200);
  assert.equal((await (await f.as('demo@dodona.markets')).get('/api/provider/orders')).status, 403);
});
