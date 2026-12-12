// Spec section 7 scenarios at service level, to the micro-dollar: S1, S2, S3, S4a, S4b, S5, S6, S9, S10, S11, S12.
// Every scenario also checks the ledger invariants of 3.6 and ends with nothing left held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuote } from '../lib/booking/quotes.mjs';
import { bookContract, claimContract, cancelContract, offerTransfer, acceptTransfer, loadContract } from '../lib/booking/contracts.mjs';
import { documentReplacement, reportDeliveryFailure, settleContract } from '../lib/booking/delivery.mjs';
import { runDue } from '../lib/booking/jobs.mjs';
import { balance } from '../lib/booking/escrow.mjs';
import {
  A, G, NOW, DAY, HOUR, iso, WINDOW, BOOK_AT, SETTLE_AT, world, quoteA, bookA, bookClaimDeliver, deliver, paid, held, reservedDays, assertLedgerInvariants,
} from './fixtures/booking.mjs';

const F = A.outputs.fee_total_micro;
const supplierTotal = (w, id) => balance(w.db, id, 'supplier');
const platformTotal = (w, id) => balance(w.db, id, 'platform');
const TERMS = ['kind', 'supplier_id', 'buyer_id', 'gpu_model', 'gpus', 'claim_increment_gpus', 'region', 'min_availability', 'window_start', 'window_end', 'claim_by',
  'quantity_gpu_hours', 'cap_rate_micro', 'reference_type', 'fee_total_micro', 'platform_fee_micro', 'supplier_fee_micro', 'advance_fraction', 'quote_id', 'model_id', 'params_version'];
const termsOf = row => Object.fromEntries(TERMS.map(k => [k, row[k]]));

test('golden case A books at the spec fee with the 25% advance', () => {
  const w = world();
  const c = bookA(w);
  assert.deepEqual([c.fee_total_micro, c.platform_fee_micro, c.supplier_fee_micro], [2_802_245_965, 420_336_895, 2_381_909_070]);
  assert.equal(c.quantity_gpu_hours, 10_752);
  assert.equal(c.advance_fraction, 0.25);
  assert.equal(paid(w.db, c.id, 'supplier', 'advance'), 595_477_268);
  assert.equal(held(w.db, c.id), F - 595_477_268);
  assert.equal(c.escrow_held_micro, F - 595_477_268);
  assert.ok(reservedDays(w).every(n => n === 64), 'every day of the window is reserved');
  assertLedgerInvariants(w.db);
});

test('S1: claim all, posted $4.00 all week, bills at the $3.50 cap', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookClaimDeliver(w);
  const { statement } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(statement.billedMicro, 37_632_000_000);
  assert.equal(paid(w.db, c.id, 'platform', 'platform_fee'), 420_336_895);
  assert.equal(paid(w.db, c.id, 'platform', 'compute_platform'), 376_320_000);
  assert.equal(platformTotal(w, c.id), 420_336_895 + 376_320_000);
  assert.equal(supplierTotal(w, c.id), 2_381_909_070 + 37_255_680_000);
  assert.equal(held(w.db, c.id), 0);
  assert.equal(loadContract(w.db, c.id).status, 'settled');
  assertLedgerInvariants(w.db);
});

test('S2: claim all, posted $3.30 all week, bills at the posted rate', () => {
  const w = world({ windowRate: 3_300_000 });
  const c = bookClaimDeliver(w);
  const { statement } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(statement.billedMicro, 35_481_600_000);
  assert.equal(paid(w.db, c.id, 'platform', 'compute_platform'), 354_816_000);
  assert.equal(supplierTotal(w, c.id), 2_381_909_070 + 35_481_600_000 - 354_816_000);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('S3: no claim by claim-by lapses, releases capacity and keeps the fee', () => {
  const w = world();
  const c = bookA(w);
  runDue(w.db, Date.parse(WINDOW.claimBy) + 1);
  assert.equal(loadContract(w.db, c.id).status, 'lapsed');
  assert.ok(reservedDays(w).every(n => n === 0), 'capacity released');
  assert.equal(supplierTotal(w, c.id), 2_381_909_070);
  assert.equal(platformTotal(w, c.id), 420_336_895);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('S4a: default schedule, cancel 12 days before claim-by refunds nothing', () => {
  const w = world();
  const c = bookA(w);
  const result = cancelContract(w.db, c.id, {}, { at: iso(Date.parse(WINDOW.claimBy) - 12 * DAY) });
  assert.equal(result.refund_micro, 0);
  assert.equal(result.contract.status, 'cancelled');
  assert.ok(reservedDays(w).every(n => n === 0), 'capacity released');
  assert.equal(supplierTotal(w, c.id), 2_381_909_070);
  assert.equal(platformTotal(w, c.id), 420_336_895);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('S4b: a 25% refund for 7 to 14 days before claim-by, cancelled 12 days before', () => {
  const w = world();
  const schedule = [{ min_days_before_claim_by: 0, refund_fraction: 0 }, { min_days_before_claim_by: 7, refund_fraction: 0.25 }, { min_days_before_claim_by: 15, refund_fraction: 0 }];
  const quote = quoteA(w, { cancellationSchedule: schedule });
  assert.ok(quote.warnings.some(x => x.code === 'REFUND_NOT_PRICED'), 'the quote carries REFUND_NOT_PRICED');
  assert.equal(quote.fee.totalMicro, F);
  const c = bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: BOOK_AT }).contract;
  assert.equal(c.advance_fraction, 0.25, 'min(0.25, 1 - 0.25)');
  const result = cancelContract(w.db, c.id, { by: w.buyer }, { at: iso(Date.parse(WINDOW.claimBy) - 12 * DAY) });
  assert.equal(result.refund_micro, 700_561_491);
  assert.equal(paid(w.db, c.id, 'buyer', 'refund', w.buyer), 700_561_491);
  assert.equal(F - 700_561_491, 2_101_684_474, 'retained fee');
  assert.equal(platformTotal(w, c.id), 315_252_671);
  assert.equal(supplierTotal(w, c.id), 1_786_431_803);
  assert.equal(paid(w.db, c.id, 'supplier', 'advance'), 595_477_268);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('S5: the supplier provides 32 of 64 GPUs; fee refund and make-whole are netted against it', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookClaimDeliver(w, { claim: 64, available: 32 });
  documentReplacement(w.db, c.id, { rateMicro: 4_200_000, by: w.buyer }, { at: iso(Date.parse(WINDOW.start) + DAY) });
  const { statement, contract } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(contract.status, 'settled');
  assert.equal(statement.failed, true, 'availability of 50% is below min_availability');
  assert.equal(statement.undeliveredGpuHours, 5_376);
  assert.equal(statement.feeRefundMicro, 1_401_122_982);
  assert.equal(statement.makeWholeMicro, 3_763_200_000);
  assert.equal(statement.billedMicro, 18_816_000_000);
  assert.equal(statement.retainedFeeMicro, 1_401_122_983);
  assert.equal(paid(w.db, c.id, 'platform', 'platform_fee'), 210_168_447);
  assert.equal(paid(w.db, c.id, 'platform', 'compute_platform'), 188_160_000);
  assert.equal(paid(w.db, c.id, 'buyer', 'refund', w.buyer), 1_401_122_982);
  assert.equal(paid(w.db, c.id, 'buyer', 'make_whole', w.buyer), 3_763_200_000);
  // the supplier's fee share and compute share, less make-whole
  assert.equal(supplierTotal(w, c.id), (1_401_122_983 - 210_168_447) + (18_816_000_000 - 188_160_000) - 3_763_200_000);
  assert.equal(statement.receivableMicro, 0);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('S6: transfer to a named account for $2,000, which claims; then as S1', () => {
  const w = world({ windowRate: 4_000_000 });
  const c = bookA(w);
  const offer = offerTransfer(w.db, c.id, { toAccountId: w.second, priceMicro: 2_000_000_000, by: w.buyer }, { at: iso(NOW + HOUR) });
  const accepted = acceptTransfer(w.db, offer.transfer.id, { by: w.second }, { at: iso(NOW + 2 * HOUR) });
  assert.equal(accepted.seller_micro, 1_900_000_000);
  assert.equal(accepted.platform_micro, 100_000_000);
  assert.equal(paid(w.db, c.id, 'buyer', 'transfer_proceeds', w.buyer), 1_900_000_000);
  assert.equal(paid(w.db, c.id, 'platform', 'resale_fee'), 100_000_000);
  const after = loadContract(w.db, c.id);
  assert.equal(after.holder_id, w.second);
  assert.deepEqual(termsOf(after), termsOf(c), 'terms unchanged');
  assert.throws(() => claimContract(w.db, c.id, { gpus: 64, by: w.buyer }, { at: iso(NOW + 3 * HOUR) }), { code: 'forbidden' }, 'the seller can no longer claim');
  claimContract(w.db, c.id, { gpus: 64, by: w.second }, { at: iso(NOW + 3 * HOUR) });
  deliver(w, c.id, 64);
  const { statement } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(statement.billedMicro, 37_632_000_000);
  assert.equal(paid(w.db, c.id, 'platform', 'platform_fee'), 420_336_895);
  assert.equal(paid(w.db, c.id, 'platform', 'compute_platform'), 376_320_000);
  assert.equal(supplierTotal(w, c.id), 2_381_909_070 + 37_255_680_000);
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});

test('S9: fixed price, same window and size, with the deposit credited', () => {
  const w = world();
  const quote = createQuote(w.db, { kind: 'fixed', supplierId: w.supplierId, gpuModel: 'H100', region: 'US East', gpus: 64, windowStart: WINDOW.start, windowEnd: WINDOW.end }, { at: NOW });
  const booked = bookContract(w.db, { quoteId: quote.id, buyerId: w.buyer }, { at: BOOK_AT }).contract;
  assert.equal(booked.fixed_rate_micro, 3_290_000);
  assert.equal(booked.deposit_micro, 3_537_408_000);
  assert.equal(held(w.db, booked.id), 3_537_408_000);
  runDue(w.db, Date.parse(WINDOW.start));
  assert.equal(loadContract(w.db, booked.id).status, 'delivering');
  deliver(w, booked.id, 64);
  const { statement } = settleContract(w.db, booked.id, { at: SETTLE_AT });
  assert.equal(statement.billedMicro, 35_374_080_000);
  assert.equal(statement.depositCreditMicro, 3_537_408_000);
  assert.equal(statement.buyerPaidMicro, 35_374_080_000 - 3_537_408_000);
  assert.equal(paid(w.db, booked.id, 'platform', 'compute_platform'), 353_740_800);
  assert.equal(supplierTotal(w, booked.id), 35_374_080_000 - 353_740_800);
  assert.equal(held(w.db, booked.id), 0);
  assertLedgerInvariants(w.db);
});

test('S10: claim increment 8, claim 32 of 64; a claim of 30 is refused', () => {
  const w = world({ windowRate: 4_000_000, reservable: 128 });
  const c = bookA(w, { claimIncrementGpus: 8 });
  assert.equal(c.claim_increment_gpus, 8);
  assert.equal(c.fee_total_micro, F, 'the increment does not change the fee');
  claimContract(w.db, c.id, { gpus: 32 }, { at: iso(Date.parse(WINDOW.claimBy) - DAY) });
  assert.ok(reservedDays(w).every(n => n === 32), 'capacity for 32 GPUs released at claim');
  deliver(w, c.id, 32);
  const { statement } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(statement.billedMicro, 18_816_000_000);
  assert.equal(paid(w.db, c.id, 'platform', 'compute_platform'), 188_160_000);
  assert.equal(paid(w.db, c.id, 'platform', 'platform_fee'), 420_336_895, 'the fee split is unchanged');
  assert.equal(statement.failed, false);
  const other = bookA(w, { claimIncrementGpus: 8 });
  assert.throws(() => claimContract(w.db, other.id, { gpus: 30 }, { at: iso(Date.parse(WINDOW.claimBy) - DAY) }), { status: 422, code: 'CLAIM_QUANTITY_INVALID' });
  assert.equal(loadContract(w.db, other.id).status, 'booked');
  assertLedgerInvariants(w.db);
});

test('S11: three clean deliveries earn the 50% advance; a delivery failure drops it back to 25%', () => {
  const w = world({ reservable: 64 * 6 });
  for (let i = 0; i < 3; i += 1) settleContract(w.db, bookClaimDeliver(w).id, { at: SETTLE_AT });
  const first = bookA(w);
  assert.equal(first.advance_fraction, 0.5);
  assert.equal(paid(w.db, first.id, 'supplier', 'advance'), 1_190_954_535);
  const failing = bookClaimDeliver(w);
  reportDeliveryFailure(w.db, failing.id, {}, { at: iso(Date.parse(SETTLE_AT) + HOUR) });
  const second = bookA(w);
  assert.equal(second.advance_fraction, 0.25);
  assert.equal(paid(w.db, second.id, 'supplier', 'advance'), 595_477_268);
  assertLedgerInvariants(w.db);
});

test('S12: case A as fixed strike bills every claimed hour at the cap', () => {
  const w = world({ windowRate: 3_000_000 });
  const c = bookClaimDeliver(w, { overrides: { referenceType: 'fixed_strike' } });
  assert.equal(c.reference_type, 'fixed_strike');
  assert.equal(c.fee_total_micro, G.outputs.fee_total_micro);
  assert.equal(c.fee_total_micro, 7_983_436_118);
  const { statement } = settleContract(w.db, c.id, { at: SETTLE_AT });
  assert.equal(statement.billedMicro, 37_632_000_000, 'the $3.00 posted rate is not used');
  assert.equal(held(w.db, c.id), 0);
  assertLedgerInvariants(w.db);
});
