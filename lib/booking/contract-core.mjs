/**
 * The shared core of every contract transition (spec 3.5): one transaction that changes the contract, records the
 * escrow instructions, emits the webhook events, queues the emails and writes one `contract_events` row holding the
 * result. A repeated idempotency key, or a repeat of a transition that runs once per contract, returns that stored
 * result and changes nothing. The audit trail entry is written after the transaction commits.
 */
import { get, newId, transaction, update } from '../db.mjs';
import { PlatformError, notFound } from '../validate.mjs';
import { recordServerEvent } from '../audit.mjs';
import { emit } from '../provider-api/webhooks.mjs';
import { sendEmail } from '../outbox.mjs';
import { createLedgerEscrow } from './escrow.mjs';
import { retainedSplit, terminalPayout } from './money-flows.mjs';
import { SAMPLE_RATES } from './stand-ins.mjs';

export const escrow = createLedgerEscrow();

export const fail = (status, code, message) => new PlatformError(status, code, message);

/** The seeded sample suppliers: every supplier with a sample posted rate. */
export const SAMPLE_SUPPLIER_IDS = Object.freeze([...new Set(SAMPLE_RATES.map(r => r.supplierId))].sort());

/**
 * SQL true for a contract booked in the sample console (its booking came from a console order) with a seeded sample
 * supplier. Only these run on a holder's sample clock; every other contract moves on real time only.
 */
export const CONSOLE_CONTRACT_SQL = `(contracts.supplier_id IN (${SAMPLE_SUPPLIER_IDS.map(id => `'${id}'`).join(',')}) AND EXISTS (SELECT 1 FROM contract_events b
  WHERE b.contract_id = contracts.id AND b.type = 'contract.booked' AND b.idempotency_key LIKE 'order:%'))`;

/** True when the contract belongs to the sample console (see CONSOLE_CONTRACT_SQL). */
export const isConsoleContract = (db, contractId) => Boolean(get(db, `SELECT 1 AS x FROM contracts WHERE id = ? AND ${CONSOLE_CONTRACT_SQL}`, contractId));
export const invalidState = message => fail(409, 'INVALID_STATE', message);

/** The caller's time as ISO UTC; every transition needs one. */
export function isoAt(at) {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) throw fail(400, 'INVALID_REQUEST', 'A transition needs the time it happens at.');
  return new Date(ms).toISOString();
}

export const msOf = iso => Date.parse(iso);

export function loadContract(db, id) {
  const row = typeof id === 'string' && id.length <= 40 ? get(db, 'SELECT * FROM contracts WHERE id = ?', id) : null;
  if (!row) throw notFound('No contract with that id.');
  return row;
}

/** A contract as results, webhooks and emails show it: the stored row with its JSON terms parsed. */
export function contractView(row) {
  const { cancellation_schedule_json: schedule, make_whole_json: makeWhole, ...rest } = row;
  return { ...rest, cancellation_schedule: JSON.parse(schedule), make_whole: JSON.parse(makeWhole) };
}

/** Throws unless `by` (when given) is the account allowed to act. */
export function assertActor(by, allowed, what) {
  if (by != null && by !== allowed) throw fail(403, 'forbidden', `Only the ${what} can do that.`);
}

function priorEvent(db, { contractId, type, key, once }) {
  if (key != null) {
    const row = get(db, 'SELECT * FROM contract_events WHERE idempotency_key = ?', key);
    if (row && (row.type !== type || row.contract_id !== contractId)) throw fail(409, 'IDEMPOTENCY_KEY_REUSED', 'This idempotency key was used for a different request.');
    if (row) return row;
  }
  return once && contractId ? get(db, 'SELECT * FROM contract_events WHERE contract_id = ? AND type = ? ORDER BY rowid LIMIT 1', contractId, type) : null;
}

/**
 * Applies one step inside the open transaction and records it. step: { type, to?, fields?, moves?, webhooks?, emails?,
 * extra?, summary }. Returns { result, audit }.
 */
export function commit(db, contract, step, { key = null, at }) {
  const eventId = newId('cev');
  const fields = { ...(step.fields || {}), ...(step.to ? { status: step.to } : {}) };
  if (Object.keys(fields).length) update(db, 'contracts', { id: contract.id }, fields, at);
  const ledger = step.moves?.length ? escrow.move(db, contract.id, eventId, step.moves, at) : [];
  const after = contractView(loadContract(db, contract.id));
  const webhookIds = (step.webhooks || []).map(hook => emit(db, { type: hook.type, supplierId: after.supplier_id, accountId: after.holder_id, data: { contract: after, ...(hook.data || {}) } }, at).id);
  for (const email of step.emails || []) sendEmail(db, { accountId: after.holder_id, at, orderRef: after.id, contract: after, ...email });
  const json = JSON.stringify({ contract: after, event: { id: eventId, type: step.type }, ledger, webhook_event_ids: webhookIds, ...(step.extra || {}) });
  // append-only, so no updated_at
  db.prepare('INSERT INTO contract_events (id, contract_id, type, from_status, to_status, idempotency_key, result_json, at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(eventId, contract.id, step.type, contract.status, after.status, key, json, at, at);
  // the first call returns exactly what a repeat will read back
  return { result: JSON.parse(json), audit: step.summary ? { summary: step.summary, ref: contract.id, data: { type: step.type, status: after.status } } : null };
}

/**
 * Runs a transition on an existing contract. plan(contract, at) returns the step, or throws to refuse. `once` marks a
 * transition that happens at most once per contract, so a plain repeat returns the first result.
 */
export function runTransition(db, contractId, { type, once = true, key = null, at }, plan) {
  const when = isoAt(at);
  const outcome = transaction(db, () => {
    const prior = priorEvent(db, { contractId, type, key, once });
    if (prior) return { result: JSON.parse(prior.result_json), audit: null };
    const contract = loadContract(db, contractId);
    return commit(db, contract, plan(contract, when), { key, at: when });
  });
  if (outcome.audit) recordServerEvent('contract', outcome.audit.summary, outcome.audit.data, { ref: outcome.audit.ref });
  return outcome.result;
}

/** Same, for the step that creates the contract (booking). existing() names a contract already made from the request. */
export function runCreation(db, { type, key = null, at, existing }, create) {
  const when = isoAt(at);
  const outcome = transaction(db, () => {
    // with no contract yet for this request, a known key belongs to another request
    const prior = priorEvent(db, { contractId: existing() ?? '', type, key, once: true });
    if (prior) return { result: JSON.parse(prior.result_json), audit: null };
    const { contract, step } = create(when);
    return commit(db, { ...contract, status: null }, step, { key, at: when });
  });
  if (outcome.audit) recordServerEvent('contract', outcome.audit.summary, outcome.audit.data, { ref: outcome.audit.ref });
  return outcome.result;
}

/**
 * The escrow instructions at a terminal state (3.6). Dodona's share of the retained fee and of billed compute is paid
 * first; then the buyer's remedies (refunds, make-whole) from what is left; the supplier gets the rest. A remedy escrow
 * cannot cover is recorded as a receivable from the supplier; Dodona never funds it.
 */
export function terminalMoves(db, contract, { refundsMicro = 0, makeWholeMicro = 0, billedPlatformMicro = 0, payInMicro = 0, depositReturnMicro = 0 }) {
  const notionalMicro = (contract.cap_rate_micro ?? 0) * contract.quantity_gpu_hours;
  const fee = retainedSplit({ feeTotalMicro: contract.fee_total_micro, refundsMicro, plan: contract.fee_plan, bps: contract.fee_plan_bps, notionalMicro });
  const held = escrow.held(db, contract.id);
  const available = held + payInMicro - depositReturnMicro - fee.platform - billedPlatformMicro;
  const payout = terminalPayout({ availableMicro: available, buyerOwedMicro: refundsMicro + makeWholeMicro });
  const refundPaid = Math.min(refundsMicro, payout.toBuyer);
  const buyer = contract.holder_id;
  const supplier = contract.supplier_id;
  const moves = [
    { from: 'buyer', to: 'escrow_held', amount: payInMicro, fromParty: buyer, memo: 'compute_invoice' },
    { from: 'escrow_held', to: 'buyer', amount: depositReturnMicro, toParty: buyer, memo: 'deposit_return' },
    { from: 'escrow_held', to: 'platform', amount: fee.platform, memo: 'platform_fee' },
    { from: 'escrow_held', to: 'platform', amount: billedPlatformMicro, memo: 'compute_platform' },
    { from: 'escrow_held', to: 'buyer', amount: refundPaid, toParty: buyer, memo: 'refund' },
    { from: 'escrow_held', to: 'buyer', amount: payout.toBuyer - refundPaid, toParty: buyer, memo: 'make_whole' },
    { from: 'escrow_held', to: 'supplier', amount: payout.toSupplier, toParty: supplier, memo: 'settlement' },
    { from: 'supplier', to: 'receivable_supplier', amount: payout.receivable, fromParty: supplier, toParty: supplier, memo: 'receivable' },
  ];
  return { moves, fee, payout };
}

/** A payout.released webhook when the supplier is paid something. */
export const payoutHook = (amountMicro, reason) => (amountMicro > 0 ? [{ type: 'payout.released', data: { payout: { amount_micro: amountMicro, reason } } }] : []);

/**
 * Clean deliveries (3.6): contracts of the supplier that reached `settled` with no delivery failure, counted after the
 * supplier's most recent delivery failure. Derived from contracts, never stored.
 */
export function cleanDeliveries(db, supplierId) {
  const lastFailure = get(db, `SELECT MAX(e.at) AS at FROM contract_events e JOIN contracts c ON c.id = e.contract_id
    WHERE c.supplier_id = ? AND e.type = 'delivery.failed'`, supplierId).at;
  return get(db, `SELECT COUNT(*) AS n FROM contracts c JOIN contract_events s ON s.contract_id = c.id AND s.type = 'contract.settled'
    WHERE c.supplier_id = ? AND c.status = 'settled' AND s.at > COALESCE(?, '')
    AND NOT EXISTS (SELECT 1 FROM contract_events f WHERE f.contract_id = c.id AND f.type = 'delivery.failed')`, supplierId, lastFailure).n;
}
