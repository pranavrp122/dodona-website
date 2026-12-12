// The console book on contracts: model value from the engine on the supplier's posted rate, the posted-rate what-if,
// the lender book from contracts, and the dashboard page and API with no index, no buyback and no window average.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openDatabase, get, all } from '../lib/db.mjs';
import { seedPlatform } from '../lib/seed.mjs';
import { orderPositions } from '../lib/orders.mjs';
import { providerContract } from '../lib/provider.mjs';
import { publishRate, rateAt } from '../lib/rates/feed.mjs';
import { resolveParams } from '../lib/rates/params-store.mjs';
import { engineInput, runEngine } from '../lib/booking/quote-terms.mjs';
import { FEE_RATES } from '../lib/booking/config.mjs';
import { getPortfolio, MODEL_VALUE_LABEL } from '../lib/portfolio.mjs';
import { savingToDate } from '../lib/model-value.mjs';
import samples from '../data/sample-portfolio.json' with { type: 'json' };
import {
  rateOutcome, billedAt, payoffAt, providerScenarios, collar, FOOTER_LINE, VALUE_LABEL,
  coverage, savingsToDate, upcomingEvents, billingMonths, statusText, positionActions, PLANNED_GPUS,
} from '../dashboard-view.js';
import { platformFixture } from './fixture.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const BANNED = /buyback|window average|window-average|index-mark|ornn/i;
const close6 = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} vs ${expected}`);
const HOUR_MS = 3600 * 1000;

function seeded() {
  const db = openDatabase(':memory:');
  seedPlatform(db, { nowMs: NOW });
  const buyer = get(db, "SELECT * FROM accounts WHERE seed_key = 'demo-buyer'");
  const clock = Date.parse(buyer.demo_now);
  const book = (at = clock) => getPortfolio({ db, now: at, positions: orderPositions(db, buyer.id) });
  return { db, buyer, clock, book };
}

test('Sample Labs holds six contracts in a spread of states, each marked on the posted rate', () => {
  const { book } = seeded();
  const p = book();
  assert.deepEqual(p.positions.map(x => x.orderStatus), ['settled', 'lapsed', 'delivering', 'delivering', 'claimed', 'booked']);
  assert.deepEqual(p.positions.map(x => x.phase), ['used', 'used', 'window', 'window', 'upcoming', 'upcoming']);
  assert.equal(p.methodVersion, 'capstrip-ou-jump-v1');
  assert.equal(p.valueLabel, MODEL_VALUE_LABEL);
  assert.equal(MODEL_VALUE_LABEL, 'Model value (indicative, not a bid)');
  assert.equal(VALUE_LABEL, MODEL_VALUE_LABEL);
  for (const x of p.positions) {
    assert.equal(x.valuation.postedRate, 3.19, x.id);
    assert.ok(!('spot' in x.valuation) && !('windowAverage' in x.valuation) && !('basis' in x.valuation), x.id);
  }
  assert.doesNotMatch(JSON.stringify(p), BANNED);
});

test('model value is the engine option leg at the account clock times the GPU-hours left', () => {
  const { db, clock, book } = seeded();
  const p = book();
  const booked = p.positions.find(x => x.orderStatus === 'booked');
  const c = booked.contract;
  const key = { supplierId: c.supplierId, gpuModel: c.gpuModel, region: c.region };
  // an independent pricing of the same cap through the ordinary booking path (the window is still ahead)
  const input = engineInput({ kind: 'cap', gpus: c.gpus, windowStart: c.windowStart, windowEnd: c.windowEnd, claimBy: c.claimBy, capRate: c.capRate, claimIncrementGpus: 1 },
    { asOf: clock, rateMicro: rateAt(db, key, clock).rateMicro }, resolveParams(db, { ...key, at: clock }));
  const out = runEngine('cap', input);
  const hours = c.gpus * (Date.parse(c.windowEnd) - Date.parse(c.windowStart)) / HOUR_MS;
  close6(booked.valuation.optionLegPerGpuHour, out.option_leg, 'option leg');
  close6(booked.valuation.remainingHours, hours, 'GPU-hours left');
  close6(booked.valuation.modelValue, out.option_leg * hours, 'model value');
  assert.equal(booked.valuation.modelId, out.model_id);
  assert.equal(booked.valuation.paramsVersion, out.params_version);

  const delivering = p.positions.find(x => x.kind === 'call' && x.orderStatus === 'delivering');
  close6(delivering.valuation.remainingHours, delivering.contract.claimedGpus * (Date.parse(delivering.end) - clock) / HOUR_MS, 'only the remaining window is priced');
  assert.ok(delivering.valuation.modelValue > 0 && delivering.valuation.modelValue < booked.valuation.modelValue);

  const fixed = p.positions.find(x => x.kind === 'lock');
  assert.equal(fixed.valuation.modelValue, null, 'a fixed price holds no option');
  close6(fixed.valuation.centsOnDollar, 3.19 / fixed.pricePerGpuHour * 100, 'fixed price against the posted rate');
  for (const used of p.positions.filter(x => x.phase === 'used')) assert.equal(used.valuation.remainingHours, 0, used.id);

  const caps = p.positions.filter(x => x.kind === 'call' && x.phase !== 'used');
  close6(p.kpis.netValue, caps.reduce((s, x) => s + x.valuation.modelValue, 0), 'headline is the sum over open caps');
  close6(p.history.at(-1).value, p.kpis.netValue, 'the chart ends on the headline');
  assert.equal(p.history.at(-1).date, p.asOf);
  close6(p.kpis.feesPaid, p.positions.filter(x => x.kind === 'call').reduce((s, x) => s + x.contract.feeTotal, 0), 'fees paid from the contracts');
  assert.equal(p.kpis.nextDeadline.positionId, booked.id);
  assert.equal(p.kpis.nextDeadline.date, c.claimBy);
});

test('model value moves with the supplier’s posted rate, and so do the billed rate and the alerts', () => {
  const { db, clock, book } = seeded();
  const before = book().positions.find(x => x.orderStatus === 'booked');
  const at = new Date(clock + 60 * 1000).toISOString();
  publishRate(db, { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East', rateMicro: 4_000_000, effectiveAt: at }, at);
  const after = book(clock + 2 * 60 * 1000);
  const cap = after.positions.find(x => x.id === before.id);
  assert.equal(cap.valuation.postedRate, 4);
  assert.ok(cap.valuation.modelValue > before.valuation.modelValue * 5, 'deep in the money now');
  assert.equal(cap.valuation.billedRate, cap.pricePerGpuHour, 'billed at the cap above it');
  close6(cap.valuation.savingPerGpuHour, 4 - cap.pricePerGpuHour, 'saving against no cap');
  assert.ok(after.alerts.some(a => a.kind === 'Rate move' && /up 25\.4% this week/.test(a.text)));
  assert.ok(after.alerts.some(a => a.id === `cap-${cap.id}` && a.severity === 'gain'));
});

test('a used position carries what its delivered hours saved, each hour at that hour’s posted rate', () => {
  const { db, clock, book } = seeded();
  const p = book();
  const settled = p.positions.find(x => x.orderStatus === 'settled');
  close6(settled.used.saving, savingToDate(db, settled.contract.id, settled.contract, clock), 'saving from usage records');
  assert.equal(settled.used.saving, 0, 'the posted rate stayed below the cap, so the cap saved nothing');
  assert.equal(statusText(settled, p.asOf).text, 'Settled · saved about $0');
  assert.equal(statusText(p.positions.find(x => x.orderStatus === 'lapsed'), p.asOf).text, 'Lapsed · not claimed');
  const fixed = p.positions.find(x => x.kind === 'lock');
  assert.ok(fixed.valuation.savingToDate < 0, 'a fixed price above the posted rate costs more on delivered hours');
});

test('the posted-rate what-if bills min(cap, rate), the cap for a fixed strike and the fixed rate for a fixed price', () => {
  const position = (kind, referenceType = 'supplier_posted') => ({ kind, pricePerGpuHour: 3, valuation: { remainingHours: 100, referenceType } });
  assert.equal(billedAt(position('call'), 2.5), 2.5);
  assert.equal(billedAt(position('call'), 3.6), 3);
  assert.equal(billedAt(position('call', 'fixed_strike'), 2.5), 3, 'a fixed strike bills the cap at any rate');
  assert.equal(billedAt(position('lock'), 4), 3);
  assert.deepEqual(rateOutcome(position('call'), 3.5), { rate: 3.5, hours: 100, billed: 3, bill: 300, uncapped: 350, saving: 50 });
  assert.equal(rateOutcome(position('call'), 2).saving, 0, 'no saving below the cap');
  close6(rateOutcome(position('call', 'fixed_strike'), 2.5).saving, -50, 'fixed strike below the cap');
  close6(rateOutcome(position('lock'), 2.5).saving, -50, 'fixed price below its rate');
  const terms = { strike: 3, hours: 100, premiumPaid: 20 };
  assert.deepEqual(payoffAt('call', 3.5, terms), { payoff: 50, net: 30 });
  assert.deepEqual(payoffAt('lock', 2.5, terms), { payoff: -50, net: -50 });
});

test('the lender book splits fee income and GPU-hours into held and released, from the contracts table', () => {
  const { db, clock } = seeded();
  const lender = getPortfolio({ db, now: clock, positions: [], facilities: samples.facilities });
  const facility = lender.fleets.find(f => f.gpu === 'H100');
  const rows = all(db, "SELECT * FROM contracts WHERE supplier_id = 'nc_northwind' AND gpu_model = 'H100'");
  const open = rows.filter(c => ['booked', 'claimed', 'delivering', 'delivery_failed'].includes(c.status));
  assert.equal(facility.book.contracts, rows.length);
  close6(facility.book.feeHeld, open.reduce((s, c) => s + Math.round(c.escrow_held_micro / 1e4) / 100, 0), 'fee held is the escrow on open contracts');
  close6(facility.book.feeReleased, rows.reduce((s, c) => s + providerContract(db, c).feeReleased, 0), 'fee released as the provider view counts it');
  assert.ok(facility.book.feeHeld > 0 && facility.book.feeReleased > 0);
  assert.ok(facility.book.gpuHoursHeld > 0 && facility.book.gpuHoursReleased > 0);
  close6(lender.lender.feeHeld, lender.fleets.reduce((s, f) => s + f.book.feeHeld, 0), 'totals');
  assert.equal(lender.lender.loanBalance, samples.facilities.reduce((s, f) => s + f.loanBalance, 0));
  assert.equal(facility.supplier, 'Northwind Compute');
  for (const f of lender.fleets) assert.ok(!('mark' in f), 'no index fleet mark');
  assert.doesNotMatch(JSON.stringify(lender.fleets), /ltv|fleetValue|ornn/i);
  assert.equal(lender.feeRates.resale_fee_rate, FEE_RATES.resale_fee_rate);
});

test('provider scenarios and the floor collar arithmetic run on the posted rate', () => {
  const rows = providerScenarios({ rate: 2.8, strike: 3.1, premium: 0.1, gpuHours: 1000 });
  assert.deepEqual(rows.map(r => r.name), ['Quiet', 'Moderate', 'Spike']);
  close6(rows[0].market, 2.8 * 0.8 * 0.5 * 1000, 'quiet market');
  close6(rows[0].withCap, rows[0].market + 100, 'quiet with cap');
  close6(rows[2].withCap, 3.1 * 1000 + 100, 'spike with cap');
  const c = collar({ floor: 2.5, putPremium: 0.2, callPremium: 0.15, gpuHours: 1000, units: 10 });
  close6(c.netPerHour, 0.05, 'net per hour');
  close6(c.protectedPerMonth, 2.5 * 10 * 720, 'protected per month');
  const { db, clock } = seeded();
  const p = getPortfolio({ db, now: clock });
  assert.equal(p.provider.postedRate, 3.19);
  assert.equal(p.provider.supplierId, 'nc_northwind');
  assert.ok(!('index' in p.provider) && !('vol' in p.provider));
});

test('the market view carries each supplier’s posted-rate history and the forward curve in use', () => {
  const { book } = seeded();
  const p = book();
  assert.equal(p.market.length, 1, 'Sample Labs and the sample provider share one market');
  const [m] = p.market;
  assert.deepEqual([m.supplierId, m.gpuModel, m.region, m.supplier], ['nc_northwind', 'H100', 'US East', 'Northwind Compute']);
  assert.ok(m.history.length >= 2 && m.history.every(h => h.rate === 3.19 && typeof h.at === 'string'));
  assert.equal(m.forward.type, 'flat');
  assert.deepEqual(m.forward.points.map(f => f.daysAhead), [0, 7, 14, 30, 60, 90]);
  assert.ok(m.forward.points.every(f => f.rate === 3.19));
});

test('console panels: coverage, savings, upcoming dates and billing come from the contracts', () => {
  const { book } = seeded();
  const p = book();
  const c30 = coverage(p.positions, p.asOf, 30);
  close6(c30.planned, PLANNED_GPUS * 30 * 24, 'planned hours');
  assert.ok(c30.fixed > 0 && c30.capped > 0);
  const savings = savingsToDate(p.positions);
  assert.deepEqual(savings.rows.map(r => r.id).sort(), p.positions.filter(x => x.phase !== 'upcoming').map(x => x.id).sort());
  const events = upcomingEvents(p.positions, p.asOf);
  const booked = p.positions.find(x => x.orderStatus === 'booked');
  assert.ok(events.some(e => e.id === booked.id && e.text.startsWith('Claim-by deadline') && e.at === booked.contract.claimBy));
  assert.ok(!events.some(e => /Exercise/.test(e.text)));
  const invoices = billingMonths(p.positions, p.asOf);
  close6(invoices.reduce((s, i) => s + i.fees, 0), p.kpis.feesPaid, 'fees by month');
  close6(invoices.reduce((s, i) => s + i.platformFee, 0), p.positions.filter(x => x.kind === 'call').reduce((s, x) => s + x.contract.platformFee, 0), 'Dodona share from the contracts');
  for (const x of p.positions) assert.deepEqual(positionActions(x).map(a => a.act), ['view', 'order'], 'no exercise, listing, bid or resale action');
});

test('GET /api/portfolio needs a session and returns the book with no index, no buyback and no window average', async t => {
  const f = await platformFixture({ start: '2026-12-12T12:00:00Z' });
  t.after(() => f.cleanup());
  const signedOut = await f.anonymous.get('/api/portfolio');
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.data.error.code, 'signed_out');
  const buyer = await f.as('demo@dodona.markets');
  const { status, headers, data } = await buyer.get('/api/portfolio?bookings=ignored');
  assert.equal(status, 200);
  assert.equal(headers.get('cache-control'), 'no-store');
  for (const key of ['asOf', 'prices', 'account', 'kpis', 'positions', 'history', 'alerts', 'fleets', 'provider', 'market', 'feeRates', 'valueLabel']) assert.ok(key in data, key);
  assert.equal(data.prices.source, 'supplier_posted');
  assert.equal(data.positions.length, 6);
  assert.ok(data.positions.every(p => p.contract && typeof p.valuation.postedRate === 'number'));
  assert.ok(!('rejectedBookings' in data));
  assert.doesNotMatch(JSON.stringify(data), BANNED);
  const lender = await f.as('credit@meridian.example');
  const book = (await lender.get('/api/portfolio')).data;
  assert.equal(book.fleets.length, 3);
  assert.ok(book.lender.feeHeld > 0);
  assert.doesNotMatch(JSON.stringify(book), BANNED);
});

test('GET /dashboard renders the signed-in ledger with model value, the footer and banner, and no inline script or style', async t => {
  const f = await platformFixture({ start: '2026-12-12T12:00:00Z' });
  t.after(() => f.cleanup());
  const buyer = await f.as('demo@dodona.markets');
  const { data: html, status } = await buyer.get('/dashboard');
  assert.equal(status, 200);
  const { data: book } = await buyer.get('/api/portfolio');
  for (const p of book.positions) assert.ok(html.includes(`data-row="${p.id}"`), p.id);
  assert.ok(html.includes(FOOTER_LINE));
  assert.ok(html.includes('Demo account · sample data · nothing here is a live price, order or account'));
  assert.ok(html.includes('Model value (indicative, not a bid)'));
  assert.ok(html.includes('<script type="module" src="/dashboard.js"></script>'));
  assert.ok(html.includes('<section id="market-strip" data-implied="true"></section>'));
  assert.ok(html.includes('id="d-rates"') && html.includes('id="d-lender-sum"'));
  assert.ok(html.includes('href="/audit"'));
  assert.ok(html.includes('class="tag d-tag-model"') && html.includes('class="tag d-tag-sample"'));
  assert.doesNotMatch(html, /\son[a-z]+="|\sstyle="/);
  assert.doesNotMatch(html, /<!-- D_[A-Z_]+ -->/);
  assert.doesNotMatch(html, BANNED);
  assert.doesNotMatch(html.toLowerCase(), /book-out|cash settlement|sell back|offshore|rating|dodona value|d-shock/);
  const signedOut = (await f.anonymous.get('/dashboard')).data;
  assert.doesNotMatch(signedOut, /<!-- D_[A-Z_]+ -->/);
  assert.equal((signedOut.match(/<tr data-row=/g) || []).length, 0, 'the sign-in gate shows no book');
});

test('console markup: theme script first, rows are keyboard targets, the sprite covers every icon, no resale actions', async t => {
  const f = await platformFixture({ start: '2026-12-12T12:00:00Z' });
  t.after(() => f.cleanup());
  const buyer = await f.as('demo@dodona.markets');
  const html = (await buyer.get('/dashboard')).data;
  const head = html.slice(0, html.indexOf('</head>'));
  assert.ok(head.indexOf('<script src="/theme.js"></script>') < head.indexOf('<link rel="stylesheet"'));
  for (const tagText of html.match(/<script\b[^>]*>/g)) assert.ok(/\ssrc="\/[^"]+"/.test(tagText) || tagText.includes('application/ld+json'), tagText);
  const rows = html.match(/<tr data-row="[^"]+"[^>]*>/g);
  assert.equal(rows.length, 6);
  for (const row of rows) assert.ok(row.includes('tabindex="0"') && /aria-selected="(true|false)"/.test(row), row);
  const symbols = new Set([...html.matchAll(/<symbol id="i-([a-z-]+)"/g)].map(m => m[1]));
  for (const [, name] of html.matchAll(/href="#i-([a-z-]+)"/g)) assert.ok(symbols.has(name), `page icon ${name}`);
  const scripts = ['dashboard.js', 'dashboard-view.js', 'dashboard-charts.js', 'dashboard-platform.js'];
  const sources = await Promise.all(scripts.map(file => readFile(new URL(`../${file}`, import.meta.url), 'utf8')));
  const joined = sources.join('\n');
  for (const [, name] of joined.matchAll(/icon\('([a-z-]+)'/g)) assert.ok(symbols.has(name), `script icon ${name}`);
  for (const [, name] of joined.matchAll(/icon: '([a-z-]+)'/g)) assert.ok(symbols.has(name), `action icon ${name}`);
  assert.ok(html.includes('class="btn btn-sm btn-primary"'), 'one primary action per row');
  assert.doesNotMatch(html, /data-act="(ex|list|counter|accept)"/);
  assert.doesNotMatch(joined, /RESALE_FEE|RESALE_SPREAD|listHours|acceptBid|counterBid|chooseDelivery|withListing|accept-bid|\/list'|fleetUnderShock/);
  assert.doesNotMatch(joined, /buyback|window average|index-mark|ornn/i);
  assert.match(sources[0], /feeRates\?\.resale_fee_rate/, 'the transfer fee comes from the server’s FEE_RATES');
  const platformJs = sources[3];
  assert.match(platformJs, /m\.fees/);
  assert.match(platformJs, /m\.refunds/);
  assert.doesNotMatch(platformJs, /premiums/i);
});

test('GET /theme.js and the console font are served with the right content types', async t => {
  const f = await platformFixture();
  t.after(() => f.cleanup());
  const theme = await fetch(f.origin + '/theme.js');
  assert.equal(theme.status, 200);
  assert.match(theme.headers.get('content-type'), /^text\/javascript/);
  assert.match(await theme.text(), /dodonaTheme/);
  const font = await fetch(f.origin + '/assets/fonts/open-sans-latin-wght-normal.woff2');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  for (const path of ['/dashboard.js', '/dashboard.css', '/dashboard-view.js', '/dashboard-charts.js', '/dashboard-platform.js']) assert.equal((await fetch(f.origin + path)).status, 200, path);
});
