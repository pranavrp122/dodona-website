// dstack adapter against a local stand-in HTTP server: request shape, status mapping, errors, timeouts and token hygiene.
// This only shows the adapter speaks the documented API shape; it has not been run against a live dstack server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { listen, close } from './fixture.mjs';
import { createDstackBackend, dstackSettings, runName, ComputeBackendError } from '../lib/compute/dstack.mjs';
import { createComputeBackend } from '../lib/compute/backend.mjs';

const TOKEN = 'tok-0123456789-very-secret';
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH';

// The stand-in records every request and answers with whatever `reply(request, body)` returns: [status, json] or 'hang'.
async function standIn(t, reply = () => [200, {}]) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ method: request.method, path: request.url, headers: request.headers, body });
    const answer = await reply(request, body);
    if (answer === 'hang') return;
    response.writeHead(answer[0], { 'Content-Type': 'application/json' });
    response.end(typeof answer[1] === 'string' ? answer[1] : JSON.stringify(answer[1]));
  });
  const url = await listen(server);
  t.after(() => close(server));
  return { url, requests };
}

const backendFor = (url, options = {}) => createDstackBackend({ url, token: TOKEN, project: 'pool', sshHost: 'ssh.pool.example', sshPort: 2222, ...options });

test('launch submits a sleeping task with the class resources, max_duration, the buyer key and the run name it is given', async t => {
  const server = await standIn(t);
  const backend = backendFor(server.url);
  const { runRef } = await backend.launch({ runRef: 'cmp-kmrtqx-2', leaseRef: 'CMP-KMRTQX', attempt: 2, gpuClass: { key: 'rtx5090-32', resources: { gpu: { name: ['RTX5090'], count: 1 } } }, sshPublicKey: KEY, maxSeconds: 5400 });
  assert.equal(runRef, 'cmp-kmrtqx-2');
  const [request] = server.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/api/project/pool/runs/apply');
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal(request.body.force, false);
  const spec = request.body.plan.run_spec;
  assert.equal(spec.run_name, 'cmp-kmrtqx-2');
  assert.match(spec.run_name, /^[a-z0-9-]+$/);
  assert.equal(spec.ssh_key_pub, KEY);
  assert.deepEqual(spec.configuration, { type: 'task', name: 'cmp-kmrtqx-2', commands: ['sleep infinity'], resources: { gpu: { name: ['RTX5090'], count: 1 } }, max_duration: '5400s' });
  assert.ok(!JSON.stringify(request.body).includes('privileged'), 'privileged is never set');
});

test('run names come from the lease reference alone: lowercase, no account or provider identifiers', () => {
  assert.equal(runName('CMP-ABCDEF'), 'cmp-abcdef-1');
  assert.equal(runName('CMP-ABCDEF', 7), 'cmp-abcdef-7');
  assert.match(runName('CMP-ABC DEF/../x', 3), /^[a-z0-9-]+$/);
});

const UPSTREAM = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
const connection = (overrides = {}) => ({ sshproxy_hostname: 'proxy.dstack.example', sshproxy_port: 30022, sshproxy_upstream_id: UPSTREAM, proxied_ssh_command: ['ssh'], ...overrides });
const runWith = (status, info = connection()) => ({ run_spec: {}, status, jobs: [{ job_spec: {}, job_connection_info: info }] });

test('dstack run statuses map onto the four backend states, with SSH from the job connection info only while running', async t => {
  let status = 'running';
  const server = await standIn(t, () => [200, runWith(status)]);
  const backend = backendFor(server.url, { sshHost: null, sshPort: null });
  const expected = { pending: 'starting', submitted: 'starting', provisioning: 'starting', running: 'running', terminating: 'stopped', terminated: 'stopped', done: 'stopped', failed: 'failed', 'something-new': 'starting' };
  for (const [raw, state] of Object.entries(expected)) {
    status = raw;
    const result = await backend.status('cmp-abcdef-1');
    assert.equal(result.state, state, raw);
    assert.deepEqual(result.ssh, state === 'running' ? { host: 'proxy.dstack.example', port: 30022, user: UPSTREAM } : null, raw);
  }
  assert.equal(server.requests.at(-1).path, '/api/project/pool/runs/get');
  assert.deepEqual(server.requests.at(-1).body, { run_name: 'cmp-abcdef-1' });
});

test('COMPUTE_SSH_HOST and COMPUTE_SSH_PORT override the proxy host and port, never the upstream user', async t => {
  const server = await standIn(t, () => [200, runWith('running')]);
  assert.deepEqual((await backendFor(server.url).status('cmp-abcdef-1')).ssh, { host: 'ssh.pool.example', port: 2222, user: UPSTREAM });
  assert.deepEqual((await backendFor(server.url, { sshPort: null }).status('cmp-abcdef-1')).ssh, { host: 'ssh.pool.example', port: 30022, user: UPSTREAM });
});

test('a running run without usable proxy details reads as starting, so no broken command reaches a buyer', async t => {
  let info = null;
  const server = await standIn(t, () => [200, info === 'nojobs' ? { status: 'running', jobs: [] } : runWith('running', info)]);
  const backend = backendFor(server.url, { sshHost: null, sshPort: null });
  const bad = {
    'no connection info': null, 'no jobs': 'nojobs', 'no upstream id': connection({ sshproxy_upstream_id: null }),
    'upstream id with dashes': connection({ sshproxy_upstream_id: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' }), 'upstream id with a shell word': connection({ sshproxy_upstream_id: 'root; reboot' }),
    'no hostname': connection({ sshproxy_hostname: null }), 'hostname with a path': connection({ sshproxy_hostname: 'evil.example/x' }),
    'hostname with a space': connection({ sshproxy_hostname: 'a b' }), 'port out of range': connection({ sshproxy_port: 70000 }), 'port as text': connection({ sshproxy_port: '22' }),
  };
  for (const [name, value] of Object.entries(bad)) {
    info = value;
    const result = await backend.status('cmp-abcdef-1');
    assert.equal(result.state, 'starting', name);
    assert.equal(result.ssh, null, name);
    assert.match(result.detail, /proxy details are missing/, name);
  }
  info = connection({ sshproxy_port: null });
  assert.deepEqual((await backend.status('cmp-abcdef-1')).ssh, { host: 'proxy.dstack.example', port: 22, user: UPSTREAM }, 'a missing port means 22');
});

test('an apply that times out or answers unreadably is aborted by name, and the original error still surfaces', async t => {
  let mode = 'hang';
  const server = await standIn(t, request => (request.url.endsWith('/runs/apply') ? (mode === 'hang' ? 'hang' : [200, 'not json']) : [500, { detail: 'stop broke' }]));
  const backend = backendFor(server.url, { timeoutMs: 150 });
  const launch = () => backend.launch({ runRef: 'cmp-qqqqqq-1', leaseRef: 'CMP-QQQQQQ', gpuClass: { resources: {} }, sshPublicKey: KEY, maxSeconds: 600 });
  await assert.rejects(launch(), { code: 'timeout' });
  mode = 'garbled';
  await assert.rejects(launch(), { code: 'bad_response' });
  const stops = server.requests.filter(r => r.path === '/api/project/pool/runs/stop');
  assert.deepEqual(stops.map(r => r.body), [{ runs_names: ['cmp-qqqqqq-1'], abort: true }, { runs_names: ['cmp-qqqqqq-1'], abort: true }], 'the failing stop was swallowed');
  const refused = await standIn(t, () => [400, { detail: 'bad spec' }]);
  await assert.rejects(backendFor(refused.url).launch({ runRef: 'cmp-qqqqqq-1', leaseRef: 'CMP-QQQQQQ', gpuClass: { resources: {} }, sshPublicKey: KEY, maxSeconds: 600 }), { code: 'rejected' });
  assert.equal(refused.requests.length, 1, 'a clear refusal needs no abort');
});

test('stop asks dstack to stop the one run gracefully, and a missing run reads as stopped', async t => {
  const server = await standIn(t, request => (request.url.endsWith('/runs/get') ? [404, { detail: 'not found' }] : [200, {}]));
  const backend = backendFor(server.url);
  assert.deepEqual(await backend.stop('cmp-abcdef-1'), { ok: true });
  assert.equal(server.requests[0].path, '/api/project/pool/runs/stop');
  assert.deepEqual(server.requests[0].body, { runs_names: ['cmp-abcdef-1'], abort: false });
  assert.equal((await backend.status('cmp-abcdef-1')).state, 'stopped');
});

test('a 5xx, 408 or 429 on apply is an unknown outcome and is aborted; a plain 4xx is a definite refusal', async t => {
  let status = 503;
  const server = await standIn(t, request => (request.url.endsWith('/runs/apply') ? [status, { detail: [{ msg: 'busy', code: 'error' }] }] : [200, {}]));
  const backend = backendFor(server.url);
  const launch = () => backend.launch({ runRef: 'cmp-zzzzzz-3', gpuClass: { resources: {} }, sshPublicKey: KEY, maxSeconds: 600 });
  for (const code of [500, 502, 503, 408, 429]) {
    status = code;
    await assert.rejects(launch(), error => error.definite === false && error.code === 'server_error', String(code));
  }
  const aborts = server.requests.filter(r => r.path.endsWith('/runs/stop'));
  assert.equal(aborts.length, 5);
  assert.ok(aborts.every(r => r.body.abort === true && r.body.runs_names[0] === 'cmp-zzzzzz-3'));
  for (const code of [400, 401, 403, 422]) {
    status = code;
    await assert.rejects(launch(), error => error.definite === true && error.code === 'rejected', String(code));
  }
  assert.equal(server.requests.filter(r => r.path.endsWith('/runs/stop')).length, 5, 'no abort after a clear refusal');
});

test('dstack’s 400 resource_not_exists reads as a missing run: status is stopped and a stop succeeds', async t => {
  const missing = [400, { detail: [{ msg: 'Run cmp-abcdef-1 not found', code: 'resource_not_exists' }] }];
  const server = await standIn(t, () => missing);
  const backend = backendFor(server.url);
  assert.deepEqual(await backend.status('cmp-abcdef-1'), { state: 'stopped', ssh: null, detail: 'not found' });
  assert.deepEqual(await backend.stop('cmp-abcdef-1'), { ok: true });
  const other = await standIn(t, () => [400, { detail: [{ msg: `bad request ${TOKEN}`, code: 'error' }] }]);
  await assert.rejects(backendFor(other.url).stop('cmp-abcdef-1'), error => error.code === 'rejected' && !error.message.includes(TOKEN) && !error.message.includes('bad request'));
  const odd = await standIn(t, () => [400, 'not json at all']);
  await assert.rejects(backendFor(odd.url).status('cmp-abcdef-1'), { code: 'rejected' });
});

test('errors are typed and never carry the token, the upstream body or the server URL', async t => {
  const server = await standIn(t, () => [500, { detail: `internal failure for ${TOKEN} at 10.0.0.12` }]);
  const backend = backendFor(server.url);
  for (const call of [() => backend.launch({ runRef: 'cmp-aaaaaa-1', leaseRef: 'CMP-AAAAAA', gpuClass: { resources: {} }, sshPublicKey: KEY, maxSeconds: 60 }), () => backend.status('x'), () => backend.stop('x')]) {
    await assert.rejects(call(), error => {
      assert.ok(error instanceof ComputeBackendError);
      assert.equal(error.code, 'server_error');
      for (const secret of [TOKEN, '10.0.0.12', 'internal failure', server.url, '127.0.0.1']) assert.ok(!error.message.includes(secret) && !String(error.stack).includes(secret), secret);
      return true;
    });
  }
  const health = await backend.health();
  assert.equal(health.ok, false);
  assert.ok(!JSON.stringify(health).includes(TOKEN));
  const garbled = await standIn(t, () => [200, 'not json']);
  await assert.rejects(backendFor(garbled.url).status('x'), { code: 'bad_response' });
});

test('every call times out instead of hanging, and an unreachable server is a typed error too', async t => {
  const server = await standIn(t, () => 'hang');
  const backend = backendFor(server.url, { timeoutMs: 150 });
  const started = Date.now();
  await assert.rejects(backend.status('cmp-abcdef-1'), error => error.code === 'timeout' && !error.message.includes(TOKEN));
  assert.ok(Date.now() - started < 2000);
  const gone = backendFor('http://127.0.0.1:9', { timeoutMs: 2000 });
  await assert.rejects(gone.stop('x'), error => ['unreachable', 'timeout'].includes(error.code) && !error.message.includes(TOKEN));
});

test('health asks the server for its info and reports the backend kind', async t => {
  const server = await standIn(t);
  assert.deepEqual(await backendFor(server.url).health(), { ok: true, kind: 'dstack' });
  assert.equal(server.requests[0].path, '/api/server/get_info');
});

test('COMPUTE_BACKEND picks the backend; dstack settings are checked and name what is missing, never a value', async t => {
  assert.equal(createComputeBackend({}).kind, 'simulated');
  assert.throws(() => createComputeBackend({ COMPUTE_BACKEND: 'gcp' }), /must be one of simulated, dstack/);
  assert.throws(() => createComputeBackend({ COMPUTE_BACKEND: 'dstack', DSTACK_TOKEN: TOKEN }), error => /needs DSTACK_URL, DSTACK_PROJECT\.$/.test(error.message) && !error.message.includes(TOKEN));
  assert.throws(() => dstackSettings({ DSTACK_URL: 'ftp://x', DSTACK_TOKEN: TOKEN, DSTACK_PROJECT: 'pool' }), /http or https/);
  assert.throws(() => dstackSettings({ DSTACK_URL: 'https://x', DSTACK_TOKEN: TOKEN, DSTACK_PROJECT: '../admin' }), /project name/);
  assert.throws(() => dstackSettings({ DSTACK_URL: 'https://x', DSTACK_TOKEN: TOKEN, DSTACK_PROJECT: 'pool', COMPUTE_SSH_PORT: '99999' }), /port/);
  assert.throws(() => dstackSettings({ DSTACK_URL: 'https://x', DSTACK_TOKEN: TOKEN, DSTACK_PROJECT: 'pool', COMPUTE_SSH_HOST: 'not a host/' }), /hostname/);
  assert.deepEqual([dstackSettings({ DSTACK_URL: 'https://x', DSTACK_TOKEN: TOKEN, DSTACK_PROJECT: 'pool' })].map(s => [s.sshHost, s.sshPort]), [[null, null]], 'the SSH host is optional');
  const server = await standIn(t, () => [200, runWith('running')]);
  const backend = createComputeBackend({ COMPUTE_BACKEND: 'dstack', DSTACK_URL: `${server.url}/`, DSTACK_TOKEN: TOKEN, DSTACK_PROJECT: 'pool', COMPUTE_SSH_HOST: 'ssh.pool.example' });
  assert.equal(backend.kind, 'dstack');
  assert.deepEqual((await backend.status('cmp-abcdef-1')).ssh, { host: 'ssh.pool.example', port: 30022, user: UPSTREAM });
  assert.equal(server.requests[0].path, '/api/project/pool/runs/get', 'a trailing slash on DSTACK_URL is dropped');
});
