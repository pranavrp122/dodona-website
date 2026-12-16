/**
 * Compute pool pricing. The buyer pays one price: the compute and the card processing line, which is still a placeholder.
 * Dodona's share (decision D6) is the delivered-compute fee rate of the compute amount, taken from the supplier's side,
 * never added to the buyer's total. Every fee rule for compute leases lives in this one file.
 */
import { FEE_RATES } from '../booking/config.mjs';
import { roundCents } from '../validate.mjs';

const DEFAULT_RATE = 0.029;
const DEFAULT_FIXED = 0.30;
export const DELIVERED_FEE_RATE = FEE_RATES.delivered_fee_rate;

// a setting that is missing or not a sensible number falls back to the default
function setting(value, fallback, max) {
  const n = Number(value);
  return value === undefined || value === '' || !Number.isFinite(n) || n < 0 || n >= max ? fallback : n;
}

/** The card processing settings: COMPUTE_PROCESSING_RATE (a share, below 1) and COMPUTE_PROCESSING_FIXED (USD). */
export function processingSettings(environment = process.env) {
  return { rate: setting(environment.COMPUTE_PROCESSING_RATE, DEFAULT_RATE, 1), fixed: setting(environment.COMPUTE_PROCESSING_FIXED, DEFAULT_FIXED, 100) };
}

const SETTINGS = processingSettings();

/**
 * The buyer's price for a lease: compute plus a processing line grossed up so that after the processor takes
 * rate × total + fixed, the compute amount is left. platformFee is Dodona's share of the compute amount, paid out of
 * supplierProceeds; it is not part of the buyer's total.
 */
export function quoteLease({ hourlyPrice, hours }, { rate, fixed } = SETTINGS) {
  const computeTotal = roundCents(hourlyPrice * hours);
  const processingFee = roundCents((computeTotal + fixed) / (1 - rate) - computeTotal);
  const platformFee = roundCents(computeTotal * DELIVERED_FEE_RATE);
  return { computeTotal, processingFee, total: roundCents(computeTotal + processingFee), platformFee, supplierProceeds: roundCents(computeTotal - platformFee), platformFeeRate: DELIVERED_FEE_RATE };
}
