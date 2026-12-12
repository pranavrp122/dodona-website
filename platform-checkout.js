/** Platform checkout: quantity, the full breakdown (a cap's fee, or the deposit a fixed price takes now) and a test card form. The card goes only into the pay request body: never a URL, a log or storage. */
import { escapeHtml as esc, windowLabel, utcStamp } from '/dashboard-view.js';
import { api, startPage, toast, money, rate, kindPill, kindName, isLock, breakEven } from '/platform-shell.js';
import { ceilMicro } from '/lib/money.mjs';
import { FEE_RATES } from '/lib/booking/config.mjs';

const HOUR_MS = 3600000;
const PLATFORM_SHARE = FEE_RATES.take;
const DECLINES = {
  card_declined: 'The card was declined. Try 4242 4242 4242 4242 to see a successful payment.',
  insufficient_funds: 'The card was declined for insufficient funds. Try another test card.',
  invalid_card: 'That card number, expiry or CVC is not valid.',
};
const $ = id => document.getElementById(id);
const page = { offer: null, order: null };

const cents = v => Math.round(v * 100) / 100;

// Before the order exists the breakdown is estimated here from the offer's fee per GPU-hour, rounded as the engine
// rounds (up to the micro-dollar, then up to the cent for the card); afterwards it is the server's.
function estimate(offer, count) {
  const gpuHours = count * (Date.parse(offer.end) - Date.parse(offer.start)) / HOUR_MS;
  const lock = isLock(offer.kind);
  const premiumTotal = lock ? 0 : Math.ceil(ceilMicro(offer.premiumPerGpuHour * gpuHours) / 1e4) / 100;
  // a fixed price takes its deposit at booking instead of a fee
  const deposit = lock ? cents((offer.depositPerGpu ?? 0) * count) : 0;
  return {
    premiumPerGpuHour: lock ? 0 : offer.premiumPerGpuHour, premiumTotal, platformFee: cents(premiumTotal * PLATFORM_SHARE),
    payNow: lock ? deposit : premiumTotal, computeCostIfUsed: cents(offer.strike * gpuHours),
    breakEven: breakEven(offer.kind, offer.strike, offer.premiumPerGpuHour).value, gpuHours,
  };
}

const termsOf = () => page.order || page.offer;
const nothingToPay = () => breakdownOf().payNow === 0;
const breakdownOf = () => (page.order ? page.order.breakdown || page.order : estimate(page.offer, Number($('co-count').value) || page.offer.minGpus));

// A cap's fee split into the price cap and the capacity reservation, by the share its quote recorded.
function feeParts(share, total) {
  if (share == null) return [];
  const capPart = cents(total * share);
  return [['Price cap', money(capPart), '', 'is-sub'], ['Capacity reservation', money(cents(total - capPart)), '', 'is-sub']];
}

function lines() {
  const t = termsOf();
  const b = breakdownOf();
  const lock = isLock(t.kind);
  const be = breakEven(t.kind, t.strike, b.premiumPerGpuHour ?? t.premiumPerGpuHour);
  const used = lock ? 'Compute bill at the fixed price' : 'Compute bill if you claim and use every hour at the cap';
  return [
    ['Neocloud', t.neocloud?.name || 'Partner neocloud', t.region],
    ['Compute', `${Number(page.order?.count ?? $('co-count').value).toLocaleString('en-US')} × ${t.gpu}${t.config ? ` · ${t.config}` : ''}`],
    ['Window', windowLabel(t.start, t.end), `${utcStamp(t.start)} to ${utcStamp(t.end)}`],
    [lock ? 'Fixed price' : 'Cap', `${rate(t.strike)} per GPU-hour`, lock ? 'Both sides committed at booking' : "Each hour bills at the lower of the cap and the supplier's posted rate"],
    ['GPU-hours', Math.round(b.gpuHours).toLocaleString('en-US')],
    ...(lock ? [['Deposit', money(b.payNow), 'Held until delivery and credited against the compute bill']]
      : [['Fee', `${rate(b.premiumPerGpuHour)} × GPU-hours = ${money(b.premiumTotal)}`], ...feeParts(t.priceCapShare, b.premiumTotal),
        ['of which Dodona fee (15%)', money(b.platformFee), '', 'is-sub']]),
    [used, money(b.computeCostIfUsed), 'Not charged now'],
    ['Break-even', be.text],
    ['Pay now', b.payNow > 0 ? money(b.payNow) : 'Nothing', lock ? 'A fixed price takes its deposit now. The compute bill comes as the hours are delivered.' : 'The fee is non-refundable unless the contract schedule says otherwise', 'is-total'],
  ];
}

function renderSummary() {
  const t = termsOf();
  const rows = lines();
  $('co-kind').innerHTML = kindPill(t.kind);
  $('co-sum-sub').textContent = page.order ? `Order ${page.order.ref} · awaiting payment` : 'Estimate from the offer; confirmed when the order is placed.';
  $('co-lines').innerHTML = rows.map(([term, value, note, cls]) => `<div${cls ? ` class="${cls}"` : ''}><dt>${esc(term)}${note ? `<small>${esc(note)}</small>` : ''}</dt><dd>${esc(value)}</dd></div>`).join('');
  $('co-sum-foot').textContent = isLock(t.kind)
    ? 'A fixed price bills every delivered hour at the set price. Its deposit is taken now and held until delivery.'
    : 'Claim all or part of the GPUs by the claim-by date. Each claimed hour bills at the lower of the cap and the supplier’s posted rate. Whatever you do not claim lapses and its fee is kept.';
  renderPayment();
}

// With nothing to pay now, the card form gives way to a plain confirm button.
function renderPayment() {
  const free = nothingToPay();
  const lock = isLock(termsOf().kind);
  $('co-card').hidden = free;
  $('co-none').hidden = !free;
  $('co-pay-t').textContent = free ? '2 · Confirm' : '2 · Pay by card';
  $('co-pay-p').textContent = free ? 'Nothing is charged today.' : 'The card number is never stored; only the brand and last four digits are kept.';
  $('co-pay-fine').textContent = free
    ? 'The compute bill is paid through the escrow agent as the hours are delivered. Dodona never holds funds.'
    : lock ? 'Paid through the escrow agent and held until delivery. Dodona never holds funds.'
      : 'Paid through the escrow agent and held until delivery, then released to the supplier. Dodona never holds funds. The buyer pays one fee, and Dodona’s share comes out of what the supplier receives.';
  $('co-pay-lbl').textContent = free ? 'Confirm order' : `Pay ${money(breakdownOf().payNow)}${lock ? ' deposit' : ''}`;
}

function renderQuantity() {
  const input = $('co-count');
  if (page.order) {
    input.value = page.order.count;
    input.disabled = true;
    $('co-qty-note').textContent = 'Fixed once the order is placed. To change it, start again from the offer.';
    $('co-count-hint').textContent = '';
    return;
  }
  const o = page.offer;
  const max = Math.min(o.maxGpus, o.availableGpus);
  input.min = o.minGpus;
  input.max = max;
  if (!input.value) input.value = o.minGpus;
  $('co-count-hint').textContent = `Between ${o.minGpus} and ${max} GPUs (${o.availableGpus} available).`;
}

/* ---------- card ---------- */
function readCard() {
  const number = $('co-number').value.replace(/[\s-]/g, '');
  const exp = $('co-exp').value.trim().match(/^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/);
  const cvc = $('co-cvc').value.trim();
  const name = $('co-name').value.trim();
  if (!name) return { error: ['co-name', 'Enter the name on the card.'] };
  if (!/^\d{12,19}$/.test(number)) return { error: ['co-number', 'Enter the card number, 12 to 19 digits.'] };
  if (!exp || Number(exp[1]) < 1 || Number(exp[1]) > 12) return { error: ['co-exp', 'Enter the expiry as MM/YY.'] };
  if (!/^\d{3,4}$/.test(cvc)) return { error: ['co-cvc', 'Enter the 3 or 4 digit CVC.'] };
  const year = exp[2].length === 2 ? 2000 + Number(exp[2]) : Number(exp[2]);
  return { card: { number, expMonth: Number(exp[1]), expYear: year, cvc, name } };
}

function showError(message, field) {
  $('co-err').textContent = message || '';
  $('co-form').querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  if (field) { $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
}

function validCount() {
  if (page.order) return true;
  const count = Number($('co-count').value);
  const max = Math.min(page.offer.maxGpus, page.offer.availableGpus);
  if (Number.isInteger(count) && count >= page.offer.minGpus && count <= max) return true;
  showError(`Choose between ${page.offer.minGpus} and ${max} GPUs.`);
  $('co-count').setAttribute('aria-invalid', 'true');
  $('co-count').focus();
  return false;
}

async function ensureOrder() {
  if (page.order) return page.order;
  const { order } = await api('/api/orders', { method: 'POST', body: { offerId: page.offer.id, count: Number($('co-count').value) } });
  page.order = order;
  // The order reference (never the card) goes in the address so a reload continues this order.
  history.replaceState(null, '', `/checkout?order=${encodeURIComponent(order.ref)}`);
  renderQuantity();
  renderSummary();
  return order;
}

async function pay(event) {
  event.preventDefault();
  $('co-count').removeAttribute('aria-invalid');
  if (!validCount()) return;
  const free = nothingToPay();
  const read = free ? { card: null } : readCard();
  if (read.error) { showError(read.error[1], read.error[0]); return; }
  showError('');
  const button = $('co-pay');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    const order = await ensureOrder();
    await api(`/api/orders/${encodeURIComponent(order.ref)}/pay`, { method: 'POST', body: free ? {} : { card: read.card } });
    $('co-number').value = '';
    $('co-cvc').value = '';
    location.assign(`/orders/${encodeURIComponent(order.ref)}`);
  } catch (error) {
    $('co-cvc').value = '';
    showError(DECLINES[error.code] || error.message, error.code === 'invalid_card' ? 'co-number' : null);
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

async function load() {
  const params = new URLSearchParams(location.search);
  const ref = params.get('order');
  const offerId = params.get('offer');
  try {
    if (ref) {
      const { order } = await api(`/api/orders/${encodeURIComponent(ref)}`);
      if (order.status !== 'pending_payment') { location.replace(`/orders/${encodeURIComponent(order.ref)}`); return; }
      page.order = order;
    } else if (offerId) {
      page.offer = (await api(`/api/offers/${encodeURIComponent(offerId)}`)).offer;
      if (page.offer.bookable === false) {
        $('co-load-err').innerHTML = 'A price floor is indicative only and cannot be booked yet.&nbsp;<a href="/rfq">Send a quote request</a>';
        return;
      }
    } else {
      $('co-load-err').textContent = 'Pick an offer first.';
      return;
    }
  } catch (error) {
    $('co-load-err').textContent = error.status === 404 ? 'That offer or order was not found. Pick one from the offers board.' : error.message;
    return;
  }
  const t = termsOf();
  $('co-title').textContent = `${kindName(t.kind)} · ${t.gpu} · ${windowLabel(t.start, t.end)}`;
  const how = nothingToPay() ? 'Review the terms, pick the quantity and confirm. Nothing is charged today.'
    : isLock(t.kind) ? 'Review the terms, pick the quantity and pay the deposit by card. A fixed price takes its deposit now.' : 'Review the terms, pick the quantity and pay the fee by card.';
  $('co-sub').textContent = `${t.neocloud?.name || 'Partner neocloud'} · ${t.region}. ${how}`;
  $('co-body').hidden = false;
  renderQuantity();
  renderSummary();
}

let started = false;
startPage(async () => {
  if (started) return;
  started = true;
  $('co-count').addEventListener('input', () => { if (!page.order) renderSummary(); });
  $('co-form').addEventListener('submit', pay);
  await load();
}).catch(error => toast(error.message));
