/**
 * Customer console: marks the signed-in account's contracts on each supplier's posted rate at the account clock (never
 * an index), builds the lender book and the posted-rate market view, and renders the dashboard page. Model value is the
 * engine's option leg times the GPU-hours left (lib/model-value.mjs); it is indicative, not a bid.
 */
import { readFile } from 'node:fs/promises';
import samples from '../data/sample-portfolio.json' with { type: 'json' };
import { get } from './db.mjs';
import { rateAt } from './rates/feed.mjs';
import { MODEL_ID } from './engine/engine.mjs';
import { FEE_RATES } from './booking/config.mjs';
import { contractMark, markHistory, savingToDate, postedRateHistory, forwardInUse, marketKey, MODEL_VALUE_LABEL } from './model-value.mjs';
import { lenderBook } from './lender-book.mjs';
import { renderPage } from './site.mjs';
import * as view from '../dashboard-view.js';

export { MODEL_VALUE_LABEL };
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HISTORY_POINTS = 60;
const MOVE_ALERT = 0.03;
const OPEN = ['booked', 'claimed', 'delivering', 'delivery_failed'];
const DASHBOARD_PATHS = new Set(['/dashboard', '/api/portfolio']);

const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0);
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const keyText = k => `${k.supplierId}|${k.gpuModel}|${k.region}`;
const supplierName = (db, id) => get(db, 'SELECT name FROM neoclouds WHERE id = ?', id)?.name ?? id;

function phaseOf(p, nowMs) {
  if (!OPEN.includes(p.orderStatus) || Date.parse(p.end) <= nowMs) return 'used';
  return Date.parse(p.start) <= nowMs ? 'window' : 'upcoming';
}

/** The position's marks at the account clock: posted and billed rate, saving per GPU-hour, model value for a cap. */
function valuationOf(db, p, nowMs) {
  const c = p.contract;
  const mark = contractMark(db, c, nowMs);
  const fixed = c.kind === 'fixed';
  const strike = mark.strike;
  const windowHours = (Date.parse(c.windowEnd) - Date.parse(c.windowStart)) / HOUR_MS;
  const posted = mark.postedRate;
  return {
    value: mark.modelValue, modelValue: mark.modelValue, optionLegPerGpuHour: mark.optionLegPerGpuHour,
    remainingHours: mark.remainingGpuHours, totalHours: (c.kind === 'cap' && c.status !== 'booked' ? c.claimedGpus : c.gpus) * windowHours,
    remainingCost: mark.remainingGpuHours * (mark.billedRate ?? strike),
    postedRate: posted, rateAsOf: mark.rateAsOf, billedRate: mark.billedRate, savingPerGpuHour: mark.savingPerGpuHour,
    moneyness: posted == null ? 0 : posted - strike, forwardAvg: mark.forwardAvg, forward: mark.forward,
    strike, referenceType: c.referenceType, premiumPaid: c.feeTotal ?? 0,
    breakEven: fixed ? null : strike + (p.premiumPerGpuHour ?? 0),
    centsOnDollar: fixed && posted != null ? posted / strike * 100 : null,
    savingToDate: savingToDate(db, c.id, c, nowMs),
    modelId: mark.modelId ?? MODEL_ID, paramsVersion: mark.paramsVersion, methodVersion: MODEL_ID, asOf: new Date(nowMs).toISOString(),
  };
}

// Daily points from booking to the clock: model value, the remaining hours at the billed rate and at the posted rate.
function positionHistory(db, p, nowMs) {
  return markHistory(db, p.contract, Date.parse(p.contract.bookedAt), nowMs, HISTORY_POINTS).map(point => ({
    date: point.date, value: point.value,
    committedCost: point.remainingGpuHours * (point.billedRate ?? 0), marketValue: point.remainingGpuHours * (point.postedRate ?? 0),
  }));
}

function valuePosition(db, p, nowMs) {
  const phase = phaseOf(p, nowMs);
  const valuation = valuationOf(db, p, nowMs);
  const history = phase === 'used' ? [] : positionHistory(db, p, nowMs);
  return { ...p, phase, valuation, history, used: phase === 'used' ? { saving: valuation.savingToDate } : null };
}

// Sums per-position histories over the union of their dates, carrying a position's last point across gaps.
function portfolioHistory(open) {
  const dates = [...new Set(open.flatMap(p => p.history.map(h => h.date)))].sort().slice(-HISTORY_POINTS);
  return dates.map(date => {
    const points = open.map(p => p.history.findLast(h => h.date <= date)).filter(Boolean);
    return { date, value: sum(points, h => h.value), committedCost: sum(points, h => h.committedCost), marketValue: sum(points, h => h.marketValue) };
  });
}

const isCap = p => p.kind === 'call';
const claimByOf = p => p.contract?.claimBy ?? null;

function nextDeadline(open, nowMs) {
  const next = open.filter(p => isCap(p) && p.contract.status === 'booked' && Date.parse(claimByOf(p)) > nowMs)
    .sort((a, b) => Date.parse(claimByOf(a)) - Date.parse(claimByOf(b)))[0];
  if (!next) return null;
  const at = Date.parse(claimByOf(next));
  return { date: new Date(at).toISOString(), positionId: next.id, action: 'Claim', label: next.label, days: Math.ceil((at - nowMs) / DAY_MS) };
}

function buildKpis(positions, open, history, nowMs) {
  const caps = open.filter(isCap);
  const fixed = open.filter(p => p.kind === 'lock');
  const committed = open.filter(p => !isCap(p) || p.contract.status !== 'booked');
  const optional = caps.filter(p => p.contract.status === 'booked');
  const fixedCost = sum(fixed, p => p.valuation.remainingHours * p.valuation.strike);
  const change = back => (history.length > back ? history.at(-1).value - history.at(-1 - back).value : 0);
  return {
    remainingCommittedCost: sum(committed, p => p.valuation.remainingCost),
    optionalAtStrike: sum(optional, p => p.valuation.remainingHours * p.valuation.strike),
    feesPaid: sum(positions.filter(isCap), p => p.valuation.premiumPaid),
    callCount: caps.length,
    gpuHoursRemaining: sum(open, p => p.valuation.remainingHours),
    openPositions: open.length,
    netValue: sum(caps, p => p.valuation.modelValue ?? 0),
    centsOnDollar: fixedCost > 0 ? sum(fixed, p => p.valuation.remainingHours * (p.valuation.postedRate ?? p.valuation.strike)) / fixedCost * 100 : null,
    nextDeadline: nextDeadline(open, nowMs),
    change: { d1: change(1), d7: change(7), d30: change(30) },
  };
}

// One alert per market held: the supplier's posted rate over the last week, from the feed.
function rateAlerts(db, open, nowMs) {
  const markets = [...new Map(open.map(p => [keyText(marketKey(p.contract)), marketKey(p.contract)])).values()];
  const moves = markets.map(key => {
    const now = rateAt(db, key, nowMs);
    const then = rateAt(db, key, nowMs - 7 * DAY_MS) ?? now;
    return { key, now, move: now && then ? now.rateMicro / then.rateMicro - 1 : 0 };
  }).filter(m => m.now).sort((a, b) => Math.abs(b.move) - Math.abs(a.move));
  return moves.filter((m, i) => Math.abs(m.move) >= MOVE_ALERT || i === 0).map(({ key, now, move }) => {
    const held = open.filter(p => keyText(marketKey(p.contract)) === keyText(key));
    const effect = sum(held, p => (p.history.at(-1)?.value ?? 0) - ((p.history.at(-8) || p.history[0])?.value ?? 0));
    const where = `${key.gpuModel} posted rate at ${supplierName(db, key.supplierId)} in ${key.region}`;
    const text = move === 0
      ? `The ${where} is unchanged this week at ${view.perHour(now.rateMicro / 1e6)}/GPU-h.`
      : `The ${where} is ${move > 0 ? 'up' : 'down'} ${view.percent(Math.abs(move), 1)} this week, to ${view.perHour(now.rateMicro / 1e6)}/GPU-h. Model value on those positions ${effect >= 0 ? 'rose' : 'fell'} about ${view.usd(Math.abs(effect))}.`;
    return { id: `rate-${keyText(key)}`, severity: move === 0 ? 'info' : effect >= 0 ? 'gain' : 'loss', kind: 'Rate move', go: `positions/${held[0].id}`, text };
  });
}

function positionAlerts(open, nowMs) {
  const alerts = [];
  for (const p of open.filter(x => isCap(x) && x.contract.status === 'booked')) {
    const days = Math.ceil((Date.parse(claimByOf(p)) - nowMs) / DAY_MS);
    if (days > 0 && days <= 30) alerts.push({ id: `deadline-${p.id}`, severity: 'warn', kind: 'Deadline', go: `positions/${p.id}`, text: `Claim-by for ${p.label} is ${view.utcStamp(claimByOf(p))}, in ${days} day${days === 1 ? '' : 's'}.` });
  }
  for (const p of open.filter(x => isCap(x) && x.valuation.postedRate != null)) {
    const m = p.valuation.moneyness;
    alerts.push({ id: `cap-${p.id}`, severity: m > 0 ? 'gain' : 'info', kind: 'Price cap', go: `positions/${p.id}`,
      text: m > 0 ? `Your ${p.label} is in the money, with the posted rate ${view.perHour(m)}/GPU-h above the cap.` : `Your ${p.label} is not needed yet, with the posted rate ${view.perHour(-m)} below the cap.` });
  }
  return alerts;
}

// The markets the account holds, plus the sample provider's: posted-rate history from the feed and the forward curve in use.
function marketView(db, positions, nowMs) {
  const keys = [...positions.map(p => marketKey(p.contract)), { supplierId: samples.provider.supplierId, gpuModel: samples.provider.gpu, region: samples.provider.region }];
  const unique = [...new Map(keys.map(k => [keyText(k), k])).values()];
  return unique.map(key => ({ ...key, supplier: supplierName(db, key.supplierId), history: postedRateHistory(db, key, nowMs), forward: forwardInUse(db, key, nowMs) }));
}

function providerView(db, nowMs) {
  const key = { supplierId: samples.provider.supplierId, gpuModel: samples.provider.gpu, region: samples.provider.region };
  const entry = db ? rateAt(db, key, nowMs) : null;
  return { ...samples.provider, postedRate: entry ? entry.rateMicro / 1e6 : null, rateAsOf: entry?.effectiveAt ?? null };
}

/**
 * Marks an account's book. `db` is the platform database; `positions` come from lib/orders.mjs orderPositions;
 * `facilities` are the lender's sample facilities; `now` is the account clock in epoch milliseconds. With no database
 * (signed out) the book is empty.
 *
 * @param {{ db?: object, now?: number, positions?: Array<object>, facilities?: Array<object>, account?: object }} options
 */
export function getPortfolio({ db = null, now = Date.now(), positions: held = [], facilities = [], account = samples.account } = {}) {
  const nowMs = now;
  const positions = db ? held.filter(p => p.contract).map(p => valuePosition(db, p, nowMs)) : [];
  const open = positions.filter(p => p.phase !== 'used');
  const history = portfolioHistory(open);
  const market = db ? marketView(db, positions, nowMs) : [];
  const lender = db && facilities.length ? lenderBook(db, facilities) : { fleets: [], totals: null };
  const rateAsOf = market.map(m => m.history.at(-1)?.at).filter(Boolean).sort().at(-1) ?? null;
  return {
    asOf: isoDay(nowMs),
    methodVersion: MODEL_ID,
    valueLabel: MODEL_VALUE_LABEL,
    prices: { asOf: rateAsOf ?? new Date(nowMs).toISOString(), source: 'supplier_posted', live: false },
    note: samples.note,
    account: { ...account },
    kpis: buildKpis(positions, open, history, nowMs),
    positions,
    history,
    alerts: db ? [...rateAlerts(db, open, nowMs), ...positionAlerts(open, nowMs)] : [],
    fleets: lender.fleets.map(f => ({ ...f, supplier: supplierName(db, f.supplierId) })),
    lender: lender.totals,
    feeRates: { ...FEE_RATES },
    market,
    provider: providerView(db, nowMs),
  };
}

const jsonDocument = (value, status = 200) => ({ status, type: 'application/json; charset=utf-8', body: JSON.stringify(value), cacheControl: 'no-store' });

async function dashboardPage(portfolio, { settings, origin }) {
  const selected = portfolio.positions.find(p => p.kind === 'call' && p.phase !== 'used') || portfolio.positions[0];
  const replacements = {
    D_PRICES: view.pricesLine(portfolio.prices, portfolio.methodVersion),
    D_HERO_VALUE: view.escapeHtml(view.signedUsd(portfolio.kpis.netValue)),
    D_HERO_CENTS: view.escapeHtml(view.centsLine(portfolio.kpis.centsOnDollar)),
    D_CHIPS: view.changeChips(portfolio.kpis.change),
    D_CHART: view.portfolioChart(portfolio.history),
    D_KPIS: view.kpiRows(portfolio.kpis),
    D_ROWS: view.ledgerRows(portfolio, selected?.id),
    D_SUMMARY: view.positionSummary(portfolio),
    D_COUNT: String(portfolio.positions.length),
    D_FOOTER: view.escapeHtml(view.FOOTER_LINE),
    D_BANNER: view.escapeHtml(view.BANNER_LINE),
  };
  let html = await readFile(new URL('../dashboard.html', import.meta.url), 'utf8');
  for (const [marker, content] of Object.entries(replacements)) html = html.replaceAll(`<!-- ${marker} -->`, content);
  return { status: 200, type: 'text/html; charset=utf-8', body: renderPage(html, { settings, origin, path: '/dashboard' }), cacheControl: 'no-cache' };
}

/**
 * Returns a response description for /dashboard and /api/portfolio, or null for any other path. `source` is the
 * signed-in account's book from the platform ({ db, now, positions, facilities, account }) or null when signed out:
 * the page then renders an empty book behind the sign-in gate and the API answers 401. `prices` is no longer read.
 */
export async function portfolioDocument(url, { now = Date.now, settings, origin = '', source = null }) {
  if (!DASHBOARD_PATHS.has(url.pathname)) return null;
  const options = source ?? { now: now() };
  if (url.pathname === '/dashboard') return dashboardPage(getPortfolio(options), { settings, origin });
  if (!source) return jsonDocument({ ok: false, error: { code: 'signed_out', message: 'Sign in to continue.' } }, 401);
  return jsonDocument({ ok: true, ...getPortfolio(options) });
}
