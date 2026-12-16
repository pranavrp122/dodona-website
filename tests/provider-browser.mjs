// Provider flow in a real browser against the platform API: sign in as Northwind, see capacity, fees and the advance tier,
// watch a contract the seeded buyer books and claims, run the buyer's clock to settlement, check releases, and screenshot every screen in both themes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { createApp } from '../server.mjs';
import { listen, close } from './fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const OUT = process.env.SHOTS_DIR || 'C:/Users/prana/AppData/Local/Temp/claude/C--Users-prana/95ec3bc8-242a-4566-a54d-6ad9c59b42ac/scratchpad/platform-shots/provider/';
const PASSWORD = 'demo-dodona-2026';
const SCREENS = ['overview', 'orders', 'contracts', 'settlements', 'integration', 'settings'];

process.env.AUDIT_LOG_FILE ??= 'off';
await mkdir(OUT, { recursive: true });
const app = createApp({ store: null, platform: true, db: ':memory:', logger: { error() {} } });
const origin = process.env.PORT ? await new Promise(r => app.listen(Number(process.env.PORT), '127.0.0.1', () => r(`http://127.0.0.1:${process.env.PORT}`))) : await listen(app);
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE || undefined, headless: true });
const errors = [];
let checks = 0;
const check = (condition, label) => { assert.ok(condition, label); checks++; };

async function signedIn(email, options = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', ...options });
  const response = await context.request.post(`${origin}/api/auth/sign-in`, { headers: { Origin: origin }, data: { email, password: PASSWORD } });
  check(response.ok(), `${email} signs in`);
  return context;
}
const call = async (context, method, path, data) => {
  const response = await context.request.fetch(origin + path, { method, headers: { Origin: origin }, data });
  const body = await response.json().catch(() => ({}));
  if (!response.ok()) throw new Error(`${method} ${path} → ${response.status()} ${JSON.stringify(body)}`);
  return body;
};
// A hash-only goto does not reload, so reload to fetch fresh portal data.
async function open(page, screen) {
  await page.goto(`${origin}/provider#${screen}`);
  await page.reload();
  await page.waitForSelector('body[data-portal="loaded"]');
}
const watch = page => {
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
};

try {
  // A buyer is turned away from the portal.
  const buyer = await signedIn('demo@dodona.markets');
  const buyerPage = await buyer.newPage();
  watch(buyerPage);
  await buyerPage.goto(`${origin}/provider`);
  await buyerPage.waitForSelector('body[data-portal="gate"]');
  check(await buyerPage.locator('#p-gate').isVisible(), 'buyer sees the sign-in-as-provider page');
  check((await buyer.request.get(`${origin}/api/provider/overview`)).status() === 403, 'provider API refuses a buyer');

  // The provider portal opens on capacity, the fee held against released and the advance tier.
  const provider = await signedIn('ops@northwind.example', { viewport: { width: 1440, height: 1000 }, recordVideo: { dir: OUT, size: { width: 1440, height: 1000 } } });
  const page = await provider.newPage();
  watch(page);
  await open(page, 'overview');
  check(/Released to you/.test(await page.locator('#p-fees').innerText()) && /Held until delivery/.test(await page.locator('#p-fees').innerText()), 'overview shows the fee held against released');
  check(/clean deliver/.test(await page.locator('#p-tier').innerText()), 'overview shows the advance tier and clean-delivery count');
  check(await page.locator('#p-capacity .p-cap-row').count() > 0, 'overview shows capacity');

  // The buyer takes a Northwind cap offer and pays; capacity is reserved at booking, so nothing waits for the provider.
  const { offers } = await call(buyer, 'GET', '/api/offers');
  const offer = offers.find(o => /northwind/i.test(o.neocloud.name) && o.kind === 'cap');
  check(Boolean(offer), 'a Northwind cap offer is on the board');
  const { order } = await call(buyer, 'POST', '/api/orders', { offerId: offer.id, count: offer.minGpus || 8 });
  await call(buyer, 'POST', `/api/orders/${order.ref}/pay`, { card: { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sample Labs' } });

  await open(page, 'orders');
  const row = page.locator(`#p-incoming tr[data-ref="${order.ref}"]`);
  await row.waitFor();
  check(/claims in steps of/.test(await row.innerText()), 'the booked contract shows its claim-by and claim increment');
  check(await page.locator('[data-act="confirm"], [data-act="decline"], #p-auto').count() === 0, 'no confirm, decline or auto-confirm');
  await page.screenshot({ path: `${OUT}flow-1-booked.png`, fullPage: true });
  await open(page, 'contracts');
  check((await page.locator('#p-contracts').innerText()).includes(order.ref), 'the contract is listed');
  check(await page.locator('#p-exposure tr').count() > 0 && !/Nothing is reserved/.test(await page.locator('#p-exposure').innerText()), 'exposure by day lists reserved days');

  // The buyer claims all of it, then its clock runs past the window and the dispute window.
  await call(buyer, 'POST', `/api/orders/${order.ref}/claim`, {});
  await open(page, 'orders');
  await page.locator(`#p-active tr[data-ref="${order.ref}"]`).waitFor();
  check(true, 'the claimed contract moves to claimed and delivering');
  await open(page, 'integration');
  const log = await page.locator('#p-events').innerText();
  check(log.includes('contract.booked') && log.includes('contract.claimed'), 'event log shows the booking and the claim');
  await call(buyer, 'POST', '/api/demo/advance', { to: new Date(Date.parse(order.end) + 73 * 3600000).toISOString() });
  const detail = await call(buyer, 'GET', `/api/orders/${order.ref}`);
  check(detail.order.status === 'settled', 'order settled');

  await open(page, 'settlements');
  check((await page.locator('#p-settlements').innerText()).includes(order.ref), 'settlement statement listed');
  const payouts = await page.locator('#p-payouts').innerText();
  check(payouts.includes(order.ref) && /Released to the supplier/.test(payouts) && /Advance released/.test(payouts), 'the advance and the release at settlement are listed');
  await page.screenshot({ path: `${OUT}flow-2-settled.png`, fullPage: true });
  await open(page, 'settings');
  check(await page.locator('#p-tiers tr').count() >= 2, 'settings lists the advance tiers');
  await page.close();

  // Every screen at desktop and phone width in both themes.
  const state = await provider.storageState();
  for (const [width, height] of [[1440, 1000], [400, 860]]) for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({ storageState: state, viewport: { width, height }, colorScheme, reducedMotion: 'reduce' });
    const shot = await context.newPage();
    watch(shot);
    for (const screen of SCREENS) {
      await shot.goto(`${origin}/provider#${screen}`);
      await shot.waitForSelector('body[data-portal="loaded"]');
      if (screen === 'integration') await shot.locator('.p-event summary').first().click();
      check(await shot.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${screen} ${width} ${colorScheme}: no sideways scroll`);
      await shot.screenshot({ path: `${OUT}${screen}-${width}-${colorScheme}.png`, fullPage: true });
    }
    await shot.goto(`${origin}/docs/neocloud-api`);
    await shot.screenshot({ path: `${OUT}guide-${width}-${colorScheme}.png`, fullPage: true });
    await context.close();
  }
  await buyerPage.screenshot({ path: `${OUT}gate-buyer.png` });
  check(errors.length === 0, `no page errors: ${errors.join(' | ')}`);
  console.log(`Provider browser flow passed ${checks} checks. Screenshots in ${OUT}`);
} finally {
  await browser.close();
  await close(app);
}
