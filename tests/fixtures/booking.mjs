// Shared setup for the contract lifecycle tests: golden case A (spec 4.11) booked on a supplier with a login, and
// checks of the ledger invariants (spec 3.6) that every scenario runs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDatabase, all, get } from '../../lib/db.mjs';
import { createAccount } from '../../lib/auth.mjs';
import { publishRate } from '../../lib/rates/feed.mjs';
import { setCapacity, listCapacity, windowDays } from '../../lib/provider-api/capacity.mjs';
import { createQuote } from '../../lib/booking/quotes.mjs';
import { bookContract, claimContract } from '../../lib/booking/contracts.mjs';
import { recordUsage, startDelivery } from '../../lib/booking/delivery.mjs';
import { hourSlots } from '../../lib/booking/billing.mjs';
import { balance } from '../../lib/booking/escrow.mjs';

process.env.AUDIT_LOG_FILE ??= 'off';

const golden = JSON.parse(readFileSync(new URL('../golden/capstrip-v1.json', import.meta.url), 'utf8'));
export const A = golden.cap_quotes[0];
export const G = golden.fixed_strike_quotes[0];
export const NOW = Date.parse(A.inputs.as_of);
export const HOUR = 3600 * 1000;
export const DAY = 24 * HOUR;
export const iso = ms => new Date(ms).toISOString();
export const WINDOW = { start: iso(Date.parse(A.inputs.window_start)), end: iso(Date.parse(A.inputs.window_end)), claimBy: iso(Date.parse(A.inputs.claim_by)) };
export const BOOK_AT = iso(NOW + 60 * 1000);
export const SETTLE_AT = iso(Date.parse(WINDOW.end) + 72 * HOUR);
const MARKET = { gpuModel: 'H100', region: 'US East' };

/**
 * A database with a supplier (a provider account and its neocloud) posting $3.19 at the quote time and `windowRate`
 * from window start (none when null), `reservable` GPUs a day over the window, and two buyer accounts.
 */
export function world({ windowRate = 4_000_000, reservable = 64 } = {}) {
  const db = openDatabase(':memory:');
  const at = iso(NOW - 2 * HOUR);
  const provider = createAccount(db, { email: 'ops@supplier.example', passwordHash: 'x', company: 'Supplier Co', role: 'provider', capacity: [['H100', 'US East', 512]], at });
  const buyer = createAccount(db, { email: 'buyer@one.example', passwordHash: 'x', company: 'Buyer One', role: 'buyer', at }).id;
  const second = createAccount(db, { email: 'buyer@two.example', passwordHash: 'x', company: 'Buyer Two', role: 'buyer', at }).id;
  const supplierId = provider.neocloud_id;
  const key = { supplierId, ...MARKET };
  publishRate(db, { ...key, rateMicro: 3_190_000, effectiveAt: iso(NOW - HOUR) }, at);
  if (windowRate != null) publishRate(db, { ...key, rateMicro: windowRate, effectiveAt: WINDOW.start }, at);
  setCapacity(db, supplierId, { ...MARKET, days: windowDays(WINDOW.start, WINDOW.end).map(day => ({ day, reservable })) }, at);
  return { db, supplierId, buyer, second, key };
}

/** Case A (or a variant of it) quoted at the golden quote time on the world's supplier. */
export function quoteA(w, overrides = {}) {
  return createQuote(w.db, {
    kind: 'cap', supplierId: w.supplierId, ...MARKET, gpus: A.inputs.gpus, windowStart: WINDOW.start, windowEnd: WINDOW.end,
    claimBy: WINDOW.claimBy, capRate: A.inputs.cap, ...overrides,
  }, { at: NOW });
}

export function bookA(w, overrides = {}, buyerId = w.buyer) {
  return bookContract(w.db, { quoteId: quoteA(w, overrides).id, buyerId }, { at: BOOK_AT }).contract;
}

/** Starts delivery and records `gpus` available in every hour of the window. */
export function deliver(w, contractId, gpus) {
  startDelivery(w.db, contractId, { at: WINDOW.start });
  for (const slot of hourSlots(WINDOW.start, WINDOW.end)) {
    recordUsage(w.db, contractId, { hourStart: slot.hourStart, availableGpuHours: gpus * slot.hours }, { at: iso(Date.parse(slot.hourStart) + HOUR) });
  }
}

/** Books case A, claims `claim` GPUs a day before claim-by and delivers `available` an hour. */
export function bookClaimDeliver(w, { claim = 64, available = claim, overrides = {} } = {}) {
  const contract = bookA(w, overrides);
  claimContract(w.db, contract.id, { gpus: claim }, { at: iso(Date.parse(WINDOW.claimBy) - DAY) });
  deliver(w, contract.id, available);
  return contract;
}

/** Sum of one memo's movements into an account (debits), optionally for one party. */
export function paid(db, contractId, account, memo, partyId = undefined) {
  const party = partyId === undefined ? '' : ' AND party_id = ?';
  const args = partyId === undefined ? [contractId, account, memo] : [contractId, account, memo, partyId];
  return get(db, `SELECT COALESCE(SUM(amount), 0) AS n FROM ledger_entries WHERE contract_id = ? AND account = ? AND direction = 'debit' AND memo = ?${party}`, ...args).n;
}

export const held = (db, contractId) => balance(db, contractId, 'escrow_held');
export const reservedDays = w => listCapacity(w.db, w.supplierId, MARKET).map(d => d.reserved);

/**
 * The spec 3.6 invariants over every ledger entry in the database: each event's entries sum to zero, and no
 * contract's held account is ever negative after any event.
 */
export function assertLedgerInvariants(db) {
  const events = all(db, `SELECT event_id, contract_id, SUM(CASE direction WHEN 'debit' THEN amount ELSE -amount END) AS net,
    SUM(CASE WHEN account = 'escrow_held' THEN (CASE direction WHEN 'debit' THEN amount ELSE -amount END) ELSE 0 END) AS held_change, MIN(rowid) AS first
    FROM ledger_entries GROUP BY event_id ORDER BY first`);
  const running = new Map();
  for (const e of events) {
    assert.equal(e.net, 0, `entries of ${e.event_id} sum to zero`);
    const next = (running.get(e.contract_id) ?? 0) + e.held_change;
    assert.ok(next >= 0, `held never negative on ${e.contract_id}`);
    running.set(e.contract_id, next);
  }
  return events.length;
}
