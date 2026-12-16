// Forward curve providers: flat, manual (checked against golden case E) and the futures-ratio interface that needs a licensed feed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.mjs';
import { publishRate, latestRate } from '../lib/rates/feed.mjs';
import { flatForward, manualForward, futuresRatioForward, forwardCurve, spotFromEntry } from '../lib/rates/forward.mjs';

const YEAR_MS = 365 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

// spec 4.2 buckets: consecutive 24-hour buckets from window start, t at each midpoint in years, weight by duration
function fAvg(asOf, start, end, fwd) {
  const [a, s, e] = [asOf, start, end].map(Date.parse);
  let total = 0;
  for (let cur = s; cur < e; cur = Math.min(cur + DAY_MS, e)) {
    const next = Math.min(cur + DAY_MS, e);
    total += (next - cur) / (e - s) * fwd(Math.max((cur + next) / 2 - a, 0) / YEAR_MS);
  }
  return total;
}

test('flat returns the latest posted rate at every horizon', () => {
  const db = openDatabase(':memory:');
  publishRate(db, { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East', rateMicro: 3_190_000, effectiveAt: '2026-12-12T00:00:00Z' });
  const fwd = flatForward(spotFromEntry(latestRate(db, { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East' }, '2026-12-12T15:00:00Z')));
  for (const t of [0, 0.01, 0.25, 1, 5]) assert.equal(fwd(t), 3.19);
  assert.equal(forwardCurve(3.19)(0.5), 3.19, 'flat is the default');
  assert.ok(Math.abs(fAvg('2026-12-12T15:00:00Z', '2026-12-28T00:00:00Z', '2027-01-04T00:00:00Z', fwd) - 3.19) < 1e-12, 'golden case A f_avg');
  db.close();
});

test('manual interpolates linearly, extrapolates flat, and reproduces golden case E f_avg 3.30316525', () => {
  const fwd = manualForward(3.19, [[0, 1.0], [120, 1.088]]);
  assert.equal(fwd(0), 3.19);
  assert.ok(Math.abs(fwd(60 / 365) - 3.19 * 1.044) < 1e-12, 'halfway is the mean multiplier');
  assert.ok(Math.abs(fwd(200 / 365) - 3.19 * 1.088) < 1e-12, 'flat beyond the last point');
  const avg = fAvg('2026-12-12T15:00:00Z', '2027-01-15T00:00:00Z', '2027-02-14T00:00:00Z', fwd);
  assert.ok(Math.abs(avg - 3.30316525) < 1e-9, `f_avg ${avg}`);
  const shifted = manualForward(3.19, [[10, 0.9], [20, 1.1]]);
  assert.ok(Math.abs(shifted(5 / 365) - 3.19 * 0.9) < 1e-12, 'flat before the first point');
  assert.ok(Math.abs(shifted(15 / 365) - 3.19 * 1.0) < 1e-12);
  assert.equal(forwardCurve(3.19, { type: 'manual', points: [[0, 1.0], [120, 1.088]] })(0), 3.19);
});

test('manual refuses empty, unordered or non-positive points', () => {
  for (const points of [[], null, [[10, 1], [10, 1.1]], [[20, 1], [10, 1.1]], [[0, 0]], [[-1, 1]]]) {
    assert.throws(() => manualForward(3.19, points), e => e.code === 'invalid', JSON.stringify(points));
  }
  assert.throws(() => flatForward(0), e => e.code === 'invalid');
});

test('futures_ratio throws unless a licensed feed is configured', () => {
  assert.throws(() => futuresRatioForward(3.19), e => e.code === 'INDEX_NOT_LICENSED');
  assert.throws(() => forwardCurve(3.19, { type: 'futures_ratio' }), e => e.code === 'INDEX_NOT_LICENSED');
  const unlicensed = { licensed: false, spot: () => 2, future: () => 2.2 };
  assert.throws(() => futuresRatioForward(3.19, unlicensed), e => e.code === 'INDEX_NOT_LICENSED');
  const fwd = futuresRatioForward(3.19, { ...unlicensed, licensed: true });
  assert.ok(Math.abs(fwd(0.1) - 3.19 * 1.1) < 1e-12, 'posted rate times future over spot');
  assert.throws(() => forwardCurve(3.19, { type: 'index' }), e => e.code === 'invalid');
});
