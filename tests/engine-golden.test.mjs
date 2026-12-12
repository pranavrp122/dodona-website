import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { caplet, floorlet, probItm } from '../lib/engine/capstrip.mjs';
import { priceCap, priceFixed, priceFloorIndicative } from '../lib/engine/engine.mjs';
import { engineDefaults } from '../lib/booking/config.mjs';

const golden = JSON.parse(readFileSync(new URL('./golden/capstrip-v1.json', import.meta.url), 'utf8'));
const PER_HOUR = golden.tolerance.per_hour_abs;
const MICRO = golden.tolerance.micro_dollars;

const base = {
  ...engineDefaults(),
  model_params: golden.model_params,
  commercial_params: { ...golden.commercial, forward_margin: 0.03, deposit_rate: 0.1 },
  claim_increment_gpus: 1,
};

const capInput = (inputs, referenceType) => ({
  ...base,
  reference_type: referenceType,
  as_of: inputs.as_of, window_start: inputs.window_start, window_end: inputs.window_end, claim_by: inputs.claim_by,
  gpus: inputs.gpus, cap_rate: inputs.cap, posted_rate: inputs.posted_rate, forward: inputs.forward,
});

function near(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected} (tolerance ${tolerance})`);
}

// compares every expected field: integers in micro-dollars within 1, other numbers within the per-hour tolerance
function assertOutputs(actual, expected, name) {
  for (const [key, want] of Object.entries(expected)) {
    const got = actual[key];
    const label = `${name}.${key}`;
    if (typeof want === 'boolean' || want === null) assert.equal(got, want, label);
    else if (key.endsWith('_micro')) near(got, want, MICRO, label);
    else near(got, want, PER_HOUR, label);
  }
}

test('golden caplets and floorlets (puts) match the reference', () => {
  for (const v of golden.caplets) {
    near(caplet(v.F, v.K, v.t_years, v.params), v.call, PER_HOUR, `${v.name} call`);
    near(floorlet(v.F, v.K, v.t_years, v.params), v.put, PER_HOUR, `${v.name} put`);
  }
});

test('golden prob_itm values match the reference', () => {
  for (const v of golden.prob_itm) near(probItm(v.F, v.K, v.t_years, v.params), v.p_itm, PER_HOUR, v.name);
});

test('golden supplier_posted cap quotes A to F match every output', () => {
  assert.equal(golden.cap_quotes.length, 6);
  for (const v of golden.cap_quotes) {
    const q = priceCap(capInput(v.inputs, 'supplier_posted'));
    assertOutputs(q, v.outputs, v.name);
    assert.equal(q.reference_type, 'supplier_posted');
    assert.equal(q.fee_source, 'model');
    assert.equal(q.p_itm, null);
  }
});

test('golden fixed_strike cap quotes G and H match every output', () => {
  assert.equal(golden.fixed_strike_quotes.length, 2);
  for (const v of golden.fixed_strike_quotes) {
    const q = priceCap(capInput(v.inputs, 'fixed_strike'));
    assertOutputs(q, v.outputs, v.name);
    assert.equal(q.reference_type, 'fixed_strike');
  }
});

test('golden fixed-price quote matches the reference', () => {
  const { inputs, outputs } = golden.fixed_quote;
  const q = priceFixed({
    ...base,
    commercial_params: { forward_margin: inputs.forward_margin, deposit_rate: inputs.deposit_rate },
    as_of: inputs.as_of, window_start: inputs.window_start, window_end: inputs.window_end,
    gpus: inputs.gpus, posted_rate: inputs.posted_rate, forward: inputs.forward,
  });
  assertOutputs(q, outputs, 'fixed_quote');
  assert.equal(q.fixed_rate_micro, outputs.fixed_rate_micro);
  assert.equal(q.deposit_micro, outputs.deposit_micro);
});

test('golden floor indication matches the reference', () => {
  const { inputs, outputs } = golden.floor_indicative;
  const q = priceFloorIndicative({
    ...base,
    as_of: inputs.as_of, window_start: inputs.window_start, window_end: inputs.window_end,
    floor_rate: inputs.floor, posted_rate: inputs.posted_rate, forward: inputs.forward,
  });
  near(q.per_hour, outputs.per_hour, PER_HOUR, 'floor per_hour');
  assert.equal(q.bookable, false);
  assert.equal(q.indicative, true);
});

test('worked example 4.11: case A fee figures and case G totals', () => {
  const a = priceCap(capInput(golden.cap_quotes[0].inputs, 'supplier_posted'));
  assert.equal(a.fee_total_micro, 2802245965);
  assert.equal(a.platform_fee_micro, 420336895);
  assert.equal(a.supplier_fee_micro, 2381909070);
  const g = priceCap(capInput(golden.fixed_strike_quotes[0].inputs, 'fixed_strike'));
  assert.equal(g.fee_total_micro, 7983436118);
});
