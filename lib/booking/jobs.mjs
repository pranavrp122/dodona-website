/**
 * Contract jobs (spec 3.5): one pass that sends claim reminders 72 and 24 hours before claim_by, lapses caps not
 * claimed by claim_by, starts delivery at window start and settles after window_end plus the dispute window. Every
 * step is an idempotent transition, so the pass is safe to run as often as wanted. No timer is started here.
 */
import { get } from '../db.mjs';
import { contractsWhere, lapseContract } from './contracts.mjs';
import { openDisputes } from './billing.mjs';
import { settleContract, settlesAt, startDelivery } from './delivery.mjs';
import { invalidState, msOf, runTransition } from './contract-core.mjs';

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
 * Runs every due job at `now` and returns what it did, as contract ids by kind of job. `holders`, when given, limits
 * the pass to contracts those accounts hold (the console runs each account's contracts on its own clock).
 */
export function runDue(db, now, { holders = null } = {}) {
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const at = new Date(nowMs).toISOString();
  const done = { reminded: [], lapsed: [], started: [], settled: [] };
  const scope = holders ? ` AND holder_id IN (${holders.map(() => '?').join(',') || "''"})` : '';
  const where = (sql, ...args) => contractsWhere(db, `(${sql})${scope}`, ...args, ...(holders || []));
  for (const c of where("status = 'booked' AND kind = 'cap'")) {
    if (nowMs > msOf(c.claim_by)) {
      lapseContract(db, c.id, { at });
      done.lapsed.push(c.id);
      continue;
    }
    const hours = reminderDue(c, nowMs);
    if (hours != null && !sent(db, c.id, reminderType(hours))) {
      sendClaimReminder(db, c.id, hours, { at });
      done.reminded.push(c.id);
    }
  }
  const ready = where("(kind = 'cap' AND status = 'claimed') OR (kind = 'fixed' AND status = 'booked')");
  for (const c of ready.filter(row => nowMs >= msOf(row.window_start))) {
    startDelivery(db, c.id, { at });
    done.started.push(c.id);
  }
  const delivering = where("status IN ('delivering', 'delivery_failed')");
  for (const c of delivering.filter(row => nowMs >= settlesAt(row) && !openDisputes(db, row.id))) {
    settleContract(db, c.id, { at });
    done.settled.push(c.id);
  }
  return done;
}
