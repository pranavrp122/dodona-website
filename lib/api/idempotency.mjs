/** Idempotency-Key replays for /v1: a claim before any work, the stored answer replayed for 24 hours, abandoned claims taken over. */
import { get, transaction } from '../db.mjs';
import { ApiError } from './errors.mjs';

const MINUTE = 60 * 1000;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * MINUTE;
export const ABANDONED_CLAIM_MS = 5 * MINUTE;
export const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/;
const iso = ms => new Date(ms).toISOString();
const conflictError = message => new ApiError(409, 'IDEMPOTENCY_CONFLICT', message, { param: 'Idempotency-Key' });

/**
 * Claims (api key, Idempotency-Key) before any work, so a concurrent duplicate sees the claim and is refused.
 * Returns the stored { status, body } to replay, or null when this request should run.
 */
export function claim(db, apiKeyId, idempotencyKey, method, path, nowMs) {
  return transaction(db, () => {
    db.prepare('DELETE FROM api_idempotency WHERE created_at < ?').run(iso(nowMs - IDEMPOTENCY_TTL_MS));
    const row = get(db, 'SELECT * FROM api_idempotency WHERE api_key_id = ? AND idempotency_key = ?', apiKeyId, idempotencyKey);
    if (row && (row.method !== method || row.path !== path)) throw conflictError('This Idempotency-Key was already used for a different request.');
    const abandoned = row && row.response_status == null && nowMs - Date.parse(row.created_at) > ABANDONED_CLAIM_MS;
    if (abandoned) {
      // a claim that never got an answer (the server stopped mid-request) is taken over by this retry
      db.prepare('UPDATE api_idempotency SET created_at = ? WHERE api_key_id = ? AND idempotency_key = ?').run(iso(nowMs), apiKeyId, idempotencyKey);
      return null;
    }
    if (row && row.response_status == null) throw conflictError('A request with this Idempotency-Key is still running. Retry shortly.');
    if (row) return { status: row.response_status, body: JSON.parse(row.response_body) };
    db.prepare('INSERT INTO api_idempotency (api_key_id, idempotency_key, method, path, created_at) VALUES (?, ?, ?, ?, ?)').run(apiKeyId, idempotencyKey, method, path, iso(nowMs));
    return null;
  });
}

/** Answers below 500 are kept for replay; a server-side failure frees the key so the client can retry. */
export function settle(db, apiKeyId, idempotencyKey, status, body) {
  if (status >= 500) db.prepare('DELETE FROM api_idempotency WHERE api_key_id = ? AND idempotency_key = ?').run(apiKeyId, idempotencyKey);
  else db.prepare('UPDATE api_idempotency SET response_status = ?, response_body = ? WHERE api_key_id = ? AND idempotency_key = ?').run(status, JSON.stringify(body), apiKeyId, idempotencyKey);
}
