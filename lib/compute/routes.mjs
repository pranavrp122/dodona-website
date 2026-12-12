/** Compute pool API: the buyer's pool, key and leases, the operator's classes, leases and invite list, and the reconcile timer. */
import { all, get, update } from '../db.mjs';
import { route, ADMIN, BUYING_ROLES } from '../route.mjs';
import { email as emailField, invalid, notFound, onlyKeys } from '../validate.mjs';
import { listPool, adminClasses, saveClass, loadClass } from './classes.mjs';
import { quoteLease } from './fees.mjs';
import { listApiKeys, createApiKey, revokeApiKey } from '../api/keys.mjs';
import { isLiveBackend } from './backend.mjs';
import { keyView, saveKey, buyLease, startLease, stopLease, reconcileAll, listLeases, leaseView, adminLeases, computeAccess, MAX_HOURS } from './leases.mjs';

const TEN_MINUTES = 10 * 60 * 1000;
export const RECONCILE_MS = 30 * 1000;

/**
 * Checks live leases and owed stops against their backends every `intervalMs` (0 turns the timer off, as on Vercel,
 * where the buyer's reads reconcile instead). start(db) is safe to call more than once; the timer never keeps the process alive.
 */
export function createComputeReconciler({ backends, now = Date.now, intervalMs = RECONCILE_MS, logger = console }) {
  let timer = null;
  let running = false;
  const tick = async db => {
    if (running) return;
    running = true;
    try { await reconcileAll(db, backends, now()); } catch { logger.error('[compute] A reconcile pass failed.'); } finally { running = false; }
  };
  return {
    start(db) {
      if (timer || !(intervalMs > 0)) return;
      timer = setInterval(() => { tick(db); }, intervalMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

function hoursParam(value) {
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_HOURS) throw invalid(`Hours must be a whole number from 1 to ${MAX_HOURS}.`);
  return hours;
}

const accessList = db => all(db, 'SELECT id, email, company FROM accounts WHERE compute_access = 1 ORDER BY email');

/** POST /api/admin/compute/access: turns invite-only compute access on or off for the account with that email. */
function setAccess(db, body, at) {
  onlyKeys(body, ['email', 'enabled']);
  if (typeof body.enabled !== 'boolean') throw invalid('Enabled must be true or false.');
  const row = get(db, 'SELECT id, role FROM accounts WHERE email = ?', emailField(body.email));
  if (!row || !BUYING_ROLES.includes(row.role)) throw notFound('No buying account with that email.');
  update(db, 'accounts', { id: row.id }, { compute_access: body.enabled ? 1 : 0 }, at);
  return accessList(db);
}

export function computeRoutes({ now, limit, clientAddress, compute: backends, computeReconciler }) {
  const buyer = { roles: BUYING_ROLES };
  const at = () => new Date(now()).toISOString();
  const mine = async (db, account) => {
    computeReconciler?.start(db);
    await reconcileAll(db, backends, now(), account.id);
    return { pool: listPool(db), key: keyView(db, account.id), leases: listLeases(db, account.id, now()), apiKeys: listApiKeys(db, account.id), access: computeAccess(backends, account), maxHours: MAX_HOURS };
  };
  return [
    route('GET', '/api/compute', async ({ db, account }) => ({ body: await mine(db, account) }), buyer),
    route('GET', '/api/compute/quote', ({ db, url }) => {
      const gpuClass = loadClass(db, url.searchParams.get('classKey'));
      if (gpuClass.enabled !== 1) throw invalid('That GPU class is not on sale right now.');
      const hours = hoursParam(url.searchParams.get('hours'));
      return { body: { classKey: gpuClass.key, hours, quote: quoteLease({ hourlyPrice: gpuClass.hourly_price, hours }) } };
    }, buyer),
    route('POST', '/api/compute/key', ({ db, account, body, request }) => {
      limit(clientAddress(request), 'compute-key', 30, TEN_MINUTES);
      return { body: { key: saveKey(db, account, onlyKeys(body, ['publicKey']).publicKey, now()) } };
    }, { ...buyer, body: true }),
    route('POST', '/api/compute/leases', ({ db, account, body, request }) => {
      limit(clientAddress(request), 'compute-buy', 30, TEN_MINUTES);
      return { status: 201, body: { lease: leaseView(db, buyLease(db, backends, account, body, now()), now()) } };
    }, { ...buyer, body: true }),
    route('POST', '/api/compute/leases/:ref/start', async ({ db, account, params, request }) => {
      limit(clientAddress(request), 'compute-start', 30, TEN_MINUTES);
      computeReconciler?.start(db);
      return { body: { lease: leaseView(db, await startLease(db, backends, account, params.ref, now()), now()) } };
    }, buyer),
    route('POST', '/api/compute/leases/:ref/stop', async ({ db, account, params, request }) => {
      limit(clientAddress(request), 'compute-stop', 30, TEN_MINUTES);
      return { body: { lease: leaseView(db, await stopLease(db, backends, account, params.ref, now()), now()) } };
    }, buyer),
    // Developer API keys, managed from the signed-in dashboard; the secret is in the create answer only.
    route('GET', '/api/compute/keys', ({ db, account }) => ({ body: { keys: listApiKeys(db, account.id) } }), buyer),
    route('POST', '/api/compute/keys', ({ db, account, body, request }) => {
      limit(clientAddress(request), 'compute-api-key', 20, TEN_MINUTES);
      return { status: 201, body: createApiKey(db, account, body, at()) };
    }, { ...buyer, body: true }),
    route('POST', '/api/compute/keys/:id/revoke', ({ db, account, params }) => ({ body: { key: revokeApiKey(db, account, params.id, at()) } }), buyer),
    route('GET', '/api/admin/compute', async ({ db }) => {
      await reconcileAll(db, backends, now());
      const backend = await backends.main.health().catch(() => ({ ok: false, kind: backends.main.kind }));
      return { body: { classes: adminClasses(db), leases: adminLeases(db, now()), backend, access: { inviteOnly: isLiveBackend(backends.main), accounts: accessList(db) } } };
    }, { roles: ADMIN }),
    route('POST', '/api/admin/compute/classes', ({ db, body }) => ({ body: { class: saveClass(db, body, at()) } }), { roles: ADMIN, body: true }),
    route('POST', '/api/admin/compute/access', ({ db, body }) => ({ body: { accounts: setAccess(db, body, at()) } }), { roles: ADMIN, body: true }),
  ];
}
