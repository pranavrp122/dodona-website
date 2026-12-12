/**
 * Integer money in micro-dollars (1e-6 USD), decision D9.
 * Pricing math stays float64 and converts here once: fees round up, refunds round down,
 * splits round half up with the supplier taking the remainder.
 */

export const MICRO_PER_DOLLAR = 1_000_000;

// absorbs float noise so an amount that is exact in micro-dollars does not move a unit
const EPSILON_MICRO = 1e-6;

/** Throws unless the value is a safe integer number of micro-dollars. */
export function assertMicro(value, label = 'amount') {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be a safe integer of micro-dollars, got ${value}`);
  return value;
}

function finiteMicro(dollars, label) {
  if (typeof dollars !== 'number' || !Number.isFinite(dollars)) throw new RangeError(`${label} must be a finite number of dollars, got ${dollars}`);
  return dollars * MICRO_PER_DOLLAR;
}

/** Nearest micro-dollar, for converting an exact dollar figure at the boundary. */
export function toMicro(dollars, label = 'amount') {
  return assertMicro(roundHalfUp(finiteMicro(dollars, label)), label);
}

/** Rounds up to the micro-dollar, for fees. Same rule as the reference `ceil(x * 1e6 - 1e-6)`. */
export function ceilMicro(dollars, label = 'fee') {
  // + 0 turns the -0 of ceil(-epsilon) into 0
  return assertMicro(Math.ceil(finiteMicro(dollars, label) - EPSILON_MICRO) + 0, label);
}

/** Rounds down to the micro-dollar, for refunds. */
export function floorMicro(dollars, label = 'refund') {
  return assertMicro(Math.floor(finiteMicro(dollars, label) + EPSILON_MICRO), label);
}

/** Rounds a value already in micro-dollar units half up, as the reference `floor(x + 0.5)`. */
export function roundHalfUp(micro) {
  return Math.floor(micro + 0.5);
}

/** Splits a total by a platform share: platform rounds half up, the supplier gets the remainder. */
export function splitHalfUp(totalMicro, share) {
  assertMicro(totalMicro, 'total');
  if (!(share >= 0 && share <= 1)) throw new RangeError(`share must be in [0, 1], got ${share}`);
  const platform = assertMicro(roundHalfUp(totalMicro * share), 'platform share');
  return { platform, supplier: totalMicro - platform };
}

/** Micro-dollars to float dollars, for display and model maths only. */
export function toDollars(micro) {
  return assertMicro(micro) / MICRO_PER_DOLLAR;
}

const withCommas = digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Formats micro-dollars as `$1,234.56`, rounding half up to `decimals` (0 to 6) with integer arithmetic. */
export function formatDollars(micro, decimals = 2) {
  assertMicro(micro);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 6) throw new RangeError(`decimals must be 0 to 6, got ${decimals}`);
  const abs = Math.abs(micro);
  const scale = 10 ** (6 - decimals);
  const units = Math.floor((abs + scale / 2) / scale);
  const whole = Math.floor(units / 10 ** decimals);
  const frac = units % 10 ** decimals;
  const sign = micro < 0 && units > 0 ? '-' : '';
  const fracText = decimals > 0 ? `.${String(frac).padStart(decimals, '0')}` : '';
  return `${sign}$${withCommas(String(whole))}${fracText}`;
}
