/**
 * The compute backend behind the GPU pool. Every implementation answers the same four calls with plain objects:
 *   launch({ runRef, leaseRef, attempt, gpuClass, sshPublicKey, maxSeconds }) → { runRef } (the backend uses runRef as its run name)
 *   status(runRef) → { state: 'starting'|'running'|'stopped'|'failed', ssh: { host, port, user } | null, detail }
 *   stop(runRef) → { ok } (a run that no longer exists counts as stopped)
 *   health() → { ok, kind }
 * A launch error with `definite: true` means the backend clearly refused; any other launch error leaves the outcome unknown.
 */
import { createSimulatedBackend } from './simulated.mjs';
import { createDstackBackend, dstackSettings, ComputeBackendError } from './dstack.mjs';

export { ComputeBackendError };
export const BACKENDS = Object.freeze(['simulated', 'dstack']);
const DEFAULT_SSH_HOST = 'ssh.compute.invalid';

function sshDefaults(environment) {
  const port = Number(environment.COMPUTE_SSH_PORT || 22);
  return { sshHost: environment.COMPUTE_SSH_HOST || DEFAULT_SSH_HOST, sshPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22 };
}

/** Picks the backend from COMPUTE_BACKEND (simulated by default). Options: `fetchImpl` and `now` for tests. */
export function createComputeBackend(environment = process.env, { fetchImpl, now } = {}) {
  const kind = environment.COMPUTE_BACKEND || 'simulated';
  if (kind === 'dstack') return createDstackBackend({ ...dstackSettings(environment), ...(fetchImpl ? { fetchImpl } : {}) });
  if (kind !== 'simulated') throw new Error(`COMPUTE_BACKEND must be one of ${BACKENDS.join(', ')}.`);
  return createSimulatedBackend({ ...sshDefaults(environment), ...(now ? { now } : {}) });
}

/** True when a backend hands out real machines, so access to it is invite-only while payment is the test card. */
export const isLiveBackend = backend => backend.kind !== 'simulated';

/**
 * The two backends a server keeps: `main` (from COMPUTE_BACKEND) and `sample`, always in memory. Seeded sample accounts
 * (those with a seed_key) use `sample` whatever is configured; every other account uses `main`. A lease records the
 * name it started on and is checked, stopped and expired against that one from then on.
 */
export function createBackendSet({ main, sample }) {
  const byName = { main, sample };
  return {
    main, sample,
    nameFor: account => (account.seed_key ? 'sample' : 'main'),
    get: name => byName[name] || main,
    isLive: name => isLiveBackend(byName[name] || main),
  };
}

/** The sample backend a server keeps beside the configured one. */
export const createSampleBackend = (environment = process.env, { now } = {}) => createSimulatedBackend({ ...sshDefaults(environment), ...(now ? { now } : {}) });
