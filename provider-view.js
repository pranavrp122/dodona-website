/** Pure renderers for the provider portal: response normalisers, capacity, the fee held against released, the advance tier, contracts by stage, exposure by day, settlements, ledger releases and the event log. Imported by the browser script and by tests. */
import { escapeHtml, icon, pill, shortDate } from './dashboard-view.js';

export { escapeHtml };

const MINUS = '−';
export const SCREENS = ['overview', 'orders', 'contracts', 'settlements', 'integration', 'settings'];
export const PAGES = {
  overview: ['Overview', 'Capacity, the fee held and released, your advance tier and what is coming up.'],
  orders: ['Orders', 'Contracts booked on your capacity, waiting for a claim, claimed or delivering, and closed.'],
  contracts: ['Contracts', 'Every contract sold on your capacity and your exposure by day.'],
  settlements: ['Settlements and payouts', 'The statement for every closed contract and each amount released to you through the escrow agent.'],
  integration: ['Integration', 'Every webhook Dodona sent your neocloud, with the API keys and the endpoint they go to.'],
  settings: ['Settings', 'Advance tiers and company details.'],
};
export const SCENARIOS = ['market', 'rise', 'fall', 'spike', 'flat'];

/* ---------- formatting ---------- */
export function money(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  const text = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? MINUS : ''}$${text}`;
}
export const rate = value => (value == null || !Number.isFinite(Number(value)) ? '—' : `$${Number(value).toFixed(2)}/GPU-h`);
export const int = value => (value != null && Number.isFinite(Number(value)) ? Math.round(Number(value)).toLocaleString('en-US') : '—');
export const pct = value => (value != null && Number.isFinite(Number(value)) ? `${Math.round(Number(value) * 100)}%` : '—');
export const dateText = iso => (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(iso) ? shortDate(iso) : '—');
export const stamp = iso => (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? `${shortDate(iso)}, ${iso.slice(11, 16)} UTC` : dateText(iso));
export const windowText = (start, end) => `${dateText(start)} to ${dateText(end)}`;
const gpuChip = gpu => `<span class="d-gpu d-gpu-${escapeHtml(String(gpu || '').replace(/[^A-Za-z0-9]/g, ''))}">${escapeHtml(gpu || '—')}</span>`;
const empty = (text, cols) => (cols ? `<tr><td colspan="${cols}" class="d-empty">${escapeHtml(text)}</td></tr>` : `<p class="d-empty">${escapeHtml(text)}</p>`);

/* ---------- normalisers ---------- */
const list = (data, ...keys) => {
  if (Array.isArray(data)) return data;
  for (const key of keys) if (Array.isArray(data?.[key])) return data[key];
  return [];
};
const num = (...values) => { for (const v of values) if (v != null && v !== '' && Number.isFinite(Number(v))) return Number(v); return null; };

export const KIND_TEXT = { cap: 'Price cap', fixed: 'Fixed price', lock: 'Fixed price' };

/** One contract on the neocloud, as GET /api/provider/orders, /contracts and /settlements return it. */
export function normalizeContract(c = {}) {
  const s = c.statement;
  return {
    id: String(c.id ?? ''), ref: String(c.orderRef ?? c.id ?? ''), kind: c.kind === 'fixed' ? 'fixed' : 'cap', status: String(c.status ?? 'booked'),
    buyer: (typeof c.buyer === 'string' ? c.buyer : c.buyer?.company) || 'A Dodona buyer', gpu: c.gpu ?? '', region: c.region ?? '',
    gpus: num(c.gpus) ?? 0, claimedGpus: num(c.claimedGpus) ?? 0, claimIncrementGpus: num(c.claimIncrementGpus) ?? 1,
    start: c.start ?? '', end: c.end ?? '', claimBy: c.claimBy ?? null, rate: num(c.capRate, c.fixedRate), referenceType: c.referenceType ?? null,
    feeTotal: num(c.feeTotal) ?? 0, supplierFee: num(c.supplierFee) ?? 0, deposit: num(c.deposit) ?? 0,
    feeHeld: num(c.feeHeld) ?? 0, feeReleased: num(c.feeReleased) ?? 0, advanceFraction: num(c.advanceFraction) ?? 0,
    statement: s ? {
      billed: num(s.billed) ?? 0, deliveredGpuHours: num(s.deliveredGpuHours) ?? 0, claimedGpuHours: num(s.claimedGpuHours) ?? 0,
      supplierPaid: num(s.supplierPaid) ?? 0, feeRefund: num(s.feeRefund) ?? 0, makeWhole: num(s.makeWhole) ?? 0, receivable: num(s.receivable) ?? 0, failed: Boolean(s.failed),
    } : null,
  };
}
export const normalizeContracts = data => list(data, 'contracts', 'settlements').map(normalizeContract);

/** Contracts by stage: booked and waiting for a claim, claimed or delivering, and closed (settled, lapsed or cancelled). */
export function bucketOrders(data = {}) {
  return {
    booked: list(data.booked).map(normalizeContract),
    active: list(data.active).map(normalizeContract),
    closed: [...list(data.settled), ...list(data.closed)].map(normalizeContract),
  };
}

export function normalizeOverview(data = {}) {
  const capacity = list(data.capacity ?? data, 'capacity', 'rows').map(c => {
    const total = num(c.total) ?? 0, reserved = num(c.reserved, c.held) ?? 0;
    return { gpu: c.gpu ?? '', region: c.region ?? '', total, reserved, free: num(c.free) ?? Math.max(0, total - reserved) };
  });
  const bucket = b => ({ advances: num(b?.advances) ?? 0, releasedAtSettlement: num(b?.releasedAtSettlement) ?? 0, depositsForfeited: num(b?.depositsForfeited) ?? 0 });
  const tier = data.advanceTier ?? {};
  return {
    neocloud: data.neocloud ?? null,
    capacity,
    fees: { held: num(data.fees?.held) ?? 0, released: num(data.fees?.released) ?? 0 },
    advanceTier: { cleanDeliveries: num(tier.cleanDeliveries) ?? 0, fraction: num(tier.fraction) ?? 0, next: tier.next ?? null, tiers: list(tier.tiers) },
    income: { month: bucket(data.income?.thisMonth), toDate: bucket(data.income?.toDate) },
    nextDeliveries: list(data.nextDeliveries).map(normalizeContract),
    awaitingClaim: num(data.awaitingClaim) ?? 0,
  };
}

/** One day of GET /api/provider/exposure. */
export const normalizeExposure = data => list(data, 'days').map(d => ({
  day: d.day ?? '', reservedGpus: num(d.reservedGpus) ?? 0, claimedGpus: num(d.claimedGpus) ?? 0, cappedNotional: num(d.cappedNotional) ?? 0,
  feeHeld: num(d.feeHeld) ?? 0, feeReleased: num(d.feeReleased) ?? 0, contracts: num(d.contracts) ?? 0,
}));

export function normalizeSettings(data = {}) {
  const n = data.neocloud ?? data.settings ?? data;
  return { webhookUrl: data.webhookUrl ?? n.webhookUrl ?? '', apiKeys: Array.isArray(data.apiKeys) ? data.apiKeys : [], company: data.company ?? null, name: n.name ?? null };
}

/* ---------- overview ---------- */
export function capacityRows(capacity) {
  if (!capacity.length) return empty('No capacity registered for this neocloud.');
  return `<ul class="p-cap">${capacity.map(c => {
    const share = c.total > 0 ? Math.min(100, Math.round((c.reserved / c.total) * 100)) : 0;
    return `<li class="p-cap-row">
      <div class="p-cap-top"><span class="p-cap-name">${gpuChip(c.gpu)}<span>${escapeHtml(c.region)}</span></span>
        <span class="p-cap-nums"><b>${int(c.free)}</b> free of ${int(c.total)} GPUs</span></div>
      <div class="c-bar" role="img" aria-label="${escapeHtml(`${int(c.reserved)} of ${int(c.total)} ${c.gpu} reserved in ${c.region}`)}"><i class="is-cap" data-w="${share}"></i></div>
      <span class="p-cap-sub">${int(c.reserved)} reserved · ${share}% held</span>
    </li>`;
  }).join('')}</ul>`;
}

/** The fee held in escrow on open contracts against the fee released to you, as a bar and two figures. */
export function feeSplit(fees) {
  const total = fees.held + fees.released;
  const share = total > 0 ? Math.round((fees.released / total) * 100) : 0;
  return `<div class="c-ctr-b p-fees">
    <div class="c-bar" role="img" aria-label="${escapeHtml(`${money(fees.released)} released and ${money(fees.held)} held`)}"><i class="is-cap" data-w="${share}"></i></div>
    <dl class="p-fee-dl"><div><dt>Released to you</dt><dd>${money(fees.released)}</dd></div><div><dt>Held until delivery</dt><dd>${money(fees.held)}</dd></div></dl>
  </div>`;
}

export function incomeList(income) {
  const row = (label, sub, a, b) => `<div><dt>${escapeHtml(label)}<span>${escapeHtml(sub)}</span></dt><dd>${money(a)}<small>${money(b)} to date</small></dd></div>`;
  const sum = b => b.advances + b.releasedAtSettlement + b.depositsForfeited;
  return `<dl class="p-income">
    ${row('Advances at booking', 'Your share of the fee, paid when a buyer books', income.month.advances, income.toDate.advances)}
    ${row('Released at close', 'The rest of the fee and the compute bill, at settlement, lapse or cancellation', income.month.releasedAtSettlement, income.toDate.releasedAtSettlement)}
    ${row('Deposits forfeited', 'When a fixed-price buyer defaults', income.month.depositsForfeited, income.toDate.depositsForfeited)}
    <div class="is-total"><dt>This month</dt><dd>${money(sum(income.month))}<small>${money(sum(income.toDate))} to date</small></dd></div>
  </dl>`;
}

export function advanceTierHtml(tier) {
  const next = tier.next ? `${int(tier.next.at - tier.cleanDeliveries)} more clean deliveries move you to ${pct(tier.next.fraction)}.` : 'You are on the top tier.';
  return `<p class="c-big-num">${pct(tier.fraction)}</p>
    <p class="fine">of your fee share advanced at booking. ${int(tier.cleanDeliveries)} clean deliver${tier.cleanDeliveries === 1 ? 'y' : 'ies'} so far. ${escapeHtml(next)} A delivery failure resets the count.</p>`;
}

export function tierRows(tiers) {
  if (!tiers.length) return empty('No advance tiers set.', 2);
  return tiers.map(t => `<tr><th scope="row">${int(t.min_clean_deliveries)} or more</th><td class="r">${pct(t.fraction)}</td></tr>`).join('');
}

export function deliveryList(contracts) {
  if (!contracts.length) return '<li class="d-muted">No deliveries scheduled.</li>';
  return contracts.slice(0, 5).map(c => {
    const d = new Date(Date.parse(c.start));
    const day = Number.isFinite(d.getTime()) ? `<b>${d.getUTCDate()}</b><small>${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })}</small>` : '<b>—</b>';
    const gpus = c.status === 'booked' && c.kind === 'cap' ? `up to ${c.gpus}` : c.claimedGpus;
    return `<li><span class="c-day">${day}</span><span class="c-date-text">${icon('server')}<span>${escapeHtml(`${gpus} × ${c.gpu} for ${c.buyer}`)}<small>${escapeHtml(windowText(c.start, c.end))} · ${escapeHtml(c.ref)}</small></span></span>${statusPill(c.status)}</li>`;
  }).join('');
}

/* ---------- contracts by stage ---------- */
const STATUS = {
  booked: ['lock', 'info', 'Booked'], claimed: ['check', 'info', 'Claimed'], delivering: ['circle-play', 'success', 'Delivering'],
  delivery_failed: ['triangle-alert', 'error', 'Delivery failed'], settled: ['circle-check', 'neutral', 'Settled'],
  lapsed: ['clock', 'neutral', 'Lapsed'], cancelled: ['circle-x', 'neutral', 'Cancelled'],
};
export const statusPill = status => pill(...(STATUS[status] || ['info', 'neutral', String(status)]));
const termCell = c => `${escapeHtml(KIND_TEXT[c.kind] || c.kind)}${c.rate != null ? ` at ${rate(c.rate)}` : ''}`;
const head = c => `<th scope="row"><span class="d-pos-l">${escapeHtml(c.ref)}</span><span class="d-pos-s">${escapeHtml(c.buyer)}</span></th>`;
const gpusCell = (c, n) => `<td><span class="d-pos">${gpuChip(c.gpu)}<span><span class="d-pos-l">${int(n)} GPUs</span><span class="d-pos-s">${escapeHtml(c.region)}</span></span></span></td>`;

export function bookedRows(contracts) {
  if (!contracts.length) return empty('No booked contracts are waiting for a claim.', 6);
  return contracts.map(c => `<tr data-ref="${escapeHtml(c.ref)}">${head(c)}${gpusCell(c, c.gpus)}
    <td>${escapeHtml(windowText(c.start, c.end))}</td><td>${c.claimBy ? escapeHtml(stamp(c.claimBy)) : '—'}<span class="d-sub">claims in steps of ${int(c.claimIncrementGpus)}</span></td>
    <td>${termCell(c)}</td><td class="r">${money(c.feeHeld)}<span class="d-sub">${money(c.feeReleased)} advanced</span></td></tr>`).join('');
}

export function activeRows(contracts) {
  if (!contracts.length) return empty('Nothing is claimed or delivering right now.', 6);
  return contracts.map(c => `<tr data-ref="${escapeHtml(c.ref)}">${head(c)}${gpusCell(c, c.claimedGpus)}
    <td>${escapeHtml(windowText(c.start, c.end))}</td><td>${statusPill(c.status)}</td>
    <td>${termCell(c)}</td><td class="r">${money(c.feeHeld)}<span class="d-sub">${money(c.feeReleased)} released</span></td></tr>`).join('');
}

export function closedRows(contracts) {
  if (!contracts.length) return empty('No settled or closed contracts yet.', 5);
  return contracts.map(c => `<tr>${head(c)}${gpusCell(c, c.claimedGpus || c.gpus)}
    <td>${escapeHtml(windowText(c.start, c.end))}</td><td>${statusPill(c.status)}</td>
    <td class="r">${money(c.statement ? c.statement.supplierPaid : c.feeReleased)}<span class="d-sub">${c.statement ? `bill ${money(c.statement.billed)}` : 'fee released to you'}</span></td></tr>`).join('');
}

export function contractRows(contracts) {
  if (!contracts.length) return empty('No contracts on your capacity yet.', 8);
  return contracts.map(c => `<tr>${head(c)}
    <td>${escapeHtml(KIND_TEXT[c.kind])}<span class="d-sub">${statusPill(c.status)}</span></td>
    <td class="r">${int(c.claimedGpus || c.gpus)}<span class="d-sub">${c.claimedGpus ? `claimed of ${int(c.gpus)}` : `booked${c.kind === 'cap' ? ', not claimed' : ''}`}</span></td>
    <td>${escapeHtml(windowText(c.start, c.end))}<span class="d-sub">${c.claimBy ? `claim by ${escapeHtml(dateText(c.claimBy))}` : 'no claim needed'}</span></td>
    <td class="r">${rate(c.rate)}</td>
    <td class="r">${c.kind === 'fixed' ? `${money(c.deposit)}<span class="d-sub">deposit</span>` : `${money(c.feeTotal)}<span class="d-sub">${money(c.supplierFee)} your share</span>`}</td>
    <td class="r">${money(c.feeHeld)}</td><td class="r">${money(c.feeReleased)}</td></tr>`).join('');
}

export function exposureRows(days) {
  const live = days.filter(d => d.contracts > 0 || d.reservedGpus > 0);
  if (!live.length) return empty('Nothing is reserved on your capacity in the next 60 days.', 6);
  return live.map(d => `<tr><th scope="row">${escapeHtml(dateText(d.day))}</th><td class="r">${int(d.reservedGpus)}</td><td class="r">${int(d.claimedGpus)}</td>
    <td class="r">${money(d.cappedNotional)}</td><td class="r">${money(d.feeHeld)}</td><td class="r">${money(d.feeReleased)}</td></tr>`).join('');
}

/* ---------- settlements and payouts ---------- */
/** Closed contracts, already normalised, with their statements. */
export function settlementRows(items) {
  if (!items.length) return empty('No contract has closed yet. Statements appear here at settlement, lapse or cancellation.', 8);
  return items.map(c => {
    const s = c.statement;
    return `<tr>${head(c)}<td>${statusPill(c.status)}</td>
      <td class="r">${s ? money(s.billed) : '—'}</td><td class="r">${s ? int(s.deliveredGpuHours) : '—'}<span class="d-sub">${s ? `of ${int(s.claimedGpuHours)} claimed` : 'nothing claimed'}</span></td>
      <td class="r">${money(s ? s.supplierPaid : c.feeReleased)}</td><td class="r">${s ? money(s.feeRefund) : '—'}</td>
      <td class="r">${s ? money(s.makeWhole) : '—'}</td><td class="r">${s ? money(s.receivable) : '—'}</td></tr>`;
  }).join('');
}

export function payoutRows(rows) {
  const items = list(rows, 'payouts');
  if (!items.length) return empty('Nothing has been released to you yet.', 4);
  return items.map(p => `<tr><th scope="row">${escapeHtml(p.orderRef ?? '')}</th>
    <td>${escapeHtml(p.what || p.direction || '')}</td><td class="r">${money(num(p.amount))}</td>
    <td>${escapeHtml(stamp(p.paidAt ?? p.dueAt))}</td></tr>`).join('');
}

// Cells that start with a formula character are prefixed so a spreadsheet shows them as text.
const csvCell = value => {
  const text = value == null ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};
export const toCsv = (header, rows) => [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n') + '\n';
export function statementCsv(settlements, payouts) {
  const s = settlements.map(c => {
    const st = c.statement;
    return ['contract', c.ref, c.status, st?.billed ?? '', st?.deliveredGpuHours ?? '', st ? st.supplierPaid : c.feeReleased, st?.feeRefund ?? '', st?.makeWhole ?? '', st?.receivable ?? '', c.end];
  });
  const p = list(payouts, 'payouts').map(x => ['release', x.orderRef, x.what ?? x.direction, '', '', x.amount, '', '', '', x.paidAt ?? x.dueAt]);
  return toCsv(['row', 'order', 'status or movement', 'compute bill', 'delivered GPU-hours', 'paid to you', 'fee refund', 'make-whole', 'owed by you', 'date'], [...s, ...p]);
}

const KEY_KIND_TEXT = { secret: 'Secret', publishable: 'Publishable' };

// Supplier API keys: kind, test or live, prefix and last four, and a revoke that needs a second click.
export function apiKeyRows(keys) {
  if (!keys.length) return '<li class="d-muted">No API keys yet.</li>';
  return keys.map(k => {
    const button = `<button type="button" class="btn btn-sm" data-act="revoke-key" data-ref="${escapeHtml(k.id)}" aria-label="Revoke the API key ${escapeHtml(k.name)}">${icon('circle-x')}<span>Revoke</span></button>`;
    return `<li class="p-lease"><div class="p-lease-h"><div><b>${escapeHtml(k.name)}</b><span class="d-sub">${escapeHtml(`${KEY_KIND_TEXT[k.kind] || k.kind}, ${k.mode}`)} · <span class="d-mono">${escapeHtml(k.prefix)}…${escapeHtml(k.last4)}</span></span></div><div class="p-lease-acts">${button}</div></div></li>`;
  }).join('');
}

/* ---------- integration events ---------- */
const DIRECTION = { dodona_to_neocloud: ['arrow-right', 'Dodona to you'], neocloud_to_dodona: ['arrow-right', 'You to Dodona'], internal: ['settings', 'Internal'] };
export function eventRows(events) {
  const items = list(events, 'events');
  if (!items.length) return '<li class="d-muted">No messages yet. They appear when a buyer books a contract on your capacity.</li>';
  return items.map(e => {
    const [ic, text] = DIRECTION[e.direction] || ['info', String(e.direction ?? '')];
    const ok = Number(e.httpStatus) >= 200 && Number(e.httpStatus) < 300;
    let body;
    try { body = JSON.stringify(e.payload ?? {}, null, 2); } catch { body = String(e.payload); }
    const ref = e.orderRef ?? e.payload?.contract?.id ?? '';
    return `<li class="p-event${e.direction === 'neocloud_to_dodona' ? ' is-out' : ''}"><details>
      <summary><span class="p-ev-dir">${icon(ic)}<span>${escapeHtml(text)}</span></span>
        <code class="p-ev-type">${escapeHtml(e.type ?? '')}</code>
        <span class="p-ev-ref">${escapeHtml(ref)}</span>
        ${pill(ok ? 'circle-check' : 'circle-x', ok ? 'success' : 'error', `HTTP ${e.httpStatus ?? '—'}`)}
        <time datetime="${escapeHtml(e.at ?? '')}">${escapeHtml(stamp(e.at))}</time></summary>
      <pre class="p-json"><code>${escapeHtml(body)}</code></pre></details></li>`;
  }).join('');
}

/* ---------- gate ---------- */
export const gateFor = account => (account && account.role === 'provider' ? 'portal' : 'signin');
