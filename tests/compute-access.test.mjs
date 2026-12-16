// Compute access over HTTP with a real-looking main backend: sample accounts stay on the in-memory backend, a real
// backend is invite-only (dashboard and /v1), the admin invite list, owed stops in the admin view, and abandoned
// idempotency claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { openDatabase, get, all } from '../lib/db.mjs';
import { createSimulatedBackend } from '../lib/compute/simulated.mjs';

const BUYER = 'demo@dodona.markets';
const ADMIN = 'admin@dodona.markets';
const card = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' };
const SSH_KEY = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64')} sam@laptop`;
const NEW_EMAIL = 'ops@newco.example';

// a recording stand-in for a real backend: in-memory underneath, but it reports itself as dstack
function realBackend() {
  const inner = createSimulatedBackend({ sshHost: 'gpu.example.invalid' });
  const calls = { launch: 0, status: 0, stop: 0, failStops: false };
  const backend = {
    ...inner, kind: 'dstack',
    launch: async input => { calls.launch++; return inner.launch(input); },
    status: async ref => { calls.status++; return inner.status(ref); },
    stop: async ref => { calls.stop++; if (calls.failStops) throw new Error('unreachable'); return inner.stop(ref); },
    health: async () => ({ ok: true, kind: 'dstack' }),
  };
  return { backend, calls };
}

async function setup(t) {
  const db = openDatabase(':memory:');
  const { backend, calls } = realBackend();
  const f = await platformFixture({ computeReconcileMs: 0, db, compute: backend });
  t.after(() => f.cleanup());
  const made = await f.anonymous.post('/api/auth/sign-up', { email: NEW_EMAIL, password: 'longenough', company: 'NewCo', role: 'buyer' });
  assert.equal(made.status, 201);
  const newcomer = f.client(made.headers.get('set-cookie').split(';')[0]);
  assert.equal((await newcomer.post('/api/compute/key', { publicKey: SSH_KEY })).status, 200);
  return { f, db, calls, newcomer, admin: await f.as(ADMIN) };
}

const buy = client => client.post('/api/compute/leases', { classKey: 'rtx5090-32', hours: 1, card });

test('a seeded sample account never reaches a configured real backend', async t => {
  const s = await setup(t);
  const sample = await s.f.as(BUYER);
  assert.deepEqual((await sample.get('/api/compute')).data.access, { inviteOnly: false, allowed: true });
  await sample.post('/api/compute/key', { publicKey: SSH_KEY });
  const { lease } = (await buy(sample)).data;
  const started = await sample.post(`/api/compute/leases/${lease.ref}/start`);
  assert.equal(started.data.lease.status, 'running');
  await sample.get('/api/compute');
  await sample.post(`/api/compute/leases/${lease.ref}/stop`);
  assert.deepEqual([s.calls.launch, s.calls.status, s.calls.stop], [0, 0, 0]);
  assert.equal(get(s.db, 'SELECT backend FROM compute_leases WHERE ref = ?', lease.ref).backend, 'sample');
});

test('a real backend is invite-only: refused without the flag on buy, start and /v1 start, and fine with it', async t => {
  const s = await setup(t);
  assert.deepEqual((await s.newcomer.get('/api/compute')).data.access, { inviteOnly: true, allowed: false });
  const refused = await buy(s.newcomer);
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error.code, 'invite_only');
  assert.match(refused.data.error.message, /invite-only/);
  const granted = await s.admin.post('/api/admin/compute/access', { email: NEW_EMAIL, enabled: true });
  assert.equal(granted.status, 200);
  assert.deepEqual(granted.data.accounts.map(a => a.email), [NEW_EMAIL]);
  assert.deepEqual((await s.newcomer.get('/api/compute')).data.access, { inviteOnly: true, allowed: true });
  const { lease } = (await buy(s.newcomer)).data;
  const { secret } = (await s.newcomer.post('/api/compute/keys', { name: 'Ops' })).data;
  await s.admin.post('/api/admin/compute/access', { email: NEW_EMAIL, enabled: false });
  const dashStart = await s.newcomer.post(`/api/compute/leases/${lease.ref}/start`);
  assert.equal(dashStart.status, 403);
  const apiStart = await fetch(`${s.f.origin}/v1/leases/${lease.ref}/start`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': 'start-1' } });
  const apiBody = await apiStart.json();
  assert.equal(apiStart.status, 403);
  assert.deepEqual(apiBody.error, { code: 'INVITE_ONLY', message: apiBody.error.message, param: null });
  assert.equal(s.calls.launch, 0);
  await s.admin.post('/api/admin/compute/access', { email: NEW_EMAIL, enabled: true });
  const ok = await fetch(`${s.f.origin}/v1/leases/${lease.ref}/start`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': 'start-2' } });
  assert.equal(ok.status, 200);
  assert.equal(s.calls.launch, 1);
  assert.equal(get(s.db, 'SELECT backend FROM compute_leases WHERE ref = ?', lease.ref).backend, 'main');
  assert.ok(!JSON.stringify((await s.newcomer.get('/api/compute')).data).includes('"main"'), 'the backend name never reaches the buyer');
});

test('the invite list is admin-only and validates its input', async t => {
  const s = await setup(t);
  assert.equal((await s.newcomer.post('/api/admin/compute/access', { email: NEW_EMAIL, enabled: true })).status, 403);
  assert.equal((await s.admin.post('/api/admin/compute/access', { email: 'nobody@nowhere.example', enabled: true })).status, 404);
  assert.equal((await s.admin.post('/api/admin/compute/access', { email: ADMIN, enabled: true })).status, 404, 'admins do not buy');
  assert.equal((await s.admin.post('/api/admin/compute/access', { email: NEW_EMAIL, enabled: 'yes' })).status, 400);
  assert.equal((await s.admin.post('/api/admin/compute/access', { email: NEW_EMAIL })).status, 400);
  const view = (await s.admin.get('/api/admin/compute')).data;
  assert.deepEqual(view.access, { inviteOnly: true, accounts: [] });
});

test('an owed stop shows in the admin view and holds the slot until it lands', async t => {
  const s = await setup(t);
  await s.admin.post('/api/admin/compute/access', { email: NEW_EMAIL, enabled: true });
  const { lease } = (await buy(s.newcomer)).data;
  await s.newcomer.post(`/api/compute/leases/${lease.ref}/start`);
  s.calls.failStops = true;
  const stopped = (await s.newcomer.post(`/api/compute/leases/${lease.ref}/stop`)).data.lease;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.canStart, false);
  assert.ok(!('stopPending' in stopped), 'the buyer view carries no internal flag');
  const owed = (await s.admin.get('/api/admin/compute')).data;
  assert.equal(owed.leases.find(l => l.ref === lease.ref).stopPending, true);
  assert.equal(owed.classes[0].inUse, 1);
  s.calls.failStops = false;
  const cleared = (await s.admin.get('/api/admin/compute')).data;
  assert.equal(cleared.leases.find(l => l.ref === lease.ref).stopPending, false);
  assert.equal(cleared.classes[0].inUse, 0);
});

test('an idempotency claim left without an answer for five minutes is taken over by a retry', async t => {
  const s = await setup(t);
  const sample = await s.f.as(BUYER);
  await sample.post('/api/compute/key', { publicKey: SSH_KEY });
  const { secret, key } = (await sample.post('/api/compute/keys', { name: 'Retry' })).data;
  const [a, b] = [(await buy(sample)).data.lease.ref, (await buy(sample)).data.lease.ref];
  const call = (ref, idem) => fetch(`${s.f.origin}/v1/leases/${ref}/start`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Idempotency-Key': idem } });
  const claim = (idem, path, ageMs) => s.db.prepare('INSERT INTO api_idempotency (api_key_id, idempotency_key, method, path, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(key.id, idem, 'POST', path, new Date(Date.parse('2026-10-23T12:00:00Z') - ageMs).toISOString());
  claim('fresh', `/v1/leases/${a}/start`, 60 * 1000);
  assert.equal((await call(a, 'fresh')).status, 409, 'a recent claim is still treated as running');
  claim('stale', `/v1/leases/${a}/start`, 6 * 60 * 1000);
  const taken = await call(a, 'stale');
  assert.equal(taken.status, 200);
  assert.equal((await taken.json()).status, 'running');
  assert.equal(all(s.db, "SELECT response_status FROM api_idempotency WHERE idempotency_key = 'stale'")[0].response_status, 200);
  claim('stale-other', `/v1/leases/${b}/stop`, 6 * 60 * 1000);
  assert.equal((await call(a, 'stale-other')).status, 409, 'an abandoned claim for another request still refuses');
});
