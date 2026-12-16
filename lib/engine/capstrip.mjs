/**
 * Cap-strip pricing model `capstrip-ou-jump-v1`: a line-by-line port of the normative Python in spec 4.10.
 * Pure: no I/O, no clock, no randomness. Instants are epoch milliseconds (UTC); horizons are years of 365 days.
 * Model params p = { sigma, kappa, lam, mu_j, delta_j }; commercial c = { p_no_show, loss_max, tau_days, supplier_markup, take, min_fee }.
 */
import { normCdf } from './normal.mjs';
import { ceilMicro, roundHalfUp } from '../money.mjs';

export const YEAR_SECONDS = 365 * 24 * 3600;
export const N_MAX = 60;

const DAY_MS = 24 * 3600 * 1000;

/** Undiscounted call on forward F, strike K, total stdev v (not annualised). */
export function black76Call(F, K, v) {
  if (v < 1e-12) return Math.max(F - K, 0);
  const d1 = (Math.log(F / K) + 0.5 * v * v) / v;
  return F * normCdf(d1) - K * normCdf(d1 - v);
}

/** Variance of log price at horizon t (years) under mean reversion speed kappa. */
export function ouVariance(sigma, kappa, t) {
  if (kappa < 1e-8) return sigma * sigma * t;
  return sigma * sigma * (1 - Math.exp(-2 * kappa * t)) / (2 * kappa);
}

/** Value per GPU-hour of max(P_t - K, 0), E[P_t] = F. */
export function caplet(F, K, t, p) {
  if (t <= 0) return Math.max(F - K, 0);
  const v2 = ouVariance(p.sigma, p.kappa, t);
  if (p.lam <= 0) return black76Call(F, K, Math.sqrt(v2));
  const k = Math.exp(p.mu_j + 0.5 * p.delta_j ** 2) - 1;
  const lt = p.lam * t;
  let w = Math.exp(-lt);
  let total = 0;
  const comp = Math.exp(-p.lam * k * t);
  for (let n = 0; n <= N_MAX; n++) {
    const Fn = F * comp * (1 + k) ** n;
    total += w * black76Call(Fn, K, Math.sqrt(v2 + n * p.delta_j ** 2));
    w *= lt / (n + 1);
  }
  return total;
}

/** Value per GPU-hour of max(K - P_t, 0), by put-call parity. */
export function floorlet(F, K, t, p) {
  return caplet(F, K, t, p) - (F - K);
}

/** Model probability that the rate at horizon t is above K. */
export function probItm(F, K, t, p) {
  if (t <= 0) return F > K ? 1 : 0;
  const v2 = ouVariance(p.sigma, p.kappa, t);
  const lam = Math.max(p.lam, 0);
  const k = Math.exp(p.mu_j + 0.5 * p.delta_j ** 2) - 1;
  const lt = lam * t;
  let w = Math.exp(-lt);
  const comp = Math.exp(-lam * k * t);
  let total = 0;
  for (let n = 0; n <= N_MAX; n++) {
    const Fn = F * comp * (1 + k) ** n;
    const s = Math.sqrt(v2 + n * p.delta_j ** 2);
    if (s < 1e-12) total += w * (Fn > K ? 1 : 0);
    else total += w * normCdf((Math.log(Fn / K) - 0.5 * s * s) / s);
    w *= lt / (n + 1);
  }
  return total;
}

/** Consecutive 24 h buckets from window start; returns [[t_years, weight]]. */
export function buckets(asOf, start, end) {
  const total = (end - start) / 1000;
  const out = [];
  let cur = start;
  while (cur < end) {
    const nxt = Math.min(cur + DAY_MS, end);
    const mid = cur + (nxt - cur) / 2;
    const t = Math.max((mid - asOf) / 1000, 0) / YEAR_SECONDS;
    out.push([t, (nxt - cur) / 1000 / total]);
    cur = nxt;
  }
  return out;
}

const sum = (items, fn) => items.reduce((acc, item) => acc + fn(item), 0);

/** Flat lognormal vol, no mean reversion or jumps, at which the caplet strip alone equals target; null if none. */
export function impliedFlatVol(bks, fwd, K, target) {
  const val = s => sum(bks, ([t, w]) => w * black76Call(fwd(t), K, s * Math.sqrt(t)));
  if (target <= val(1e-6) + 1e-15) return null;
  let lo = 1e-6;
  let hi = 20;
  if (val(hi) < target) return null;
  for (let i = 0; i < 200; i++) {
    const m = 0.5 * (lo + hi);
    if (val(m) < target) lo = m;
    else hi = m;
  }
  return 0.5 * (lo + hi);
}

/** Central differences on the option leg. delta: per $1 parallel move in the forward. vega: per 1.00 of sigma. */
export function greeksCap(bks, fwd, K, p, fAvg) {
  const opt = (scale, sigma) => {
    const q = { sigma, kappa: p.kappa, lam: p.lam, mu_j: p.mu_j, delta_j: p.delta_j };
    return sum(bks, ([t, w]) => w * caplet(scale * fwd(t), K, t, q));
  };
  const delta = (opt(1.01, p.sigma) - opt(0.99, p.sigma)) / (0.02 * fAvg);
  const vega = (opt(1.0, p.sigma + 0.01) - opt(1.0, p.sigma - 0.01)) / 0.02;
  return { delta, vega };
}

/** Fee build of 4.6 in integer micro-dollars. option_share is null when cost is zero. */
export function feeBuild(option, reservation, Q, K, c) {
  const cost = option + reservation;
  const gross = Math.max(cost * (1 + c.supplier_markup) / (1 - c.take), c.min_fee);
  const feeTotalMicro = ceilMicro(gross * Q, 'fee_total');
  const platformFeeMicro = roundHalfUp(feeTotalMicro * c.take);
  return {
    option_leg: option, reservation_leg: reservation, cost, gross,
    fee_total_micro: feeTotalMicro, platform_fee_micro: platformFeeMicro,
    supplier_fee_micro: feeTotalMicro - platformFeeMicro,
    option_share: cost > 0 ? option / cost : null, break_even: K + gross,
  };
}

/** reference.type = supplier_posted: each hour billed at min(cap, posted rate). */
export function quoteCap(asOf, start, end, claimBy, gpus, K, fwd, p, c) {
  const bks = buckets(asOf, start, end);
  const Q = gpus * (end - start) / 1000 / 3600;
  const option = sum(bks, ([t, w]) => w * caplet(fwd(t), K, t, p));
  const fAvg = sum(bks, ([t, w]) => w * fwd(t));
  const leadDays = (start - claimBy) / 1000 / 86400;
  const reservation = c.p_no_show * c.loss_max * Math.exp(-leadDays / c.tau_days) * fAvg;
  const out = { quantity_gpu_hours: Q, n_buckets: bks.length, f_avg: fAvg, lead_days: leadDays, ...feeBuild(option, reservation, Q, K, c) };
  const intrinsic = sum(bks, ([t, w]) => w * Math.max(fwd(t) - K, 0));
  const { delta, vega } = greeksCap(bks, fwd, K, p, fAvg);
  return { ...out, intrinsic, in_the_money: intrinsic > 0, implied_flat_vol: impliedFlatVol(bks, fwd, K, out.gross), delta, vega };
}

/** reference.type = fixed_strike: a claimed hour is billed at the cap. One claim decision at claim_by. */
export function quoteCapFixedStrike(asOf, start, end, claimBy, gpus, K, fwd, p, c) {
  const bks = buckets(asOf, start, end);
  const Q = gpus * (end - start) / 1000 / 3600;
  const fAvg = sum(bks, ([t, w]) => w * fwd(t));
  const tC = Math.max((claimBy - asOf) / 1000, 0) / YEAR_SECONDS;
  const leadDays = (start - claimBy) / 1000 / 86400;
  const option = caplet(fAvg, K, tC, p);
  const pItm = probItm(fAvg, K, tC, p);
  const pUnclaimed = 1 - (1 - c.p_no_show) * pItm;
  const reservation = pUnclaimed * c.loss_max * Math.exp(-leadDays / c.tau_days) * fAvg;
  const out = {
    quantity_gpu_hours: Q, n_buckets: bks.length, f_avg: fAvg, lead_days: leadDays, t_claim_years: tC,
    p_itm: pItm, p_unclaimed: pUnclaimed, ...feeBuild(option, reservation, Q, K, c),
  };
  const one = [[tC, 1]];
  const flat = () => fAvg;
  const intrinsic = Math.max(fAvg - K, 0);
  const { delta, vega } = greeksCap(one, flat, K, p, fAvg);
  return { ...out, intrinsic, in_the_money: intrinsic > 0, implied_flat_vol: impliedFlatVol(one, flat, K, out.gross), delta, vega };
}

/** points: [[days_ahead, multiplier]] sorted; linear interpolation, flat extrapolation. */
export function manualCurve(spot, points) {
  return t => {
    const d = t * 365;
    if (d <= points[0][0]) return spot * points[0][1];
    for (let i = 0; i + 1 < points.length; i++) {
      const [d0, m0] = points[i];
      const [d1, m1] = points[i + 1];
      if (d <= d1) return spot * (m0 + (m1 - m0) * (d - d0) / (d1 - d0));
    }
    return spot * points[points.length - 1][1];
  };
}

/** Fixed price: forward plus margin, rounded up to the cent; deposit rounded up to the micro-dollar. */
export function quoteFixed(asOf, start, end, gpus, fwd, forwardMargin = 0.03, depositRate = 0.10) {
  const bks = buckets(asOf, start, end);
  const Q = gpus * (end - start) / 1000 / 3600;
  const fAvg = sum(bks, ([t, w]) => w * fwd(t));
  const fixedRateMicro = Math.ceil(fAvg * (1 + forwardMargin) * 100 - 1e-9) * 10_000;
  const depositMicro = Math.ceil(depositRate * fixedRateMicro * Q - 1e-6);
  return { quantity_gpu_hours: Q, f_avg: fAvg, fixed_rate_micro: fixedRateMicro, deposit_micro: depositMicro };
}

/** Indicative only. Per GPU-hour value of max(K - P_t, 0) averaged over the window. */
export function floorIndicative(asOf, start, end, K, fwd, p) {
  return sum(buckets(asOf, start, end), ([t, w]) => w * floorlet(fwd(t), K, t, p));
}
