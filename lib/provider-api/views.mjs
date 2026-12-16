/**
 * What a supplier is shown: the public contract object (the same in /v1 answers and in webhook payloads), usage records,
 * and event data with every account named by an opaque per-supplier reference instead of its internal id. Nothing here
 * carries the fee plan, another party's ledger figures or an internal account id.
 */
import { randomBytes } from 'node:crypto';
import { get } from '../db.mjs';
import { escrowSummary } from '../booking/escrow.mjs';

const REF = /^acct_[0-9a-f]{20}$/;

/** The reference `supplierId` sees for an account, made the first time that supplier sees it. */
export function accountRef(db, supplierId, accountId, at = new Date().toISOString()) {
  if (!accountId) return null;
  const known = get(db, 'SELECT ref FROM account_refs WHERE supplier_id = ? AND account_id = ?', supplierId, accountId);
  if (known) return known.ref;
  const ref = `acct_${randomBytes(10).toString('hex')}`;
  db.prepare('INSERT INTO account_refs (supplier_id, account_id, ref, created_at) VALUES (?, ?, ?, ?)').run(supplierId, accountId, ref, at);
  return ref;
}

/** The account behind one of `supplierId`'s references, or null. Another supplier's reference never resolves. */
export function accountForRef(db, supplierId, ref) {
  if (typeof ref !== 'string' || !REF.test(ref)) return null;
  return get(db, 'SELECT account_id FROM account_refs WHERE supplier_id = ? AND ref = ?', supplierId, ref)?.account_id ?? null;
}

/** A contract as the supplier sees it (spec 3.1): money in integer micro-dollars, times in UTC ISO, escrow from the ledger. */
export function apiContract(db, row) {
  const escrow = escrowSummary(db, row.id);
  const ref = id => accountRef(db, row.supplier_id, id);
  return {
    object: 'contract', id: row.id, kind: row.kind, status: row.status, supplier_id: row.supplier_id, buyer_ref: ref(row.buyer_id), holder_ref: ref(row.holder_id),
    delivery_spec: {
      gpu_model: row.gpu_model, variant: row.variant, gpus: row.gpus, gpus_per_node: row.gpus_per_node, claim_increment_gpus: row.claim_increment_gpus,
      interconnect: row.interconnect, region: row.region, min_availability: row.min_availability,
    },
    window_start: row.window_start, window_end: row.window_end, claim_by: row.claim_by, quantity_gpu_hours: row.quantity_gpu_hours, claimed_gpus: row.claimed_gpus,
    cap_rate_micro: row.cap_rate_micro, fixed_rate_micro: row.fixed_rate_micro,
    reference: row.reference_type ? { type: row.reference_type, rate_feed_id: row.rate_feed_id } : null,
    fee_total_micro: row.fee_total_micro, platform_fee_micro: row.platform_fee_micro, supplier_fee_micro: row.supplier_fee_micro, deposit_micro: row.deposit_micro,
    escrow: { advance_fraction: row.advance_fraction, held_micro: escrow.held, advanced_micro: escrow.advanced, released_micro: escrow.released, refunded_micro: escrow.refunded },
    cancellation_schedule: JSON.parse(row.cancellation_schedule_json), make_whole: JSON.parse(row.make_whole_json), replacement_rate_micro: row.replacement_rate_micro,
    quote_id: row.quote_id, model_id: row.model_id, params_version: row.params_version, created_at: row.created_at, updated_at: row.updated_at,
  };
}

/** One hour's usage record as the supplier sees it. */
export const usageView = u => ({
  object: 'usage_record', contract_id: u.contract_id, hour_start: u.hour_start, available_gpu_hours: u.available_gpu_hours,
  disputed: u.disputed === 1 || u.disputed === true, created_at: u.created_at, updated_at: u.updated_at,
});

// the settlement figures that concern the supplier, renamed as the API names money
const STATEMENT_FIELDS = [
  ['failed', 'failed'], ['billedMicro', 'billed_micro'], ['claimedGpuHours', 'claimed_gpu_hours'], ['deliveredGpuHours', 'delivered_gpu_hours'],
  ['undeliveredGpuHours', 'undelivered_gpu_hours'], ['feeRefundMicro', 'fee_refund_micro'], ['makeWholeMicro', 'make_whole_micro'],
  ['retainedFeeMicro', 'retained_fee_micro'], ['platformFeeMicro', 'platform_fee_micro'], ['supplierFeeMicro', 'supplier_fee_micro'],
  ['computePlatformMicro', 'compute_platform_micro'], ['computeSupplierMicro', 'compute_supplier_micro'], ['supplierPaidMicro', 'supplier_paid_micro'],
  ['receivableMicro', 'receivable_micro'],
];

// fields of event data passed on as they are; anything else is left out
const PLAIN_FIELDS = ['refund_micro', 'reason', 'transfer_id'];

/**
 * Event data as `supplierId` may see it. A contract becomes the public contract object (read fresh, so it matches what
 * GET /v1/contracts/{id} answers), an account id becomes a reference, and only known fields pass. Quote events, which
 * carry no contract, are passed as they are.
 */
export function publicEventData(db, supplierId, data, at) {
  if (!data || typeof data !== 'object' || !data.contract) return data;
  const row = get(db, 'SELECT * FROM contracts WHERE id = ?', data.contract.id);
  if (!row || row.supplier_id !== supplierId) return {};
  const out = { contract: apiContract(db, row) };
  for (const field of PLAIN_FIELDS) if (data[field] !== undefined) out[field] = data[field];
  if (data.from_holder_id !== undefined) out.from_holder_ref = accountRef(db, supplierId, data.from_holder_id, at);
  if (data.usage) out.usage = usageView(data.usage);
  if (data.payout) out.payout = { amount_micro: data.payout.amount_micro, reason: data.payout.reason };
  if (data.statement) out.statement = Object.fromEntries(STATEMENT_FIELDS.filter(([from]) => data.statement[from] !== undefined).map(([from, to]) => [to, data.statement[from]]));
  return out;
}
