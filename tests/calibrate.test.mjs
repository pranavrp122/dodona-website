// Calibration: recovers kappa and sigma from a generated mean-reverting series, flags planted jumps, and refuses short histories.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { calibrateSeries, calibrateCsv, parseRateCsv, weeklyLogRates, INSUFFICIENT, DT } from '../lib/rates/calibrate.mjs';

const WEEK_MS = 7 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const START = Date.UTC(2000, 0, 3);
const SCRIPT = fileURLToPath(new URL('../scripts/calibrate.mjs', import.meta.url));

// mulberry32: a small seeded 32-bit generator, so every run sees the same series
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normals(seed) {
  const uniform = seeded(seed);
  return () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());
}

/** Weekly points from the exact OU transition of log rates around ln(level), with optional jumps added at given steps. */
function ouSeries({ kappa, sigma, steps, seed, level = 3, jumps = {} }) {
  const z = normals(seed);
  const b = Math.exp(-kappa * DT);
  const sd = sigma * Math.sqrt((1 - b * b) / (2 * kappa));
  const m = Math.log(level);
  let x = m;
  const points = [{ ms: START, rate: Math.exp(x) }];
  for (let w = 1; w <= steps; w++) {
    x = m + b * (x - m) + sd * z() + (jumps[w] ?? 0);
    points.push({ ms: START + w * WEEK_MS, rate: Math.exp(x) });
  }
  return points;
}

const csvOf = points => ['date,rate', ...points.map(p => `${new Date(p.ms).toISOString().slice(0, 10)},${p.rate.toFixed(6)}`)].join('\n');

test('a series with kappa 2, sigma 0.5 and no jumps over 100,000 weekly steps gives both back within 10%', () => {
  const result = calibrateSeries(ouSeries({ kappa: 2, sigma: 0.5, steps: 100_000, seed: 20261212 }));
  assert.equal(result.ok, true);
  assert.equal(result.observations, 100_001);
  const { kappa, sigma } = result.proposed;
  assert.ok(Math.abs(kappa - 2) / 2 < 0.1, `kappa ${kappa}`);
  assert.ok(Math.abs(sigma - 0.5) / 0.5 < 0.1, `sigma ${sigma}`);
  assert.equal(result.sources.kappa, 'calibrated');
  assert.equal(result.sources.sigma, 'calibrated');
});

test('planted jumps are flagged by the MAD rule and set lam, mu_j and delta_j', () => {
  const planted = { 50: 0.4, 150: 0.4, 250: 0.35, 350: 0.45, 450: 0.4 };
  const result = calibrateSeries(ouSeries({ kappa: 2, sigma: 0.3, steps: 520, seed: 7, jumps: planted }));
  assert.equal(result.ok, true);
  for (const week of Object.keys(planted).map(Number)) assert.ok(result.diagnostics.flaggedWeeks.includes(week), `week ${week} flagged`);
  const n = result.diagnostics.flaggedJumps;
  assert.ok(n >= 5 && n <= 8, `${n} flagged`);
  assert.equal(result.sources.lam, 'calibrated');
  assert.ok(Math.abs(result.proposed.lam - n / (520 / 52)) < 1e-12, 'lam is flagged changes per year');
  assert.ok(result.proposed.mu_j > 0.2, `mu_j ${result.proposed.mu_j}`);
  assert.ok(result.proposed.delta_j > 0, 'delta_j is the spread of the flagged changes');
});

test('fewer than 3 flagged changes keep the placeholder jump parameters', () => {
  const steps = 60;
  const flat = Array.from({ length: steps + 1 }, (_, w) => ({ ms: START + w * WEEK_MS, rate: 3 * (1 + 0.01 * Math.sin(w)) }));
  flat[30] = { ...flat[30], rate: 4 };
  const result = calibrateSeries(flat);
  assert.equal(result.ok, true);
  assert.ok(result.diagnostics.flaggedJumps < 3, `${result.diagnostics.flaggedJumps} flagged`);
  assert.deepEqual([result.proposed.lam, result.proposed.mu_j, result.proposed.delta_j], [2.0, 0.05, 0.1]);
  assert.deepEqual([result.sources.lam, result.sources.mu_j, result.sources.delta_j], ['placeholder', 'placeholder', 'placeholder']);
});

test('the weekly sample of a step series is the rate in effect each week', () => {
  const points = parseRateCsv('date, rate\n2026-01-01, 3.00\n2026-01-11, 3.50\n\n2026-01-15, 3.60\n');
  assert.deepEqual(weeklyLogRates(points).map(x => Math.round(Math.exp(x) * 100) / 100), [3, 3, 3.6]);
  assert.throws(() => parseRateCsv('date,rate\n2026-01-01,abc'), /Line 2/);
  assert.throws(() => parseRateCsv('2026-01-01,0'), /Line 1/);
});

test('fewer than 52 weekly observations: insufficient data, placeholders stay', () => {
  const daily = Array.from({ length: 357 }, (_, d) => `${new Date(START + d * DAY_MS).toISOString().slice(0, 10)},3.19`).join('\n');
  assert.deepEqual(calibrateCsv(daily), { ok: false, observations: 51, message: INSUFFICIENT });
  assert.equal(calibrateCsv(`${daily}\n${new Date(START + 357 * DAY_MS).toISOString().slice(0, 10)},3.19`).observations, 52);
});

test('the CLI prints a proposal it does not activate, and exits with the insufficient-data message', t => {
  const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const short = join(dir, 'short.csv');
  const long = join(dir, 'long.csv');
  writeFileSync(short, csvOf(ouSeries({ kappa: 2, sigma: 0.5, steps: 50, seed: 1 })));
  writeFileSync(long, csvOf(ouSeries({ kappa: 2, sigma: 0.5, steps: 400, seed: 2 })));
  const shortRun = spawnSync(process.execPath, [SCRIPT, short], { encoding: 'utf8' });
  assert.equal(shortRun.status, 1);
  assert.equal(shortRun.stdout.trim(), 'insufficient data, placeholders stay');
  const longRun = spawnSync(process.execPath, [SCRIPT, long], { encoding: 'utf8' });
  assert.equal(longRun.status, 0, longRun.stderr);
  const out = JSON.parse(longRun.stdout);
  assert.equal(out.status, 'proposed, not active');
  assert.deepEqual(Object.keys(out.proposed).sort(), ['delta_j', 'kappa', 'lam', 'mu_j', 'sigma']);
  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2);
});
