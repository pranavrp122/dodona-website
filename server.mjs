import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { storeFromEnvironment } from './lib/supabase.mjs';
import { createClientAddressResolver } from './lib/proxy.mjs';
import { readSiteSettings, collectionDetailsReady, renderPage } from './lib/site.mjs';
import { discoveryDocument, structuredData } from './lib/discovery.mjs';
import { handleMcp } from './lib/mcp.mjs';
import { getPriceHistory } from './lib/prices.mjs';
import { contractsDocument } from './lib/contracts.mjs';
import { MONTHLY_GPU_HOURS } from './forms.js';
import { quoteRoute } from './lib/pricing.mjs';
import { openDatabase } from './lib/db.mjs';
import { createMarketSource, handleMarket, handleMethodology } from './lib/market.mjs';
import { createFormRoutes } from './lib/forms.mjs';
import { handleGuide } from './lib/guides.mjs';
import { formStoreFromEnvironment } from './lib/signups.mjs';
import { auditDocument, acceptEvent, AuditError, recordStartup, recordServerEvent } from './lib/audit.mjs';
import { portfolioDocument } from './lib/portfolio.mjs';
import { createPlatform, platformEnabled, isPlatformPage } from './lib/platform.mjs';
import { platformRoutes, settleAccount } from './lib/platform-routes.mjs';
import { hostedBookingRoutes } from './lib/hosted-booking.mjs';
import { createAdminPortal } from './lib/admin-portal.mjs';
import { createMirrorService } from './lib/crm-mirror.mjs';
import { createComputeBackend, createSampleBackend, createBackendSet } from './lib/compute/backend.mjs';
import { createComputeReconciler, RECONCILE_MS } from './lib/compute/routes.mjs';
import { createV1 } from './lib/api/routes.mjs';
import { ACCEPTED_INTERESTS, storedInterest } from './lib/interests.mjs';
import { createWebhookWorker, WORKER_INTERVAL_MS } from './lib/provider-api/webhooks.mjs';
import { createContractTimer } from './lib/clock.mjs';
import { readFlags } from './lib/booking/config.mjs';
// --- buyer pages (feature/platform-buyer) ---
import { buyerPage, BUYER_ASSETS } from './lib/platform-pages.mjs';

// how often contracts held outside the sample accounts move with real time
const CONTRACT_TIMER_MS = 60 * 1000;
// --- end buyer pages ---

const QUOTE_AUDIT_INTERVAL_MS = 15000;
const dateOnly = iso => String(iso).slice(0, 10);
const quoteSummary = ({ gpu, count, start, end, kind, strike, fee }) => `Quote · ${gpu} × ${count} · ${dateOnly(start)} to ${dateOnly(end)} · ${kind} $${Number(strike).toFixed(2)}${fee ? ` · fee $${fee.perGpuHour.toFixed(2)}/h` : ''}`;
const compactUsd = v => `${v < 0 ? '−' : '+'}$${Math.round(Math.abs(v) / 1000).toLocaleString('en-US')}k`;
const markSummary = portfolio => `Mark · ${portfolio.positions.filter(p => p.phase !== 'used').length} positions · net ${compactUsd(portfolio.kpis.netValue)} · posted rates ${dateOnly(portfolio.asOf)}`;

const root = fileURLToPath(new URL('.', import.meta.url));
// the form's labels, plus the older values, which are still accepted (lib/interests.mjs)
const interests = new Set(ACCEPTED_INTERESTS);
// The hosted booking page and the widget files. The widget is loaded from suppliers' pages, so it may be read cross-origin;
// the booking page keeps the site's frame-ancestors 'none' and X-Frame-Options DENY, so it cannot be framed.
const HOSTED_BOOKING_FILES = new Map([
  ['/book', ['book.html', 'text/html; charset=utf-8', false]],
  ['/book.js', ['book.js', 'text/javascript; charset=utf-8', false]],
  ['/widget/lock-rate.js', ['widget/lock-rate.js', 'text/javascript; charset=utf-8', true]],
  ['/widget/lock-rate.css', ['widget/lock-rate.css', 'text/css; charset=utf-8', true]],
]);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/waitlist.js', ['waitlist.js', 'text/javascript; charset=utf-8']],
  ['/checkout.js', ['checkout.js', 'text/javascript; charset=utf-8']],
  ['/paper-order.js', ['paper-order.js', 'text/javascript; charset=utf-8']],
  ['/demo-model.js', ['demo-model.js', 'text/javascript; charset=utf-8']],
  // the pricing engine and its pure helpers, served as browser modules so the calculators price offline with the same code
  ...['lib/engine/normal.mjs', 'lib/engine/capstrip.mjs', 'lib/engine/engine.mjs', 'lib/money.mjs', 'lib/booking/config.mjs',
    'lib/booking/quote-terms.mjs', 'lib/booking/stand-ins.mjs', 'lib/booking/offline-quote.mjs'].map(path => [`/${path}`, [path, 'text/javascript; charset=utf-8']]),
  ['/data/sample-posted-rates.json', ['data/sample-posted-rates.json', 'application/json; charset=utf-8']],
  ['/contracts.css', ['contracts.css', 'text/css; charset=utf-8']],
  ['/contracts.js', ['contracts.js', 'text/javascript; charset=utf-8']],
  ['/contract.js', ['contract.js', 'text/javascript; charset=utf-8']],
  ['/contracts-view.js', ['contracts-view.js', 'text/javascript; charset=utf-8']],
  ['/checkout.css', ['checkout.css', 'text/css; charset=utf-8']],
  ['/market.js', ['market.js', 'text/javascript; charset=utf-8']],
  ['/market.css', ['market.css', 'text/css; charset=utf-8']],
  ['/forms.js', ['forms.js', 'text/javascript; charset=utf-8']],
  ['/signup.js', ['signup.js', 'text/javascript; charset=utf-8']],
  ['/forms.css', ['forms.css', 'text/css; charset=utf-8']],
  ['/audit.js', ['audit.js', 'text/javascript; charset=utf-8']],
  ['/audit.css', ['audit.css', 'text/css; charset=utf-8']],
  ['/dashboard.css', ['dashboard.css', 'text/css; charset=utf-8']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
  ['/dashboard-view.js', ['dashboard-view.js', 'text/javascript; charset=utf-8']],
  ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
  // --- activity log (feature/activity) ---
  ['/activity.js', ['activity.js', 'text/javascript; charset=utf-8']],
  // --- end activity log ---
  ['/tour.js', ['tour.js', 'text/javascript; charset=utf-8']],
  ['/tour-steps.js', ['tour-steps.js', 'text/javascript; charset=utf-8']],
  ['/tour.css', ['tour.css', 'text/css; charset=utf-8']],
  ['/privacy', ['privacy.html', 'text/html; charset=utf-8']],
  ['/privacy.html', ['privacy.html', 'text/html; charset=utf-8']],
  ['/agents', ['agents.html', 'text/html; charset=utf-8']],
  ['/team', ['team.html', 'text/html; charset=utf-8']],
  ['/team.html', ['team.html', 'text/html; charset=utf-8']],
  ['/assets/social-card.png', ['assets/social-card.png', 'image/png']],
  ['/assets/favicon.svg', ['assets/favicon.svg', 'image/svg+xml']],
  ['/home-media.js', ['home-media.js', 'text/javascript; charset=utf-8']],
  ['/assets/media/dashboard-preview.mp4', ['assets/media/dashboard-preview.mp4', 'video/mp4']],
  ['/assets/media/dashboard-preview.webm', ['assets/media/dashboard-preview.webm', 'video/webm']],
  ['/assets/media/dashboard-preview.jpg', ['assets/media/dashboard-preview.jpg', 'image/jpeg']],
  ...['bricolage-grotesque-latin-standard-normal.woff2', 'albert-sans-latin-wght-normal.woff2', 'open-sans-latin-wght-normal.woff2'].map(name =>
    [`/assets/fonts/${name}`, [`assets/fonts/${name}`, 'font/woff2']]),
]);
// The home page preview video and its poster change rarely, so browsers may keep them for 30 days.
const mediaCache = 'public, max-age=2592000';
// A single 'bytes=start-end' range of a media file (Safari asks for one before it plays a video), or null for the whole file.
function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match || (match[1] === '' && match[2] === '')) return null;
  const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = match[1] === '' || match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end && start < size ? { start, end } : { invalid: true };
}
const unavailable = 'We can’t accept signups right now. Please check back later.';

class RequestError extends Error {
  constructor(status, message, details = {}) { super(message); this.status = status; this.details = details; }
}

function json(response, status, data, extraHeaders = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  response.end(JSON.stringify(data));
}

async function readJson(request, maxBytes = 4096) {
  const bytes = await new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => {
      request.off('data', onData); request.off('end', onEnd); request.off('error', onError);
    };
    const onError = () => { cleanup(); reject(new RequestError(400, 'Unable to read this request.')); };
    const onEnd = () => { cleanup(); resolveBody(Buffer.concat(chunks)); };
    const onData = chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        cleanup(); request.resume(); reject(new RequestError(413, 'This submission is too large.'));
      } else chunks.push(chunk);
    };
    request.on('data', onData); request.on('end', onEnd); request.on('error', onError);
  });
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new RequestError(400, 'Please submit a valid form.'); }
}

export function validateSubmission(body) {
  if (typeof body.email !== 'string') throw new RequestError(422, 'Enter a valid email address.', { field: 'email' });
  const email = body.email.trim().toLowerCase();
  const [local, domain] = email.split('@');
  if (email.length > 254 || !local || local.length > 64 || !domain ||
      !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      domain.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) {
    throw new RequestError(422, 'Enter a valid email address.', { field: 'email' });
  }
  const interest = body.interest ?? '';
  if (typeof interest !== 'string' || !interests.has(interest)) throw new RequestError(422, 'Choose one of the listed interests.');
  const monthlyGpuHours = body.monthlyGpuHours ?? '';
  if (monthlyGpuHours !== '' && !MONTHLY_GPU_HOURS.includes(monthlyGpuHours)) throw new RequestError(422, 'Choose a GPU-hours range from the list.');
  if (body.useCase != null && typeof body.useCase !== 'string') throw new RequestError(422, 'Please keep your use case to a short sentence or two.');
  const useCase = (body.useCase ?? '').trim();
  if (useCase.length > 280 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(useCase)) {
    throw new RequestError(422, 'Please keep your use case to 280 characters or fewer.');
  }
  if (body.website != null && (typeof body.website !== 'string' || body.website !== '')) {
    throw new RequestError(422, 'We couldn’t accept this submission.');
  }
  // stored as the older value, which the waitlist table's check constraint allows
  return { email, interest: storedInterest(interest), useCase, monthlyGpuHours };
}

export function createApp({
  store = storeFromEnvironment(),
  origin = process.env.APP_ORIGIN || '',
  production = process.env.NODE_ENV === 'production',
  tokenSecret = process.env.WAITLIST_FORM_SECRET || (production ? '' : randomBytes(32).toString('hex')),
  siteSettings = readSiteSettings(),
  trustedProxyCidrs = process.env.TRUSTED_PROXY_CIDRS || '',
  now = Date.now,
  rateLimit = 20,
  logger = console,
  prices = getPriceHistory,
  market = createMarketSource({ prices }),
  formStore = formStoreFromEnvironment(),
  contractValues = false,
  platform = platformEnabled({ production }),
  db = process.env.DEMO_DB_FILE || undefined,
  mirror = null,
  crmMirror = {},
  seedPassword = process.env.DEMO_SEED_PASSWORD || undefined,
  compute = createComputeBackend(process.env, { now }),
  sampleCompute = createSampleBackend(process.env, { now }),
  computeReconcileMs = process.env.VERCEL ? 0 : RECONCILE_MS,
  // the webhook delivery timer; off on Vercel, where a supplier's own API calls deliver its pending events
  webhookWorkerMs = process.env.VERCEL ? 0 : WORKER_INTERVAL_MS,
  // the real-time contract timer for accounts that are not sample accounts; off on Vercel
  contractTimerMs = process.env.VERCEL ? 0 : CONTRACT_TIMER_MS,
  // injected only by tests (for example allowPrivateHosts for a local receiver); never read from the environment
  webhookOptions = {},
  extraApiRoutes = [],
} = {}) {
  if (origin && new URL(origin).origin !== origin) throw new Error('APP_ORIGIN must be an exact origin without a path or trailing slash.');
  if (production && (!origin.startsWith('https://') || tokenSecret.length < 32)) throw new Error('Production requires an HTTPS APP_ORIGIN and a private WAITLIST_FORM_SECRET of at least 32 characters.');
  const clientAddress = createClientAddressResolver(trustedProxyCidrs);
  const structuredDataHash = createHash('sha256').update(structuredData(siteSettings, origin)).digest('base64');
  const attempts = new Map();
  let health = { at: -Infinity, available: false };
  let healthRequest;
  const sign = payload => createHmac('sha256', tokenSecret).update(payload).digest('hex');
  const issueToken = () => {
    const payload = `${now()}.${randomBytes(12).toString('hex')}`;
    return `${payload}.${sign(payload)}`;
  };
  function verifyToken(token) {
    if (typeof token !== 'string' || token.length > 160) throw new RequestError(403, 'Refresh the form and try again.', { code: 'FORM_EXPIRED' });
    const [timestamp, nonce, signature, extra] = token.split('.');
    const payload = `${timestamp}.${nonce}`;
    if (extra || !/^\d{10,16}$/.test(timestamp || '') || !/^[a-f0-9]{24}$/.test(nonce || '') ||
        !/^[a-f0-9]{64}$/.test(signature || '') || !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(payload), 'hex'))) {
      throw new RequestError(403, 'Refresh the form and try again.', { code: 'FORM_EXPIRED' });
    }
    const age = now() - Number(timestamp);
    if (age < 1500) throw new RequestError(429, 'Please wait a moment and try again.', { code: 'FORM_TOO_FAST' });
    if (age > 2 * 60 * 60 * 1000) throw new RequestError(403, 'Refresh the form and try again.', { code: 'FORM_EXPIRED' });
  }
  function limit(address, bucket = 'signup', max = rateLimit, duration = 10 * 60 * 1000) {
    const time = now();
    for (const [ip, entry] of attempts) if (entry.until <= time) attempts.delete(ip);
    const key = `${bucket}:${address}`;
    if (!attempts.has(key)) {
      if (attempts.size >= 10000) throw new RequestError(429, 'Too many requests. Please try again later.');
      attempts.set(key, { count: 0, until: time + duration });
    }
    const entry = attempts.get(key);
    if (++entry.count > max) throw new RequestError(429, 'Too many requests. Please try again shortly.', { code: 'RATE_LIMIT', retryAfter: Math.ceil((entry.until - time) / 1000) });
  }
  const lastQuoteAudit = new Map();
  let lastMarkAsOf = null;
  const auditQuote = (request, quote) => {
    try {
      const address = clientAddress(request), at = now();
      if (at - (lastQuoteAudit.get(address) ?? -Infinity) < QUOTE_AUDIT_INTERVAL_MS) return;
      if (lastQuoteAudit.size > 1000) lastQuoteAudit.clear();
      lastQuoteAudit.set(address, at);
      recordServerEvent('quote', quoteSummary(quote), { feeTotalMicro: quote.fee?.totalMicro ?? null, modelId: quote.modelId, paramsVersion: quote.paramsVersion, asOf: quote.asOf });
    } catch { /* the audit trail never breaks a quote */ }
  };
  const auditMark = page => {
    try {
      if (page.status !== 200) return;
      const portfolio = JSON.parse(page.body);
      if (portfolio.asOf === lastMarkAsOf) return;
      lastMarkAsOf = portfolio.asOf;
      recordServerEvent('mark', markSummary(portfolio), { netValue: portfolio.kpis.netValue, asOf: portfolio.asOf });
    } catch { /* the audit trail never breaks the portfolio */ }
  };
  // Demo platform: accounts, offers, orders, mock payment, demo clock, provider and admin APIs (lib/platform.mjs).
  // Admin portal block: the Supabase CRM mirror behind the admin sync routes (an injected `mirror` wins, else one built from
  // SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and DEMO_SUPABASE_MIRROR=1), and the /admin page and its assets (lib/admin-portal.mjs).
  const crm = mirror ?? createMirrorService({ logger, now, ...crmMirror });
  // Compute pool: the configured GPU backend (COMPUTE_BACKEND) beside an in-memory one that seeded sample accounts always
  // use, and a timer that checks live leases and owed stops; off on Vercel, where reads reconcile.
  const computeBackends = createBackendSet({ main: compute, sample: sampleCompute });
  const computeReconciler = createComputeReconciler({ backends: computeBackends, now, intervalMs: computeReconcileMs, logger });
  // the webhook delivery worker serves /v1 and the hosted booking page, so it exists before the platform
  const webhooks = createWebhookWorker({ now, intervalMs: webhookWorkerMs, production, logger, ...webhookOptions });
  const extraRoutes = deps => [...platformRoutes(deps), ...hostedBookingRoutes({ ...deps, webhooks, logger })];
  const demo = createPlatform({ db, enabled: platform, prices, now, limit, clientAddress, origin, production, logger, json, readJson, extraRoutes, settle: settleAccount, mirror: crm, seedPassword, sessionSecret: tokenSecret, compute: computeBackends, computeReconciler });
  // Public quotes (GET /api/quote, the MCP tools) are stored in the platform database, or in a private in-memory one when the platform is off.
  let quoteStore = null;
  const quoteDb = async () => (platform ? demo.boot() : (quoteStore ??= openDatabase(':memory:')));
  // contracts held outside the sample accounts move with real time on a long-running server
  // like the delivery timer, it starts with the first /v1 or /api request, so a server that is never called seeds nothing
  const contractTimer = createContractTimer({ now, intervalMs: contractTimerMs, logger });
  let contractsStarted = false;
  const startContracts = () => {
    if (contractsStarted || !demo.enabled || !(contractTimerMs > 0)) return;
    contractsStarted = true;
    demo.boot().then(database => contractTimer.start(database)).catch(() => logger.error('[contracts] The demo database did not open, so the contract timer is off.'));
  };
  // a real backend may have machines running from before a restart, so its timer starts with the server
  if (demo.enabled && compute.kind !== 'simulated' && computeReconcileMs > 0) demo.boot().then(database => computeReconciler.start(database)).catch(() => logger.error('[compute] The demo database did not open, so the lease timer is off.'));
  // Developer API (/v1): leases for buyers and the supplier endpoints, bearer API keys only, outside the cookie and origin
  // checks of the platform router.
  // the delivery timer starts with the first platform or /v1 request, so events from any caller go out
  let webhooksStarted = false;
  const startWebhooks = () => {
    if (webhooksStarted || !demo.enabled || !(webhookWorkerMs > 0)) return;
    webhooksStarted = true;
    demo.boot().then(database => webhooks.start(database)).catch(() => logger.error('[webhooks] The demo database did not open, so the delivery timer is off.'));
  };
  const computeApi = createV1({ demo, compute: computeBackends, reconciler: computeReconciler, webhooks, now, limit, origin, logger, extraRoutes: extraApiRoutes });
  const adminPortal = createAdminPortal({ demo, mirror: crm, origin, settings: siteSettings, logger });
  const forms = createFormRoutes({ store: formStore, settings: siteSettings, origin, now, logger, issueToken, verifyToken, limit, clientAddress });
  async function isAvailable() {
    if (!store || !collectionDetailsReady(siteSettings)) return false;
    if (now() - health.at < (health.available ? 30000 : 2000)) return health.available;
    if (!healthRequest) {
      healthRequest = (async () => {
        try { await store.health(); health = { at: now(), available: true }; }
        catch { health = { at: now(), available: false }; logger.error('[waitlist] Storage availability check failed.'); }
        finally { healthRequest = null; }
        return health.available;
      })();
    }
    return healthRequest;
  }
  async function getWaitlistStatus(address) {
    limit(address, 'status', 120, 60000);
    const available = await isAvailable();
    return available ? { available, token: issueToken() } : { available, message: unavailable };
  }
  async function joinWaitlist(body, address, { alreadyLimited = false } = {}) {
    if (!alreadyLimited) limit(address);
    const submission = validateSubmission(body);
    if (!store || !collectionDetailsReady(siteSettings)) throw new RequestError(503, unavailable);
    verifyToken(body.token);
    try { await store.insert(submission); }
    catch {
      health = { at: now(), available: false };
      logger.error('[waitlist] Storage did not confirm the submission.');
      throw new RequestError(503, 'We couldn’t confirm your signup. Please try again later; retrying won’t add a duplicate.');
    }
    // Same acknowledgement for existing and new emails, without exposing membership.
    return { status: 'saved' };
  }

  const server = createHttpServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self' 'sha256-${structuredDataHash}'; style-src 'self'; img-src 'self'; font-src 'self'; media-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
    response.setHeader('Link', '</llms.txt>; rel="describedby"; type="text/plain", </openapi.json>; rel="service-desc"; type="application/json", </agents>; rel="service-doc"; type="text/html"');
    try {
      const url = new URL(request.url, 'http://localhost');
      if (/^\/(?:v1|api)\//.test(url.pathname)) { startWebhooks(); startContracts(); }
      // --- activity log (feature/activity): platform API calls and console page views are logged when the response finishes ---
      demo.watch(request, response, url);
      // --- end activity log ---
      if (url.pathname === '/mcp') {
        try {
          const address = clientAddress(request);
          limit(address, 'mcp', 120, 60000);
          const port = request.socket.localPort;
          const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]'].flatMap(host => [host, `${host}:${port}`]));
          if (origin) allowedHosts.add(new URL(origin).host);
          if (!allowedHosts.has((request.headers.host || '').toLowerCase())) throw new RequestError(403, 'Use the configured Dodona host.');
          const expectedOrigin = origin || `http://${request.headers.host}`;
          if (request.headers.origin && request.headers.origin !== expectedOrigin || request.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, 'Use the Dodona site origin.');
          if (request.method !== 'POST') return json(response, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use Streamable HTTP POST requests. No persistent event stream is provided.' } }, { Allow: 'POST' });
          if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new RequestError(415, 'Content-Type must be application/json.');
          const body = await readJson(request);
          response.setHeader('Cache-Control', 'no-store');
          return await handleMcp(request, response, body, { settings: siteSettings, origin, contractValues, secret: tokenSecret, now, address, getWaitlistStatus, joinWaitlist, logger, quoteDb });
        } catch (error) {
          if (error instanceof RequestError) return json(response, error.status, { jsonrpc: '2.0', id: null, error: { code: -32000, message: error.message, data: error.details } }, error.status === 429 ? { 'Retry-After': String(error.details.retryAfter || 60) } : {});
          throw error;
        }
      }
      const document = discoveryDocument(url.pathname, { settings: siteSettings, origin, contractValues });
      if (document) {
        if (!['GET', 'HEAD'].includes(request.method)) return json(response, 405, { message: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
        const content = Buffer.from(document.body);
        response.writeHead(document.status || 200, { 'Content-Type': document.type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
        return response.end(request.method === 'HEAD' ? undefined : content);
      }
      if (url.pathname === '/healthz' && request.method === 'GET') return json(response, 200, { status: 'ok' });
      // the index is for display only and only when its display is licensed (D2)
      if (url.pathname === '/api/prices' && request.method === 'GET') {
        if (!readFlags(process.env).INDEX_DISPLAY_LICENSED) return json(response, 404, { message: 'Not found.' });
        return json(response, 200, await prices(), { 'Cache-Control': 'public, max-age=300' });
      }
      if (url.pathname === '/api/quote' && request.method === 'GET') {
        // every quote is stored, so the endpoint is rate limited like the other public reads
        limit(clientAddress(request), 'quote', 120, 60000);
        const quote = await quoteRoute(url, { db: quoteDb, now });
        if (quote.status === 200) auditQuote(request, quote.body);
        return json(response, quote.status, quote.body);
      }
      if (url.pathname === '/api/market' && request.method === 'GET') return await handleMarket(url, response, market, json);
      if (url.pathname === '/methodology' && ['GET', 'HEAD'].includes(request.method)) return await handleMethodology(request, response, { settings: siteSettings, origin });
      if (await handleGuide(request, response, url, { settings: siteSettings, origin })) return;
      if (await forms.handle(request, response, url)) return;
      if (url.pathname === '/api/audit/events' && request.method === 'POST') {
        const expectedOrigin = origin || `http://${request.headers.host}`;
        if (request.headers.origin && request.headers.origin !== expectedOrigin || request.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, 'Use the Dodona site origin.');
        limit(clientAddress(request), 'audit', 30, 60000);
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new RequestError(415, 'Content-Type must be application/json.');
        const body = await readJson(request);
        try { return json(response, 202, acceptEvent(body)); }
        catch (error) { throw error instanceof AuditError ? new RequestError(error.status, error.message) : error; }
      }
      // Demo platform block: its APIs, a 404 for its pages when it is off, and the signed-in book behind the dashboard.
      if (await computeApi.handle(request, response, url)) return;
      if (await adminPortal.handle(request, response, url)) return;
      if (await demo.handle(request, response, url)) return;
      if (!demo.enabled && ['GET', 'HEAD'].includes(request.method) && url.pathname === '/dashboard') {
        const page = Buffer.from(renderPage(await readFile(resolve(root, 'dashboard-in-progress.html'), 'utf8'), { settings: siteSettings, origin, path: '/dashboard' }));
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-cache' });
        return response.end(request.method === 'HEAD' ? undefined : page);
      }
      if (!demo.enabled && (url.pathname === '/api/portfolio' || isPlatformPage(url.pathname))) return json(response, 404, { ok: false, error: { code: 'not_found', message: 'Not found.' } });
      // the embeddable widget (loaded by suppliers' pages on other origins) and the hosted booking page it hands off to
      const bookingFile = HOSTED_BOOKING_FILES.get(url.pathname);
      if (bookingFile && ['GET', 'HEAD'].includes(request.method)) {
        const [path, type, crossOrigin] = bookingFile;
        if (!demo.enabled) return json(response, 404, { ok: false, error: { code: 'not_found', message: 'Not found.' } });
        let content = await readFile(resolve(root, path));
        if (type.startsWith('text/html')) content = Buffer.from(renderPage(content.toString('utf8'), { settings: siteSettings, origin, path: url.pathname }));
        response.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length, 'Cache-Control': 'no-cache', ...(crossOrigin ? { 'Cross-Origin-Resource-Policy': 'cross-origin' } : {}) });
        return response.end(request.method === 'HEAD' ? undefined : content);
      }
      // ---- provider portal pages (feature/platform-provider): the portal, its assets and the neocloud guide; 404 when the platform is off ----
      const providerPage = {
        '/provider': ['provider.html', 'text/html; charset=utf-8', '/provider'],
        '/provider.js': ['provider.js', 'text/javascript; charset=utf-8'],
        '/provider-view.js': ['provider-view.js', 'text/javascript; charset=utf-8'],
        '/provider.css': ['provider.css', 'text/css; charset=utf-8'],
        '/docs/neocloud-api': ['neocloud-api.html', 'text/html; charset=utf-8', '/docs/neocloud-api'],
      }[url.pathname];
      if (providerPage && ['GET', 'HEAD'].includes(request.method)) {
        if (!demo.enabled) return json(response, 404, { ok: false, error: { code: 'not_found', message: 'Not found.' } });
        const [path, type, pagePath] = providerPage;
        let content = await readFile(resolve(root, path));
        if (pagePath) content = Buffer.from(renderPage(content.toString('utf8'), { settings: siteSettings, origin, path: pagePath }));
        response.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
        return response.end(request.method === 'HEAD' ? undefined : content);
      }
      // ---- end provider portal pages ----
      if (['GET', 'HEAD'].includes(request.method) && (url.pathname === '/dashboard' || url.pathname === '/api/portfolio')) {
        const page = await portfolioDocument(url, { prices, now, settings: siteSettings, origin, source: await demo.portfolioSource(request) });
        if (url.pathname === '/api/portfolio') auditMark(page);
        const content = Buffer.from(page.body);
        response.writeHead(page.status, { 'Content-Type': page.type, 'Content-Length': content.length, 'Cache-Control': page.cacheControl });
        return response.end(request.method === 'HEAD' ? undefined : content);
      }
      if (contractValues && ['GET', 'HEAD'].includes(request.method)) {
        const page = await contractsDocument(url, { prices, now, settings: siteSettings, origin });
        if (page) {
          const content = Buffer.from(page.body);
          response.writeHead(page.status, { 'Content-Type': page.type, 'Content-Length': content.length, 'Cache-Control': page.cacheControl });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
      }
      if (['GET', 'HEAD'].includes(request.method)) {
        const page = await auditDocument(url, { settings: siteSettings, origin });
        if (page) {
          const content = Buffer.from(page.body);
          response.writeHead(page.status, { 'Content-Type': page.type, 'Content-Length': content.length, 'Cache-Control': page.cacheControl });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
      }
      if (url.pathname === '/readyz' && request.method === 'GET') {
        limit(clientAddress(request), 'status', 120, 60000);
        const ready = await isAvailable();
        return json(response, ready ? 200 : 503, { waitlistAvailable: ready });
      }
      if (url.pathname === '/api/waitlist/status' && request.method === 'GET') {
        const status = await getWaitlistStatus(clientAddress(request));
        return json(response, status.available ? 200 : 503, status);
      }
      if (url.pathname === '/api/waitlist' && request.method === 'POST') {
        const expectedOrigin = origin || `http://${request.headers.host}`;
        if (request.headers.origin && request.headers.origin !== expectedOrigin) throw new RequestError(403, 'Please submit the form from the Dodona website.');
        if (request.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, 'Please submit the form from the Dodona website.');
        limit(clientAddress(request));
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new RequestError(415, 'Please submit the website form.');
        const body = await readJson(request);
        return json(response, 200, await joinWaitlist(body, clientAddress(request), { alreadyLimited: true }));
      }
      if ((url.pathname === '/api/waitlist' || url.pathname === '/api/waitlist/status') && !['GET', 'HEAD'].includes(request.method)) {
        return json(response, 405, { message: 'Method not allowed.' });
      }
      // --- buyer pages (feature/platform-buyer): sign-in, offers, checkout, orders, their scripts; 404 when the platform is off ---
      if (['GET', 'HEAD'].includes(request.method) && platform) {
        const asset = BUYER_ASSETS.find(([path]) => path === url.pathname);
        const page = asset ? null : await buyerPage(url.pathname, { settings: siteSettings, origin });
        if (asset || page) {
          const content = asset ? await readFile(resolve(root, asset[1])) : Buffer.from(page.body);
          response.writeHead(200, { 'Content-Type': asset ? asset[2] : page.type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
      }
      // --- end buyer pages ---
      if (['GET', 'HEAD'].includes(request.method) && staticFiles.has(url.pathname)) {
        const [path, type] = staticFiles.get(url.pathname);
        let content = await readFile(resolve(root, path));
        if (type.startsWith('video/') || type === 'image/jpeg') {
          const range = type.startsWith('video/') ? byteRange(request.headers.range, content.length) : null;
          if (range?.invalid) {
            response.writeHead(416, { 'Content-Range': `bytes */${content.length}`, 'Cache-Control': mediaCache });
            return response.end();
          }
          if (range) {
            const part = content.subarray(range.start, range.end + 1);
            response.writeHead(206, { 'Content-Type': type, 'Content-Length': part.length, 'Content-Range': `bytes ${range.start}-${range.end}/${content.length}`, 'Accept-Ranges': 'bytes', 'Cache-Control': mediaCache });
            return response.end(request.method === 'HEAD' ? undefined : part);
          }
          response.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length, 'Accept-Ranges': type.startsWith('video/') ? 'bytes' : 'none', 'Cache-Control': mediaCache });
          return response.end(request.method === 'HEAD' ? undefined : content);
        }
        if (type.startsWith('text/html')) content = Buffer.from(renderPage(content.toString('utf8'), { settings: siteSettings, origin, path: path === 'privacy.html' ? '/privacy' : path === 'agents.html' ? '/agents' : path === 'team.html' ? '/team' : '/' }));
        response.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
        return response.end(request.method === 'HEAD' ? undefined : content);
      }
      return json(response, 404, { message: 'Not found.' });
    } catch (error) {
      if (error instanceof RequestError) return json(response, error.status, { message: error.message, ...error.details }, error.status === 429 ? { 'Retry-After': error.details.code === 'FORM_TOO_FAST' ? '2' : String(error.details.retryAfter || 600) } : {});
      logger.error('[server] Request failed.');
      if (!response.headersSent) return json(response, 500, { message: 'Something went wrong. Please try again later.' });
      response.end();
    }
  });
  server.on('close', () => { computeReconciler.stop(); webhooks.stop(); });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const server = createApp({ contractValues: process.env.SHOW_CONTRACT_VALUES === '1' });
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 3000);
    server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? 'The requested port is already in use.' : 'Server startup failed.'); process.exitCode = 1; });
    server.listen(port, host, () => {
      console.log(`Dodona server listening on port ${port}.`);
      recordStartup();
      console.log(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY ? 'Supabase configured; signup requests will verify storage.' : 'Supabase is not configured. Signups will honestly show unavailable.');
    });
  } catch {
    console.error('Invalid server configuration. Check the settings described in README.md.');
    process.exitCode = 1;
  }
}
