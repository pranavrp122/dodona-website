/**
 * Contract jobs (spec 3.5): one pass that sends claim reminders 72 and 24 hours before claim_by, lapses caps not
 * claimed by claim_by, starts delivery at window start and settles after window_end plus the dispute window. Every
 * step is an idempotent transition, so the pass is safe to run as often as wanted. No timer is started here.
 */
import { get, newId } from '../db.mjs';
import { contractsWhere, lapseContract } from './contracts.mjs';
import { openDisputes } from './billing.mjs';
import { settleContract, settlesAt, startDelivery } from './delivery.mjs';
import { CONSOLE_CONTRACT_SQL, invalidState, msOf, runTransition } from './contract-core.mjs';

const HOUR_MS = 3600 * 1000;
export const REMINDER_HOURS = Object.freeze([72, 24]);

const reminderType = hours => `contract.claim_reminder_${hours}h`;

/** One claim reminder email, sent at most once per contract and lead time. */
export function sendClaimReminder(db, contractId, hours, { at }) {
  return runTransition(db, contractId, { type: reminderType(hours), at }, c => {
    if (c.status !== 'booked' || c.kind !== 'cap') throw invalidState('Only a booked cap gets a claim reminder.');
    return { type: reminderType(hours), emails: [{ template: 'contract_claim_reminder', hours }] };
  });
}

/** The reminder due now: the nearest lead time already reached, or none. */
function reminderDue(contract, nowMs) {
  const left = msOf(contract.claim_by) - nowMs;
  return [...REMINDER_HOURS].sort((a, b) => a - b).find(hours => left <= hours * HOUR_MS) ?? null;
}

const sent = (db, contractId, type) => Boolean(get(db, 'SELECT 1 AS x FROM contract_events WHERE contract_id = ? AND type = ?', contractId, type));

/**
 * Records that a job failed on one contract, for an admin to see (GET /api/admin/contract-failures). The same failure
 * is recorded once until something else happens on the contract, so a pass that keeps failing does not fill the log.
 */
export function recordJobFailure(db, contract, job, error, at) {
  const code = error?.code || 'ERROR';
  const last = get(db, 'SELECT type, result_json FROM contract_events WHERE contract_id = ? ORDER BY rowid DESC LIMIT 1', contract.id);
  if (last?.type === 'job.failed') {
    const prior = JSON.parse(last.result_json);
    if (prior.job === job && prior.code === code) return false;
  }
  const result = { job, code, message: String(error?.message || error).slice(0, 300), status: contract.status };
  db.prepare('INSERT INTO contract_events (id, contract_id, type, from_status, to_status, idempotency_key, result_json, at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(newId('cev'), contract.id, 'job.failed', contract.status, contract.status, null, JSON.stringify(result), at, at);
  return true;
}

/**
 * Runs every due job at `now` and returns what it did, as contract ids by kind of job. Each contract's job runs in its
 * own transaction: one that throws is recorded on that contract (`failed`) and the pass carries on with the rest.
 * Options: `holders` limits the pass to contracts those accounts hold; `console` true limits it to sample-console
 * contracts and false to every other contract; `skip` is a set of contract ids to leave alone.
 */
export function runDue(db, now, { holders = null, console: consoleOnly = null, skip = null } = {}) {
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const at = new Date(nowMs).toISOString();
  const done = { reminded: [], lapsed: [], started: [], settled: [], failed: [] };
  const holderSql = holders ? ` AND holder_id IN (${holders.map(() => '?').join(',') || "''"})` : '';
  const originSql = consoleOnly === true ? ` AND ${CONSOLE_CONTRACT_SQL}` : consoleOnly === false ? ` AND NOT ${CONSOLE_CONTRACT_SQL}` : '';
  const where = sql => contractsWhere(db, `(${sql})${holderSql}${originSql}`, ...(holders || [])).filter(c => !skip?.has(c.id));
  const attempt = (c, job, list, fn) => {
    try {
      fn();
      list.push(c.id);
    } catch (error) {
      recordJobFailure(db, c, job, error, at);
      done.failed.push(c.id);
    }
  };
  for (const c of where("status = 'booked' AND kind = 'cap'")) {
    if (nowMs > msOf(c.claim_by)) {
      attempt(c, 'lapse', done.lapsed, () => lapseContract(db, c.id, { at }));
      continue;
    }
    const hours = reminderDue(c, nowMs);
    if (hours != null && !sent(db, c.id, reminderType(hours))) attempt(c, 'reminder', done.reminded, () => sendClaimReminder(db, c.id, hours, { at }));
  }
  const ready = where("(kind = 'cap' AND status = 'claimed') OR (kind = 'fixed' AND status = 'booked')");
  for (const c of ready.filter(row => nowMs >= msOf(row.window_start))) attempt(c, 'start', done.started, () => startDelivery(db, c.id, { at }));
  const delivering = where("status IN ('delivering', 'delivery_failed')");
  for (const c of delivering.filter(row => nowMs >= settlesAt(row) && !openDisputes(db, row.id))) attempt(c, 'settle', done.settled, () => settleContract(db, c.id, { at }));
  return done;
}
