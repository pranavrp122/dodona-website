/**
 * Compute leases: buy GPU hours from the pool, then start and stop a machine against them. Time is real wall-clock time
 * from an injected now(), never an account's demo clock. Every buyer lookup filters by account.
 *
 * `backends` is the set from createBackendSet: a lease starts on the backend its account gets (sample accounts always on
 * the in-memory one) and records that name, so it is checked, stopped and expired on the same backend afterwards.
 */
import { all, get, insert, update, newId, newRef, transaction } from '../db.mjs';
import { PlatformError, conflict, notFound, number, onlyKeys } from '../validate.mjs';
import { quoteLease } from './fees.mjs';
import { chargeLease } from './payment.mjs';
import { parsePublicKey } from './keys.mjs';
import { inUse, loadClass, LIVE_STATUSES } from './classes.mjs';
import { runName } from './dstack.mjs';

export const MAX_HOURS = 72;
export const START_TIMEOUT_MS = 15 * 60 * 1000;
const STARTABLE = Object.freeze(['ready', 'stopped', 'failed']);
const iso = ms => new Date(ms).toISOString();
const unavailable = () => new PlatformError(502, 'compute_unavailable', 'The compute pool could not do that right now. Try again in a minute.');
const reload = (db, id) => get(db, 'SELECT * FROM compute_leases WHERE id = ?', id);
const noSsh = { ssh_host: null, ssh_port: null, ssh_user: null };
const set = (db, lease, fields, nowMs) => update(db, 'compute_leases', { id: lease.id }, fields, iso(nowMs));

/* ---------- access ---------- */

/** Whether the account may buy and start: a real backend is invite-only while payment is the test card. */
export function computeAccess(backends, account) {
  const inviteOnly = backends.isLive(backends.nameFor(account));
  return { inviteOnly, allowed: !inviteOnly || account.compute_access === 1 };
}

function requireAccess(backends, account) {
  if (!computeAccess(backends, account).allowed) throw new PlatformError(403, 'invite_only', 'Compute is invite-only for now. Ask us to turn it on for this account.');
}

/* ---------- SSH key ---------- */

export function keyView(db, accountId) {
  const row = get(db, 'SELECT fingerprint, created_at FROM compute_keys WHERE account_id = ?', accountId);
  return row ? { fingerprint: row.fingerprint, savedAt: row.created_at } : null;
}

/** Saves (or replaces) the account's one SSH public key, comment dropped, and returns its fingerprint. */
export function saveKey(db, account, publicKey, nowMs) {
  const { publicKey: key, fingerprint } = parsePublicKey(publicKey);
  db.prepare('INSERT INTO compute_keys (account_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET public_key = excluded.public_key, fingerprint = excluded.fingerprint, created_at = excluded.created_at')
    .run(account.id, key, fingerprint, iso(nowMs));
  return keyView(db, account.id);
}

/* ---------- time ---------- */

/** Seconds used so far, counting the current running stretch, never more than was bought. */
export function secondsUsed(lease, nowMs) {
  const running = lease.status === 'running' && lease.started_at ? Math.max(0, Math.floor((nowMs - Date.parse(lease.started_at)) / 1000)) : 0;
  return Math.min(lease.seconds_purchased, lease.seconds_used + running);
}

// closes the current stretch: adds its seconds to the total and clears the connection details; the run reference stays
function closeStretch(lease, nowMs, status) {
  const used = secondsUsed(lease, nowMs);
  const finalStatus = used >= lease.seconds_purchased ? 'expired' : status;
  return { status: finalStatus, seconds_used: used, started_at: null, ...noSsh, ended_at: finalStatus === 'expired' ? iso(nowMs) : null, last_checked_at: iso(nowMs) };
}

/* ---------- buying ---------- */

/** Validates, quotes, charges and records a lease in the `ready` state. A declined card records nothing. */
export function buyLease(db, backends, account, body, nowMs) {
  requireAccess(backends, account);
  onlyKeys(body, ['classKey', 'hours', 'card']);
  const gpuClass = loadClass(db, body.classKey);
  if (gpuClass.enabled !== 1) throw conflict('That GPU class is not on sale right now.', 'class_closed');
  const hours = number(body.hours, 'Hours', { min: 1, max: MAX_HOURS, integer: true });
  const quote = quoteLease({ hourlyPrice: gpuClass.hourly_price, hours });
  const charge = chargeLease({ card: body.card, amount: quote.total, nowMs });
  const row = {
    id: newId('cl'), ref: newRef('CMP'), account_id: account.id, class_key: gpuClass.key, hours,
    compute_total: quote.computeTotal, platform_fee: quote.platformFee, processing_fee: quote.processingFee, total_paid: quote.total,
    payment_ref: charge.paymentRef, card_brand: charge.brand, card_last4: charge.last4, status: 'ready', seconds_purchased: hours * 3600, seconds_used: 0,
    backend: backends.nameFor(account),
  };
  insert(db, 'compute_leases', row, iso(nowMs));
  return reload(db, row.id);
}

export function loadOwnLease(db, account, ref) {
  const row = get(db, 'SELECT * FROM compute_leases WHERE ref = ? AND account_id = ?', ref, account.id);
  if (!row) throw notFound('No compute lease with that reference on this account.');
  return row;
}

/* ---------- start and stop ---------- */

// claims a slot and fixes the run reference in one transaction, before the backend is asked for anything
function claimStart(db, backends, account, ref, nowMs) {
  return transaction(db, () => {
    const lease = loadOwnLease(db, account, ref);
    if (!STARTABLE.includes(lease.status)) throw conflict(`This lease is ${lease.status}, so it cannot be started.`, 'bad_status');
    if (lease.stop_pending) throw conflict('The last machine on this lease is still shutting down. Try again in a minute.', 'stop_pending');
    if (lease.seconds_used >= lease.seconds_purchased) throw conflict('All the time on this lease has been used.', 'no_time_left');
    if (!get(db, 'SELECT 1 AS x FROM compute_keys WHERE account_id = ?', account.id)) throw conflict('Add your SSH public key before starting a machine.', 'no_key');
    const gpuClass = loadClass(db, lease.class_key);
    if (inUse(db, gpuClass.key) >= gpuClass.slots) throw conflict('No GPU of this class is free right now. Try again shortly.', 'no_capacity');
    const attempts = lease.attempts + 1;
    set(db, lease, { status: 'starting', attempts, run_ref: runName(lease.ref, attempts), backend: backends.nameFor(account), started_at: iso(nowMs), last_checked_at: iso(nowMs), ended_at: null, ...noSsh }, nowMs);
    return { lease: reload(db, lease.id), gpuClass };
  });
}

/**
 * Starts a machine with the time left. A clear refusal from the backend fails the start at once; any other launch error
 * leaves the lease `starting` with its run reference for reconcile to settle.
 */
export async function startLease(db, backends, account, ref, nowMs) {
  requireAccess(backends, account);
  const { lease, gpuClass } = claimStart(db, backends, account, ref, nowMs);
  const backend = backends.get(lease.backend);
  const key = get(db, 'SELECT public_key FROM compute_keys WHERE account_id = ?', account.id).public_key;
  try {
    await backend.launch({ runRef: lease.run_ref, leaseRef: lease.ref, attempt: lease.attempts, gpuClass: { key: gpuClass.key, resources: JSON.parse(gpuClass.resources_json) }, sshPublicKey: key, maxSeconds: lease.seconds_purchased - lease.seconds_used });
  } catch (error) {
    if (error?.definite) { set(db, lease, { status: 'failed', started_at: null }, nowMs); throw unavailable(); }
  }
  const current = reload(db, lease.id);
  // stopped while the launch was out: make sure the run that may now exist is stopped too
  if (current.status !== 'starting' || current.run_ref !== lease.run_ref) {
    await backend.stop(lease.run_ref).catch(() => set(db, current, { stop_pending: 1 }, nowMs));
    return reload(db, lease.id);
  }
  return reconcileLease(db, backends, current, nowMs);
}

/** Stops the machine early; the unused time stays on the lease. A failed stop is owed and retried by reconcile. */
export async function stopLease(db, backends, account, ref, nowMs) {
  const lease = loadOwnLease(db, account, ref);
  if (!LIVE_STATUSES.includes(lease.status)) throw conflict(`This lease is ${lease.status}, so there is nothing to stop.`, 'bad_status');
  const stopped = await backends.get(lease.backend).stop(lease.run_ref).then(() => true, () => false);
  set(db, lease, { ...closeStretch(reload(db, lease.id), nowMs, 'stopped'), stop_pending: stopped ? 0 : 1 }, nowMs);
  return reload(db, lease.id);
}

/* ---------- reconcile ---------- */

// ends the lease's run; if the backend cannot be reached the stop is owed, the slot stays held and reconcile retries
async function endRun(db, backends, lease, nowMs, status) {
  const stopped = await backends.get(lease.backend).stop(lease.run_ref).then(() => true, () => false);
  set(db, lease, { ...closeStretch(lease, nowMs, status), stop_pending: stopped ? 0 : 1 }, nowMs);
  return reload(db, lease.id);
}

async function retryOwedStop(db, backends, lease, nowMs) {
  const stopped = await backends.get(lease.backend).stop(lease.run_ref).then(() => true, () => false);
  set(db, lease, stopped ? { stop_pending: 0, last_checked_at: iso(nowMs) } : { last_checked_at: iso(nowMs) }, nowMs);
  return reload(db, lease.id);
}

// what a backend state means for a live lease; a lease that never got running ends as failed, never as stopped
function settledFields(current, run, nowMs) {
  if (run.state === 'running' && run.ssh) {
    const ssh = { ssh_host: run.ssh.host, ssh_port: run.ssh.port, ssh_user: run.ssh.user };
    return current.status === 'starting' ? { ...ssh, status: 'running', started_at: iso(nowMs) } : ssh;
  }
  if (run.state === 'stopped' || run.state === 'failed') return closeStretch(current, nowMs, current.status === 'starting' || run.state === 'failed' ? 'failed' : 'stopped');
  return {};
}

/** Brings one lease in line with its run: running, stopped, failed, stuck starting, out of time, or a stop still owed. */
export async function reconcileLease(db, backends, lease, nowMs) {
  if (lease.stop_pending) return retryOwedStop(db, backends, lease, nowMs);
  if (!LIVE_STATUSES.includes(lease.status) || !lease.run_ref) return lease;
  if (lease.status === 'running' && secondsUsed(lease, nowMs) >= lease.seconds_purchased) return endRun(db, backends, lease, nowMs, 'expired');
  let run;
  try { run = await backends.get(lease.backend).status(lease.run_ref); } catch {
    run = { state: 'unknown' };
  }
  // the lease may have been stopped while the status call was out
  const current = reload(db, lease.id);
  if (!LIVE_STATUSES.includes(current.status) || current.run_ref !== lease.run_ref) return current;
  const fields = settledFields(current, run, nowMs);
  if (current.status === 'starting' && !fields.status && nowMs - Date.parse(current.started_at) > START_TIMEOUT_MS) return endRun(db, backends, current, nowMs, 'failed');
  set(db, current, { ...fields, last_checked_at: iso(nowMs) }, nowMs);
  return reload(db, current.id);
}

/** Reconciles every live lease and every owed stop, or only one account's; one failing lease never stops the rest. */
export async function reconcileAll(db, backends, nowMs, accountId = null) {
  const marks = LIVE_STATUSES.map(() => '?').join(',');
  const pending = `(status IN (${marks}) OR stop_pending = 1)`;
  const rows = accountId
    ? all(db, `SELECT * FROM compute_leases WHERE account_id = ? AND ${pending}`, accountId, ...LIVE_STATUSES)
    : all(db, `SELECT * FROM compute_leases WHERE ${pending}`, ...LIVE_STATUSES);
  for (const row of rows) await reconcileLease(db, backends, row, nowMs).catch(() => {});
  return rows.length;
}

/* ---------- views ---------- */

const sshCommand = ({ ssh_host: host, ssh_port: port, ssh_user: user }) => `ssh ${port && port !== 22 ? `-p ${port} ` : ''}${user}@${host}`;

/** A lease as its buyer sees it: no run reference, backend, provider or machine names. */
export function leaseView(db, lease, nowMs) {
  const used = secondsUsed(lease, nowMs);
  const label = get(db, 'SELECT label FROM compute_classes WHERE key = ?', lease.class_key)?.label ?? lease.class_key;
  const live = lease.status === 'running' && lease.ssh_host && lease.ssh_user;
  return {
    ref: lease.ref, classKey: lease.class_key, label, hours: lease.hours, status: lease.status,
    computeTotal: lease.compute_total, platformFee: lease.platform_fee, processingFee: lease.processing_fee, totalPaid: lease.total_paid,
    card: lease.card_last4 ? { brand: lease.card_brand, last4: lease.card_last4 } : null,
    secondsPurchased: lease.seconds_purchased, secondsUsed: used, secondsLeft: lease.seconds_purchased - used,
    ssh: live ? { host: lease.ssh_host, port: lease.ssh_port, user: lease.ssh_user, command: sshCommand(lease) } : null,
    canStart: STARTABLE.includes(lease.status) && used < lease.seconds_purchased && !lease.stop_pending, canStop: LIVE_STATUSES.includes(lease.status),
    createdAt: lease.created_at, endedAt: lease.ended_at,
  };
}

export const listLeases = (db, accountId, nowMs) => all(db, 'SELECT * FROM compute_leases WHERE account_id = ? ORDER BY created_at DESC, ref', accountId).map(row => leaseView(db, row, nowMs));

/** Every lease with the internal fields, for the admin console only. */
export function adminLeases(db, nowMs) {
  return all(db, 'SELECT l.*, a.email, a.company FROM compute_leases l JOIN accounts a ON a.id = l.account_id ORDER BY l.created_at DESC, l.ref').map(row => ({
    ...leaseView(db, row, nowMs), account: { id: row.account_id, email: row.email, company: row.company },
    runRef: row.run_ref, backend: row.backend, stopPending: row.stop_pending === 1, attempts: row.attempts, paymentRef: row.payment_ref,
    startedAt: row.started_at, lastCheckedAt: row.last_checked_at, sshTarget: row.ssh_host ? { host: row.ssh_host, port: row.ssh_port, user: row.ssh_user } : null,
  }));
}
