/** SSH public key checks for the compute pool. Key text is parsed here and stored as data; it never reaches a shell. */
import { createHash } from 'node:crypto';
import { invalid } from '../validate.mjs';

export const MAX_KEY_LENGTH = 4096;
const TYPES = Object.freeze(['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521']);
const LINE = /^(\S+) ([A-Za-z0-9+/]+={0,2})(?: [A-Za-z0-9@._+=,:\/ -]{1,200})?$/;
const MIN_RSA_BITS = 2048;

const bad = message => invalid(message, 'invalid_key');

// reads the length-prefixed strings of the SSH wire format; throws on a short or overlong blob
function readStrings(blob, count) {
  const parts = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 4 > blob.length) throw bad('The key data is cut short.');
    const length = blob.readUInt32BE(at);
    if (at + 4 + length > blob.length) throw bad('The key data is cut short.');
    parts.push(blob.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  if (at !== blob.length) throw bad('The key data has extra bytes after the key.');
  return parts;
}

function checkBody(type, blob) {
  if (type === 'ssh-ed25519') {
    const [name, key] = readStrings(blob, 2);
    if (name.toString('latin1') !== type || key.length !== 32) throw bad('The key data does not match its type.');
    return;
  }
  if (type === 'ssh-rsa') {
    const [name, , modulus] = readStrings(blob, 3);
    if (name.toString('latin1') !== type) throw bad('The key data does not match its type.');
    const bits = (modulus.length - (modulus[0] === 0 ? 1 : 0)) * 8;
    if (bits < MIN_RSA_BITS) throw bad(`Use an RSA key of at least ${MIN_RSA_BITS} bits, or an ed25519 key.`);
    return;
  }
  const [name, curve] = readStrings(blob, 3);
  if (name.toString('latin1') !== type || curve.toString('latin1') !== type.slice('ecdsa-sha2-'.length)) throw bad('The key data does not match its type.');
}

/** Checks one public key line and returns { publicKey (type and data, comment dropped), fingerprint (SHA256:…) }. */
export function parsePublicKey(value) {
  if (typeof value !== 'string' || !value.trim()) throw bad('Paste your SSH public key.');
  if (value.length > MAX_KEY_LENGTH) throw bad('That key is too long. Paste a single public key line.');
  const text = value.trim();
  if (/[\r\n]/.test(text)) throw bad('Paste one key on a single line.');
  const match = text.match(LINE);
  if (!match) throw bad('Paste a public key that starts with ssh-ed25519, ssh-rsa or ecdsa-sha2, followed by the key data.');
  const [, type, data] = match;
  if (!TYPES.includes(type)) throw bad('Use an ssh-ed25519, ssh-rsa or ecdsa-sha2-nistp key.');
  const blob = Buffer.from(data, 'base64');
  if (blob.toString('base64') !== data) throw bad('The key data is not valid base64.');
  checkBody(type, blob);
  const fingerprint = `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
  return { publicKey: `${type} ${data}`, fingerprint };
}
