/**
 * Compute pool pricing. Placeholder rules, to be replaced once the real fee and payment design lands: every fee rule
 * for compute leases lives in this one file so the swap touches nothing else.
 */
import { PLATFORM_FEE_SHARE } from '../pricing.mjs';
import { roundCents } from '../validate.mjs';

const DEFAULT_RATE = 0.029;
const DEFAULT_FIXED = 0.30;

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
 * The buyer's price for a lease. The platform fee is the platform share on top of the compute cost; the processing fee
 * is grossed up so that after the processor takes rate × total + fixed, the subtotal is left.
 */
export function quoteLease({ hourlyPrice, hours }, { rate, fixed } = SETTINGS) {
  const computeTotal = roundCents(hourlyPrice * hours);
  const platformFee = roundCents(computeTotal * PLATFORM_FEE_SHARE);
  const subtotal = roundCents(computeTotal + platformFee);
  const processingFee = roundCents((subtotal + fixed) / (1 - rate) - subtotal);
  return { computeTotal, platformFee, processingFee, total: roundCents(subtotal + processingFee) };
}
