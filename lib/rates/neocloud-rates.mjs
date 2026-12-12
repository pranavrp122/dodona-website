/** The seeded stand-in neoclouds post an on-demand rate per GPU model and region into the rate feed (WS2 item 2). */
import samples from '../../data/sample-posted-rates.json' with { type: 'json' };
import { transaction } from '../db.mjs';
import { newestEntry, publishRate } from './feed.mjs';

// half the default staleness limit, so a long-running server always has a rate fresh enough to quote on
const REPOST_MS = 12 * 3600 * 1000;

export const SAMPLE_POSTED_RATES = Object.freeze(samples.rates.map(r => Object.freeze({
  supplierId: r.supplier_id, gpuModel: r.gpu_model, region: r.region, rateMicro: Math.round(r.rate_usd * 1e6),
})));

/**
 * Posts each sample rate at `nowMs` when the feed has none for that supplier, GPU model and region, or its newest entry
 * is 12 hours old or more. Safe to call on every seed: a fresh database gets current entries, nothing is ever changed.
 */
export function seedPostedRates(db, nowMs) {
  const at = new Date(nowMs).toISOString();
  return transaction(db, () => SAMPLE_POSTED_RATES.filter(rate => {
    const newest = newestEntry(db, rate);
    if (newest && Date.parse(newest.effectiveAt) > nowMs - REPOST_MS) return false;
    publishRate(db, { ...rate, effectiveAt: at, label: samples.label }, at);
    return true;
  }).length);
}
