import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { createApp } from '../server.mjs';
import { listen, close } from './fixture.mjs';

const require = createRequire(import.meta.url);
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), headless: true, args: ['--no-sandbox'] });
const app = createApp({ store: null });
const origin = await listen(app);
let checks = 0;
const check = (condition, label) => { assert.ok(condition, label); checks++; };
const errors = [];
const writes = [];
const audits = [];
const watch = page => {
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && /Content Security Policy|Refused to/.test(message.text())) errors.push(message.text()); });
  page.on('request', request => {
    if (['GET', 'HEAD'].includes(request.method())) return;
    if (request.url().endsWith('/api/audit/events')) audits.push(JSON.parse(request.postData()));
    else writes.push(request.url());
  });
};
const ready = page => page.waitForFunction(() => document.getElementById('co-q-total').textContent.startsWith('$'));
const money = async (page, id) => Number((await page.locator('#' + id).innerText()).replace(/[$,]/g, ''));
const cents = (a, b) => Math.abs(a - b) < 0.005;
const dialogOpen = page => page.waitForFunction(() => document.getElementById('co-dialog').open);
const setDate = async (page, id, value) => { await page.locator('#' + id).fill(value); await page.locator('#' + id).dispatchEvent('change'); };
const plusDays = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
const prices = JSON.parse(await readFile(new URL('../data/ornn-index.json', import.meta.url), 'utf8'));
// the stand-in supplier's sample posted rate for a GPU in US East, which every quote is priced on
const samples = JSON.parse(await readFile(new URL('../data/sample-posted-rates.json', import.meta.url), 'utf8'));
const posted = gpu => samples.rates.find(r => r.gpu_model === gpu && r.region === 'US East').rate_usd;
const noIndex = 'The index history shows when the live site answers. Quotes do not use it.';
const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, reducedMotion: 'reduce', timezoneId: 'UTC' });
const page = await context.newPage();
watch(page);
try {
  await mkdir(new URL('../artifacts/', import.meta.url), { recursive: true });
  await page.goto(origin + '/#paper-order');
  await ready(page);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  check((await page.locator('#co-q-source').innerText()).includes('on the supplier’s posted rate') && await page.locator('#co-asof').innerText() === noIndex, 'prices are labelled as the supplier’s posted rate, and no index history shows while its display is off');

  // Default quote: 8 GPUs for one week from the next Monday 09:00 in the viewer's zone.
  check(await page.locator('#co-tz').inputValue() === 'UTC', 'time zone defaults to the viewer zone');
  check(await page.locator('#co-qty').inputValue() === '8', 'default quantity is one node');
  check(await page.locator('#co-dur').innerText() === '168 h', 'default window is one week');
  check(await page.locator('#co-q-hours').innerText() === '1,344', 'GPU-hours multiply GPUs by window hours');
  const price = Number((await page.locator('#co-q-price').innerText()).match(/[\d.]+/)[0]);
  check(await page.locator('#co-q-price-l').innerText() === 'Cap price' && await page.locator('#co-q-total-l').innerText() === 'All-in, at most', 'the calculator prices a cap by default');
  check((await page.locator('#co-q-source').innerText()).includes('pricing v1'), 'quote is labelled as priced by the engine');
  check(price === posted('H100'), 'the default cap is the supplier’s posted rate');
  const fee = await money(page, 'co-q-fee'), upfront = await money(page, 'co-q-upfront'), compute = await money(page, 'co-q-compute');
  check(fee > 0 && cents(upfront, fee), 'the cap fee is what you pay now');
  check(Math.abs(await money(page, 'co-q-capfee') + await money(page, 'co-q-reserve') - fee) <= 0.011, 'price cap and capacity reservation add up to the fee');
  check((await page.locator('#co-q-warn').innerText()).includes('not yet calibrated'), 'the placeholder warning is shown in plain words');
  check(await page.locator('[data-claim]').count() === 4 && await page.locator('[data-claim="3"]').getAttribute('aria-pressed') === 'true', 'claim-by presets with 3 days before selected');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-claim] small')].every(s => s.textContent.startsWith('$') || s.textContent === 'passed'));
  check(await page.locator('[data-claim]').evaluateAll(chips => chips.every(chip => chip.disabled === (chip.querySelector('small').textContent === 'passed'))), 'presets already past are disabled');
  check(cents(Number((await page.locator('[data-claim="3"] small').innerText()).replace(/[$,]/g, '')), fee), 'the selected preset shows the quoted fee');
  // a window three weeks out leaves every preset open
  const defaultStart = await page.locator('#co-start-d').inputValue();
  await setDate(page, 'co-start-d', plusDays(await page.evaluate(() => new Date().toISOString().slice(0, 10)), 21));
  await page.waitForFunction(() => [...document.querySelectorAll('[data-claim] small')].every(s => s.textContent.startsWith('$')));
  const claimFee = async d => Number((await page.locator(`[data-claim="${d}"] small`).innerText()).replace(/[$,]/g, ''));
  check(await claimFee(14) < await claimFee(7) && await claimFee(7) < await claimFee(3) && await claimFee(3) < await claimFee(1), 'each claim-by preset shows its fee, lower when earlier');
  await page.locator('[data-claim="7"]').click();
  await page.waitForFunction(() => document.getElementById('co-q-fee').textContent === document.querySelector('[data-claim="7"] small').textContent);
  check(await page.locator('[data-claim="7"]').getAttribute('aria-pressed') === 'true', 'a claim-by preset can be chosen');
  await page.locator('[data-claim="3"]').click();
  await setDate(page, 'co-start-d', defaultStart);
  await ready(page);
  check(cents(compute, price * 1344), 'cost if used is the cap price times GPU-hours');
  check(cents(await money(page, 'co-q-total'), upfront + compute), 'all-in adds pay now and cost if used');
  check(await page.locator('#co-q-be-row').isVisible(), 'a cap shows its break-even line');
  check(await page.locator('[data-kind]').count() === 0, 'there is no fixed-price option');
  check(await page.locator('#co-fee-tag').innerText() === 'model · v1' && await page.locator('#co-price-tag').isHidden(), 'the fee carries its model tag, and no index source tag shows without index history');
  check((await page.locator('#co-win-local').innerText()).includes('Mon') && (await page.locator('#co-win-utc').innerText()).startsWith('UTC '), 'window shows local time and UTC');
  check(await page.locator('.co-timeline li').count() === 4 && !(await page.locator('#co-t-claim').innerText()).includes('—'), 'key-dates timeline is filled in');
  check(await page.locator('#co-buy').isEnabled(), 'valid quote can be bought');

  // GPU tabs, chart, and quantity.
  check(await page.locator('.co-tab').count() === 4, 'one tab per GPU a supplier posts a rate for');
  check((await page.locator('.co-tab[data-gpu="H100"] .co-tab-price').innerText()).startsWith('$' + posted('H100')), 'tabs show the supplier’s posted rate');
  check(await page.locator('.co-tab svg path').evaluateAll(paths => paths.every(path => !path.getAttribute('d'))), 'no tab draws a sparkline while the index display is off');
  check(await page.locator('#co-svg path').count() === 0 && await page.locator('#co-s-high').innerText() === '—', 'the chart and its tiles stay empty while the index display is off');
  await page.locator('.co-tab[data-gpu="H200"]').click();
  check(await page.locator('#co-quote-title').innerText() === 'H200 · Price cap' && (await page.locator('#co-chart-title').innerText()).startsWith('H200'), 'tab switches the quote and chart');
  check(await page.locator('.co-tab[data-gpu="H200"]').getAttribute('aria-pressed') === 'true', 'selected tab is pressed');
  await page.locator('#co-qty').selectOption('1');
  check(await page.locator('#co-q-hours').innerText() === '168', 'quantity updates GPU-hours');
  check(await page.locator('#co-qty option').count() === 10, 'quantity offers 1 to 256 GPUs in powers of two and a larger-block option');
  await page.locator('#co-qty').selectOption('rfq');
  check(await page.locator('#co-rfq a[href="/rfq"]').isVisible() && await page.locator('#co-buy').isDisabled(), 'more than 256 GPUs links to a quote request');
  await page.locator('#co-qty').selectOption('1');

  // Presets.
  await page.locator('[data-preset="1"]').click();
  check(await page.locator('#co-dur').innerText() === '24 h', '1 day preset');
  await page.locator('[data-preset="14"]').click();
  check(await page.locator('#co-dur').innerText() === '336 h', '2 weeks preset');
  await page.locator('[data-preset="m1"]').click();
  check(await page.locator('[data-preset="m1"]').getAttribute('aria-pressed') === 'true', '1 month preset is pressed');
  await page.locator('[data-preset="7"]').click();

  // Cap price.
  check(await page.locator('#co-strike [data-strike]').count() === 3 && await page.locator('[data-strike="1"]').getAttribute('aria-pressed') === 'true', 'strike chips show with today\'s price selected');
  await ready(page);
  const atm = Number(await page.locator('#co-strike-in').inputValue());
  check(atm === posted('H200'), 'the first chip is the supplier’s posted rate');
  const atmFee = await money(page, 'co-q-fee');
  await page.locator('[data-strike="1.2"]').click();
  await ready(page);
  const otm = Number(await page.locator('#co-strike-in').inputValue());
  check(cents(otm, Math.round(atm * 1.2 * 100) / 100), '+20% chip raises the strike by a fifth');
  check(await money(page, 'co-q-fee') < atmFee, 'a higher cap costs less');
  const be = Number((await page.locator('#co-q-be').innerText()).match(/[\d.]+/)[0]);
  check(cents(be, otm + Number((await page.locator('#co-q-per').innerText()).match(/[\d.]+/)[0])), 'pays-off-above is the cap plus the fee per GPU-hour');
  check(Math.abs(await money(page, 'co-q-platform') - await money(page, 'co-q-fee') * 0.15) <= 0.01, 'Dodona fee is 15% of the fee');
  await page.locator('#co-strike-in').fill('0');
  check(await page.locator('#co-strike-err').isVisible() && await page.locator('#co-buy').isDisabled(), 'a zero cap price is rejected');
  await page.locator('#co-strike-in').fill('3.33');
  await ready(page);
  check((await page.locator('#co-q-price').innerText()).startsWith('$3.33') && await page.locator('[data-strike="1"]').getAttribute('aria-pressed') === 'false', 'a typed cap price is used');
  await page.locator('.co-how summary').click();
  check(/^capstrip-ou-jump-v1 · priced in [\d.]+ ms$/.test(await page.locator('#co-h-method').innerText()), 'disclosure names the model and the server compute time');
  check(/defaults:.* · placeholder defaults, uncalibrated$/.test(await page.locator('#co-h-params').innerText()), 'disclosure shows the parameter version and its source');
  check((await page.locator('#co-h-rate').innerText()).includes('posted') && (await page.locator('#co-h-claim').innerText()).startsWith('3 days before'), 'disclosure shows the rate’s as-of time and the claim-by lead');
  check(!(await page.locator('#paper-order').innerText()).includes('Index as of'), 'no index as-of line in the calculator');
  await page.locator('[data-strike="1"]').click();

  // Validation.
  const start = await page.locator('#co-start-d').inputValue();
  const today = await page.evaluate(() => new Date().toISOString().slice(0, 10));
  await setDate(page, 'co-start-d', today);
  check((await page.locator('#co-error').innerText()).includes('24 hours') && await page.locator('#co-buy').isDisabled(), 'start too soon to claim is rejected');
  check(await page.locator('#co-start-d').getAttribute('aria-invalid') === 'true', 'invalid start is marked');
  await setDate(page, 'co-start-d', plusDays(today, 130));
  check((await page.locator('#co-error').innerText()).includes('120 days'), 'start beyond 120 days is rejected');
  await setDate(page, 'co-start-d', start);
  await setDate(page, 'co-end-d', plusDays(start, -1));
  check((await page.locator('#co-error').innerText()).includes('after the start') && await page.locator('#co-end-d').getAttribute('aria-invalid') === 'true', 'end before start is rejected');
  await setDate(page, 'co-end-d', plusDays(start, 32));
  check((await page.locator('#co-error').innerText()).includes('31 days'), 'window over 31 days is rejected');
  check(await page.locator('#co-q-total').innerText() === '—', 'invalid window shows no total');
  await page.locator('[data-preset="7"]').click();
  check(await page.locator('#co-error').isHidden() && await page.locator('#co-buy').isEnabled(), 'a preset repairs the window');

  // Time zone changes the real start time.
  await page.locator('#co-tz').selectOption('America/New_York');
  check(/1[34]:00/.test(await page.locator('#co-win-utc').innerText()) && /E[DS]T/.test(await page.locator('#co-win-local').innerText()), 'time zone applies to the window');
  await page.locator('#co-tz').selectOption('UTC');

  // Review, consent, receipt.
  await ready(page);
  const reviewedUpfront = await page.locator('#co-q-upfront').innerText();
  await page.locator('#co-buy').click();
  await dialogOpen(page);
  check(await page.locator('#co-review').isVisible(), 'Buy opens the review');
  check((await page.locator('#co-review-list').innerText()).includes(reviewedUpfront), 'review shows the quoted pay-now amount');
  check(await page.locator('#co-confirm').isDisabled(), 'confirm needs consent');
  await page.locator('#co-back').click();
  check(!(await page.locator('#co-dialog').evaluate(dialog => dialog.open)), 'Back closes the review');
  await page.locator('#co-buy').click();
  await dialogOpen(page);
  await page.locator('#co-consent').check();
  await page.locator('#co-confirm').click();
  check(await page.locator('#co-receipt').isVisible() && await page.locator('#co-review').isHidden(), 'confirmation shows the receipt');
  check(/^DOD-[A-Z2-9]{6}$/.test(await page.locator('#co-ref').innerText()), 'receipt has a DOD reference');
  check(await page.locator('#co-r-title').evaluate(element => element === document.activeElement), 'receipt heading receives focus');
  check((await page.locator('#co-receipt-list').innerText()).includes('Claim by'), 'receipt lists the claim deadline');
  await page.screenshot({ path: 'artifacts/checkout-receipt.png' });
  check(writes.length === 0, 'calculator sends no server writes besides the audit event');
  check(audits.length === 1 && audits[0].kind === 'booking_created' && audits[0].ref === await page.locator('#co-ref').innerText() && /^Booking · H200 × 1 · .+ · call \$\d+\.\d\d · fee \$\d+\.\d\d\/h$/.test(audits[0].summary) && !/@/.test(audits[0].summary), 'receipt fires one booking audit event without personal data');
  const bookings = await page.evaluate(() => JSON.parse(sessionStorage.getItem('dodonaDemoBookings') || '[]'));
  check(bookings.length === 1 && bookings[0].ref === await page.locator('#co-ref').innerText() && bookings[0].type === 'call' && bookings[0].gpu === 'H200' && bookings[0].count === 1 && bookings[0].region === 'US East', 'receipt appends the booking to the demo session');
  check(await page.evaluate(() => localStorage.length === 0), 'calculator uses no local storage');
  check(await page.locator('#co-dash').getAttribute('href') === '/dashboard', 'receipt links to the dashboard');
  await page.locator('#co-again').click();
  check(!(await page.locator('#co-dialog').evaluate(dialog => dialog.open)) && await page.locator('#co-qty').inputValue() === '8', 'Start another resets the form');
  check(await page.locator('[data-strike="1"]').getAttribute('aria-pressed') === 'true' && await page.locator('#co-dur').innerText() === '168 h', 'reset restores the default cap and one week');

  // Layout.
  for (const width of [320, 390, 400, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `calculator fits ${width}px`);
  }
  // Hide the sticky nav through the DOM; a screenshot style tag would trip the page CSP.
  await page.evaluate(() => { for (const element of document.querySelectorAll('.nav,.skip-link')) element.style.visibility = 'hidden'; });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.locator('#paper-order').screenshot({ path: 'artifacts/checkout-desktop.png' });
  await page.setViewportSize({ width: 400, height: 844 });
  await page.locator('#paper-order').screenshot({ path: 'artifacts/checkout-mobile.png' });

  // Index history: shown for context only while its display is licensed and /api/prices answers, never used to price.
  const live = { ...prices, H100: [...prices.H100.slice(0, -1), [prices.H100.at(-1)[0], 3.21]] };
  const sourced = async (handler, wait, licensed = true) => {
    const other = await context.newPage();
    watch(other);
    await other.route('**/api/market', route => route.fulfill({ json: { indexLicensed: licensed } }));
    await other.route('**/api/prices', handler);
    await other.goto(origin + '/#paper-order');
    await ready(other);
    if (wait) await other.waitForTimeout(wait);
    else await other.waitForLoadState('networkidle');
    const result = { asOf: await other.locator('#co-asof').innerText(), h100: await other.locator('.co-tab[data-gpu="H100"] .co-tab-price').innerText(), cap: (await other.locator('#co-svg').textContent()).includes('Cap $') };
    await other.close();
    return result;
  };
  let asked = false;
  const unlicensed = await sourced(route => { asked = true; return route.fulfill({ json: { asOf: '2026-10-17', live: true, data: live } }); }, 0, false);
  check(!asked && unlicensed.asOf === noIndex, 'without a licence for the index display the page never asks for the index history');
  const liveResult = await sourced(route => route.fulfill({ json: { asOf: '2026-10-17', source: 'ornn', live: true, data: live } }));
  const rateTab = '$' + posted('H100');
  check(liveResult.asOf.endsWith('· live.') && liveResult.h100.startsWith(rateTab) && liveResult.cap, 'live index history shows with the cap marked, and the tab keeps the supplier’s rate');
  const missing = await sourced(route => route.fulfill({ status: 404, json: { message: 'Not found.' } }));
  check(missing.asOf === noIndex && missing.h100.startsWith(rateTab), 'a missing index endpoint leaves the chart empty and quotes unchanged');
  const partial = await sourced(route => route.fulfill({ json: { asOf: '2026-10-17', live: true, data: { H100: live.H100, H200: [] } } }));
  check(partial.asOf === noIndex, 'incomplete index data is ignored');
  const slow = await sourced(async route => { await new Promise(done => setTimeout(done, 4000)); await route.fulfill({ json: { asOf: '2026-10-17', live: true, data: live } }).catch(() => {}); }, 4500);
  check(slow.asOf === noIndex, 'index history slower than 3 seconds is skipped');

  // Accessibility of the default quote and the receipt.
  const auditContext = await browser.newContext({ bypassCSP: true, viewport: { width: 400, height: 844 }, timezoneId: 'UTC' });
  const audit = await auditContext.newPage();
  await audit.goto(origin);
  await ready(audit);
  await audit.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
  const accessible = async label => {
    const result = await audit.evaluate(() => axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }));
    check(result.violations.length === 0, label + ': ' + JSON.stringify(result.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))));
  };
  await accessible('calculator accessibility');
  await audit.locator('#co-buy').click();
  await dialogOpen(audit);
  await audit.locator('#co-consent').check();
  await audit.locator('#co-confirm').click();
  await accessible('receipt accessibility');
  await auditContext.close();

  // The standalone preview inlines the same script and engine, and prices offline on the sample posted rate.
  const offlineContext = await browser.newContext({ offline: true, viewport: { width: 400, height: 844 } });
  const offline = await offlineContext.newPage();
  watch(offline);
  await offline.setContent(await readFile(new URL('../artifacts/dodona-preview.html', import.meta.url), 'utf8'));
  await ready(offline);
  check((await offline.locator('#co-q-source').innerText()).startsWith('Indicative price'), 'standalone preview labels the local quote as indicative');
  check(Number((await offline.locator('#co-q-price').innerText()).match(/[\d.]+/)[0]) === posted('H100') && await money(offline, 'co-q-fee') > 0, 'the preview prices on the sample posted rate with the engine');
  check((await offline.locator('#co-h-method').textContent()) === 'capstrip-ou-jump-v1', 'the preview names the same model');
  await offline.locator('#co-buy').click();
  await dialogOpen(offline);
  await offline.locator('#co-consent').check();
  await offline.locator('#co-confirm').click();
  check(/^DOD-/.test(await offline.locator('#co-ref').innerText()), 'standalone preview completes a booking offline');
  check(await offline.locator('#co-asof').innerText() === noIndex, 'standalone preview embeds no index');
  check(await offline.locator('#submit-button').isDisabled(), 'offline preview does not enable real signups');
  await offlineContext.close();

  check(errors.length === 0, 'no JavaScript errors or CSP violations: ' + errors.join('; '));
  console.log(JSON.stringify({ checkoutChecksPassed: checks, serverWrites: writes.length, offlineBookings: true, storage: 'sessionStorage demo bookings only; no payments or capacity holds' }, null, 2));
} finally { await context.close(); await browser.close(); await close(app); }
