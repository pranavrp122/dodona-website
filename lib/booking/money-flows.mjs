/**
 * The money rules of spec 3.6 in integer micro-dollars, pure. Fees round up (done by the engine), refunds and remedies
 * round down, splits round half up with the supplier taking the remainder (D9). No rule here pays anyone from a market
 * price; the only price-based amount is make-whole on a delivery failure.
 */
import { roundHalfUp } from '../money.mjs';
import { FEE_RATES, LIFECYCLE_PARAMS } from './config.mjs';

// absorbs float noise so an exact product does not lose a unit when rounded down
const EPSILON = 1e-6;
const floorUnits = value => Math.floor(value + EPSILON) + 0;

/** The advance tier for a supplier's count of clean deliveries: the highest tier it has reached. */
export function tierFraction(cleanDeliveries, tiers = LIFECYCLE_PARAMS.advance_tiers.value) {
  return [...tiers].sort((a, b) => a.min_clean_deliveries - b.min_clean_deliveries)
    .filter(t => cleanDeliveries >= t.min_clean_deliveries).at(-1)?.fraction ?? 0;
}

/** advance_fraction = min(tier fraction, 1 − the largest refund fraction in the cancellation schedule). */
export function advanceFraction(tier, schedule) {
  const maxRefund = Math.max(0, ...schedule.map(row => row.refund_fraction));
  return Math.min(tier, 1 - maxRefund);
}

/** The share of the supplier's fee paid at booking. */
export const advanceAmount = (fraction, supplierFeeMicro) => roundHalfUp(fraction * supplierFeeMicro);

/**
 * Dodona's share of a fee. take_rate: half up of `take` × fee. bps_notional: a basis-point fee on the cap notional
 * (cap rate × GPU-hours) instead, never more than the fee itself.
 */
export function platformShare(feeMicro, { plan = 'take_rate', bps = null, notionalMicro = 0 } = {}) {
  if (plan === 'bps_notional') return Math.min(roundHalfUp(notionalMicro * bps / 10_000), feeMicro);
  return roundHalfUp(feeMicro * FEE_RATES.take);
}

/**
 * The split of a retained fee at a terminal state: Dodona's share as above (for bps_notional, the booking-time figure
 * scaled by the share of the fee retained), the supplier the remainder.
 */
export function retainedSplit({ feeTotalMicro, refundsMicro, plan = 'take_rate', bps = null, notionalMicro = 0 }) {
  const retained = feeTotalMicro - refundsMicro;
  const platform = plan === 'bps_notional'
    ? roundHalfUp(platformShare(feeTotalMicro, { plan, bps, notionalMicro }) * (feeTotalMicro === 0 ? 0 : retained / feeTotalMicro))
    : platformShare(retained);
  return { retained, platform, supplier: retained - platform };
}

/** The refund fraction in force `daysBefore` days before claim-by: the row with the largest threshold reached. */
export function refundFraction(schedule, daysBefore) {
  return [...schedule].sort((a, b) => b.min_days_before_claim_by - a.min_days_before_claim_by)
    .find(row => daysBefore >= row.min_days_before_claim_by)?.refund_fraction ?? 0;
}

/** refund = floor(refund_fraction × fee_total). */
export const cancellationRefund = (feeTotalMicro, fraction) => floorUnits(feeTotalMicro * fraction);

/** Compute invoices: Dodona takes delivered_fee_rate (half up), the supplier the remainder. */
export function computeSplit(billedMicro) {
  const platform = roundHalfUp(billedMicro * FEE_RATES.delivered_fee_rate);
  return { platform, supplier: billedMicro - platform };
}

/** A transfer price: Dodona takes resale_fee_rate (half up), the seller the remainder. */
export function transferSplit(priceMicro) {
  const platform = roundHalfUp(priceMicro * FEE_RATES.resale_fee_rate);
  return { platform, seller: priceMicro - platform };
}

/** Delivery failure fee refund = floor(fee_total × U / quantity_gpu_hours). */
export const failureFeeRefund = (feeTotalMicro, undeliveredGpuHours, quantityGpuHours) =>
  floorUnits(feeTotalMicro * (undeliveredGpuHours / quantityGpuHours));

/**
 * Make-whole for one hour = undelivered × max(replacement − billed rate, 0), with
 * replacement = min(documented replacement rate, rate_cap_multiple × cap rate). Unrounded; the total rounds down.
 */
export function makeWholeHour(undeliveredGpuHours, billedRateMicro, { replacementRateMicro, capRateMicro, rateCapMultiple }) {
  if (replacementRateMicro == null || undeliveredGpuHours <= 0) return 0;
  const replacement = Math.min(replacementRateMicro, rateCapMultiple * capRateMicro);
  return undeliveredGpuHours * Math.max(replacement - billedRateMicro, 0);
}

export const roundDown = floorUnits;

/**
 * Who gets what is left in escrow at a terminal state, after Dodona's share: the buyer's remedies first (refunds and
 * make-whole, netted against the supplier), the supplier the rest. A remedy escrow cannot cover is a receivable from
 * the supplier; Dodona never funds it.
 */
export function terminalPayout({ availableMicro, buyerOwedMicro }) {
  const toBuyer = Math.max(0, Math.min(buyerOwedMicro, availableMicro));
  return { toBuyer, toSupplier: availableMicro - toBuyer, receivable: buyerOwedMicro - toBuyer };
}
