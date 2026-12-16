/**
 * Valuation method v1 for the sample contract values board: marks GPU rental contracts and GPU-backed loans against a
 * supplier's posted on-demand rate for that GPU model and region, held flat (spec 4.3 `flat`). Never an index.
 */
import { MODEL_PARAMS } from './booking/config.mjs';

export const METHOD_VERSION = 'posted-rate-v1';
export const DISCOUNT_RATE = 0.05;
export const RECOVERY_RATE = 0.4;
export const REGIONS = Object.freeze(['US East', 'US West', 'Europe']);
export const CONFIG_FACTORS = Object.freeze({ 'SXM-IB': 1, 'PCIe': 0.85 });
export const LTV_LIMITS = Object.freeze({ watch: 0.6, breach: 0.75 });
export const RESIDUAL_SHARE = 0.1;
// the value range shocks the rate by the model's volatility over the remaining tenor
export const RANGE_SIGMA = MODEL_PARAMS.sigma.value;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;
const MONTH_DAYS = 365 / 12;
const HOURS_PER_MONTH = 24 * 30;

const toMs = iso => Date.parse(iso.length === 10 ? iso + 'T00:00:00Z' : iso);
const years = (fromMs, toMsValue) => (toMsValue - fromMs) / YEAR_MS;

function checkRate(rate) {
  if (!(typeof rate === 'number' && Number.isFinite(rate) && rate > 0)) throw new Error('A posted rate must be a positive number.');
  return rate;
}

/** The posted rate is per region already, so only the hardware configuration adjusts it. The region must be known. */
export function basisFactor(region, config) {
  if (!REGIONS.includes(region)) throw new Error(`Unknown region: ${region}`);
  if (!(config in CONFIG_FACTORS)) throw new Error(`Unknown config: ${config}`);
  return CONFIG_FACTORS[config];
}

// Credit spread is half the bond's discount per year; hazard divides by loss given default.
export function hazardFromBond(bondPriceCents) {
  const spread = Math.max(0, (100 - bondPriceCents) / 100) * 0.5;
  return spread / (1 - RECOVERY_RATE);
}

// Splits the remaining window [max(today, start), end) at UTC month boundaries.
export function monthlySlices({ count, start, end }, today) {
  const todayMs = toMs(today);
  const endMs = toMs(end);
  let cursor = Math.max(todayMs, toMs(start));
  const slices = [];
  while (cursor < endMs) {
    const date = new Date(cursor);
    const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    const sliceEnd = Math.min(nextMonth, endMs);
    slices.push({ month: date.toISOString().slice(0, 7), hours: count * (sliceEnd - cursor) / HOUR_MS, t: years(todayMs, (cursor + sliceEnd) / 2) });
    cursor = sliceEnd;
  }
  return slices;
}

/**
 * Present value of the gap between the posted rate (after the hardware basis) and the contract price over the remaining
 * hours, discounted and haircut for the provider's credit. A usage-with-cancel contract floors each month's gap at zero.
 */
export function valueContract(contract, rate, { today } = {}) {
  checkRate(rate);
  const K = contract.pricePerGpuHour;
  const b = basisFactor(contract.region, contract.config);
  const hazard = hazardFromBond(contract.provider.bondPriceCents);
  const cancellable = contract.termType === 'usage-with-cancel';
  const slices = monthlySlices(contract, today);
  const presentValue = scale => slices.reduce((sum, slice) => {
    const gap = rate * scale * b - K;
    const term = cancellable ? Math.max(gap, 0) : gap;
    return sum + slice.hours * term * Math.exp(-DISCOUNT_RATE * slice.t) * Math.exp(-hazard * slice.t);
  }, 0);
  const remainingHours = slices.reduce((sum, slice) => sum + slice.hours, 0);
  const remainingCost = remainingHours * K;
  const todayMs = toMs(today);
  const tMid = remainingHours ? (years(todayMs, Math.max(todayMs, toMs(contract.start))) + years(todayMs, toMs(contract.end))) / 2 : 0;
  const shock = Math.exp(RANGE_SIGMA * Math.sqrt(tMid));
  const value = presentValue(1);
  const [low, high] = [presentValue(1 / shock), presentValue(shock)].sort((x, y) => x - y);
  return {
    value, low, high, remainingHours, remainingCost,
    centsOnDollar: remainingCost > 0 ? (remainingCost + value) / remainingCost * 100 : null,
    postedRate: rate, forwardAvg: remainingHours ? rate * b : null, hazard, methodVersion: METHOD_VERSION, asOf: today,
    inputs: { ...contract, today, basis: b, discountRate: DISCOUNT_RATE, recoveryRate: RECOVERY_RATE, midTenorYears: tMid, rangeSigma: RANGE_SIGMA },
  };
}

/** Value as of each of the last `days` days to `today`, at the same posted rate: the change is the hours running off. */
export function valuationHistory(contract, rate, { today, days = 90 } = {}) {
  const end = toMs(today);
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(end - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    const point = valueContract(contract, rate, { today: date });
    return { date, value: point.value, centsOnDollar: point.centsOnDollar };
  });
}

export function ltvStatus(ltv) {
  if (ltv < LTV_LIMITS.watch) return 'ok';
  if (ltv < LTV_LIMITS.breach) return 'watch';
  return 'breach';
}

// Income approach: discounted rental income at the posted rate over remaining useful life, plus a residual share.
export function fleetMark({ gpu, units, installedOn, utilization = 0.75, usefulLifeMonths = 48, loanBalance }, rate, { today } = {}) {
  checkRate(rate);
  const monthsUsed = Math.max(0, (toMs(today) - toMs(installedOn)) / DAY_MS / MONTH_DAYS);
  const remainingLifeMonths = Math.max(0, usefulLifeMonths - monthsUsed);
  let incomeValue = 0;
  for (let m = 0; m < remainingLifeMonths; m++) {
    const share = Math.min(1, remainingLifeMonths - m);
    const t = (m + share / 2) / 12;
    incomeValue += rate * HOURS_PER_MONTH * utilization * share * Math.exp(-DISCOUNT_RATE * t);
  }
  const residualValue = incomeValue * RESIDUAL_SHARE;
  const unitValue = incomeValue + residualValue;
  const fleetValue = unitValue * units;
  const ltv = fleetValue > 0 ? loanBalance / fleetValue : Infinity;
  return {
    postedRate: rate, remainingLifeMonths, incomeValue, residualValue, unitValue, fleetValue, loanBalance, ltv,
    ltvStatus: ltvStatus(ltv), methodVersion: METHOD_VERSION, asOf: today,
    inputs: { gpu, units, installedOn, utilization, usefulLifeMonths, loanBalance, today, discountRate: DISCOUNT_RATE },
  };
}
