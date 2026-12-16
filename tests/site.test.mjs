import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readSiteSettings, renderPage } from '../lib/site.mjs';
import { createApp } from '../server.mjs';
import { fixture } from './fixture.mjs';

test('demo privacy uses the owner-provided identity and keeps data until removal is requested', () => {
  const settings = readSiteSettings({});
  const html = renderPage('<!-- PRIVACY_BODY --><!-- CONTACT_LINK -->', { settings });
  assert.ok(html.includes('Dodona operates'));
  assert.ok(html.includes('dodonamarkets@gmail.com'));
  assert.ok(html.includes('until you ask us to remove them'));
});
test('public metadata escapes configured text and uses the canonical site origin', () => {
  const html = renderPage('<!-- OPERATOR_LINE --><!-- SHARE_IMAGE --><!-- CANONICAL -->', {
    settings: { operatorName: '<script>bad</script>', contactEmail: '', retentionDays: null }, origin: 'https://dodona.example',
  });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('https://dodona.example/assets/social-card.png'));
  assert.ok(html.includes('rel="canonical" href="https://dodona.example/"'));
});
test('production requires an HTTPS origin and a stable private form secret', () => {
  assert.throws(() => createApp({ production: true, store: null, origin: '', tokenSecret: '' }));
  assert.throws(() => createApp({ production: true, store: null, origin: 'http://dodona.example', tokenSecret: 'a'.repeat(32) }));
  assert.throws(() => createApp({ production: true, store: null, origin: 'https://dodona.example', tokenSecret: 'short' }));
});
test('proxy deployments rate-limit visitors independently while ignoring client-prepended identities', async t => {
  const f = await fixture({ trustedProxyCidrs: '127.0.0.1/32', rateLimit: 1 });
  t.after(() => f.cleanup());
  const token = await f.token();
  const submit = forwarded => fetch(f.origin + '/api/waitlist', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded }, body: JSON.stringify({ email: 'test@example.com', token }) });
  assert.equal((await submit('198.51.100.1')).status, 200);
  assert.equal((await submit('198.51.100.2')).status, 200);
  assert.equal((await submit('203.0.113.9,198.51.100.1')).status, 429);
});
test('privacy and health endpoints reveal no signup records or credentials', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const privacy = await fetch(f.origin + '/privacy');
  assert.equal(privacy.status, 200);
  const html = await privacy.text();
  assert.ok(html.includes('Test fixture operator'));
  assert.ok(!html.includes('test-only-service-role-key'));
  assert.deepEqual(await (await fetch(f.origin + '/healthz')).json(), { status: 'ok' });
  assert.deepEqual(await (await fetch(f.origin + '/readyz')).json(), { waitlistAvailable: true });
});
test('the How it works calculator loads from an external script the CSP allows', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  // a module, so it can import the pricing engine it prices with offline
  assert.ok(html.includes('<script type="module" src="/checkout.js"></script>'));
  assert.ok(!html.includes('paper-order.js'));
  assert.ok(html.includes('id="paper-order"') && html.includes('id="co-buy"') && html.includes('id="co-dialog"'));
  assert.ok(html.split('<script').slice(1).every(tag => tag.split('>')[0].includes(' src=')), 'no inline scripts');
});
test('the team page is served, canonical, in the sitemap and linked from the public footers', async t => {
  const canonical = 'https://dodona.example';
  const f = await fixture({ origin: canonical });
  t.after(() => f.cleanup());
  for (const path of ['/team', '/team.html']) {
    const response = await fetch(f.origin + path);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.ok(html.includes(`rel="canonical" href="${canonical}/team"`), path);
    assert.ok(html.includes('<title>Team — Dodona</title>'), path);
    assert.equal(html.match(/<h1\b/g).length, 1, path);
    assert.ok(!html.includes('<!-- CANONICAL -->'), `${path} went through renderPage`);
  }
  assert.ok((await (await fetch(f.origin + '/sitemap.xml')).text()).includes(`<loc>${canonical}/team</loc>`));
  for (const path of ['/', '/signup', '/contact', '/rfq', '/team']) {
    const html = await (await fetch(f.origin + path)).text();
    const footer = html.slice(html.lastIndexOf('<footer'));
    assert.ok(footer.includes('<a href="/team">Team</a>'), `${path} footer links to the team page`);
  }
});
test('the team page names both founders and opens with the overview', async t => {
  const f = await fixture();
  t.after(() => f.cleanup());
  const html = await (await fetch(f.origin + '/team')).text();
  assert.ok(html.includes('Sourabh Velaga'));
  assert.ok(html.includes('Pranav Patlola'));
  assert.ok(html.includes('Dodona is building price caps for GPU rentals.'));
  assert.ok(html.includes('<a href="/contact">write to the team</a>'));
  assert.ok(html.includes('<a href="https://www.linkedin.com/in/sourabh-velaga/" rel="noopener noreferrer">LinkedIn</a>'));
  assert.ok(html.includes('<a href="https://www.linkedin.com/in/pranav-patlola/" rel="noopener noreferrer">LinkedIn</a>'));
});
