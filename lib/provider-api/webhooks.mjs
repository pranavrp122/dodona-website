/**
 * Webhooks for suppliers: endpoints, events with stable ids, and signed deliveries retried with exponential backoff for
 * 24 hours. Each attempt re-checks the URL and pins the connection to an address that passed the forgery guard, so a
 * hostname that later resolves to a private or metadata address is refused at connect time.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { all, get, insert, newId, transaction, update } from '../db.mjs';
import { PlatformError } from '../validate.mjs';
import { SAMPLE_RATES } from '../booking/stand-ins.mjs';
import { publicEventData } from './views.mjs';

const MINUTE = 60 * 1000;
export const RETRY_WINDOW_MS = 24 * 60 * MINUTE;
export const FIRST_RETRY_MS = MINUTE;
export const MAX_RETRY_DELAY_MS = 6 * 60 * MINUTE;
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;
export const MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAX_ENDPOINTS = 5;
export const DELIVERY_TIMEOUT_MS = 10 * 1000;
export const WORKER_INTERVAL_MS = 30 * 1000;
const BATCH = 50;
// endpoints served at the same time in one pass, so one slow endpoint cannot hold up every other supplier
export const ENDPOINT_CONCURRENCY = 4;
// how long a request waits on deliveries when there is no timer (Vercel); the rest go out on a later call
export const KICK_BUDGET_MS = 2000;
const MAX_URL_LENGTH = 2048;
const iso = ms => new Date(ms).toISOString();
const fail = (status, code, message, param = null) => Object.assign(new PlatformError(status, code, message), { param });

/* ---------- forgery guard ---------- */

// two lists, because a BlockList also matches IPv4 addresses against IPv4-mapped IPv6 rules
const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
const BLOCKED_V6 = new BlockList();
// ::/96 also covers the deprecated IPv4-compatible form ::a.b.c.d; 2002::/16 (6to4) and 2001::/32 (Teredo) tunnel to IPv4
for (const [net, prefix] of [['::', 96], ['::ffff:0:0', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32], ['2002::', 16], ['2001::', 32]]) BLOCKED_V6.addSubnet(net, prefix, 'ipv6');

/** True for loopback, private, link-local (including cloud metadata at 169.254.169.254), shared, reserved and multicast addresses. */
export function isBlockedAddress(address) {
  const family = isIP(address);
  if (!family) return true;
  if (family === 4) return BLOCKED_V4.check(address, 'ipv4');
  // an IPv4 address written inside IPv6 is judged as the IPv4 address; any other mapped form is refused outright
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return BLOCKED_V4.check(mapped[1], 'ipv4');
  return BLOCKED_V6.check(address, 'ipv6');
}

/** Checks the URL's form: https in production (http allowed elsewhere), no credentials, a bounded length. Returns a URL. */
export function checkUrl(value, { production = false } = {}) {
  let url;
  try { url = typeof value === 'string' && value.length <= MAX_URL_LENGTH ? new URL(value) : null; } catch { url = null; }
  if (!url || !['https:', 'http:'].includes(url.protocol)) throw fail(400, 'INVALID_REQUEST', 'url must be an http or https address.', 'url');
  if (production && url.protocol !== 'https:') throw fail(400, 'INVALID_REQUEST', 'url must use https.', 'url');
  if (url.username || url.password) throw fail(400, 'INVALID_REQUEST', 'url must not carry a user name or password.', 'url');
  return url;
}

const bareHost = url => url.hostname.replace(/^\[|\]$/g, '');

/** A dns lookup for http.request that refuses any blocked address, so the check holds for the address actually dialled. */
export function guardedLookup({ allowPrivateHosts = false } = {}) {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, family: options?.family || 0 }, (error, addresses) => {
      if (error) return callback(error);
      if (!addresses.length || (!allowPrivateHosts && addresses.some(a => isBlockedAddress(a.address)))) {
        return callback(Object.assign(new Error('The webhook host resolves to an address that is not allowed.'), { code: 'BLOCKED_ADDRESS' }));
      }
      if (options?.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** Resolves the URL's host now and refuses a blocked address; IP literals are checked directly. */
export async function checkHost(url, { allowPrivateHosts = false } = {}) {
  const host = bareHost(url);
  const addresses = isIP(host) ? [host] : await new Promise((resolve, reject) => dnsLookup(host, { all: true }, (e, list) => (e ? reject(e) : resolve(list.map(a => a.address)))))
    .catch(() => { throw fail(400, 'INVALID_REQUEST', 'The url host does not resolve.', 'url'); });
  if (!allowPrivateHosts && (!addresses.length || addresses.some(isBlockedAddress))) throw fail(400, 'INVALID_REQUEST', 'The url must point to a public internet address.', 'url');
}

/* ---------- signing ---------- */

/** The Dodona-Signature header value: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body"> under the endpoint's secret. */
export function signatureHeader(secret, body, unixSeconds) {
  return `t=${unixSeconds},v1=${createHmac('sha256', secret).update(`${unixSeconds}.${body}`).digest('hex')}`;
}

/**
 * Verifies a Dodona-Signature header against the raw body: the timestamp within `toleranceSeconds` of `nowMs`, and any
 * v1 value equal (in constant time) to the expected HMAC. Use the raw request bytes, not re-serialised JSON.
 */
export function verifySignature(header, body, secret, { nowMs = Date.now(), toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS } = {}) {
  if (typeof header !== 'string' || typeof secret !== 'string') return false;
  const parts = header.split(',').map(p => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const candidates = parts.filter(([k, v]) => k === 'v1' && /^[0-9a-f]{64}$/.test(v || '')).map(([, v]) => v);
  if (!/^\d{1,12}$/.test(t || '') || !candidates.length) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > toleranceSeconds) return false;
  const raw = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex'));
  return candidates.some(v => timingSafeEqual(Buffer.from(v), expected));
}

/* ---------- endpoints ---------- */

const endpointView = row => ({ object: 'webhook_endpoint', id: row.id, url: row.url, enabled: row.enabled === 1, created_at: row.created_at });

const SAMPLE_SUPPLIERS = new Set(SAMPLE_RATES.map(r => r.supplierId));

/** True for a seeded sample supplier, whose one-click login every visitor shares. */
export const isSampleSupplier = supplierId => SAMPLE_SUPPLIERS.has(supplierId);

/** Removes every webhook endpoint of a sample supplier, with its deliveries. Returns how many were removed. */
export function removeSampleEndpoints(db) {
  const ids = [...SAMPLE_SUPPLIERS];
  return Number(db.prepare(`DELETE FROM webhook_endpoints WHERE supplier_id IN (${ids.map(() => '?').join(',')})`).run(...ids).changes);
}

/** Adds an endpoint for the key's supplier; the signing secret is in this answer only. A sample supplier cannot add one. */
export async function createEndpoint(db, { account, supplierId }, body, { production = false, allowPrivateHosts = false, at = new Date().toISOString() } = {}) {
  if (isSampleSupplier(supplierId)) {
    throw fail(403, 'SAMPLE_SUPPLIER_NO_WEBHOOKS', 'This sample supplier is shared by every visitor, so it cannot have webhook endpoints. Sign up for a provider account to add one.');
  }
  const extra = Object.keys(body || {}).find(k => k !== 'url');
  if (extra) throw fail(400, 'INVALID_REQUEST', `Unknown field ${extra}.`, extra);
  const url = checkUrl(body?.url, { production });
  await checkHost(url, { allowPrivateHosts });
  if (get(db, 'SELECT COUNT(*) AS n FROM webhook_endpoints WHERE supplier_id = ?', supplierId).n >= MAX_ENDPOINTS) {
    throw fail(409, 'TOO_MANY_ENDPOINTS', `A supplier can have ${MAX_ENDPOINTS} webhook endpoints. Delete one first.`);
  }
  const row = { id: newId('we'), account_id: account.id, supplier_id: supplierId, url: url.href, secret: `whsec_${randomBytes(32).toString('hex')}`, enabled: 1 };
  insert(db, 'webhook_endpoints', row, at);
  return { ...endpointView({ ...row, created_at: at }), secret: row.secret };
}

export const listEndpoints = (db, supplierId) => all(db, 'SELECT * FROM webhook_endpoints WHERE supplier_id = ? ORDER BY created_at, id', supplierId).map(endpointView);

/** Deletes one of the supplier's endpoints and its pending deliveries; another supplier's reads as missing. */
export function deleteEndpoint(db, supplierId, id) {
  const row = get(db, 'SELECT * FROM webhook_endpoints WHERE id = ? AND supplier_id = ?', id, supplierId);
  if (!row) throw fail(404, 'RESOURCE_MISSING', 'No webhook endpoint with that id.', 'id');
  db.prepare('DELETE FROM webhook_endpoints WHERE id = ?').run(id);
  return { object: 'webhook_endpoint', id, deleted: true };
}

/* ---------- events ---------- */

const eventView = row => ({ object: 'event', id: row.id, type: row.type, created_at: row.created_at, data: JSON.parse(row.payload_json) });

/**
 * Records an event with a stable id and one delivery row per enabled endpoint of its supplier, inside the caller's
 * transaction when there is one. Returns the event as it is delivered.
 */
export function emit(db, { type, supplierId = null, accountId = null, data = {} }, at = new Date().toISOString()) {
  if (typeof type !== 'string' || !/^[a-z]+(\.[a-z_]+)+$/.test(type)) throw new Error('An event type looks like contract.booked.');
  return transaction(db, () => {
    // the supplier sees the public contract object and its own account references, never the stored row
    const payload = JSON.stringify(supplierId ? publicEventData(db, supplierId, data, at) : data);
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) throw new Error('The event payload is too large to deliver.');
    const id = `evt_${randomBytes(12).toString('hex')}`;
    db.prepare('INSERT INTO api_events (id, account_id, supplier_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, accountId, supplierId, type, payload, at);
    if (supplierId) {
      for (const endpoint of all(db, 'SELECT id FROM webhook_endpoints WHERE supplier_id = ? AND enabled = 1', supplierId)) {
        insert(db, 'webhook_deliveries', { id: newId('wd'), event_id: id, endpoint_id: endpoint.id, attempts: 0, next_attempt_at: at }, at);
      }
    }
    return eventView(get(db, 'SELECT * FROM api_events WHERE id = ?', id));
  });
}

/** The supplier's events oldest first, for replay; starting_after names the last event already seen. */
export function listEvents(db, supplierId, { limit = 20, startingAfter = null } = {}) {
  let after = 0;
  if (startingAfter) {
    const cursor = get(db, 'SELECT seq FROM api_events WHERE id = ? AND supplier_id = ?', startingAfter, supplierId);
    if (!cursor) throw fail(400, 'INVALID_REQUEST', 'starting_after must be the id of one of your events.', 'starting_after');
    after = cursor.seq;
  }
  const rows = all(db, 'SELECT * FROM api_events WHERE supplier_id = ? AND seq > ? ORDER BY seq LIMIT ?', supplierId, after, limit + 1);
  return { object: 'list', data: rows.slice(0, limit).map(eventView), has_more: rows.length > limit };
}

/* ---------- delivery ---------- */

/** Delay before retry number `attempts` (1 after the first failure): one minute, doubling, at most six hours. */
export const retryDelayMs = attempts => Math.min(FIRST_RETRY_MS * 2 ** Math.max(attempts - 1, 0), MAX_RETRY_DELAY_MS);

/** POSTs `body` once: no redirects followed, the response body ignored, the socket closed after `timeoutMs`. Resolves the status. */
export function postOnce(url, body, headers, { timeoutMs = DELIVERY_TIMEOUT_MS, allowPrivateHosts = false } = {}) {
  return new Promise((resolve, reject) => {
    const host = bareHost(url);
    if (isIP(host) && !allowPrivateHosts && isBlockedAddress(host)) return reject(Object.assign(new Error('The webhook address is not allowed.'), { code: 'BLOCKED_ADDRESS' }));
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, {
      method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, lookup: guardedLookup({ allowPrivateHosts }), timeout: timeoutMs, agent: false,
    }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('The webhook endpoint did not answer in time.'), { code: 'TIMEOUT' })));
    request.on('error', reject);
    request.end(body);
  });
}

async function attempt(db, delivery, options, nowMs) {
  const endpoint = get(db, 'SELECT * FROM webhook_endpoints WHERE id = ?', delivery.endpoint_id);
  const event = get(db, 'SELECT * FROM api_events WHERE id = ?', delivery.event_id);
  if (!endpoint || !event) return;
  const body = JSON.stringify(eventView(event));
  let status = null;
  let error = null;
  try {
    const url = checkUrl(endpoint.url, options);
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'Dodona-Webhooks/1', 'Dodona-Event-Id': event.id, 'Dodona-Signature': signatureHeader(endpoint.secret, body, Math.floor(nowMs / 1000)) };
    status = await options.post(url, body, headers, options);
  } catch (e) {
    error = e?.code === 'BLOCKED_ADDRESS' || e?.code === 'TIMEOUT' ? e.code : 'REQUEST_FAILED';
  }
  const attempts = delivery.attempts + 1;
  const at = iso(nowMs);
  if (status >= 200 && status < 300) return update(db, 'webhook_deliveries', { id: delivery.id }, { attempts, last_status: status, last_error: null, delivered_at: at, next_attempt_at: null }, at);
  const next = nowMs + retryDelayMs(attempts);
  const giveUp = next > Date.parse(event.created_at) + RETRY_WINDOW_MS;
  return update(db, 'webhook_deliveries', { id: delivery.id }, {
    attempts, last_status: status, last_error: error ?? `HTTP_${status}`, next_attempt_at: giveUp ? null : iso(next), failed_at: giveUp ? at : null,
  }, at);
}

/**
 * Attempts every delivery that is due, optionally for one supplier. Each row is claimed first (its next attempt pushed
 * past the timeout), so two workers never send the same attempt. Deliveries to one endpoint go in order, and up to
 * ENDPOINT_CONCURRENCY endpoints are served at once, so a slow endpoint delays only its own events. No new attempt starts
 * after `deadline` (wall-clock milliseconds). Returns how many were attempted.
 */
export async function deliverDue(db, { nowMs = Date.now(), supplierId = null, production = false, allowPrivateHosts = false, timeoutMs = DELIVERY_TIMEOUT_MS, post = postOnce, deadline = Infinity } = {}) {
  const now = iso(nowMs);
  // events go out in the order they happened, per endpoint
  const due = all(db, `SELECT d.* FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id JOIN api_events ev ON ev.id = d.event_id
    WHERE d.delivered_at IS NULL AND d.failed_at IS NULL AND d.next_attempt_at <= ? AND e.enabled = 1 ${supplierId ? 'AND e.supplier_id = ?' : ''}
    ORDER BY d.next_attempt_at, ev.seq LIMIT ${BATCH}`, now, ...(supplierId ? [supplierId] : []));
  const byEndpoint = new Map();
  for (const delivery of due) byEndpoint.set(delivery.endpoint_id, [...(byEndpoint.get(delivery.endpoint_id) || []), delivery]);
  const queues = [...byEndpoint.values()];
  let attempted = 0;
  const serve = async queue => {
    for (const delivery of queue) {
      if (Date.now() > deadline) return;
      const claimed = db.prepare('UPDATE webhook_deliveries SET next_attempt_at = ? WHERE id = ? AND next_attempt_at = ? AND delivered_at IS NULL AND failed_at IS NULL')
        .run(iso(nowMs + timeoutMs + MINUTE), delivery.id, delivery.next_attempt_at).changes;
      if (!claimed) continue;
      await attempt(db, delivery, { production, allowPrivateHosts, timeoutMs, post }, nowMs);
      attempted++;
    }
  };
  const lanes = Array.from({ length: Math.min(ENDPOINT_CONCURRENCY, queues.length) }, async () => {
    while (queues.length) await serve(queues.shift());
  });
  await Promise.all(lanes);
  return attempted;
}

/**
 * The delivery worker. With `intervalMs` above 0 (a long-running server) a timer runs deliverDue; it starts on the first
 * start() or kick() and never keeps the process alive. With 0 (Vercel) kick() delivers the calling supplier's due events.
 * `allowPrivateHosts` exists for tests with a local receiver and is never read from the environment.
 */
export function createWebhookWorker({ now = Date.now, intervalMs = WORKER_INTERVAL_MS, production = false, allowPrivateHosts = false, timeoutMs = DELIVERY_TIMEOUT_MS, logger = console } = {}) {
  let timer = null;
  let running = false;
  const options = { production, allowPrivateHosts, timeoutMs };
  const pass = async (db, extra = {}) => {
    if (running) return 0;
    running = true;
    try { return await deliverDue(db, { ...options, ...extra, nowMs: now() }); } catch { logger.error('[webhooks] A delivery pass failed.'); return 0; } finally { running = false; }
  };
  const start = db => {
    if (timer || !(intervalMs > 0)) return;
    timer = setInterval(() => { pass(db); }, intervalMs);
    timer.unref?.();
  };
  return {
    options,
    start,
    stop() { clearInterval(timer); timer = null; },
    // without a timer, wait at most KICK_BUDGET_MS; attempts already started finish in the background
    kick: async (db, { supplierId } = {}) => {
      if (intervalMs > 0) return start(db);
      let timeout;
      const budget = new Promise(resolve => { timeout = setTimeout(resolve, KICK_BUDGET_MS); timeout.unref?.(); });
      await Promise.race([pass(db, { supplierId, deadline: Date.now() + KICK_BUDGET_MS }), budget]);
      clearTimeout(timeout);
    },
    runOnce: (db, extra) => pass(db, extra),
  };
}
