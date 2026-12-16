/**
 * Lazy upkeep of the supplier tables, run at most once an hour per database from the /v1 dispatcher. It removes any
 * webhook endpoint a shared sample supplier still has, purges quotes that expired unbooked, and purges webhook deliveries
 * that were delivered or given up, with their events once nothing is pending for them. A quote that a contract, order or
 * offer was made from is kept forever, so a booking can always be replayed.
 */
import { transaction } from '../db.mjs';
import { removeSampleEndpoints } from './webhooks.mjs';

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;

const days = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) >= 1 ? Number(value) : fallback);

/** Retention in days; QUOTE_RETENTION_DAYS and WEBHOOK_RETENTION_DAYS override the defaults. */
export const RETENTION = Object.freeze({
  quoteDays: days(process.env.QUOTE_RETENTION_DAYS, 7),
  webhookDays: days(process.env.WEBHOOK_RETENTION_DAYS, 30),
});

const lastRun = new WeakMap();

/** Purges what is older than the retention. Returns the number of rows removed from each table. */
export function purgeOld(db, nowMs, { quoteDays = RETENTION.quoteDays, webhookDays = RETENTION.webhookDays } = {}) {
  const quoteCutoff = new Date(nowMs - quoteDays * DAY_MS).toISOString();
  const webhookCutoff = new Date(nowMs - webhookDays * DAY_MS).toISOString();
  return transaction(db, () => ({
    quotes: Number(db.prepare(`DELETE FROM quotes WHERE expires_at < ?
      AND NOT EXISTS (SELECT 1 FROM contracts c WHERE c.quote_id = quotes.id)
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.quote_id = quotes.id)
      AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.quote_id = quotes.id)`).run(quoteCutoff).changes),
    deliveries: Number(db.prepare(`DELETE FROM webhook_deliveries WHERE (delivered_at IS NOT NULL AND delivered_at < ?) OR (failed_at IS NOT NULL AND failed_at < ?)`)
      .run(webhookCutoff, webhookCutoff).changes),
    events: Number(db.prepare(`DELETE FROM api_events WHERE created_at < ?
      AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id = api_events.id AND d.delivered_at IS NULL AND d.failed_at IS NULL)`).run(webhookCutoff).changes),
  }));
}

/** Runs the upkeep when it has not run on this database in the last hour (by `nowMs`). Returns what it did, or null. */
export function maintain(db, nowMs) {
  const previous = lastRun.get(db);
  if (previous !== undefined && Math.abs(nowMs - previous) < HOUR_MS) return null;
  lastRun.set(db, nowMs);
  return { sampleEndpoints: removeSampleEndpoints(db), ...purgeOld(db, nowMs) };
}
