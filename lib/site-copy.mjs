/**
 * The product sentences every public surface uses word for word: the marketing pages and guides (through renderPage's
 * <!-- COPY:name --> markers), /llms.txt, /llms-full.txt, /api/site and the MCP product text. Change them here only.
 */
import { FEE_RATES } from './booking/config.mjs';

const pct = rate => `${Math.round(rate * 1000) / 10}%`;

export const COPY = Object.freeze({
  settlement: 'Each hour you use is billed at the lower of the cap and the supplier’s posted rate for that hour.',
  fixedStrike: 'For a fixed-strike contract, where the supplier posts no on-demand rate, each claimed hour costs the cap rate.',
  claim: 'You claim the GPUs by the claim-by date, and claimed capacity is paid for the whole window whether or not you run jobs.',
  lapse: 'If you do not claim by the claim-by date, the contract lapses and the fee is kept.',
  fee: 'The buyer pays one fee, and Dodona’s share comes out of what the supplier receives.',
  feeNumbers: `Dodona’s share is ${pct(FEE_RATES.take)} of the fee the supplier keeps, ${pct(FEE_RATES.delivered_fee_rate)} of billed compute and ${pct(FEE_RATES.resale_fee_rate)} of a transfer price.`,
  refund: 'The fee is non-refundable unless the contract’s cancellation schedule says otherwise.',
  transfer: 'If you no longer need the GPUs, you can transfer the contract to a named account before the claim-by date, and the new holder takes delivery on the same terms.',
  floor: 'Price floors are indicative quotes, available by request.',
  fixedPrice: 'A fixed price needs a deposit, which is held and credited against your compute bills.',
  earlyClaim: 'An earlier claim-by date gives the supplier more notice to rent out unclaimed GPUs, so the fee is lower.',
  noIndex: 'Prices come from the supplier’s own posted on-demand rate. No third-party price index is used to price or bill a contract.',
});

/** The settlement rules in the order the product explanation uses them. */
export const HOW_IT_SETTLES = Object.freeze([COPY.settlement, COPY.fixedStrike, COPY.claim, COPY.lapse]);
