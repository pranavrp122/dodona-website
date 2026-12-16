/**
 * Fee plans per supplier (spec WS4): `take_rate` (the default, D6) takes 15% of the retained fee; `bps_notional` replaces
 * it with a basis-point fee on the cap notional at booking. A supplier without a row uses the configured default.
 */
import { get, insert, update } from '../db.mjs';
import { invalid, text } from '../validate.mjs';
import { FEE_PLANS, DEFAULT_FLAGS } from './config.mjs';

/** Sets a supplier's fee plan. bps is required for bps_notional and ignored for take_rate. */
export function setFeePlan(db, supplierId, { plan, bps = null }, at = new Date().toISOString()) {
  const id = text(supplierId, 'Supplier');
  if (!FEE_PLANS.includes(plan)) throw invalid(`Fee plan must be one of ${FEE_PLANS.join(', ')}.`);
  if (plan === 'bps_notional' && !(Number.isInteger(bps) && bps >= 0 && bps <= 10_000)) throw invalid('bps must be a whole number from 0 to 10000.');
  const row = { plan, bps: plan === 'bps_notional' ? bps : null };
  if (get(db, 'SELECT 1 AS x FROM supplier_fee_plans WHERE supplier_id = ?', id)) update(db, 'supplier_fee_plans', { supplier_id: id }, row, at);
  else insert(db, 'supplier_fee_plans', { supplier_id: id, ...row }, at);
  return feePlanFor(db, id);
}

/** The fee plan a supplier's next booking uses. */
export function feePlanFor(db, supplierId) {
  const row = get(db, 'SELECT plan, bps FROM supplier_fee_plans WHERE supplier_id = ?', supplierId);
  return row ? { plan: row.plan, bps: row.bps } : { plan: DEFAULT_FLAGS.FEE_PLAN, bps: null };
}
