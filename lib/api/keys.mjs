/**
 * API keys for /v1: secret (sk_test_, sk_live_) and publishable (pk_test_, pk_live_). Made once and shown once, stored only
 * as a SHA-256 hash, listed by prefix and last four, revoked by the owner. A provider account's keys act for its neocloud.
 */
import { createHash, randomBytes } from 'node:crypto';
import { all, get, newId } from '../db.mjs';
import { BUYING_ROLES } from '../route.mjs';
import { PlatformError, conflict, invalid, notFound, onlyKeys, text } from '../validate.mjs';

export const KEY_KINDS = Object.freeze(['secret', 'publishable']);
export const KEY_MODES = Object.freeze(['test', 'live']);
export const MAX_ACTIVE_KEYS = 5;
const KIND_PREFIX = { secret: 'sk', publishable: 'pk' };
const BODY_LENGTH = 40;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// 248 is the largest multiple of 62 below 256, so bytes at or above it are dropped and every character is equally likely
const UNBIASED_LIMIT = 248;
const SHOWN_BODY = 5;
export const KEY_PATTERN = /^(sk|pk)_(test|live)_[0-9A-Za-z]{40}$/;
const LAST_USED_EVERY_MS = 60 * 1000;

/** A fresh key such as sk_test_ followed by 40 base62 characters drawn without modulo bias. */
export function generateKey(kind = 'secret', mode = 'test') {
  let body = '';
  while (body.length < BODY_LENGTH) {
    for (const byte of randomBytes(64)) {
      if (byte < UNBIASED_LIMIT && body.length < BODY_LENGTH) body += ALPHABET[byte % ALPHABET.length];
    }
  }
  return `${KIND_PREFIX[kind]}_${mode}_${body}`;
}

export const hashKey = key => createHash('sha256').update(key).digest('hex');

export const apiKeyView = row => ({ id: row.id, name: row.name, kind: row.kind, mode: row.mode, prefix: row.prefix, last4: row.last4, createdAt: row.created_at, lastUsedAt: row.last_used_at });

/** The account's keys that still work, newest first, without any secret. */
export const listApiKeys = (db, accountId) => all(db, 'SELECT * FROM api_keys WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id', accountId).map(apiKeyView);

const isSupplier = account => account.role === 'provider' && Boolean(account.neocloud_id);

function choice(value, allowed, fallback, name) {
  if (value === undefined) return fallback;
  if (!allowed.includes(value)) throw invalid(`${name} must be one of ${allowed.join(', ')}.`);
  return value;
}

/**
 * Makes a key; returns { key (the view), secret } and the secret is never available again. Live keys are refused while
 * `liveAllowed` is false, which is always the case while the platform runs on sample data.
 */
export function createApiKey(db, account, body, at, { liveAllowed = false } = {}) {
  const fields = onlyKeys(body, ['name', 'kind', 'mode']);
  const name = text(fields.name, 'Name', { max: 60 });
  const kind = choice(fields.kind, KEY_KINDS, 'secret', 'Kind');
  const mode = choice(fields.mode, KEY_MODES, 'test', 'Mode');
  if (mode === 'live' && !liveAllowed) throw new PlatformError(403, 'LIVE_KEYS_UNAVAILABLE', 'Live keys cannot be issued while the platform runs on sample data. Use a test key.');
  if (!isSupplier(account) && !BUYING_ROLES.includes(account.role)) throw new PlatformError(403, 'ACCOUNT_NOT_ALLOWED', 'This account cannot hold API keys.');
  if (kind === 'publishable' && !isSupplier(account)) throw invalid('Publishable keys are for providers, who embed them in their own pages.');
  if (listApiKeys(db, account.id).length >= MAX_ACTIVE_KEYS) throw conflict(`An account can have ${MAX_ACTIVE_KEYS} API keys at once. Revoke one first.`, 'too_many_keys');
  const secret = generateKey(kind, mode);
  const prefix = secret.slice(0, secret.length - BODY_LENGTH + SHOWN_BODY);
  const row = { id: newId('ak'), account_id: account.id, name, kind, mode, prefix, last4: secret.slice(-4), key_hash: hashKey(secret), created_at: at };
  db.prepare('INSERT INTO api_keys (id, account_id, name, kind, mode, prefix, last4, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(row.id, row.account_id, row.name, row.kind, row.mode, row.prefix, row.last4, row.key_hash, row.created_at);
  return { key: apiKeyView({ ...row, last_used_at: null }), secret };
}

/** Revokes one of the account's own keys; another account's key reads as missing. */
export function revokeApiKey(db, account, id, at) {
  const row = get(db, 'SELECT * FROM api_keys WHERE id = ? AND account_id = ? AND revoked_at IS NULL', id, account.id);
  if (!row) throw notFound('No active API key with that id on this account.');
  db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(at, id);
  return apiKeyView(row);
}

/**
 * The key row, its account and its scope for a presented secret, or null; revoked keys never match. The scope's
 * `supplierId` is the provider account's neocloud, or null for a buying account.
 */
export function findApiKey(db, secret) {
  if (typeof secret !== 'string' || !KEY_PATTERN.test(secret)) return null;
  const key = get(db, 'SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL', hashKey(secret));
  if (!key) return null;
  const account = get(db, 'SELECT * FROM accounts WHERE id = ?', key.account_id);
  if (!account) return null;
  return { key, account, scope: { supplierId: isSupplier(account) ? account.neocloud_id : null, buyer: BUYING_ROLES.includes(account.role) } };
}

/** Records use at most once a minute per key, so busy clients do not write on every call. */
export function touchApiKey(db, key, nowMs) {
  if (key.last_used_at && nowMs - Date.parse(key.last_used_at) < LAST_USED_EVERY_MS) return;
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), key.id);
}
