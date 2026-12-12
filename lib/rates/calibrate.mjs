/**
 * Calibration maths (WS2 item 6): proposes model parameters from a posted-rate history. It never activates them.
 * Weekly log rates with dt = 1/52, MAD jump flagging, then an AR(1) fit of the diffusion on the unflagged steps.
 */
import { PARAM_DEFAULTS } from './params-store.mjs';

export const DT = 1 / 52;
export const MIN_WEEKS = 52;
export const MIN_JUMPS = 3;
export const MAX_KAPPA = 12;
export const INSUFFICIENT = 'insufficient data, placeholders stay';
const WEEK_MS = 7 * 24 * 3600 * 1000;
const MAD_SCALE = 1.4826;
const JUMP_MADS = 3;

/** Parses `date, rate` lines (a header line and blank or # lines are skipped) into points sorted by time. */
export function parseRateCsv(csv) {
  const points = [];
  csv.split(/\r?\n/).forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const [date, rate, ...rest] = trimmed.split(',').map(s => s.trim());
    const ms = Date.parse(date);
    const value = Number(rate);
    if (points.length === 0 && Number.isNaN(ms) && Number.isNaN(value)) return;
    if (rest.length || !Number.isFinite(ms) || !(Number.isFinite(value) && value > 0)) throw new Error(`Line ${i + 1} needs a date and a positive rate.`);
    points.push({ ms, rate: value });
  });
  return points.sort((a, b) => a.ms - b.ms);
}

/** Samples the step series every 7 days from its first date: each sample is the last rate at or before that time. Returns log rates. */
export function weeklyLogRates(points) {
  if (!points.length) return [];
  const out = [];
  let j = 0;
  for (let t = points[0].ms; t <= points[points.length - 1].ms; t += WEEK_MS) {
    while (j + 1 < points.length && points[j + 1].ms <= t) j++;
    out.push(Math.log(points[j].rate));
  }
  return out;
}

const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length;

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function sampleSd(xs) {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Flags weekly changes with |r - median| > 3 * 1.4826 * MAD. */
export function flagJumps(changes) {
  const med = median(changes);
  const mad = median(changes.map(r => Math.abs(r - med)));
  const threshold = JUMP_MADS * MAD_SCALE * mad;
  return { median: med, mad, threshold, flagged: changes.map(r => Math.abs(r - med) > threshold) };
}

/** OLS of x[w+1] = a + b*x[w] + e over the given pairs, with the residual variance on n - 2 degrees of freedom. */
export function fitAr1(pairs) {
  const mx = mean(pairs.map(p => p[0]));
  const my = mean(pairs.map(p => p[1]));
  let sxy = 0;
  let sxx = 0;
  for (const [x, y] of pairs) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
  // a constant level gives no slope to fit; b = 0 falls into the no-mean-reversion branch below
  const b = sxx > 0 ? sxy / sxx : 0;
  const a = my - b * mx;
  const ssr = pairs.reduce((s, [x, y]) => s + (y - a - b * x) ** 2, 0);
  return { a, b, residualVariance: ssr / Math.max(pairs.length - 2, 1) };
}

/** kappa and sigma from the AR(1) slope and residual variance, per the WS2 item 6 formulas and clamps. */
export function diffusionParams({ b, residualVariance }) {
  if (b >= 1 || b <= 0) return { kappa: 0, sigma: Math.sqrt(residualVariance / DT) };
  const kappa = Math.min(Math.max(-Math.log(b) / DT, 0), MAX_KAPPA);
  return { kappa, sigma: Math.sqrt(residualVariance * 2 * kappa / (1 - b * b)) };
}

/** Proposes { sigma, kappa, lam, mu_j, delta_j } with a source per value, or { ok: false } under 52 weekly observations. */
export function calibrateSeries(points) {
  const x = weeklyLogRates(points);
  if (x.length < MIN_WEEKS) return { ok: false, observations: x.length, message: INSUFFICIENT };
  const changes = x.slice(1).map((v, w) => v - x[w]);
  const jumps = flagJumps(changes);
  const jumpSizes = changes.filter((_, w) => jumps.flagged[w]);
  const years = changes.length * DT;
  // removing a jump drops that step from the fit, so every pair left is a true one-week transition
  const pairs = changes.flatMap((_, w) => (jumps.flagged[w] ? [] : [[x[w], x[w + 1]]]));
  const ar = fitAr1(pairs);
  const { kappa, sigma } = diffusionParams(ar);
  const enoughJumps = jumpSizes.length >= MIN_JUMPS;
  const d = PARAM_DEFAULTS.model;
  const jumpSource = enoughJumps ? 'calibrated' : 'placeholder';
  return {
    ok: true,
    observations: x.length,
    proposed: {
      sigma, kappa,
      lam: enoughJumps ? jumpSizes.length / years : d.lam,
      mu_j: enoughJumps ? mean(jumpSizes) : d.mu_j,
      delta_j: enoughJumps ? sampleSd(jumpSizes) : d.delta_j,
    },
    sources: { sigma: 'calibrated', kappa: 'calibrated', lam: jumpSource, mu_j: jumpSource, delta_j: jumpSource },
    diagnostics: {
      flaggedJumps: jumpSizes.length, flaggedWeeks: changes.flatMap((_, w) => (jumps.flagged[w] ? [w + 1] : [])),
      jumpThreshold: jumps.threshold, mad: jumps.mad, ar1: ar, years,
    },
  };
}

export const calibrateCsv = csv => calibrateSeries(parseRateCsv(csv));
