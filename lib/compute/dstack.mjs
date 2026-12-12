/**
 * Compute backend over a dstack server's HTTP API (https://dstack.ai/docs/reference/http/).
 * Request and response shapes were read from dstack's docs and source; the automated tests use a local
 * stand-in HTTP server in tests/compute-dstack.test.mjs. Health, submit, status, stop and the missing-run answers were
 * also run by hand against a real dstack 0.22.11 server with no machines attached. A run that reaches `running` and
 * its SSH proxy details have not been seen against a real server yet.
 *
 * A lease start submits a dstack task that only sleeps, with the GPU class's resources, a max_duration of the time
 * left on the lease and the buyer's public key. Buyers connect through dstack's SSH proxy: the host, port and user
 * (the job's upstream id) come from the job's connection info; COMPUTE_SSH_HOST and COMPUTE_SSH_PORT override host and port.
 */

const TIMEOUT_MS = 10000;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const UPSTREAM_ID = /^[0-9a-f]{32}$/;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
// run statuses: pending, submitted, provisioning, running, terminating, terminated, failed, done
const STATES = Object.freeze({
  pending: 'starting', submitted: 'starting', provisioning: 'starting',
  running: 'running', terminating: 'stopped', terminated: 'stopped', done: 'stopped', failed: 'failed',
});
const MAX_ERROR_BODY = 16 * 1024;

/**
 * A backend failure with a short, client-safe message: never the token, the upstream body or the server URL.
 * `definite` is true only when the backend clearly refused (a 4xx other than 408 or 429); anything else may have been accepted.
 */
export class ComputeBackendError extends Error {
  constructor(code, message, definite = false) { super(message); this.name = 'ComputeBackendError'; this.code = code; this.definite = definite; }
}

// dstack answers a missing resource with 400 and { detail: [{ msg, code: 'resource_not_exists' }] }; only the code is read
async function isMissingResource(response) {
  try {
    const text = await response.text();
    if (text.length > MAX_ERROR_BODY) return false;
    const detail = JSON.parse(text)?.detail;
    return Array.isArray(detail) && detail.some(entry => entry?.code === 'resource_not_exists');
  } catch { return false; }
}

async function httpError(response) {
  const { status } = response;
  if (status === 404 || (status === 400 && await isMissingResource(response))) return new ComputeBackendError('not_found', 'The compute backend has no such run.', true);
  await response.body?.cancel().catch(() => {});
  const definite = status >= 400 && status < 500 && status !== 408 && status !== 429;
  return new ComputeBackendError(definite ? 'rejected' : 'server_error', `The compute backend answered ${status}.`, definite);
}

/** The dstack run name for a lease start: lowercase, from the lease reference and the start number only. */
export const runName = (leaseRef, attempt = 1) => `${String(leaseRef).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${attempt}`;

const validPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;

/** Reads DSTACK_URL, DSTACK_TOKEN, DSTACK_PROJECT and the optional COMPUTE_SSH_HOST and COMPUTE_SSH_PORT; throws naming what is missing. */
export function dstackSettings(environment = process.env) {
  const missing = ['DSTACK_URL', 'DSTACK_TOKEN', 'DSTACK_PROJECT'].filter(name => !environment[name]);
  if (missing.length) throw new Error(`COMPUTE_BACKEND=dstack needs ${missing.join(', ')}.`);
  let url;
  try { url = new URL(environment.DSTACK_URL); } catch { throw new Error('DSTACK_URL must be an http or https URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('DSTACK_URL must be an http or https URL.');
  if (!PROJECT.test(environment.DSTACK_PROJECT)) throw new Error('DSTACK_PROJECT must be a dstack project name.');
  const sshHost = environment.COMPUTE_SSH_HOST || null;
  if (sshHost && !HOSTNAME.test(sshHost)) throw new Error('COMPUTE_SSH_HOST must be a hostname.');
  const sshPort = environment.COMPUTE_SSH_PORT ? Number(environment.COMPUTE_SSH_PORT) : null;
  if (sshPort !== null && !validPort(sshPort)) throw new Error('COMPUTE_SSH_PORT must be a port number.');
  return { url: url.origin + url.pathname.replace(/\/+$/, ''), token: environment.DSTACK_TOKEN.trim(), project: environment.DSTACK_PROJECT, sshHost, sshPort };
}

/** The SSH target from the first job's connection info, checked before it can reach a buyer; null when not usable yet. */
export function proxyTarget(run, { sshHost = null, sshPort = null } = {}) {
  const info = Array.isArray(run?.jobs) ? run.jobs[0]?.job_connection_info : null;
  const user = typeof info?.sshproxy_upstream_id === 'string' ? info.sshproxy_upstream_id : '';
  const host = sshHost || (typeof info?.sshproxy_hostname === 'string' ? info.sshproxy_hostname : '');
  const port = sshPort ?? (info?.sshproxy_port == null ? 22 : info.sshproxy_port);
  if (!UPSTREAM_ID.test(user) || !HOSTNAME.test(host) || !validPort(port)) return null;
  return { host, port, user };
}

/** Options: the dstackSettings() fields plus `fetchImpl` and `timeoutMs`. */
export function createDstackBackend({ url, token, project, sshHost = null, sshPort = null, fetchImpl = fetch, timeoutMs = TIMEOUT_MS }) {
  async function post(path, body) {
    let response;
    try {
      response = await fetchImpl(`${url}${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ComputeBackendError('timeout', 'The compute backend did not answer in time.');
      throw new ComputeBackendError('unreachable', 'The compute backend could not be reached.');
    }
    if (!response.ok) throw await httpError(response);
    try { return await response.json(); } catch { throw new ComputeBackendError('bad_response', 'The compute backend sent an unreadable answer.'); }
  }
  const runs = action => `/api/project/${encodeURIComponent(project)}/runs/${action}`;

  return {
    kind: 'dstack',
    // the run name is the runRef the lease code chose and stored before this call
    async launch({ runRef: name, gpuClass, sshPublicKey, maxSeconds }) {
      const configuration = { type: 'task', name, commands: ['sleep infinity'], resources: gpuClass.resources, max_duration: `${Math.max(60, Math.floor(maxSeconds))}s` };
      try {
        await post(runs('apply'), { plan: { run_spec: { run_name: name, configuration, ssh_key_pub: sshPublicKey } }, force: false });
      } catch (error) {
        // an apply that may still have been accepted is aborted by name, best effort
        if (!error.definite) await post(runs('stop'), { runs_names: [name], abort: true }).catch(() => {});
        throw error;
      }
      return { runRef: name };
    },
    async status(runRef) {
      let run;
      try { run = await post(runs('get'), { run_name: runRef }); }
      catch (error) { if (error.code === 'not_found') return { state: 'stopped', ssh: null, detail: 'not found' }; throw error; }
      const raw = typeof run?.status === 'string' ? run.status : '';
      const state = STATES[raw] || 'starting';
      if (state !== 'running') return { state, ssh: null, detail: raw || 'unknown' };
      const ssh = proxyTarget(run, { sshHost, sshPort });
      return ssh ? { state, ssh, detail: raw } : { state: 'starting', ssh: null, detail: 'running, but the SSH proxy details are missing' };
    },
    async stop(runRef) {
      try { await post(runs('stop'), { runs_names: [runRef], abort: false }); }
      catch (error) { if (error.code !== 'not_found') throw error; }
      return { ok: true };
    },
    async health() {
      try { await post('/api/server/get_info', {}); return { ok: true, kind: 'dstack' }; }
      catch (error) { return { ok: false, kind: 'dstack', detail: error.message }; }
    },
  };
}
