/**
 * In-memory compute backend for tests and the sample consoles. A launched run reports `running` from its first status
 * check, answers with the configured SSH host and a random upstream-style user, and stops itself once its maximum
 * duration has passed. An unknown run reads as stopped.
 */
import { randomBytes } from 'node:crypto';

/** Options: `sshHost`, `sshPort` (22), `now` (an injectable clock in ms). */
export function createSimulatedBackend({ sshHost, sshPort = 22, now = Date.now } = {}) {
  const runs = new Map();
  return {
    kind: 'simulated',
    async launch({ runRef, maxSeconds }) {
      runs.set(runRef, { state: 'starting', user: randomBytes(16).toString('hex'), maxSeconds, runningSince: null });
      return { runRef };
    },
    async status(runRef) {
      const run = runs.get(runRef);
      if (!run) return { state: 'stopped', ssh: null, detail: 'not found' };
      if (run.state === 'starting') runs.set(runRef, { ...run, state: 'running', runningSince: now() });
      const current = runs.get(runRef);
      if (current.state === 'running' && now() - current.runningSince >= current.maxSeconds * 1000) runs.set(runRef, { ...current, state: 'stopped' });
      const { state, user } = runs.get(runRef);
      return { state, ssh: state === 'running' ? { host: sshHost, port: sshPort, user } : null, detail: state };
    },
    async stop(runRef) {
      const run = runs.get(runRef);
      if (run) runs.set(runRef, { ...run, state: 'stopped' });
      return { ok: true };
    },
    async health() { return { ok: true, kind: 'simulated' }; },
    // tests only: make a run report a failure on its next status check
    fail(runRef) { const run = runs.get(runRef); if (run) runs.set(runRef, { ...run, state: 'failed' }); },
  };
}
