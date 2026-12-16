import test from 'node:test';
import assert from 'node:assert/strict';
import { createPriceSource, parseIndexHistory, fallbackHistory, GPU_API_NAMES } from '../lib/prices.mjs';
import { createApp } from '../server.mjs';
import { listen, close, platformFixture } from './fixture.mjs';

const quiet = { error() {} };
const ornnBody = price => ({
  success: true,
  gpu_type: 'test',
  data: [
    { timestamp: '2026-10-17T20:00:00.000Z', index_value: price + 0.1 },
    { timestamp: '2026-10-16T20:00:00.000Z', index_value: price },
    { timestamp: 'not a date', index_value: 9 },
  ],
});
const okFetch = calls => async url => {
  calls.push(url);
  return { ok: true, json: async () => ornnBody(2) };
};

test('parses index history into sorted daily pairs and drops bad points', () => {
  assert.deepEqual(parseIndexHistory(ornnBody(2)), [['2026-10-16', 2], ['2026-10-17', 2.1]]);
  assert.throws(() => parseIndexHistory({ success: false, data: [] }));
  assert.throws(() => parseIndexHistory({ success: true, data: [{ timestamp: '2026-10-16T00:00:00Z', index_value: 2 }] }));
});

test('live fetch uses the encoded Ornn names and caches for an hour', async () => {
  const calls = [];
  let time = 0;
  const source = createPriceSource({ fetchImpl: okFetch(calls), now: () => time, logger: quiet });
  const first = await source();
  assert.equal(first.live, true);
  assert.equal(first.source, 'ornn');
  assert.equal(first.asOf, '2026-10-17');
  assert.deepEqual(Object.keys(first.data), Object.keys(GPU_API_NAMES));
  assert.ok(calls.includes('https://api.ornnai.com/api/gpu/H100%20SXM/index-history'));
  assert.ok(calls.includes('https://api.ornnai.com/api/gpu/A100%20SXM4/index-history'));
  time += 59 * 60 * 1000;
  await source();
  assert.equal(calls.length, 5);
  time += 2 * 60 * 1000;
  await source();
  assert.equal(calls.length, 10);
});

test('any failed request falls back to the embedded index', async () => {
  const source = createPriceSource({ fetchImpl: async () => ({ ok: false, status: 502 }), logger: quiet });
  const result = await source();
  assert.equal(result.live, false);
  assert.equal(result.asOf, fallbackHistory().asOf);
  assert.ok(result.data.H100.length > 80);
  const thrown = await createPriceSource({ fetchImpl: async () => { throw new Error('offline'); }, logger: quiet })();
  assert.equal(thrown.live, false);
});

test('concurrent callers share one load', async () => {
  const calls = [];
  const source = createPriceSource({ fetchImpl: okFetch(calls), logger: quiet });
  await Promise.all([source(), source(), source()]);
  assert.equal(calls.length, 5);
});

// The index is display only: GET /api/index answers like an unknown path unless INDEX_DISPLAY_LICENSED is on.
async function indexWithFlag(t, value) {
  const before = process.env.INDEX_DISPLAY_LICENSED;
  if (value === undefined) delete process.env.INDEX_DISPLAY_LICENSED;
  else process.env.INDEX_DISPLAY_LICENSED = value;
  t.after(() => { if (before === undefined) delete process.env.INDEX_DISPLAY_LICENSED; else process.env.INDEX_DISPLAY_LICENSED = before; });
  const f = await platformFixture();
  t.after(() => f.cleanup());
  const buyer = await f.as('demo@dodona.markets');
  return { anonymous: await f.anonymous.get('/api/index?gpu=H100'), signedIn: await buyer.get('/api/index?gpu=H100&from=2026-10-01') };
}

test('GET /api/index is 404 while the index display flag is off, its default', async t => {
  for (const value of [undefined, 'false', '0']) {
    const { anonymous, signedIn } = await indexWithFlag(t, value);
    assert.equal(anonymous.status, 404, String(value));
    assert.equal(signedIn.status, 404, String(value));
    assert.doesNotMatch(JSON.stringify(signedIn.data), /"points"/);
  }
});

test('GET /api/index serves the index series for display once the flag is on', async t => {
  const { anonymous, signedIn } = await indexWithFlag(t, 'true');
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.data.gpu, 'H100');
  assert.ok(anonymous.data.points.length > 10);
  assert.equal(signedIn.status, 200);
  assert.ok(signedIn.data.points.every(p => p.date >= '2026-10-01' && typeof p.synthetic === 'boolean'));
});

test('no mark, valuation or console module reads the index fetch', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const file of ['lib/portfolio.mjs', 'lib/model-value.mjs', 'lib/lender-book.mjs', 'lib/valuation.mjs', 'lib/contracts.mjs', 'lib/pricing.mjs', 'lib/provider.mjs']) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /from '\.\/(prices|prints)\.mjs'|getPriceHistory|accountPrices|index-mark-v0/, file);
  }
});

test('GET /api/prices is off by default and, with INDEX_DISPLAY_LICENSED on, returns the price object with a short public cache', async t => {
  const server = createApp({ store: null, prices: async () => fallbackHistory() });
  const origin = await listen(server);
  t.after(() => close(server));
  assert.equal((await fetch(origin + '/api/prices')).status, 404, 'the index is display-only, behind its licence flag');
  process.env.INDEX_DISPLAY_LICENSED = 'true';
  t.after(() => { delete process.env.INDEX_DISPLAY_LICENSED; });
  const response = await fetch(origin + '/api/prices');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
  const body = await response.json();
  assert.equal(body.live, false);
  assert.ok(Array.isArray(body.data.B200));
});
