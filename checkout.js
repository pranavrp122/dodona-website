// GPU checkout calculator for "How it works". Demo only: no payment, no booking, no server writes.
// Quotes come from GET /api/quote (capstrip-ou-jump-v1 on the supplier's posted rate). When it does not answer, the same
// engine prices the quote in this browser on the stand-in supplier's sample posted rate, labelled indicative.
// The chart shows the index history from GET /api/prices only while GET /api/market says the index display is licensed;
// nothing is priced from it.
// Each demo receipt is appended to sessionStorage.dodonaDemoBookings for the dashboard.
import { offlineQuote } from "/lib/booking/offline-quote.mjs";
import { standInFor } from "/lib/booking/stand-ins.mjs";
import { CLAIM_PRESET_DAYS } from "/lib/booking/quote-terms.mjs";
import { LIMITS } from "/lib/booking/config.mjs";
import { formatDollars } from "/lib/money.mjs";

(() => {
let DATA = null, priceSource = null;
const ORDER = ["H100", "H200", "B200", "A100"];
const ZONES = [["UTC", "UTC"], ["America/New_York", "US Eastern"], ["America/Los_Angeles", "US Pacific"], ["Europe/London", "UK"], ["Europe/Berlin", "Central Europe"]];
const QTY = [1, 2, 4, 8, 16, 32, 64, 128, 256];
const RFQ = "rfq";
const HOUR = 3600000, DAY = 24 * HOUR;
// the window may start once the latest claim-by (24 hours before it) is still ahead, with an hour to spare
const MIN_LEAD = (LIMITS.min_lead_hours.value + 1) * HOUR;
const MAX_LEAD = LIMITS.max_start_days_ahead.value * DAY, MAX_WINDOW = LIMITS.max_window_days.value * DAY;
const CLAIM_MARGIN = 5 * 60000;
const MAX_STRIKE = 1000;
const CONFIG = "SXM-IB";
const PRICE_TIMEOUT = 3000, QUOTE_TIMEOUT = 3000, QUOTE_DEBOUNCE = 250;
const BOOKINGS_KEY = "dodonaDemoBookings";
const AUDIT_URL = "/api/audit/events";
const NS = "http://www.w3.org/2000/svg";
const $ = id => document.getElementById(id);
if (!$("paper-order")) return;

const state = { gpu: "H100", preset: "7", strikeFactor: 1, strikeCustom: null, claimDays: 3 };
let pending = null, live = null, requestedKey = null, quoteTimer = null, quoteSeq = 0;

const pad = n => String(n).padStart(2, "0");
const round2 = n => Math.round(n * 100) / 100;
const usd2 = n => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdMicro = micro => formatDollars(micro, 2);
const perHour = n => usd2(n) + " / GPU-h";
const perHour4 = n => "$" + n.toFixed(4) + " / GPU-h";
const day = s => new Date(s + "T00:00:00Z");
const fmtDay = s => day(s).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// Index statistics for the chart, shown only when /api/prices answered.
function stats(g) {
  const v = ((DATA && DATA[g]) || []).map(p => p[1]);
  if (v.length < 2) return null;
  return { today: v[v.length - 1], first: v[0], hi: Math.max(...v), lo: Math.min(...v) };
}
function spark(vals) {
  const w = 100, h = 30, lo = Math.min(...vals), hi = Math.max(...vals), k = hi - lo || 1;
  return vals.map((v, i) => (i ? "L" : "M") + (i / (vals.length - 1) * w).toFixed(1) + " " + (h - 2 - (v - lo) / k * (h - 4)).toFixed(1)).join(" ");
}

// Time zones: all maths on UTC epochs, all display through Intl.
const fmtCache = {};
function fmt(tz, opts, locale = "en-US") {
  const key = locale + tz + JSON.stringify(opts);
  return fmtCache[key] || (fmtCache[key] = new Intl.DateTimeFormat(locale, Object.assign({ timeZone: tz }, opts)));
}
function parts(t, tz) {
  const o = {};
  fmt(tz, { hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(t)).forEach(p => { o[p.type] = p.value; });
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, min: +o.minute };
}
function offset(t, tz) {
  const p = parts(t, tz), whole = Math.floor(t / 60000) * 60000;
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - whole;
}
function toEpoch(dateStr, h, tz) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d, h);
  const first = wall - offset(wall, tz);
  return wall - offset(first, tz);
}
function ymd(y, m, d) {
  const x = new Date(Date.UTC(y, m - 1, d));
  return x.getUTCFullYear() + "-" + pad(x.getUTCMonth() + 1) + "-" + pad(x.getUTCDate());
}
const splitDate = s => s.split("-").map(Number);
function addDays(s, n) { const [y, m, d] = splitDate(s); return ymd(y, m, d + n); }
function addMonth(s) {
  const [y, m, d] = splitDate(s);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return ymd(y, m + 1, Math.min(d, last));
}
function dateIn(t, tz) { const p = parts(t, tz); return ymd(p.y, p.m, p.d); }
function zoneName(t, tz) {
  let fallback = "";
  for (const locale of ["en-US", "en-GB"]) {
    const p = fmt(tz, { timeZoneName: "short" }, locale).formatToParts(new Date(t)).find(x => x.type === "timeZoneName");
    if (p && !/^GMT[+-]/.test(p.value)) return p.value;
    if (p && !fallback) fallback = p.value;
  }
  return fallback;
}
function dateParts(t, tz) {
  const o = {};
  fmt(tz, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(t)).forEach(p => { o[p.type] = p.value; });
  return o;
}
function fmtLong(t, tz) { const o = dateParts(t, tz); return `${o.weekday} ${o.day} ${o.month} ${o.year}, ${pad(+o.hour % 24)}:${o.minute} ${zoneName(t, tz)}`; }
function fmtMid(t, tz) { const o = dateParts(t, tz); return `${o.weekday} ${o.day} ${o.month}, ${pad(+o.hour % 24)}:${o.minute} ${zoneName(t, tz)}`; }
function fmtDate(t, tz) { const o = dateParts(t, tz); return `${o.weekday} ${o.day} ${o.month}`; }
function fmtUtc(t) { const o = dateParts(t, "UTC"); return `${pad(+o.hour % 24)}:${o.minute} ${o.day} ${o.month}`; }
const fmtUtcRange = (a, b) => `${fmtUtc(a)} → ${fmtUtc(b)}`;

function qtyLabel(n) {
  if (n === RFQ) return "Larger blocks are quoted by request.";
  if (n < 8) return `${n} GPU${n > 1 ? "s" : ""} · single`;
  const nodes = n / 8;
  return `${n} GPUs · ${nodes} node${nodes > 1 ? "s" : ""}`;
}
const readQty = () => $("co-qty").value === RFQ ? RFQ : +$("co-qty").value;
const regionKey = label => label.replace(/\s*\(.*\)$/, "");
// The supplier's posted rate for this GPU and region, from the stand-in that quotes it; null when none posts one.
function supplierRate(g, regionLabel) {
  const standIn = standInFor(g, regionKey(regionLabel));
  return standIn ? standIn.rateMicro / 1e6 : null;
}

function setupControls() {
  const qty = $("co-qty");
  QTY.forEach(n => qty.add(new Option(n < 8 ? `${n} GPU${n > 1 ? "s" : ""}` : `${n / 8} node${n > 8 ? "s" : ""} (${n} GPUs)`, n)));
  qty.add(new Option("More than 256 GPUs", RFQ));
  qty.value = "8";
  const tz = $("co-tz"), local = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (!ZONES.some(z => z[0] === local)) tz.add(new Option(`Your time (${local.replace(/_/g, " ")})`, local));
  ZONES.forEach(([id, name]) => tz.add(new Option(id === local ? `${name} (your time)` : name, id)));
  tz.value = local;
  ["co-start-h", "co-end-h"].forEach(id => { for (let h = 0; h < 24; h++) $(id).add(new Option(pad(h) + ":00", h)); });
}

// Default window: the first Monday 09:00 at least 48 h away, for one week.
function setDefaults() {
  const tz = $("co-tz").value, now = Date.now(), today = dateIn(now, tz);
  let start = addDays(today, 3);
  for (let i = 0; i < 14; i++) {
    const d = addDays(today, i), [y, m, dd] = splitDate(d);
    if (new Date(Date.UTC(y, m - 1, dd)).getUTCDay() === 1 && toEpoch(d, 9, tz) >= now + 48 * HOUR) { start = d; break; }
  }
  $("co-start-d").value = start;
  $("co-start-h").value = "9";
  state.preset = "7";
  applyPreset();
}
function applyPreset() {
  const sd = $("co-start-d").value;
  if (!state.preset || !sd) return;
  $("co-end-d").value = state.preset === "m1" ? addMonth(sd) : addDays(sd, +state.preset);
  $("co-end-h").value = $("co-start-h").value;
}
function updateLimits() {
  const tz = $("co-tz").value, now = Date.now();
  $("co-start-d").min = dateIn(now + MIN_LEAD, tz);
  $("co-start-d").max = dateIn(now + MAX_LEAD, tz);
  $("co-end-d").min = $("co-start-d").value || $("co-start-d").min;
}

// The window, checked against the section 5 limits the engine applies.
function readWindow() {
  const tz = $("co-tz").value, sd = $("co-start-d").value, ed = $("co-end-d").value;
  if (!sd || !ed) return { ok: false, msg: "Pick a start and an end date.", field: sd ? "end" : "start", tz };
  const sh = +$("co-start-h").value, eh = +$("co-end-h").value;
  const start = toEpoch(sd, sh, tz), end = toEpoch(ed, eh, tz), now = Date.now();
  const shifted = parts(start, tz).h !== sh || parts(end, tz).h !== eh;
  let msg = "", field = "";
  if (start < now + MIN_LEAD) { msg = "Start must be more than 24 hours from now, so there is time to claim."; field = "start"; }
  else if (start > now + MAX_LEAD) { msg = `Start must be within the next ${LIMITS.max_start_days_ahead.value} days.`; field = "start"; }
  else if (end <= start) { msg = "End must be after the start."; field = "end"; }
  else if (end - start > MAX_WINDOW) { msg = `The window can be at most ${LIMITS.max_window_days.value} days.`; field = "end"; }
  return { ok: !msg, msg, field, tz, start, end, shifted, hours: Math.round((end - start) / HOUR) };
}

// The cap price: a chip (the supplier's rate, +10% or +20%) or the typed value.
function currentStrike(rate) {
  if (state.strikeFactor != null) return rate ? round2(rate * state.strikeFactor) : null;
  return state.strikeCustom;
}

// Claim-by presets still ahead for this window; the chosen one, or the next later one that is still open.
function claimDaysFor(w) {
  const now = Date.now();
  const open = CLAIM_PRESET_DAYS.filter(d => w.start - d * DAY > now + CLAIM_MARGIN);
  return { open, days: open.filter(d => d <= state.claimDays).pop() ?? open[0] ?? null };
}

// Local inputs for one quote; the key identifies the matching /api/quote answer.
function quote() {
  const g = state.gpu, n = readQty(), w = readWindow(), region = $("co-region").value;
  const q = { g, n, w, region, rfq: n === RFQ, ok: w.ok && n !== RFQ, rate: supplierRate(g, region) };
  q.strike = currentStrike(q.rate);
  q.strikeBad = state.strikeFactor == null && !(q.strike > 0 && q.strike <= MAX_STRIKE);
  q.noSupplier = q.rate == null;
  if (q.strikeBad || q.noSupplier) q.ok = false;
  if (!q.ok) return q;
  const claim = claimDaysFor(w);
  q.claimOpen = claim.open;
  q.claimDays = claim.days;
  q.claim = w.start - claim.days * DAY;
  q.gpuHours = n * w.hours;
  q.params = {
    gpu: g, count: String(n), start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(), type: "call",
    region: regionKey(region), config: CONFIG, strike: q.strike.toFixed(2), claim_by: new Date(q.claim).toISOString(),
  };
  q.request = { kind: "cap", gpuModel: g, region: regionKey(region), gpus: n, windowStart: q.params.start, windowEnd: q.params.end, capRate: q.strike, claimBy: q.params.claim_by };
  q.key = new URLSearchParams(q.params).toString();
  return q;
}

// The same engine in this browser, on the stand-in's sample posted rate, when the pricing service does not answer.
function localQuote(q) {
  try { return { key: q.key, data: offlineQuote(q.request, Date.now()), offline: true }; }
  catch (error) { return { key: q.key, error: error.message }; }
}

function scheduleQuote(q) {
  if (q.key === requestedKey) return;
  requestedKey = q.key;
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(() => fetchQuote(q), QUOTE_DEBOUNCE);
}
async function fetchQuote(q) {
  clearTimeout(quoteTimer);
  requestedKey = q.key;
  const seq = ++quoteSeq;
  let result = null;
  if (window.fetch && window.AbortController) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), QUOTE_TIMEOUT);
    try {
      const res = await fetch("/api/quote?" + new URLSearchParams(q.params), { signal: ctrl.signal, headers: { Accept: "application/json" } });
      const body = await res.json().catch(() => null);
      if (res.ok && body && body.kind === "cap" && body.fee && Number.isFinite(body.fee.totalMicro)) result = { key: q.key, data: body, offline: false };
      // the service answered and refused these terms, so show why instead of a local price
      else if ([400, 422].includes(res.status) && body && typeof body.error === "string") result = { key: q.key, error: body.error };
    } catch {
      // No endpoint, offline, or slow: price in this browser instead.
    } finally { clearTimeout(timer); }
  }
  if (!result) result = localQuote(q);
  if (seq !== quoteSeq) return result;
  live = result;
  requestedKey = null;
  renderQuote();
  return result;
}
const liveFor = q => (q.ok && live && live.key === q.key ? live : null);

function renderTabs() {
  const box = $("co-tabs"); box.textContent = "";
  const region = $("co-region").value;
  ORDER.forEach(g => {
    const rate = supplierRate(g, region), s = stats(g);
    const b = document.createElement("button");
    b.type = "button"; b.className = "co-tab"; b.dataset.gpu = g; b.setAttribute("aria-pressed", String(g === state.gpu));
    b.innerHTML = '<span class="co-tab-name"></span><span class="co-tab-price"></span><span class="co-tab-chg"></span><svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><path></path></svg>';
    b.querySelector(".co-tab-name").textContent = g;
    b.querySelector(".co-tab-price").innerHTML = rate ? usd2(rate) + " <small>/ GPU-h</small>" : "—";
    b.querySelector(".co-tab-chg").textContent = rate ? "supplier rate" : "no supplier here";
    if (s) b.querySelector("path").setAttribute("d", spark(DATA[g].map(p => p[1])));
    b.addEventListener("click", () => { state.gpu = g; renderAll(); $("co-tabs").querySelector(`[data-gpu="${g}"]`).focus(); });
    box.appendChild(b);
  });
}

function el(tag, attrs, parent) { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.appendChild(e); return e; }
// Chart drawing, ported from the original app (index history only; a dashed line marks the cap).
function renderChart() {
  const g = state.gpu, s = stats(g), svg = $("co-svg");
  svg.textContent = "";
  $("co-chart-title").textContent = g + " index, last 90 days";
  $("co-price-tag").hidden = !priceSource;
  $("co-price-tag").textContent = priceSource ? (priceSource.live ? "live" : "cached") : "";
  if (!s) {
    ["co-s-today", "co-s-high", "co-s-low", "co-s-chg"].forEach(id => { $(id).textContent = "—"; });
    $("co-asof").textContent = "The index history shows when the live site answers. Quotes do not use it.";
    return;
  }
  const hist = DATA[g], chg = (s.today / s.first - 1) * 100;
  const strike = currentStrike(supplierRate(g, $("co-region").value));
  const cap = strike > 0 && strike <= MAX_STRIKE ? strike : null;
  $("co-s-today").textContent = usd2(s.today); $("co-s-high").textContent = usd2(s.hi); $("co-s-low").textContent = usd2(s.lo);
  $("co-s-chg").textContent = (chg >= 0 ? "+" : "−") + Math.abs(chg).toFixed(1) + "%";
  const W = Math.max(300, $("co-plot").clientWidth), H = W < 560 ? 190 : 250, L = 46, R = cap ? 74 : 14, T = 12, B = 26;
  svg.setAttribute("viewBox", "0 0 " + W + " " + H);
  const t0 = day(hist[0][0]).getTime(), t1 = day(hist[hist.length - 1][0]).getTime();
  const vals = hist.map(p => p[1]).concat(cap ? [cap] : []);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const step = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5].find(v => (hi - lo) / v <= 5) || 10;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step; if (hi === lo) hi = lo + step;
  const x = d => L + (day(d).getTime() - t0) / (t1 - t0) * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  for (let v = lo; v <= hi + step / 2; v += step) {
    const yy = y(v);
    el("line", { x1: L, x2: W - R, y1: yy, y2: yy, stroke: "#052b4214" }, svg);
    el("text", { x: L - 8, y: yy + 4, "text-anchor": "end" }, svg).textContent = "$" + v.toFixed(step < 1 ? 2 : 0);
  }
  const d0 = day(hist[0][0]); d0.setUTCDate(1);
  let tick = 0;
  for (let d = new Date(d0); d.getTime() <= t1; d.setUTCMonth(d.getUTCMonth() + 1)) {
    if (d.getTime() < t0) continue;
    if (W < 560 && tick++ % 2) continue;
    el("text", { x: x(d.toISOString().slice(0, 10)), y: H - 6, "text-anchor": "middle" }, svg).textContent = d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  }
  const line = pts => pts.map((p, i) => (i ? "L" : "M") + x(p[0]).toFixed(1) + " " + y(p[1]).toFixed(1)).join(" ");
  if (cap) {
    el("line", { x1: L, x2: W - R, y1: y(cap), y2: y(cap), stroke: "#052b42", "stroke-width": 1.5, "stroke-dasharray": "4 5" }, svg);
    el("text", { x: W - R + 8, y: y(cap) + 4 }, svg).textContent = "Cap " + usd2(cap);
  }
  const last = hist[hist.length - 1];
  el("path", { d: line(hist), fill: "none", stroke: "var(--violet)", "stroke-width": 2, "stroke-linejoin": "round" }, svg);
  el("circle", { cx: x(last[0]), cy: y(last[1]), r: 9, fill: "var(--violet)", "fill-opacity": .18 }, svg);
  el("circle", { cx: x(last[0]), cy: y(last[1]), r: 4.5, fill: "var(--violet)", stroke: "#fffefb", "stroke-width": 2 }, svg);
  const cross = el("line", { y1: T, y2: H - B, stroke: "#052b4240", visibility: "hidden" }, svg);
  const dot = el("circle", { r: 4, fill: "var(--ink)", visibility: "hidden" }, svg);
  const tip = $("co-tip");
  svg.onpointermove = e => {
    const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) * W / r.width;
    let best = hist[0], bd = 1e9; hist.forEach(p => { const dd = Math.abs(x(p[0]) - mx); if (dd < bd) { bd = dd; best = p; } });
    const px = x(best[0]), py = y(best[1]);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("visibility", "visible");
    tip.textContent = fmtDay(best[0]) + "  " + usd2(best[1]);
    tip.style.left = (px * r.width / W) + "px"; tip.style.top = (py * r.height / H) + "px"; tip.hidden = false;
  };
  svg.onpointerleave = () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); tip.hidden = true; };
  $("co-asof").textContent = `Ornn daily index, shown for context only. Prices as of ${fmtDay(priceSource.asOf)} · ${priceSource.live ? "live" : "cached"}.`;
}

function markInvalid(ids, bad) { ids.forEach(id => { if (bad) $(id).setAttribute("aria-invalid", "true"); else $(id).removeAttribute("aria-invalid"); }); }
function renderWindow(w) {
  document.querySelectorAll("#paper-order [data-preset]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.preset === state.preset)));
  const has = w.start !== undefined;
  $("co-dur").textContent = has && w.end > w.start ? `${w.hours.toLocaleString("en-US")} h` : "—";
  $("co-win-local").textContent = has ? `${fmtLong(w.start, w.tz)} → ${fmtLong(w.end, w.tz)}` : "";
  $("co-win-utc").textContent = has ? "UTC " + fmtUtcRange(w.start, w.end) + (w.shifted ? " · moved to the next real hour for the clock change" : "") : "";
  const err = $("co-error");
  err.hidden = w.ok; err.textContent = w.ok ? "" : w.msg;
  markInvalid(["co-start-d", "co-start-h"], !w.ok && w.field === "start");
  markInvalid(["co-end-d", "co-end-h"], !w.ok && w.field === "end");
}

// Strike chips show their price at the supplier's rate; the number box mirrors the chosen strike.
function renderStrike(q) {
  document.querySelectorAll("#paper-order [data-strike]").forEach(b => {
    const factor = +b.dataset.strike;
    b.setAttribute("aria-pressed", String(state.strikeFactor === factor));
    b.querySelector("small").textContent = q.rate ? usd2(round2(q.rate * factor)) : "";
  });
  const input = $("co-strike-in");
  if (state.strikeFactor != null && document.activeElement !== input) input.value = q.strike ? q.strike.toFixed(2) : "";
  const err = $("co-strike-err");
  err.hidden = !q.strikeBad;
  err.textContent = q.strikeBad ? "Enter a cap price above $0 per GPU-hour." : "";
  markInvalid(["co-strike-in"], q.strikeBad);
}

// Claim-by chips show the fee at each preset once a quote is in; presets already past are disabled.
function renderClaim(q, d) {
  document.querySelectorAll("#paper-order [data-claim]").forEach(b => {
    const days = +b.dataset.claim, open = q.ok && q.claimOpen.includes(days);
    const option = d && d.claimOptions ? d.claimOptions.find(o => o.days === days) : null;
    b.disabled = !open;
    b.setAttribute("aria-pressed", String(q.ok && q.claimDays === days));
    b.querySelector("small").textContent = !q.ok ? "" : !open ? "passed" : option && option.available ? usdMicro(option.feeTotalMicro) : "…";
  });
}

const setText = (id, text) => { $(id).textContent = text; };
function renderHow(q, result) {
  const d = result && result.data;
  if (!d) { ["co-h-fwd", "co-h-rate", "co-h-claim", "co-h-method", "co-h-params"].forEach(id => setText(id, "—")); return; }
  setText("co-h-fwd", perHour4(d.forward) + " average over the window, flat at the supplier’s rate");
  setText("co-h-rate", perHour(d.postedRate) + (result.offline ? ", a sample rate priced in this browser" : ` · posted ${fmtMid(Date.parse(d.rateAsOf), q.w.tz)}`));
  setText("co-h-claim", `${d.claimLeadDays} days before the window · claim by ${fmtMid(Date.parse(d.claimBy), q.w.tz)}`);
  setText("co-h-method", d.modelId + (Number.isFinite(d.computeMs) ? ` · priced in ${d.computeMs < 10 ? d.computeMs.toFixed(1) : Math.round(d.computeMs)} ms` : ""));
  setText("co-h-params", `${d.paramsVersion} · ${d.paramSource === "placeholder" ? "placeholder defaults, uncalibrated" : "calibrated"}`);
}

function renderWarnings(d) {
  const box = $("co-q-warn");
  box.textContent = "";
  (d ? d.warnings : []).filter(w => w.code !== "REFUND_NOT_PRICED").forEach(w => {
    const p = document.createElement("p");
    p.className = "co-note";
    p.textContent = w.text;
    box.appendChild(p);
  });
}

function sourceText(q, result) {
  if (q.noSupplier) return `No supplier posts a ${q.g} rate in ${regionKey(q.region)} yet. Try another region.`;
  if (result && result.error) return result.error;
  if (!result) return q.ok ? "Pricing…" : "";
  return result.offline
    ? "Indicative price from this browser on a sample supplier rate. The pricing service did not answer."
    : "Priced by Dodona pricing v1 on the supplier’s posted rate. Each hour you use is billed at the lower of the cap and that rate.";
}

function renderQuote() {
  const q = quote(), dash = "—";
  $("co-qty-read").textContent = qtyLabel(q.n);
  $("co-rfq").hidden = !q.rfq;
  renderWindow(q.w);
  renderStrike(q);
  $("co-quote-title").textContent = `${q.g} · Price cap`;
  $("co-q-price-l").textContent = "Cap price";
  $("co-q-compute-l").textContent = "Most you’ll pay if you use it";
  $("co-q-total-l").textContent = "All-in, at most";
  $("co-q-hours").textContent = q.ok ? q.gpuHours.toLocaleString("en-US") : dash;
  if (q.ok && !liveFor(q)) scheduleQuote(q);
  const result = liveFor(q), d = result && result.data, wait = q.ok && !(result && result.error) ? "…" : dash;
  const fee = d && d.fee;
  renderClaim(q, d);
  $("co-q-price").textContent = d ? perHour(d.strike) : q.strike > 0 ? perHour(q.strike) : wait;
  $("co-q-per").textContent = fee ? perHour4(fee.perGpuHour) : "";
  $("co-q-fee").textContent = fee ? usdMicro(fee.totalMicro) : wait;
  $("co-q-capfee").textContent = fee ? usdMicro(fee.priceCapMicro) : wait;
  $("co-q-reserve").textContent = fee ? usdMicro(fee.reservationMicro) : wait;
  $("co-q-platform").textContent = fee ? usdMicro(fee.platformMicro) : wait;
  $("co-q-upfront").textContent = d ? usdMicro(d.payNowMicro) : wait;
  $("co-q-compute").textContent = d ? usdMicro(d.computeIfUsedMicro) : wait;
  $("co-q-be-row").hidden = false;
  $("co-q-be").textContent = d ? perHour(round2(d.breakEven)) : wait;
  $("co-q-total").textContent = d ? usdMicro(d.payNowMicro + d.computeIfUsedMicro) : wait;
  $("co-q-source").textContent = sourceText(q, result);
  $("co-q-source").classList.toggle("co-offline", Boolean(d && result.offline));
  $("co-fee-tag").hidden = !d || result.offline;
  renderWarnings(d);
  renderHow(q, result);
  const tz = q.w.tz;
  $("co-t-now").textContent = fmtDate(Date.now(), tz);
  $("co-t-claim").textContent = q.ok ? fmtMid(q.claim, tz) : dash;
  $("co-t-start").textContent = q.ok ? fmtMid(q.w.start, tz) : dash;
  $("co-t-end").textContent = q.ok ? fmtMid(q.w.end, tz) : dash;
  $("co-buy").disabled = !q.ok || Boolean(result && result.error);
}
function renderAll() {
  renderTabs(); renderChart(); updateLimits(); renderQuote();
}

function fillList(list, rows) {
  list.textContent = "";
  rows.forEach(([label, value, sub, strong]) => {
    const row = document.createElement("div"), dt = document.createElement("dt"), dd = document.createElement("dd");
    if (strong) row.className = "co-dl-strong";
    dt.textContent = label; dd.textContent = value;
    if (sub) { const s = document.createElement("small"); s.textContent = sub; dd.appendChild(s); }
    row.append(dt, dd); list.appendChild(row);
  });
}
function summaryRows({ q, result }) {
  const d = result.data, fee = d.fee;
  return [
    ["Compute", `${q.g} · ${qtyLabel(q.n)}`, q.region + " (preference)"],
    ["Window", `${fmtLong(q.w.start, q.w.tz)} → ${fmtLong(q.w.end, q.w.tz)}`, `${q.w.hours} h · ${q.gpuHours.toLocaleString("en-US")} GPU-hours`],
    ["UTC", fmtUtcRange(q.w.start, q.w.end)],
    ["Claim by", fmtLong(q.claim, q.w.tz), "Claimed hours are take-or-pay. Unclaimed GPUs lapse, and the fee is kept."],
    ["Protection", `Price cap at ${perHour(d.strike)}`, `Each hour billed at the lower of the cap and the supplier’s posted rate. Pays off above ${perHour(round2(d.breakEven))}`],
    ["Pay now", usdMicro(d.payNowMicro), `Price cap ${usdMicro(fee.priceCapMicro)} and capacity reservation ${usdMicro(fee.reservationMicro)}, of which Dodona keeps ${usdMicro(fee.platformMicro)}`, true],
    ["Most you’ll pay if you use it", usdMicro(d.computeIfUsedMicro)],
    ["All-in, at most", usdMicro(d.payNowMicro + d.computeIfUsedMicro), null, true],
    ["Pricing", result.offline ? "Indicative, priced in this browser" : `${d.modelId} · supplier rate ${usd2(d.postedRate)}`],
  ];
}
function demoRef() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", bytes = crypto.getRandomValues(new Uint8Array(6));
  return "DOD-" + Array.from(bytes, b => chars[b % chars.length]).join("");
}

// Review always shows a priced quote: a pending or debounced request is settled first.
async function openReview() {
  const q = quote();
  if (!q.ok) return;
  const result = liveFor(q) || await fetchQuote(q);
  if (quote().key !== q.key || !result.data) return;
  pending = { q, result };
  fillList($("co-review-list"), summaryRows(pending));
  $("co-consent").checked = false; $("co-confirm").disabled = true;
  $("co-review").hidden = false; $("co-receipt").hidden = true;
  const d = $("co-dialog");
  if (d.showModal) d.showModal(); else d.setAttribute("open", "");
}
function closeDialog() { const d = $("co-dialog"); if (d.close) d.close(); else d.removeAttribute("open"); }

// Demo bookings for the dashboard (sessionStorage only; nothing is sent to the server).
function saveBooking(ref, { q, result }) {
  const d = result.data;
  const booking = {
    ref, gpu: q.g, count: q.n, start: q.params.start, end: q.params.end, type: "call",
    strike: d.strike, premiumPerGpuHour: d.fee.perGpuHour, premiumTotal: d.fee.totalMicro / 1e6,
    region: q.params.region, config: CONFIG, createdAt: new Date().toISOString(),
  };
  try {
    const saved = JSON.parse(sessionStorage.getItem(BOOKINGS_KEY) || "[]");
    sessionStorage.setItem(BOOKINGS_KEY, JSON.stringify((Array.isArray(saved) ? saved : []).concat([booking])));
  } catch {
    // Storage blocked (private mode or a sandbox): the receipt still shows; the dashboard will not list it.
  }
}
// Fire-and-forget audit event; no personal data, and any failure or non-2xx answer is ignored.
const fmtShort = t => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
function auditSummary({ q, result }) {
  const d = result.data, [sd, sm] = fmtShort(q.w.start).split(" "), end = fmtShort(q.w.end);
  const dates = end.endsWith(" " + sm) ? `${sd}–${end}` : `${sd} ${sm}–${end}`;
  return `Booking · ${q.g} × ${q.n} · ${dates} · call ${usd2(d.strike)} · fee ${usd2(d.fee.perGpuHour)}/h`;
}
function sendAudit(ref, booked) {
  try {
    if (!window.fetch) return;
    fetch(AUDIT_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "booking_created", ref, summary: auditSummary(booked) }) }).catch(() => {});
  } catch {
    // Audit is best effort; the demo receipt never depends on it.
  }
}
function confirmBooking() {
  if (!pending || !$("co-consent").checked) return;
  if (pending.q.claim < Date.now()) { closeDialog(); renderQuote(); return; }
  const ref = demoRef();
  $("co-ref").textContent = ref;
  fillList($("co-receipt-list"), summaryRows(pending));
  saveBooking(ref, pending);
  sendAudit(ref, pending);
  $("co-review").hidden = true; $("co-receipt").hidden = false;
  $("co-r-title").focus();
}
function startAnother() {
  closeDialog(); pending = null;
  state.strikeFactor = 1; state.strikeCustom = null; state.claimDays = 3;
  $("co-qty").value = "8"; $("co-region").selectedIndex = 0;
  setDefaults(); renderAll();
}

// The index history is shown only when every GPU has a usable series.
const isDay = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const validSeries = s => Array.isArray(s) && s.length >= 2 && s.every(p => Array.isArray(p) && isDay(p[0]) && Number.isFinite(p[1]) && p[1] > 0);
async function loadPrices() {
  if (!window.fetch || !window.AbortController) return;
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), PRICE_TIMEOUT);
  try {
    // the index history is served only while its display is licensed, so ask first and never request it otherwise
    const market = await fetch("/api/market", { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!market.ok || (await market.json())?.indexLicensed !== true) return;
    const res = await fetch("/api/prices", { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) return;
    const body = await res.json();
    if (!body || !body.data || !ORDER.every(g => validSeries(body.data[g]))) return;
    DATA = body.data;
    priceSource = { asOf: isDay(body.asOf) ? body.asOf : DATA[state.gpu].at(-1)[0], live: body.live === true };
    const focusedTab = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.gpu : null;
    renderTabs(); renderChart();
    if (focusedTab) $("co-tabs").querySelector(`[data-gpu="${focusedTab}"]`).focus();
  } catch {
    // No endpoint, offline, or slow: the chart stays empty; quotes never depend on it.
  } finally { clearTimeout(timer); }
}

setupControls();
setDefaults();
renderAll();
loadPrices();

$("co-form").addEventListener("submit", e => e.preventDefault());
$("co-qty").addEventListener("change", renderQuote);
$("co-region").addEventListener("change", () => { renderTabs(); renderChart(); renderQuote(); });
$("co-tz").addEventListener("change", () => { updateLimits(); renderChart(); renderQuote(); });
["co-start-d", "co-start-h"].forEach(id => $(id).addEventListener("change", () => { applyPreset(); updateLimits(); renderChart(); renderQuote(); }));
["co-end-d", "co-end-h"].forEach(id => $(id).addEventListener("change", () => { state.preset = null; renderChart(); renderQuote(); }));
document.querySelectorAll("#paper-order [data-preset]").forEach(b => b.addEventListener("click", () => { state.preset = b.dataset.preset; applyPreset(); updateLimits(); renderChart(); renderQuote(); }));
document.querySelectorAll("#paper-order [data-strike]").forEach(b => b.addEventListener("click", () => {
  state.strikeFactor = +b.dataset.strike; state.strikeCustom = null;
  renderChart(); renderQuote();
}));
document.querySelectorAll("#paper-order [data-claim]").forEach(b => b.addEventListener("click", () => {
  state.claimDays = +b.dataset.claim;
  renderQuote();
}));
$("co-strike-in").addEventListener("input", e => {
  const value = e.target.value === "" ? NaN : Number(e.target.value);
  state.strikeFactor = null; state.strikeCustom = Number.isFinite(value) ? round2(value) : null;
  renderChart(); renderQuote();
});
$("co-buy").addEventListener("click", openReview);
$("co-back").addEventListener("click", closeDialog);
$("co-consent").addEventListener("change", e => { $("co-confirm").disabled = !e.target.checked; });
$("co-confirm").addEventListener("click", confirmBooking);
$("co-again").addEventListener("click", startAnother);
let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderChart, 120); });
})();
