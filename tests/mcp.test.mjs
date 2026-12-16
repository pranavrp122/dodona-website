import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../server.mjs';
import { createDemoReservations } from '../lib/demo-reservations.mjs';
import { registerQuoteCap, quoteCapInput } from '../lib/mcp-quote.mjs';
import { openDatabase } from '../lib/db.mjs';
import { quoteStandIn } from '../lib/booking/quotes.mjs';
import { ceilMicro } from '../lib/money.mjs';
import { fixture, listen, close } from './fixture.mjs';

async function connect(t, origin) {
  const client = new Client({ name: 'dodona-test-client', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => client.close());
  return client;
}
// starts three days out, so the default claim-by (24 hours before the start) is still ahead
const details = time => ({ gpuType: 'H100', gpuCount: 1, gpuHours: 100, region: 'US East', usageStartsAt: new Date(time + 3 * 86400000).toISOString(), usageEndsAt: new Date(time + 8 * 86400000).toISOString(), maxUpfrontUsd: 1000, maxTotalIfUsedUsd: 2000 });
const H100_RATE_MICRO = 3190000;

test('real MCP client discovers tools, resources, questions, and a booking prompt', async t => {
  const server = createApp({ store: null });
  const origin = await listen(server);
  t.after(() => close(server));
  const client = await connect(t, origin);
  assert.match(client.getInstructions(), /No|unavailable/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['confirm_demo_reservation', 'get_product', 'get_reservation_requirements', 'get_waitlist_status', 'join_waitlist', 'quote_cap', 'quote_demo_reservation']);
  assert.equal(tools.find(tool => tool.name === 'join_waitlist').annotations.readOnlyHint, false);
  const product = await client.callTool({ name: 'get_product', arguments: {} });
  assert.equal(product.structuredContent.capabilities.purchaseProtection, false);
  assert.equal(product.structuredContent.capabilities.mcp.reservationMode, 'demo_only');
  const requirements = await client.callTool({ name: 'get_reservation_requirements', arguments: {} });
  assert.equal(requirements.structuredContent.mode, 'demo');
  assert.equal(requirements.structuredContent.questions.length, 4);
  assert.ok(requirements.structuredContent.questions[1].question.includes('timezone'));
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map(resource => resource.uri).sort(), ['dodona://guide', 'dodona://product']);
  const guide = await client.readResource({ uri: 'dodona://guide' });
  assert.match(guide.contents[0].text, /No OAuth or API key is required./);
  const prompt = await client.getPrompt({ name: 'reserve_compute_demo' });
  assert.match(prompt.messages[0].content.text, /ask me to confirm/);
});

test('MCP quote and confirmed receipt remain simulated, repeatable, and do not write signup data', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const client = await connect(t, f.origin);
  const quote = await client.callTool({ name: 'quote_demo_reservation', arguments: details(Date.now()) });
  assert.equal(quote.isError, false);
  const data = quote.structuredContent;
  assert.equal(data.mode, 'demo');
  assert.equal(data.prices.modelId, 'capstrip-ou-jump-v1');
  assert.match(data.prices.paramsVersion, /defaults:/);
  assert.equal(data.prices.upfrontTotalMicro, ceilMicro(data.breakdown.feePerGpuHour * 100));
  assert.equal(data.prices.priceCapMicro + data.prices.capacityReservationMicro, data.prices.upfrontTotalMicro);
  assert.equal(data.prices.computePaymentIfUsedMicro, H100_RATE_MICRO * 100, 'the cap is the posted rate');
  assert.equal(data.prices.totalIfUsedMicro, data.prices.upfrontTotalMicro + data.prices.computePaymentIfUsedMicro);
  assert.equal(data.accessRequestDeadline, data.prices.claimBy);
  assert.match(data.terms.claim, /take-or-pay/);
  assert.match(data.disclaimer, /DEMO ONLY/);
  const withoutConfirmation = await client.callTool({ name: 'confirm_demo_reservation', arguments: { quoteToken: data.quoteToken, userConfirmed: false } });
  assert.equal(withoutConfirmation.isError, true);
  const args = { quoteToken: data.quoteToken, userConfirmed: true };
  const receipt = await client.callTool({ name: 'confirm_demo_reservation', arguments: args });
  const repeated = await client.callTool({ name: 'confirm_demo_reservation', arguments: args });
  assert.deepEqual(receipt.structuredContent, repeated.structuredContent);
  assert.equal(receipt.structuredContent.status, 'simulated');
  for (const field of ['paymentCharged', 'capacityHeld', 'realReservationCreated', 'persisted']) assert.equal(receipt.structuredContent[field], false);
  assert.equal(f.rows.size, 0);
  assert.equal(f.state.writes, 0);
  f.advance(15 * 60 * 1000);
  const expired = await client.callTool({ name: 'confirm_demo_reservation', arguments: args });
  assert.equal(expired.isError, true);
  assert.equal(expired.structuredContent.code, 'QUOTE_EXPIRED');
});

test('signed quotes reject altered terms, wrong secrets, invalid windows, unsupported GPUs, and budget overruns', async () => {
  let time = Date.now();
  const db = openDatabase(':memory:');
  const quoteDb = async () => db;
  const demos = createDemoReservations({ secret: 'test-only-secret', now: () => time, quoteDb });
  const request = details(time);
  const quote = await demos.quote(request);
  const [payload, signature] = quote.quoteToken.split('.');
  const altered = JSON.parse(Buffer.from(payload, 'base64url'));
  altered.prices.upfrontTotalMicro = 0;
  const token = Buffer.from(JSON.stringify(altered)).toString('base64url') + '.' + signature;
  assert.throws(() => demos.confirm({ quoteToken: token, userConfirmed: true }), { code: 'INVALID_QUOTE' });
  assert.throws(() => createDemoReservations({ secret: 'another-secret', now: () => time, quoteDb }).confirm({ quoteToken: quote.quoteToken, userConfirmed: true }), { code: 'INVALID_QUOTE' });
  assert.throws(() => demos.confirm({ quoteToken: quote.quoteToken, userConfirmed: false }), { code: 'CONFIRMATION_REQUIRED' });
  for (const patch of [
    { gpuType: 'A100' }, { gpuCount: 0 }, { gpuCount: 9 }, { gpuHours: -1 }, { gpuHours: 1.5 }, { gpuHours: 10001 },
    { usageStartsAt: 'tomorrow' }, { usageStartsAt: '2027-02-30T00:00:00Z' },
    { usageStartsAt: '2027-01-01T00:00:00' }, { region: 'bad\nregion' }, { mode: 'live' },
  ]) await assert.rejects(demos.quote({ ...request, ...patch }), { code: 'INVALID_DETAILS' });
  const upfront = quote.prices.upfrontTotalMicro / 1e6;
  await assert.rejects(demos.quote({ ...request, maxUpfrontUsd: Math.floor(upfront * 100) / 100 - 0.01 }), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(demos.quote({ ...request, maxTotalIfUsedUsd: 319 }), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(demos.quote({ ...request, usageEndsAt: request.usageStartsAt }), { code: 'INVALID_WINDOW' });
  await assert.rejects(demos.quote({ ...request, usageEndsAt: new Date(time + 4 * 86400000).toISOString() }), { code: 'WINDOW_TOO_SHORT' });
  await assert.rejects(demos.quote({ ...request, usageEndsAt: new Date(time + 40 * 86400000).toISOString() }), { code: 'WINDOW_INVALID' });
  await assert.rejects(demos.quote({ ...request, usageStartsAt: new Date(time + 12 * 3600000).toISOString() }), { code: 'CLAIM_BY_INVALID' });
  time += 2 * 86400000;
  assert.throws(() => demos.confirm({ quoteToken: quote.quoteToken, userConfirmed: true }), { code: 'QUOTE_EXPIRED' });
  db.close();
});

test('a demo reservation priced over its whole block equals the service quote for the same inputs', async () => {
  const time = Date.parse('2026-12-12T15:00:00Z');
  const db = openDatabase(':memory:');
  const demos = createDemoReservations({ secret: 'test-only-secret', now: () => time, quoteDb: async () => db });
  const request = { gpuType: 'H100', gpuCount: 8, gpuHours: 8 * 168, region: 'US East', usageStartsAt: '2026-12-28T00:00:00Z', usageEndsAt: '2027-01-04T00:00:00Z' };
  const demo = await demos.quote(request);
  const service = quoteStandIn(db, { kind: 'cap', gpuModel: 'H100', region: 'US East', gpus: 8, windowStart: request.usageStartsAt, windowEnd: request.usageEndsAt }, { at: time });
  assert.equal(demo.prices.upfrontTotalMicro, service.fee.totalMicro);
  assert.equal(demo.prices.modelId, service.modelId);
  assert.equal(demo.prices.paramsVersion, service.paramsVersion);
  db.close();
});

test('MCP waitlist shares validation, tokens, duplicate handling, and limits with the website', async t => {
  const f = await fixture({ rateLimit: 3 });
  t.after(() => f.cleanup());
  const client = await connect(t, f.origin);
  const status = await client.callTool({ name: 'get_waitlist_status', arguments: {} });
  const token = status.structuredContent.token;
  const args = { email: 'mcp-user@example.invalid', userConsent: true, token, interest: 'Business hedging' };
  const noConsent = await client.callTool({ name: 'join_waitlist', arguments: { ...args, userConsent: false } });
  assert.equal(noConsent.isError, true);
  assert.equal(f.state.writes, 0);
  const tooFast = await client.callTool({ name: 'join_waitlist', arguments: args });
  assert.equal(tooFast.structuredContent.code, 'FORM_TOO_FAST');
  assert.equal(tooFast.structuredContent.retryAfterSeconds, 2);
  f.advance(2000);
  const saved = await client.callTool({ name: 'join_waitlist', arguments: args });
  assert.deepEqual(saved.structuredContent, { status: 'saved' });
  const duplicate = await f.submit({ email: args.email, token });
  assert.deepEqual(await duplicate.json(), { status: 'saved' });
  assert.equal(f.rows.size, 1);
  const limited = await client.callTool({ name: 'join_waitlist', arguments: args });
  assert.equal(limited.isError, true);
  assert.equal(limited.structuredContent.code, 'RATE_LIMIT');
  assert.ok(limited.structuredContent.retryAfterSeconds > 0);
  f.rows.clear();
});

test('MCP reports unavailable signup honestly and rejects bad HTTP origin, host, method, and oversized body', async t => {
  const app = createApp({ store: null });
  const origin = await listen(app);
  t.after(() => close(app));
  const client = await connect(t, origin);
  const status = await client.callTool({ name: 'get_waitlist_status', arguments: {} });
  assert.equal(status.structuredContent.available, false);
  assert.equal(status.structuredContent.token, undefined);
  const join = await client.callTool({ name: 'join_waitlist', arguments: { email: 'test@example.invalid', token: 'not-a-real-token', userConsent: true } });
  assert.equal(join.isError, true);
  assert.equal(join.structuredContent.status, 'not_completed');
  for (const method of ['GET', 'DELETE']) assert.equal((await fetch(origin + '/mcp', { method })).status, 405);
  const send = (body, headers = {}) => fetch(origin + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body });
  for (const headers of [{ Origin: 'https://untrusted.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal((await send('{}', headers)).status, 403);
  // Node fetch normalizes Host, so use a raw HTTP client to test rebinding protection.
  const wrongHost = await new Promise((resolve, reject) => {
    const request = httpRequest(origin + '/mcp', { method: 'POST', headers: { Host: 'untrusted.example', 'Content-Type': 'application/json' } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    request.on('error', reject);
    request.end('{}');
  });
  assert.equal(wrongHost, 403);
  assert.equal((await send(JSON.stringify({ tooLarge: 'x'.repeat(5000) }))).status, 413);
  assert.equal((await send('[{}]')).status, 400);
  assert.equal((await send('{invalid')).status, 400);
  const unsupported = await client.callTool({ name: 'quote_demo_reservation', arguments: { ...details(Date.now()), gpuType: 'A100' } });
  assert.equal(unsupported.isError, true);
});

test('MCP transport rate limit includes initialization and every call', async t => {
  let now = Date.now();
  const app = createApp({ store: null, now: () => now });
  const origin = await listen(app);
  t.after(() => close(app));
  const rpc = () => fetch(origin + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  for (let i = 0; i < 120; i++) assert.equal((await rpc()).status, 200);
  const blocked = await rpc();
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  now += 60001;
  assert.equal((await rpc()).status, 200);
});

test('quote_cap prices through the quote service: golden case A, the same result as a service quote', async () => {
  const golden = JSON.parse(await readFile(new URL('./golden/capstrip-v1.json', import.meta.url), 'utf8'));
  const a = golden.cap_quotes[0];
  const tools = new Map();
  const fakeServer = { registerTool: (name, config, handler) => tools.set(name, { config, handler }) };
  const now = Date.parse(a.inputs.as_of);
  const db = openDatabase(':memory:');
  registerQuoteCap(fakeServer, { quoteDb: async () => db, now: () => now });
  const { config, handler } = tools.get('quote_cap');
  assert.equal(config.annotations.readOnlyHint, true);
  const args = quoteCapInput.parse({ gpu: 'H100', count: a.inputs.gpus, start: a.inputs.window_start, end: a.inputs.window_end, strike: a.inputs.cap, claimBy: a.inputs.claim_by });
  assert.deepEqual([args.type, args.region, args.config], ['call', 'US East', 'SXM-IB']);
  const quote = await handler(args);
  assert.equal(quote.isError, false);
  const q = quote.structuredContent;
  assert.equal(q.modelId, 'capstrip-ou-jump-v1');
  assert.equal(q.fee.totalMicro, a.outputs.fee_total_micro);
  assert.equal(q.fee.platformMicro, a.outputs.platform_fee_micro);
  assert.equal(q.gpuHours, a.outputs.quantity_gpu_hours);
  const service = quoteStandIn(db, { kind: 'cap', gpuModel: 'H100', region: 'US East', gpus: a.inputs.gpus, windowStart: a.inputs.window_start, windowEnd: a.inputs.window_end, capRate: a.inputs.cap, claimBy: a.inputs.claim_by }, { at: now });
  const { id: _a, expiresAt: _b, createdAt: _c, disclaimer: _d, ...mcpRest } = q;
  const { id: _e, expiresAt: _f, createdAt: _g, ...serviceRest } = service;
  assert.deepEqual(mcpRest, serviceRest, 'the MCP quote equals a service quote for the same inputs');
  assert.match(quote.content[0].text, /price cap \$670\.75 and capacity reservation \$2,131\.50/);
  assert.match(quote.content[0].text, /Demo quote only/);
  assert.doesNotMatch(quote.content[0].text, /buyback|book-out|cash settlement|sell back|rating|offshore|black76/i);
  assert.deepEqual(JSON.parse(quote.content[1].text), quote.structuredContent);
  const lock = await handler({ ...args, type: 'lock' });
  assert.equal(lock.structuredContent.fee, null);
  assert.equal(lock.structuredContent.strike, 3.29);
  const late = await handler({ ...args, claimBy: '2026-12-27T12:00:00Z' });
  assert.equal(late.isError, true);
  assert.equal(late.structuredContent.code, 'CLAIM_BY_INVALID');
  assert.throws(() => quoteCapInput.parse({ ...args, gpu: 'TPU' }));
  assert.throws(() => quoteCapInput.parse({ ...args, count: 257 }));
  db.close();
});
