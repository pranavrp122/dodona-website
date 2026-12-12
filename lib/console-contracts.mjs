/**
 * The console's buyer actions on a paid order's contract, at the account's own clock: claim all or part by claim-by,
 * cancel for the scheduled refund, transfer to a named account (which accepts and pays from its own console), and
 * dispute an hourly record. Also the money each side sees, read from the contract's ledger: an order's movements and the
 * monthly statement. Every action runs the contract service's transition, so it is idempotent, audited and emitted.
 */
import { all, get, insert, newId, newRef, transaction } from './db.mjs';
import { claimContract, cancelContract, offerTransfer, acceptTransfer } from './booking/contracts.mjs';
import { disputeUsage } from './booking/delivery.mjs';
import { usageFor } from './booking/billing.mjs';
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

/** Runs one contract action at the account's clock, then brings the order rows up to date. */
function act(db, account, fn) {
  const result = transaction(db, () => fn(account.demo_now));
  syncOrders(db, account.demo_now);
  return result;
}

export function claimOrder(db, account, order, body) {
  onlyKeys(body, ['gpus']);
  const gpus = body.gpus ?? order.count;
  return act(db, account, at => claimContract(db, contractOf(order), { gpus, by: account.id }, { at }));
}

export function cancelOrder(db, account, order) {
  return act(db, account, at => cancelContract(db, contractOf(order), { by: account.id }, { at }));
}

export function disputeOrderHour(db, account, order, body) {
  onlyKeys(body, ['hourStart', 'reason', 'availableGpuHours']);
  if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 200) throw invalid('Say what was wrong with that hour, in up to 200 characters.');
  return act(db, account, at => disputeUsage(db, contractOf(order), { hourStart: body.hourStart, reason: body.reason.trim(), availableGpuHours: body.availableGpuHours ?? null, by: account.id }, { at }));
}

/** Offers the contract to the account with that email at a price in dollars (whole cents). */
export function offerOrderTransfer(db, account, order, body) {
  onlyKeys(body, ['email', 'price']);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const to = email ? get(db, 'SELECT id, role FROM accounts WHERE email = ?', email) : null;
  if (!to || !BUYING_ROLES.includes(to.role)) throw notFound('No buying account has that email.');
  if (typeof body.price !== 'number' || !Number.isFinite(body.price) || body.price < 0 || body.price > 10_000_000 || roundCents(body.price) !== body.price) {
    throw invalid('Price must be a dollar amount in whole cents.');
  }
  return act(db, account, at => offerTransfer(db, contractOf(order), { toAccountId: to.id, priceMicro: Math.round(body.price * 1e6), by: account.id }, { at }));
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

/**
 * The named account accepts and pays the price by card. It gets its own order for the same contract, on the same
 * terms; the seller's order shows it as transferred.
 */
export function acceptOrderTransfer(db, account, transferId, body, nowMs) {
  onlyKeys(body, ['card']);
  const transfer = get(db, 'SELECT * FROM transfers WHERE id = ?', transferId);
  if (!transfer || transfer.to_account_id !== account.id) throw notFound('No transfer for this account with that id.');
  const seller = get(db, 'SELECT * FROM orders WHERE contract_id = ? AND account_id = ?', transfer.contract_id, transfer.from_holder_id);
  const price = dollars(transfer.price_micro);
  const card = price > 0 ? checkCard(body.card, nowMs) : { brand: null, last4: null, declined: null };
  if (card.declined) throw new PlatformError(402, card.declined.code, card.declined.message);
  const at = account.demo_now;
  const ref = newRef();
  const result = transaction(db, () => {
    const accepted = acceptTransfer(db, transfer.id, { by: account.id }, { at });
    const { ref: _ref, account_id: _account, created_at: _created, updated_at: _updated, meta_json: _meta, settlement_json: _settlement, status_reason: _reason, ...terms } = seller;
    insert(db, 'orders', { ...terms, ref, account_id: account.id, offer_id: null, status: 'booked', ordered_at: at, paid_at: at }, at);
    insert(db, 'payments', { id: newId('pay'), order_ref: ref, account_id: account.id, amount: price, brand: card.brand, last4: card.last4, status: 'succeeded', code: null, at }, at);
    return accepted;
  });
  syncOrders(db, at);
  recordServerEvent('payment', `Transfer accepted · ${ref} · $${price.toFixed(2)}`, { amount: price }, { ref });
  return { ...result, orderRef: ref };
}

/** Hourly availability records of the order's contract, newest first. */
export const usageRows = (db, order) => (order.contract_id ? usageFor(db, order.contract_id) : []).reverse()
  .map(r => ({ hourStart: r.hour_start, availableGpuHours: r.available_gpu_hours, disputed: Boolean(r.disputed), reason: r.dispute_reason, claimedGpuHours: r.dispute_gpu_hours, resolvedAt: r.resolved_at, recordedAt: r.updated_at }));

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
  ? all(db, "SELECT id, account, party_id, amount, memo, created_at FROM ledger_entries WHERE contract_id = ? AND direction = 'debit' ORDER BY rowid", contractId)
    .map(e => ({ id: e.id, to: e.account, party: e.party_id, what: MOVEMENT[e.memo] || e.memo, memo: e.memo, amount: dollars(e.amount), at: e.created_at }))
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
