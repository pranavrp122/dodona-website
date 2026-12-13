/**
 * Contract endpoints of /v1 over the contract service in lib/booking: book a quote for a named buyer account, list and
 * read contracts, claim, cancel and transfer on behalf of the holder, accept a transfer on behalf of the named account,
 * confirm delivery or report a failure, post hourly usage, and read exposure by day. Every route acts for the key's own
 * supplier; another supplier's contract answers 404. The service emits the webhook events and keeps its own idempotency,
 * keyed here by the API key and the request's Idempotency-Key.
 */
import { all, get, transaction } from '../db.mjs';
import { bookContract, claimContract, cancelContract, offerTransfer, acceptTransfer } from '../booking/contracts.mjs';
import { startDelivery, reportDeliveryFailure, recordUsage } from '../booking/delivery.mjs';
import { escrowSummary } from '../booking/escrow.mjs';
import { getQuote } from '../booking/quotes.mjs';
import { ApiError, badRequest, invalidState, notFound } from '../api/errors.mjs';
import { isConsoleContract } from '../booking/contract-core.mjs';
import { accountForRef, accountRef, apiContract, usageView } from './views.mjs';
import { hasMandate } from './mandates.mjs';
import { pageSize } from '../compute/api.mjs';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_USAGE_RECORDS = 200;
const MAX_EXPOSURE_DAYS = 400;
const DEFAULT_EXPOSURE_DAYS = 31;
const MAX_PRICE_MICRO = 1_000_000_000_000;
export const CONTRACT_STATUSES = Object.freeze(['booked', 'claimed', 'delivering', 'delivery_failed', 'settled', 'cancelled', 'lapsed']);
const LIVE = ['booked', 'claimed', 'delivering', 'delivery_failed'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function onlyFields(body, allowed) {
  const extra = Object.keys(body).find(k => !allowed.includes(k));
  if (extra) throw badRequest(`Unknown field ${extra}.`, extra);
}

function idField(value, param) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw badRequest(`${param} must be an id of 1 to 64 letters, digits, dashes or underscores.`, param);
  return value;
}

// the service's own idempotency key, scoped to the API key so two suppliers can never share one
const serviceKey = ({ key, idempotencyKey }, suffix = '') => (idempotencyKey ? `v1:${key.id}:${idempotencyKey}${suffix}` : null);
const at = ctx => new Date(ctx.now()).toISOString();

function ownContract(db, supplierId, id, param = 'id') {
  const row = get(db, 'SELECT * FROM contracts WHERE id = ?', id);
  if (!row || row.supplier_id !== supplierId) throw notFound('No contract with that id.', param);
  return row;
}

// the account behind one of the supplier's references, as given in a request; an unknown one answers the consent error,
// so a reference cannot be probed
// a contract booked in the sample console runs only on its holder's sample clock, so the API never changes it
function refuseConsole(db, contractId) {
  if (isConsoleContract(db, contractId)) throw invalidState('This contract belongs to the sample console.');
}

function liveContract(db, supplierId, id, param = 'id') {
  const row = ownContract(db, supplierId, id, param);
  refuseConsole(db, row.id);
  return row;
}

function referencedAccount(db, supplierId, ref, param) {
  if (typeof ref !== 'string' || !ref) throw badRequest(`${param} must be one of your account references, such as the holder_ref of a contract.`, param);
  return accountForRef(db, supplierId, ref);
}

const consentRequired = (message, param = null) => new ApiError(403, 'BUYER_CONSENT_REQUIRED', message, { param });

// the current holder (or the named account) must have authorised this supplier for this contract, or for all of them
function requireMandate(db, supplierId, accountId, contractId, who = 'holder') {
  if (accountId && hasMandate(db, { buyerId: accountId, supplierId, contractId })) return;
  throw consentRequired(`The ${who} has not authorised you to act for them on this contract. They can do it themselves in their Dodona console, or allow you when they book on the hosted booking page.`);
}

const reload = (db, id) => apiContract(db, get(db, 'SELECT * FROM contracts WHERE id = ?', id));

const transferView = (db, supplierId, t) => ({
  object: 'transfer', id: t.id, contract_id: t.contract_id, from_holder_ref: accountRef(db, supplierId, t.from_holder_id), to_ref: accountRef(db, supplierId, t.to_account_id),
  price_micro: t.price_micro, status: t.status, accepted_at: t.accepted_at ?? null, created_at: t.created_at,
});

/* ---------- booking, listing, reading ---------- */

function postContract(input) {
  const { db, scope, body, ctx } = input;
  onlyFields(body, ['quote_id', 'buyer_ref', 'gpus_per_node', 'min_availability']);
  const quoteId = idField(body.quote_id, 'quote_id');
  let quote;
  try { quote = getQuote(db, quoteId); } catch { throw notFound('No quote with that id.', 'quote_id'); }
  if (quote.supplierId !== scope.supplierId) throw notFound('No quote with that id.', 'quote_id');
  const buyerId = referencedAccount(db, scope.supplierId, body.buyer_ref, 'buyer_ref');
  // booking through the API needs the buyer's standing consent for this supplier; otherwise the buyer books on the hosted page
  if (!buyerId || !hasMandate(db, { buyerId, supplierId: scope.supplierId })) {
    throw consentRequired('This buyer has not authorised you to book for them. Send them to the hosted booking page (/book?quote=) to book for themselves.', 'buyer_ref');
  }
  if (body.gpus_per_node !== undefined && !(Number.isSafeInteger(body.gpus_per_node) && body.gpus_per_node >= 1 && body.gpus_per_node <= quote.count)) {
    throw badRequest(`gpus_per_node must be a whole number from 1 to ${quote.count}.`, 'gpus_per_node');
  }
  if (body.min_availability !== undefined && !(typeof body.min_availability === 'number' && body.min_availability > 0 && body.min_availability <= 1)) {
    throw badRequest('min_availability must be a fraction above 0 and at most 1.', 'min_availability');
  }
  const result = bookContract(db, { quoteId, buyerId, gpusPerNode: body.gpus_per_node ?? null, minAvailability: body.min_availability ?? null }, { at: at(ctx), idempotencyKey: serviceKey(input) });
  return reload(db, result.contract.id);
}

function listContracts({ db, scope, url }) {
  const limit = pageSize(url.searchParams.get('limit'));
  const status = url.searchParams.get('status');
  if (status !== null && !CONTRACT_STATUSES.includes(status)) throw badRequest(`status must be one of ${CONTRACT_STATUSES.join(', ')}.`, 'status');
  const startingAfter = url.searchParams.get('starting_after');
  let cursor = null;
  if (startingAfter !== null) {
    cursor = get(db, 'SELECT rowid AS seq FROM contracts WHERE id = ? AND supplier_id = ?', startingAfter, scope.supplierId);
    if (!cursor) throw badRequest('starting_after must be the id of one of your contracts.', 'starting_after');
  }
  // oldest first by insertion, so a page boundary never moves
  const rows = all(db, `SELECT rowid AS seq, * FROM contracts WHERE supplier_id = ? AND rowid > ?${status ? ' AND status = ?' : ''} ORDER BY rowid LIMIT ?`,
    scope.supplierId, cursor?.seq ?? 0, ...(status ? [status] : []), limit + 1);
  return { object: 'list', data: rows.slice(0, limit).map(row => apiContract(db, row)), has_more: rows.length > limit };
}

const readContract = ({ db, scope, params }) => apiContract(db, ownContract(db, scope.supplierId, params.id));

/* ---------- on behalf of the holder ---------- */

function claim(input) {
  const { db, scope, params, body, ctx } = input;
  onlyFields(body, ['gpus']);
  const contract = liveContract(db, scope.supplierId, params.id);
  if (body.gpus !== undefined && !Number.isSafeInteger(body.gpus)) throw badRequest('gpus must be a whole number.', 'gpus');
  requireMandate(db, scope.supplierId, contract.holder_id, contract.id);
  claimContract(db, contract.id, { gpus: body.gpus ?? contract.gpus }, { at: at(ctx), idempotencyKey: serviceKey(input) });
  return reload(db, contract.id);
}

function cancel(input) {
  const { db, scope, params, body, ctx } = input;
  onlyFields(body, []);
  const contract = liveContract(db, scope.supplierId, params.id);
  requireMandate(db, scope.supplierId, contract.holder_id, contract.id);
  const result = cancelContract(db, contract.id, {}, { at: at(ctx), idempotencyKey: serviceKey(input) });
  return { ...reload(db, contract.id), refund_micro: result.refund_micro ?? 0 };
}

function transfer(input) {
  const { db, scope, params, body, ctx } = input;
  onlyFields(body, ['to_ref', 'price_micro']);
  const contract = liveContract(db, scope.supplierId, params.id);
  requireMandate(db, scope.supplierId, contract.holder_id, contract.id);
  const toAccountId = referencedAccount(db, scope.supplierId, body.to_ref, 'to_ref');
  if (!toAccountId) throw notFound('No account with that reference.', 'to_ref');
  if (!Number.isSafeInteger(body.price_micro) || body.price_micro < 0 || body.price_micro > MAX_PRICE_MICRO) {
    throw badRequest('price_micro must be whole micro-dollars, zero or more.', 'price_micro');
  }
  if (toAccountId === contract.holder_id) throw badRequest('Name an account other than the current holder.', 'to_ref');
  const result = offerTransfer(db, contract.id, { toAccountId, priceMicro: body.price_micro }, { at: at(ctx), idempotencyKey: serviceKey(input) });
  return transferView(db, scope.supplierId, get(db, 'SELECT * FROM transfers WHERE id = ?', result.transfer.id));
}

function accept(input) {
  const { db, scope, params, body, ctx } = input;
  onlyFields(body, []);
  const row = get(db, 'SELECT t.*, c.supplier_id FROM transfers t JOIN contracts c ON c.id = t.contract_id WHERE t.id = ?', params.id);
  if (!row || row.supplier_id !== scope.supplierId) throw notFound('No transfer with that id.', 'id');
  refuseConsole(db, row.contract_id);
  requireMandate(db, scope.supplierId, row.to_account_id, row.contract_id, 'named account');
  const result = acceptTransfer(db, row.id, {}, { at: at(ctx), idempotencyKey: serviceKey(input) });
  return {
    ...transferView(db, scope.supplierId, get(db, 'SELECT * FROM transfers WHERE id = ?', row.id)),
    seller_receives_micro: result.seller_micro, platform_fee_micro: result.platform_micro, contract: reload(db, row.contract_id),
  };
}

/* ---------- supplier delivery and usage ---------- */

function delivery(input) {
  const { db, scope, params, body, ctx } = input;
  onlyFields(body, ['status', 'reason']);
  const contract = liveContract(db, scope.supplierId, params.id);
  if (!['started', 'failed'].includes(body.status)) throw badRequest('status must be started (access confirmed) or failed.', 'status');
  if (body.reason !== undefined && (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 200)) throw badRequest('reason must be 1 to 200 characters.', 'reason');
  if (body.status === 'started' && body.reason !== undefined) throw badRequest('reason applies to a failure only.', 'reason');
  const options = { at: at(ctx), idempotencyKey: serviceKey(input) };
  if (body.status === 'started') startDelivery(db, contract.id, options);
  else reportDeliveryFailure(db, contract.id, { reason: body.reason?.trim() ?? 'supplier_reported' }, options);
  return reload(db, contract.id);
}

function usageRecord(db, supplierId, record, i) {
  const param = `records[${i}]`;
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw badRequest(`${param} must be an object.`, param);
  const extra = Object.keys(record).find(k => !['contract_id', 'hour_start', 'available_gpu_hours'].includes(k));
  if (extra) throw badRequest(`Unknown field ${extra}.`, `${param}.${extra}`);
  const contract = liveContract(db, supplierId, idField(record.contract_id, `${param}.contract_id`), `${param}.contract_id`);
  if (typeof record.hour_start !== 'string' || !Number.isFinite(Date.parse(record.hour_start))) throw badRequest(`${param}.hour_start must be an ISO 8601 time on the hour.`, `${param}.hour_start`);
  if (typeof record.available_gpu_hours !== 'number' || !Number.isFinite(record.available_gpu_hours)) throw badRequest(`${param}.available_gpu_hours must be a number.`, `${param}.available_gpu_hours`);
  return { contract, hourStart: new Date(Date.parse(record.hour_start)).toISOString(), availableGpuHours: record.available_gpu_hours, param };
}

function usage(input) {
  const { db, scope, body, ctx } = input;
  onlyFields(body, ['records']);
  if (!Array.isArray(body.records) || body.records.length < 1 || body.records.length > MAX_USAGE_RECORDS) {
    throw badRequest(`records must be a list of 1 to ${MAX_USAGE_RECORDS} hourly records.`, 'records');
  }
  const records = body.records.map((record, i) => usageRecord(db, scope.supplierId, record, i));
  const when = at(ctx);
  // all or none, so one refused record leaves every record of the call unwritten
  const rows = transaction(db, () => records.map(({ contract, hourStart, availableGpuHours, param }, i) => {
    try {
      return recordUsage(db, contract.id, { hourStart, availableGpuHours }, { at: when, idempotencyKey: serviceKey(input, `:${i}`) }).usage;
    } catch (error) {
      if (error && typeof error === 'object' && error.param == null) error.param = param;
      throw error;
    }
  }));
  return { object: 'list', data: rows.map(usageView), has_more: false };
}

/* ---------- exposure ---------- */

function dateParam(url, name, fallback) {
  const value = url.searchParams.get(name);
  if (value === null) return fallback;
  if (!DATE.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`))) throw badRequest(`${name} must be a date such as 2027-01-04.`, name);
  return Date.parse(`${value}T00:00:00Z`);
}

// splits a whole amount over weights so the parts are whole and sum to it exactly (largest remainder)
function allocate(amount, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  if (!amount || !total) return weights.map(() => 0);
  const raw = weights.map(w => (amount * w) / total);
  const parts = raw.map(Math.floor);
  let left = amount - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - parts[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    parts[i] += 1;
    left -= 1;
  }
  return parts;
}

// the hours of each UTC day that a contract's window covers
function hoursByDay(contract) {
  const start = Date.parse(contract.window_start);
  const end = Date.parse(contract.window_end);
  const out = [];
  for (let d = Math.floor(start / DAY_MS) * DAY_MS; d < end; d += DAY_MS) {
    out.push([new Date(d).toISOString().slice(0, 10), (Math.min(end, d + DAY_MS) - Math.max(start, d)) / HOUR_MS]);
  }
  return out;
}

function addContract(days, db, c) {
  const spread = hoursByDay(c);
  const escrow = escrowSummary(db, c.id);
  const held = allocate(escrow.held, spread.map(([, h]) => h));
  const released = allocate(escrow.released, spread.map(([, h]) => h));
  const live = LIVE.includes(c.status);
  const gpus = c.kind === 'cap' && c.status === 'booked' ? c.gpus : c.claimed_gpus;
  spread.forEach(([day, hours], i) => {
    const row = days.get(day);
    if (!row) return;
    row.fee_held_micro += held[i];
    row.fee_released_micro += released[i];
    if (!live) return;
    row.claimed_gpus += c.claimed_gpus;
    const notional = Math.round(gpus * hours * (c.kind === 'cap' ? c.cap_rate_micro : c.fixed_rate_micro));
    if (c.kind === 'cap') row.capped_notional_micro += notional;
    else row.fixed_notional_micro += notional;
  });
}

function exposure({ db, scope, url, ctx }) {
  const today = Math.floor(ctx.now() / DAY_MS) * DAY_MS;
  const from = dateParam(url, 'from', today);
  const to = dateParam(url, 'to', from + (DEFAULT_EXPOSURE_DAYS - 1) * DAY_MS);
  if (to < from) throw badRequest('to must be on or after from.', 'to');
  if ((to - from) / DAY_MS + 1 > MAX_EXPOSURE_DAYS) throw badRequest(`Ask for at most ${MAX_EXPOSURE_DAYS} days.`, 'to');
  const filters = ['gpu_model', 'region'].map(name => [name, url.searchParams.get(name)]).filter(([, v]) => v !== null);
  const where = filters.map(([name]) => ` AND ${name} = ?`).join('');
  const args = filters.map(([, v]) => v);
  const days = new Map();
  for (let d = from; d <= to; d += DAY_MS) {
    days.set(new Date(d).toISOString().slice(0, 10), { reservable_gpus: 0, reserved_gpus: 0, claimed_gpus: 0, capped_notional_micro: 0, fixed_notional_micro: 0, fee_held_micro: 0, fee_released_micro: 0 });
  }
  const first = new Date(from).toISOString().slice(0, 10);
  const last = new Date(to).toISOString().slice(0, 10);
  const capacity = all(db, `SELECT day, SUM(reservable) AS reservable, SUM(reserved) AS reserved FROM capacity_days WHERE supplier_id = ? AND day >= ? AND day <= ?${where} GROUP BY day`,
    scope.supplierId, first, last, ...args);
  for (const row of capacity) Object.assign(days.get(row.day), { reservable_gpus: row.reservable, reserved_gpus: row.reserved });
  const contracts = all(db, `SELECT * FROM contracts WHERE supplier_id = ? AND window_start < ? AND window_end > ?${where} ORDER BY rowid`,
    scope.supplierId, new Date(to + DAY_MS).toISOString(), new Date(from).toISOString(), ...args);
  for (const c of contracts) addContract(days, db, c);
  return { object: 'list', data: [...days].map(([day, row]) => ({ object: 'exposure_day', day, ...row })), has_more: false };
}

/* ---------- route table ---------- */

const ID = { id: 'The contract id, such as ct_0a1b2c3d4e5f6a7b' };
const LIST_QUERY = [
  { name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, description: 'How many to return' },
  { name: 'starting_after', schema: { type: 'string' }, description: 'A contract id, and the page starts after it' },
  { name: 'status', schema: { enum: CONTRACT_STATUSES }, description: 'Only contracts in this status' },
];
const EXPOSURE_QUERY = [
  { name: 'from', schema: { type: 'string', format: 'date' }, description: 'First day, today by default' },
  { name: 'to', schema: { type: 'string', format: 'date' }, description: `Last day, ${DEFAULT_EXPOSURE_DAYS} days in by default, at most ${MAX_EXPOSURE_DAYS} days` },
  ...['gpu_model', 'region'].map(name => ({ name, schema: { type: 'string' }, description: `Only this ${name.replace('_', ' ')}` })),
];

export const CONTRACT_ROUTES = Object.freeze([
  { method: 'POST', path: '/v1/contracts', operationId: 'bookContract', summary: 'Book a quote for a named buyer account', scope: 'supplier', action: 'write', status: 201,
    request: 'ContractInput', response: 'Contract', errors: [400, 403, 404, 409, 422], run: postContract },
  { method: 'GET', path: '/v1/contracts', operationId: 'listContracts', summary: 'Your contracts, oldest first', scope: 'supplier', response: 'ContractList', errors: [400], query: LIST_QUERY,
    run: listContracts },
  { method: 'GET', path: '/v1/contracts/{id}', operationId: 'getContract', summary: 'One of your contracts', scope: 'supplier', response: 'Contract', errors: [404], pathParams: ID,
    run: readContract },
  { method: 'POST', path: '/v1/contracts/{id}/claim', operationId: 'claimContract', summary: 'Claim all or part of a cap on behalf of the holder', scope: 'supplier', action: 'write',
    request: 'ClaimInput', response: 'Contract', errors: [400, 403, 404, 409, 422], pathParams: ID, run: claim },
  { method: 'POST', path: '/v1/contracts/{id}/cancel', operationId: 'cancelContract', summary: 'Cancel a cap on behalf of the holder, for the scheduled refund', scope: 'supplier', action: 'write',
    response: 'CancelledContract', errors: [400, 403, 404, 409], pathParams: ID, run: cancel },
  { method: 'POST', path: '/v1/contracts/{id}/transfer', operationId: 'offerTransfer', summary: 'Offer a cap to a named account at a price, on behalf of the holder', scope: 'supplier', action: 'write',
    status: 201, request: 'TransferInput', response: 'Transfer', errors: [400, 403, 404, 409], pathParams: ID, run: transfer },
  { method: 'POST', path: '/v1/transfers/{id}/accept', operationId: 'acceptTransfer', summary: 'Accept and pay for a transfer on behalf of the named account', scope: 'supplier', action: 'write',
    response: 'AcceptedTransfer', errors: [400, 403, 404, 409], pathParams: { id: 'The transfer id, such as tr_0a1b2c3d4e5f6a7b' }, run: accept },
  { method: 'POST', path: '/v1/contracts/{id}/delivery', operationId: 'reportDelivery', summary: 'Confirm access at the window start, or report a delivery failure', scope: 'supplier', action: 'write',
    request: 'DeliveryInput', response: 'Contract', errors: [400, 404, 409], pathParams: ID, run: delivery },
  { method: 'POST', path: '/v1/usage', operationId: 'recordUsage', summary: 'Post hourly availability records, upserted per contract and hour', scope: 'supplier', action: 'write',
    request: 'UsageInput', response: 'UsageList', errors: [400, 404, 409, 422], run: usage },
  { method: 'GET', path: '/v1/exposure', operationId: 'getExposure', summary: 'Per day, reserved and claimed GPUs, capped notional, and money held and released', scope: 'supplier',
    response: 'ExposureList', errors: [400], query: EXPOSURE_QUERY, run: exposure },
]);

const micro = description => ({ type: 'integer', description });
const nullableMicro = description => ({ oneOf: [micro(description), { type: 'null' }] });
const when = { type: 'string', format: 'date-time' };
const list = item => ({ type: 'object', required: ['object', 'data', 'has_more'], properties: { object: { const: 'list' }, data: { type: 'array', items: { $ref: `#/components/schemas/${item}` } }, has_more: { type: 'boolean' } } });
const ref = name => ({ $ref: `#/components/schemas/${name}` });

const CONTRACT = {
  type: 'object',
  required: ['object', 'id', 'kind', 'status', 'supplier_id', 'buyer_ref', 'holder_ref', 'delivery_spec', 'window_start', 'window_end', 'quantity_gpu_hours', 'escrow', 'quote_id', 'model_id', 'params_version'],
  properties: {
    object: { const: 'contract' }, id: { type: 'string' }, kind: { enum: ['cap', 'fixed'] }, status: { enum: CONTRACT_STATUSES },
    supplier_id: { type: 'string' }, buyer_ref: { type: 'string', description: 'Your reference for the buying account, not its Dodona id' }, holder_ref: { type: 'string', description: 'Your reference for the holder. Changes on transfer' },
    delivery_spec: {
      type: 'object',
      properties: {
        gpu_model: { type: 'string' }, variant: { type: 'string' }, gpus: { type: 'integer' }, gpus_per_node: { type: 'integer' }, claim_increment_gpus: { type: 'integer' },
        interconnect: { type: 'string' }, region: { type: 'string' }, min_availability: { type: 'number', description: 'Availability below this fraction is a delivery failure' },
      },
    },
    window_start: when, window_end: when, claim_by: { oneOf: [when, { type: 'null' }] }, quantity_gpu_hours: { type: 'number' }, claimed_gpus: { type: 'integer' },
    cap_rate_micro: nullableMicro('Caps. Each hour bills at the lower of this and the posted rate'), fixed_rate_micro: nullableMicro('Fixed price. Each hour bills at this rate'),
    reference: { oneOf: [{ type: 'null' }, { type: 'object', properties: { type: { enum: ['supplier_posted', 'fixed_strike'] }, rate_feed_id: { type: 'string' } } }] },
    fee_total_micro: micro('The fee the buyer paid'), platform_fee_micro: micro('Dodona’s share'), supplier_fee_micro: micro('What the supplier receives'),
    deposit_micro: micro('Fixed price. The deposit, credited against invoices'),
    escrow: {
      type: 'object', description: 'Money held for the contract and where it has gone, from the ledger',
      properties: { advance_fraction: { type: 'number' }, held_micro: micro('Held now'), advanced_micro: micro('Paid to the supplier at booking'), released_micro: micro('Released at a terminal state'), refunded_micro: micro('Returned to the buyer') },
    },
    cancellation_schedule: { type: 'array', items: { type: 'object', properties: { min_days_before_claim_by: { type: 'integer' }, refund_fraction: { type: 'number' } } } },
    make_whole: { type: 'object', properties: { rate_cap_multiple: { type: 'number' } } }, replacement_rate_micro: nullableMicro('The holder’s documented replacement rate, after a failure'),
    quote_id: { type: 'string' }, model_id: { type: 'string' }, params_version: { type: 'string' }, created_at: when, updated_at: when,
  },
};
const TRANSFER = {
  type: 'object', required: ['object', 'id', 'contract_id', 'from_holder_ref', 'to_ref', 'price_micro', 'status'],
  properties: {
    object: { const: 'transfer' }, id: { type: 'string' }, contract_id: { type: 'string' }, from_holder_ref: { type: 'string' }, to_ref: { type: 'string' },
    price_micro: micro('What the named account pays'), status: { enum: ['offered', 'accepted', 'withdrawn'] }, accepted_at: { oneOf: [when, { type: 'null' }] }, created_at: when,
  },
};

export const CONTRACT_SCHEMAS = Object.freeze({
  ContractInput: {
    type: 'object', required: ['quote_id', 'buyer_ref'], additionalProperties: false,
    properties: {
      quote_id: { type: 'string', description: 'A live quote of yours' }, buyer_ref: { type: 'string', description: 'Your reference for a buyer who has authorised you to book for them (scope all). Without it the answer is 403 BUYER_CONSENT_REQUIRED and the buyer books on the hosted page' },
      gpus_per_node: { type: 'integer', minimum: 1 }, min_availability: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
    },
  },
  Contract: CONTRACT,
  ContractList: list('Contract'),
  CancelledContract: { allOf: [ref('Contract'), { type: 'object', required: ['refund_micro'], properties: { refund_micro: micro('Refunded to the holder under the schedule, zero by default') } }] },
  ClaimInput: { type: 'object', additionalProperties: false, properties: { gpus: { type: 'integer', minimum: 1, description: 'All of the booked GPUs by default. A multiple of claim_increment_gpus.' } } },
  TransferInput: {
    type: 'object', required: ['to_ref', 'price_micro'], additionalProperties: false,
    properties: { to_ref: { type: 'string', description: 'Your reference for the named account that takes delivery on the same terms' }, price_micro: { type: 'integer', minimum: 0 } },
  },
  Transfer: TRANSFER,
  AcceptedTransfer: {
    allOf: [ref('Transfer'), {
      type: 'object', required: ['seller_receives_micro', 'platform_fee_micro', 'contract'],
      properties: { seller_receives_micro: micro('The price less Dodona’s share'), platform_fee_micro: micro('Dodona’s share of the price'), contract: ref('Contract') },
    }],
  },
  DeliveryInput: {
    type: 'object', required: ['status'], additionalProperties: false,
    properties: { status: { enum: ['started', 'failed'], description: 'started confirms access from the window start, failed reports that the claimed GPUs cannot be provided' }, reason: { type: 'string', maxLength: 200 } },
  },
  UsageInput: {
    type: 'object', required: ['records'], additionalProperties: false,
    properties: {
      records: {
        type: 'array', minItems: 1, maxItems: MAX_USAGE_RECORDS,
        items: {
          type: 'object', required: ['contract_id', 'hour_start', 'available_gpu_hours'], additionalProperties: false,
          properties: { contract_id: { type: 'string' }, hour_start: { ...when, description: 'On the hour, inside the window' }, available_gpu_hours: { type: 'number', minimum: 0, description: 'Claimed GPU-hours made available that hour, used or not' } },
        },
      },
    },
  },
  UsageRecord: {
    type: 'object', required: ['object', 'contract_id', 'hour_start', 'available_gpu_hours', 'disputed'],
    properties: { object: { const: 'usage_record' }, contract_id: { type: 'string' }, hour_start: when, available_gpu_hours: { type: 'number' }, disputed: { type: 'boolean' }, created_at: when, updated_at: when },
  },
  UsageList: list('UsageRecord'),
  ExposureDay: {
    type: 'object', required: ['object', 'day', 'reserved_gpus', 'claimed_gpus', 'capped_notional_micro', 'fee_held_micro', 'fee_released_micro'],
    properties: {
      object: { const: 'exposure_day' }, day: { type: 'string', format: 'date' }, reservable_gpus: { type: 'integer' }, reserved_gpus: { type: 'integer' }, claimed_gpus: { type: 'integer' },
      capped_notional_micro: micro('Caps. GPUs times hours that day times the cap rate'), fixed_notional_micro: micro('Fixed price. GPUs times hours that day times the fixed rate'),
      fee_held_micro: micro('Money held for these contracts, spread over their window days by hours'), fee_released_micro: micro('Money released, spread the same way'),
    },
  },
  ExposureList: list('ExposureDay'),
});
