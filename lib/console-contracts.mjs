/**
 * The console's buyer actions on a paid order's contract: claim all or part by claim-by, cancel for the scheduled
 * refund, transfer to a named account (which accepts and pays from its own console), and dispute an hourly record. A
 * sample-console contract acts at the account's own clock; any other contract acts at real time, since only sample
 * contracts run on a sample clock. Also the money each side sees, read from the contract's ledger: an order's movements
 * and the monthly statement. Every action runs the contract service's transition, so it is idempotent, audited and emitted.
 */
import { all, get, insert, newId, newRef, transaction } from './db.mjs';
import { claimContract, cancelContract, offerTransfer, acceptTransfer } from './booking/contracts.mjs';
import { disputeUsage } from './booking/delivery.mjs';
import { usageFor } from './booking/billing.mjs';
import { isConsoleContract, msOf } from './booking/contract-core.mjs';
import { checkCard } from './payments.mjs';
import { syncOrders } from './orders.mjs';
import { recordServerEvent } from './audit.mjs';
import { BUYING_ROLES } from './route.mjs';
import { PlatformError, conflict, invalid, notFound, onlyKeys, roundCents } from './validate.mjs';

const dollars = micro => micro / 1e6;

function contractOf(order) {
  if (!order.contract_id) throw conflict('This order is not paid yet.', 'bad_status');
  return order.contract_id;
}

/** The time an action on this contract happens: the account's clock for a sample-console contract, else real time. */
const actionTime = (db, account, contractId, nowMs) => (isConsoleContract(db, contractId) ? account.demo_now : new Date(nowMs).toISOString());

/** Runs one contract action at its time, then brings the order rows up to date. */
function act(db, account, contractId, nowMs, fn) {
  const at = actionTime(db, account, contractId, nowMs);
  const result = transaction(db, () => fn(at));
  syncOrders(db, at);
  return result;
}

export function claimOrder(db, account, order, body, nowMs) {
  onlyKeys(body, ['gpus']);
  const gpus = body.gpus ?? order.count;
  return act(db, account, contractOf(order), nowMs, at => claimContract(db, order.contract_id, { gpus, by: account.id }, { at }));
}

export function cancelOrder(db, account, order, body, nowMs) {
  return act(db, account, contractOf(order), nowMs, at => cancelContract(db, order.contract_id, { by: account.id }, { at }));
}

export function disputeOrderHour(db, account, order, body, nowMs) {
  onlyKeys(body, ['hourStart', 'reason', 'availableGpuHours']);
  if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 200) throw invalid('Say what was wrong with that hour, in up to 200 characters.');
  return act(db, account, contractOf(order), nowMs, at => disputeUsage(db, order.contract_id, { hourStart: body.hourStart, reason: body.reason.trim(), availableGpuHours: body.availableGpuHours ?? null, by: account.id }, { at }));
}

/** The checks an offer makes before it names anyone, so the answer is the same whether or not the email has an account. */
function checkTransferable(db, account, contractId, at) {
  const c = get(db, 'SELECT * FROM contracts WHERE id = ?', contractId);
  if (c.holder_id !== account.id) throw new PlatformError(403, 'forbidden', 'Only the holder can do that.');
  if (c.kind !== 'cap' || c.status !== 'booked' || msOf(at) >= msOf(c.claim_by)) throw conflict('A contract can be transferred only while booked and before claim-by.', 'INVALID_STATE');
}

/**
 * Offers the contract to the account with that email at a price in dollars (whole cents). The answer is the same
 * whether or not a buying account has that email; the offer is made only if one does.
 */
export function offerOrderTransfer(db, account, order, body, nowMs) {
  onlyKeys(body, ['email', 'price']);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email || email.length > 254) throw invalid('Enter the email of the account to transfer to.');
  if (typeof body.price !== 'number' || !Number.isFinite(body.price) || body.price < 0 || body.price > 10_000_000 || roundCents(body.price) !== body.price) {
    throw invalid('Price must be a dollar amount in whole cents.');
  }
  const to = get(db, 'SELECT id, role FROM accounts WHERE email = ?', email);
  return act(db, account, contractOf(order), nowMs, at => {
    checkTransferable(db, account, order.contract_id, at);
    if (!to || !BUYING_ROLES.includes(to.role) || to.id === account.id) return { offered: false };
    offerTransfer(db, order.contract_id, { toAccountId: to.id, priceMicro: Math.round(body.price * 1e6), by: account.id }, { at });
    return { offered: true };
  });
}

const transferView = (db, row) => {
  const order = get(db, 'SELECT ref, gpu, count, kind, start, end, region, strike FROM orders WHERE contract_id = ? AND account_id = ?', row.contract_id, row.from_holder_id);
  const from = get(db, 'SELECT company FROM accounts WHERE id = ?', row.from_holder_id)?.company ?? null;
  return { id: row.id, contractId: row.contract_id, from, price: dollars(row.price_micro), status: row.status, offeredAt: row.created_at, acceptedAt: row.accepted_at, order };
};

/** Transfers waiting for this account to accept, and the ones it has offered. */
export function transfersFor(db, account) {
  return {
    incoming: all(db, "SELECT * FROM transfers WHERE to_account_id = ? AND status = 'offered' ORDER BY created_at", account.id).map(row => transferView(db, row)),
    outgoing: all(db, 'SELECT * FROM transfers WHERE from_holder_id = ? ORDER BY created_at DESC', account.id).map(row => transferView(db, row)),
  };
}

/** The order terms for a contract with no console order on the seller's side (one booked through /v1 or the hosted page). */
function termsFromContract(db, contractId) {
  const c = get(db, 'SELECT * FROM contracts WHERE id = ?', contractId);
  const kind = c.kind === 'fixed' ? 'lock' : 'cap';
  const rate = (c.kind === 'fixed' ? c.fixed_rate_micro : c.cap_rate_micro) / 1e6;
  const fee = c.fee_total_micro / 1e6;
  return {
    neocloud_id: c.supplier_id, gpu: c.gpu_model, config: 'SXM-IB', region: c.region, kind, count: c.gpus, start: c.window_start, end: c.window_end,
    strike: rate, premium_per_gpu_hour: c.quantity_gpu_hours ? fee / c.quantity_gpu_hours : 0, premium_total: fee, platform_fee: c.platform_fee_micro / 1e6,
    pay_now: kind === 'cap' ? fee : c.deposit_micro / 1e6, gpu_hours: c.quantity_gpu_hours, compute_cost_if_used: roundCents(rate * c.quantity_gpu_hours),
    break_even: kind === 'cap' && c.quantity_gpu_hours ? roundCents(rate + fee / c.quantity_gpu_hours) : null, quote_id: c.quote_id, contract_id: c.id,
  };
}

// the columns an accepted transfer's new order copies from the seller's order
const COPIED = ['neocloud_id', 'gpu', 'config', 'region', 'kind', 'count', 'start', 'end', 'strike', 'premium_per_gpu_hour', 'premium_total', 'platform_fee',
  'pay_now', 'gpu_hours', 'compute_cost_if_used', 'break_even', 'quote_id', 'contract_id'];

/** The seller's order terms when it has one, else the contract's own terms. */
function orderTerms(db, transfer) {
  const seller = get(db, 'SELECT * FROM orders WHERE contract_id = ? AND account_id = ?', transfer.contract_id, transfer.from_holder_id);
  return seller ? Object.fromEntries(COPIED.map(k => [k, seller[k]])) : termsFromContract(db, transfer.contract_id);
}

/**
 * The named account accepts and pays the price by card. It gets its own order for the same contract, on the same
 * terms; the seller's order shows it as transferred. A sample account holds only sample-console contracts.
 */
export function acceptOrderTransfer(db, account, transferId, body, nowMs) {
  onlyKeys(body, ['card']);
  const transfer = get(db, 'SELECT * FROM transfers WHERE id = ?', transferId);
  if (!transfer || transfer.to_account_id !== account.id) throw notFound('No transfer for this account with that id.');
  const consoleContract = isConsoleContract(db, transfer.contract_id);
  if (account.seed_key && !consoleContract) throw conflict('A sample account can hold only sample contracts. Accept this transfer from your own account.', 'INVALID_STATE');
  const price = dollars(transfer.price_micro);
  const card = price > 0 ? checkCard(body.card, nowMs) : { brand: null, last4: null, declined: null };
  if (card.declined) throw new PlatformError(402, card.declined.code, card.declined.message);
  const at = consoleContract ? account.demo_now : new Date(nowMs).toISOString();
  const ref = newRef();
  const result = transaction(db, () => {
    const accepted = acceptTransfer(db, transfer.id, { by: account.id }, { at });
    insert(db, 'orders', { ...orderTerms(db, transfer), ref, account_id: account.id, offer_id: null, status: 'booked', ordered_at: at, paid_at: at }, at);
    insert(db, 'payments', { id: newId('pay'), order_ref: ref, account_id: account.id, amount: price, brand: card.brand, last4: card.last4, status: 'succeeded', code: null, at }, at);
    return accepted;
  });
  syncOrders(db, at);
  recordServerEvent('payment', `Transfer accepted · ${ref} · $${price.toFixed(2)}`, { amount: price }, { ref });
  return { ...result, orderRef: ref };
}

/** Hourly availability records of the order's contract, newest first. */
export const usageRows = (db, order) => (order.contract_id ? usageFor(db, order.contract_id) : []).reverse()
  .map(r => ({ hourStart: r.hour_start, availableGpuHours: r.available_gpu_hours, disputed: Boolean(r.disputed), reason: r.dispute_reason, claimedGpuHours: r.dispute_gpu_hours, resolvedAt: r.resolved_at, recordedAt: r.created_at }));

/** What each ledger movement means to the people on either side. */
export const MOVEMENT = Object.freeze({
  fee: 'Fee held until delivery', deposit: 'Deposit held until delivery', advance: 'Advance released to the supplier',
  platform_fee: 'Dodona fee', compute_invoice: 'Compute invoice', compute_platform: 'Dodona compute fee', settlement: 'Released to the supplier',
  refund: 'Fee refund', make_whole: 'Make-whole payment', deposit_return: 'Deposit returned', deposit_forfeit: 'Deposit forfeited to the supplier',
  transfer_price: 'Transfer price paid', transfer_proceeds: 'Transfer proceeds', resale_fee: 'Dodona transfer fee', receivable: 'Owed by the supplier',
  reset_return: 'Returned on account reset',
});

/** The money movements of one contract, oldest first: where each amount went (amounts in dollars). */
export const movements = (db, contractId) => (contractId
  ? all(db, "SELECT id, event_id, account, party_id, amount, memo, created_at FROM ledger_entries WHERE contract_id = ? AND direction = 'debit' ORDER BY rowid", contractId)
    .map(e => ({ id: e.id, eventId: e.event_id, to: e.account, party: e.party_id, what: MOVEMENT[e.memo] || e.memo, memo: e.memo, amount: dollars(e.amount), at: e.created_at }))
  : []);

// what a buyer's statement counts, by ledger memo: paid out (credits) or received (debits)
const BUYER_OUT = { fee: 'fees', deposit: 'fees', compute_invoice: 'computeBills', transfer_price: 'fees' };
const BUYER_IN = { refund: 'refunds', make_whole: 'refunds', deposit_return: 'refunds', reset_return: 'refunds', transfer_proceeds: 'payoutsIn' };
const ROW_TEXT = { fees: 'Fee or deposit held', computeBills: 'Compute invoice', refunds: 'Refund', payoutsIn: 'Transfer proceeds' };

/** GET /api/statements: what this account paid and received on its contracts, by month, up to its clock. */
export function statements(db, account) {
  const entries = all(db, `SELECT l.direction, l.amount, l.memo, l.created_at, o.ref FROM ledger_entries l
    LEFT JOIN orders o ON o.contract_id = l.contract_id AND o.account_id = ? WHERE l.account = 'buyer' AND l.party_id = ? AND l.created_at <= ? ORDER BY l.rowid`,
  account.id, account.id, account.demo_now);
  const rows = entries.flatMap(e => {
    const key = e.direction === 'credit' ? BUYER_OUT[e.memo] : BUYER_IN[e.memo];
    if (!key) return [];
    return [{ date: e.created_at, orderRef: e.ref, type: key, description: `${ROW_TEXT[key]} · ${MOVEMENT[e.memo] || e.memo}`, amount: roundCents((e.direction === 'credit' ? -1 : 1) * dollars(e.amount)) }];
  }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const months = new Map();
  for (const row of rows) {
    const month = row.date.slice(0, 7);
    const m = months.get(month) || { month, fees: 0, computeBills: 0, refunds: 0, payoutsIn: 0, net: 0 };
    m[row.type] = roundCents(m[row.type] + Math.abs(row.amount));
    m.net = roundCents(m.net + row.amount);
    months.set(month, m);
  }
  return { months: [...months.values()], rows };
}

/**
 * How far the account that placed this order may see its contract: everything while it holds it (or for an admin or
 * the supplier), and once it has transferred the contract away, only the events up to and including that transfer.
 * Returns null for no limit, else { eventRow, apiSeq }: the last contract-event row and supplier-event seq it may see.
 */
export function holderCutoff(db, viewer, order) {
  if (!order.contract_id || viewer.role === 'admin' || order.account_id !== viewer.id) return null;
  const holder = get(db, 'SELECT holder_id FROM contracts WHERE id = ?', order.contract_id)?.holder_id;
  if (holder === viewer.id) return null;
  const transfer = get(db, "SELECT id FROM transfers WHERE contract_id = ? AND from_holder_id = ? AND status = 'accepted' ORDER BY accepted_at DESC, rowid DESC LIMIT 1", order.contract_id, viewer.id);
  if (!transfer) return { eventRow: 0, apiSeq: 0 };
  const eventRow = get(db, "SELECT MAX(rowid) AS n FROM contract_events WHERE contract_id = ? AND type = 'contract.transferred' AND json_extract(result_json, '$.transfer.id') = ?", order.contract_id, transfer.id).n ?? 0;
  const apiSeq = get(db, "SELECT MAX(seq) AS n FROM api_events WHERE type = 'contract.transferred' AND json_extract(payload_json, '$.transfer_id') = ?", transfer.id).n ?? 0;
  return { eventRow, apiSeq };
}
