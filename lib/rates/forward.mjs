/** Forward curve providers (spec 4.3): each returns forward(t_years), the expected reference rate in dollars per GPU-hour. */
import { PlatformError, invalid, number } from '../validate.mjs';

export const FORWARD_TYPES = Object.freeze(['flat', 'manual', 'futures_ratio']);
const DAYS_PER_YEAR = 365;

/** Dollars per GPU-hour from a feed entry's integer micro-dollars; float maths starts here. */
export const spotFromEntry = entry => entry.rateMicro / 1e6;

const spotRate = spot => number(spot, 'Posted rate', { min: Number.MIN_VALUE });

/** `flat` (default): the latest posted rate at every horizon. */
export function flatForward(spot) {
  const rate = spotRate(spot);
  return () => rate;
}

function manualPoints(points) {
  if (!Array.isArray(points) || points.length === 0) throw invalid('A manual curve needs at least one point.');
  return points.map(([days, multiplier], i) => {
    number(days, 'Days ahead', { min: 0 });
    number(multiplier, 'Multiplier', { min: Number.MIN_VALUE });
    if (i > 0 && days <= points[i - 1][0]) throw invalid('Manual curve points must be in increasing order of days ahead.');
    return [days, multiplier];
  });
}

/** `manual`: points of [days ahead, multiplier] on the posted rate, linear between points, flat beyond the ends (spec 4.10 manual_curve). */
export function manualForward(spot, points) {
  const rate = spotRate(spot);
  const pts = manualPoints(points);
  return t => {
    const d = t * DAYS_PER_YEAR;
    if (d <= pts[0][0]) return rate * pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      const [d0, m0] = pts[i - 1];
      const [d1, m1] = pts[i];
      if (d <= d1) return rate * (m0 + (m1 - m0) * (d - d0) / (d1 - d0));
    }
    return rate * pts[pts.length - 1][1];
  };
}

/**
 * `futures_ratio`: the posted rate times index future over index spot. No index is licensed in v1, so this throws unless
 * a feed with `licensed: true`, `spot()` and `future(t_years)` is passed in.
 */
export function futuresRatioForward(spot, feed) {
  const rate = spotRate(spot);
  if (!feed?.licensed || typeof feed.spot !== 'function' || typeof feed.future !== 'function') {
    throw new PlatformError(422, 'INDEX_NOT_LICENSED', 'A futures-ratio forward needs a licensed index feed, and none is configured.');
  }
  return t => rate * feed.future(t) / feed.spot();
}

/** Picks a provider by type: { type: 'flat' } (default), { type: 'manual', points }, or { type: 'futures_ratio', feed }. */
export function forwardCurve(spot, { type = 'flat', points, feed } = {}) {
  if (type === 'flat') return flatForward(spot);
  if (type === 'manual') return manualForward(spot, points);
  if (type === 'futures_ratio') return futuresRatioForward(spot, feed);
  throw invalid(`Forward type must be one of ${FORWARD_TYPES.join(', ')}.`);
}
