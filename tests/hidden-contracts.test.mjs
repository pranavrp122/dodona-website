import test from 'node:test';
import assert from 'node:assert/strict';
import samples from '../data/sample-contracts.json' with { type: 'json' };
import { fixture } from './fixture.mjs';

const canonical = 'https://dodona.example';

test('contract values paths answer like an unknown path when the flag is off', async t => {
  const f = await fixture({ origin: canonical });
  t.after(() => f.cleanup());
  const unknown = await fetch(f.origin + '/no-such-page');
  const expected = { status: unknown.status, body: await unknown.text() };
  for (const path of ['/contracts', '/contracts/' + samples.contracts[0].id, '/api/contracts', '/api/contracts/' + samples.contracts[0].id]) {
    const response = await fetch(f.origin + path);
    assert.deepEqual({ status: response.status, body: await response.text() }, expected, path);
  }
});

test('llms.txt and the sitemap leave out contract values when the flag is off', async t => {
  const f = await fixture({ origin: canonical });
  t.after(() => f.cleanup());
  for (const path of ['/llms.txt', '/llms-full.txt', '/sitemap.xml']) {
    const body = await (await fetch(f.origin + path)).text();
    assert.ok(!body.includes('/contracts'), path);
  }
  assert.ok((await (await fetch(f.origin + '/llms.txt')).text()).includes(canonical + '/api/prices'));
});

test('llms.txt and the sitemap list contract values when the flag is on', async t => {
  const f = await fixture({ origin: canonical, contractValues: true });
  t.after(() => f.cleanup());
  assert.ok((await (await fetch(f.origin + '/llms.txt')).text()).includes(canonical + '/api/contracts'));
  assert.ok((await (await fetch(f.origin + '/sitemap.xml')).text()).includes(canonical + '/contracts'));
  assert.equal((await fetch(f.origin + '/contracts')).status, 200);
});

test('with the flag on, the board and a contract page mark on posted rates and say nothing of an index', async t => {
  const f = await fixture({ origin: canonical, contractValues: true });
  t.after(() => f.cleanup());
  const id = samples.contracts[0].id;
  for (const path of ['/contracts', `/contracts/${id}`]) {
    const html = await (await fetch(f.origin + path)).text();
    assert.match(html, /posted rate/i, path);
    assert.doesNotMatch(html, /Ornn|index as of|today's index|index-mark/i, path);
  }
  for (const path of ['/api/contracts', `/api/contracts/${id}`]) {
    const body = await (await fetch(f.origin + path)).json();
    assert.equal(body.prices.source, 'supplier_posted', path);
    assert.equal(body.methodVersion, 'posted-rate-v1', path);
    assert.doesNotMatch(JSON.stringify(body), /ornn|index-mark/i, path);
  }
});

test('no public page links to the hidden contract values board', async t => {
  const f = await fixture({ origin: canonical });
  t.after(() => f.cleanup());
  for (const path of ['/', '/dashboard', '/audit', '/methodology', '/signup', '/contact', '/rfq']) {
    const response = await fetch(f.origin + path);
    assert.equal(response.status, 200, path);
    assert.ok(!(await response.text()).includes('href="/contracts'), path);
  }
});
