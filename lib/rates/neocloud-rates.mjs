/** The seeded stand-in neoclouds post an on-demand rate per GPU model and region into the rate feed (WS2 item 2). */
import samples from '../../data/sample-posted-rates.json' with { type: 'json' };
import { transaction } from '../db.mjs';
import { newestEntry, publishRate } from './feed.mjs';

// half the default staleness limit, so a long-running server always has a rate fresh enough to quote on
const REPOST_MS = 12 * 3600 * 1000;

export const SAMPLE_POSTED_RATES = Object.freeze(samples.rates.map(r => Object.freeze({
  supplierId: r.supplier_id, gpuModel: r.gpu_model, region: r.region, rateMicro: Math.round(r.rate_usd * 1e6),
})));

// the longest gap filled in one call, about 400 days, so a far-advanced clock cannot write an unbounded number of rows
const MAX_FILL = 800;

/**
 * Posts each sample rate at `nowMs` when the feed has none for that supplier, GPU model and region, or its newest entry
 * is 12 hours old or more. A longer gap is filled at the same 12-hour cadence, so every clock between the newest entry and
 * `nowMs` (accounts run their own clocks) has a rate fresh enough to quote on. Nothing is ever changed or backdated.
 */
export function seedPostedRates(db, nowMs) {
  return transaction(db, () => SAMPLE_POSTED_RATES.filter(rate => {
    const newest = newestEntry(db, rate);
    const newestMs = newest ? Date.parse(newest.effectiveAt) : null;
    if (newestMs != null && newestMs > nowMs - REPOST_MS) return false;
    const first = newestMs == null ? nowMs : Math.max(newestMs + REPOST_MS, nowMs - MAX_FILL * REPOST_MS);
    for (let t = first; t < nowMs; t += REPOST_MS) post(db, rate, t);
    post(db, rate, nowMs);
    return true;
  }).length);
}

function post(db, rate, ms) {
  const at = new Date(ms).toISOString();
  publishRate(db, { ...rate, effectiveAt: at, label: samples.label }, at);
}
