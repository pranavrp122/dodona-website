/**
 * The /v1 dispatcher: one route table for the lease and supplier endpoints. Bearer API keys only (a session cookie never
 * authenticates here), JSON bodies, one error shape with a Request-Id, per-key rate limits, and a required Idempotency-Key
 * on every POST. It sits outside the cookie and origin-checked platform router because server-to-server calls send no
 * Origin header. Only routes marked `cors` (the quote routes, for the embeddable widget) answer a preflight and carry
 * CORS headers, and only for publishable keys; a secret key sent from a web page is refused there. No other route sends
 * CORS headers.
 */
import { randomBytes } from 'node:crypto';
import { ApiError, badRequest, errorBody, internalError, toApiError } from './errors.mjs';
import { claim, settle, IDEMPOTENCY_KEY } from './idempotency.mjs';
import { findApiKey, touchApiKey } from './keys.mjs';
import { maintain } from '../provider-api/maintenance.mjs';

const V1 = /^\/v1(?:\/|$)/;
const MINUTE = 60 * 1000;
const TEN_MINUTES = 10 * MINUTE;
export const REQUESTS_PER_MINUTE = 120;
export const ACTIONS_PER_TEN_MINUTES = 30;
export const MAX_BODY_BYTES = 16 * 1024;
const BEARER = /^Bearer (\S+)$/;
export const SCOPES = Object.freeze(['public', 'any', 'buyer', 'supplier']);

const CORS_REQUEST_HEADERS = 'Authorization, Content-Type, Idempotency-Key';
const CORS_MAX_AGE_SECONDS = 600;

const unauthenticated = (code, message) => new ApiError(401, code, message);
const forbidden = (code, message) => new ApiError(403, code, message);

/** Adds a matcher to each route; path parameters are 1 to 64 letters, digits, dashes or underscores. */
export function compileRoutes(routes) {
  return routes.map(route => {
    if (!SCOPES.includes(route.scope)) throw new Error(`Route ${route.method} ${route.path} needs a scope.`);
    return { ...route, pattern: new RegExp(`^${route.path.replace(/\./g, '\\.').replace(/\{(\w+)\}/g, '(?<$1>[A-Za-z0-9_-]{1,64})')}$`) };
  });
}

async function readBody(request, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw new ApiError(413, 'BODY_TOO_LARGE', `The request body is larger than ${max} bytes.`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json.');
  let body;
  try { body = JSON.parse(text); } catch { throw badRequest('The body is not valid JSON.', null, 'INVALID_JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('The body must be a JSON object.', null, 'INVALID_JSON');
  return body;
}

function checkScope(route, key, scope) {
  if (key.kind === 'publishable' && !route.publishable) throw forbidden('PUBLISHABLE_KEY_NOT_ALLOWED', 'A publishable key can only create and read quotes. Use a secret key.');
  if (route.scope === 'buyer' && !scope.buyer) throw forbidden('ACCOUNT_NOT_ALLOWED', 'This key belongs to an account that cannot use the lease endpoints.');
  if (route.scope === 'supplier' && !scope.supplierId) throw forbidden('ACCOUNT_NOT_ALLOWED', 'Only a provider account’s key can use the supplier endpoints.');
}

/**
 * Options: the mounted `demo` platform (enabled, boot()), `routes` (the route table), `ctx` (extra context handed to every
 * route, such as the compute backends), `now`, the server's `limit(address, bucket, max, ms)`, `origin`, `logger`, and
 * `webhooks` (lib/provider-api/webhooks.mjs worker) whose kick(db, scope) runs after a supplier's call when no timer runs.
 */
export function createApi({ demo, routes, ctx: extra = {}, now = Date.now, limit, origin = '', logger = console, webhooks = null, maxBodyBytes = MAX_BODY_BYTES }) {
  const table = compileRoutes(routes);
  const ctx = { ...extra, now, origin, routes: table };

  function send(response, status, body, requestId, headers = {}) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Request-Id': requestId, ...headers });
    response.end(JSON.stringify(body));
  }

  function match(request, url) {
    const candidates = table.filter(r => r.pattern.test(url.pathname));
    if (!candidates.length) throw new ApiError(404, 'RESOURCE_MISSING', 'No such endpoint. See /v1/openapi.json.');
    const route = candidates.find(r => r.method === request.method || (r.method === 'GET' && request.method === 'HEAD'));
    if (!route) throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', { headers: { Allow: candidates.map(r => r.method).join(', ') } });
    return { route, params: url.pathname.match(route.pattern).groups || {} };
  }

  async function authenticate(request) {
    const header = request.headers.authorization;
    if (!header) throw unauthenticated('MISSING_API_KEY', 'Send your API key in the Authorization header as Bearer followed by the key.');
    const token = header.match(BEARER)?.[1];
    if (!token) throw unauthenticated('INVALID_API_KEY', 'The Authorization header must be Bearer followed by an API key.');
    const db = await demo.boot();
    const found = findApiKey(db, token);
    if (!found) throw unauthenticated('INVALID_API_KEY', 'That API key is not valid. It may have been revoked.');
    return { db, ...found };
  }

  // required on every POST, except that a publishable key may leave it out on routes marked `idempotency: 'secret'`
  function idempotencyKeyOf(request, optional) {
    const value = request.headers['idempotency-key'];
    if (value === undefined && optional) return undefined;
    if (value === undefined) throw badRequest('Send an Idempotency-Key header with every POST.', 'Idempotency-Key', 'IDEMPOTENCY_KEY_REQUIRED');
    if (!IDEMPOTENCY_KEY.test(value)) throw badRequest('Idempotency-Key must be 1 to 255 printable characters.', 'Idempotency-Key', 'INVALID_IDEMPOTENCY_KEY');
    return value;
  }

  async function run(route, input) {
    const out = await route.run(input);
    return { status: route.status || 200, body: out };
  }

  async function perform(request, url, route, params) {
    if (route.scope === 'public') {
      request.resume();
      return { status: 200, body: await route.run({ url, params, ctx }) };
    }
    const auth = await authenticate(request);
    const { db, key, account, scope } = auth;
    limit(key.id, 'v1', REQUESTS_PER_MINUTE, MINUTE);
    if (route.action) limit(key.id, `v1-${route.action}`, ACTIONS_PER_TEN_MINUTES, TEN_MINUTES);
    touchApiKey(db, key, now());
    // hourly upkeep (expired quotes, old deliveries, sample suppliers' endpoints); never fails the request
    try { maintain(db, now()); } catch { logger.error('[api] The hourly upkeep failed.'); }
    if (route.cors && key.kind === 'secret' && request.headers.origin) {
      throw forbidden('SECRET_KEY_IN_BROWSER', 'A secret key must stay on your server. Use a publishable key in a web page.');
    }
    checkScope(route, key, scope);
    const idempotencyKey = request.method === 'POST' ? idempotencyKeyOf(request, route.idempotency === 'secret' && key.kind === 'publishable') : undefined;
    const body = ['GET', 'HEAD'].includes(request.method) ? (request.resume(), {}) : await readBody(request, maxBodyBytes);
    const input = { db, key, account, scope, url, params, body, ctx, idempotencyKey: idempotencyKey ?? null };
    if (idempotencyKey === undefined) return { ...(await run(route, input)), auth };
    const replay = claim(db, key.id, idempotencyKey, request.method, url.pathname, now());
    if (replay) return { ...replay, replayed: true, auth };
    let result;
    try { result = await run(route, input); } catch (error) {
      const known = toApiError(error);
      settle(db, key.id, idempotencyKey, known?.status ?? 500, known ? errorBody(known) : null);
      throw error;
    }
    settle(db, key.id, idempotencyKey, result.status, result.body);
    return { ...result, auth };
  }

  // without a timer (Vercel), a supplier's pending webhook deliveries are attempted after its own calls are answered
  async function afterResponse(auth) {
    if (!webhooks || !auth?.scope?.supplierId) return;
    try { await webhooks.kick(auth.db, { supplierId: auth.scope.supplierId }); } catch { logger.error('[api] A webhook delivery pass failed.'); }
  }

  // CORS for a browser calling a `cors` route; never when a secret key made the call
  const corsHeaders = (route, auth) => (route?.cors && auth?.key?.kind !== 'secret'
    ? { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Request-Id, Idempotent-Replayed', Vary: 'Origin' } : {});

  // a preflight is answered only for a path whose routes allow it, and only for the methods that do
  function preflight(request, response, url) {
    const allowed = table.filter(r => r.cors && r.pattern.test(url.pathname));
    request.resume();
    if (!allowed.length) return false;
    response.writeHead(204, {
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': allowed.map(r => r.method).join(', '),
      'Access-Control-Allow-Headers': CORS_REQUEST_HEADERS, 'Access-Control-Max-Age': String(CORS_MAX_AGE_SECONDS), Vary: 'Origin', 'Cache-Control': 'no-store',
    });
    response.end();
    return true;
  }

  /** Serves /v1 while the platform is on; returns false for every other path. */
  async function handle(request, response, url) {
    if (!demo.enabled || !V1.test(url.pathname)) return false;
    if (request.method === 'OPTIONS' && preflight(request, response, url)) return true;
    const requestId = `req_${randomBytes(12).toString('hex')}`;
    let auth = null;
    let matched = null;
    try {
      const { route, params } = match(request, url);
      matched = route;
      const result = await perform(request, url, route, params);
      auth = result.auth;
      send(response, result.status, result.body, requestId, { ...corsHeaders(route, auth), ...(result.replayed ? { 'Idempotent-Replayed': 'true' } : {}) });
    } catch (error) {
      request.resume();
      const known = toApiError(error);
      if (!known) logger.error('[api] Request failed.');
      const shown = known || internalError();
      if (!response.headersSent) send(response, shown.status, errorBody(shown), requestId, { ...corsHeaders(matched, auth), ...shown.headers });
    }
    await afterResponse(auth);
    return true;
  }

  return { handle, routes: table };
}
