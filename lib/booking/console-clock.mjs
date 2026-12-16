/**
 * Contracts on the console's per-account clock. Only sample-console contracts (booked in the console, with a seeded sample
 * supplier) run on an account clock; every other contract moves on real time only, through runDue, with usage only from
 * its supplier. Advancing an account's clock steps through each due time of the sample-console contracts it holds (claim reminders, lapse at claim-by, delivery start at window start, settlement after the dispute
 * window) and runs `runDue` at that time for that account only. The seeded suppliers act on the same clock: they confirm
 * access at window start (inside runDue) and post each hour's availability for the claimed GPUs as the hour ends.
 */
import { all, get } from '../db.mjs';
import { seedPostedRates } from '../rates/neocloud-rates.mjs';
import { release } from '../provider-api/capacity.mjs';
import { runDue, REMINDER_HOURS } from './jobs.mjs';
import { recordUsage, resolveDispute, settlesAt } from './delivery.mjs';
import { hourSlots, openDisputes } from './billing.mjs';
import { CONSOLE_CONTRACT_SQL, escrow, msOf, runTransition } from './contract-core.mjs';

const HOUR_MS = 3600 * 1000;
// how long the seeded supplier takes to answer a disputed hour on the account clock
export const DISPUTE_ANSWER_MS = 24 * HOUR_MS;
const STEP_LIMIT = 2000;
export const OPEN_CONTRACT_STATUSES = Object.freeze(['booked', 'claimed', 'delivering', 'delivery_failed']);
const OPEN = OPEN_CONTRACT_STATUSES;
const iso = ms => new Date(ms).toISOString();

// the sample-console contracts an account holds, in the given statuses
const consoleHeld = (db, holderId, statuses) => all(db, `SELECT * FROM contracts WHERE holder_id = ? AND status IN (${statuses.map(() => '?').join(',')}) AND ${CONSOLE_CONTRACT_SQL} ORDER BY created_at, id`, holderId, ...statuses);
const heldBy = (db, holderId) => consoleHeld(db, holderId, OPEN);
const sent = (db, contractId, hours) => Boolean(get(db, 'SELECT 1 AS x FROM contract_events WHERE contract_id = ? AND type = ?', contractId, `contract.claim_reminder_${hours}h`));

/** The times at which something is due on one contract, given the current step time. */
function dueTimes(db, c, nowMs) {
  if (c.status === 'booked' && c.kind === 'cap') {
    const claimBy = msOf(c.claim_by);
    const [late, early] = [...REMINDER_HOURS].sort((a, b) => a - b);
    const times = [claimBy + 1];
    if (!sent(db, c.id, late)) times.push(claimBy - late * HOUR_MS);
    // the earlier reminder only while the later one is not yet due
    if (!sent(db, c.id, early) && nowMs < claimBy - late * HOUR_MS) times.push(claimBy - early * HOUR_MS);
    return times;
  }
  if (c.status === 'claimed' || (c.status === 'booked' && c.kind === 'fixed')) return [msOf(c.window_start)];
  if (!openDisputes(db, c.id)) return [settlesAt(c)];
  return disputedRows(db, c.id).map(r => msOf(r.updated_at) + DISPUTE_ANSWER_MS);
}

const disputedRows = (db, contractId) => all(db, 'SELECT * FROM usage_records WHERE contract_id = ? AND disputed = 1 ORDER BY hour_start', contractId);

/**
 * The seeded supplier answers each dispute raised at least DISPUTE_ANSWER_MS before `untilMs` by accepting the holder's
 * figure (or, with none given, its own record), through the service's resolve transition, so settlement can go ahead.
 */
export function answerDisputes(db, holderId, untilMs) {
  let answered = 0;
  for (const c of consoleHeld(db, holderId, ['delivering', 'delivery_failed'])) {
    for (const row of disputedRows(db, c.id)) {
      const dueMs = msOf(row.updated_at) + DISPUTE_ANSWER_MS;
      if (dueMs > untilMs) continue;
      resolveDispute(db, c.id, { hourStart: row.hour_start, availableGpuHours: row.dispute_gpu_hours ?? row.available_gpu_hours }, { at: iso(dueMs) });
      answered += 1;
    }
  }
  return answered;
}

/** The seeded supplier posts full availability for every ended hour of the claimed GPUs, up to `untilMs`. */
export function postAvailability(db, holderId, untilMs) {
  let posted = 0;
  for (const c of consoleHeld(db, holderId, ['delivering'])) {
    const last = get(db, 'SELECT MAX(hour_start) AS h FROM usage_records WHERE contract_id = ?', c.id).h;
    for (const slot of hourSlots(c.window_start, c.window_end)) {
      const endMs = Date.parse(slot.hourStart) + slot.hours * HOUR_MS;
      if (endMs > untilMs) break;
      if (last && slot.hourStart <= last) continue;
      recordUsage(db, c.id, { hourStart: slot.hourStart, availableGpuHours: c.claimed_gpus * slot.hours }, { at: iso(endMs) });
      posted += 1;
    }
  }
  return posted;
}

/**
 * Runs everything due on the account's contracts from `fromIso` (the clock before the advance) up to `toIso`, earliest
 * first, posting availability as it goes. Anything already overdue runs at `fromIso`. Returns how many steps ran.
 */
export function advanceHolder(db, holderId, toIso, fromIso = toIso) {
  const toMs = Date.parse(toIso);
  // the seeded suppliers' posted rates must cover every hour that may be billed
  seedPostedRates(db, toMs);
  let nowMs = Math.min(Date.parse(fromIso), toMs);
  let steps = 0;
  // a contract whose job failed is recorded once and left alone for the rest of this advance
  const failed = new Set();
  for (; steps < STEP_LIMIT; steps += 1) {
    const next = heldBy(db, holderId).filter(c => !failed.has(c.id)).flatMap(c => dueTimes(db, c, nowMs)).filter(t => t <= toMs).sort((a, b) => a - b)[0];
    if (next == null) break;
    nowMs = Math.max(next, nowMs);
    postAvailability(db, holderId, nowMs);
    answerDisputes(db, holderId, nowMs);
    for (const id of runDue(db, nowMs, { holders: [holderId], console: true, skip: failed }).failed) failed.add(id);
  }
  if (steps >= STEP_LIMIT) throw new Error('Too many contract steps in one advance.');
  postAvailability(db, holderId, toMs);
  answerDisputes(db, holderId, toMs);
  return steps;
}

/**
 * Real-time pass for a long-running server. Every contract that is not a sample-console contract moves with real time,
 * through runDue alone (reminders, lapse, delivery start, settlement), with usage only from its supplier and disputes
 * resolved only by the supplier or an admin. Sample-console contracts held by an account that is not a sample account and
 * whose clock is not ahead run up to real time, never past it. Returns how many contracts or holders moved.
 */
export function advanceRealTime(db, nowMs) {
  const at = iso(nowMs);
  const done = runDue(db, nowMs, { console: false });
  const outside = ['reminded', 'lapsed', 'started', 'settled'].reduce((n, k) => n + done[k].length, 0);
  const holders = all(db, `SELECT DISTINCT contracts.holder_id AS id FROM contracts JOIN accounts a ON a.id = contracts.holder_id
    WHERE contracts.status IN (${OPEN.map(() => '?').join(',')}) AND a.seed_key IS NULL AND a.demo_now <= ? AND ${CONSOLE_CONTRACT_SQL}`, ...OPEN, at).map(r => r.id);
  for (const id of holders) advanceHolder(db, id, at);
  return outside + holders.length;
}

/**
 * An account reset closes the contracts it still holds: capacity is released and whatever is still held goes back to
 * the holder. Sample-data housekeeping only; no webhook and no fee to Dodona.
 */
export function closeForReset(db, holderId, at) {
  for (const c of heldBy(db, holderId)) {
    runTransition(db, c.id, { type: 'contract.closed_on_reset', at }, (row, when) => {
      const gpus = row.status === 'booked' ? row.gpus : row.claimed_gpus;
      if (gpus > 0) release(db, { supplierId: row.supplier_id, gpuModel: row.gpu_model, region: row.region, windowStart: row.window_start, windowEnd: row.window_end, gpus }, when);
      const back = { from: 'escrow_held', to: 'buyer', amount: escrow.held(db, row.id), toParty: row.holder_id, memo: 'reset_return' };
      return { type: 'contract.closed_on_reset', to: 'cancelled', moves: [back], summary: `Contract ${row.id} closed by an account reset` };
    });
  }
}
