/** The seeded stand-in neoclouds post an on-demand rate per GPU model and region into the rate feed (WS2 item 2). */
import samples from '../../data/sample-posted-rates.json' with { type: 'json' };
import { transaction } from '../db.mjs';
import { newestEntry, publishRate, rateAt } from './feed.mjs';

// half the default staleness limit, so a long-running server always has a rate fresh enough to quote on
const REPOST_MS = 12 * 3600 * 1000;

export const SAMPLE_POSTED_RATES = Object.freeze(samples.rates.map(r => Object.freeze({
  supplierId: r.supplier_id, gpuModel: r.gpu_model, region: r.region, rateMicro: Math.round(r.rate_usd * 1e6),
})));

// the longest gap filled in one call, about 400 days, so a far-advanced clock cannot write an unbounded number of rows
const MAX_FILL = 800;

/**
 * Posts each sample rate at `nowMs` when the rate in effect at `nowMs` is missing or 12 hours old or more, whatever later
 * entries the feed holds (a visitor's post dated ahead, or a console clock run far ahead). A longer gap since the entry
 * in effect is filled at the same 12-hour cadence, so every clock between it and `nowMs` (accounts run their own clocks)
 * has a rate fresh enough to quote on. Entries are inserted before later-dated ones where needed, never before the
 * feed's first entry, and never backdated.
 */
export function seedPostedRates(db, nowMs) {
  return transaction(db, () => SAMPLE_POSTED_RATES.filter(rate => {
    const inEffect = rateAt(db, rate, nowMs);
    const inEffectMs = inEffect ? Date.parse(inEffect.effectiveAt) : null;
    if (inEffectMs != null && inEffectMs > nowMs - REPOST_MS) return false;
    // a clock earlier than the whole feed never writes before its first entry
    if (inEffect == null && newestEntry(db, rate)) return false;
    const first = inEffectMs == null ? nowMs : Math.max(inEffectMs + REPOST_MS, nowMs - MAX_FILL * REPOST_MS);
    for (let t = first; t < nowMs; t += REPOST_MS) post(db, rate, t);
    post(db, rate, nowMs);
    return true;
  }).length);
}

function post(db, rate, ms) {
  const at = new Date(ms).toISOString();
  // a later-dated entry may already exist, so the entry goes in at its own time
  publishRate(db, { ...rate, effectiveAt: at, label: samples.label }, at, { fill: true });
}
