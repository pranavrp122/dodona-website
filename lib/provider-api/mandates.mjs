/**
 * Mandates: a buying account's consent for one supplier to act for it through /v1. Only the buyer, signed in, grants one
 * (on the hosted booking page) or revokes one (from its console). A mandate covers one contract, or all of the buyer's
 * contracts with that supplier. Only the current holder's mandate counts, so after a transfer the new holder's does.
 */
import { all, get, insert, newId, update } from '../db.mjs';
import { notFound, invalid } from '../validate.mjs';

export const MANDATE_SCOPES = Object.freeze(['contract', 'all']);

/** Grants `supplierId` a mandate from `buyerId` for one contract (`scope: 'contract'`) or for all of them. Returns it. */
export function grantMandate(db, { buyerId, supplierId, scope, contractId = null }, at = new Date().toISOString()) {
  if (!MANDATE_SCOPES.includes(scope)) throw invalid(`A mandate covers one of ${MANDATE_SCOPES.join(', ')}.`);
  if (scope === 'contract' && !contractId) throw invalid('A contract mandate names its contract.');
  const existing = get(db, `SELECT * FROM supplier_mandates WHERE buyer_id = ? AND supplier_id = ? AND scope = ? AND contract_id IS ? AND revoked_at IS NULL`,
    buyerId, supplierId, scope, scope === 'contract' ? contractId : null);
  if (existing) return existing;
  const row = { id: newId('md'), buyer_id: buyerId, supplier_id: supplierId, scope, contract_id: scope === 'contract' ? contractId : null, revoked_at: null };
  insert(db, 'supplier_mandates', row, at);
  return get(db, 'SELECT * FROM supplier_mandates WHERE id = ?', row.id);
}

/** True when `buyerId` has a live mandate for `supplierId` covering `contractId` (or covering every contract). */
export function hasMandate(db, { buyerId, supplierId, contractId = null }) {
  return Boolean(get(db, `SELECT 1 AS x FROM supplier_mandates WHERE buyer_id = ? AND supplier_id = ? AND revoked_at IS NULL
    AND (scope = 'all' OR (scope = 'contract' AND contract_id = ?)) LIMIT 1`, buyerId, supplierId, contractId ?? ''));
}

/** The buyer's live mandates, newest first, with the supplier's name. */
export const listMandates = (db, buyerId) => all(db, `SELECT m.*, n.name AS supplier_name FROM supplier_mandates m LEFT JOIN neoclouds n ON n.id = m.supplier_id
  WHERE m.buyer_id = ? AND m.revoked_at IS NULL ORDER BY m.created_at DESC, m.id`, buyerId).map(row => ({
  id: row.id, supplierId: row.supplier_id, supplierName: row.supplier_name ?? row.supplier_id, scope: row.scope, contractId: row.contract_id, createdAt: row.created_at,
}));

/** Revokes one of the buyer's own mandates. Another account's mandate answers not found. */
export function revokeMandate(db, buyerId, id, at = new Date().toISOString()) {
  const row = get(db, 'SELECT * FROM supplier_mandates WHERE id = ? AND buyer_id = ?', id, buyerId);
  if (!row) throw notFound('No mandate with that id.');
  if (!row.revoked_at) update(db, 'supplier_mandates', { id }, { revoked_at: at }, at);
  return { id, revoked: true };
}
