import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { renderPage, readSiteSettings } from '../lib/site.mjs';
import { buildExamples, checkExamples } from '../lib/examples.mjs';
import { GUIDES } from '../lib/guide-list.mjs';
import { COPY } from '../lib/site-copy.mjs';
import { listen, close } from './fixture.mjs';
import examples from '../data/examples.json' with { type: 'json' };
import inputs from '../data/examples-inputs.json' with { type: 'json' };

// Marketing pages and guides whose example figures must all come from the generator.
const MARKETING_FILES = ['index.html', 'rfq.html', 'contact.html', 'agents.html', 'methodology.html', ...GUIDES.map(g => g.file)];
const MARKETING_PATHS = ['/', '/rfq', '/contact', '/agents', '/methodology', ...GUIDES.map(g => g.path)];
const AGENT_PATHS = ['/llms.txt', '/llms-full.txt', '/api/site'];
// supplier-facing pages, checked for old wording but not for example figures (they show API amounts such as 3190000)
const SUPPLIER_PATHS = ['/docs/neocloud-api', '/book'];
const DOLLARS = /\$\d[\d,]*(?:\.\d+)?/g;

async function withServer(t) {
  const server = createApp({ store: null, siteSettings: readSiteSettings({}) });
  const origin = await listen(server);
  t.after(() => close(server));
  return async path => {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    return response.text();
  };
}

test('the stored examples match a fresh run of the engine and pass every check', () => {
  assert.deepEqual(examples, JSON.parse(JSON.stringify(buildExamples(inputs))), 'run npm run build:examples');
  assert.deepEqual(checkExamples(examples), []);
  assert.equal(examples.as_of, inputs.as_of);
});

test('the main example is golden case A and its arithmetic adds up', () => {
  const { main, transfer } = examples.values;
  assert.equal(examples.model_id, 'capstrip-ou-jump-v1');
  assert.equal(main.fee_total, 2_802_245_965);
  assert.ok(main.fee_total >= main.intrinsic, 'the fee is at least intrinsic value');
  assert.equal(main.platform_fee + main.supplier_fee, main.fee_total);
  assert.equal(main.price_cap_part + main.reservation_part, main.fee_total);
  for (const s of Object.values(main.scenarios)) {
    assert.equal(s.billed_rate, Math.min(s.posted_rate, main.cap_rate));
    assert.equal(s.compute + main.fee_total, s.total);
    assert.equal(s.platform_compute + s.supplier_compute, s.compute);
  }
  assert.equal(transfer.platform + transfer.seller, transfer.price);
});

test('checkExamples reports a fee below intrinsic value and a split that does not add up', () => {
  const low = structuredClone(examples);
  low.values.main.intrinsic = low.values.main.fee_total + 1;
  assert.ok(checkExamples(low).length >= 1, 'fee below intrinsic');
  const split = structuredClone(examples);
  split.values.transfer.seller += 1;
  assert.ok(checkExamples(split).length >= 1, 'transfer split');
});

test('marketing sources hold no hardcoded dollar figures', async () => {
  for (const file of MARKETING_FILES) {
    const html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.deepEqual(html.match(DOLLARS) || [], [], `${file} must take figures from <!-- EX:... --> markers`);
  }
});

test('every dollar figure on a rendered marketing page comes from the generator, with the as-of date', async t => {
  const get = await withServer(t);
  const generated = new Set(Object.values(examples.text).flatMap(text => String(text).match(DOLLARS) || []));
  for (const path of MARKETING_PATHS) {
    const html = await get(path);
    const figures = html.match(DOLLARS) || [];
    for (const figure of figures) assert.ok(generated.has(figure), `${path} shows ${figure}, which the generator did not produce`);
    if (figures.length) assert.ok(html.includes(examples.text.as_of), `${path} prints the as-of date beside its figures`);
  }
});

test('no marketing page, guide, supplier page or agent file mentions buyback, window averages or the old model', async t => {
  const get = await withServer(t);
  for (const path of [...MARKETING_PATHS, ...AGENT_PATHS, ...SUPPLIER_PATHS]) {
    const body = (await get(path)).toLowerCase();
    for (const phrase of ['buyback', 'buy back', 'window average', 'window-average', 'black76', 'one webhook', 'one api key']) assert.ok(!body.includes(phrase), `${path} mentions ${phrase}`);
    assert.ok(!body.includes('paid by the neocloud') && !body.includes('from the neocloud side'), `${path} has the old fee line`);
  }
});

test('the site and the agent files share the same settlement and fee sentences', async t => {
  const get = await withServer(t);
  const site = JSON.parse(await get('/api/site'));
  const llms = await get('/llms-full.txt');
  const short = await get('/llms.txt');
  const html = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const pages = { '/': await get('/'), '/agents': await get('/agents') };
  assert.ok(short.includes(COPY.settlement), '/llms.txt');
  for (const sentence of [COPY.settlement, COPY.fee]) {
    assert.ok(JSON.stringify(site).includes(sentence), `/api/site has ${sentence}`);
    assert.ok(llms.includes(sentence), `/llms-full.txt has ${sentence}`);
    for (const [path, page] of Object.entries(pages)) assert.ok(page.includes(html(sentence)) || page.includes(sentence), `${path} has ${sentence}`);
  }
});

test('renderPage refuses an unknown copy or example marker', () => {
  const options = { settings: readSiteSettings({}), origin: 'http://localhost', path: '/' };
  assert.throws(() => renderPage('<p><!-- EX:main.nothing --></p>', options));
  assert.throws(() => renderPage('<p><!-- COPY:nothing --></p>', options));
});
