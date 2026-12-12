import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MICRO_PER_DOLLAR, assertMicro, toMicro, ceilMicro, floorMicro, roundHalfUp, splitHalfUp, toDollars, formatDollars,
} from '../lib/money.mjs';

test('fees round up to the micro-dollar, exact amounts do not gain a unit', () => {
  assert.equal(ceilMicro(0.2606255547228364 * 10752), 2802245965);
  assert.equal(ceilMicro(1.0000001), 1000001);
  assert.equal(ceilMicro(1.5), 1500000);
  assert.equal(ceilMicro(0.1 + 0.2), 300000);
  assert.equal(ceilMicro(0), 0);
});

test('refunds round down to the micro-dollar, exact amounts do not lose a unit', () => {
  // scenario S4b: 25% of the case A fee
  assert.equal(floorMicro(0.25 * 2802.245965), 700561491);
  assert.equal(floorMicro(0.29), 290000);
  assert.equal(floorMicro(0.9999999), 999999);
  assert.equal(floorMicro(0.0000019), 1);
});

test('splits round the platform share half up and the supplier gets the remainder', () => {
  assert.deepEqual(splitHalfUp(2802245965, 0.15), { platform: 420336895, supplier: 2381909070 });
  // scenario S4b: retained fee after the refund
  assert.deepEqual(splitHalfUp(2802245965 - 700561491, 0.15), { platform: 315252671, supplier: 1786431803 });
  assert.deepEqual(splitHalfUp(10, 0.25), { platform: 3, supplier: 7 });
  assert.deepEqual(splitHalfUp(10, 0.24), { platform: 2, supplier: 8 });
  // scenario S11: advances at the 25% and 50% tiers
  assert.equal(roundHalfUp(0.25 * 2381909070), 595477268);
  assert.equal(roundHalfUp(0.5 * 2381909070), 1190954535);
  assert.throws(() => splitHalfUp(10, 1.5), RangeError);
  assert.throws(() => splitHalfUp(10.5, 0.15), RangeError);
});

test('boundary conversions and guards against unsafe or non-finite amounts', () => {
  assert.equal(MICRO_PER_DOLLAR, 1_000_000);
  assert.equal(toMicro(3.29), 3290000);
  assert.equal(toMicro(37632), 37632000000);
  assert.equal(toDollars(2802245965), 2802.245965);
  assert.equal(assertMicro(5), 5);
  assert.throws(() => assertMicro(2 ** 53), RangeError);
  assert.throws(() => assertMicro(1.5), RangeError);
  assert.throws(() => toMicro(Number.NaN), RangeError);
  assert.throws(() => ceilMicro(Infinity), RangeError);
  assert.throws(() => ceilMicro(1e12), RangeError);
  assert.throws(() => floorMicro('1'), RangeError);
  assert.throws(() => toDollars(0.5), RangeError);
});

test('formats micro-dollars for display with integer rounding', () => {
  assert.equal(formatDollars(2802245965, 6), '$2,802.245965');
  assert.equal(formatDollars(2802245965), '$2,802.25');
  assert.equal(formatDollars(37632000000), '$37,632.00');
  assert.equal(formatDollars(4999), '$0.00');
  assert.equal(formatDollars(5000), '$0.01');
  assert.equal(formatDollars(-5000), '-$0.01');
  assert.equal(formatDollars(-4999), '$0.00');
  assert.equal(formatDollars(1999999, 0), '$2');
  assert.equal(formatDollars(999995, 5), '$1.00000');
  assert.equal(formatDollars(999994, 5), '$0.99999');
  assert.equal(formatDollars(9999995, 0), '$10');
  assert.throws(() => formatDollars(1, 7), RangeError);
});
