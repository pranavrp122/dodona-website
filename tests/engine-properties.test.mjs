import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { erf, erfc, normCdf } from '../lib/engine/normal.mjs';
import { black76Call, caplet, floorlet, probItm, ouVariance } from '../lib/engine/capstrip.mjs';
import { priceCap, priceFixed, priceFloorIndicative, PricingError, MODEL_ID } from '../lib/engine/engine.mjs';
import { engineDefaults, PARAMS_VERSION } from '../lib/booking/config.mjs';

const EPS = 1e-12;
const DAY_MS = 24 * 3600 * 1000;
const SAMPLES = 300;
const TIMING_BUDGET_MS = 10;
// slow or busy CI machines get headroom; the median keeps one slow run from failing the test
const TIMING_MULTIPLE = 3;

// mulberry32: small seeded generator so every run checks the same inputs
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const between = (rand, lo, hi) => lo + (hi - lo) * rand();

function randomCase(rand) {
  const F = between(rand, 0.5, 10);
  return {
    F, K: F * between(rand, 0.5, 2), t: rand() < 0.05 ? 0 : between(rand, 0.001, 0.4),
    p: {
      sigma: between(rand, 0.05, 1.5), kappa: rand() < 0.2 ? 0 : between(rand, 0, 8), lam: rand() < 0.2 ? 0 : between(rand, 0, 6),
      mu_j: between(rand, -0.2, 0.2), delta_j: between(rand, 0, 0.3),
    },
  };
}

const iso = ms => new Date(ms).toISOString();
const AS_OF = Date.parse('2026-12-12T15:00:00Z');

const caseA = {
  ...engineDefaults(),
  claim_increment_gpus: 8,
  reference_type: 'supplier_posted',
  as_of: '2026-12-12T15:00:00Z', window_start: '2026-12-28T00:00:00Z', window_end: '2027-01-04T00:00:00Z', claim_by: '2026-12-25T00:00:00Z',
  gpus: 64, cap_rate: 3.5, posted_rate: 3.19, forward: 'flat',
};

function rejects(input, code, fn = priceCap) {
  assert.throws(() => fn(input), err => err instanceof PricingError && err.code === code && err.status === 422, `expected ${code}`);
}

test('erf, erfc and normCdf match double-precision reference values', () => {
  const close = (a, b, rel, label) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${label}: ${a} vs ${b}`);
  close(erf(0.5), 0.5204998778130465, 1e-15, 'erf(0.5)');
  close(erf(1), 0.8427007929497149, 1e-15, 'erf(1)');
  close(erf(-2), -0.9953222650189527, 1e-15, 'erf(-2)');
  close(erfc(3), 2.209049699858544e-5, 1e-14, 'erfc(3)');
  close(erfc(5), 1.5374597944280351e-12, 1e-14, 'erfc(5)');
  close(erfc(10), 2.0884875837625446e-45, 1e-14, 'erfc(10)');
  close(normCdf(1.96), 0.9750021048517795, 1e-15, 'Phi(1.96)');
  close(normCdf(-1), 0.15865525393145707, 1e-14, 'Phi(-1)');
  assert.equal(normCdf(0), 0.5);
  assert.ok(Math.abs(normCdf(2.5) + normCdf(-2.5) - 1) < 1e-16);
});

test('caplet is bounded by intrinsic below and the forward above', () => {
  const rand = seeded(1);
  for (let i = 0; i < SAMPLES; i++) {
    const { F, K, t, p } = randomCase(rand);
    const c = caplet(F, K, t, p);
    assert.ok(c >= Math.max(F - K, 0) - EPS, `c >= intrinsic at ${JSON.stringify({ F, K, t, p })}`);
    assert.ok(c <= F + EPS, `c <= F at ${JSON.stringify({ F, K, t, p })}`);
  }
});

test('caplet does not rise with strike, and does not fall with time or sigma', () => {
  const rand = seeded(2);
  for (let i = 0; i < SAMPLES; i++) {
    const { F, K, t, p } = randomCase(rand);
    const c = caplet(F, K, t, p);
    assert.ok(caplet(F, K * 1.05, t, p) <= c + EPS, 'non-increasing in K');
    assert.ok(caplet(F, K, t + 0.01, p) >= c - EPS, 'non-decreasing in t');
    assert.ok(caplet(F, K, t, { ...p, sigma: p.sigma + 0.05 }) >= c - EPS, 'non-decreasing in sigma');
  }
});

test('caplet is homogeneous of degree one in forward and strike', () => {
  const rand = seeded(3);
  for (let i = 0; i < SAMPLES; i++) {
    const { F, K, t, p } = randomCase(rand);
    const a = between(rand, 0.2, 5);
    const scaled = caplet(a * F, a * K, t, p);
    const expected = a * caplet(F, K, t, p);
    assert.ok(Math.abs(scaled - expected) <= 1e-10 * Math.max(1, expected), `homogeneity a=${a}`);
  }
});

test('put-call parity holds and the floorlet is never negative', () => {
  const rand = seeded(4);
  for (let i = 0; i < SAMPLES; i++) {
    const { F, K, t, p } = randomCase(rand);
    assert.equal(floorlet(F, K, t, p), caplet(F, K, t, p) - (F - K));
    assert.ok(floorlet(F, K, t, p) >= -EPS, 'floorlet >= 0');
  }
});

test('with no jumps and no mean reversion the caplet is plain Black-76 with s = sigma * sqrt(t)', () => {
  const rand = seeded(5);
  for (let i = 0; i < SAMPLES; i++) {
    const { F, K, t, p } = randomCase(rand);
    const plain = { ...p, lam: 0, kappa: 0 };
    assert.ok(Math.abs(caplet(F, K, t, plain) - black76Call(F, K, p.sigma * Math.sqrt(t))) <= 1e-14, 'plain Black-76');
    // degenerate jumps (zero size) collapse to the same value
    const zeroJumps = { ...plain, lam: 3, mu_j: 0, delta_j: 0 };
    assert.ok(Math.abs(caplet(F, K, t, zeroJumps) - caplet(F, K, t, plain)) <= 1e-12, 'zero-size jumps');
  }
  // OU variance tends to sigma^2 t as kappa goes to zero
  assert.ok(Math.abs(ouVariance(0.5, 1e-7, 0.2) - 0.25 * 0.2) < 1e-8);
});

test('p_itm stays in [0, 1], does not rise with strike, and equals Phi(d2) without jumps', () => {
  const rand = seeded(6);
  for (let i = 0; i < SAMPLES; i++) {
    const { F, K, t, p } = randomCase(rand);
    const pi = probItm(F, K, t, p);
    assert.ok(pi >= 0 && pi <= 1 + EPS, `p_itm in [0,1]: ${pi}`);
    assert.ok(probItm(F, K * 1.05, t, p) <= pi + EPS, 'non-increasing in K');
    if (t > 0) {
      const s = Math.sqrt(ouVariance(p.sigma, p.kappa, t));
      const d2 = (Math.log(F / K) - 0.5 * s * s) / s;
      assert.ok(Math.abs(probItm(F, K, t, { ...p, lam: 0 }) - normCdf(d2)) <= 1e-15, 'Phi(d2) when lam = 0');
    }
  }
});

test('the fee covers cost after the take, so the fee is never below intrinsic', () => {
  const rand = seeded(7);
  for (let i = 0; i < 120; i++) {
    const start = AS_OF + Math.round(between(rand, 2, 100)) * DAY_MS;
    const end = start + Math.round(between(rand, 1, 31 * 24)) * 3600 * 1000;
    const leadDays = between(rand, 1, Math.min(10, (start - AS_OF) / DAY_MS));
    const posted = between(rand, 1, 8);
    const input = {
      ...caseA,
      reference_type: rand() < 0.5 ? 'supplier_posted' : 'fixed_strike',
      window_start: iso(start), window_end: iso(end), claim_by: iso(start - Math.round(leadDays * 24) * 3600 * 1000),
      gpus: 8 * Math.ceil(between(rand, 0, 16)), posted_rate: posted, cap_rate: posted * between(rand, 0.6, 2.5),
      model_params: randomCase(rand).p,
    };
    const q = priceCap(input);
    assert.ok(q.gross * (1 - input.commercial_params.take) >= q.cost - EPS, 'gross * (1 - take) >= cost');
    assert.ok(q.fee_total_micro >= q.intrinsic * q.quantity_gpu_hours * 1e6 - 1, 'fee >= intrinsic');
    assert.equal(q.platform_fee_micro + q.supplier_fee_micro, q.fee_total_micro);
    assert.ok(Math.abs(q.break_even - (input.cap_rate + q.gross)) < EPS);
  }
});

test('guardrails reject with the spec codes and HTTP 422', () => {
  rejects({ ...caseA, window_end: caseA.window_start }, 'WINDOW_INVALID');
  rejects({ ...caseA, as_of: '2026-12-28T01:00:00Z' }, 'WINDOW_INVALID');
  rejects({ ...caseA, window_end: '2027-01-29T00:00:01Z' }, 'WINDOW_INVALID');
  rejects({ ...caseA, window_start: '2027-04-12T00:00:00Z', window_end: '2027-04-13T00:00:00Z', claim_by: '2027-04-10T00:00:00Z' }, 'WINDOW_INVALID');
  rejects({ ...caseA, claim_by: '2026-12-12T14:00:00Z' }, 'CLAIM_BY_INVALID');
  rejects({ ...caseA, claim_by: '2026-12-27T01:00:00Z' }, 'CLAIM_BY_INVALID');
  rejects({ ...caseA, cap_rate: 1.5 }, 'CAP_OUT_OF_RANGE');
  rejects({ ...caseA, cap_rate: 9.6 }, 'CAP_OUT_OF_RANGE');
  rejects({ ...caseA, gpus: 60 }, 'CLAIM_QUANTITY_INVALID');
  rejects({ ...caseA, as_of: undefined }, 'INPUT_INVALID');
  rejects({ ...caseA, forward: 'futures_ratio' }, 'INPUT_INVALID');
  rejects({ ...caseA, reference_type: 'index' }, 'INPUT_INVALID');
  rejects({ ...caseA, gpus: 2.5 }, 'INPUT_INVALID');
  rejects({ ...caseA, limits: undefined }, 'INPUT_INVALID');
  const floor = { ...caseA, floor_rate: 9.9 };
  rejects(floor, 'CAP_OUT_OF_RANGE', priceFloorIndicative);
  rejects({ ...caseA, window_start: caseA.window_end }, 'WINDOW_INVALID', priceFixed);
});

test('limits come from the input, not the engine', () => {
  const longWindow = { ...caseA, window_end: '2027-02-05T00:00:00Z' };
  rejects(longWindow, 'WINDOW_INVALID');
  assert.equal(priceCap({ ...longWindow, limits: { ...caseA.limits, max_window_days: 40 } }).n_buckets, 39);
  rejects({ ...caseA, limits: { ...caseA.limits, min_lead_hours: 96 } }, 'CLAIM_BY_INVALID');
  rejects({ ...caseA, gpus: 64, claim_increment_gpus: 48 }, 'CLAIM_QUANTITY_INVALID');
});

test('warnings: IN_THE_MONEY, PLACEHOLDER_PARAMS and REFUND_NOT_PRICED', () => {
  const codes = q => q.warnings.map(w => w.code);
  const a = priceCap(caseA);
  assert.deepEqual(codes(a), ['PLACEHOLDER_PARAMS']);
  assert.deepEqual(a.warnings[0].params, ['sigma', 'kappa', 'lam', 'mu_j', 'delta_j', 'p_no_show', 'loss_max', 'tau_days', 'supplier_markup', 'min_fee']);
  assert.ok(codes(priceCap({ ...caseA, cap_rate: 2.5 })).includes('IN_THE_MONEY'));
  const calibrated = Object.fromEntries(Object.keys(caseA.param_sources).map(name => [name, 'calibrated']));
  assert.deepEqual(codes(priceCap({ ...caseA, param_sources: calibrated })), []);
  const refunding = [{ min_days_before_claim_by: 7, refund_fraction: 0.25 }, { min_days_before_claim_by: 0, refund_fraction: 0 }];
  assert.ok(codes(priceCap({ ...caseA, cancellation_schedule: refunding })).includes('REFUND_NOT_PRICED'));
  assert.ok(!codes(priceCap({ ...caseA, cancellation_schedule: [] })).includes('REFUND_NOT_PRICED'));
});

test('a supplier fee override is charged and the model breakdown is kept beside it', () => {
  const model = priceCap(caseA);
  const q = priceCap({ ...caseA, supplier_fee_per_gpu_hour: 0.3 });
  assert.equal(q.fee_source, 'supplier_override');
  assert.equal(q.gross, 0.3);
  assert.equal(q.fee_total_micro, 3225600000);
  assert.equal(q.platform_fee_micro, 483840000);
  assert.equal(q.supplier_fee_micro, 2741760000);
  assert.equal(q.option_leg, model.option_leg);
  assert.equal(q.reservation_leg, model.reservation_leg);
  assert.equal(q.model_fee.fee_total_micro, model.fee_total_micro);
  assert.equal(q.model_fee.gross, model.gross);
  assert.equal(model.model_fee, null);
  rejects({ ...caseA, supplier_fee_per_gpu_hour: -1 }, 'INPUT_INVALID');
});

test('every cap quote carries the model id, params version and the 4.8 diagnostics', () => {
  for (const referenceType of ['supplier_posted', 'fixed_strike']) {
    const q = priceCap({ ...caseA, reference_type: referenceType });
    assert.equal(q.model_id, MODEL_ID);
    assert.equal(q.model_id, 'capstrip-ou-jump-v1');
    assert.equal(q.params_version, PARAMS_VERSION);
    for (const key of ['option_leg', 'reservation_leg', 'cost', 'gross', 'option_share', 'break_even', 'intrinsic', 'implied_flat_vol', 'delta', 'vega']) {
      assert.equal(typeof q[key], 'number', `${referenceType} ${key}`);
    }
    assert.equal(typeof q.in_the_money, 'boolean');
    assert.equal(typeof q.p_itm, referenceType === 'fixed_strike' ? 'number' : 'object');
    assert.ok(Array.isArray(q.warnings));
  }
});

test('a stored input replays to byte-identical output and is not mutated', () => {
  const inputs = [
    caseA,
    { ...caseA, reference_type: 'fixed_strike', cap_rate: 3.0 },
    { ...caseA, forward: { manual_points: [[0, 1.0], [120, 1.088]] }, supplier_fee_per_gpu_hour: 0.4 },
  ];
  for (const input of inputs) {
    const stored = JSON.stringify(input);
    const first = JSON.stringify(priceCap(JSON.parse(stored)));
    assert.equal(JSON.stringify(priceCap(JSON.parse(stored))), first);
    assert.equal(JSON.stringify(input), stored, 'input unchanged');
  }
  const fixed = { ...caseA, commercial_params: { forward_margin: 0.03, deposit_rate: 0.1 } };
  assert.equal(JSON.stringify(priceFixed(fixed)), JSON.stringify(priceFixed(JSON.parse(JSON.stringify(fixed)))));
  const floor = { ...caseA, floor_rate: 2.9 };
  assert.equal(JSON.stringify(priceFloorIndicative(floor)), JSON.stringify(priceFloorIndicative(JSON.parse(JSON.stringify(floor)))));
});

test('fixed price rounds up to the cent and floors are never bookable', () => {
  const fixed = priceFixed({ ...caseA, posted_rate: 3.1, commercial_params: { forward_margin: 0.03, deposit_rate: 0.1 } });
  assert.equal(fixed.fixed_rate_micro, 3200000);
  assert.equal(fixed.fixed_rate_micro % 10000, 0);
  const floor = priceFloorIndicative({ ...caseA, floor_rate: 2.9 });
  assert.equal(floor.bookable, false);
  assert.ok(floor.per_hour > 0);
});

test('config: flags read from an env object, fee rates match the site, the old fee constant is re-exported', async () => {
  const { readFlags, DEFAULT_FLAGS, FEE_RATES, PLATFORM_FEE_SHARE } = await import('../lib/booking/config.mjs');
  const pricing = await import('../lib/pricing.mjs');
  assert.deepEqual({ ...readFlags({}) }, { ...DEFAULT_FLAGS });
  assert.equal(readFlags({ FLOOR_BOOKABLE: 'true', ALLOW_INDIVIDUAL_BUYERS: '0' }).FLOOR_BOOKABLE, true);
  assert.equal(readFlags({ ALLOW_INDIVIDUAL_BUYERS: '0' }).ALLOW_INDIVIDUAL_BUYERS, false);
  assert.equal(readFlags({ FEE_PLAN: 'bps_notional' }).FEE_PLAN, 'bps_notional');
  assert.throws(() => readFlags({ RESALE_BOARD_ENABLED: 'yes' }), /RESALE_BOARD_ENABLED/);
  assert.throws(() => readFlags({ FEE_PLAN: 'flat' }), /FEE_PLAN/);
  assert.deepEqual({ ...FEE_RATES }, { take: 0.15, delivered_fee_rate: 0.01, resale_fee_rate: 0.05 });
  assert.equal(pricing.PLATFORM_FEE_SHARE, PLATFORM_FEE_SHARE);
  assert.equal(PLATFORM_FEE_SHARE, 0.15);
});

test(`a 31-day quote prices in under ${TIMING_BUDGET_MS} ms (median of runs, x${TIMING_MULTIPLE} headroom)`, () => {
  const input = { ...caseA, window_start: '2027-01-15T00:00:00Z', window_end: '2027-02-15T00:00:00Z', claim_by: '2027-01-08T00:00:00Z' };
  for (let i = 0; i < 3; i++) priceCap(input);
  const times = [];
  for (let i = 0; i < 15; i++) {
    const started = performance.now();
    const q = priceCap(input);
    times.push(performance.now() - started);
    assert.equal(q.n_buckets, 31);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  assert.ok(median < TIMING_BUDGET_MS * TIMING_MULTIPLE, `median ${median.toFixed(2)} ms`);
});
