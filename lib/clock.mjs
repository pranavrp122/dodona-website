/**
 * The console clock. Each account runs its own adjustable clock; advancing it runs everything due on the contracts that
 * account holds up to the new time (claim reminders, lapse at claim-by, delivery start and the supplier's hourly
 * availability, settlement after the dispute window), through the contract service on that clock.
 */
import { all, get, update, transaction, nextSeq } from './db.mjs';
import { advanceHolder, advanceRealTime, OPEN_CONTRACT_STATUSES } from './booking/console-clock.mjs';
import { settlesAt } from './booking/delivery.mjs';
import { syncOrders } from './orders.mjs';
import { SCENARIOS } from './prints.mjs';
import { invalid, isoTime, number, oneOf, onlyKeys } from './validate.mjs';
import { BUYING_ROLES } from './route.mjs';

const DAY_MS = 24 * 3600 * 1000;
const MAX_AHEAD_MS = 400 * DAY_MS;
const FIRED_LIMIT = 200;
const iso = ms => new Date(ms).toISOString();
const OPEN = OPEN_CONTRACT_STATUSES;

/** Contracts move on the holder's clock: an account's clock runs the contracts it holds and no one else's. */
const holds = account => BUYING_ROLES.includes(account.role);
const heldContracts = (db, account) => all(db, `SELECT * FROM contracts WHERE holder_id = ? AND status IN (${OPEN.map(() => '?').join(',')})`, account.id, ...OPEN);

/** Unpaid orders whose quote expired before the clock reached `toIso` can no longer be paid. */
function expireUnpaid(db, account, toIso) {
  const rows = all(db, "SELECT o.ref FROM orders o JOIN quotes q ON q.id = o.quote_id WHERE o.account_id = ? AND o.status = 'pending_payment' AND q.expires_at < ?", account.id, toIso);
  for (const { ref } of rows) update(db, 'orders', { ref }, { status: 'expired', status_reason: 'The quote expired before payment. Order again for a fresh quote.' }, toIso);
}

/** Runs every contract transition due up to `toIso` for the account (from its current clock), and syncs its orders. */
export function runAccount(db, account, toIso) {
  return transaction(db, () => {
    expireUnpaid(db, account, toIso);
    const steps = holds(account) ? advanceHolder(db, account.id, toIso, account.demo_now) : 0;
    syncOrders(db, toIso);
    return steps;
  });
}

/** The next time something is due on the account's contracts, after its clock. */
function nextDue(db, account) {
  const now = account.demo_now;
  const times = heldContracts(db, account).flatMap(c => {
    if (c.status === 'booked' && c.kind === 'cap') return [iso(Date.parse(c.claim_by) - 3 * DAY_MS), iso(Date.parse(c.claim_by) - DAY_MS), iso(Date.parse(c.claim_by) + 1)];
    if (c.status === 'claimed' || c.status === 'booked') return [c.window_start];
    return [iso(settlesAt(c))];
  }).filter(t => t > now);
  return times.sort()[0] ?? null;
}

function targetTime(db, account, body) {
  onlyKeys(body, ['days', 'to', 'until']);
  const given = ['days', 'to', 'until'].filter(key => body[key] !== undefined);
  if (given.length !== 1) throw invalid('Send exactly one of days, to or until.');
  const from = Date.parse(account.demo_now);
  if (body.days !== undefined) return iso(from + number(body.days, 'Days', { min: 0, max: 400 }) * DAY_MS);
  if (body.to !== undefined) return isoTime(body.to, 'To');
  const until = oneOf(body.until, ['next-event', 'settlement'], 'Until');
  const next = until === 'next-event'
    ? nextDue(db, account)
    : heldContracts(db, account).map(c => iso(settlesAt(c))).filter(t => t > account.demo_now).sort()[0];
  return next ?? account.demo_now;
}

const EVENT_TEXT = Object.freeze({
  'contract.booked': 'Contract booked', 'contract.claimed': 'GPUs claimed', 'contract.lapsed': 'Unclaimed, so the contract lapsed',
  'contract.cancelled': 'Contract cancelled', 'contract.transferred': 'Contract transferred', 'contract.transfer_offered': 'Transfer offered',
  'contract.claim_reminder_72h': 'Claim reminder sent', 'contract.claim_reminder_24h': 'Claim reminder sent', 'delivery.started': 'Delivery started',
  'delivery.failed': 'Delivery failed', 'usage.recorded': 'Availability recorded', 'usage.disputed': 'Hour disputed', 'usage.resolved': 'Dispute resolved',
  'contract.settled': 'Settled and the held fee released', 'contract.replacement_documented': 'Replacement rate documented',
});

function firedSince(db, account, eventRow, emailSeq) {
  const events = all(db, `SELECT e.at, e.type, o.ref FROM contract_events e JOIN contracts c ON c.id = e.contract_id
    LEFT JOIN orders o ON o.contract_id = c.id AND o.account_id = ? WHERE e.rowid >= ? AND c.holder_id = ? AND e.type != 'usage.recorded' ORDER BY e.rowid`, account.id, eventRow, account.id)
    .map(e => ({ at: e.at, type: e.type, orderRef: e.ref, message: `${EVENT_TEXT[e.type] || e.type} · ${e.ref ?? ''}`.trim() }));
  const emails = all(db, 'SELECT at, subject, order_ref FROM emails WHERE seq >= ? AND account_id = ? ORDER BY seq', emailSeq, account.id)
    .map(e => ({ at: e.at, type: 'email', orderRef: e.order_ref, message: `Email sent · ${e.subject}` }));
  return [...events, ...emails].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** POST /api/demo/advance. Returns { demoNow, fired, firedCount } where fired lists the latest 200 events and emails. */
export function advance(db, account, body, { nowMs }) {
  const target = targetTime(db, account, body);
  if (target < account.demo_now) throw invalid('The demo clock only moves forward. Use reset to start again.');
  if (Date.parse(target) > nowMs + MAX_AHEAD_MS) throw invalid('The demo clock can run at most 400 days ahead of today.');
  const eventRow = (get(db, 'SELECT MAX(rowid) AS n FROM contract_events').n ?? 0) + 1;
  const emailSeq = nextSeq(db, 'emails');
  transaction(db, () => {
    runAccount(db, account, target);
    update(db, 'accounts', { id: account.id }, { demo_now: target }, iso(nowMs));
  });
  const fired = firedSince(db, account, eventRow, emailSeq);
  return { demoNow: target, fired: fired.slice(-FIRED_LIMIT), firedCount: fired.length };
}

/**
 * The real-time contract timer for a long-running server (off on Vercel): every `intervalMs` it runs what is due at
 * `now()` on contracts held by accounts that are not sample accounts and whose clock is not ahead of real time, then
 * syncs their orders. A failed pass is logged and the next one tries again.
 */
export function createContractTimer({ now = Date.now, intervalMs, logger = console }) {
  let timer = null;
  const pass = db => {
    try {
      const at = iso(now());
      return transaction(db, () => { const moved = advanceRealTime(db, now()); syncOrders(db, at); return moved; });
    } catch { logger.error('[contracts] A real-time contract pass failed.'); return 0; }
  };
  return {
    start(db) {
      if (timer || !(intervalMs > 0)) return;
      timer = setInterval(() => pass(db), intervalMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
    runOnce: pass,
  };
}

/** POST /api/demo/scenario: new synthetic index prints after the real as-of date, shown only when index display is licensed. */
export function setScenario(db, account, body, nowMs) {
  onlyKeys(body, ['scenario']);
  const scenario = oneOf(body.scenario, SCENARIOS, 'Scenario');
  transaction(db, () => {
    update(db, 'accounts', { id: account.id }, { scenario }, iso(nowMs));
    db.prepare('DELETE FROM prints WHERE account_id = ?').run(account.id);
  });
  return get(db, 'SELECT * FROM accounts WHERE id = ?', account.id);
}
