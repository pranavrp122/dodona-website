// Valuation method posted-rate-v1 for the sample contract values board: marks on a supplier's posted rate, never an index.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as valuation from '../lib/valuation.mjs';
import { seriesStats, weeklyVol } from '../lib/prints.mjs';

const { hazardFromBond, basisFactor, monthlySlices, valueContract, valuationHistory, fleetMark, ltvStatus, METHOD_VERSION, RANGE_SIGMA } = valuation;
const close = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);
const base = {
  gpu: 'H100', count: 1, pricePerGpuHour: 2, start: '2026-10-18', end: '2026-10-19', region: 'US East', config: 'SXM-IB',
  provider: { label: 'Test provider', creditTier: 'A', bondPriceCents: 100 }, termType: 'take-or-pay',
};
const flat = (price, days = 30, last = '2026-10-18') => Array.from({ length: days }, (_, i) => [new Date(Date.parse(last + 'T00:00:00Z') - (days - 1 - i) * 86400000).toISOString().slice(0, 10), price]);

test('the valuation module reads no index: no index statistics, no index import, a posted-rate method id', () => {
  for (const name of ['marketStats', 'weeklyVol', 'forwardPrice', 'DRIFT_CLAMP']) assert.ok(!(name in valuation), name);
  assert.equal(METHOD_VERSION, 'posted-rate-v1');
  assert.doesNotMatch(readFileSync(new URL('../lib/valuation.mjs', import.meta.url), 'utf8'), /prices\.mjs|ornn|index-mark/i);
  assert.throws(() => valueContract(base, flat(3), { today: '2026-10-18' }), /posted rate/, 'a series is refused, only a rate is accepted');
  assert.throws(() => valueContract(base, 0, { today: '2026-10-18' }), /posted rate/);
});

test('index display statistics live with the display: zero vol on a flat series, clamped and halved drift, weekly sampling', () => {
  const stats = seriesStats(flat(3));
  assert.deepEqual([stats.spot, stats.vol, stats.drift], [3, 0, 0]);
  const rising = flat(1).map(([date], i) => [date, Math.exp(0.01 * i)]);
  close(seriesStats(rising).rawDrift, 3.65);
  close(seriesStats(rising).drift, 0.15);
  const weeklyCycle = flat(3, 64).map(([date], i) => [date, 3 * (1 + 0.05 * Math.sin(2 * Math.PI * i / 7))]);
  assert.equal(seriesStats(weeklyCycle).volSampling, 'weekly');
  close(seriesStats(weeklyCycle).vol, 0, 1e-9);
  assert.equal(weeklyVol(flat(3, 30).map(([, p], i) => p * Math.exp(0.04 * Math.sin(i)))).volSampling, 'daily');
});

test('hazard comes from the bond price; the posted rate is regional, so only the config adjusts it', () => {
  close(hazardFromBond(78), 0.11 / 0.6);
  assert.equal(hazardFromBond(100), 0);
  assert.equal(hazardFromBond(104), 0);
  close(basisFactor('Europe', 'PCIe'), 0.85);
  assert.equal(basisFactor('Europe', 'SXM-IB'), 1);
  assert.throws(() => basisFactor('Mars', 'PCIe'));
  assert.throws(() => basisFactor('US East', 'NVL72'));
});

test('monthly slices cover the remaining window only', () => {
  const contract = { ...base, count: 2, start: '2027-03-01', end: '2027-09-01' };
  const slices = monthlySlices(contract, '2026-10-18');
  assert.deepEqual(slices.map(s => s.month), ['2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08']);
  close(slices.reduce((sum, s) => sum + s.hours, 0), 2 * 184 * 24);
  const started = monthlySlices({ ...contract, start: '2026-10-01', end: '2026-12-01' }, '2026-10-18');
  close(started.reduce((sum, s) => sum + s.hours, 0), 2 * (14 + 30) * 24);
});

test('known input: one GPU for one day, $3 posted rate, $2 contract, risk-free provider', () => {
  const result = valueContract(base, 3, { today: '2026-10-18' });
  const t = 0.5 / 365;
  close(result.value, 24 * (3 - 2) * Math.exp(-0.05 * t));
  close(result.remainingHours, 24);
  close(result.remainingCost, 48);
  close(result.forwardAvg, 3);
  assert.equal(result.postedRate, 3);
  assert.equal(result.methodVersion, METHOD_VERSION);
  assert.equal(result.asOf, '2026-10-18');
  assert.equal(result.inputs.pricePerGpuHour, 2);
  assert.equal(result.inputs.rangeSigma, RANGE_SIGMA);
});

test('credit hazard shrinks the value toward zero', () => {
  const contract = { ...base, end: '2027-10-18' };
  const safe = valueContract(contract, 3, { today: '2026-10-18' });
  const risky = valueContract({ ...contract, provider: { ...base.provider, bondPriceCents: 78 } }, 3, { today: '2026-10-18' });
  assert.ok(risky.value < safe.value && risky.value > 0);
});

test('a higher contract price gives a lower value, and a higher posted rate a higher one', () => {
  const contract = { ...base, end: '2027-04-18', count: 64 };
  const byPrice = [1.5, 2, 2.5, 3, 3.5].map(K => valueContract({ ...contract, pricePerGpuHour: K }, 3, { today: '2026-10-18' }).value);
  byPrice.slice(1).forEach((value, i) => assert.ok(value < byPrice[i]));
  const byRate = [2, 3, 4].map(rate => valueContract(contract, rate, { today: '2026-10-18' }).value);
  byRate.slice(1).forEach((value, i) => assert.ok(value > byRate[i]));
});

test('the cancel option is worth at least the take-or-pay contract', () => {
  for (const K of [1, 3, 5]) {
    const contract = { ...base, pricePerGpuHour: K, end: '2027-06-01', count: 8 };
    const takeOrPay = valueContract(contract, 3, { today: '2026-10-18' });
    const cancel = valueContract({ ...contract, termType: 'usage-with-cancel' }, 3, { today: '2026-10-18' });
    assert.ok(cancel.value >= takeOrPay.value - 1e-9);
    assert.ok(cancel.value >= 0);
  }
  assert.equal(valueContract({ ...base, pricePerGpuHour: 5, termType: 'usage-with-cancel', end: '2027-01-01' }, 3, { today: '2026-10-18' }).value, 0);
});

test('zero remaining hours value to zero', () => {
  const result = valueContract({ ...base, start: '2026-01-01', end: '2026-06-01' }, 3, { today: '2026-10-18' });
  assert.equal(result.value, 0);
  assert.equal(result.remainingHours, 0);
  assert.equal(result.remainingCost, 0);
  assert.equal(result.centsOnDollar, null);
});

test('cents on the dollar is remaining cost plus value over remaining cost', () => {
  const contract = { ...base, count: 100, end: '2027-03-01', pricePerGpuHour: 3.4 };
  const result = valueContract(contract, 3, { today: '2026-10-18' });
  close(result.centsOnDollar, (result.remainingCost + result.value) / result.remainingCost * 100);
  assert.ok(result.value < 0 && result.centsOnDollar < 100);
});

test('the range brackets the value and widens with tenor at the model volatility', () => {
  const short = valueContract({ ...base, count: 16, end: '2026-11-18' }, 3, { today: '2026-10-18' });
  const long = valueContract({ ...base, count: 16, end: '2027-10-18' }, 3, { today: '2026-10-18' });
  assert.ok(long.low < long.value && long.value < long.high);
  assert.ok((long.high - long.low) / long.value > (short.high - short.low) / short.value);
});

test('valuation history rolls the date at the same posted rate, so only the hours run off', () => {
  const contract = { ...base, start: '2026-06-01', end: '2027-06-01', count: 10 };
  const history = valuationHistory(contract, 3, { today: '2026-10-18' });
  assert.equal(history.length, 90);
  assert.equal(history.at(-1).date, '2026-10-18');
  close(history.at(-1).value, valueContract(contract, 3, { today: '2026-10-18' }).value);
  assert.ok(history[0].value > history.at(-1).value, 'fewer hours left, less value');
});

test('fleet mark uses the income approach at the posted rate with a residual and flags the loan-to-value', () => {
  const mark = fleetMark({ gpu: 'H100', units: 10, installedOn: '2026-10-18', usefulLifeMonths: 12, loanBalance: 140000 }, 3, { today: '2026-10-18' });
  let income = 0;
  for (let m = 0; m < 12; m++) income += 3 * 720 * 0.75 * Math.exp(-0.05 * (m + 0.5) / 12);
  close(mark.unitValue, income * 1.1, 1e-6);
  close(mark.fleetValue, income * 11, 1e-5);
  close(mark.ltv, 140000 / (income * 11));
  assert.equal(mark.postedRate, 3);
  assert.equal(mark.ltvStatus, 'watch');
  assert.equal(ltvStatus(0.59), 'ok');
  assert.equal(ltvStatus(0.75), 'breach');
  const spent = fleetMark({ gpu: 'A100', units: 1, installedOn: '2020-01-01', loanBalance: 1 }, 1, { today: '2026-10-18' });
  assert.equal(spent.fleetValue, 0);
  assert.equal(spent.ltvStatus, 'breach');
});
