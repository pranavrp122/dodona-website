// GET /api/quote on the quote service. The v0 index marks that used to live here are gone (spec WS5 item 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../server.mjs';
import * as pricing from '../lib/pricing.mjs';
import { listen, close } from './fixture.mjs';

const { quoteRequestFromQuery } = pricing;
const golden = JSON.parse(readFileSync(new URL('./golden/capstrip-v1.json', import.meta.url), 'utf8'));
const base = { start: '2026-11-02T09:00:00Z', end: '2026-11-09T09:00:00Z' };

test('the index marks and their Black-76 helpers are no longer exported', () => {
  for (const name of ['MARK_METHOD', 'quoteCap', 'quotePut', 'black76Call', 'black76Put', 'effectiveTime', 'normalCdf', 'atTheMoneyStrike']) assert.ok(!(name in pricing), name);
  assert.equal(pricing.PLATFORM_FEE_SHARE, 0.15);
  assert.doesNotMatch(readFileSync(new URL('../lib/pricing.mjs', import.meta.url), 'utf8'), /index-mark-v0|valuation\.mjs|prices\.mjs/);
});

test('query parsing maps the v0 type names to contract kinds and rejects non-numbers', () => {
  const params = new URLSearchParams({ gpu: 'H100', count: '64', start: base.start, end: base.end, type: 'put', strike: '2.5', region: 'US East', config: 'SXM-IB' });
  assert.deepEqual(quoteRequestFromQuery(params), {
    kind: 'floor_indicative', gpuModel: 'H100', region: 'US East', gpus: 64, windowStart: '2026-11-02T09:00:00.000Z', windowEnd: '2026-11-09T09:00:00.000Z', floorRate: 2.5,
  });
  assert.equal(quoteRequestFromQuery(new URLSearchParams({ ...Object.fromEntries(params), type: 'lock' })).kind, 'fixed');
  const cap = quoteRequestFromQuery(new URLSearchParams({ ...Object.fromEntries(params), type: 'cap', claim_by: '2026-10-30T09:00:00Z', reference_type: 'fixed_strike' }));
  assert.deepEqual([cap.kind, cap.capRate, cap.claimBy, cap.referenceType], ['cap', 2.5, '2026-10-30T09:00:00.000Z', 'fixed_strike']);
  for (const patch of [{ count: 'lots' }, { type: 'swap' }, { config: 'NVL72' }, { reference_type: 'index' }, { start: 'soon' }]) {
    assert.throws(() => quoteRequestFromQuery(new URLSearchParams({ ...Object.fromEntries(params), ...patch })), error => error.status === 400, JSON.stringify(patch));
  }
});

const goldenQuery = (inputs, extra = {}) => new URLSearchParams({
  // the floor vector is per GPU-hour, so it carries no GPU count
  gpu: 'H100', region: 'US East', count: String(inputs.gpus ?? 64), start: inputs.window_start, end: inputs.window_end, ...extra,
});

test('GET /api/quote prices on the engine: golden cases A, D and G, the fixed quote and the floor indication', async t => {
  const now = Date.parse(golden.cap_quotes[0].inputs.as_of);
  const server = createApp({ store: null, now: () => now, siteSettings: { operatorName: 'Test fixture operator', contactEmail: 'fixture@example.invalid', retentionDays: null } });
  const origin = await listen(server);
  t.after(() => close(server));
  const get = async params => { const response = await fetch(`${origin}/api/quote?${params}`); return { status: response.status, headers: response.headers, body: await response.json() }; };

  for (const name of ['A_week_64gpu_lead3', 'D_partial_day_1gpu']) {
    const { inputs, outputs } = golden.cap_quotes.find(c => c.name === name);
    const { status, headers, body } = await get(goldenQuery(inputs, { type: 'call', strike: String(inputs.cap), claim_by: inputs.claim_by }));
    assert.equal(status, 200, name);
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.ok(Number.isFinite(body.computeMs) && body.computeMs >= 0, 'computeMs is reported');
    assert.equal(body.modelId, 'capstrip-ou-jump-v1');
    assert.match(body.id, /^q_/);
    assert.equal(body.fee.totalMicro, outputs.fee_total_micro, name);
    assert.equal(body.fee.platformMicro, outputs.platform_fee_micro, name);
    assert.equal(body.fee.priceCapMicro + body.fee.reservationMicro, body.fee.totalMicro);
    assert.ok(Math.abs(body.output.gross - outputs.gross) <= golden.tolerance.per_hour_abs, name);
    assert.equal(body.postedRate, inputs.posted_rate);
    assert.equal(body.payNowMicro, body.fee.totalMicro);
    assert.deepEqual(body.warnings.map(w => w.code), ['PLACEHOLDER_PARAMS']);
    assert.ok(!JSON.stringify(body).includes('Ornn'), 'no index in a quote');
  }
  const a = golden.cap_quotes[0];
  const presets = (await get(goldenQuery(a.inputs, { strike: String(a.inputs.cap), claim_by: a.inputs.claim_by }))).body.claimOptions;
  assert.deepEqual(presets.map(p => p.days), [1, 3, 7, 14]);
  assert.equal(presets.find(p => p.days === 3).feeTotalMicro, a.outputs.fee_total_micro);
  assert.equal(presets.find(p => p.days === 7).feeTotalMicro, golden.cap_quotes.find(c => c.name === 'B_week_64gpu_lead7').outputs.fee_total_micro);

  const g = golden.fixed_strike_quotes[0];
  const fixedStrike = (await get(goldenQuery(g.inputs, { strike: String(g.inputs.cap), claim_by: g.inputs.claim_by, reference_type: 'fixed_strike' }))).body;
  assert.equal(fixedStrike.fee.totalMicro, g.outputs.fee_total_micro);

  const fixed = (await get(goldenQuery(golden.fixed_quote.inputs, { type: 'lock' }))).body;
  assert.deepEqual([fixed.output.fixed_rate_micro, fixed.depositMicro, fixed.fee, fixed.bookable], [golden.fixed_quote.outputs.fixed_rate_micro, golden.fixed_quote.outputs.deposit_micro, null, true]);
  const floor = (await get(goldenQuery(golden.floor_indicative.inputs, { type: 'put', strike: String(golden.floor_indicative.inputs.floor) }))).body;
  assert.ok(Math.abs(floor.fee.perGpuHour - golden.floor_indicative.outputs.per_hour) <= golden.tolerance.per_hour_abs);
  assert.equal(floor.bookable, false, 'a floor is indicative only');

  // with no strike the cap is the supplier's posted rate, and with no claim_by the claim is 24 hours before the start
  const plain = (await get(goldenQuery(a.inputs))).body;
  assert.deepEqual([plain.strike, plain.claimBy], [3.19, '2026-12-27T00:00:00.000Z']);
});

test('GET /api/quote answers 400 for malformed input and 422 with the spec code for a guardrail', async t => {
  const now = Date.parse(golden.cap_quotes[0].inputs.as_of);
  const server = createApp({ store: null, now: () => now, siteSettings: { operatorName: 'Test fixture operator', contactEmail: 'fixture@example.invalid', retentionDays: null } });
  const origin = await listen(server);
  t.after(() => close(server));
  const a = golden.cap_quotes[0].inputs;
  const query = patch => `${origin}/api/quote?${new URLSearchParams({ ...Object.fromEntries(goldenQuery(a, { strike: '3.5', claim_by: a.claim_by })), ...patch })}`;
  for (const [patch, status, code] of [
    [{ gpu: 'TPU' }, 400, 'no_supplier'], [{ region: 'Mars' }, 400, 'no_supplier'], [{ count: '0' }, 400, 'invalid'], [{ strike: 'abc' }, 400, 'invalid'],
    [{ start: 'soon' }, 400, 'invalid'], [{ type: 'swap' }, 400, 'invalid'],
    [{ strike: '9.6' }, 422, 'CAP_OUT_OF_RANGE'], [{ strike: '1.5' }, 422, 'CAP_OUT_OF_RANGE'],
    [{ end: '2027-01-29T00:00:01Z' }, 422, 'WINDOW_INVALID'], [{ start: '2027-04-12T00:00:00Z', end: '2027-04-13T00:00:00Z', claim_by: '2027-04-10T00:00:00Z' }, 422, 'WINDOW_INVALID'],
    [{ claim_by: '2026-12-27T12:00:00Z' }, 422, 'CLAIM_BY_INVALID'], [{ claim_by: '2026-12-12T14:00:00Z' }, 422, 'CLAIM_BY_INVALID'],
  ]) {
    const response = await fetch(query(patch));
    assert.equal(response.status, status, JSON.stringify(patch));
    const error = await response.json();
    assert.deepEqual([Object.keys(error), error.code], [['error', 'code'], code], JSON.stringify(patch));
  }
  assert.equal((await fetch(origin + '/api/quote')).status, 400);
});
