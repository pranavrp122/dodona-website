/**
 * Developer API v1 for the compute pool: bearer API keys only (a session cookie never authenticates here), snake_case
 * JSON, typed errors with a request id, per-key rate limits and Idempotency-Key replays. It sits outside the cookie and
 * origin-checked platform router because server-to-server calls send no Origin header. No CORS headers are sent.
 */
import { randomBytes } from 'node:crypto';
import { all, get, transaction } from '../db.mjs';
import { BUYING_ROLES } from '../route.mjs';
import { PlatformError } from '../validate.mjs';
import { findApiKey, touchApiKey } from './api-keys.mjs';
import { listPool } from './classes.mjs';
import { leaseView, loadOwnLease, reconcileAll, startLease, stopLease } from './leases.mjs';
import { openApiDocument } from './api-openapi.mjs';

const V1 = /^\/v1(?:\/|$)/;
const MINUTE = 60 * 1000;
const TEN_MINUTES = 10 * MINUTE;
export const REQUESTS_PER_MINUTE = 120;
export const ACTIONS_PER_TEN_MINUTES = 30;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * MINUTE;
export const ABANDONED_CLAIM_MS = 5 * MINUTE;
const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/;
const BEARER = /^Bearer (\S+)$/;
const iso = ms => new Date(ms).toISOString();

class ApiError extends Error {
  constructor(status, type, code, message, headers = {}) { super(message); this.status = status; this.type = type; this.code = code; this.headers = headers; }
}
const badRequest = (code, message) => new ApiError(400, 'invalid_request_error', code, message);
const unauthenticated = (code, message) => new ApiError(401, 'authentication_error', code, message);

/* ---------- views ---------- */

const apiLease = view => ({
  object: 'lease', id: view.ref, gpu_type: view.classKey, status: view.status, hours: view.hours,
  seconds_purchased: view.secondsPurchased, seconds_used: view.secondsUsed, seconds_left: view.secondsLeft,
  ssh: view.ssh ? { host: view.ssh.host, port: view.ssh.port, user: view.ssh.user, command: view.ssh.command } : null,
  created_at: view.createdAt, ended_at: view.endedAt,
});

const gpuType = c => ({ object: 'gpu_type', id: c.key, label: c.label, gpu_model: c.gpuModel, vram_gb: c.vramGb, gpu_count: c.gpuCount, hourly_price: c.hourlyPrice, available: c.available });

function pageSize(value) {
  if (value == null) return 20;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > 100) throw badRequest('parameter_invalid', 'limit must be a whole number from 1 to 100.');
  return n;
}

// newest first by creation time, then reference; starting_after names the last lease of the previous page
function leasePage(db, account, url, nowMs) {
  const size = pageSize(url.searchParams.get('limit'));
  const after = url.searchParams.get('starting_after');
  let rows;
  if (after) {
    const cursor = get(db, 'SELECT created_at, ref FROM compute_leases WHERE ref = ? AND account_id = ?', after, account.id);
    if (!cursor) throw badRequest('resource_missing', 'starting_after must be the id of one of your leases.');
    rows = all(db, 'SELECT * FROM compute_leases WHERE account_id = ? AND (created_at < ? OR (created_at = ? AND ref > ?)) ORDER BY created_at DESC, ref LIMIT ?', account.id, cursor.created_at, cursor.created_at, cursor.ref, size + 1);
  } else {
    rows = all(db, 'SELECT * FROM compute_leases WHERE account_id = ? ORDER BY created_at DESC, ref LIMIT ?', account.id, size + 1);
  }
  return { object: 'list', data: rows.slice(0, size).map(row => apiLease(leaseView(db, row, nowMs))), has_more: rows.length > size };
}

/* ---------- routes: the handler and the OpenAPI document both read this list ---------- */

const LEASE_ERRORS = [404, 409, 503];
export const ROUTES = [
  { method: 'GET', path: '/v1/account', operationId: 'getAccount', summary: 'The account and the key making the call', auth: true, response: 'Account',
    run: ({ account, key }) => ({ object: 'account', company: account.company, key: { name: key.name, prefix: key.prefix, last4: key.last4 } }) },
  { method: 'GET', path: '/v1/gpu_types', operationId: 'listGpuTypes', summary: 'GPU types in the pool with price and free count', auth: true, response: 'GpuTypeList',
    run: ({ db }) => ({ object: 'list', data: listPool(db).map(gpuType) }) },
  { method: 'GET', path: '/v1/leases', operationId: 'listLeases', summary: 'Your leases, newest first', auth: true, response: 'LeaseList', errors: [400],
    query: [{ name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, description: 'How many to return' }, { name: 'starting_after', schema: { type: 'string' }, description: 'A lease id; the page starts after it' }],
    run: async ({ db, account, url, ctx }) => { await reconcileAll(db, ctx.compute, ctx.now(), account.id); return leasePage(db, account, url, ctx.now()); } },
  { method: 'GET', path: '/v1/leases/{id}', operationId: 'getLease', summary: 'One lease', auth: true, response: 'Lease', errors: [404],
    run: async ({ db, account, params, ctx }) => { await reconcileAll(db, ctx.compute, ctx.now(), account.id); return apiLease(leaseView(db, loadOwnLease(db, account, params.id), ctx.now())); } },
  { method: 'POST', path: '/v1/leases/{id}/start', operationId: 'startLease', summary: 'Start a machine on the lease', auth: true, idempotent: true, action: 'start', response: 'Lease', errors: LEASE_ERRORS,
    run: async ({ db, account, params, ctx }) => { ctx.reconciler?.start(db); return apiLease(leaseView(db, await startLease(db, ctx.compute, account, params.id, ctx.now()), ctx.now())); } },
  { method: 'POST', path: '/v1/leases/{id}/stop', operationId: 'stopLease', summary: 'Stop the machine early and keep the unused time', auth: true, idempotent: true, action: 'stop', response: 'Lease', errors: LEASE_ERRORS,
    run: async ({ db, account, params, ctx }) => apiLease(leaseView(db, await stopLease(db, ctx.compute, account, params.id, ctx.now()), ctx.now())) },
  { method: 'GET', path: '/v1/openapi.json', operationId: 'getOpenApi', summary: 'This OpenAPI document', auth: false,
    run: ({ ctx }) => openApiDocument(ROUTES, ctx.origin || '/') },
].map(route => ({ ...route, pattern: new RegExp(`^${route.path.replace(/\./g, '\\.').replace(/\{(\w+)\}/g, '(?<$1>[A-Za-z0-9_-]{1,64})')}$`) }));

/* ---------- errors ---------- */

const PLATFORM_CODES = {
  no_capacity: [503, 'api_error', 'capacity_unavailable'], compute_unavailable: [503, 'api_error', 'capacity_unavailable'],
  no_key: [409, 'invalid_request_error', 'ssh_key_missing'], invite_only: [403, 'invalid_request_error', 'invite_only'],
};

/** Maps any thrown error onto the API's status, type and code; unknown errors become a generic api_error. */
function toApiError(error) {
  if (error instanceof ApiError) return error;
  if (error instanceof PlatformError) {
    const [status, type, code] = PLATFORM_CODES[error.code] || (error.status === 404 ? [404, 'invalid_request_error', 'resource_missing'] : error.status === 409 ? [409, 'invalid_request_error', 'invalid_state'] : [400, 'invalid_request_error', 'parameter_invalid']);
    return new ApiError(status, type, code, status === 503 ? 'No GPU of this type can start right now. Try again shortly.' : error.message);
  }
  if (error?.status === 429) return new ApiError(429, 'rate_limit_error', 'rate_limited', 'Too many requests. Wait and try again.', { 'Retry-After': String(error.details?.retryAfter || 60) });
  return null;
}

const errorBody = (error, requestId) => ({ error: { type: error.type, code: error.code, message: error.message, request_id: requestId } });

/* ---------- idempotency ---------- */

// claims (key, Idempotency-Key) before any work, so a concurrent duplicate sees the claim and is refused
function claim(db, apiKeyId, idempotencyKey, method, path, nowMs) {
  return transaction(db, () => {
    db.prepare('DELETE FROM api_idempotency WHERE created_at < ?').run(iso(nowMs - IDEMPOTENCY_TTL_MS));
    const row = get(db, 'SELECT * FROM api_idempotency WHERE api_key_id = ? AND idempotency_key = ?', apiKeyId, idempotencyKey);
    if (row && (row.method !== method || row.path !== path)) throw new ApiError(409, 'invalid_request_error', 'idempotency_error', 'This Idempotency-Key was already used for a different request.');
    const abandoned = row && row.response_status == null && nowMs - Date.parse(row.created_at) > ABANDONED_CLAIM_MS;
    if (abandoned) {
      // a claim that never got an answer (the server stopped mid-request) is taken over by this retry
      db.prepare('UPDATE api_idempotency SET created_at = ? WHERE api_key_id = ? AND idempotency_key = ?').run(iso(nowMs), apiKeyId, idempotencyKey);
      return null;
    }
    if (row && row.response_status == null) throw new ApiError(409, 'invalid_request_error', 'idempotency_error', 'A request with this Idempotency-Key is still running. Retry shortly.');
    if (row) return { status: row.response_status, body: JSON.parse(row.response_body) };
    db.prepare('INSERT INTO api_idempotency (api_key_id, idempotency_key, method, path, created_at) VALUES (?, ?, ?, ?, ?)').run(apiKeyId, idempotencyKey, method, path, iso(nowMs));
    return null;
  });
}

// answers below 500 are kept for replay; a server-side failure frees the key so the client can retry
function settle(db, apiKeyId, idempotencyKey, status, body) {
  if (status >= 500) db.prepare('DELETE FROM api_idempotency WHERE api_key_id = ? AND idempotency_key = ?').run(apiKeyId, idempotencyKey);
  else db.prepare('UPDATE api_idempotency SET response_status = ?, response_body = ? WHERE api_key_id = ? AND idempotency_key = ?').run(status, JSON.stringify(body), apiKeyId, idempotencyKey);
}

/* ---------- handler ---------- */

/**
 * Options: the mounted `demo` platform (enabled, boot()), the `compute` backend set (lib/compute/backend.mjs), its `reconciler`, `now`, the server's
 * `limit(address, bucket, max, ms)`, `origin` and `logger`. handle() returns false for anything outside /v1.
 */
export function createComputeApi({ demo, compute, reconciler = null, now = Date.now, limit, origin = '', logger = console }) {
  const ctx = { compute, reconciler, now, origin };

  function send(response, status, body, requestId, headers = {}) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Request-Id': requestId, ...headers });
    response.end(JSON.stringify(body));
  }

  function match(request, url) {
    const candidates = ROUTES.filter(r => r.pattern.test(url.pathname));
    if (!candidates.length) throw new ApiError(404, 'invalid_request_error', 'resource_missing', 'No such endpoint. See /v1/openapi.json.');
    const route = candidates.find(r => r.method === request.method || (r.method === 'GET' && request.method === 'HEAD'));
    if (!route) throw new ApiError(405, 'invalid_request_error', 'method_not_allowed', 'Method not allowed.', { Allow: candidates.map(r => r.method).join(', ') });
    return { route, params: url.pathname.match(route.pattern).groups || {} };
  }

  async function authenticate(request) {
    const header = request.headers.authorization;
    if (!header) throw unauthenticated('missing_api_key', 'Send your API key in the Authorization header as Bearer followed by the key.');
    const token = header.match(BEARER)?.[1];
    if (!token) throw unauthenticated('invalid_api_key', 'The Authorization header must be Bearer followed by an API key.');
    const db = await demo.boot();
    const found = findApiKey(db, token);
    if (!found?.account) throw unauthenticated('invalid_api_key', 'That API key is not valid. It may have been revoked.');
    if (!BUYING_ROLES.includes(found.account.role)) throw new ApiError(403, 'authentication_error', 'account_not_allowed', 'This account cannot use the compute API.');
    return { db, ...found };
  }

  async function perform(request, url, route, params) {
    if (!route.auth) return { status: 200, body: await route.run({ url, params, ctx }) };
    const { db, key, account } = await authenticate(request);
    limit(key.id, 'v1', REQUESTS_PER_MINUTE, MINUTE);
    if (route.action) limit(key.id, `v1-${route.action}`, ACTIONS_PER_TEN_MINUTES, TEN_MINUTES);
    touchApiKey(db, key, now());
    const idempotencyKey = route.idempotent ? request.headers['idempotency-key'] : undefined;
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) throw badRequest('idempotency_key_invalid', 'Idempotency-Key must be 1 to 255 printable characters.');
    const work = async () => ({ status: 200, body: await route.run({ db, key, account, url, params, ctx }) });
    if (idempotencyKey === undefined) return work();
    const replay = claim(db, key.id, idempotencyKey, request.method, url.pathname, now());
    if (replay) return { ...replay, replayed: true };
    return { work, idempotent: { db, keyId: key.id, idempotencyKey } };
  }

  async function finish(outcome, requestId) {
    if (!outcome.work) return outcome;
    const { db, keyId, idempotencyKey } = outcome.idempotent;
    let result;
    try { result = await outcome.work(); } catch (error) {
      const known = toApiError(error);
      settle(db, keyId, idempotencyKey, known?.status ?? 500, known ? errorBody(known, requestId) : null);
      throw error;
    }
    settle(db, keyId, idempotencyKey, result.status, result.body);
    return result;
  }

  /** Serves /v1 while the platform is on; returns false for every other path. */
  async function handle(request, response, url) {
    if (!demo.enabled || !V1.test(url.pathname)) return false;
    const requestId = `req_${randomBytes(12).toString('hex')}`;
    request.resume();
    try {
      const { route, params } = match(request, url);
      const result = await finish(await perform(request, url, route, params), requestId);
      send(response, result.status, result.body, requestId, result.replayed ? { 'Idempotent-Replayed': 'true' } : {});
    } catch (error) {
      const known = toApiError(error);
      if (!known) logger.error('[api] Request failed.');
      const shown = known || new ApiError(500, 'api_error', 'internal_error', 'Something went wrong. Please try again.');
      if (!response.headersSent) send(response, shown.status, errorBody(shown, requestId), requestId, shown.headers);
    }
    return true;
  }

  return { handle };
}
