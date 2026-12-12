/** Order detail: status timeline from the contract's transitions, term sheet, claim, transfer, cancellation, hourly availability with disputes, settlement statement, money movements, emails and the supplier's messages. */
import { escapeHtml as esc, icon, windowLabel, utcStamp } from '/dashboard-view.js';
import {
  api, startPage, toast, money, rate, fmtDate, kindPill, kindName, statusPill, statusName,
  isLock, emailItems, eventItems, payoutRows, eventText, eventName,
} from '/platform-shell.js';
import { FEE_RATES, LIFECYCLE_PARAMS } from '/lib/booking/config.mjs';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const ARM_MS = 4000;
const USAGE_SHOWN = 24;
const DISPUTE_MS = LIFECYCLE_PARAMS.dispute_window_hours.value * HOUR_MS;
const CAP_STEPS = [['booked', 'lock', 'Booked'], ['claimed', 'check', 'Claimed'], ['delivering', 'circle-play', 'Delivering'], ['settled', 'flag', 'Settled']];
const FIXED_STEPS = [['booked', 'lock', 'Booked'], ['delivering', 'circle-play', 'Delivering'], ['settled', 'flag', 'Settled']];
const RUNNING = ['booked', 'claimed', 'delivering', 'delivery_failed'];
const IN_DELIVERY = ['delivering', 'delivery_failed'];
const $ = id => document.getElementById(id);
const ref = decodeURIComponent(location.pathname.split('/').pop() || '');
let detail = null;
let account = null;
let busy = false;
let armedAt = 0;
let showAllUsage = false;

const lineRows = rows => rows.map(([term, value, note, cls, ddCls]) => `<div${cls ? ` class="${cls}"` : ''}><dt>${esc(term)}${note ? `<small>${esc(note)}</small>` : ''}</dt><dd${ddCls ? ` class="${ddCls}"` : ''}>${esc(value)}</dd></div>`).join('');
const usd = micro => money(micro == null ? null : micro / 1e6);
const gpuHours = n => `${Math.round(n).toLocaleString('en-US')} GPU-hours`;
const nowMs = () => Date.parse(account?.demoNow || new Date().toISOString());
const windowHours = c => (Date.parse(c.windowEnd) - Date.parse(c.windowStart)) / HOUR_MS;
const beforeClaimBy = c => Boolean(c?.claimBy) && nowMs() < Date.parse(c.claimBy);
const billingRule = c => (c.referenceType === 'fixed_strike' ? 'each claimed hour billed at the cap' : "each hour billed at the lower of the cap and the supplier's posted rate");

/* ---------- status ---------- */
function timeline(order) {
  const steps = order.kind === 'lock' ? FIXED_STEPS : CAP_STEPS;
  const status = order.status === 'delivery_failed' ? 'delivering' : order.status;
  const at = steps.findIndex(([s]) => s === status);
  $('od-timeline').classList.toggle('is-short', steps.length < CAP_STEPS.length);
  $('od-timeline').innerHTML = steps.map(([s, iconName, label], i) => {
    const cls = at < 0 ? '' : i < at || order.status === 'settled' ? 'is-done' : i === at ? 'is-now' : '';
    return `<li class="p-step ${cls}"${i === at ? ' aria-current="step"' : ''}><span class="p-dot">${icon(cls === 'is-done' ? 'check' : iconName)}</span><b>${esc(label)}</b></li>`;
  }).join('');
  $('od-status').innerHTML = statusPill(order.status);
  const pay = `/checkout?order=${encodeURIComponent(order.ref)}`;
  const exits = {
    pending_payment: `<p class="p-err p-exit">Awaiting payment. Nothing is booked until it is paid.&nbsp;<a href="${pay}">Pay now</a></p>`,
    expired: `<p class="p-err p-exit">${esc(order.statusReason || 'The quote expired before payment. Order again for a fresh quote.')}</p>`,
    lapsed: '<p class="p-err p-exit">Nothing was claimed by the claim-by date, so the contract lapsed. The capacity was released and the fee was kept.</p>',
    cancelled: '<p class="p-err p-exit">Cancelled. The capacity was released and any scheduled refund was paid back.</p>',
    delivery_failed: '<p class="p-err p-exit">The supplier could not deliver every claimed hour. You get the fee back pro rata for the undelivered hours, plus make-whole, at settlement.</p>',
    transferred: '<p class="p-err p-exit">Transferred. The account you named accepted and now holds the contract on the same terms.</p>',
  };
  $('od-exit').innerHTML = exits[order.status] || '';
  const c = order.contract;
  $('od-tl-note').textContent = order.status === 'booked' && c?.claimBy ? `Claim by ${utcStamp(c.claimBy)}.` : `Currently ${statusName(order.status).toLowerCase()}.`;
  $('od-history').innerHTML = (detail.events || []).map(e => `<li class="p-hist"><b>${esc(eventName(e.type))}</b><small>${esc(utcStamp(e.at))}</small></li>`).join('');
}

/* ---------- term sheet ---------- */
function scheduleText(c) {
  if (!c.refundable) return 'None. The fee is non-refundable';
  return c.cancellationSchedule.map(r => `${Math.round(r.refund_fraction * 100)}% from ${r.min_days_before_claim_by} days before claim-by`).join(', ');
}

function contractRows(order, c) {
  const lock = c.kind === 'fixed';
  return [
    ['Supplier', order.neocloud?.name || 'Partner neocloud', c.region],
    ['Delivery spec', `${c.gpus} × ${c.gpuModel}${order.config ? ` · ${order.config}` : ''}`, `${c.gpusPerNode} GPUs per node · minimum availability ${Math.round(c.minAvailability * 1000) / 10}%`],
    ['Window', windowLabel(c.windowStart, c.windowEnd), `${utcStamp(c.windowStart)} to ${utcStamp(c.windowEnd)} · ${gpuHours(c.quantityGpuHours)}`],
    ...(lock ? [['Fixed price', `${rate(c.fixedRate)} per GPU-hour`, 'Every delivered hour, both sides committed at booking']]
      : [['Cap', `${rate(c.capRate)} per GPU-hour`, c.referenceType === 'fixed_strike' ? 'A claimed hour is billed at the cap' : "Each hour billed at the lower of the cap and the supplier's posted rate"]]),
    ...(lock ? [] : [['Claim by', fmtDate(c.claimBy), `${utcStamp(c.claimBy)} · in steps of ${c.claimIncrementGpus} GPU${c.claimIncrementGpus === 1 ? '' : 's'}`]]),
    ...(c.claimedGpus ? [['Claimed', `${c.claimedGpus} of ${c.gpus} GPUs`]] : []),
    ['Take-or-pay', lock ? `All ${c.gpus} GPUs for the whole window` : 'The claimed GPUs, for the whole window', 'Billed for every hour the GPUs are available, whether or not you run jobs'],
    ...(lock ? [['Deposit', money(c.deposit), 'Held until delivery, credited against the compute bill']]
      : [['Fee', money(c.feeTotal), 'Held until delivery, part advanced to the supplier at booking'], ['of which Dodona fee (15%)', money(c.platformFee), 'Paid only when the contract closes', 'is-sub']]),
    ['Release of the held fee', lock ? 'Credited against invoices at settlement' : `${Math.round(c.advanceFraction * 100)}% advanced at booking, the rest at settlement, lapse or cancellation`],
    ['Cancellation schedule', scheduleText(c)],
    ['Make-whole', `Up to ${c.makeWhole.rateCapMultiple}× the ${lock ? 'fixed price' : 'cap'} per undelivered hour`, 'Plus the fee back pro rata if the supplier fails to deliver'],
    ['Model', c.modelId],
    ['Parameter version', c.paramsVersion],
  ];
}

function terms(order) {
  const b = order.breakdown || order;
  const c = order.contract;
  $('od-kind').innerHTML = kindPill(order.kind);
  $('od-terms-note').textContent = order.paidAt || order.createdAt ? `Placed ${fmtDate(order.paidAt || order.createdAt)}` : '';
  const paid = ['pending_payment', 'expired'].includes(order.status) ? 'Not yet' : money(b.payNow);
  const rows = c ? contractRows(order, c) : [
    ['Supplier', order.neocloud?.name || 'Partner neocloud', order.region],
    ['Compute', `${Number(order.count).toLocaleString('en-US')} × ${order.gpu}${order.config ? ` · ${order.config}` : ''}`],
    ['Window', windowLabel(order.start, order.end), `${utcStamp(order.start)} to ${utcStamp(order.end)}`],
    [isLock(order.kind) ? 'Fixed price' : 'Cap', `${rate(order.strike)} per GPU-hour`],
    ['GPU-hours', Math.round(b.gpuHours ?? 0).toLocaleString('en-US')],
  ];
  $('od-terms').innerHTML = lineRows([
    ...rows,
    ...(order.payment?.method === 'card' ? [['Paid with', `${order.payment.brand} ending ${order.payment.last4}`]] : []),
    [isLock(order.kind) ? 'Deposit paid' : 'Fee paid', paid, '', 'is-total'],
  ]);
}

/* ---------- claim ---------- */
const validClaim = (c, gpus) => Number.isInteger(gpus) && gpus >= c.claimIncrementGpus && gpus <= c.gpus && gpus % c.claimIncrementGpus === 0;

function claimFigures(c, gpus) {
  const hours = windowHours(c);
  const lapse = c.gpus - gpus;
  return [
    ['Fee', `${money(c.feeTotal)} already paid`, 'Paid at booking whatever you claim'],
    ['Lapses', lapse ? `${lapse} GPU${lapse === 1 ? '' : 's'}` : 'Nothing', lapse ? 'Released to the supplier, and its share of the fee is kept' : ''],
    ['Take-or-pay', gpuHours(gpus * hours), `${gpus} GPUs for the whole window, ${billingRule(c)}`],
    ['At most', money(gpus * hours * c.capRate), 'If every hour bills at the cap', 'is-total'],
  ];
}

function renderClaimSum() {
  const c = detail.order.contract;
  const gpus = Number($('od-claim-gpus').value);
  const ok = validClaim(c, gpus);
  $('od-claim-sum').innerHTML = ok ? lineRows(claimFigures(c, gpus)) : '';
  $('od-claim-lbl').textContent = ok ? `Confirm the claim of ${gpus} GPU${gpus === 1 ? '' : 's'}` : 'Confirm the claim';
}

function claim(order) {
  const c = order.contract;
  const open = order.status === 'booked' && c?.kind === 'cap' && beforeClaimBy(c);
  $('od-claim-box').hidden = !open;
  if (!open) return;
  const input = $('od-claim-gpus');
  input.min = c.claimIncrementGpus;
  input.max = c.gpus;
  input.step = c.claimIncrementGpus;
  if (!input.value || Number(input.value) > c.gpus) input.value = c.gpus;
  $('od-claim-hint').textContent = `Up to ${c.gpus}, in steps of ${c.claimIncrementGpus}.`;
  $('od-claim-note').textContent = `By ${utcStamp(c.claimBy)}. Claim all of the GPUs or part of them. Whatever you do not claim lapses.`;
  renderClaimSum();
}

/* ---------- transfer and cancel ---------- */
const transferList = transfers => transfers.map(t => `<li class="p-hist"><b>${esc(t.to || 'Named account')} · ${esc(money(t.price))}</b><small>${esc(t.status === 'accepted' ? `Accepted ${fmtDate(t.acceptedAt)}` : `Offered ${fmtDate(t.offeredAt)} · waiting for them to accept`)}</small></li>`).join('');

function transfer(order) {
  const c = order.contract;
  const open = order.status === 'booked' && c?.kind === 'cap' && beforeClaimBy(c);
  const list = detail.transfers || [];
  $('od-transfer-box').hidden = !open && !list.length;
  $('od-transfer-form').hidden = !open;
  $('od-tr-hint').textContent = `Dodona keeps ${Math.round(FEE_RATES.resale_fee_rate * 100)}% of the price. Open until ${fmtDate(c?.claimBy)}.`;
  $('od-transfers').innerHTML = transferList(list);
}

// The scheduled refund now: the row with the most days that the time left before claim-by still meets.
function refundNow(c) {
  const daysLeft = (Date.parse(c.claimBy) - nowMs()) / DAY_MS;
  const row = [...c.cancellationSchedule].sort((a, b) => b.min_days_before_claim_by - a.min_days_before_claim_by).find(r => daysLeft >= r.min_days_before_claim_by);
  return row ? Math.floor(row.refund_fraction * c.feeTotal * 100) / 100 : 0;
}

function cancel(order) {
  const c = order.contract;
  const open = order.status === 'booked' && Boolean(c?.refundable) && beforeClaimBy(c);
  $('od-cancel-box').hidden = !open;
  if (open) $('od-cancel-note').textContent = `This contract's schedule refunds ${money(refundNow(c))} of the ${money(c.feeTotal)} fee if you cancel now. The capacity goes back to the supplier.`;
}

/* ---------- hourly availability ---------- */
const canDispute = (order, u) => IN_DELIVERY.includes(order.status) && !u.disputed && nowMs() <= Date.parse(u.recordedAt) + DISPUTE_MS;

function usageRow(order, u) {
  const state = u.disputed ? `Disputed${u.reason ? ` · ${u.reason}` : ''}` : u.resolvedAt ? 'Resolved' : 'Recorded';
  const act = canDispute(order, u) ? `<div class="p-inline"><label class="visually-hidden" for="dr-${esc(u.hourStart)}">Why the hour from ${esc(utcStamp(u.hourStart))} was wrong</label>
    <input id="dr-${esc(u.hourStart)}" type="text" maxlength="200" placeholder="What was wrong">
    <label class="visually-hidden" for="dh-${esc(u.hourStart)}">GPU-hours you say were available in that hour</label>
    <input id="dh-${esc(u.hourStart)}" type="number" min="0" max="${esc(u.availableGpuHours)}" step="1" placeholder="GPU-hours you saw"><button type="button" class="btn btn-sm" data-act="dispute" data-hour="${esc(u.hourStart)}">${icon('flag')}<span>Dispute</span></button></div>` : '';
  return `<tr><th scope="row">${esc(fmtDate(u.hourStart))}<span class="d-sub">${esc(utcStamp(u.hourStart))}</span></th><td class="r d-num">${esc(u.availableGpuHours)}</td><td>${esc(state)}</td><td>${act}</td></tr>`;
}

function usage(order) {
  const rows = detail.usage || [];
  $('od-usage-box').hidden = !rows.length;
  if (!rows.length) return;
  const shown = showAllUsage ? rows : rows.slice(0, USAGE_SHOWN);
  $('od-usage-count').textContent = String(rows.length);
  $('od-usage-note').textContent = `What the supplier made available each hour, newest first. You can dispute an hour within ${LIFECYCLE_PARAMS.dispute_window_hours.value} hours of its record. A disputed hour holds settlement until it is resolved.`;
  $('od-usage').innerHTML = shown.map(u => usageRow(order, u)).join('');
  $('od-usage-more').hidden = shown.length === rows.length;
}

/* ---------- settlement ---------- */
function settlement(s, order) {
  $('od-settle-box').hidden = !s;
  if (!s) return;
  const lock = isLock(order.kind);
  $('od-settlement').innerHTML = lineRows([
    ['Claimed', gpuHours(s.claimedGpuHours)],
    ['Delivered', gpuHours(s.deliveredGpuHours), s.undeliveredGpuHours ? `${gpuHours(s.undeliveredGpuHours)} not delivered` : 'Every claimed hour'],
    ['Compute bill', usd(s.billedMicro), lock ? 'Fixed price × delivered hours' : 'Lower of the cap and the posted rate, hour by hour'],
    ...(lock ? [['Deposit credited', usd(s.depositCreditMicro)], ['Deposit returned', usd(s.depositReturnMicro)]] : [['Fee kept', usd(s.retainedFeeMicro), 'Released to the supplier less the Dodona fee']]),
    ...(s.feeRefundMicro ? [['Fee refund', usd(s.feeRefundMicro), 'Pro rata for undelivered hours']] : []),
    ...(s.makeWholeMicro ? [['Make-whole', usd(s.makeWholeMicro), 'For replacing undelivered hours']] : []),
    ['You paid at settlement', usd(s.buyerPaidMicro), '', 'is-total'],
  ]);
}

/* ---------- page ---------- */
function render(data) {
  const { order } = data;
  detail = data;
  document.title = `${order.ref} · Orders · Console — Dodona`;
  $('od-crumb').textContent = order.ref;
  $('od-title').textContent = `${kindName(order.kind)} · ${Number(order.count).toLocaleString('en-US')} ${order.gpu} · ${windowLabel(order.start, order.end)}`;
  $('od-sub').textContent = `${order.ref} · ${order.neocloud?.name || 'Partner neocloud'} · ${order.region || ''}`;
  $('od-acts').innerHTML = order.status === 'pending_payment' ? `<a class="btn btn-primary" href="/checkout?order=${encodeURIComponent(order.ref)}">${icon('credit-card')}<span>Pay now</span></a>`
    : RUNNING.includes(order.status) ? `<button type="button" class="btn" data-act="to-end">${icon('flag')}<span>Advance to this window's end</span></button>` : '';
  timeline(order);
  terms(order);
  claim(order);
  transfer(order);
  cancel(order);
  usage(order);
  settlement(data.settlement ?? order.settlement, order);
  const movements = data.movements || [];
  $('od-pay-count').textContent = String(movements.length);
  $('od-payouts').innerHTML = payoutRows(movements) || '<tr><td colspan="4" class="d-muted">Nothing has moved yet. The fee or deposit is held from the moment you pay.</td></tr>';
  const emails = data.emails || [];
  $('od-mail-count').textContent = String(emails.length);
  $('od-emails').innerHTML = emailItems(emails) || '<li class="d-empty">No emails about this order yet.</li>';
  $('od-body').hidden = false;
}

async function loadMessages() {
  try {
    const { events = [] } = await api(`/api/integration/events?orderRef=${encodeURIComponent(ref)}`);
    $('od-ev-count').textContent = String(events.length);
    $('od-events').innerHTML = eventItems(events) || '<li class="d-muted">No messages yet.</li>';
  } catch {
    $('od-events').innerHTML = '<li class="d-muted">The messages could not be loaded.</li>';
  }
}

async function load() {
  try {
    render(await api(`/api/orders/${encodeURIComponent(ref)}`));
    $('od-err').textContent = '';
    await loadMessages();
  } catch (error) {
    $('od-err').textContent = error.status === 404 ? `Order ${ref} was not found on this account.` : error.message;
  }
}

async function act(path, body, message) {
  if (busy) return false;
  busy = true;
  try {
    await api(`/api/orders/${encodeURIComponent(ref)}/${path}`, { method: 'POST', body });
    toast(message);
    await load();
    return true;
  } catch (error) {
    toast(error.message);
    return false;
  } finally { busy = false; }
}

// Runs this account's clock to the end of this order's window; every step fired shows as a toast.
async function advanceToEnd() {
  if (busy) return;
  busy = true;
  try {
    const result = await api('/api/demo/advance', { method: 'POST', body: { to: detail.order.end } });
    if (result.demoNow) {
      account.demoNow = result.demoNow;
      if ($('p-clock-date')) $('p-clock-date').textContent = fmtDate(result.demoNow);
    }
    const fired = result.fired || [];
    toast(`Clock moved to ${fmtDate(result.demoNow)}. ${result.firedCount ?? fired.length} steps ran.`);
    fired.filter(e => e.orderRef === detail.order.ref).slice(-3).forEach(e => toast(eventText(e)));
    await load();
  } catch (error) {
    toast(error.message);
  } finally { busy = false; }
}

// Cancelling needs a second click within a few seconds.
function onCancel(button) {
  const label = button.querySelector('span');
  if (Date.now() - armedAt > ARM_MS) {
    armedAt = Date.now();
    label.textContent = 'Click again to cancel';
    setTimeout(() => { label.textContent = 'Cancel for a refund'; }, ARM_MS);
    return;
  }
  armedAt = 0;
  act('cancel', undefined, 'Cancelled. The scheduled refund goes back to your card.');
}

function onClick(event) {
  const button = event.target.closest('button[data-act]');
  if (!button || !detail) return;
  const kind = button.dataset.act;
  if (kind === 'to-end') advanceToEnd();
  if (kind === 'cancel') onCancel(button);
  if (kind === 'all-usage') { showAllUsage = true; usage(detail.order); }
  if (kind === 'claim-all') { $('od-claim-gpus').value = detail.order.contract.gpus; renderClaimSum(); }
  if (kind === 'dispute') {
    const reason = $(`dr-${button.dataset.hour}`)?.value.trim();
    if (!reason) { toast('Say what was wrong with that hour first.'); return; }
    const seen = $(`dh-${button.dataset.hour}`)?.value;
    const figure = seen === '' || seen == null ? {} : { availableGpuHours: Number(seen) };
    act('dispute', { hourStart: button.dataset.hour, reason, ...figure }, `Hour from ${utcStamp(button.dataset.hour)} disputed. The supplier answers within a day, and settlement waits until then.`);
  }
}

function onClaim(event) {
  event.preventDefault();
  const c = detail.order.contract;
  const gpus = Number($('od-claim-gpus').value);
  if (!validClaim(c, gpus)) { $('od-claim-err').textContent = `Claim between ${c.claimIncrementGpus} and ${c.gpus} GPUs, in steps of ${c.claimIncrementGpus}.`; return; }
  $('od-claim-err').textContent = '';
  act('claim', { gpus }, `${gpus} GPUs claimed. They are take-or-pay for the window.`);
}

async function onTransfer(event) {
  event.preventDefault();
  const email = $('od-tr-email').value.trim();
  const price = Number($('od-tr-price').value);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $('od-tr-err').textContent = 'Enter the email of the account you are transferring to.'; return; }
  if (!($('od-tr-price').value !== '' && price >= 0 && Math.round(price * 100) / 100 === price)) { $('od-tr-err').textContent = 'Enter a price in dollars and cents, zero or more.'; return; }
  $('od-tr-err').textContent = '';
  if (await act('transfer', { email, price }, `Transfer offered at ${money(price)}. It completes when they accept and pay.`)) $('od-transfer-form').reset();
}

function onSubmit(event) {
  if (event.target.id === 'od-claim-form') onClaim(event);
  if (event.target.id === 'od-transfer-form') onTransfer(event);
}

let wired = false;
startPage(async signedIn => {
  account = signedIn;
  if (!wired) {
    wired = true;
    document.addEventListener('click', onClick);
    document.addEventListener('submit', onSubmit);
    $('od-claim-gpus').addEventListener('input', renderClaimSum);
  }
  await load();
}).catch(error => toast(error.message));
