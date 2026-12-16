// Shared by the browser paper-order form and the server-side MCP demo.
// These are illustrative prices from the pricing engine. This module never books capacity or takes payment.
import { ceilMicro, roundHalfUp, toMicro } from './lib/money.mjs';
import { FEE_RATES } from './lib/booking/config.mjs';

export class DemoReservationError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export const DEMO_LIMITS = Object.freeze({ gpuType: 'H100', minGpus: 1, maxGpus: 8, maxGpuHours: 10000, quoteMinutes: 15 });

/** The stand-in region a free-text region preference maps to. */
export function demoRegion(text) {
  if (/europe|\beu\b|netherlands|amsterdam|london|frankfurt|paris/i.test(text)) return 'Europe';
  if (/west|oregon|california|pacific/i.test(text)) return 'US West';
  return 'US East';
}

/**
 * Checks a demo request and returns the quote-service request for it: a price cap at the supplier's posted rate for
 * gpuCount GPUs over the usage window, claimed by the default claim-by. The engine applies the section 5 window limits.
 */
export function checkDemoRequest(request, now = Date.now()) {
  const hours = request.gpuHours;
  if (!Number.isInteger(hours) || hours < 1 || hours > DEMO_LIMITS.maxGpuHours) {
    throw new DemoReservationError('INVALID_DETAILS', 'Choose between 1 and 10,000 total GPU-hours, using whole numbers.');
  }
  if (request.gpuType !== DEMO_LIMITS.gpuType || !Number.isInteger(request.gpuCount) || request.gpuCount < DEMO_LIMITS.minGpus || request.gpuCount > DEMO_LIMITS.maxGpus ||
    typeof request.region !== 'string' || request.region.trim().length < 2 || request.region.length > 80 || /[\x00-\x1f\x7f]/.test(request.region)) {
    throw new DemoReservationError('INVALID_DETAILS', 'Choose H100, between 1 and 8 GPUs, and a region preference.');
  }
  const starts = Date.parse(request.usageStartsAt);
  const ends = Date.parse(request.usageEndsAt);
  if (!Number.isFinite(starts) || !Number.isFinite(ends) || starts <= now || ends <= starts) {
    throw new DemoReservationError('INVALID_WINDOW', 'Choose a future usage window with the end after the start.');
  }
  if (ends - starts < hours / request.gpuCount * 60 * 60 * 1000) {
    throw new DemoReservationError('WINDOW_TOO_SHORT', 'The usage window is too short for these GPU-hours. Extend it, use more GPUs, or reduce the hours.');
  }
  return {
    kind: 'cap', gpuModel: DEMO_LIMITS.gpuType, region: demoRegion(request.region), gpus: request.gpuCount,
    windowStart: new Date(starts).toISOString(), windowEnd: new Date(ends).toISOString(),
  };
}

/**
 * Prices for the requested GPU-hours from a cap quote: the fee per GPU-hour times the hours, rounded up to the
 * micro-dollar, split into the price cap and the capacity reservation, with Dodona's share. Checks the budgets.
 */
export function demoPrices(request, quote) {
  const hours = request.gpuHours;
  const protection = ceilMicro(quote.fee.perGpuHour * hours);
  const priceCap = quote.output.option_share == null ? 0 : roundHalfUp(protection * quote.output.option_share);
  const compute = roundHalfUp(toMicro(quote.strike) * hours);
  const prices = {
    currency: 'USD', illustrative: true, quoteId: quote.id, modelId: quote.modelId, paramsVersion: quote.paramsVersion,
    capRatePerGpuHour: quote.strike, postedRatePerGpuHour: quote.postedRate, claimBy: quote.claimBy,
    protectionPaymentMicro: protection, priceCapMicro: priceCap, capacityReservationMicro: protection - priceCap,
    dodonaFeeMicro: roundHalfUp(protection * FEE_RATES.take), upfrontTotalMicro: protection,
    computePaymentIfUsedMicro: compute, totalIfUsedMicro: protection + compute,
    warnings: quote.warnings.map(w => w.text),
    excludes: 'Taxes and any other charges. Demo prices are not live offers or final pricing.',
  };
  for (const [field, micro, label] of [['maxUpfrontUsd', prices.upfrontTotalMicro, 'upfront amount'], ['maxTotalIfUsedUsd', prices.totalIfUsedMicro, 'total if used']]) {
    if (request[field] === undefined) continue;
    if (!Number.isFinite(request[field]) || request[field] < 0 || request[field] > 1000000) throw new DemoReservationError('INVALID_DETAILS', 'Use a valid budget between $0 and $1,000,000.');
    if (micro > Math.floor(request[field] * 1e6 + 0.000001)) {
      throw new DemoReservationError('BUDGET_EXCEEDED', `The demo ${label} is $${(micro / 1e6).toFixed(2)}, above the budget. Change the quantity or budget to continue.`);
    }
  }
  return prices;
}
