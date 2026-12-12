/**
 * Provider portal API, on contracts: capacity from the capacity ledger, exposure by day, the fee held against the fee
 * released, the current advance tier and the clean-delivery count, the contracts sold on the neocloud with their
 * statements, the money released to the supplier (from the ledger), supplier webhook events and integration settings.
 * Nothing here reads a market price or an index.
 */
import { all, get, update, transaction } from './db.mjs';
import { capacityOf, neocloudView } from './neocloud.mjs';
import { createApiKey, listApiKeys, revokeApiKey } from './api/keys.mjs';
import { cleanDeliveries } from './orders.mjs';
import { tierFraction } from './booking/money-flows.mjs';
import { LIFECYCLE_PARAMS } from './booking/config.mjs';
import { MOVEMENT } from './console-contracts.mjs';
import { apiEventView } from './platform-routes.mjs';
import { route, PROVIDER } from './route.mjs';
import { invalid, onlyKeys, text, roundCents } from './validate.mjs';

const MAX_EVENTS = 500;
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const EXPOSURE_DAYS = 60;
const OPEN = ['booked', 'claimed', 'delivering', 'delivery_failed'];
const dollars = micro => roundCents((micro ?? 0) / 1e6);
const inList = list => list.map(() => '?').join(',');

const ownNeocloud = (db, account) => get(db, 'SELECT * FROM neoclouds WHERE id = ?', account.neocloud_id);
const buyerOf = (db, id) => get(db, 'SELECT company FROM accounts WHERE id = ?', id)?.company ?? null;
const supplierContracts = (db, account, statuses) => all(db, `SELECT * FROM contracts WHERE supplier_id = ? AND status IN (${inList(statuses)}) ORDER BY window_start, id`, account.neocloud_id, ...statuses);
const memoSum = (db, contractId, memo) => get(db, "SELECT COALESCE(SUM(amount), 0) AS n FROM ledger_entries WHERE contract_id = ? AND account = 'supplier' AND direction = 'debit' AND memo = ?", contractId, memo).n;
const statementOf = (db, contractId) => {
  const row = get(db, "SELECT result_json FROM contract_events WHERE contract_id = ? AND type = 'contract.settled'", contractId);
  return row ? JSON.parse(row.result_json).statement : null;
};

/** The fee released to the supplier so far on one contract: the advance, plus its share of the retained fee once terminal. */
function feeReleasedMicro(db, c) {
  const advance = memoSum(db, c.id, 'advance');
  if (c.status === 'settled') return statementOf(db, c.id)?.supplierFeeMicro ?? advance;
  if (c.status === 'lapsed' || c.status === 'cancelled') return advance + memoSum(db, c.id, 'settlement');
  return advance;
}

/** One contract on the neocloud as the provider sees it. */
export function providerContract(db, c) {
  const order = get(db, 'SELECT ref FROM orders WHERE contract_id = ? AND account_id = ?', c.id, c.holder_id);
  const statement = c.status === 'settled' ? statementOf(db, c.id) : null;
  return {
    id: c.id, orderRef: order?.ref ?? null, kind: c.kind, status: c.status, buyer: buyerOf(db, c.holder_id), gpu: c.gpu_model, region: c.region,
    gpus: c.gpus, claimedGpus: c.claimed_gpus, claimIncrementGpus: c.claim_increment_gpus, start: c.window_start, end: c.window_end, claimBy: c.claim_by,
    capRate: c.cap_rate_micro == null ? null : c.cap_rate_micro / 1e6, fixedRate: c.fixed_rate_micro == null ? null : c.fixed_rate_micro / 1e6,
    referenceType: c.reference_type, feeTotal: dollars(c.fee_total_micro), supplierFee: dollars(c.supplier_fee_micro), deposit: dollars(c.deposit_micro),
    feeHeld: OPEN.includes(c.status) ? dollars(c.escrow_held_micro) : 0, feeReleased: dollars(feeReleasedMicro(db, c)), advanceFraction: c.advance_fraction,
    statement: statement && {
      billed: dollars(statement.billedMicro), deliveredGpuHours: statement.deliveredGpuHours, claimedGpuHours: statement.claimedGpuHours,
      supplierPaid: dollars(statement.supplierPaidMicro), feeRefund: dollars(statement.feeRefundMicro), makeWhole: dollars(statement.makeWholeMicro),
      receivable: dollars(statement.receivableMicro), failed: statement.failed,
    },
  };
}

/** Today's advance tier: the supplier's clean deliveries and the fraction of its fee advanced at booking. */
function advanceTier(db, supplierId) {
  const clean = cleanDeliveries(db, supplierId);
  const tiers = LIFECYCLE_PARAMS.advance_tiers.value;
  const next = tiers.find(t => t.min_clean_deliveries > clean) ?? null;
  return { cleanDeliveries: clean, fraction: tierFraction(clean, tiers), next: next && { at: next.min_clean_deliveries, fraction: next.fraction }, tiers };
}

/**
 * Exposure by day from the provider's clock: GPUs reserved and claimed, the capped notional (cap rate times the GPUs
 * held that day times the hours of the day in the window), and the fee held and released on contracts live that day.
 */
export function exposure(db, account, days = EXPOSURE_DAYS) {
  const from = Date.parse(account.demo_now.slice(0, 10));
  const contracts = all(db, 'SELECT * FROM contracts WHERE supplier_id = ? AND window_end > ? AND window_start < ?', account.neocloud_id, new Date(from).toISOString(), new Date(from + days * DAY_MS).toISOString());
  const released = new Map(contracts.map(c => [c.id, feeReleasedMicro(db, c)]));
  return Array.from({ length: days }, (_, i) => {
    const dayStart = from + i * DAY_MS;
    const day = new Date(dayStart).toISOString().slice(0, 10);
    const live = contracts.filter(c => Date.parse(c.window_start) < dayStart + DAY_MS && Date.parse(c.window_end) > dayStart && c.status !== 'cancelled' && c.status !== 'lapsed');
    const reserved = get(db, 'SELECT COALESCE(SUM(reserved), 0) AS n FROM capacity_days WHERE supplier_id = ? AND day = ?', account.neocloud_id, day).n;
    let claimed = 0, notional = 0, held = 0, rel = 0;
    for (const c of live) {
      const gpus = c.status === 'booked' && c.kind === 'cap' ? c.gpus : c.claimed_gpus;
      if (c.status !== 'booked' || c.kind === 'fixed') claimed += c.claimed_gpus;
      const hours = (Math.min(dayStart + DAY_MS, Date.parse(c.window_end)) - Math.max(dayStart, Date.parse(c.window_start))) / HOUR_MS;
      notional += (c.cap_rate_micro ?? c.fixed_rate_micro ?? 0) * gpus * hours;
      if (OPEN.includes(c.status)) held += c.escrow_held_micro;
      rel += released.get(c.id);
    }
    return { day, reservedGpus: reserved, claimedGpus: claimed, cappedNotional: dollars(notional), feeHeld: dollars(held), feeReleased: dollars(rel), contracts: live.length };
  });
}

/** Money released to the supplier per month, from the ledger. */
function income(db, account, monthPrefix) {
  const rows = all(db, "SELECT memo, amount FROM ledger_entries WHERE party_id = ? AND account = 'supplier' AND direction = 'debit' AND created_at LIKE ?", account.neocloud_id, `${monthPrefix}%`);
  const sum = memos => dollars(rows.filter(r => memos.includes(r.memo)).reduce((t, r) => t + r.amount, 0));
  return { advances: sum(['advance']), releasedAtSettlement: sum(['settlement']), depositsForfeited: sum(['deposit_forfeit']) };
}

export function overview(db, account) {
  const open = supplierContracts(db, account, OPEN);
  const all_ = supplierContracts(db, account, [...OPEN, 'settled', 'lapsed', 'cancelled']);
  const next = open.filter(c => c.window_start > account.demo_now).slice(0, 5);
  return {
    demoNow: account.demo_now, neocloud: neocloudView(ownNeocloud(db, account)), capacity: capacityOf(db, account.neocloud_id, account.demo_now),
    advanceTier: advanceTier(db, account.neocloud_id),
    fees: { held: dollars(open.reduce((t, c) => t + c.escrow_held_micro, 0)), released: dollars(all_.reduce((t, c) => t + feeReleasedMicro(db, c), 0)) },
    income: { thisMonth: income(db, account, account.demo_now.slice(0, 7)), toDate: income(db, account, '') },
    nextDeliveries: next.map(c => providerContract(db, c)),
    awaitingClaim: open.filter(c => c.status === 'booked' && c.kind === 'cap').length,
  };
}

/** Contracts on the neocloud by stage: booked and waiting for a claim, claimed or delivering, and closed. */
export function providerOrders(db, account) {
  return {
    booked: supplierContracts(db, account, ['booked']).map(c => providerContract(db, c)),
    active: supplierContracts(db, account, ['claimed', 'delivering', 'delivery_failed']).map(c => providerContract(db, c)),
    settled: supplierContracts(db, account, ['settled']).map(c => providerContract(db, c)).reverse(),
    closed: supplierContracts(db, account, ['lapsed', 'cancelled']).map(c => providerContract(db, c)).reverse(),
  };
}

export const contracts = (db, account) => ({ demoNow: account.demo_now, contracts: supplierContracts(db, account, [...OPEN, 'settled', 'lapsed', 'cancelled']).map(c => providerContract(db, c)) });

export const settlements = (db, account) => supplierContracts(db, account, ['settled', 'lapsed', 'cancelled']).map(c => providerContract(db, c)).reverse();

/** Every amount released to the supplier, newest first. */
export const payouts = (db, account) => all(db, `SELECT l.id, l.memo, l.amount, l.created_at, o.ref FROM ledger_entries l
  LEFT JOIN contracts c ON c.id = l.contract_id LEFT JOIN orders o ON o.contract_id = l.contract_id AND o.account_id = c.holder_id
  WHERE l.party_id = ? AND l.account = 'supplier' AND l.direction = 'debit' ORDER BY l.rowid DESC`, account.neocloud_id)
  .map(row => ({ id: row.id, orderRef: row.ref, direction: row.memo, what: MOVEMENT[row.memo] || row.memo, amount: dollars(row.amount), status: 'paid', dueAt: row.created_at, paidAt: row.created_at }));

export function updateSettings(db, account, body, at) {
  onlyKeys(body, ['webhookUrl', 'company']);
  const fields = {};
  if (body.webhookUrl !== undefined) {
    const url = text(body.webhookUrl, 'Webhook URL', { min: 0, max: 300 });
    if (url && !/^https:\/\/[^\s/$.?#][^\s]*$/i.test(url)) throw invalid('Webhook URL must start with https://. Manage live endpoints under the API keys.');
    fields.webhook_url = url;
  }
  transaction(db, () => {
    if (Object.keys(fields).length) update(db, 'neoclouds', { id: account.neocloud_id }, fields, at);
    if (body.company !== undefined) {
      const company = text(body.company, 'Company', { max: 80 });
      update(db, 'accounts', { id: account.id }, { company }, at);
      update(db, 'neoclouds', { id: account.neocloud_id }, { name: company }, at);
    }
  });
}

const settingsView = (db, account) => ({
  company: get(db, 'SELECT company FROM accounts WHERE id = ?', account.id).company, neocloud: neocloudView(ownNeocloud(db, account)),
  webhookUrl: ownNeocloud(db, account)?.webhook_url ?? '', capacity: capacityOf(db, account.neocloud_id, account.demo_now), apiKeys: listApiKeys(db, account.id),
});
const KEY_CREATES_PER_TEN_MINUTES = 20;

export function providerRoutes({ now, limit, clientAddress }) {
  const opts = { roles: PROVIDER };
  return [
    route('GET', '/api/provider/overview', ({ db, account }) => ({ body: overview(db, account) }), opts),
    route('GET', '/api/provider/exposure', ({ db, account }) => ({ body: { demoNow: account.demo_now, days: exposure(db, account) } }), opts),
    route('GET', '/api/provider/orders', ({ db, account }) => ({ body: providerOrders(db, account) }), opts),
    route('GET', '/api/provider/contracts', ({ db, account }) => ({ body: contracts(db, account) }), opts),
    route('GET', '/api/provider/settlements', ({ db, account }) => ({ body: { settlements: settlements(db, account) } }), opts),
    route('GET', '/api/provider/payouts', ({ db, account }) => ({ body: { payouts: payouts(db, account) } }), opts),
    route('GET', '/api/provider/events', ({ db, account }) => ({ body: { events: all(db, 'SELECT * FROM api_events WHERE supplier_id = ? ORDER BY seq DESC LIMIT ?', account.neocloud_id, MAX_EVENTS).map(apiEventView) } }), opts),
    route('GET', '/api/provider/settings', ({ db, account }) => ({ body: settingsView(db, account) }), opts),
    route('POST', '/api/provider/settings', ({ db, account, body }) => {
      updateSettings(db, account, body, new Date(now()).toISOString());
      return { body: settingsView(db, account) };
    }, { ...opts, body: true }),
    // Supplier API keys for /v1, made by the same module as the Compute page's keys; the secret is in the create answer only.
    route('GET', '/api/provider/api-keys', ({ db, account }) => ({ body: { keys: listApiKeys(db, account.id) } }), opts),
    route('POST', '/api/provider/api-keys', ({ db, account, body, request }) => {
      limit?.(clientAddress(request), 'provider-api-key', KEY_CREATES_PER_TEN_MINUTES, 10 * 60 * 1000);
      return { status: 201, body: createApiKey(db, account, body, new Date(now()).toISOString()) };
    }, { ...opts, body: true }),
    route('POST', '/api/provider/api-keys/:id/revoke', ({ db, account, params }) => ({ body: { key: revokeApiKey(db, account, params.id, new Date(now()).toISOString()) } }), opts),
  ];
}

