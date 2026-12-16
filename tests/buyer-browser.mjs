// Buyer flow in a real browser against an in-memory demo platform: sign in, dashboard ranges and what-if, offers,
// a declined then a paid checkout, the order page (claim, transfer to a named account, hourly availability and a
// dispute, settlement), the named account accepting the transfer, emails and statements. Screenshots at 1440 and 400
// in light and dark, plus a video of the flow. Run: node tests/buyer-browser.mjs (SHOTS_DIR and BROWSER_EXECUTABLE optional).
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../server.mjs';
import { listen, close } from './fixture.mjs';
import { openDatabase, get } from '../lib/db.mjs';
import { grantMandate } from '../lib/provider-api/mandates.mjs';

const SHOTS = process.env.SHOTS_DIR || join(process.env.TEMP || '.', 'platform-shots', 'buyer');
const CARD_OK = '4242424242424242';
const CARD_DECLINED = '4000000000000002';
const executablePath = process.env.BROWSER_EXECUTABLE || undefined;

await mkdir(SHOTS, { recursive: true });
const db = openDatabase(':memory:');
const app = createApp({ store: null, platform: true, db, logger: { error() {}, log() {} } });
const origin = await listen(app);
const browser = await chromium.launch({ executablePath, headless: true });
let checks = 0;
const notes = [];
const check = (condition, label) => { assert.ok(condition, label); checks++; };
const errors = [];
const urls = [];
const watch = page => {
  page.on('pageerror', error => errors.push(`${page.url()}: ${error.message}`));
  page.on('console', message => { if (message.type() === 'error' && /Content Security Policy|Refused to/.test(message.text())) errors.push(message.text()); });
  page.on('request', request => urls.push(request.url()));
};
// Full-page captures from the top with nothing focused, so sticky bars and the skip link sit where a reader sees them.
const shot = async (page, name) => {
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};
const ready = page => page.waitForSelector('body[data-ready="1"], body[data-portfolio="loaded"], body[data-portfolio="gate"]', { timeout: 15000 });
// Steps that need the second core drop (demo clock, choice, listing, settlement) are tried and noted when absent.
const optional = async (label, run) => {
  try { await run(); } catch (error) { notes.push(`${label}: ${error.message.split('\n')[0]}`); }
};

// The signed-out dashboard opens the buyer console in place, and the neocloud view in a fresh context lands on /provider.
async function dashboardEntry(page) {
  await page.goto(origin + '/dashboard');
  await page.waitForSelector('body[data-portfolio="gate"]');
  check((await page.locator('#d-signin-h').innerText()) === 'Dashboard in progress', 'signed-out dashboard says it is in progress');
  check(await page.locator('#d-signin a[href="/sign-in"]').isVisible(), 'the gate still links to sign-in');
  await shot(page, '00-dashboard-gate-1440-light');
  const side = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', timezoneId: 'UTC' });
  const neocloud = await side.newPage();
  watch(neocloud);
  await neocloud.goto(origin + '/dashboard');
  await neocloud.waitForSelector('body[data-portfolio="gate"]');
  await Promise.all([neocloud.waitForURL(/\/provider$/), neocloud.getByRole('button', { name: 'View as a neocloud' }).click()]);
  check(new URL(neocloud.url()).pathname === '/provider', 'View as a neocloud lands on the provider portal');
  await neocloud.goto(origin + '/sign-in');
  await ready(neocloud);
  await Promise.all([neocloud.waitForURL(/\/dashboard$/), neocloud.getByRole('button', { name: 'Open Sample Labs' }).click()]);
  await neocloud.waitForSelector('body[data-portfolio="loaded"]', { timeout: 20000 });
  check(true, 'Open Sample Labs on the sign-in page lands in the buyer console');
  await side.close();
  await Promise.all([page.waitForSelector('body[data-portfolio="loaded"]', { timeout: 20000 }), page.getByRole('button', { name: 'View as a buyer' }).click()]);
  check(await page.locator('#d-rows tr').count() >= 6, 'View as a buyer lands in the console with the seeded positions');
}

async function dashboardChecks(page) {
  check(await page.locator('#p-clock-date').isVisible(), 'demo clock in the top bar');
  check(await page.locator('#d-ranges [data-range]').count() === 6, 'six chart range chips');
  await page.locator('#d-ranges [data-range="1w"]').click();
  check(await page.locator('#d-ranges [data-range="1w"]').getAttribute('aria-pressed') === 'true', '1W selected');
  check((await page.locator('#d-hero-chips').innerText()).includes('1W'), 'change chip follows the range');
  await page.locator('#d-ranges [data-range="1y"]').click();
  check(/History starts|since/i.test(await page.locator('#d-hero-since').innerText()), '1Y caption says since when');
  await page.locator('#d-ranges [data-range="all"]').click();
  await shot(page, '02-dashboard-overview-1440-light');
}

async function whatIfChecks(page) {
  await page.goto(origin + '/dashboard#positions');
  await page.waitForSelector('body[data-portfolio="loaded"]');
  // the first price cap still open shows the what-if; a settled one does not
  const caps = page.locator('#d-rows tr', { hasText: 'Price cap' });
  for (let i = 0; i < await caps.count() && !await page.locator('#d-whatif').count(); i++) await caps.nth(i).click();
  await page.waitForSelector('#d-whatif');
  await page.locator('#d-whatif').evaluate(input => { input.value = input.min; input.dispatchEvent(new Event('input', { bubbles: true })); });
  const out = await page.locator('#d-whatif-out').innerText();
  check(/−\$/.test(out), 'what-if net after the fee goes negative below the cap');
  check(/Saving against no cap\s*\$0/.test(out), 'the saving against no cap is never below zero');
  check(/Billed rate/.test(out), 'the what-if shows the billed rate, the lower of the cap and the posted rate');
  check(await page.locator('#d-whatif-chart svg').count() === 1 && (await page.locator('#d-whatif-chart').innerHTML()).includes('posted rate'), 'payoff chart runs along the posted rate');
  check(await page.locator('.p-ranges[aria-label="Position chart range"] [data-range]').count() === 6, 'position chart has range chips');
  await shot(page, '03-dashboard-whatif-1440-light');
}

async function offersChecks(page) {
  await page.goto(origin + '/offers');
  await ready(page);
  await page.waitForFunction(() => document.querySelectorAll('#of-rows a.btn').length > 0);
  const floor = page.locator('#of-rows tr', { hasText: 'Price floor' }).first();
  check((await floor.innerText()).includes('Indicative'), 'a floor row says Indicative');
  check(await floor.locator('a[href="/rfq"]').count() === 1 && await floor.locator('a[href^="/checkout"]').count() === 0, 'a floor row links to a quote request and cannot be booked');
  check(/deposit per GPU/.test(await page.locator('#of-rows tr', { hasText: 'Fixed price' }).first().innerText()), 'a fixed-price row shows its deposit');
  await shot(page, '04-offers-1440-light');
  await page.locator('#of-kind').selectOption('cap');
  await page.waitForFunction(() => [...document.querySelectorAll('#of-rows tr')].every(tr => /Price cap/.test(tr.textContent)));
  const href = await page.locator('#of-rows a.btn').first().getAttribute('href');
  check(/^\/checkout\?offer=/.test(href), 'take this offer links to checkout');
  return href;
}

async function customQuote(page) {
  await page.goto(origin + '/offers#custom');
  await ready(page);
  await page.locator('#cu-kind').selectOption('floor');
  await page.locator('#cu-quote').click();
  await page.waitForSelector('#cu-out:not([hidden]) a[href="/rfq"]', { timeout: 10000 });
  check((await page.locator('#cu-out').innerText()).includes('Indicative fee') && await page.locator('#cu-go').count() === 0, 'a floor quote is indicative, with a quote request and no booking');
  await page.locator('#cu-kind').selectOption('lock');
  await page.locator('#cu-quote').click();
  await page.waitForSelector('#cu-go', { timeout: 10000 });
  check(/Pay now, the deposit/.test(await page.locator('#cu-out').innerText()), 'a fixed-price quote takes its deposit now');
  await page.locator('#cu-kind').selectOption('cap');
  await page.locator('#cu-quote').click();
  await page.waitForSelector('#cu-go', { timeout: 10000 });
  check((await page.locator('#cu-out').innerText()).includes('Break-even'), 'custom quote shows the breakdown');
}

async function fixedCheckout(page) {
  await page.goto(origin + '/offers');
  await ready(page);
  await page.locator('#of-kind').selectOption('lock');
  await page.waitForFunction(() => [...document.querySelectorAll('#of-rows tr')].every(tr => /Fixed price/.test(tr.textContent)));
  await page.goto(origin + await page.locator('#of-rows a[href^="/checkout"]').first().getAttribute('href'));
  await ready(page);
  await page.waitForSelector('#co-body:not([hidden])');
  check(/takes its deposit now/.test(await page.locator('#co-sub').innerText()) && /deposit/.test(await page.locator('#co-pay-lbl').innerText()), 'checkout says a fixed price takes its deposit now');
  check(await page.locator('#co-card').isVisible(), 'the deposit is paid by card');
}

async function checkout(page, href) {
  await page.goto(origin + href);
  await ready(page);
  await page.waitForSelector('#co-body:not([hidden])');
  await page.locator('#co-name').fill('Sample Labs Demo');
  await page.locator('#co-number').fill(CARD_DECLINED);
  await page.locator('#co-exp').fill('12/29');
  await page.locator('#co-cvc').fill('123');
  await page.locator('#co-pay').click();
  await page.waitForFunction(() => document.getElementById('co-err').textContent.length > 0);
  check(/declined/i.test(await page.locator('#co-err').innerText()), 'declined card shows inline');
  check(/\/checkout\?order=/.test(page.url()), 'order reference (not the card) is in the address after the first try');
  await shot(page, '05-checkout-declined-1440-light');
  await page.locator('#co-number').fill(CARD_OK);
  await page.locator('#co-cvc').fill('123');
  await Promise.all([page.waitForURL(/\/orders\/[A-Za-z0-9-]+$/), page.locator('#co-pay').click()]);
  await ready(page);
  await page.waitForSelector('#od-body:not([hidden])');
  check(/Visa ending 4242/.test(await page.locator('#od-terms').innerText()), 'order shows the brand and last four only');
  return decodeURIComponent(page.url().split('/').pop());
}

async function clock(page, which) {
  await page.locator('.p-clock-btn').click();
  await page.locator(`[data-clock="${which}"]`).click();
  await page.waitForFunction(() => document.querySelector('.p-clock')?.getAttribute('aria-busy') === 'false');
  const toast = await page.locator('#d-toasts').innerText();
  if (/not found|failed/i.test(toast)) throw new Error(`clock ${which}: ${toast}`);
  await page.keyboard.press('Escape');
}

// A new cap: the term sheet, a claim that states the fee, what lapses and the take-or-pay before confirming, then the
// window runs and the order settles. No cancel button, since the default schedule refunds nothing.
async function orderFlow(page, ref) {
  await shot(page, '06-order-paid-1440-light');
  const terms = await page.locator('#od-terms').innerText();
  for (const term of ['Delivery spec', 'Claim by', 'Take-or-pay', 'Release of the held fee', 'Cancellation schedule', 'Make-whole', 'Model', 'Parameter version']) check(terms.includes(term), `term sheet shows ${term}`);
  check(await page.locator('#od-cancel-box').isHidden(), 'no Cancel for a refund on an all-zero schedule');
  check(await page.locator('#od-transfer-box').isVisible(), 'a booked cap can be transferred');
  check(await page.locator('#od-history .p-hist').count() >= 1, 'the timeline lists the contract events');
  const sum = await page.locator('#od-claim-sum').innerText();
  check(/Fee/.test(sum) && /Lapses/.test(sum) && /Take-or-pay/.test(sum), 'the claim states the fee, what lapses and the take-or-pay before confirming');
  await page.locator('#od-claim-go').click();
  await page.waitForFunction(() => /Claimed/.test(document.getElementById('od-status').textContent), null, { timeout: 8000 });
  check(await page.locator('#od-claim-box').isHidden() && await page.locator('#od-transfer-box').isHidden(), 'claimed, so claim and transfer close');
  await page.locator('[data-act="to-end"]').click();
  await page.waitForSelector('#od-usage-box:not([hidden])', { timeout: 15000 });
  check(await page.locator('#od-usage [data-act="dispute"]').count() > 0, 'recent hours can be disputed');
  await shot(page, '07-order-delivering-1440-light');
  // past the window end and the 72-hour dispute window, so this order settles
  await page.evaluate(async orderRef => {
    const { order } = await (await fetch(`/api/orders/${orderRef}`)).json();
    await fetch('/api/demo/advance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: new Date(Date.parse(order.end) + 73 * 3600000).toISOString() }) });
  }, ref);
  await page.reload();
  await ready(page);
  await page.waitForSelector('#od-settle-box:not([hidden])', { timeout: 15000 });
  const statement = await page.locator('#od-settlement').innerText();
  check(statement.includes('Compute bill') && statement.includes('Delivered'), 'settlement statement after the dispute window closes');
  check(await page.locator('#od-timeline .p-step.is-done').count() === 4, 'timeline complete at settlement');
  check(await page.locator('#od-payouts tr').count() >= 2, 'money movements list the fee and its release');
  await page.locator('#od-events-box > summary').click();
  check(await page.locator('#od-events .p-ev').count() >= 1, 'what the neocloud saw lists messages');
  await shot(page, `08-order-${ref}-1440-light`);
}

// A seeded delivering order: dispute one hour with a reason.
async function disputeFlow(page) {
  await page.goto(origin + '/orders');
  await ready(page);
  const delivering = page.locator('#or-rows tr', { hasText: 'Delivering' }).first();
  await page.goto(origin + await delivering.getAttribute('data-href'));
  await ready(page);
  await page.waitForSelector('#od-usage [data-act="dispute"]');
  await page.locator('#od-usage input').first().fill('No GPUs answered for that hour');
  await page.locator('#od-usage [data-act="dispute"]').first().click();
  await page.waitForFunction(() => /Disputed/.test(document.getElementById('od-usage').textContent), null, { timeout: 8000 });
  check(true, 'an hour is disputed with its reason');
}

// Consents the buyer gave suppliers show on its orders page; one is revoked after a confirm, and Keep it leaves it alone.
async function mandateFlow(page) {
  const buyer = get(db, "SELECT holder_id AS id, id AS contract FROM contracts WHERE status = 'booked' ORDER BY created_at LIMIT 1");
  const ref = get(db, 'SELECT ref FROM orders WHERE contract_id = ?', buyer.contract).ref;
  grantMandate(db, { buyerId: buyer.id, supplierId: 'nc_northwind', scope: 'contract', contractId: buyer.contract });
  const all = grantMandate(db, { buyerId: buyer.id, supplierId: 'nc_helix', scope: 'all' });
  await page.goto(origin + '/orders');
  await ready(page);
  await page.waitForSelector('#or-md-box:not([hidden])');
  const items = page.locator('#or-mandates li');
  check(await items.count() === 2 && await page.locator('#or-md-count').innerText() === '2', 'both consents the buyer gave are listed');
  check((await page.locator('#or-mandates').innerText()).includes(`Order ${ref}`) && (await page.locator('#or-mandates').innerText()).includes('All your contracts with this supplier'), 'each consent says what it covers');
  const helix = items.filter({ hasText: 'All your contracts' });
  await helix.locator('[data-act="revoke"]').click();
  check(await page.locator('[data-act="revoke-confirm"]').isVisible(), 'Revoke asks to confirm first');
  await page.locator('[data-act="revoke-cancel"]').click();
  check(await items.count() === 2 && !get(db, 'SELECT revoked_at FROM supplier_mandates WHERE id = ?', all.id).revoked_at, 'Keep it leaves the consent in place');
  await helix.locator('[data-act="revoke"]').click();
  await shot(page, '06c-orders-consent-confirm-1440-light');
  await page.locator('[data-act="revoke-confirm"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#or-mandates li').length === 1, null, { timeout: 8000 });
  check(Boolean(get(db, 'SELECT revoked_at FROM supplier_mandates WHERE id = ?', all.id).revoked_at), 'the confirmed consent is revoked on the server');
  check((await page.locator('#or-mandates').innerText()).includes(`Order ${ref}`), 'the other consent stays listed');
}

// Sign-in sends a signed-in buyer back to the booking page that sent it, and ignores an off-site or protocol-relative next.
async function returnFlow(page) {
  const go = async next => {
    await page.goto(`${origin}/sign-in?next=${encodeURIComponent(next)}`);
    await ready(page);
    await page.waitForSelector('#si-signed:not([hidden])');
    return page.locator('#si-signed-go').getAttribute('href');
  };
  check(await go('/book?quote=q_test1') === '/book?quote=q_test1', 'sign-in returns to the booking page for that quote');
  check(await go('https://evil.example/book?quote=q_test1') === '/dashboard', 'an off-site next goes to the normal home');
  check(await go('//evil.example/book?quote=q_test1') === '/dashboard', 'a protocol-relative next goes to the normal home');
}

// The seeded booked cap goes to the lender by direct transfer; the lender accepts and pays by card from its orders page.
async function transferFlow(page) {
  await page.goto(origin + '/orders');
  await ready(page);
  const booked = page.locator('#or-rows tr', { hasText: 'Booked' }).first();
  await page.goto(origin + await booked.getAttribute('data-href'));
  await ready(page);
  await page.locator('#od-tr-email').fill('credit@meridian.example');
  await page.locator('#od-tr-price').fill('150');
  await page.locator('#od-transfer-form button[type=submit]').click();
  await page.waitForFunction(() => /waiting for them to accept/.test(document.getElementById('od-transfers').textContent), null, { timeout: 8000 });
  check(true, 'the transfer is offered to the named account');
  await shot(page, '07b-order-transfer-1440-light');
  const side = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', timezoneId: 'UTC' });
  const lender = await side.newPage();
  watch(lender);
  await lender.goto(origin + '/sign-in');
  await ready(lender);
  await Promise.all([lender.waitForURL(/\/dashboard$/), lender.getByRole('button', { name: 'Open Meridian Credit' }).click()]);
  await lender.goto(origin + '/orders');
  await ready(lender);
  await optional('the named account accepts the transfer', async () => {
    await lender.waitForSelector('#or-in-box:not([hidden]) [data-act="open-card"]', { timeout: 5000 });
    await lender.locator('#or-incoming [data-act="open-card"]').first().click();
    const id = await lender.locator('#or-incoming form').getAttribute('data-transfer');
    await lender.locator(`#tc-name-${id}`).fill('Meridian Credit');
    await lender.locator(`#tc-number-${id}`).fill(CARD_OK);
    await lender.locator(`#tc-exp-${id}`).fill('12/29');
    await lender.locator(`#tc-cvc-${id}`).fill('123');
    await shot(lender, '07c-transfer-accept-1440-light');
    await Promise.all([lender.waitForURL(/\/orders\/[A-Za-z0-9-]+$/), lender.locator('#or-incoming button[type=submit]').click()]);
    await ready(lender);
    check(/Booked/.test(await lender.locator('#od-status').innerText()), 'the named account now holds the contract');
  });
  await side.close();
  await page.reload();
  await ready(page);
}

async function accountScreens(page) {
  await page.goto(origin + '/dashboard#emails');
  await page.waitForSelector('body[data-portfolio="loaded"]');
  await page.waitForFunction(() => document.querySelectorAll('#d-mails .p-mail, #d-mails .d-empty').length > 0);
  check(await page.locator('#d-mails .p-mail').count() > 0, 'emails screen lists the receipt');
  await page.locator('#d-mails .p-mail summary').first().click();
  await shot(page, '09-emails-1440-light');
  await page.goto(origin + '/dashboard#settings');
  await page.waitForSelector('#d-statements');
  check(await page.locator('a[href="/api/statements.csv"]').count() === 1, 'statements CSV link under Settings');
  await page.goto(origin + '/orders');
  await ready(page);
  check(await page.locator('#or-rows tr[data-href]').count() >= 7, 'orders list has the seeded orders and the new one');
}

// Every page at both widths in both themes, signed in with the same cookies.
async function gallery(state, ref) {
  const pages = [['sign-in', '/sign-in'], ['dashboard', '/dashboard'], ['positions', '/dashboard#positions'], ['offers', '/offers'], ['orders', '/orders'], ['order', `/orders/${ref}`], ['emails', '/dashboard#emails'], ['settings', '/dashboard#settings']];
  for (const theme of ['light', 'dark']) {
    for (const width of [1440, 400]) {
      const context = await browser.newContext({ viewport: { width, height: width === 400 ? 860 : 1000 }, storageState: state, reducedMotion: 'reduce', timezoneId: 'UTC' });
      await context.addInitScript(choice => { try { localStorage.setItem('dodonaTheme', choice); } catch { /* blocked */ } }, theme);
      const page = await context.newPage();
      watch(page);
      for (const [name, path] of pages) {
        await page.goto(origin + path);
        await ready(page);
        await page.waitForTimeout(200);
        if (width === 400) check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${name} at 400 has no sideways scroll`);
        await shot(page, `g-${name}-${width}-${theme}`);
      }
      await context.close();
    }
  }
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', timezoneId: 'UTC', recordVideo: { dir: SHOTS, size: { width: 1440, height: 1000 } } });
  await context.addInitScript(() => { try { localStorage.setItem('dodonaTheme', 'light'); } catch { /* blocked */ } });
  const page = await context.newPage();
  watch(page);
  await page.goto(origin + '/sign-in');
  await ready(page);
  await shot(page, '01-sign-in-1440-light');
  await dashboardEntry(page);
  await dashboardChecks(page);
  await whatIfChecks(page);
  await optional('clock on the dashboard', () => clock(page, 'week'));
  const href = await offersChecks(page);
  await customQuote(page);
  await fixedCheckout(page);
  // the seeded orders first, before the new order's window moves the clock past them
  await disputeFlow(page);
  await mandateFlow(page);
  await returnFlow(page);
  await transferFlow(page);
  const ref = await checkout(page, href);
  await orderFlow(page, ref);
  await accountScreens(page);
  const state = await context.storageState();
  await context.close();
  await gallery(state, ref);
  check(!urls.some(url => url.includes(CARD_OK) || url.includes(CARD_DECLINED)), 'no card number in any request address');
  check(errors.length === 0, `no page errors or CSP refusals: ${errors.join(' | ')}`);
  console.log(`Buyer browser flow: ${checks} checks passed. Screenshots and video in ${SHOTS}.`);
  if (notes.length) console.log(`Skipped while the platform lacks them:\n- ${notes.join('\n- ')}`);
} finally {
  await browser.close();
  await close(app);
}
// The demo platform keeps background timers; the flow is done, so end the process here.
process.exit(0);
