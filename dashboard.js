/** Customer console: signed-in account, hash routes, positions with a split panel (term sheet, model value, posted-rate what-if), market, provider and lender views, overview panels. */
import * as v from '/dashboard-view.js';
import { loadAccount, mountShell, wireNavMore, toast, signOut, openDemo } from '/platform-shell.js';
import { attachHover, whatIfBlock, whatIfParts } from '/dashboard-charts.js';
import * as plat from '/dashboard-platform.js';

const READ_KEY = 'dodonaDemoAlertsRead';
const DAY_MS = 86400000;
const QUOTE_TIMEOUT_MS = 3000;
const PHONE = '(max-width:720px)';
const SCREENS = ['overview', 'positions', 'alerts', 'market', 'provider', 'lender', 'emails', 'settings'];
const PAGES = {
  overview: ['Overview', 'Overview', 'Your positions, their model value today and what needs your attention.'],
  positions: ['Positions', 'Positions', 'Every price cap and fixed price you hold. Select a row for its term sheet and what it bills at other posted rates.'],
  alerts: ['Alerts', 'Alerts', "Posted-rate moves, claim-by deadlines and caps in the money, generated from today's numbers."],
  market: ['Posted rates and forward curve', 'Posted rates and forward curve', 'Each supplier’s posted-rate history from its feed, and the forward curve in use for your contracts.'],
  provider: ['Provider view', 'Sell a cap on idle hours', 'Earn a fee on hours you might not fill. If your posted rate rises past the cap, the buyer pays the cap price for those hours and your cluster is fully rented.'],
  lender: ['Lender view', 'Lender view', 'Fee income contracted on each facility’s fleet and the GPU-hours committed, split into what is held and what has been released.'],
  emails: ['Emails', 'Emails', 'Every email the platform sent this account.'],
  settings: ['Settings', 'Settings', 'Organisation, team, notifications, API, billing and statements.'],
};
const ROLE_TEXT = { buyer: 'Buys compute', provider: 'Provides compute', lender: 'Lends or insures', admin: 'Admin', other: 'Other' };
const RANGE_LABEL = Object.fromEntries(v.RANGES);
const $ = id => document.getElementById(id);
const esc = v.escapeHtml;

const state = {
  data: null, session: null, screen: 'overview', selected: null, splitOpen: true, range: 'all',
  whatIf: null, read: new Set(), stale: false, shortfall: false,
  provider: { block: 'all', window: 'weekend', cap: 1.1, floor: 0.9, collarCap: 1.2 },
};

/* ---------- storage (per-tab convenience for read alerts; the page works without it) ---------- */
function readJson(key) {
  try { return JSON.parse(sessionStorage.getItem(key) || 'null'); } catch { return null; }
}
function writeJson(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked: keep going in memory */ }
}

// Bar widths and heights arrive as data attributes and become custom properties (the CSP allows no style attributes).
function applyBars(root) {
  root.querySelectorAll('[data-w]').forEach(el => el.style.setProperty('--w', `${el.dataset.w}%`));
  root.querySelectorAll('[data-h]').forEach(el => el.style.setProperty('--h', el.dataset.h));
}

/* ---------- positions with the local shortfall scenario applied ---------- */
const shortfallTarget = () => (state.data?.positions || []).find(p => p.phase === 'window');
const positions = () => {
  const target = state.shortfall ? shortfallTarget() : null;
  return (state.data?.positions || []).map(p => (target && p.id === target.id ? { ...p, warning: 'Delivery shortfall · refunded pro rata' } : p));
};
function allAlerts() {
  const target = state.shortfall ? shortfallTarget() : null;
  if (!target) return state.data.alerts;
  return [{ id: 'scenario-shortfall', severity: 'warn', kind: 'Delivery', go: `positions/${target.id}`, text: `The supplier delivered fewer GPUs than claimed on ${target.id}. Undelivered hours get the fee back pro rata plus make-whole.` }, ...state.data.alerts];
}
const byId = id => positions().find(p => p.id === id);

/* ---------- overview ---------- */
function accountDigits() {
  const s = state.session;
  const account = state.data?.account;
  if (account?.accountNumber && s.company === account.organisation) return account.accountNumber;
  return String([...s.email].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 9000, 7) + 1000);
}

function renderAccount() {
  document.querySelectorAll('[data-bind=account]').forEach(el => { el.textContent = `•••• ${accountDigits()}`; });
}

function renderPortfolioChart() {
  const r = v.historyRange(state.data.history, state.range);
  $('d-chart').innerHTML = v.portfolioChart(r.points);
  attachHover($('d-chart'), r.points, p => [v.shortDate(p.date), `At the posted rate ${v.usd(p.marketValue)}`, `At your billed rates ${v.usd(p.committedCost)}`, `Model value ${v.signedUsd(p.value)}`]);
  $('d-hero-chips').innerHTML = v.rangeChip(RANGE_LABEL[state.range], r.change);
  $('d-hero-since').textContent = v.rangeCaption(r);
  $('d-range-since').textContent = r.partial ? `Since ${v.shortDate(r.since)}` : '';
  $('d-chart-span').textContent = `${r.points.length} day${r.points.length === 1 ? '' : 's'}`;
  document.querySelectorAll('#d-ranges [data-range]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.range === state.range)));
}

function renderOverview() {
  const { kpis } = state.data;
  $('d-hero-value').textContent = v.signedUsd(kpis.netValue);
  $('d-hero-value').className = `d-big ${v.tone(kpis.netValue)}`;
  $('d-hero-cents').textContent = v.centsLine(kpis.centsOnDollar);
  $('d-hero-say').textContent = `On ${v.shortDate(state.data.asOf)} the pricing model values your open caps at ${v.usd(Math.abs(kpis.netValue))}, from each supplier's posted rate. It is the option leg of each cap today times the GPU-hours left, indicative and not a bid. Every hour still bills at the lower of the cap and the posted rate for that hour.`;
  renderPortfolioChart();
  $('d-kpis').innerHTML = v.kpiRows(kpis);
  $('d-prices').innerHTML = v.pricesLine(state.data.prices, state.data.methodVersion);
  renderPanels();
}

function renderPanels() {
  const list = positions();
  const asOf = state.data.asOf;
  $('d-summary').innerHTML = v.positionSummary({ positions: list, asOf });
  $('d-coverage').innerHTML = v.coveragePanel(list, asOf);
  $('d-savings').innerHTML = v.savingsPanel(list, asOf, state.data.kpis.netValue);
  $('d-upcoming').innerHTML = v.upcomingPanel(list, asOf);
  applyBars($('d-coverage'));
}

function renderLedger() {
  $('d-rows').innerHTML = positions().map(p => v.ledgerRow(p, { selected: p.id === state.selected, today: state.data.asOf })).join('');
}

function markSelected() {
  document.querySelectorAll('#d-rows [data-row]').forEach(row => row.setAttribute('aria-selected', String(row.dataset.row === state.selected)));
}

/* ---------- position detail (split panel) ---------- */
const termRow = (term, value, note = '', kind = '') => `<div><dt>${esc(term)}${kind ? ' ' + v.tag(kind) : ''}${note ? `<span>${esc(note)}</span>` : ''}</dt><dd>${esc(value)}</dd></div>`;
const fixedStrike = p => p.valuation.referenceType === 'fixed_strike';
const typeText = p => (p.kind === 'call' ? (fixedStrike(p) ? 'Price cap, fixed strike, delivered' : 'Price cap, delivered') : 'Fixed price, delivered');
const billedNote = p => (p.kind !== 'call' ? 'Your fixed price, at any posted rate' : fixedStrike(p) ? 'The cap, at any posted rate' : 'The lower of the cap and the posted rate');

function capRows(p, val) {
  const c = p.contract || {};
  const claimed = c.status === 'booked' ? `Claim all ${c.gpus} GPUs or part of them in multiples of ${c.claimIncrementGpus}` : `${c.claimedGpus} of ${c.gpus} GPUs claimed`;
  return [
    termRow('Claim by', c.claimBy ? v.utcStamp(c.claimBy) : '—', claimed),
    termRow('Fee paid', `${v.perHour(p.premiumPerGpuHour)}/GPU-h · ${v.dollars(val.premiumPaid ?? 0)}`, c.refundable ? 'Refundable on the contract’s schedule' : 'Held, then released to the supplier · non-refundable'),
    termRow('Break-even', `${v.perHour(val.breakEven)}/GPU-h`, 'Cap plus the fee per GPU-hour'),
    termRow('Option leg', `${v.perHour(val.optionLegPerGpuHour ?? 0)}/GPU-h`, 'From the pricing model at today’s inputs', 'model'),
  ];
}

function termSheet(p) {
  const val = p.valuation;
  const option = v.isOption(p);
  const supplier = p.provider?.label || p.neocloud?.name || 'Partner neocloud';
  const rows = [
    termRow('Type', typeText(p)),
    termRow('Compute', `${p.count.toLocaleString('en-US')} ${p.gpu} · ${p.config}`, p.region),
    termRow('Window', v.windowLabel(p.start, p.end), `${v.utcStamp(p.start)} to ${v.utcStamp(p.end)}`),
    termRow('GPU-hours left', v.hoursText(val.remainingHours)),
    termRow(option ? 'Cap price' : 'Fixed price', `${v.perHour(p.pricePerGpuHour)}/GPU-h`),
    termRow('Posted rate today', val.postedRate == null ? '—' : `${v.perHour(val.postedRate)}/GPU-h`, val.rateAsOf ? `Posted ${v.utcStamp(val.rateAsOf)}` : 'No posted rate yet'),
    termRow('Billed rate today', val.billedRate == null ? '—' : `${v.perHour(val.billedRate)}/GPU-h`, billedNote(p)),
    ...(p.orderRef ? [termRow('Order', `${p.orderRef} · ${String(p.orderStatus || '').replace('_', ' ')}`, 'Claim, cancel or transfer it from the order page')] : []),
    ...(option ? capRows(p, val) : [termRow('Still to pay', v.dollars(val.remainingCost)), termRow('Deposit held', v.dollars(p.contract?.deposit ?? 0), 'Credited against the compute bills')]),
    termRow('Forward', val.forward === 'manual' ? 'Supplier curve' : 'Flat at the posted rate', `${v.perHour(val.forwardAvg)}/GPU-h over the window`),
    termRow('Provider', supplier, 'Delivery-backed'),
    termRow('Model', val.modelId || state.data.methodVersion, `As of ${v.shortDate(state.data.asOf)}`),
  ];
  return `<div class="example-terms d-terms" data-tour="terms"><dl>${rows.join('')}</dl></div>`;
}

function howComputed(p) {
  const val = p.valuation;
  const steps = v.isOption(p)
    ? [`Take the ${v.hoursText(val.remainingHours)} you still have.`,
      `Read the supplier's posted rate for this GPU and region at your account clock, ${v.perHour(val.postedRate)}. No index is used.`,
      `Build the forward from that rate (${val.forward === 'manual' ? 'the supplier’s curve' : 'flat'}) and price the cap over the remaining window and claim-by with the pricing model, one daily caplet at a time.`,
      `Model value = option leg ${v.perHour(val.optionLegPerGpuHour ?? 0)}/GPU-h × ${v.hoursText(val.remainingHours)} = ${v.usd(val.modelValue ?? 0)}. It is indicative and not a bid.`,
      fixedStrike(p) ? 'Billing never uses this figure. A claimed hour bills at the cap.' : 'Billing never uses this figure. Each delivered hour bills at the lower of the cap and the posted rate for that hour.']
    : [`Take the ${v.hoursText(val.remainingHours)} you still have.`,
      `Read the supplier's posted rate for this GPU and region at your account clock, ${v.perHour(val.postedRate)}. No index is used.`,
      'A fixed price holds no option, so it has no model value. Each hour bills at the fixed price.',
      'Cents on the dollar = posted rate ÷ fixed price × 100. Above 100 means you pay less than the posted rate.'];
  return `<details class="d-how"><summary>How this value is computed</summary><ol>${steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>
    <p class="fine">Model ${esc(val.modelId || state.data.methodVersion)}${val.paramsVersion ? `, parameters ${esc(val.paramsVersion)}` : ''}. An estimate, not an appraisal, offer or advice.</p></details>`;
}

function detailActions(p) {
  return p.orderRef ? v.actionBar([{ act: 'order', label: 'Open the order', icon: 'receipt', primary: true }]) : '';
}

function detailHeadline(p, range) {
  const val = p.valuation;
  if (p.phase === 'used') {
    const saving = p.used?.saving ?? 0;
    return `<p class="d-big ${v.tone(saving)}">${esc(v.signedUsd(saving))}</p><p class="d-d-row d-muted">Saved against no cap over the window, each hour at its posted rate. Nothing left to value.</p>`;
  }
  if (!v.isOption(p)) {
    return `<p class="d-big ${v.tone((val.centsOnDollar ?? 100) - 100)}">${esc(v.cents(val.centsOnDollar))}</p>
      <p class="d-d-row"><strong>On the dollar against the posted rate</strong><span class="d-muted">posted ${esc(v.perHour(val.postedRate))} against your ${esc(v.perHour(p.pricePerGpuHour))}</span></p>`;
  }
  const gap = v.optionGap(p);
  const money = gap > 0 ? `posted rate ${v.perHour(gap)} above the cap` : `posted rate ${v.perHour(-gap)} below the cap · not needed yet`;
  return `<p class="d-big ${gap > 0 ? 'is-gain' : 'd-oom'}">${esc(v.signedUsd(val.modelValue))}</p>
    <p class="d-d-row"><strong>${esc(v.VALUE_LABEL)}</strong><span class="${gap > 0 ? 'is-gain' : 'd-oom'}">${esc(money)}</span></p>
    <div class="d-chips">${v.rangeChip(RANGE_LABEL[state.range], range.change)}</div>`;
}

function chartBlock(range) {
  return `<div><div class="p-chart-head"><p class="eyebrow">Model value ${v.tag('model')}</p>
      <div class="p-range-row"><div class="p-ranges" role="group" aria-label="Position chart range">${v.rangeButtons(state.range, 'position')}</div><span class="p-since">${esc(v.rangeCaption(range))}</span></div></div>
    <div class="d-chart-wrap" id="d-detail-chart">${v.positionChart({ ...byId(state.selected), history: range.points })}</div></div>`;
}

function renderDetail() {
  const p = byId(state.selected);
  const box = $('d-detail');
  if (!p) { box.innerHTML = '<p class="d-empty">0 selected. Select a position to see its term sheet and model value.</p>'; return; }
  const live = p.phase !== 'used';
  const range = v.historyRange(p.history || [], state.range);
  const status = v.statusText(p, state.data.asOf);
  const toggle = `<button type="button" class="btn btn-sm btn-icon" data-act="split-toggle" aria-expanded="${state.splitOpen}" aria-controls="d-split-b" aria-label="${state.splitOpen ? 'Collapse' : 'Expand'} the detail panel">${v.icon(state.splitOpen ? 'chevron-down' : 'chevron-up')}</button>`;
  box.classList.toggle('is-collapsed', !state.splitOpen);
  box.innerHTML = `<div class="c-split-h" data-tour="detail-head"><div><p class="eyebrow">1 selected · ${esc(p.id)} · ${esc(v.kindLabel(p.kind))}${p.orderRef ? ` · order ${esc(p.orderRef)}` : ''} ${v.tag(p.orderRef ? 'demo' : 'sample')}</p>
      <h2 id="d-split-h" tabindex="-1">${esc(p.label)}</h2></div>
      <div class="c-acts">${v.statusPill(status.cls, status.text)}${detailActions(p)}${toggle}</div></div>
    <div class="c-split-b" id="d-split-b"${state.splitOpen ? '' : ' hidden'}>
      <div class="c-split-col">
        <div class="d-d-head"><p class="d-d-sub">${esc(p.region)} · ${esc(p.provider?.label || p.neocloud?.name || 'Partner neocloud')}</p>${detailHeadline(p, range)}</div>
        ${live && v.isOption(p) ? chartBlock(range) : ''}
        ${live ? whatIfBlock(p, state.whatIf) : ''}
      </div>
      <div class="c-split-col"><h3 class="d-h3">Term sheet</h3>${termSheet(p)}${howComputed(p)}</div>
    </div>`;
  if (live && v.isOption(p) && state.splitOpen) attachHover($('d-detail-chart'), range.points, point => [v.shortDate(point.date), `Model value ${v.signedUsd(point.value)}`]);
}

function revealDetail() {
  if (window.matchMedia(PHONE).matches) $('d-detail').scrollIntoView({ block: 'start' });
}

function select(id, { scroll = false } = {}) {
  if (!byId(id)) return;
  if (state.selected !== id) state.whatIf = null;
  state.selected = id;
  markSelected();
  renderDetail();
  renderHead();
  if (scroll) revealDetail();
}

/* ---------- alerts ---------- */
function alertItem(alert, full) {
  const read = state.read.has(alert.id);
  const [iconName, toneName] = v.alertLook(alert);
  return `<li class="${read ? 'is-read' : ''}"><span class="d-sev tone-${toneName}">${v.icon(iconName)}</span>
    <div><div class="d-alert-text">${esc(alert.text)}</div><div class="d-meta">${esc(alert.kind)}${read ? ' · read' : ''}</div></div>
    <div class="d-alert-acts">${full ? `<a class="btn btn-sm" href="#${esc(alert.go)}">${v.icon('arrow-right')}<span>View</span></a>` : ''}${read ? '' : `<button type="button" class="btn btn-sm" data-act="read" data-id="${esc(alert.id)}">${v.icon('check')}<span>Mark read</span></button>`}</div></li>`;
}

function renderAlerts() {
  const alerts = allAlerts();
  $('d-alerts-mini').innerHTML = alerts.slice(0, 4).map(a => alertItem(a, false)).join('') || '<li class="d-muted">No alerts.</li>';
  $('d-alerts-full').innerHTML = alerts.map(a => alertItem(a, true)).join('') || '<li class="d-muted">No alerts.</li>';
  const unread = alerts.filter(a => !state.read.has(a.id)).length;
  $('d-badge').textContent = unread;
  $('d-badge').hidden = !unread;
  $('d-badge').setAttribute('aria-label', `${unread} unread`);
  $('d-alerts-mini-count').textContent = unread ? `${unread} unread` : '';
  $('d-alerts-count').textContent = `${unread} unread of ${alerts.length}`;
}

/* ---------- market: posted-rate history and the forward curve in use ---------- */
function rateChart(m) {
  const points = m.history.map(h => ({ date: h.at.slice(0, 10), rate: h.rate }));
  if (points.length < 2) return '<p class="d-muted">Not enough posted rates yet for a chart.</p>';
  return v.lineChart(points, { lines: [{ key: 'rate', cls: 'is-market', label: 'Posted rate' }], height: 170,
    label: `${m.gpuModel} posted rate at ${m.supplier} in ${m.region}, ${points.length} entries from ${v.perHour(points[0].rate)} to ${v.perHour(points.at(-1).rate)} per GPU-hour.` });
}

function forwardTable(m) {
  const rows = m.forward.points.map(f => `<tr><th scope="row">${f.daysAhead ? `${f.daysAhead} days ahead` : 'Today'}</th><td>${esc(v.shortDate(f.date))}</td><td class="r d-num">${esc(v.perHour(f.rate))}</td></tr>`).join('');
  return `<div class="d-scroll"><table class="d-table"><caption class="visually-hidden">Forward curve in use</caption>
    <thead><tr><th scope="col">Horizon</th><th scope="col">Date</th><th scope="col" class="r">Forward, $ per GPU-hour</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="3" class="d-muted">No posted rate yet.</td></tr>'}</tbody></table></div>`;
}

function renderMarket() {
  const markets = state.data.market || [];
  $('d-rates').innerHTML = markets.map((m, i) => `<section class="c-ctr" aria-labelledby="d-rate-${i}">
      <div class="c-ctr-h"><div><h2 id="d-rate-${i}">${esc(`${m.gpuModel} · ${m.region} · ${m.supplier}`)}</h2><p>${esc(m.forward.type === 'manual' ? 'Forward from the supplier’s published curve.' : 'Forward flat at the latest posted rate, the default when the supplier publishes no curve.')}</p></div></div>
      <div class="c-ctr-b"><div class="d-chart-wrap">${rateChart(m)}</div>${forwardTable(m)}</div></section>`).join('')
    || '<p class="d-empty">No markets on this account yet.</p>';
}

/* ---------- provider ---------- */
// Next Saturday (weekend) or Monday (week) at 00:00 UTC that is at least 48 hours away, to satisfy the quote rules.
function nextWindow(kind) {
  const earliest = Date.now() + 2 * DAY_MS + 3600000;
  const target = kind === 'weekend' ? 6 : 1;
  const day = new Date(earliest);
  let start = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  while (start < earliest || new Date(start).getUTCDay() !== target) start += DAY_MS;
  const hours = kind === 'weekend' ? 48 : 168;
  return { start: new Date(start).toISOString(), end: new Date(start + hours * 3600000).toISOString(), hours };
}

async function fetchQuote(params) {
  if (state.stale) return { premium: v.PLACEHOLDER_PREMIUM, placeholder: 'Quotes paused · posted rate is 3 days old' };
  try {
    const response = await fetch(`/api/quote?${new URLSearchParams(params)}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS) });
    if (response.ok) {
      const quote = await response.json();
      const perHour = quote.fee?.perGpuHour;
      if (Number.isFinite(perHour)) return { premium: perHour, quote, placeholder: null, computeMs: Number.isFinite(quote.computeMs) ? quote.computeMs : null };
    }
    return { premium: v.PLACEHOLDER_PREMIUM, placeholder: response.status === 501 ? 'Pricing engine not connected' : 'Quote unavailable' };
  } catch {
    return { premium: v.PLACEHOLDER_PREMIUM, placeholder: 'Quote unavailable' };
  }
}

const seg = (key, options) => `<div class="d-seg" role="group">${options.map(([value, label]) => `<button type="button" data-act="pick" data-key="${key}" data-value="${value}" aria-pressed="${String(state.provider[key]) === String(value)}">${esc(label)}</button>`).join('')}</div>`;
const placeholderFlag = quote => (quote.placeholder ? `<span class="d-flag">${esc(quote.placeholder)} · placeholder fee ${esc(v.perHour(v.PLACEHOLDER_PREMIUM))}/GPU-h</span>` : '');
const chip = (rate, factor, prefix) => `${prefix} · ${v.perHour(v.roundTo(rate * factor, 0.05))}`;
const calcRows = rows => `<dl>${rows.map(([t, d], i) => `<div${i === rows.length - 1 ? ' class="is-total"' : ''}><dt>${esc(t)}</dt><dd>${esc(d)}</dd></div>`).join('')}</dl>`;

function scenarioTable(rows) {
  return `<div class="d-scroll"><table class="d-table"><caption class="visually-hidden">Renting at market only against selling the cap</caption>
    <thead><tr><th scope="col">Scenario</th><th scope="col" class="r">Posted rate</th><th scope="col" class="r">Booked</th><th scope="col" class="r">Market only</th><th scope="col" class="r">With the cap</th><th scope="col">Better</th></tr></thead>
    <tbody>${rows.map(r => `<tr><th scope="row">${esc(r.name)}<span class="d-sub">${r.used ? 'Cap used · block 100% rented' : 'Cap unused'}</span></th><td class="r d-num">${esc(v.perHour(r.price))}</td><td class="r d-num">${v.percent(r.fill)}</td><td class="r d-num">${esc(v.dollars(r.market))}</td><td class="r d-num">${esc(v.dollars(r.withCap))}</td><td><span class="d-win${r.winner === 'cap' ? ' is-cap' : ''}">${r.winner === 'cap' ? 'Sell the cap' : 'Market only'}</span></td></tr>`).join('')}</tbody></table></div>`;
}

async function renderProvider() {
  const pv = state.data.provider;
  if (!pv || pv.postedRate == null) { $('d-provider').innerHTML = '<p class="d-empty">The provider view needs a posted rate for the sample provider.</p>'; return; }
  const ps = state.provider;
  const rate = pv.postedRate;
  const gpus = ps.block === 'all' ? pv.idleWeekend.gpus : Number(ps.block);
  const win = nextWindow(ps.window);
  const gpuHours = gpus * win.hours;
  const strike = v.roundTo(rate * ps.cap, 0.05);
  const floor = v.roundTo(rate * ps.floor, 0.05);
  const collarCap = v.roundTo(rate * ps.collarCap, 0.05);
  const base = { gpu: pv.gpu, count: String(Math.min(gpus, 256)), start: win.start, end: win.end, region: pv.region, config: pv.config };
  const monthStart = Date.parse(nextWindow('week').start);
  const collarBase = { ...base, count: '256', start: new Date(monthStart).toISOString(), end: new Date(monthStart + 30 * DAY_MS).toISOString() };
  const [capQuote, putQuote, callQuote] = await Promise.all([
    fetchQuote({ ...base, type: 'call', strike: strike.toFixed(2) }),
    fetchQuote({ ...collarBase, type: 'put', strike: floor.toFixed(2) }),
    fetchQuote({ ...collarBase, type: 'call', strike: collarCap.toFixed(2) }),
  ]);
  if (state.screen !== 'provider') return;
  const rows = v.providerScenarios({ rate, strike, premium: capQuote.premium, gpuHours });
  const c = v.collar({ floor, putPremium: putQuote.premium, callPremium: callQuote.premium, gpuHours: pv.units * 30 * 24, units: pv.units });
  const net = `${c.netPerHour < 0 ? '−' : ''}${v.perHour(Math.abs(c.netPerHour))}${c.netPerHour < 0 ? ' (a credit)' : ''}`;
  $('d-provider').innerHTML = `
    <section class="c-ctr" aria-labelledby="d-pv-1"><div class="c-ctr-h"><div><h2 id="d-pv-1">1 · Pick the block and the cap</h2><p>${esc(pv.name)} ${v.tag('sample')}</p></div></div><div class="d-step">
      <div class="d-pick"><span>Block</span>${seg('block', [['all', `All idle weekend GPUs (${pv.idleWeekend.gpus})`], ['64', '64 GPUs'], ['128', '128 GPUs']])}</div>
      <div class="d-pick"><span>Window</span>${seg('window', [['weekend', 'Next weekend · 48 h'], ['week', 'Next week · 168 h']])}</div>
      <div class="d-pick"><span>Cap price</span>${seg('cap', [[1, chip(rate, 1, 'Posted rate')], [1.1, chip(rate, 1.1, '+10%')], [1.2, chip(rate, 1.2, '+20%')]])}</div>
      <p class="fine">${pv.units.toLocaleString('en-US')} ${esc(pv.gpu)} ${esc(pv.config)} in ${esc(pv.region)} · ${v.percent(pv.utilisation)} utilised · posted rate ${esc(v.perHour(rate))}/GPU-h. Window ${esc(v.utcStamp(win.start))} to ${esc(v.utcStamp(win.end))}.</p>
      ${scenarioTable(rows)}
      <p class="fine">With the cap, income is the fee plus either the market rental (cap unused) or the whole block at the cap price (cap used).</p>
    </div></section>
    <div class="c-stack">
      <div class="d-result"><p class="eyebrow">Fee income, held then released ${v.tag('model')}</p><strong>${esc(v.dollars(capQuote.premium * gpuHours))}</strong>
        <p>${esc(v.perHour(capQuote.premium))}/GPU-h on ${esc(v.hoursText(gpuHours))} · cap ${esc(v.perHour(strike))}/GPU-h · Dodona's share comes out of it</p>${placeholderFlag(capQuote)}${capQuote.computeMs != null ? `<p class="d-quote-ms">priced in ${esc(capQuote.computeMs < 10 ? capQuote.computeMs.toFixed(1) : Math.round(capQuote.computeMs))} ms</p>` : ''}</div>
      <section class="c-ctr" aria-labelledby="d-pv-2"><div class="c-ctr-h"><div><h2 id="d-pv-2">2 · Price a floor, indicative</h2><p>A floor is quoted as an indication only and cannot be booked yet.</p></div></div><div class="d-step">
        <div class="d-pick"><span>Floor price</span>${seg('floor', [[1, chip(rate, 1, 'Today')], [0.9, chip(rate, 0.9, '−10%')], [0.8, chip(rate, 0.8, '−20%')]])}</div>
        <div class="d-pick"><span>Cap price sold to pay for it</span>${seg('collarCap', [[1.1, chip(rate, 1.1, '+10%')], [1.2, chip(rate, 1.2, '+20%')], [1.3, chip(rate, 1.3, '+30%')]])}</div>
        <div class="d-calc">${calcRows([['Floor fee, indicative', `${v.perHour(putQuote.premium)}/GPU-h`], ['Cap fee you would receive', `${v.perHour(callQuote.premium)}/GPU-h`],
          ['Net cost per GPU-hour', net], ['Net for 30 days, whole fleet', v.dollars(c.netTotal)]])}
          ${placeholderFlag(putQuote.placeholder ? putQuote : callQuote)}</div>
      </div></section>
      <div class="d-lender-card"><p class="eyebrow">For your lender</p><p>Revenue a floor would protect per month</p><strong>${esc(v.dollars(c.protectedPerMonth))}</strong>
        <p class="fine">Floor ${esc(v.perHour(floor))} × ${pv.units.toLocaleString('en-US')} GPUs × 720 h at full utilisation. A price floor protects the rate on hours sold, not the volume.</p></div>
    </div>`;
}

/* ---------- lender ---------- */
function renderLender() {
  const t = state.data.lender;
  const kv = rows => rows.map(([term, value, note]) => `<div class="d-kpi"><dt>${esc(term)}</dt><dd>${esc(value)}<small>${esc(note)}</small></dd></div>`).join('');
  $('d-lender-sum').innerHTML = t ? kv([
    ['Fee income held', v.usd(t.feeHeld), 'On open contracts, not yet released to the borrowers'],
    ['Fee income released', v.usd(t.feeReleased), 'Advances at booking plus releases at settlement or lapse'],
    ['GPU-hours committed, held', v.gpuHours(t.gpuHoursHeld), 'Still to be delivered on open contracts'],
    ['GPU-hours released', v.gpuHours(t.gpuHoursReleased), 'Delivered on settled contracts'],
    ['Loan balance', v.usd(t.loanBalance), `${t.contracts} contracts across ${state.data.fleets.length} facilities`],
  ]) : '<p class="d-muted">No facilities on this account.</p>';
  $('d-fleets').innerHTML = (state.data.fleets || []).map(f => `<tr><th scope="row">${esc(f.label)}</th><td>${f.units.toLocaleString('en-US')} ${esc(f.gpu)}</td><td>${esc(f.supplier || f.supplierId || '—')}</td>
    <td class="r d-num">${esc(v.usd(f.loanBalance))}</td><td class="r d-num">${esc(v.usd(f.book.feeHeld))}</td><td class="r d-num">${esc(v.usd(f.book.feeReleased))}</td>
    <td class="r d-num">${esc(v.gpuHours(f.book.gpuHoursHeld))}</td><td class="r d-num">${esc(v.gpuHours(f.book.gpuHoursReleased))}</td><td class="r d-num">${f.book.contracts}</td></tr>`).join('') || '<tr><td colspan="9" class="d-muted">No facilities on this account.</td></tr>';
}

/* ---------- CSV exports ---------- */
const saveCsv = plat.saveCsv;

function downloadCsv() {
  const lines = [['Facility', 'GPU', 'Units', 'Installed', 'Supplier', 'Loan balance USD', 'Fee held USD', 'Fee released USD', 'GPU-hours held', 'GPU-hours released', 'Contracts', 'As of']];
  for (const f of state.data.fleets || []) {
    lines.push([f.label, f.gpu, f.units, f.installedOn, f.supplier || f.supplierId || '', Math.round(f.loanBalance), f.book.feeHeld.toFixed(2), f.book.feeReleased.toFixed(2), Math.round(f.book.gpuHoursHeld), Math.round(f.book.gpuHoursReleased), f.book.contracts, state.data.asOf]);
  }
  saveCsv(lines, `dodona-facilities-${state.data.asOf}.csv`, 'CSV downloaded.');
}

function positionsCsv() {
  const lines = [['Position', 'Order', 'Type', 'GPU', 'Count', 'Region', 'Window start UTC', 'Window end UTC', 'Price USD per GPU-hour', 'Posted rate USD per GPU-hour', 'GPU-hours left', 'Model value USD', 'Cents on the dollar', 'Status', 'Model']];
  for (const p of positions()) {
    const val = p.valuation;
    lines.push([p.id, p.orderRef || '', v.kindLabel(p.kind), p.gpu, p.count, p.region, p.start, p.end, p.pricePerGpuHour, val.postedRate ?? '', Math.round(val.remainingHours), p.phase === 'used' || val.modelValue == null ? '' : val.modelValue.toFixed(2), val.centsOnDollar == null ? '' : val.centsOnDollar.toFixed(1), v.statusText(p, state.data.asOf).text, val.modelId || state.data.methodVersion]);
  }
  saveCsv(lines, `dodona-positions-${state.data.asOf}.csv`, 'CSV downloaded.');
}

function billingCsv() {
  const lines = [['Invoice', 'Month', 'Fees USD', "Of which Dodona's share USD", 'Total USD', 'Status', 'Positions']];
  for (const row of v.billingMonths(positions(), state.data.asOf)) {
    lines.push([row.id, row.month, row.fees.toFixed(2), row.platformFee.toFixed(2), row.total.toFixed(2), row.status, row.positions.join(' ')]);
  }
  saveCsv(lines, `dodona-billing-${state.data.asOf}.csv`, 'Billing CSV downloaded.');
}

const exportCsv = () => (state.screen === 'lender' ? downloadCsv() : state.screen === 'settings' ? billingCsv() : positionsCsv());

/* ---------- settings ---------- */
function termsCopy() {
  const transfer = Math.round((state.data.feeRates?.resale_fee_rate ?? 0.05) * 100);
  return [
    ['Price cap', 'Each delivered hour is billed at the lower of the cap and the supplier’s posted rate for that hour.'],
    ['Fixed-strike cap', 'For a supplier with no posted on-demand rate. A claimed hour is billed at the cap rate.'],
    ['Claim-by', 'Claim all of the GPUs, or part of them in whole nodes, by the claim-by time. Claimed hours are take-or-pay. Unclaimed GPUs lapse and their fee is kept.'],
    ['Fee', 'You pay one fee, and Dodona’s share comes out of what the supplier receives. It is held, released to the supplier as the contract runs, and non-refundable unless the contract’s schedule says otherwise.'],
    ['Transfer', `Before claim-by you can transfer a contract to a named account, and the new holder takes delivery on the same terms. Dodona’s share is ${transfer}% of the transfer price.`],
    ['Fixed price', 'One price per GPU-hour for the window, with a deposit held at booking and credited against the bills.'],
    ['Price floor', 'Quoted as an indication only. It cannot be booked yet, so send a quote request instead.'],
  ];
}

function renderSettings() {
  const s = state.session;
  const domain = s.email.split('@')[1] || 'example.com';
  const kv = rows => `<dl class="d-kv">${rows.map(([t, d]) => `<div><dt>${esc(t)}</dt><dd>${esc(d)}</dd></div>`).join('')}</dl>`;
  const now = new Date(state.data.asOf.slice(0, 10) + 'T00:00:00Z');
  const nextInvoice = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const head = (id, title, desc, action = '') => `<div class="c-ctr-h"><div><h2 id="${id}">${title}</h2>${desc ? `<p>${desc}</p>` : ''}</div>${action}</div>`;
  const smallBtn = (attrs, iconName, label) => `<button type="button" class="btn btn-sm" ${attrs}>${v.icon(iconName)}<span>${esc(label)}</span></button>`;
  $('d-settings').innerHTML = `
    <section class="c-ctr c-s6" aria-labelledby="d-set-org">${head('d-set-org', 'Organisation', 'Who this account belongs to.')}${kv([['Name', s.company], ['KYB status', s.kyb === 'verified' ? 'Verified' : s.kyb === 'rejected' ? 'Rejected' : 'Pending'], ['Role', ROLE_TEXT[s.role] || s.role], ['Account', `•••• ${accountDigits()}`]])}</section>
    <section class="c-ctr c-s6" aria-labelledby="d-set-team">${head('d-set-team', 'Team <span class="c-count">2</span>', 'People who can see and act on positions.', smallBtn('data-toast="Invite sent."', 'plus', 'Invite'))}
      <div class="d-scroll"><table class="d-table"><thead><tr><th scope="col">Member</th><th scope="col">Role</th></tr></thead><tbody>
        <tr><td>${esc(s.email)}</td><td>Admin</td></tr><tr><td>finance@${esc(domain)}</td><td>Finance</td></tr></tbody></table></div></section>
    <section class="c-ctr c-s12" aria-labelledby="d-set-bill">${head('d-set-bill', `${v.icon('receipt', 'c-h-ic')}Billing ${v.tag('demo')}`, `Next invoice ${esc(v.shortDate(nextInvoice))} · fees are held and released by an independent agent · Dodona never holds funds.`, smallBtn('data-act="billing-csv"', 'download', 'Export CSV'))}
      <div class="c-ctr-b">${v.billingPanel(positions(), state.data.asOf)}</div></section>
    <section class="c-ctr c-s12" aria-labelledby="d-set-stmt">${head('d-set-stmt', `${v.icon('file-text', 'c-h-ic')}Statements ${v.tag('demo')}`, 'Fees, compute bills, refunds and payouts by month.', `<a class="btn btn-sm" href="/api/statements.csv" download>${v.icon('download')}<span>Download CSV</span></a>`)}
      <div id="d-statements"></div></section>
    <section class="c-ctr c-s6" aria-labelledby="d-set-note">${head('d-set-note', 'Notifications', 'Email alerts for this account. They land in the Emails screen.')}<div class="d-toggles">
      <label class="d-toggle">Posted-rate moves over 3% on my GPUs<input type="checkbox" checked></label>
      <label class="d-toggle">Claim-by deadlines, 3 days before<input type="checkbox" checked></label></div></section>
    <section class="c-ctr c-s6" aria-labelledby="d-set-api">${head('d-set-api', 'API', 'Read positions and values from your own tools.', smallBtn('data-toast="API key created. It is shown once."', 'plus', 'Create key'))}
      ${kv([['Read key', 'dod_test_••••••••7f3a'], ['Scope', 'Positions and values, read only'], ['Endpoint', '/api/portfolio']])}</section>
    <section class="c-ctr c-s6" aria-labelledby="d-set-terms">${head('d-set-terms', 'How terms settle', 'The words used across this console.')}
      ${kv(termsCopy())}</section>
    <section class="c-ctr c-s6" aria-labelledby="d-set-demo">${head('d-set-demo', `Scenarios ${v.tag('demo')}`, 'What-if views for this page only. The date in the top bar moves the account itself.')}<div class="d-scenarios">
      <button type="button" class="btn btn-sm" data-act="scenario" data-id="stale" aria-pressed="${state.stale}">${v.icon('clock')}<span>Stale rate · posted rate 3 days old, quotes paused</span></button>
      <button type="button" class="btn btn-sm" data-act="scenario" data-id="shortfall" aria-pressed="${state.shortfall}">${v.icon('triangle-alert')}<span>Delivery shortfall · a position in its window</span></button></div></section>
    <section class="c-ctr c-s6" aria-labelledby="d-set-session">${head('d-set-session', 'Session', '')}<div class="c-ctr-b"><p>Signed in as ${esc(s.email)}.</p>
      <p class="c-acts c-note">${smallBtn('data-act="sign-out"', 'log-out', 'Sign out')}</p></div></section>`;
  applyBars($('d-settings'));
  plat.renderStatements($('d-statements'));
}

/* ---------- routing and page header ---------- */
function parseHash() {
  const [screen, id] = location.hash.replace(/^#/, '').split('/');
  return { screen: SCREENS.includes(screen) ? screen : null, id: id ? decodeURIComponent(id) : null };
}

const defaultScreen = () => ({ provider: 'provider', lender: 'lender' }[state.session?.role] || 'overview');

function renderHead() {
  const [crumb, title, desc] = PAGES[state.screen];
  const trail = state.screen === 'positions' && state.selected
    ? `<a href="#positions">${esc(crumb)}</a><span aria-hidden="true">/</span><span aria-current="page">${esc(state.selected)}</span>`
    : `<span aria-current="page">${esc(crumb)}</span>`;
  document.querySelector('.c-crumbs').innerHTML = `<a href="#overview">Console</a><span aria-hidden="true">/</span>${trail}`;
  $('d-title').textContent = title;
  $('d-desc').textContent = desc;
  document.title = `${crumb} · Console — Dodona`;
}

function route() {
  if (!state.session || !state.data) return;
  closeMenus();
  $('d-rail').classList.remove('is-more');
  $('d-nav-more').setAttribute('aria-expanded', 'false');
  const { screen, id } = parseHash();
  state.screen = screen || defaultScreen();
  $('main').dataset.screen = state.screen;
  document.querySelectorAll('[data-screens]').forEach(section => { section.hidden = !section.dataset.screens.split(' ').includes(state.screen); });
  document.querySelectorAll('.d-rail [data-nav]').forEach(link => {
    if (link.dataset.nav === state.screen) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  renderHead();
  if (state.screen === 'market') renderMarket();
  if (state.screen === 'provider') renderProvider();
  if (state.screen === 'lender') renderLender();
  if (state.screen === 'settings') renderSettings();
  if (state.screen === 'emails') plat.renderEmails($('d-mails'), $('d-mail-count'));
  if (state.screen === 'positions' && id && byId(id)) { state.splitOpen = true; select(id, { scroll: true }); }
  else if (screen) window.scrollTo(0, 0);
}

/* ---------- menus ---------- */
function closeMenus(except) {
  document.querySelectorAll('.c-menu:not([hidden])').forEach(menu => {
    if (menu === except) return;
    menu.hidden = true;
    document.querySelector(`[aria-controls="${menu.id}"]`)?.setAttribute('aria-expanded', 'false');
  });
}

function toggleMenu(button) {
  const menu = $(button.getAttribute('aria-controls'));
  if (!menu) return;
  closeMenus(menu);
  if (!menu.hidden) { menu.hidden = true; button.setAttribute('aria-expanded', 'false'); return; }
  menu.hidden = false;
  button.setAttribute('aria-expanded', 'true');
  const box = button.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const below = box.bottom + 4 + height <= window.innerHeight;
  menu.style.setProperty('--menu-left', `${Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8))}px`);
  menu.style.setProperty('--menu-top', `${below ? box.bottom + 4 : Math.max(8, box.top - height - 4)}px`);
  menu.querySelector('[role=menuitem]')?.focus({ preventScroll: true });
}

/* ---------- data refresh ---------- */
async function refresh() {
  state.data = await plat.loadPortfolio();
  if (!byId(state.selected)) state.selected = firstSelection();
  renderAccount();
  renderOverview();
  renderLedger();
  renderDetail();
  renderAlerts();
  route();
}

function runScenario(id) {
  if (id === 'stale') {
    state.stale = !state.stale;
    $('d-stale').hidden = !state.stale;
  } else {
    state.shortfall = !state.shortfall;
    renderLedger();
    renderDetail();
    renderAlerts();
  }
  renderSettings();
  toast(id === 'stale' ? (state.stale ? 'Stale rate scenario on. Quotes pause until the supplier posts a fresh rate.' : 'Stale rate scenario off. Quotes resume.') : (state.shortfall ? 'Delivery shortfall scenario on.' : 'Delivery shortfall cleared.'));
}

// Row and panel actions open the split panel on that position first; "Open the order" goes to its order page.
function positionAction(act, button) {
  const fromRow = button.dataset.pos;
  if (fromRow) select(fromRow);
  state.splitOpen = true;
  const p = byId(state.selected);
  if (act === 'order' && p?.orderRef) { location.assign(`/orders/${encodeURIComponent(p.orderRef)}`); return; }
  renderDetail();
  if (fromRow) revealDetail();
  $('d-split-h')?.focus({ preventScroll: !window.matchMedia(PHONE).matches });
}

function onClick(event) {
  if (!event.target.closest('.c-menu, [data-act="more"]')) closeMenus();
  const target = event.target.closest('button, [data-row]');
  if (!target) return;
  if (target.dataset.toast) { toast(target.dataset.toast); return; }
  if (target.dataset.row) { if (!event.target.closest('a')) select(target.dataset.row); return; }
  if (target.dataset.range) { state.range = target.dataset.range; renderPortfolioChart(); renderDetail(); return; }
  switch (target.dataset.act) {
    case 'more': toggleMenu(target); break;
    case 'view': case 'order': closeMenus(); positionAction(target.dataset.act, target); break;
    case 'split-toggle': state.splitOpen = !state.splitOpen; renderDetail(); document.querySelector('[data-act="split-toggle"]')?.focus(); break;
    case 'scenario': runScenario(target.dataset.id); break;
    case 'stale-dismiss': state.stale = false; $('d-stale').hidden = true; if (state.screen === 'settings') renderSettings(); break;
    case 'read': state.read.add(target.dataset.id); writeJson(READ_KEY, [...state.read]); renderAlerts(); break;
    case 'pick': state.provider[target.dataset.key] = ['block', 'window'].includes(target.dataset.key) ? target.dataset.value : Number(target.dataset.value); renderProvider(); break;
    case 'export': exportCsv(); break;
    case 'billing-csv': billingCsv(); break;
    case 'sign-out': signOut(); break;
    default: break;
  }
}

// Rows: Enter and Space select, arrow keys move between rows and carry the selection. Menus: Escape closes, arrows move.
function onKeydown(event) {
  if (event.key === 'Escape') {
    const open = document.querySelector('.c-menu:not([hidden])');
    if (open) { closeMenus(); document.querySelector(`[aria-controls="${open.id}"]`)?.focus(); return; }
  }
  const item = event.target.closest?.('[role=menuitem]');
  if (item && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    const items = [...item.parentElement.querySelectorAll('[role=menuitem]')];
    items[(items.indexOf(item) + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
    return;
  }
  const row = event.target.closest?.('[data-row]');
  if (!row || event.target !== row) return;
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(row.dataset.row, { scroll: true }); }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
    if (next?.dataset.row) { next.focus(); select(next.dataset.row); }
  }
}

// The posted-rate slider: billed rate, saving against no cap and the net after the fee at the chosen rate.
function onInput(event) {
  if (event.target.id !== 'd-whatif') return;
  state.whatIf = Number(event.target.value);
  const w = whatIfParts(byId(state.selected), state.whatIf);
  $('d-whatif-label').innerHTML = w.label;
  $('d-whatif-chart').innerHTML = w.chart;
  $('d-whatif-out').innerHTML = w.out;
}

/* ---------- start ---------- */
function showSignIn(account) {
  $('d-content').hidden = true;
  $('d-signin').hidden = false;
  if (account?.off) $('d-signin').innerHTML = '<p class="p-off">The platform is off on this server.</p>';
  else $('d-signin').querySelectorAll('[data-demo]').forEach(button => button.addEventListener('click', () => openDemo(button.dataset.demo, button, $('d-signin-err'))));
}

function firstSelection() {
  const fromHash = parseHash().id;
  if (fromHash && byId(fromHash)) return fromHash;
  const list = positions();
  return (list.find(p => v.isOption(p) && p.phase !== 'used') || list.find(p => p.phase !== 'used') || list[0])?.id;
}

function wireEvents() {
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('scroll', () => closeMenus(), { capture: true, passive: true });
  window.addEventListener('resize', () => closeMenus());
  window.addEventListener('hashchange', route);
  $('d-read-all').addEventListener('click', () => { allAlerts().forEach(a => state.read.add(a.id)); writeJson(READ_KEY, [...state.read]); renderAlerts(); });
}

async function start() {
  document.documentElement.classList.remove('no-js');
  wireNavMore();
  let account;
  try { account = await loadAccount(); } catch (error) { toast(error.message); return; }
  if (!account || account.off) { showSignIn(account); document.body.dataset.portfolio = 'gate'; return; }
  state.session = plat.sessionOf(account);
  state.read = new Set(readJson(READ_KEY) || []);
  mountShell(account, {
    onChange: async acct => {
      state.session = plat.sessionOf(acct);
      try { await refresh(); } catch (error) { toast(error.message); }
    },
  });
  wireEvents();
  try {
    state.data = await plat.loadPortfolio();
  } catch (error) {
    toast(`Values could not be loaded. ${error.message}`);
    return;
  }
  state.selected = firstSelection();
  renderAccount();
  renderOverview();
  renderLedger();
  renderDetail();
  renderAlerts();
  route();
  document.body.dataset.portfolio = 'loaded';
}

start();
