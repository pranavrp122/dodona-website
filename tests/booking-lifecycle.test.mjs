// Contract lifecycle rules beyond the section 7 amounts: idempotent transitions, refusals, webhook events with stable
// ids, the claim reminder and lifecycle emails (and their copy), the job pass, disputes, fee plans, the receivable on a
// shortfall, the fixed-price default, an append-only ledger and no price-based payouts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { all, get } from '../lib/db.mjs';
import { publishRate } from '../lib/rates/feed.mjs';
import { createQuote } from '../lib/booking/quotes.mjs';
import { bookContract, claimContract, lapseContract, cancelContract, offerTransfer, acceptTransfer, recordBuyerDefault, loadContract } from '../lib/booking/contracts.mjs';
import { startDelivery, reportDeliveryFailure, documentReplacement, recordUsage, disputeUsage, resolveDispute, settleContract } from '../lib/booking/delivery.mjs';
import { runDue } from '../lib/booking/jobs.mjs';
import { setFeePlan, feePlanFor } from '../lib/booking/fee-plans.mjs';
import { createLedgerEscrow, balance } from '../lib/booking/escrow.mjs';
import { TEMPLATES } from '../lib/outbox.mjs';
import { list as auditList } from '../lib/audit.mjs';
import { A, NOW, DAY, HOUR, iso, WINDOW, BOOK_AT, SETTLE_AT, world, quoteA, bookA, bookClaimDeliver, paid, held, reservedDays, assertLedgerInvariants } from './fixtures/booking.mjs';

const F = A.outputs.fee_total_micro;
const CLAIM_AT = iso(Date.parse(WINDOW.claimBy) - DAY);
const counts = db => ['contract_events', 'ledger_entries', 'api_events', 'emails', 'transfers'].map(t => get(db, `SELECT COUNT(*) AS n FROM ${t}`).n);
const eventTypes = (db, contractId) => all(db, "SELECT type FROM api_events WHERE json_extract(payload_json, '$.contract.id') = ? ORDER BY seq", contractId).map(r => r.type);
const sorted = list => [...list].sort();

function rejects(fn, status, code) {
  assert.throws(fn, error => error.status === status && error.code === code, `expected ${status} ${code}`);
}

/** Runs a transition twice; the repeat returns the identical result and writes nothing. */
function once(db, fn) {
  const first = fn();
  const before = counts(db);
  assert.deepEqual(fn(), first, 'a repeat returns the same result');
  assert.deepEqual(counts(db), before, 'a repeat has no effect');
  return first;
}

test('every transition is idempotent, by repeat and by idempotency key', () => {
  const w = world({ windowRate: 4_000_000, reservable: 128 });
  const quote = quoteA(w);
  const booked = once(w.db, () => bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: BOOK_AT, idempotencyKey: 'book-1' }));
  const id = booked.contract.id;
  assert.deepEqual(bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: BOOK_AT }), booked, 'the same quote books once');
  const offer = once(w.db, () => offerTransfer(w.db, id, { toAccountId: w.second, priceMicro: 0 }, { at: BOOK_AT, idempotencyKey: 'offer-1' }));
  once(w.db, () => acceptTransfer(w.db, offer.transfer.id, {}, { at: BOOK_AT }));
  once(w.db, () => claimContract(w.db, id, { gpus: 64 }, { at: CLAIM_AT }));
  once(w.db, () => startDelivery(w.db, id, { at: WINDOW.start }));
  const hourEnd = iso(Date.parse(WINDOW.start) + HOUR);
  once(w.db, () => recordUsage(w.db, id, { hourStart: WINDOW.start, availableGpuHours: 64 }, { at: hourEnd }));
  once(w.db, () => documentReplacement(w.db, id, { rateMicro: 4_100_000 }, { at: WINDOW.start, idempotencyKey: 'repl-1' }));
  once(w.db, () => disputeUsage(w.db, id, { hourStart: WINDOW.start, reason: 'idle nodes' }, { at: hourEnd }));
  once(w.db, () => resolveDispute(w.db, id, { hourStart: WINDOW.start, availableGpuHours: 64 }, { at: hourEnd, idempotencyKey: 'res-1' }));
  once(w.db, () => reportDeliveryFailure(w.db, id, {}, { at: iso(Date.parse(WINDOW.start) + HOUR) }));
  once(w.db, () => settleContract(w.db, id, { at: SETTLE_AT }));
  rejects(() => claimContract(w.db, id, { gpus: 64 }, { at: CLAIM_AT, idempotencyKey: 'book-1' }), 409, 'IDEMPOTENCY_KEY_REUSED');
  rejects(() => bookContract(w.db, { quoteId: quoteA(w).id, buyerId: w.buyer }, { at: BOOK_AT, idempotencyKey: 'book-1' }), 409, 'IDEMPOTENCY_KEY_REUSED');
  const other = bookA(w, { claimBy: iso(Date.parse(WINDOW.claimBy) - HOUR) }, w.second);
  once(w.db, () => lapseContract(w.db, other.id, { at: WINDOW.claimBy }));
  assertLedgerInvariants(w.db);
});

test('cancellation and the fixed-price default are idempotent too, and release capacity', () => {
  const w = world({ reservable: 128 });
  const c = bookA(w);
  once(w.db, () => cancelContract(w.db, c.id, {}, { at: BOOK_AT }));
  const quote = createQuote(w.db, { kind: 'fixed', supplierId: w.supplierId, gpuModel: 'H100', region: 'US East', gpus: 64, windowStart: WINDOW.start, windowEnd: WINDOW.end }, { at: NOW });
  const fixed = bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: BOOK_AT }).contract;
  rejects(() => cancelContract(w.db, fixed.id, {}, { at: BOOK_AT }), 409, 'INVALID_STATE');
  const result = once(w.db, () => recordBuyerDefault(w.db, fixed.id, { at: iso(NOW + DAY) }));
  assert.equal(result.contract.status, 'cancelled');
  assert.equal(paid(w.db, fixed.id, 'supplier', 'deposit_forfeit'), 3_537_408_000);
  assert.equal(held(w.db, fixed.id), 0);
  assert.ok(reservedDays(w).every(n => n === 0), 'capacity released by cancellation and default');
  assertLedgerInvariants(w.db);
});

test('floors are never booked, and an expired or moved quote is refused with nothing reserved', () => {
  const w = world({ windowRate: null });
  const floor = createQuote(w.db, { kind: 'floor_indicative', supplierId: w.supplierId, gpuModel: 'H100', region: 'US East', gpus: 64, windowStart: WINDOW.start, windowEnd: WINDOW.end, floorRate: 2.9 }, { at: NOW });
  rejects(() => bookContract(w.db, { quoteId: floor.id, buyerId: w.buyer }, { at: BOOK_AT }), 422, 'FLOOR_NOT_BOOKABLE');
  const quote = quoteA(w);
  rejects(() => bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: iso(NOW + 16 * 60 * 1000) }), 422, 'QUOTE_EXPIRED');
  publishRate(w.db, { ...w.key, rateMicro: 3_300_000, effectiveAt: iso(NOW + 5 * 60 * 1000) }, iso(NOW + 5 * 60 * 1000));
  rejects(() => bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: iso(NOW + 10 * 60 * 1000) }), 422, 'REQUOTE_REQUIRED');
  assert.equal(get(w.db, 'SELECT COUNT(*) AS n FROM contracts').n, 0);
  assert.equal(get(w.db, 'SELECT COUNT(*) AS n FROM ledger_entries').n, 0);
  assert.ok(reservedDays(w).every(n => n === 0));
});

test('capacity runs out: a second booking of the same 64 GPUs is refused and rolled back', () => {
  const w = world();
  bookA(w);
  rejects(() => bookA(w), 422, 'CAPACITY_UNAVAILABLE');
  assert.equal(get(w.db, 'SELECT COUNT(*) AS n FROM contracts').n, 1);
  assert.ok(reservedDays(w).every(n => n === 64));
});

test('claims are checked: after claim-by, in the wrong quantity, or by someone else', () => {
  const w = world();
  const c = bookA(w);
  rejects(() => claimContract(w.db, c.id, { gpus: 64 }, { at: iso(Date.parse(WINDOW.claimBy) + 1) }), 422, 'CLAIM_BY_INVALID');
  rejects(() => claimContract(w.db, c.id, { gpus: 65 }, { at: CLAIM_AT }), 422, 'CLAIM_QUANTITY_INVALID');
  rejects(() => claimContract(w.db, c.id, { gpus: 0 }, { at: CLAIM_AT }), 422, 'CLAIM_QUANTITY_INVALID');
  rejects(() => claimContract(w.db, c.id, { gpus: 64, by: w.second }, { at: CLAIM_AT }), 403, 'forbidden');
  rejects(() => lapseContract(w.db, c.id, { at: CLAIM_AT }), 409, 'INVALID_STATE');
  rejects(() => startDelivery(w.db, c.id, { at: WINDOW.start }), 409, 'INVALID_STATE');
  rejects(() => bookContract(w.db, { quoteId: quoteA(w, { gpus: 60, claimIncrementGpus: 8 }).id, buyerId: w.buyer }, { at: BOOK_AT }), 422, 'CLAIM_QUANTITY_INVALID');
});

test('a transfer goes only before claim-by, only to the named account, and notifies the supplier', () => {
  const w = world();
  const c = bookA(w);
  rejects(() => offerTransfer(w.db, c.id, { toAccountId: w.second, priceMicro: 1 }, { at: WINDOW.claimBy }), 409, 'INVALID_STATE');
  rejects(() => offerTransfer(w.db, c.id, { toAccountId: w.buyer, priceMicro: 1 }, { at: BOOK_AT }), 400, 'INVALID_REQUEST');
  const offer = offerTransfer(w.db, c.id, { toAccountId: w.second, priceMicro: 2_000_000_000 }, { at: BOOK_AT });
  rejects(() => acceptTransfer(w.db, offer.transfer.id, { by: w.buyer }, { at: BOOK_AT }), 403, 'forbidden');
  rejects(() => acceptTransfer(w.db, offer.transfer.id, {}, { at: WINDOW.claimBy }), 409, 'INVALID_STATE');
  acceptTransfer(w.db, offer.transfer.id, {}, { at: BOOK_AT });
  assert.deepEqual(eventTypes(w.db, c.id), ['contract.booked', 'contract.transferred']);
  assert.equal(get(w.db, "SELECT supplier_id FROM api_events WHERE type = 'contract.transferred'").supplier_id, w.supplierId);
  assertLedgerInvariants(w.db);
});

test('webhook events follow the lifecycle with stable ids', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookClaimDeliver(w);
  const settled = settleContract(w.db, c.id, { at: SETTLE_AT });
  const types = eventTypes(w.db, c.id);
  assert.deepEqual(types.filter(t => t !== 'usage.recorded'), ['contract.booked', 'contract.claimed', 'delivery.started', 'contract.settled', 'payout.released']);
  assert.equal(types.filter(t => t === 'usage.recorded').length, 168);
  assert.equal(settled.webhook_event_ids.length, 2);
  for (const id of settled.webhook_event_ids) assert.match(id, /^evt_[0-9a-f]{24}$/);
  assert.deepEqual(settleContract(w.db, c.id, { at: SETTLE_AT }).webhook_event_ids, settled.webhook_event_ids, 'a repeat returns the same event ids');
  const payout = JSON.parse(get(w.db, "SELECT payload_json FROM api_events WHERE type = 'payout.released'").payload_json);
  assert.equal(payout.payout.amount_micro, settled.statement.supplierPaidMicro);
});

test('each transition writes one audit trail entry, and a repeat writes none', () => {
  const w = world();
  const c = bookA(w);
  claimContract(w.db, c.id, { gpus: 64 }, { at: CLAIM_AT });
  claimContract(w.db, c.id, { gpus: 64 }, { at: CLAIM_AT });
  const entries = auditList({ limit: 1000, kind: 'contract' }).filter(e => e.ref === c.id);
  assert.deepEqual(entries.map(e => e.data.type).reverse(), ['contract.booked', 'contract.claimed']);
});

test('lapse, cancellation and a delivery failure emit their events', () => {
  const w = world({ reservable: 192 });
  const lapsing = bookA(w);
  const cancelling = bookA(w);
  const failing = bookA(w);
  claimContract(w.db, failing.id, { gpus: 64 }, { at: CLAIM_AT });
  cancelContract(w.db, cancelling.id, {}, { at: CLAIM_AT });
  runDue(w.db, Date.parse(WINDOW.claimBy) + 1);
  reportDeliveryFailure(w.db, failing.id, {}, { at: iso(Date.parse(WINDOW.claimBy) + HOUR) });
  assert.deepEqual(eventTypes(w.db, lapsing.id), ['contract.booked', 'contract.lapsed', 'payout.released']);
  assert.deepEqual(eventTypes(w.db, cancelling.id), ['contract.booked', 'contract.cancelled', 'payout.released']);
  assert.deepEqual(eventTypes(w.db, failing.id), ['contract.booked', 'contract.claimed', 'delivery.failed']);
  assertLedgerInvariants(w.db);
});

test('runDue sends the 72 and 24 hour reminders once, lapses, starts and settles, and is safe to repeat', () => {
  const w = world({ windowRate: 4_000_000, reservable: 128 });
  const unclaimed = bookA(w);
  const claimed = bookA(w);
  const both = sorted([unclaimed.id, claimed.id]);
  const claimBy = Date.parse(WINDOW.claimBy);
  assert.deepEqual(runDue(w.db, claimBy - 80 * HOUR).reminded, []);
  assert.deepEqual(sorted(runDue(w.db, claimBy - 72 * HOUR).reminded), both);
  assert.deepEqual(runDue(w.db, claimBy - 70 * HOUR).reminded, [], 'the 72 hour reminder goes once');
  assert.deepEqual(sorted(runDue(w.db, claimBy - 24 * HOUR).reminded), both);
  assert.deepEqual(runDue(w.db, claimBy - 23 * HOUR).reminded, [], 'the 24 hour reminder goes once');
  claimContract(w.db, claimed.id, { gpus: 64 }, { at: iso(claimBy - 2 * HOUR) });
  assert.deepEqual(runDue(w.db, claimBy + 1).lapsed, [unclaimed.id]);
  assert.deepEqual(runDue(w.db, claimBy + 2).lapsed, []);
  assert.deepEqual(runDue(w.db, Date.parse(WINDOW.start)).started, [claimed.id]);
  assert.deepEqual(runDue(w.db, Date.parse(WINDOW.start) + HOUR).started, []);
  for (let t = Date.parse(WINDOW.start); t < Date.parse(WINDOW.end); t += HOUR) recordUsage(w.db, claimed.id, { hourStart: iso(t), availableGpuHours: 64 }, { at: iso(t + HOUR) });
  assert.deepEqual(runDue(w.db, Date.parse(SETTLE_AT) - 1).settled, [], 'not before the dispute window closes');
  assert.deepEqual(runDue(w.db, SETTLE_AT).settled, [claimed.id]);
  assert.deepEqual(runDue(w.db, SETTLE_AT), { reminded: [], lapsed: [], started: [], settled: [], failed: [] });
  assert.equal(loadContract(w.db, claimed.id).status, 'settled');
  const reminders = all(w.db, "SELECT subject FROM emails WHERE account_id = ? AND subject LIKE 'Claim %'", w.buyer).map(r => r.subject);
  assert.deepEqual(sorted(reminders), sorted(both.flatMap(id => [`Claim ${id} within 72 hours`, `Claim ${id} within 24 hours`])));
  assertLedgerInvariants(w.db);
});

test('the lifecycle emails are queued in the outbox and follow the copy rules', () => {
  const w = world({ windowRate: 4_000_000, reservable: 256 });
  const settled = bookClaimDeliver(w);
  settleContract(w.db, settled.id, { at: SETTLE_AT });
  const lapsing = bookA(w);
  const cancelling = bookA(w);
  cancelContract(w.db, cancelling.id, {}, { at: BOOK_AT });
  runDue(w.db, Date.parse(WINDOW.claimBy) - 24 * HOUR);
  lapseContract(w.db, lapsing.id, { at: iso(Date.parse(WINDOW.claimBy) + 1) });
  const failing = bookA(w);
  claimContract(w.db, failing.id, { gpus: 64 }, { at: CLAIM_AT });
  reportDeliveryFailure(w.db, failing.id, {}, { at: iso(Date.parse(WINDOW.claimBy) + HOUR) });
  const mails = all(w.db, "SELECT subject, body, order_ref FROM emails WHERE account_id = ? AND subject != 'Welcome to Dodona' ORDER BY seq", w.buyer);
  const kinds = new Set(mails.map(m => m.subject.split(' ')[0]));
  for (const kind of ['Booked', 'Claimed', 'Statement', 'Cancelled', 'Claim', 'Lapsed', 'Delivery']) assert.ok(kinds.has(kind), `${kind} email queued`);
  assert.match(mails.find(m => m.subject === `Statement for ${settled.id}`).body, /Compute billed: \$37,632\.000000/);
  assert.match(mails.find(m => m.subject === `Booked ${settled.id}`).body, /capped at \$3\.50\/GPU-h[\s\S]*Fee held until delivery: \$2,802\.245965/);
  assert.ok(mails.every(m => m.order_ref), 'each email names its contract');
  // the copy test's rules: no banned words, and a colon only on a "Key: value" line
  const banned = /\b(?:mock\w*|simulat\w*|fake\w*|pretend\w*|demo)\b/i;
  const keyValue = line => /^[A-Z][A-Za-z ,'()-]{0,60}: \S/.test(line) && !/\. /.test(line);
  const proseColon = text => text.replace(/\b\d{1,2}:\d{2}\b/g, '').match(/\S{0,40}:\s\S{0,40}/)?.[0];
  for (const m of mails) {
    assert.ok(!banned.test(m.subject + m.body), `no banned word in ${m.subject}`);
    assert.equal(proseColon(m.subject), undefined, m.subject);
    for (const line of m.body.split('\n').filter(l => !keyValue(l))) assert.equal(proseColon(line), undefined, `${m.subject}: ${line}`);
  }
  const templates = ['contract_booked', 'contract_claim_reminder', 'contract_claimed', 'contract_lapsed', 'contract_cancelled', 'contract_delivery_failed', 'contract_settled'];
  assert.ok(templates.every(t => TEMPLATES[t]));
});

test('a usage record can be disputed within the window, holds settlement, and is locked until resolved', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookClaimDeliver(w);
  const last = iso(Date.parse(WINDOW.end) - HOUR);
  rejects(() => disputeUsage(w.db, c.id, { hourStart: WINDOW.start }, { at: iso(Date.parse(WINDOW.start) + 80 * HOUR) }), 409, 'INVALID_STATE');
  rejects(() => disputeUsage(w.db, c.id, { hourStart: last, by: w.second }, { at: WINDOW.end }), 403, 'forbidden');
  disputeUsage(w.db, c.id, { hourStart: last, reason: 'nodes unreachable', by: w.buyer }, { at: WINDOW.end });
  rejects(() => recordUsage(w.db, c.id, { hourStart: last, availableGpuHours: 10 }, { at: WINDOW.end }), 409, 'INVALID_STATE');
  rejects(() => settleContract(w.db, c.id, { at: SETTLE_AT }), 409, 'DISPUTE_OPEN');
  assert.deepEqual(runDue(w.db, SETTLE_AT).settled, []);
  resolveDispute(w.db, c.id, { hourStart: last, availableGpuHours: 64 }, { at: SETTLE_AT });
  rejects(() => settleContract(w.db, c.id, { at: iso(Date.parse(WINDOW.end) + HOUR) }), 409, 'SETTLEMENT_NOT_DUE');
  assert.equal(settleContract(w.db, c.id, { at: SETTLE_AT }).statement.billedMicro, 37_632_000_000);
  rejects(() => recordUsage(w.db, c.id, { hourStart: WINDOW.start, availableGpuHours: 1 }, { at: SETTLE_AT }), 409, 'INVALID_STATE');
});

test('take-or-pay: a record is the availability of claimed GPUs in one hour of the window', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookClaimDeliver(w);
  rejects(() => recordUsage(w.db, c.id, { hourStart: WINDOW.start, availableGpuHours: 65 }, { at: WINDOW.start }), 400, 'INVALID_REQUEST');
  rejects(() => recordUsage(w.db, c.id, { hourStart: iso(Date.parse(WINDOW.start) + 60 * 1000), availableGpuHours: 1 }, { at: WINDOW.start }), 400, 'INVALID_REQUEST');
  rejects(() => recordUsage(w.db, c.id, { hourStart: WINDOW.end, availableGpuHours: 1 }, { at: WINDOW.start }), 400, 'INVALID_REQUEST');
  assert.equal(settleContract(w.db, c.id, { at: SETTLE_AT }).statement.billedMicro, 37_632_000_000);
});

test('a shortfall becomes a receivable from the supplier; Dodona funds none of it, and make-whole is capped', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookA(w);
  claimContract(w.db, c.id, { gpus: 64 }, { at: CLAIM_AT });
  reportDeliveryFailure(w.db, c.id, { reason: 'no capacity' }, { at: iso(Date.parse(WINDOW.start) - HOUR) });
  documentReplacement(w.db, c.id, { rateMicro: 9_000_000 }, { at: WINDOW.start });
  const { statement } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(statement.feeRefundMicro, F, 'nothing delivered refunds the whole fee');
  assert.equal(statement.makeWholeMicro, 10_752 * (7_000_000 - 3_500_000), 'the replacement rate is capped at 2 x the cap');
  assert.equal(balance(w.db, c.id, 'platform'), 0, 'Dodona takes nothing and funds nothing');
  assert.equal(statement.buyerRemedyPaidMicro, F - 595_477_268, 'everything held goes to the buyer');
  assert.equal(statement.receivableMicro, F + statement.makeWholeMicro - (F - 595_477_268));
  assert.equal(balance(w.db, c.id, 'receivable_supplier'), statement.receivableMicro);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('fee plans: take_rate by default; bps_notional replaces the 15% take for one supplier', () => {
  const w = world({ reservable: 128 });
  assert.deepEqual(feePlanFor(w.db, w.supplierId), { plan: 'take_rate', bps: null });
  rejects(() => setFeePlan(w.db, w.supplierId, { plan: 'bps_notional' }), 400, 'invalid');
  setFeePlan(w.db, w.supplierId, { plan: 'bps_notional', bps: 50 }, BOOK_AT);
  const c = bookA(w);
  // 50 bps of $3.50 x 10,752 GPU-hours
  assert.equal(c.platform_fee_micro, 188_160_000);
  assert.equal(c.supplier_fee_micro, F - 188_160_000);
  assert.equal(c.fee_plan, 'bps_notional');
  lapseContract(w.db, c.id, { at: iso(Date.parse(WINDOW.claimBy) + 1) });
  assert.equal(paid(w.db, c.id, 'platform', 'platform_fee'), 188_160_000);
  assert.equal(balance(w.db, c.id, 'supplier'), F - 188_160_000);
  assert.deepEqual(feePlanFor(world().db, w.supplierId).plan, 'take_rate', 'another supplier record keeps the default');
  assertLedgerInvariants(w.db);
});

test('the ledger and the contract event log are append-only, and the escrow provider holds nothing itself', () => {
  const w = world();
  const c = bookA(w);
  assert.throws(() => w.db.prepare('UPDATE ledger_entries SET amount = 1').run(), /cannot be changed/);
  assert.throws(() => w.db.prepare('DELETE FROM ledger_entries').run(), /cannot be changed/);
  assert.throws(() => w.db.prepare("UPDATE contract_events SET type = 'x'").run(), /cannot be changed/);
  assert.throws(() => w.db.prepare('DELETE FROM contract_events').run(), /cannot be changed/);
  const escrow = createLedgerEscrow();
  assert.equal(escrow.name, 'ledger');
  assert.doesNotMatch(escrow.label, /mock|simulat|fake|pretend|demo/i);
  assert.equal(escrow.held(w.db, c.id), held(w.db, c.id));
  w.db.exec('BEGIN');
  rejects(() => escrow.move(w.db, c.id, 'cev_probe', [{ from: 'escrow_held', to: 'platform', amount: F, memo: 'probe' }], BOOK_AT), 409, 'ESCROW_SHORT');
  w.db.exec('ROLLBACK');
  assertLedgerInvariants(w.db);
});

test('no contract code buys back a contract or reads a market price outside billing', () => {
  for (const file of ['contracts.mjs', 'contract-core.mjs', 'delivery.mjs', 'jobs.mjs', 'money-flows.mjs', 'escrow.mjs', 'fee-plans.mjs', 'billing.mjs']) {
    const source = readFileSync(new URL(`../lib/booking/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source.replace(/no buyback/gi, ''), /buyback|buy back/i, file);
    if (file !== 'billing.mjs') assert.doesNotMatch(source, /billingRateAt|rateAt\(|latestRate|freshRate|rates\/feed/, `${file} reads no market price`);
  }
});
