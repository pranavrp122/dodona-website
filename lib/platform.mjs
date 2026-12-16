/** Demo platform routes: accounts, offers, orders, mock payment, the demo clock, the mock neocloud, and the provider and admin APIs. */
import { randomBytes } from 'node:crypto';
import samples from '../data/sample-portfolio.json' with { type: 'json' };
import { openDatabase, all, get } from './db.mjs';
import * as auth from './auth.mjs';
import * as orders from './orders.mjs';
import { payOrder } from './payments.mjs';
import { seedPlatform, refreshOffers } from './seed.mjs';
import { indexPoints } from './prints.mjs';
import { readFlags } from './booking/config.mjs';
import { movements, usageRows, holderCutoff } from './console-contracts.mjs';
import { emailView } from './outbox.mjs';
import { PlatformError, notFound, signedOut, forbidden, invalid, oneOf, onlyKeys } from './validate.mjs';
import { route, ANY, BUYING_ROLES } from './route.mjs';
import { recordActivity, requestRow, sessionTag, UNLOGGED } from './activity.mjs';

const API_PREFIX = /^\/api\/(?:auth|account|orders|offers|transfers|demo|provider|admin|emails|statements|integration|index|activity|compute)(?:\/|\.csv$|$)/;
const PAGE_PATHS = /^\/(?:sign-in|offers|checkout|orders(?:\/[A-Za-z0-9-]{1,40})?|compute|provider|admin|docs\/neocloud-api)\/?$/;
const GPU_PATTERN = /^[A-Z0-9 ]{2,12}$/;
const MIN_SEED_PASSWORD = 12;
const SIGN_IN_FAILURES = 10;
const SIGN_IN_WINDOW_MS = 10 * 60 * 1000;
const DEMO_ROLES = Object.freeze(['buyer', 'lender', 'provider']);

/** True for a platform API path (they all 404 when the platform is off). */
export const isPlatformApi = pathname => API_PREFIX.test(pathname);
/** True for a platform page path (sign-in, offers, checkout, orders, compute, provider, admin, the neocloud guide). */
export const isPlatformPage = pathname => PAGE_PATHS.test(pathname);

/** On by default outside production; in production only with DEMO_PLATFORM=1. */
export function platformEnabled({ production, environment = process.env }) {
  const flag = environment.DEMO_PLATFORM;
  if (flag === '1') return true;
  if (flag === '0') return false;
  return !production;
}


function accountBook(db, account) {
  return {
    organisation: account.company, email: account.email, accountNumber: account.id.slice(-4).toUpperCase(),
    kyb: account.kyb, kybDate: account.kyb === 'verified' ? account.created_at.slice(0, 10) : null, role: account.role,
  };
}

/** The contract's transitions as the order timeline shows them (hourly availability is listed separately). */
const contractEvents = (db, contractId, maxRow = Number.MAX_SAFE_INTEGER) => (contractId
  ? all(db, "SELECT id, type, from_status, to_status, at FROM contract_events WHERE contract_id = ? AND type NOT IN ('usage.recorded', 'job.failed') AND rowid <= ? ORDER BY rowid", contractId, maxRow)
    .map(e => ({ id: e.id, type: e.type, from: e.from_status, to: e.to_status, at: e.at }))
  : []);

function orderDetail(db, viewer, row) {
  const own = viewer.role === 'admin' || row.account_id === viewer.id;
  const { accountId, ...shared } = orders.orderView(db, row);
  // a former holder sees the contract only up to the moment it transferred it away
  const cutoff = holderCutoff(db, viewer, row);
  const seenEvents = cutoff ? new Set(contractEvents(db, row.contract_id, cutoff.eventRow).map(e => e.id)) : null;
  const view = cutoff ? { ...shared, accountId, settlement: null, contract: shared.contract && { ...shared.contract, statement: null } } : own ? { accountId, ...shared } : shared;
  return {
    order: view,
    contract: view.contract,
    events: contractEvents(db, row.contract_id, cutoff ? cutoff.eventRow : undefined),
    settlement: view.settlement,
    movements: movements(db, row.contract_id).filter(m => !seenEvents || seenEvents.has(m.eventId)),
    usage: cutoff ? [] : usageRows(db, row),
    emails: own ? all(db, 'SELECT * FROM emails WHERE order_ref IN (?, ?) AND account_id = ? ORDER BY seq', row.ref, row.contract_id ?? row.ref, row.account_id).map(emailView) : [],
    transfers: row.contract_id ? all(db, 'SELECT id, to_account_id, price_micro, status, created_at, accepted_at FROM transfers WHERE contract_id = ? AND from_holder_id = ? ORDER BY created_at', row.contract_id, row.account_id)
      .map(t => ({ id: t.id, to: get(db, 'SELECT company FROM accounts WHERE id = ?', t.to_account_id)?.company ?? null, price: t.price_micro / 1e6, status: t.status, offeredAt: t.created_at, acceptedAt: t.accepted_at })) : [],
  };
}

// Counts failed sign-ins per email; ten in ten minutes locks that email out until the window passes.
function signInFailures(now) {
  const seen = new Map();
  const live = email => { const entry = seen.get(email); return entry && entry.until > now() ? entry : null; };
  return {
    check(email) {
      const entry = live(email);
      if (entry && entry.count >= SIGN_IN_FAILURES) throw new PlatformError(429, 'rate_limited', 'Too many failed sign-ins for this email. Try again in a few minutes.');
    },
    fail(email) {
      if (seen.size > 10000) seen.clear();
      const entry = live(email) || { count: 0, until: now() + SIGN_IN_WINDOW_MS };
      seen.set(email, { ...entry, count: entry.count + 1 });
    },
  };
}

function baseRoutes(deps) {
  const { now, limit, clientAddress, secureCookie, sessionSecret, failures, viewers } = deps;
  return [
    route('POST', '/api/auth/sign-up', async ({ db, request, response, body }) => {
      limit(clientAddress(request), 'sign-up', 10, 10 * 60 * 1000);
      const account = await auth.signUp(db, body, now());
      const token = auth.createSession(db, account.id, now());
      viewers.set(response, { account, session: sessionTag(token) });
      return { status: 201, body: { account: auth.accountView(db, account) }, headers: { 'Set-Cookie': auth.sessionCookie(token, secureCookie) } };
    }, { body: true }),
    // The activity log files a sign-in under the account it names: a success, or a failure when that email has an account.
    route('POST', '/api/auth/sign-in', async ({ db, request, response, body }) => {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
      viewers.set(response, null);
      try {
        limit(clientAddress(request), 'sign-in', 10, SIGN_IN_WINDOW_MS);
        failures.check(email);
        const account = await auth.signIn(db, body).catch(error => { if (error.code === 'bad_credentials') failures.fail(email); throw error; });
        const view = auth.accountView(db, account);
        const token = auth.createSession(db, account.id, now());
        viewers.set(response, { account, session: sessionTag(token) });
        return { body: { account: view, home: view.home }, headers: { 'Set-Cookie': auth.sessionCookie(token, secureCookie) } };
      } catch (error) {
        const known = email ? get(db, 'SELECT * FROM accounts WHERE email = ?', email) : null;
        if (known) viewers.set(response, { account: known, session: null });
        throw error;
      }
    }, { body: true }),
    // One-click entry to a seeded console; the admin stays behind its password because it lists every account.
    route('POST', '/api/auth/demo', async ({ db, request, response, body }) => {
      limit(clientAddress(request), 'demo-entry', 30, 10 * 60 * 1000);
      const role = oneOf(onlyKeys(body, ['role']).role, DEMO_ROLES, 'Role');
      const account = get(db, 'SELECT * FROM accounts WHERE seed_key = ?', `demo-${role}`);
      if (!account) throw notFound('That account does not exist.');
      const view = auth.accountView(db, account);
      const nowMs = now();
      const token = auth.createSession(db, account.id, nowMs);
      viewers.set(response, { account, session: sessionTag(token) });
      const cookies = [auth.sessionCookie(token, secureCookie)];
      if (sessionSecret) cookies.push(auth.demoPassCookie(token, account.seed_key, nowMs, sessionSecret, secureCookie));
      return { body: { account: view, home: view.home }, headers: { 'Set-Cookie': cookies } };
    }, { body: true }),
    route('POST', '/api/auth/sign-out', async ({ db, request }) => {
      auth.deleteSession(db, request);
      return { status: 204, headers: { 'Set-Cookie': [auth.clearCookie(secureCookie), auth.clearDemoPassCookie(secureCookie)] } };
    }),
    route('GET', '/api/account', ({ db, account }) => ({ body: { account: auth.accountView(db, account) } }), { roles: ANY }),
    route('GET', '/api/offers', async ({ db, url, account }) => {
      refreshOffers(db, now());
      const filters = Object.fromEntries(['gpu', 'region', 'kind'].map(key => [key, url.searchParams.get(key) || null]));
      return { body: { offers: orders.listOffers(db, filters, account?.demo_now ?? new Date(now()).toISOString(), account?.id ?? null) } };
    }),
    route('GET', '/api/offers/:id', ({ db, params, account }) => {
      const row = get(db, 'SELECT * FROM offers WHERE id = ?', params.id);
      if (!row) throw notFound('That offer does not exist.');
      return { body: { offer: orders.offerView(db, row, account?.id ?? null) } };
    }),
    route('POST', '/api/orders', async ({ db, account, body, request }) => {
      limit(clientAddress(request), 'orders', 60, 10 * 60 * 1000);
      return { status: 201, body: { order: orders.orderView(db, orders.createOrder(db, account, body)) } };
    }, { roles: BUYING_ROLES, body: true }),
    route('GET', '/api/orders', ({ db, account }) => ({ body: { orders: orders.listOrders(db, account.id) } }), { roles: ANY }),
    route('GET', '/api/orders/:ref', ({ db, account, params }) => ({ body: orderDetail(db, account, orders.loadOrder(db, account, params.ref)) }), { roles: ANY }),
    route('POST', '/api/orders/:ref/pay', ({ db, account, params, body, request }) => {
      limit(clientAddress(request), 'pay', 30, 10 * 60 * 1000);
      const { order } = payOrder(db, account, orders.loadOwnOrder(db, account, params.ref), body, now());
      return { body: { order: orders.orderView(db, order) } };
    }, { roles: BUYING_ROLES, body: true }),
    // the index is display only, and only with a licence; it never feeds a mark, a quote or a bill
    route('GET', '/api/index', async ({ db, url, account }) => {
      if (!readFlags(process.env).INDEX_DISPLAY_LICENSED) throw notFound();
      const history = await deps.prices();
      const gpu = url.searchParams.get('gpu') || 'H100';
      if (!GPU_PATTERN.test(gpu) || !history.data[gpu]) throw invalid(`GPU must be one of ${Object.keys(history.data).join(', ')}.`);
      const until = (account?.demo_now ?? new Date(now()).toISOString()).slice(0, 10);
      const day = name => { const value = url.searchParams.get(name); if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(`${name} must be a date like 2026-10-01.`); return value; };
      const to = [day('to') || until, until].sort()[0];
      return { body: { gpu, points: indexPoints(db, account, history, gpu, day('from') || '0000-01-01', to) } };
    }),
    route('GET', '/api/emails', ({ db, account }) => ({ body: { emails: all(db, 'SELECT * FROM emails WHERE account_id = ? ORDER BY at DESC, seq DESC', account.id).map(emailView) } }), { roles: ANY }),
  ];
}

function errorBody(error) {
  if (error instanceof PlatformError) return [error.status, error.code, error.message, {}];
  const code = error.details?.code === 'RATE_LIMIT' || error.status === 429 ? 'rate_limited' : error.status === 413 ? 'too_large' : error.status === 403 ? 'bad_origin' : 'invalid';
  return [error.status, code, error.message, error.status === 429 ? { 'Retry-After': String(error.details?.retryAfter || 600) } : {}];
}

/**
 * The platform as the server mounts it. Options: `db` (a DatabaseSync, or a file path; ':memory:' in tests), `enabled`,
 * `prices`, `now`, `limit`, `clientAddress`, `origin`, `production`, `logger`, `json`, `readJson`, `extraRoutes` (later drops),
 * `compute` (the GPU pool backend from lib/compute/backend.mjs) and `computeReconciler`.
 */
export function createPlatform({ db: dbOption, enabled = true, prices, now = Date.now, limit, clientAddress, origin = '', production = false, logger = console, json, readJson, extraRoutes = () => [], settle, mirror = null, seedPassword, sessionSecret = '', compute = null, computeReconciler = null } = {}) {
  // A public host never hands out the published demo password. A given seed password must be long enough; without one
  // the seeded logins get a random password nobody knows, so only one-click entry opens the three consoles.
  if (enabled && production && seedPassword != null && !(typeof seedPassword === 'string' && seedPassword.length >= MIN_SEED_PASSWORD)) {
    throw new Error(`DEMO_SEED_PASSWORD in production must be at least ${MIN_SEED_PASSWORD} characters.`);
  }
  const password = seedPassword || (production ? randomBytes(24).toString('hex') : null);
  let ready = null;
  let opened = null;
  const boot = () => (ready ??= (async () => {
    const db = dbOption && typeof dbOption === 'object' ? dbOption : openDatabase(dbOption || undefined);
    // the index is display-only, so it is fetched at boot only when its display is licensed
    if (readFlags(process.env).INDEX_DISPLAY_LICENSED) await prices();
    seedPlatform(db, { nowMs: now(), logger, ...(password ? { password } : {}) });
    opened = db;
    return db;
  })().catch(error => { ready = null; throw error; }));
  // Activity log: who each response belonged to ({ account, session } or null for "log nothing") and the error it carried.
  const viewers = new WeakMap();
  const outcomes = new WeakMap();
  const send = (response, status, data, headers) => {
    if (status >= 400 && data?.error) outcomes.set(response, data.error);
    return json(response, status, data, headers);
  };
  const deps = { now, limit, clientAddress, prices, secureCookie: production, sessionSecret, boot, logger, mirror, failures: signInFailures(now), viewers, compute, computeReconciler };
  const routes = [...baseRoutes(deps), ...extraRoutes(deps)];

  function checkOrigin(request) {
    const expected = origin || `http://${request.headers.host}`;
    const missing = production && !request.headers.origin;
    if (missing || (request.headers.origin && request.headers.origin !== expected) || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new PlatformError(403, 'bad_origin', 'Use the Dodona site origin.');
    }
  }

  async function run(request, response, url, match, params) {
    if (match.method !== 'GET') checkOrigin(request);
    let body = {};
    if (match.body) {
      const type = request.headers['content-type'] || '';
      const accepted = /^application\/json(?:\s*;|$)/i.test(type) || (match.beacon && /^text\/plain(?:\s*;|$)/i.test(type));
      if (!accepted) throw new PlatformError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
      body = await readJson(request, match.bodyLimit);
    }
    const db = await boot();
    const account = auth.sessionAccount(db, request, now(), sessionSecret);
    const session = sessionTag(auth.readCookie(request));
    if (account) viewers.set(response, { account, session });
    if (match.roles && !account) throw signedOut();
    if (match.roles && !match.roles.includes(account.role)) throw forbidden(`This needs a ${match.roles.join(' or ')} account.`);
    const result = await match.handler({ db, request, response, url, params, account, body, session });
    if (result.raw) {
      response.writeHead(result.status || 200, { 'Cache-Control': 'no-store', ...result.headers });
      return response.end(result.raw);
    }
    if (result.status === 204) {
      response.writeHead(204, { 'Cache-Control': 'no-store', ...result.headers });
      return response.end();
    }
    return send(response, result.status || 200, { ok: true, ...result.body }, result.headers || {});
  }

  /** Handles a platform API request; returns false for any other path. */
  async function handle(request, response, url) {
    if (!isPlatformApi(url.pathname)) return false;
    try {
      if (!enabled) throw notFound();
      const candidates = routes.filter(r => r.pattern.test(url.pathname));
      if (!candidates.length) throw notFound();
      const match = candidates.find(r => r.method === request.method || (r.method === 'GET' && request.method === 'HEAD'));
      if (!match) throw new PlatformError(405, 'method_not_allowed', 'Method not allowed.');
      await run(request, response, url, match, url.pathname.match(match.pattern).groups || {});
    } catch (error) {
      if (!(error instanceof PlatformError) && !(Number.isInteger(error?.status) && error.status < 500)) {
        logger.error(`[platform] Request failed: ${error?.name || 'Error'}.`);
        if (response.headersSent) { response.end(); return true; }
        send(response, 500, { ok: false, error: { code: 'server_error', message: 'Something went wrong. Please try again.' } });
        return true;
      }
      const [status, code, message, headers] = errorBody(error);
      if (!response.headersSent) send(response, status, { ok: false, error: { code, message } }, headers);
    }
    return true;
  }

  // Activity log: one row per platform API call and per console page view by a signed-in account, written when the
  // response finishes. Only the method, the path without query values, the status, the time taken and any error code
  // and message the response carried are kept; never a request body.
  function record(request, response, url, ms) {
    const db = opened;
    // A console page can be the first request after a restart; open the database and log it then.
    if (!db) {
      if (auth.readCookie(request)) boot().then(() => record(request, response, url, ms)).catch(() => logger.error('[activity] A request could not be logged.'));
      return;
    }
    let viewer = viewers.get(response);
    if (viewer === undefined) {
      const account = auth.readCookie(request) ? auth.sessionAccount(db, request, now(), sessionSecret) : null;
      viewer = account && { account, session: sessionTag(auth.readCookie(request)) };
    }
    if (!viewer?.account) return;
    const row = requestRow({
      method: request.method, pathname: url.pathname, search: url.search, status: response.statusCode, ms,
      error: outcomes.get(response), page: !url.pathname.startsWith('/api/'),
    });
    recordActivity(db, { ...row, accountId: viewer.account.id, sessionId: viewer.session, at: new Date(now()).toISOString() });
  }

  /** Watches one request for the activity log: platform APIs, /api/portfolio and the console pages, when the platform is on. */
  function watch(request, response, url) {
    if (!enabled || UNLOGGED.test(url.pathname)) return;
    const api = isPlatformApi(url.pathname) || url.pathname === '/api/portfolio';
    const page = !api && request.method === 'GET' && (isPlatformPage(url.pathname) || url.pathname === '/dashboard');
    if (!api && !page) return;
    const startedAt = performance.now();
    response.once('finish', () => {
      try { record(request, response, url, performance.now() - startedAt); } catch { logger.error('[activity] A request could not be logged.'); }
    });
  }

  /** The signed-in account's book for /dashboard and /api/portfolio, or null when signed out or off. */
  async function portfolioSource(request) {
    if (!enabled || !auth.readCookie(request)) return null;
    const db = await boot();
    const account = auth.sessionAccount(db, request, now(), sessionSecret);
    if (!account) return null;
    return {
      db, now: Date.parse(account.demo_now),
      positions: orders.orderPositions(db, account.id), facilities: account.role === 'lender' ? samples.facilities : [], account: accountBook(db, account),
    };
  }

  return { enabled, handle, portfolioSource, boot, watch };
}
