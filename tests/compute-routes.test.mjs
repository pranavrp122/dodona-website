// Compute pool routes: sign-in and role checks, the origin check, the buyer flow over HTTP, the buyer JSON leak scan and the admin routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { platformFixture } from './fixture.mjs';
import { createSimulatedBackend } from '../lib/compute/simulated.mjs';

const BUYER = 'demo@dodona.markets';
const LENDER = 'credit@meridian.example';
const PROVIDER = 'ops@northwind.example';
const ADMIN = 'admin@dodona.markets';
const card = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Sam Sample' };
const SSH_KEY = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64')} sam@laptop`;
// words and fields a buyer must never see: backends, providers, machines and internal references
const LEAKS = /simulated|dstack|northwind|helix|neocloud|provider|machine_?id|run_?ref|runRef|sim-[0-9a-f]|resources|internal|10\.\d+\.\d+\.\d+|192\.168\./i;

async function setup(t, options) { const f = await platformFixture({ computeReconcileMs: 0, ...options }); t.after(() => f.cleanup()); return f; }

async function buyAndStart(buyer) {
  assert.equal((await buyer.post('/api/compute/key', { publicKey: SSH_KEY })).status, 200);
  const bought = await buyer.post('/api/compute/leases', { classKey: 'rtx5090-32', hours: 2, card });
  assert.equal(bought.status, 201);
  const started = await buyer.post(`/api/compute/leases/${bought.data.lease.ref}/start`);
  assert.equal(started.status, 200);
  return started.data.lease;
}

test('compute routes need a signed-in buying account, and the admin routes need an admin', async t => {
  const f = await setup(t);
  for (const path of ['/api/compute', '/api/compute/quote?classKey=rtx5090-32&hours=1', '/api/admin/compute']) assert.equal((await f.anonymous.get(path)).status, 401, path);
  for (const path of ['/api/compute/key', '/api/compute/leases', '/api/compute/leases/CMP-ABCDEF/start', '/api/compute/leases/CMP-ABCDEF/stop', '/api/admin/compute/classes']) {
    assert.equal((await f.anonymous.post(path, {})).status, 401, path);
  }
  const admin = await f.as(ADMIN);
  assert.equal((await admin.get('/api/compute')).status, 403, 'the admin does not buy');
  for (const email of [BUYER, LENDER, PROVIDER]) {
    const client = await f.as(email);
    assert.equal((await client.get('/api/compute')).status, 200, email);
    assert.equal((await client.get('/api/admin/compute')).status, 403, email);
    assert.equal((await client.post('/api/admin/compute/classes', { key: 'rtx5090-32', slots: 9 })).status, 403, email);
  }
});

test('compute POST routes refuse another origin, a cross-site fetch and a non-JSON body, like the other platform routes', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const evil = await buyer.post('/api/compute/key', { publicKey: SSH_KEY }, { Origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  assert.equal(evil.data.error.code, 'bad_origin');
  assert.equal((await buyer.post('/api/compute/leases', { classKey: 'rtx5090-32', hours: 1, card }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await buyer.post('/api/compute/key', 'publicKey=x', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await buyer.get('/api/compute')).data.leases.length, 0, 'nothing was bought');
});

test('a buyer saves a key, buys hours, starts a machine, sees the ssh command and stops early over HTTP', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const first = (await buyer.get('/api/compute')).data;
  assert.deepEqual(first.pool.map(c => [c.key, c.label, c.available]), [['rtx5090-32', 'RTX 5090, 32 GB', 1]]);
  assert.equal(first.key, null);
  const quote = (await buyer.get('/api/compute/quote?classKey=rtx5090-32&hours=2')).data.quote;
  assert.ok(quote.total > quote.computeTotal);
  assert.equal((await buyer.get('/api/compute/quote?classKey=rtx5090-32&hours=99')).status, 400);
  const badKey = await buyer.post('/api/compute/key', { publicKey: 'ssh-ed25519 AAAA; reboot' });
  assert.equal(badKey.status, 400);
  assert.equal(badKey.data.error.code, 'invalid_key');
  const declined = await buyer.post('/api/compute/leases', { classKey: 'rtx5090-32', hours: 1, card: { ...card, number: '4000000000000002' } });
  assert.equal(declined.status, 402);
  const lease = await buyAndStart(buyer);
  assert.equal(lease.status, 'running');
  assert.equal(lease.totalPaid, quote.total);
  assert.match(lease.ssh.command, /^ssh [0-9a-f]{32}@ssh\.compute\.invalid$/);
  const view = (await buyer.get('/api/compute')).data;
  assert.match(view.key.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(view.pool[0].available, 0);
  f.advance(30 * 60 * 1000);
  const stopped = (await buyer.post(`/api/compute/leases/${lease.ref}/stop`)).data.lease;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.secondsLeft, 2 * 3600 - 1800);
  assert.equal(stopped.ssh, null);
  assert.equal((await buyer.post(`/api/compute/leases/${lease.ref}/stop`)).status, 409);
  const other = await f.as(LENDER);
  assert.equal((await other.post(`/api/compute/leases/${lease.ref}/start`)).status, 404, 'another account cannot start it');
  assert.equal((await other.get('/api/compute')).data.leases.length, 0, 'or see it');
});

test('the buyer JSON names no provider, machine, backend kind, run reference or internal host', async t => {
  const f = await setup(t);
  const buyer = await f.as(BUYER);
  const lease = await buyAndStart(buyer);
  const admin = await f.as(ADMIN);
  const adminView = (await admin.get('/api/admin/compute')).data;
  const runRef = adminView.leases.find(l => l.ref === lease.ref).runRef;
  assert.match(runRef, /^cmp-[a-z]{6}-1$/);
  const reads = [await buyer.get('/api/compute'), await buyer.get('/api/compute/quote?classKey=rtx5090-32&hours=3'), { data: lease },
    await buyer.post(`/api/compute/leases/${lease.ref}/stop`), await buyer.post(`/api/compute/leases/${lease.ref}/start`)];
  for (const { data } of reads) {
    const text = JSON.stringify(data);
    assert.ok(!text.includes(runRef), 'no run reference');
    assert.doesNotMatch(text, LEAKS);
  }
  assert.ok(JSON.stringify(adminView).includes(runRef) && adminView.backend.kind === 'simulated', 'the admin sees the internal fields');
});

test('the leak scan also holds with a backend that reports its own host and run names', async t => {
  const f = await setup(t, { sampleCompute: createSimulatedBackend({ sshHost: 'gpu.example.invalid' }) });
  const lease = await buyAndStart(await f.as(BUYER));
  assert.doesNotMatch(JSON.stringify(lease), LEAKS);
});

test('the admin sees classes, every lease with its run, backend health, and can change price, slots and sale', async t => {
  const f = await setup(t);
  await buyAndStart(await f.as(BUYER));
  const admin = await f.as(ADMIN);
  const view = (await admin.get('/api/admin/compute')).data;
  assert.deepEqual(view.backend, { ok: true, kind: 'simulated' });
  assert.equal(view.classes[0].inUse, 1);
  assert.deepEqual(view.classes[0].resources, { gpu: { name: ['RTX5090'], count: 1 } });
  assert.equal(view.leases[0].account.email, BUYER);
  assert.ok(view.leases[0].sshTarget.host);
  const saved = await admin.post('/api/admin/compute/classes', { key: 'rtx5090-32', hourlyPrice: 1.25, slots: 3, enabled: true });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.data.class.hourlyPrice, saved.data.class.slots], [1.25, 3]);
  const created = await admin.post('/api/admin/compute/classes', { key: 'h100-80', label: 'H100, 80 GB', gpuModel: 'H100', vramGb: 80, gpuCount: 1, hourlyPrice: 2.4, slots: 2, resources: { gpu: { name: ['H100'], count: 1 } } });
  assert.equal(created.status, 200);
  for (const body of [{ key: 'BAD KEY', slots: 1 }, { key: 'rtx5090-32', slots: -1 }, { key: 'rtx5090-32', enabled: 'yes' }, { key: 'new-one', slots: 1 }, { key: 'rtx5090-32', resources: [1] }, { key: 'rtx5090-32', surprise: 1 }]) {
    assert.equal((await admin.post('/api/admin/compute/classes', body)).status, 400, JSON.stringify(body));
  }
  await admin.post('/api/admin/compute/classes', { key: 'h100-80', enabled: false });
  const pool = (await (await f.as(BUYER)).get('/api/compute')).data.pool;
  assert.deepEqual(pool.map(c => [c.key, c.hourlyPrice, c.available]), [['rtx5090-32', 1.25, 2]], 'a class off sale leaves the pool');
});

test('with the platform off the compute page and API are 404s', async t => {
  const f = await setup(t, { platform: false });
  for (const path of ['/compute', '/compute.js', '/api/compute', '/api/admin/compute']) assert.equal((await f.anonymous.get(path)).status, 404, path);
});
