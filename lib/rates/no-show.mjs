/** No-show calibrator (WS2 item 7): a beta prior worth 12 contracts centred on the 0.25 default, updated by a supplier's lapse record. */
import { invalid, text } from '../validate.mjs';

const PRIOR_LAPSED = 3;
const PRIOR_CONTRACTS = 12;

function counts(lapsed, n) {
  if (!Number.isInteger(n) || n < 0) throw invalid('The contract count must be a whole number of at least 0.');
  if (!Number.isInteger(lapsed) || lapsed < 0 || lapsed > n) throw invalid('Lapsed contracts must be a whole number from 0 to the contract count.');
}

/** p_no_show = (3 + lapsed) / (12 + n), over n contracts that reached claim_by, of which `lapsed` were never claimed. */
export function noShowEstimate(lapsed, n) {
  counts(lapsed, n);
  return (PRIOR_LAPSED + lapsed) / (PRIOR_CONTRACTS + n);
}

/** A proposed p_no_show for one supplier from counts passed in. It is only a proposal; nothing is written. */
export function proposeNoShow({ supplierId, lapsed, reachedClaimBy }) {
  return {
    supplierId: text(supplierId, 'Supplier'), name: 'p_no_show', value: noShowEstimate(lapsed, reachedClaimBy), source: 'calibrated',
    basis: { lapsed, reachedClaimBy, priorLapsed: PRIOR_LAPSED, priorContracts: PRIOR_CONTRACTS },
  };
}
