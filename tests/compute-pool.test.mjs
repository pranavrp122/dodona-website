// Compute pool library: the placeholder fee quote, SSH key checks, and the lease lifecycle against the in-memory backend.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { openDatabase, insert, all, get } from '../lib/db.mjs';
import { FEE_RATES } from '../lib/booking/config.mjs';
import { quoteLease, processingSettings } from '../lib/compute/fees.mjs';
import { parsePublicKey, MAX_KEY_LENGTH } from '../lib/compute/keys.mjs';
import { seedComputeClasses, listPool, saveClass } from '../lib/compute/classes.mjs';
import { saveKey, buyLease, startLease, stopLease, reconcileLease, reconcileAll, leaseView, START_TIMEOUT_MS } from '../lib/compute/leases.mjs';
import { createSimulatedBackend } from '../lib/compute/simulated.mjs';
import { createBackendSet } from '../lib/compute/backend.mjs';
import { runName } from '../lib/compute/dstack.mjs';

const card = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' };
const MINUTE = 60 * 1000;

/* ---------- SSH key builders: real keys from node:crypto in the OpenSSH wire format ---------- */
const sshString = value => { const buf = Buffer.from(value); const len = Buffer.alloc(4); len.writeUInt32BE(buf.length); return Buffer.concat([len, buf]); };
const mpint = buf => sshString(buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const b64url = text => Buffer.from(text, 'base64url');
const CURVES = { nistp256: 'P-256', nistp384: 'P-384', nistp521: 'P-521' };

function blobFor(type) {
  if (type === 'ssh-ed25519') return Buffer.concat([sshString(type), sshString(b64url(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x))]);
  if (type === 'ssh-rsa') {
    const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
    return Buffer.concat([sshString(type), mpint(b64url(jwk.e)), mpint(b64url(jwk.n))]);
  }
  const curve = type.slice('ecdsa-sha2-'.length);
  const jwk = generateKeyPairSync('ec', { namedCurve: CURVES[curve] }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([sshString(type), sshString(curve), sshString(Buffer.concat([Buffer.from([4]), b64url(jwk.x), b64url(jwk.y)]))]);
}
const keyLine = (type, comment = 'sam@laptop') => `${type} ${blobFor(type).toString('base64')}${comment ? ` ${comment}` : ''}`;

/* ---------- fixtures ---------- */
function setup({ slots = 1 } = {}) {
  const db = openDatabase(':memory:');
  let time = Date.parse('2026-12-01T09:00:00Z');
  const at = new Date(time).toISOString();
  const accounts = ['buyer', 'other'].map(name => insert(db, 'accounts', { id: `acc_${name}`, email: `${name}@example.invalid`, password_hash: 'x', company: name, role: 'buyer', demo_now: '2026-01-01T00:00:00.000Z' }, at));
  seedComputeClasses(db, at);
  if (slots !== 1) saveClass(db, { key: 'rtx5090-32', slots }, at);
  const inner = createSimulatedBackend({ sshHost: 'ssh.test.invalid', now: () => time });
  const calls = { launch: [], stop: [] };
  const raw = {
    ...inner,
    launch: async input => { calls.launch.push(input); return inner.launch(input); },
    stop: async ref => { calls.stop.push(ref); return inner.stop(ref); },
  };
  return { db, backend: setOf(raw), raw, inner, calls, buyer: accounts[0], other: accounts[1], now: () => time, advance: ms => { time += ms; } };
}
// one backend serving both names, as when COMPUTE_BACKEND is the in-memory one
const setOf = backend => createBackendSet({ main: backend, sample: backend });
const buy = (s, account = s.buyer, hours = 1) => buyLease(s.db, s.backend, account, { classKey: 'rtx5090-32', hours, card }, s.now());
const withKey = (s, account = s.buyer) => saveKey(s.db, account, keyLine('ssh-ed25519'), s.now());
const reload = (s, lease) => get(s.db, 'SELECT * FROM compute_leases WHERE id = ?', lease.id);

/* ---------- fees ---------- */
test('a quote charges compute plus a grossed-up processing fee, and Dodona’s share comes out of the supplier side', () => {
  const q = quoteLease({ hourlyPrice: 0.89, hours: 10 }, { rate: 0.029, fixed: 0.30 });
  assert.equal(q.computeTotal, 8.9);
  assert.equal(q.processingFee, Math.round(((8.9 + 0.3) / (1 - 0.029) - 8.9) * 100) / 100);
  assert.equal(q.total, Math.round((8.9 + q.processingFee) * 100) / 100, 'the platform fee is not added to the buyer’s total');
  assert.equal(q.platformFeeRate, FEE_RATES.delivered_fee_rate);
  assert.equal(q.platformFee, Math.round(8.9 * FEE_RATES.delivered_fee_rate * 100) / 100);
  assert.equal(q.supplierProceeds, Math.round((8.9 - q.platformFee) * 100) / 100);
  // after the processor takes its cut of the total, the compute amount is left (within a cent of rounding)
  assert.ok(Math.abs(q.total - (q.total * 0.029 + 0.3) - q.computeTotal) <= 0.01);
  for (const value of Object.values(quoteLease({ hourlyPrice: 1.333, hours: 7 }))) assert.equal(Math.round(value * 100) / 100, value, 'every amount is whole cents');
  assert.deepEqual(quoteLease({ hourlyPrice: 2, hours: 1 }, { rate: 0, fixed: 0 }), { computeTotal: 2, processingFee: 0, total: 2, platformFee: 0.02, supplierProceeds: 1.98, platformFeeRate: 0.01 });
});

test('processing settings come from COMPUTE_PROCESSING_RATE and COMPUTE_PROCESSING_FIXED with safe defaults', () => {
  assert.deepEqual(processingSettings({}), { rate: 0.029, fixed: 0.3 });
  assert.deepEqual(processingSettings({ COMPUTE_PROCESSING_RATE: '0.05', COMPUTE_PROCESSING_FIXED: '0' }), { rate: 0.05, fixed: 0 });
  assert.deepEqual(processingSettings({ COMPUTE_PROCESSING_RATE: '1.5', COMPUTE_PROCESSING_FIXED: 'abc' }), { rate: 0.029, fixed: 0.3 });
});

/* ---------- keys ---------- */
test('good keys of every accepted type parse, lose their comment and get an OpenSSH SHA256 fingerprint', () => {
  for (const type of ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521']) {
    const line = keyLine(type);
    const [, data] = line.split(' ');
    const { publicKey, fingerprint } = parsePublicKey(`  ${line}\n`);
    assert.equal(publicKey, `${type} ${data}`, type);
    assert.equal(fingerprint, `SHA256:${createHash('sha256').update(Buffer.from(data, 'base64')).digest('base64').replace(/=+$/, '')}`, type);
    assert.equal(parsePublicKey(keyLine(type, '')).publicKey.split(' ').length, 2, `${type} without a comment`);
  }
});

test('keys are rejected for several lines, shell metacharacters, a wrong header, bad base64 and oversize input', () => {
  const good = keyLine('ssh-ed25519');
  const [, data] = good.split(' ');
  const rejects = {
    'two lines': `${good}\n${good}`,
    'carriage return inside': `ssh-ed25519 ${data}\rmore`,
    'semicolon command': `ssh-ed25519 ${data}; rm -rf /`,
    'backticks': `ssh-ed25519 ${data} \`id\``,
    'dollar substitution': `ssh-ed25519 $(whoami) ${data}`,
    'pipe': `ssh-ed25519 ${data} | sh`,
    'options prefix': `command="sh" ssh-ed25519 ${data}`,
    'type says rsa, blob says ed25519': `ssh-rsa ${data}`,
    'unknown type': `ssh-dss ${data}`,
    'bad base64': 'ssh-ed25519 AAAA!!!!',
    'truncated blob': `ssh-ed25519 ${data.slice(0, 40)}`,
    'oversize': `ssh-ed25519 ${data} ${'a'.repeat(MAX_KEY_LENGTH)}`,
    'empty': '   ',
    'not a string': 42,
    'private key': '-----BEGIN OPENSSH PRIVATE KEY-----',
  };
  for (const [name, value] of Object.entries(rejects)) assert.throws(() => parsePublicKey(value), error => error.status === 400 && error.code === 'invalid_key', name);
  const short = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
  const weak = Buffer.concat([sshString('ssh-rsa'), mpint(b64url(short.e)), mpint(b64url(short.n))]).toString('base64');
  assert.throws(() => parsePublicKey(`ssh-rsa ${weak}`), /at least 2048 bits/);
});

/* ---------- leases ---------- */
test('buy, start, run and expire: time runs out, the backend is told to stop and the lease is expired', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s);
  assert.equal(lease.status, 'ready');
  assert.equal(lease.seconds_purchased, 3600);
  assert.equal(lease.total_paid, quoteLease({ hourlyPrice: 0.89, hours: 1 }).total);
  assert.equal(lease.card_last4, '4242');
  const running = await startLease(s.db, s.backend, s.buyer, lease.ref, s.now());
  assert.equal(running.status, 'running');
  assert.equal(s.calls.launch[0].maxSeconds, 3600);
  assert.equal(s.calls.launch[0].sshPublicKey.startsWith('ssh-ed25519 '), true);
  assert.deepEqual(s.calls.launch[0].gpuClass.resources, { gpu: { name: ['RTX5090'], count: 1 } });
  assert.equal(leaseView(s.db, running, s.now()).ssh.command, `ssh ${running.ssh_user}@ssh.test.invalid`);
  s.advance(30 * MINUTE);
  const half = await reconcileLease(s.db, s.backend, reload(s, lease), s.now());
  assert.equal(half.status, 'running');
  assert.equal(leaseView(s.db, half, s.now()).secondsLeft, 1800);
  s.advance(31 * MINUTE);
  assert.equal(await reconcileAll(s.db, s.backend, s.now()), 1);
  const done = reload(s, lease);
  assert.equal(done.status, 'expired');
  assert.equal(done.seconds_used, 3600);
  assert.ok(done.ended_at);
  assert.deepEqual(s.calls.stop, [running.run_ref]);
  assert.equal(leaseView(s.db, done, s.now()).ssh, null);
  await assert.rejects(startLease(s.db, s.backend, s.buyer, lease.ref, s.now()), { status: 409 });
});

test('a buyer can stop early and start again until the purchased time is used', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s, s.buyer, 2);
  await startLease(s.db, s.backend, s.buyer, lease.ref, s.now());
  s.advance(20 * MINUTE);
  const stopped = await stopLease(s.db, s.backend, s.buyer, lease.ref, s.now());
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.seconds_used, 1200);
  s.advance(5 * 60 * MINUTE);
  assert.equal(leaseView(s.db, reload(s, lease), s.now()).secondsUsed, 1200, 'no time counts while stopped');
  const again = await startLease(s.db, s.backend, s.buyer, lease.ref, s.now());
  assert.equal(again.status, 'running');
  assert.equal(again.attempts, 2);
  assert.equal(s.calls.launch[1].maxSeconds, 7200 - 1200);
  assert.equal(s.calls.launch[1].attempt, 2);
  s.advance(10 * MINUTE);
  assert.equal(leaseView(s.db, reload(s, lease), s.now()).secondsUsed, 1800);
  await assert.rejects(stopLease(s.db, s.backend, s.buyer, lease.ref, s.now()).then(() => stopLease(s.db, s.backend, s.buyer, lease.ref, s.now())), { status: 409, code: 'bad_status' });
});

test('a start needs a free slot in the class, and a freed slot can be taken', async () => {
  const s = setup({ slots: 1 });
  withKey(s);
  withKey(s, s.other);
  const first = buy(s);
  const second = buy(s, s.other);
  await startLease(s.db, s.backend, s.buyer, first.ref, s.now());
  assert.equal(listPool(s.db)[0].available, 0);
  await assert.rejects(startLease(s.db, s.backend, s.other, second.ref, s.now()), { status: 409, code: 'no_capacity' });
  assert.equal(reload(s, second).status, 'ready', 'a refused start changes nothing');
  await stopLease(s.db, s.backend, s.buyer, first.ref, s.now());
  assert.equal((await startLease(s.db, s.backend, s.other, second.ref, s.now())).status, 'running');
});

test('one account cannot see, start or stop another account’s lease', async () => {
  const s = setup();
  withKey(s);
  withKey(s, s.other);
  const lease = buy(s);
  await assert.rejects(startLease(s.db, s.backend, s.other, lease.ref, s.now()), { status: 404 });
  await startLease(s.db, s.backend, s.buyer, lease.ref, s.now());
  await assert.rejects(stopLease(s.db, s.backend, s.other, lease.ref, s.now()), { status: 404 });
  assert.equal(reload(s, lease).status, 'running');
});

test('a start without a saved SSH key is refused', async () => {
  const s = setup();
  const lease = buy(s);
  await assert.rejects(startLease(s.db, s.backend, s.buyer, lease.ref, s.now()), { status: 409, code: 'no_key' });
  assert.equal(s.calls.launch.length, 0);
});

test('hours must be a whole number from 1 to 72, and a declined card records no lease', () => {
  const s = setup();
  for (const hours of [0, 73, 1.5, '2', null, -1]) assert.throws(() => buy(s, s.buyer, hours), { status: 400 }, String(hours));
  assert.equal(buy(s, s.buyer, 72).seconds_purchased, 72 * 3600);
  assert.throws(() => buyLease(s.db, s.backend, s.buyer, { classKey: 'rtx5090-32', hours: 1, card: { ...card, number: '4000000000000002' } }, s.now()), { status: 402, code: 'card_declined' });
  assert.throws(() => buyLease(s.db, s.backend, s.buyer, { classKey: 'nope', hours: 1, card }, s.now()), { status: 400, code: 'unknown_class' });
  assert.throws(() => buyLease(s.db, s.backend, s.buyer, { classKey: 'rtx5090-32', hours: 1, card, extra: 1 }, s.now()), { status: 400 });
  saveClass(s.db, { key: 'rtx5090-32', enabled: false }, new Date(s.now()).toISOString());
  assert.throws(() => buy(s), { status: 409, code: 'class_closed' });
  assert.equal(all(s.db, 'SELECT * FROM compute_leases').length, 1);
  assert.ok(!JSON.stringify(all(s.db, 'SELECT * FROM compute_leases')).includes('4242424242424242'), 'no card number stored');
});

/* ---------- starting: a fixed run reference and unknown launch outcomes ---------- */
const refused = Object.assign(new Error('upstream exploded with secret details'), { definite: true });

test('the run reference is fixed and stored with the slot claim before the backend is asked', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s);
  let seen = null;
  const spy = setOf({ ...s.raw, launch: async input => { seen = { input, row: reload(s, lease) }; return s.raw.launch(input); } });
  const running = await startLease(s.db, spy, s.buyer, lease.ref, s.now());
  assert.equal(seen.row.status, 'starting');
  assert.equal(seen.row.run_ref, runName(lease.ref, 1));
  assert.equal(seen.input.runRef, seen.row.run_ref, 'the backend is told the name to use');
  assert.equal(running.run_ref, `${lease.ref.toLowerCase()}-1`);
});

test('a clear refusal fails the start at once and frees the slot', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s);
  const broken = setOf({ ...s.raw, launch: async () => { throw refused; } });
  await assert.rejects(startLease(s.db, broken, s.buyer, lease.ref, s.now()), error => error.status === 502 && !/secret|exploded/.test(error.message));
  assert.equal(reload(s, lease).status, 'failed');
  assert.equal(listPool(s.db)[0].available, 1);
  assert.equal((await startLease(s.db, s.backend, s.buyer, lease.ref, s.now())).status, 'running');
});

test('an unknown launch outcome stays starting and reconcile settles it: running, gone, or timed out', async () => {
  const s = setup();
  withKey(s);
  const [a, b, c] = [buy(s), buy(s, s.other), buy(s)];
  withKey(s, s.other);
  await saveClass(s.db, { key: 'rtx5090-32', slots: 3 }, new Date(s.now()).toISOString());
  // accepted upstream, but the answer was lost
  const lost = setOf({ ...s.raw, launch: async input => { await s.raw.launch(input); throw new Error('timeout'); } });
  assert.equal((await startLease(s.db, lost, s.buyer, a.ref, s.now())).status, 'running');
  // never reached the backend: the run is not there, so the start failed
  const never = setOf({ ...s.raw, launch: async () => { throw new Error('timeout'); } });
  assert.equal((await startLease(s.db, never, s.other, b.ref, s.now())).status, 'failed');
  // nothing to say yet: it waits, then gives up after the start timeout and stops the run by name
  const silent = setOf({ ...s.raw, launch: async () => { throw new Error('timeout'); }, status: async () => { throw new Error('timeout'); } });
  const waiting = await startLease(s.db, silent, s.buyer, c.ref, s.now());
  assert.equal(waiting.status, 'starting');
  assert.ok(waiting.run_ref);
  assert.equal((await reconcileLease(s.db, silent, waiting, s.now())).status, 'starting');
  s.advance(START_TIMEOUT_MS + MINUTE);
  const gaveUp = await reconcileLease(s.db, silent, reload(s, waiting), s.now());
  assert.equal(gaveUp.status, 'failed');
  assert.equal(gaveUp.seconds_used, 0);
  assert.ok(s.calls.stop.includes(waiting.run_ref), 'the stuck run is stopped by name');
});

test('a starting lease can be stopped, and a dead run stops the clock', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s);
  const slow = setOf({ ...s.raw, status: async () => ({ state: 'starting', ssh: null, detail: 'provisioning' }) });
  const starting = await startLease(s.db, slow, s.buyer, lease.ref, s.now());
  assert.equal(starting.status, 'starting');
  const stopped = await stopLease(s.db, slow, s.buyer, lease.ref, s.now());
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.seconds_used, 0);
  assert.deepEqual(s.calls.stop, [starting.run_ref]);
  const running = await startLease(s.db, s.backend, s.buyer, lease.ref, s.now());
  s.advance(10 * MINUTE);
  s.inner.fail(running.run_ref);
  const failed = await reconcileLease(s.db, s.backend, running, s.now());
  assert.equal(failed.status, 'failed');
  assert.equal(failed.seconds_used, 600, 'only the running stretch is used');
});

/* ---------- stops still owed to the backend ---------- */
function flakyStops(s) {
  const state = { failing: true };
  return { state, backends: setOf({ ...s.raw, stop: async ref => { s.calls.stop.push(ref); if (state.failing) throw new Error('unreachable'); return s.inner.stop(ref); } }) };
}

test('running out of time expires the lease even when the stop fails, and the owed stop holds the slot until it lands', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s);
  const { state, backends } = flakyStops(s);
  await startLease(s.db, backends, s.buyer, lease.ref, s.now());
  s.advance(61 * MINUTE);
  await reconcileAll(s.db, backends, s.now());
  const expired = reload(s, lease);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.stop_pending, 1);
  assert.ok(expired.run_ref, 'the run reference is kept');
  assert.equal(listPool(s.db)[0].available, 0, 'the slot stays held');
  await reconcileAll(s.db, backends, s.now());
  assert.equal(reload(s, lease).stop_pending, 1, 'still owed while the backend fails');
  state.failing = false;
  await reconcileAll(s.db, backends, s.now());
  assert.equal(reload(s, lease).stop_pending, 0);
  assert.equal(listPool(s.db)[0].available, 1);
  assert.equal(s.calls.stop.length, 3, 'retried on every pass until it landed');
});

test('a buyer stop that fails is owed too: time stops, the lease cannot restart until the stop lands', async () => {
  const s = setup();
  withKey(s);
  const lease = buy(s, s.buyer, 2);
  const { state, backends } = flakyStops(s);
  await startLease(s.db, backends, s.buyer, lease.ref, s.now());
  s.advance(10 * MINUTE);
  const stopped = await stopLease(s.db, backends, s.buyer, lease.ref, s.now());
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stop_pending, 1);
  assert.equal(stopped.seconds_used, 600);
  assert.equal(leaseView(s.db, stopped, s.now()).canStart, false);
  await assert.rejects(startLease(s.db, backends, s.buyer, lease.ref, s.now()), { status: 409, code: 'stop_pending' });
  state.failing = false;
  await reconcileAll(s.db, backends, s.now());
  assert.equal(reload(s, lease).stop_pending, 0);
  assert.equal((await startLease(s.db, backends, s.buyer, lease.ref, s.now())).status, 'running');
});

/* ---------- which backend: sample accounts, invite-only access, and the lease's own backend ---------- */
function twoBackends(s) {
  const calls = { launch: 0, status: 0, stop: 0 };
  const inner = createSimulatedBackend({ sshHost: 'gpu.example.invalid', now: s.now });
  const main = { ...inner, kind: 'dstack', launch: async i => { calls.launch++; return inner.launch(i); }, status: async r => { calls.status++; return inner.status(r); }, stop: async r => { calls.stop++; return inner.stop(r); } };
  return { calls, backends: createBackendSet({ main, sample: s.raw }) };
}
const reloadAccount = (s, account) => get(s.db, 'SELECT * FROM accounts WHERE id = ?', account.id);

test('a seeded sample account always runs on the in-memory backend, never on a real one', async () => {
  const s = setup();
  const { calls, backends } = twoBackends(s);
  s.db.prepare("UPDATE accounts SET seed_key = 'demo-buyer' WHERE id = ?").run(s.buyer.id);
  const sample = reloadAccount(s, s.buyer);
  withKey(s, sample);
  const lease = buyLease(s.db, backends, sample, { classKey: 'rtx5090-32', hours: 1, card }, s.now());
  assert.equal((await startLease(s.db, backends, sample, lease.ref, s.now())).backend, 'sample');
  s.advance(MINUTE);
  await reconcileAll(s.db, backends, s.now());
  await stopLease(s.db, backends, sample, lease.ref, s.now());
  assert.deepEqual(calls, { launch: 0, status: 0, stop: 0 });
  assert.equal(s.calls.launch.length, 1, 'the in-memory backend ran it');
});

test('a real backend is invite-only: no access means no buy or start, and access lets both through', async () => {
  const s = setup();
  const { calls, backends } = twoBackends(s);
  withKey(s);
  const attempt = () => buyLease(s.db, backends, reloadAccount(s, s.buyer), { classKey: 'rtx5090-32', hours: 1, card }, s.now());
  assert.throws(attempt, { status: 403, code: 'invite_only' });
  s.db.prepare('UPDATE accounts SET compute_access = 1 WHERE id = ?').run(s.buyer.id);
  const lease = attempt();
  assert.equal(lease.backend, 'main');
  s.db.prepare('UPDATE accounts SET compute_access = 0 WHERE id = ?').run(s.buyer.id);
  await assert.rejects(startLease(s.db, backends, reloadAccount(s, s.buyer), lease.ref, s.now()), { status: 403, code: 'invite_only' });
  s.db.prepare('UPDATE accounts SET compute_access = 1 WHERE id = ?').run(s.buyer.id);
  assert.equal((await startLease(s.db, backends, reloadAccount(s, s.buyer), lease.ref, s.now())).status, 'running');
  assert.equal(calls.launch, 1);
});

test('after the start a lease is checked and stopped on its own backend, whatever the account becomes', async () => {
  const s = setup();
  const { calls, backends } = twoBackends(s);
  s.db.prepare('UPDATE accounts SET compute_access = 1 WHERE id = ?').run(s.buyer.id);
  withKey(s);
  const lease = buyLease(s.db, backends, reloadAccount(s, s.buyer), { classKey: 'rtx5090-32', hours: 1, card }, s.now());
  await startLease(s.db, backends, reloadAccount(s, s.buyer), lease.ref, s.now());
  s.db.prepare("UPDATE accounts SET seed_key = 'demo-buyer' WHERE id = ?").run(s.buyer.id);
  const before = { ...calls };
  await reconcileAll(s.db, backends, s.now());
  await stopLease(s.db, backends, reloadAccount(s, s.buyer), lease.ref, s.now());
  assert.equal(calls.status, before.status + 1, 'reconcile asked the backend the lease started on');
  assert.equal(calls.stop, 1, 'and stopped it there');
  assert.equal(s.calls.stop.length, 0, 'the sample backend was never asked');
});

