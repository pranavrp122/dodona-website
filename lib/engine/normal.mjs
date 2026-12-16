/**
 * Double-precision erf, erfc and the standard normal CDF.
 * Port of W. J. Cody's rational Chebyshev approximations (CALERF, SPECFUN on netlib),
 * accurate to about 1e-16 relative in each of the three ranges.
 */

const THRESH = 0.46875;
const X_SMALL = 1.11e-16;
const X_BIG = 26.543;
const SQRPI = 5.6418958354775628695e-1;

const A = [3.16112374387056560e0, 1.13864154151050156e2, 3.77485237685302021e2, 3.20937758913846947e3, 1.85777706184603153e-1];
const B = [2.36012909523441209e1, 2.44024637934444173e2, 1.28261652607737228e3, 2.84423683343917062e3];
const C = [
  5.64188496988670089e-1, 8.88314979438837594e0, 6.61191906371416295e1, 2.98635138197400131e2,
  8.81952221241769090e2, 1.71204761263407058e3, 2.05107837782607147e3, 1.23033935479799725e3, 2.15311535474403846e-8,
];
const D = [
  1.57449261107098347e1, 1.17693950891312499e2, 5.37181101862009858e2, 1.62138957456669019e3,
  3.29079923573345963e3, 4.36261909014324716e3, 3.43936767414372164e3, 1.23033935480374942e3,
];
const P = [3.05326634961232344e-1, 3.60344899949804439e-1, 1.25781726111229246e-1, 1.60837851487422766e-2, 6.58749161529837803e-4, 1.63153871373020978e-2];
const Q = [2.56852019228982242e0, 1.87295284992346725e0, 5.27905102951428412e-1, 6.05183413124413191e-2, 2.33520497626869185e-3];

// erf(x) for |x| <= THRESH
function erfSmall(x) {
  const y = Math.abs(x);
  const ysq = y > X_SMALL ? y * y : 0;
  let num = A[4] * ysq;
  let den = ysq;
  for (let i = 0; i < 3; i++) {
    num = (num + A[i]) * ysq;
    den = (den + B[i]) * ysq;
  }
  return x * (num + A[3]) / (den + B[3]);
}

// exp(-y*y) split so the square does not lose precision
function expNegSquare(y) {
  const ysq = Math.trunc(y * 16) / 16;
  const del = (y - ysq) * (y + ysq);
  return Math.exp(-ysq * ysq) * Math.exp(-del);
}

// erfc(y) for y > THRESH
function erfcLarge(y) {
  if (y >= X_BIG) return 0;
  let result;
  if (y <= 4) {
    let num = C[8] * y;
    let den = y;
    for (let i = 0; i < 7; i++) {
      num = (num + C[i]) * y;
      den = (den + D[i]) * y;
    }
    result = (num + C[7]) / (den + D[7]);
  } else {
    const ysq = 1 / (y * y);
    let num = P[5] * ysq;
    let den = ysq;
    for (let i = 0; i < 4; i++) {
      num = (num + P[i]) * ysq;
      den = (den + Q[i]) * ysq;
    }
    result = (SQRPI - ysq * (num + P[4]) / (den + Q[4])) / y;
  }
  return expNegSquare(y) * result;
}

/** Error function. */
export function erf(x) {
  if (Number.isNaN(x)) return NaN;
  if (Math.abs(x) <= THRESH) return erfSmall(x);
  const tail = erfcLarge(Math.abs(x));
  return x > 0 ? (0.5 - tail) + 0.5 : (tail - 0.5) - 0.5;
}

/** Complementary error function, accurate in the far right tail. */
export function erfc(x) {
  if (Number.isNaN(x)) return NaN;
  if (Math.abs(x) <= THRESH) return 1 - erfSmall(x);
  const tail = erfcLarge(Math.abs(x));
  return x > 0 ? tail : 2 - tail;
}

/** Standard normal CDF, Phi(x) = 0.5 * erfc(-x / sqrt(2)). */
export function normCdf(x) {
  return 0.5 * erfc(-x / Math.SQRT2);
}
