// Runs docs/provider-quickstart.md end to end against a local server: every curl command in its sh blocks, in order,
// parsed the way a POSIX shell would read it, with the sample webhook receiver standing in for the supplier's server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { platformFixture } from './fixture.mjs';
import { openDatabase, get, insert } from '../lib/db.mjs';
import { createAccount } from '../lib/auth.mjs';
import { createApiKey } from '../lib/api/keys.mjs';
import { webhookHandler } from '../docs/examples/webhook-receiver.mjs';

const START = '2026-12-20T12:00:00Z';
const WINDOW_START = '2027-01-04T21:00:00Z';

/** Splits one shell command into words. Single quotes are literal, and double quotes expand $NAME and honour \" escapes. */
function shellWords(command, env) {
  const text = command.replace(/\\\r?\n/g, ' ');
  const words = [];
  let word = null;
  const expand = i => {
    const name = text.slice(i + 1).match(/^[A-Z_][A-Z0-9_]*/)?.[0];
    if (!name) return ['$', 1];
    if (!(name in env)) throw new Error(`The quickstart uses $${name}, which the test does not set.`);
    return [env[name], name.length + 1];
  };
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
      i++;
      continue;
    }
    word ??= '';
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      while (text[i] !== '"') {
        if (text[i] === '\\' && ['"', '\\', '$'].includes(text[i + 1])) { word += text[i + 1]; i += 2; }
        else if (text[i] === '$') { const [value, used] = expand(i); word += value; i += used; }
        else { word += text[i]; i++; }
      }
      i++;
    } else if (c === '$') {
      const [value, used] = expand(i);
      word += value;
      i += used;
    } else {
      word += c;
      i++;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** A curl command's method, URL, headers and body. */
function curlRequest(words) {
  const request = { method: 'GET', url: null, headers: {}, body: undefined };
  for (let i = 1; i < words.length; i++) {
    if (words[i] === '-X') request.method = words[++i];
    else if (words[i] === '-H') {
      const [name, ...value] = words[++i].split(':');
      request.headers[name.trim()] = value.join(':').trim();
    } else if (words[i] === '-d') {
      request.body = words[++i];
      if (request.method === 'GET') request.method = 'POST';
    } else if (words[i].startsWith('-')) throw new Error(`The quickstart test does not know the curl option ${words[i]}.`);
    else request.url = words[i];
  }
  return request;
}

test('shellWords reads quotes and variables the way a shell does', () => {
  const env = { A: 'one', B: 'two words' };
  assert.deepEqual(shellWords(`curl -X POST "$A/x" \\\n -d '{ "k": "$A" }' -d "{ \\"k\\": \\"$B\\" }"`, env),
    ['curl', '-X', 'POST', 'one/x', '-d', '{ "k": "$A" }', '-d', '{ "k": "two words" }']);
  assert.throws(() => shellWords('curl "$MISSING"', env), /MISSING/);
});

test('the provider quickstart runs end to end in test mode', async t => {
  const db = openDatabase(':memory:');
  let clock = Date.parse(START);
  const f = await platformFixture({ computeReconcileMs: 0, webhookWorkerMs: 0, db, webhookOptions: { allowPrivateHosts: true }, start: START });
  t.after(() => f.cleanup());
  assert.equal((await f.anonymous.get('/api/offers')).status, 200);
  const at = new Date(clock).toISOString();
  insert(db, 'neoclouds', { id: 'nc_quick', name: 'Quickstart Cloud' }, at);
  createAccount(db, { email: 'ops@quick.example', passwordHash: 'not-a-real-hash', company: 'Quickstart Cloud', role: 'provider', neocloudId: 'nc_quick', at });
  const provider = get(db, 'SELECT * FROM accounts WHERE email = ?', 'ops@quick.example');

  const events = [];
  let handle = (request, response) => { response.writeHead(503); response.end(); };
  const receiver = createServer((request, response) => handle(request, response));
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { receiver.closeAllConnections(); receiver.close(resolve); }));

  const env = {
    DODONA_URL: f.origin,
    DODONA_API_KEY: createApiKey(db, provider, { name: 'Server' }, at).secret,
    DODONA_PUBLISHABLE_KEY: createApiKey(db, provider, { name: 'Widget', kind: 'publishable' }, at).secret,
    WEBHOOK_URL: `http://127.0.0.1:${receiver.address().port}/hooks`,
  };
  const guide = await readFile(new URL('../docs/provider-quickstart.md', import.meta.url), 'utf8');
  const blocks = [...guide.matchAll(/```sh\r?\n([\s\S]*?)```/g)].map(m => m[1].trim());
  const ran = [];
  for (const block of blocks) {
    if (block.startsWith('export ')) continue;
    if (/node docs\/examples\/webhook-receiver\.mjs/.test(block)) {
      const secret = ran.find(r => r.path === '/v1/webhook_endpoints').data.secret;
      handle = webhookHandler({ secret, now: () => clock, onEvent: event => events.push(event) });
      continue;
    }
    const request = curlRequest(shellWords(block, env));
    const url = new URL(request.url);
    // an hour is reported once it has ended
    if (url.pathname === '/v1/usage') {
      f.advance(60 * 60 * 1000);
      clock += 60 * 60 * 1000;
    }
    if (url.pathname.endsWith('/delivery')) {
      f.advance(Date.parse(WINDOW_START) - clock);
      clock = Date.parse(WINDOW_START);
    }
    const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body });
    const data = await response.json();
    assert.ok(response.ok, `${request.method} ${url.pathname} answered ${response.status} ${JSON.stringify(data)}`);
    ran.push({ path: url.pathname, data });
    if (url.pathname === '/v1/quotes/presets') {
      env.QUOTE_ID = data.data[0].quote.id;
      // the buyer books on the hosted page and ticks the first box, so the supplier may claim for them
      const buyer = await f.as('demo@dodona.markets');
      const booked = await buyer.post(`/api/offers/quote/${env.QUOTE_ID}/book`, { mandate: 'contract' });
      assert.equal(booked.status, 201, JSON.stringify(booked.data));
    }
    if (url.pathname === '/v1/contracts') env.CONTRACT_ID = data.data[0].id;
  }
  assert.deepEqual(ran.map(r => r.path.replace(/ct_[0-9a-f]+/, '{id}')), [
    '/v1/rates', '/v1/capacity', '/v1/webhook_endpoints', '/v1/quotes/presets', '/v1/contracts', '/v1/contracts/{id}/claim', '/v1/contracts/{id}/delivery', '/v1/usage', '/v1/exposure',
  ]);
  assert.equal(ran.find(r => r.path === '/v1/usage').data.data[0].available_gpu_hours, 64);
  assert.equal(ran.at(-1).data.data[0].claimed_gpus, 64);
  // each supplier call starts a delivery pass, so ask once more until the booking event is out
  for (let i = 0; i < 50 && !events.some(e => e.type === 'contract.booked'); i++) {
    await fetch(`${f.origin}/v1/events`, { headers: { Authorization: `Bearer ${env.DODONA_API_KEY}` } });
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(events.some(e => e.type === 'contract.booked' && e.data.contract.id === env.CONTRACT_ID), 'the sample receiver verified contract.booked');
  assert.match(guide, /widget\/lock-rate\.js/);
  assert.equal((await fetch(`${f.origin}/widget/lock-rate.js`)).status, 200, 'the widget the guide embeds is served');
});
