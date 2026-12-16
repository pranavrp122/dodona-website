/**
 * Orders list: every order for the signed-in account, newest first, with a status filter, the transfers other accounts
 * offered it, accepted and paid by card, and the consents it gave suppliers to act for it, each revocable after a confirm.
 */
import { escapeHtml as esc, icon, windowLabel } from '/dashboard-view.js';
import { api, startPage, toast, money, rate, fmtDate, kindPill, statusPill } from '/platform-shell.js';

const $ = id => document.getElementById(id);
const FILTERS = {
  all: () => true,
  open: o => ['booked', 'claimed', 'delivering', 'delivery_failed'].includes(o.status),
  settled: o => o.status === 'settled',
  pending: o => o.status === 'pending_payment',
};
let orders = [];
let incoming = [];
let filter = 'all';
let opened = null;
let mandates = [];
let confirming = null;

function row(o) {
  const href = `/orders/${encodeURIComponent(o.ref)}`;
  const b = o.breakdown || o;
  const paid = ['pending_payment', 'expired'].includes(o.status) ? '<span class="d-muted">not paid</span>' : esc(money(b.payNow));
  const claim = o.status === 'booked' && o.contract?.claimBy ? `<span class="d-sub">Claim by ${esc(fmtDate(o.contract.claimBy))}</span>` : '';
  return `<tr data-href="${esc(href)}">
    <td><a class="p-mono" href="${esc(href)}">${esc(o.ref)}</a><span class="d-sub">${esc(o.neocloud?.name || '')}</span></td>
    <td><span class="d-pos-l">${esc(Number(o.count).toLocaleString('en-US'))} × ${esc(o.gpu)}</span><span class="d-sub">${esc(o.region || '')}</span></td>
    <td>${kindPill(o.kind)}</td>
    <td>${esc(windowLabel(o.start, o.end))}</td>
    <td class="r d-num">${esc(rate(o.strike))}</td>
    <td class="r d-num">${paid}</td>
    <td>${statusPill(o.status)}${claim}</td>
    <td><a class="btn btn-sm btn-icon" href="${esc(href)}" aria-label="Open ${esc(o.ref)}">${icon('arrow-right')}</a></td></tr>`;
}

function render() {
  const shown = orders.filter(FILTERS[filter]);
  $('or-count').textContent = String(orders.length);
  $('or-rows').innerHTML = shown.map(row).join('')
    || `<tr><td colspan="8" class="d-muted">${orders.length ? 'No orders with this status.' : 'No orders yet. Take one from the offers board.'}</td></tr>`;
  document.querySelectorAll('#or-tabs [data-filter]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
}

/* ---------- transfers offered to this account ---------- */
// The card inputs carry no name, so no submit can put the card in a URL; it goes only into the accept request body.
const cardForm = t => `<form class="p-form p-tr-card" data-transfer="${esc(t.id)}" novalidate>
  <div class="p-card-row">
    <div class="field"><label for="tc-name-${esc(t.id)}">Name on card</label><input id="tc-name-${esc(t.id)}" type="text" autocomplete="cc-name" maxlength="80"></div>
    <div class="field"><label for="tc-number-${esc(t.id)}">Card number</label><input id="tc-number-${esc(t.id)}" type="text" inputmode="numeric" autocomplete="cc-number" maxlength="23" spellcheck="false" placeholder="4242 4242 4242 4242"></div>
    <div class="field"><label for="tc-exp-${esc(t.id)}">Expiry (MM/YY)</label><input id="tc-exp-${esc(t.id)}" type="text" inputmode="numeric" autocomplete="cc-exp" maxlength="7" placeholder="12/29"></div>
    <div class="field"><label for="tc-cvc-${esc(t.id)}">CVC</label><input id="tc-cvc-${esc(t.id)}" type="password" inputmode="numeric" autocomplete="cc-csc" maxlength="4" placeholder="123"></div>
  </div>
  <p class="p-err" id="tc-err-${esc(t.id)}" role="alert"></p>
  <div class="c-acts"><button type="submit" class="btn btn-primary">${icon('lock')}<span>Pay ${esc(money(t.price))} and accept</span></button></div></form>`;

function transferItem(t) {
  const o = t.order || {};
  const terms = `${o.count ?? '—'} × ${o.gpu ?? ''} · ${windowLabel(o.start, o.end)} · cap ${rate(o.strike)} per GPU-hour`;
  const free = !(t.price > 0);
  const action = opened === t.id && !free ? cardForm(t)
    : `<div class="p-lease-acts"><button type="button" class="btn btn-sm btn-primary" data-act="${free ? 'accept-free' : 'open-card'}" data-transfer="${esc(t.id)}">${icon('check')}<span>${free ? 'Accept at no charge' : `Accept and pay ${esc(money(t.price))}`}</span></button></div>`;
  return `<li class="p-lease"><div class="p-lease-h"><div><b>${esc(terms)}</b><span class="d-sub">From ${esc(t.from || 'another account')} · offered ${esc(fmtDate(t.offeredAt))} · price ${esc(money(t.price))}</span></div></div>${action}</li>`;
}

function renderIncoming() {
  $('or-in-box').hidden = !incoming.length;
  $('or-in-count').textContent = String(incoming.length);
  $('or-incoming').innerHTML = incoming.map(transferItem).join('');
}

function readCard(id) {
  const value = name => $(`tc-${name}-${id}`).value.trim();
  const number = value('number').replace(/[\s-]/g, '');
  const exp = value('exp').match(/^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/);
  if (!value('name')) return { error: 'Enter the name on the card.' };
  if (!/^\d{12,19}$/.test(number)) return { error: 'Enter the card number, 12 to 19 digits.' };
  if (!exp || Number(exp[1]) < 1 || Number(exp[1]) > 12) return { error: 'Enter the expiry as MM/YY.' };
  if (!/^\d{3,4}$/.test(value('cvc'))) return { error: 'Enter the 3 or 4 digit CVC.' };
  const year = exp[2].length === 2 ? 2000 + Number(exp[2]) : Number(exp[2]);
  return { card: { number, expMonth: Number(exp[1]), expYear: year, cvc: value('cvc'), name: value('name') } };
}

async function accept(id, card, onError) {
  try {
    const { order } = await api(`/api/transfers/${encodeURIComponent(id)}/accept`, { method: 'POST', body: card ? { card } : {} });
    toast(`Transfer accepted. ${order.ref} is now yours on the same terms.`);
    location.assign(`/orders/${encodeURIComponent(order.ref)}`);
  } catch (error) {
    onError(error.message);
  }
}

/* ---------- consents this account gave suppliers ---------- */
function covers(m) {
  if (m.scope === 'all') return 'All your contracts with this supplier';
  const order = orders.find(o => o.contractId === m.contractId);
  return order ? `Order ${order.ref}` : `Contract ${m.contractId}`;
}

function mandateItem(m) {
  const acts = confirming === m.id
    ? `<span class="d-sub" id="md-ask-${esc(m.id)}">Revoke this consent?</span><button type="button" class="btn btn-sm btn-primary" data-act="revoke-confirm" data-mandate="${esc(m.id)}">${icon('check')}<span>Yes, revoke it</span></button><button type="button" class="btn btn-sm" data-act="revoke-cancel">${icon('x')}<span>Keep it</span></button>`
    : `<button type="button" class="btn btn-sm" data-act="revoke" data-mandate="${esc(m.id)}">${icon('x')}<span>Revoke</span></button>`;
  return `<li class="p-lease"><div class="p-lease-h"><div><b>${esc(m.supplierName)}</b><span class="d-sub">${esc(covers(m))} · given ${esc(fmtDate(m.createdAt))}</span></div></div><div class="p-lease-acts"${confirming === m.id ? ` role="group" aria-labelledby="md-ask-${esc(m.id)}"` : ''}>${acts}</div></li>`;
}

function renderMandates() {
  $('or-md-box').hidden = !mandates.length;
  $('or-md-count').textContent = String(mandates.length);
  $('or-mandates').innerHTML = mandates.map(mandateItem).join('');
}

async function revoke(id, button) {
  button.disabled = true;
  try {
    await api(`/api/account/mandates/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: {} });
    mandates = mandates.filter(m => m.id !== id);
    confirming = null;
    renderMandates();
    toast('Consent revoked. That supplier can no longer act under it.');
  } catch (error) {
    toast(error.message);
    button.disabled = false;
  }
}

async function load() {
  try {
    const [list, transfers, given] = await Promise.all([api('/api/orders'), api('/api/transfers').catch(() => ({ incoming: [] })), api('/api/account/mandates').catch(() => ({ mandates: [] }))]);
    orders = list.orders || [];
    incoming = transfers.incoming || [];
    mandates = given.mandates || [];
    render();
    renderIncoming();
    renderMandates();
  } catch (error) {
    $('or-rows').innerHTML = `<tr><td colspan="8" class="d-muted">${esc(error.message)}</td></tr>`;
  }
}

$('or-tabs').addEventListener('click', event => {
  const button = event.target.closest('[data-filter]');
  if (!button) return;
  filter = button.dataset.filter;
  render();
});
// The whole row opens the order; links inside it keep their own behaviour.
$('or-rows').addEventListener('click', event => {
  const tr = event.target.closest('tr[data-href]');
  if (tr && !event.target.closest('a')) location.assign(tr.dataset.href);
});
$('or-incoming').addEventListener('click', event => {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  if (button.dataset.act === 'open-card') { opened = button.dataset.transfer; renderIncoming(); $(`tc-name-${opened}`)?.focus(); }
  if (button.dataset.act === 'accept-free') { button.disabled = true; accept(button.dataset.transfer, null, message => { toast(message); button.disabled = false; }); }
});
$('or-mandates').addEventListener('click', event => {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  if (button.dataset.act === 'revoke') { confirming = button.dataset.mandate; renderMandates(); $('or-mandates').querySelector('[data-act="revoke-confirm"]')?.focus(); }
  if (button.dataset.act === 'revoke-cancel') { confirming = null; renderMandates(); }
  if (button.dataset.act === 'revoke-confirm') revoke(button.dataset.mandate, button);
});
$('or-incoming').addEventListener('submit', event => {
  event.preventDefault();
  const id = event.target.dataset.transfer;
  const read = readCard(id);
  $(`tc-err-${id}`).textContent = read.error || '';
  if (read.error) return;
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  accept(id, read.card, message => { $(`tc-err-${id}`).textContent = message; $(`tc-cvc-${id}`).value = ''; button.disabled = false; });
});

startPage(load).catch(error => toast(error.message));
