/** Compute page: the GPU pool, the buyer's SSH key, their leases with start and stop, the buy form and API keys. The card goes only into the buy request body. */
import { escapeHtml as esc, icon, pill } from '/dashboard-view.js';
import { api, startPage, toast, money, rate } from '/platform-shell.js';
import { mountApiKeys, renderApiKeys } from '/compute-keys.js';

const REFRESH_MS = 15000;
const QUOTE_DELAY_MS = 250;
const DECLINES = {
  card_declined: 'The card was declined. Try 4242 4242 4242 4242 to see a successful payment.',
  insufficient_funds: 'The card was declined for insufficient funds. Try another test card.',
  invalid_card: 'That card number, expiry or CVC is not valid.',
};
const STATUS = {
  ready: ['circle-check', 'info', 'Ready to start'], starting: ['clock', 'info', 'Starting'], running: ['circle-play', 'success', 'Running'],
  stopped: ['clock', 'neutral', 'Stopped'], expired: ['flag', 'neutral', 'Time used up'], failed: ['triangle-alert', 'error', 'Did not start'],
};
const $ = id => document.getElementById(id);
const page = { data: null, statuses: new Map(), timer: 0, quoteTimer: 0, busy: new Set() };

const statusPill = status => { const [iconName, tone, label] = STATUS[status] || ['info', 'neutral', status]; return pill(iconName, tone, label); };
const statusLabel = status => STATUS[status]?.[2] || status;

function timeText(seconds) {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

/* ---------- pool and buy form ---------- */
function renderPool(pool) {
  $('cp-pool').innerHTML = pool.map(c => `<tr><th scope="row"><span class="d-pos-l">${esc(c.label)}</span><span class="d-sub">${esc(c.gpuCount)} × ${esc(c.gpuModel)}</span></th>
    <td class="r d-num">${esc(rate(c.hourlyPrice))}</td><td class="r d-num">${esc(c.available)}</td></tr>`).join('')
    || '<tr><td colspan="3" class="d-muted">No GPU classes are on sale right now.</td></tr>';
  const select = $('cp-class');
  const chosen = select.value;
  select.innerHTML = pool.map(c => `<option value="${esc(c.key)}">${esc(c.label)} · ${esc(rate(c.hourlyPrice))} per hour</option>`).join('');
  if (pool.some(c => c.key === chosen)) select.value = chosen;
  $('cp-pay').disabled = !pool.length;
}

async function renderQuote() {
  const hours = Number($('cp-hours').value);
  const classKey = $('cp-class').value;
  if (!classKey || !Number.isInteger(hours) || hours < 1 || hours > (page.data?.maxHours || 72)) { $('cp-quote').innerHTML = ''; $('cp-pay-lbl').textContent = 'Pay'; return; }
  try {
    const { quote } = await api(`/api/compute/quote?classKey=${encodeURIComponent(classKey)}&hours=${hours}`);
    const rows = [['Compute', money(quote.computeTotal), `${hours} h at the hourly price`], ['Card processing', money(quote.processingFee)], ['Total', money(quote.total), '', 'is-total'],
      [`of which Dodona fee (${Math.round(quote.platformFeeRate * 100)}%)`, money(quote.platformFee), 'paid from the provider share, not added to your total']];
    $('cp-quote').innerHTML = rows.map(([term, value, note, cls]) => `<div${cls ? ` class="${cls}"` : ''}><dt>${esc(term)}${note ? `<small>${esc(note)}</small>` : ''}</dt><dd>${esc(value)}</dd></div>`).join('');
    $('cp-pay-lbl').textContent = `Pay ${money(quote.total)}`;
  } catch (error) {
    $('cp-quote').innerHTML = '';
    $('cp-buy-err').textContent = error.message;
  }
}

function queueQuote() {
  clearTimeout(page.quoteTimer);
  page.quoteTimer = setTimeout(renderQuote, QUOTE_DELAY_MS);
}

function readCard() {
  const number = $('cp-number').value.replace(/[\s-]/g, '');
  const exp = $('cp-exp').value.trim().match(/^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/);
  const cvc = $('cp-cvc').value.trim();
  const name = $('cp-name').value.trim();
  if (!name) return { error: ['cp-name', 'Enter the name on the card.'] };
  if (!/^\d{12,19}$/.test(number)) return { error: ['cp-number', 'Enter the card number, 12 to 19 digits.'] };
  if (!exp || Number(exp[1]) < 1 || Number(exp[1]) > 12) return { error: ['cp-exp', 'Enter the expiry as MM/YY.'] };
  if (!/^\d{3,4}$/.test(cvc)) return { error: ['cp-cvc', 'Enter the 3 or 4 digit CVC.'] };
  const year = exp[2].length === 2 ? 2000 + Number(exp[2]) : Number(exp[2]);
  return { card: { number, expMonth: Number(exp[1]), expYear: year, cvc, name } };
}

function formError(form, box, message, field) {
  $(box).textContent = message || '';
  $(form).querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  if (field) { $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
}

async function buy(event) {
  event.preventDefault();
  const hours = Number($('cp-hours').value);
  if (!Number.isInteger(hours) || hours < 1 || hours > (page.data?.maxHours || 72)) return formError('cp-buy-form', 'cp-buy-err', 'Choose between 1 and 72 hours.', 'cp-hours');
  const read = readCard();
  if (read.error) return formError('cp-buy-form', 'cp-buy-err', read.error[1], read.error[0]);
  formError('cp-buy-form', 'cp-buy-err', '');
  const button = $('cp-pay');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    const { lease } = await api('/api/compute/leases', { method: 'POST', body: { classKey: $('cp-class').value, hours, card: read.card } });
    $('cp-number').value = '';
    $('cp-cvc').value = '';
    toast(`Bought ${lease.hours} h of ${lease.label}. Start it under Your compute.`);
    await refresh();
  } catch (error) {
    $('cp-cvc').value = '';
    formError('cp-buy-form', 'cp-buy-err', DECLINES[error.code] || error.message, error.code === 'invalid_card' ? 'cp-number' : null);
  } finally {
    button.disabled = !page.data?.pool.length;
    button.removeAttribute('aria-busy');
  }
}

/* ---------- SSH key ---------- */
function renderKey(key) {
  $('cp-key-saved').hidden = !key;
  $('cp-key-saved').innerHTML = key ? `${icon('circle-check')}<span>Key saved. Fingerprint <code class="p-mono p-fp">${esc(key.fingerprint)}</code></span>` : '';
}

async function saveKey(event) {
  event.preventDefault();
  const text = $('cp-key').value.trim();
  if (!text) return formError('cp-key-form', 'cp-key-err', 'Paste your SSH public key.', 'cp-key');
  formError('cp-key-form', 'cp-key-err', '');
  $('cp-key-save').disabled = true;
  try {
    const { key } = await api('/api/compute/key', { method: 'POST', body: { publicKey: text } });
    $('cp-key').value = '';
    if (page.data) page.data.key = key;
    renderKey(key);
    toast('SSH key saved.');
  } catch (error) {
    formError('cp-key-form', 'cp-key-err', error.message, 'cp-key');
  } finally { $('cp-key-save').disabled = false; }
}

/* ---------- leases ---------- */
function leaseCard(l) {
  const busy = page.busy.has(l.ref);
  const ssh = l.ssh ? `<div class="p-ssh"><code class="p-mono" id="cp-ssh-${esc(l.ref)}" tabindex="0" aria-label="SSH command for ${esc(l.ref)}">${esc(l.ssh.command)}</code><button type="button" class="btn btn-sm" data-copy="${esc(l.ref)}" aria-label="Copy the SSH command for ${esc(l.ref)}">${icon('copy')}<span>Copy</span></button></div>` : '';
  const start = l.canStart ? `<button type="button" class="btn btn-sm btn-primary" data-lease="start" data-ref="${esc(l.ref)}"${busy ? ' disabled aria-busy="true"' : ''}>${icon('circle-play')}<span>Start</span></button>` : '';
  const stop = l.canStop ? `<button type="button" class="btn btn-sm" data-lease="stop" data-ref="${esc(l.ref)}"${busy ? ' disabled aria-busy="true"' : ''}>${icon('square')}<span>Stop</span></button>` : '';
  const note = l.status === 'starting' ? '<p class="fine">The machine is being prepared. This page checks again every few seconds.</p>'
    : l.status === 'failed' ? '<p class="fine">The last start did not come up. No time was used for it, so you can start again.</p>' : '';
  return `<li class="p-lease"><div class="p-lease-h"><div><b>${esc(l.label)}</b><span class="d-sub p-mono">${esc(l.ref)}</span></div>${statusPill(l.status)}</div>
    <dl class="p-lease-meta"><div><dt>Time left</dt><dd>${esc(timeText(l.secondsLeft))} of ${esc(l.hours)} h</dd></div><div><dt>Paid</dt><dd>${esc(money(l.totalPaid))}</dd></div></dl>
    ${ssh}${note}${start || stop ? `<div class="p-lease-acts">${start}${stop}</div>` : ''}</li>`;
}

function renderLeases(leases) {
  $('cp-count').textContent = String(leases.length);
  $('cp-leases').innerHTML = leases.map(leaseCard).join('') || '<li class="d-muted">No leases yet. Buy GPU time to get started.</li>';
}

// announces status changes once, after the first load
function announce(leases) {
  const changes = leases.filter(l => page.statuses.has(l.ref) && page.statuses.get(l.ref) !== l.status).map(l => `${l.ref} is now ${statusLabel(l.status).toLowerCase()}.`);
  page.statuses = new Map(leases.map(l => [l.ref, l.status]));
  if (changes.length) $('cp-live').textContent = changes.join(' ');
}

async function leaseAction(button) {
  const { ref } = button.dataset;
  const action = button.dataset.lease;
  page.busy.add(ref);
  renderLeases(page.data.leases);
  try {
    const { lease } = await api(`/api/compute/leases/${encodeURIComponent(ref)}/${action}`, { method: 'POST' });
    toast(action === 'start' ? `${lease.ref} is ${statusLabel(lease.status).toLowerCase()}.` : `${lease.ref} stopped. ${timeText(lease.secondsLeft)} stays on the lease.`);
  } catch (error) {
    toast(error.message);
  } finally {
    page.busy.delete(ref);
    await refresh();
  }
}

async function copy(ref) {
  const text = $(`cp-ssh-${ref}`)?.textContent || '';
  try { await navigator.clipboard.writeText(text); toast('SSH command copied.'); } catch { toast('Select the command and copy it by hand.'); }
}

/* ---------- load ---------- */
function schedule() {
  clearTimeout(page.timer);
  if (page.data?.leases.some(l => l.status === 'starting' || l.status === 'running')) page.timer = setTimeout(() => refresh().catch(() => {}), REFRESH_MS);
}

async function refresh() {
  try {
    page.data = await api('/api/compute');
    $('cp-load-err').textContent = '';
  } catch (error) {
    $('cp-load-err').textContent = error.message;
    return;
  }
  renderPool(page.data.pool);
  // on an invite-only pool without access, a plain notice replaces a buy form that would only fail
  $('cp-invite').hidden = page.data.access.allowed;
  $('cp-buy-form').hidden = !page.data.access.allowed;
  renderKey(page.data.key);
  renderLeases(page.data.leases);
  renderApiKeys(page.data.apiKeys, page.data.leases[0]?.ref);
  announce(page.data.leases);
  schedule();
}

let started = false;
startPage(async () => {
  if (!started) {
    started = true;
    $('cp-buy-form').addEventListener('submit', buy);
    $('cp-key-form').addEventListener('submit', saveKey);
    $('cp-class').addEventListener('change', queueQuote);
    $('cp-hours').addEventListener('input', queueQuote);
    mountApiKeys({ onChange: refresh });
    $('cp-leases').addEventListener('click', event => {
      const action = event.target.closest('[data-lease]');
      if (action && !action.disabled) return leaseAction(action);
      const copier = event.target.closest('[data-copy]');
      if (copier) copy(copier.dataset.copy);
    });
  }
  await refresh();
  await renderQuote();
}).catch(error => toast(error.message));
