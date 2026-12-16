/** Developer API keys: made once and shown once, stored only as a SHA-256 hash, listed by prefix and last four, revoked by the owner. */
import { createHash, randomBytes } from 'node:crypto';
import { all, get, newId } from '../db.mjs';
import { conflict, notFound, onlyKeys, text } from '../validate.mjs';

export const KEY_PREFIX = 'dod_sk_';
export const MAX_ACTIVE_KEYS = 5;
const BODY_LENGTH = 40;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// 248 is the largest multiple of 62 below 256, so bytes at or above it are dropped and every character is equally likely
const UNBIASED_LIMIT = 248;
const SHOWN_PREFIX = KEY_PREFIX.length + 5;
export const KEY_PATTERN = /^dod_sk_[0-9A-Za-z]{40}$/;
const LAST_USED_EVERY_MS = 60 * 1000;

/** A fresh secret key: dod_sk_ and 40 base62 characters drawn without modulo bias. */
export function generateKey() {
  let body = '';
  while (body.length < BODY_LENGTH) {
    for (const byte of randomBytes(64)) {
      if (byte < UNBIASED_LIMIT && body.length < BODY_LENGTH) body += ALPHABET[byte % ALPHABET.length];
    }
  }
  return KEY_PREFIX + body;
}

export const hashKey = key => createHash('sha256').update(key).digest('hex');

export const apiKeyView = row => ({ id: row.id, name: row.name, prefix: row.prefix, last4: row.last4, createdAt: row.created_at, lastUsedAt: row.last_used_at });

/** The account's keys that still work, newest first, without any secret. */
export const listApiKeys = (db, accountId) => all(db, 'SELECT * FROM api_keys WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id', accountId).map(apiKeyView);

/** Makes a key named `name`; returns { key (the view), secret } and the secret is never available again. */
export function createApiKey(db, account, body, at) {
  const name = text(onlyKeys(body, ['name']).name, 'Name', { max: 60 });
  if (listApiKeys(db, account.id).length >= MAX_ACTIVE_KEYS) throw conflict(`An account can have ${MAX_ACTIVE_KEYS} API keys at once. Revoke one first.`, 'too_many_keys');
  const secret = generateKey();
  const row = { id: newId('ak'), account_id: account.id, name, prefix: secret.slice(0, SHOWN_PREFIX), last4: secret.slice(-4), key_hash: hashKey(secret), created_at: at };
  db.prepare('INSERT INTO api_keys (id, account_id, name, prefix, last4, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(row.id, row.account_id, row.name, row.prefix, row.last4, row.key_hash, row.created_at);
  return { key: apiKeyView({ ...row, last_used_at: null }), secret };
}

/** Revokes one of the account's own keys; another account's key reads as missing. */
export function revokeApiKey(db, account, id, at) {
  const row = get(db, 'SELECT * FROM api_keys WHERE id = ? AND account_id = ? AND revoked_at IS NULL', id, account.id);
  if (!row) throw notFound('No active API key with that id on this account.');
  db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(at, id);
  return apiKeyView(row);
}

/** The key row and its account for a presented secret, or null; revoked keys never match. */
export function findApiKey(db, secret) {
  if (!KEY_PATTERN.test(secret)) return null;
  const row = get(db, 'SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL', hashKey(secret));
  if (!row) return null;
  return { key: row, account: get(db, 'SELECT * FROM accounts WHERE id = ?', row.account_id) };
}

/** Records use at most once a minute per key, so busy clients do not write on every call. */
export function touchApiKey(db, key, nowMs) {
  if (key.last_used_at && nowMs - Date.parse(key.last_used_at) < LAST_USED_EVERY_MS) return;
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), key.id);
}
