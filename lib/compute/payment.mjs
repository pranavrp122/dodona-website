/**
 * Takes payment for a compute lease. Today this is the test-card check from lib/payments.mjs; a Stripe test-mode charge
 * can replace chargeLease without touching the lease code. Only the brand and last four digits ever come back.
 */
import { checkCard } from '../payments.mjs';
import { newId } from '../db.mjs';
import { PlatformError } from '../validate.mjs';

/** Charges `amount` USD to `card`. Returns { paymentRef, brand, last4 }; a declined card throws a 402. */
export function chargeLease({ card, amount, nowMs }) {
  const { brand, last4, declined } = checkCard(card, nowMs);
  if (declined) throw new PlatformError(402, declined.code, declined.message);
  if (!(amount > 0)) throw new PlatformError(400, 'invalid', 'There is nothing to charge.');
  return { paymentRef: newId('cpay'), brand, last4 };
}
