// No-show calibrator: (3 + lapsed) / (12 + n), starting at the 0.25 default and moving with a supplier's lapse record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { noShowEstimate, proposeNoShow } from '../lib/rates/no-show.mjs';

test('with no history the estimate is the 0.25 default prior', () => {
  assert.equal(noShowEstimate(0, 0), 0.25);
});

test('the estimate moves toward the observed lapse rate as contracts accumulate', () => {
  assert.equal(noShowEstimate(0, 12), 3 / 24);
  assert.equal(noShowEstimate(12, 12), 15 / 24);
  assert.equal(noShowEstimate(10, 100), 13 / 112);
  assert.ok(Math.abs(noShowEstimate(1000, 10000) - 0.1) < 0.001, 'a long record dominates the prior');
});

test('counts must be whole numbers with lapsed between 0 and n', () => {
  for (const [lapsed, n] of [[-1, 5], [6, 5], [1.5, 5], [1, 2.5], [1, -1], ['1', 5]]) {
    assert.throws(() => noShowEstimate(lapsed, n), e => e.code === 'invalid', `${lapsed}/${n}`);
  }
});

test('a proposal names the supplier, the value and its basis, and is marked calibrated', () => {
  const p = proposeNoShow({ supplierId: 'nc_northwind', lapsed: 2, reachedClaimBy: 20 });
  assert.deepEqual(p, { supplierId: 'nc_northwind', name: 'p_no_show', value: 5 / 32, source: 'calibrated', basis: { lapsed: 2, reachedClaimBy: 20, priorLapsed: 3, priorContracts: 12 } });
  assert.throws(() => proposeNoShow({ supplierId: '', lapsed: 0, reachedClaimBy: 0 }), e => e.code === 'invalid');
});
