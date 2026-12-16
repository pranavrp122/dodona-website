/**
 * EscrowProvider (spec 3.6): every money movement is an instruction to an escrow agent. Dodona records instructions and
 * never holds funds. This provider records each instruction as two ledger entries (append-only double entry), so
 * the entries for one event sum to zero, and refuses any instruction that would take the held account below zero.
 *
 * Interface: { name, label, move(db, contractId, eventId, moves, at) → instructions, held(db, contractId) → micro-dollars }.
 * A move is { from, to, amount, fromParty?, toParty?, memo } with accounts buyer, escrow_held, supplier, platform or
 * receivable_supplier and an integer amount in micro-dollars.
 */
import { all, get, newId, update } from '../db.mjs';
import { PlatformError } from '../validate.mjs';
import { assertMicro } from '../money.mjs';

export const ESCROW_ACCOUNTS = Object.freeze(['buyer', 'escrow_held', 'supplier', 'platform', 'receivable_supplier']);

// a debit adds to an account, a credit takes from it
const SIGNED = "SUM(CASE direction WHEN 'debit' THEN amount ELSE -amount END)";

/** Balance of one account (optionally one party's) within a contract's ledger. */
export function balance(db, contractId, account, partyId = undefined) {
  const party = partyId === undefined ? '' : ' AND party_id IS ?';
  const args = partyId === undefined ? [contractId, account] : [contractId, account, partyId];
  return get(db, `SELECT COALESCE(${SIGNED}, 0) AS n FROM ledger_entries WHERE contract_id = ? AND account = ?${party}`, ...args).n;
}

/** Sum of one event's entries; zero for every event by construction. */
export const eventSum = (db, eventId) => get(db, `SELECT COALESCE(${SIGNED}, 0) AS n FROM ledger_entries WHERE event_id = ?`, eventId).n;

/** The escrow summary on a contract (3.1): held now, advanced, released at terminal states, refunded to buyers. */
export function escrowSummary(db, contractId) {
  const paid = (memos, account) => get(db, `SELECT COALESCE(SUM(amount), 0) AS n FROM ledger_entries WHERE contract_id = ? AND direction = 'debit' AND account = ? AND memo IN (${memos.map(() => '?').join(',')})`,
    contractId, account, ...memos).n;
  return {
    held: balance(db, contractId, 'escrow_held'),
    advanced: paid(['advance'], 'supplier'),
    released: paid(['fee_release', 'settlement', 'deposit_forfeit'], 'supplier') + paid(['platform_fee', 'compute_platform'], 'platform'),
    refunded: paid(['refund', 'make_whole', 'deposit_return', 'reset_return'], 'buyer'),
  };
}

function checkMove(move) {
  if (!ESCROW_ACCOUNTS.includes(move.from) || !ESCROW_ACCOUNTS.includes(move.to) || move.from === move.to) throw new Error(`Unknown escrow movement ${move.from} to ${move.to}.`);
  assertMicro(move.amount, move.memo || 'amount');
  if (move.amount < 0) throw new Error('An escrow movement cannot be negative.');
}

const INSERT = 'INSERT INTO ledger_entries (id, contract_id, event_id, account, party_id, direction, amount, memo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';

/** The provider that records instructions in the ledger. Call it inside the transition's transaction. */
export function createLedgerEscrow() {
  return Object.freeze({
    name: 'ledger',
    label: 'Escrow instructions recorded in the ledger',
    move(db, contractId, eventId, moves, at) {
      const instructions = [];
      for (const move of moves) {
        checkMove(move);
        if (move.amount === 0) continue;
        const memo = move.memo || '';
        db.prepare(INSERT).run(newId('le'), contractId, eventId, move.from, move.fromParty ?? null, 'credit', move.amount, memo, at);
        db.prepare(INSERT).run(newId('le'), contractId, eventId, move.to, move.toParty ?? null, 'debit', move.amount, memo, at);
        instructions.push({ from: move.from, to: move.to, amount_micro: move.amount, memo });
      }
      if (balance(db, contractId, 'escrow_held') < 0) throw new PlatformError(409, 'ESCROW_SHORT', 'This would take the escrow balance below zero.');
      if (eventSum(db, eventId) !== 0) throw new Error('Ledger entries for one event must sum to zero.');
      const s = escrowSummary(db, contractId);
      update(db, 'contracts', { id: contractId }, { escrow_held_micro: s.held, escrow_advanced_micro: s.advanced, escrow_released_micro: s.released, escrow_refunded_micro: s.refunded }, at);
      return instructions;
    },
    held: (db, contractId) => balance(db, contractId, 'escrow_held'),
  });
}

/** Every entry of a contract, oldest first. */
export const ledgerFor = (db, contractId) => all(db, 'SELECT * FROM ledger_entries WHERE contract_id = ? ORDER BY rowid', contractId);
