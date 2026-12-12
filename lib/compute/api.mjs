/**
 * The lease endpoints of /v1 for buying accounts: GPU types, list and read leases, start and stop them. The dispatcher,
 * keys, errors and idempotency are shared with the supplier endpoints and live in lib/api/.
 */
import { all, get } from '../db.mjs';
import { badRequest } from '../api/errors.mjs';
import { listPool } from './classes.mjs';
import { leaseView, loadOwnLease, reconcileAll, startLease, stopLease } from './leases.mjs';

const nullable = schema => ({ oneOf: [schema, { type: 'null' }] });

const apiLease = view => ({
  object: 'lease', id: view.ref, gpu_type: view.classKey, status: view.status, hours: view.hours,
  seconds_purchased: view.secondsPurchased, seconds_used: view.secondsUsed, seconds_left: view.secondsLeft,
  ssh: view.ssh ? { host: view.ssh.host, port: view.ssh.port, user: view.ssh.user, command: view.ssh.command } : null,
  created_at: view.createdAt, ended_at: view.endedAt,
});

const gpuType = c => ({ object: 'gpu_type', id: c.key, label: c.label, gpu_model: c.gpuModel, vram_gb: c.vramGb, gpu_count: c.gpuCount, hourly_price: c.hourlyPrice, available: c.available });

/** limit as a whole number from 1 to 100, 20 when absent. */
export function pageSize(value) {
  if (value == null) return 20;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > 100) throw badRequest('limit must be a whole number from 1 to 100.', 'limit');
  return n;
}

// newest first by creation time, then reference; starting_after names the last lease of the previous page
function leasePage(db, account, url, nowMs) {
  const size = pageSize(url.searchParams.get('limit'));
  const after = url.searchParams.get('starting_after');
  let rows;
  if (after) {
    const cursor = get(db, 'SELECT created_at, ref FROM compute_leases WHERE ref = ? AND account_id = ?', after, account.id);
    if (!cursor) throw badRequest('starting_after must be the id of one of your leases.', 'starting_after');
    rows = all(db, 'SELECT * FROM compute_leases WHERE account_id = ? AND (created_at < ? OR (created_at = ? AND ref > ?)) ORDER BY created_at DESC, ref LIMIT ?', account.id, cursor.created_at, cursor.created_at, cursor.ref, size + 1);
  } else {
    rows = all(db, 'SELECT * FROM compute_leases WHERE account_id = ? ORDER BY created_at DESC, ref LIMIT ?', account.id, size + 1);
  }
  return { object: 'list', data: rows.slice(0, size).map(row => apiLease(leaseView(db, row, nowMs))), has_more: rows.length > size };
}

const LEASE_ID = { id: 'The lease id, such as CMP-KMRTQX' };
const LEASE_ERRORS = [404, 409, 503];

/** Lease routes; ctx carries the compute backends (`compute`), their `reconciler` and `now`. */
export const LEASE_ROUTES = Object.freeze([
  { method: 'GET', path: '/v1/gpu_types', operationId: 'listGpuTypes', summary: 'GPU types in the pool with price and free count', scope: 'buyer', response: 'GpuTypeList',
    run: ({ db }) => ({ object: 'list', data: listPool(db).map(gpuType) }) },
  { method: 'GET', path: '/v1/leases', operationId: 'listLeases', summary: 'Your leases, newest first', scope: 'buyer', response: 'LeaseList', errors: [400],
    query: [{ name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, description: 'How many to return' }, { name: 'starting_after', schema: { type: 'string' }, description: 'A lease id; the page starts after it' }],
    run: async ({ db, account, url, ctx }) => { await reconcileAll(db, ctx.compute, ctx.now(), account.id); return leasePage(db, account, url, ctx.now()); } },
  { method: 'GET', path: '/v1/leases/{id}', operationId: 'getLease', summary: 'One lease', scope: 'buyer', response: 'Lease', errors: [404], pathParams: LEASE_ID,
    run: async ({ db, account, params, ctx }) => { await reconcileAll(db, ctx.compute, ctx.now(), account.id); return apiLease(leaseView(db, loadOwnLease(db, account, params.id), ctx.now())); } },
  { method: 'POST', path: '/v1/leases/{id}/start', operationId: 'startLease', summary: 'Start a machine on the lease', scope: 'buyer', action: 'start', response: 'Lease', errors: LEASE_ERRORS, pathParams: LEASE_ID,
    run: async ({ db, account, params, ctx }) => { ctx.reconciler?.start(db); return apiLease(leaseView(db, await startLease(db, ctx.compute, account, params.id, ctx.now()), ctx.now())); } },
  { method: 'POST', path: '/v1/leases/{id}/stop', operationId: 'stopLease', summary: 'Stop the machine early and keep the unused time', scope: 'buyer', action: 'stop', response: 'Lease', errors: LEASE_ERRORS, pathParams: LEASE_ID,
    run: async ({ db, account, params, ctx }) => apiLease(leaseView(db, await stopLease(db, ctx.compute, account, params.id, ctx.now()), ctx.now())) },
]);

export const LEASE_SCHEMAS = Object.freeze({
  GpuType: {
    type: 'object', required: ['object', 'id', 'label', 'gpu_model', 'vram_gb', 'gpu_count', 'hourly_price', 'available'],
    properties: { object: { const: 'gpu_type' }, id: { type: 'string' }, label: { type: 'string' }, gpu_model: { type: 'string' }, vram_gb: { type: 'integer' }, gpu_count: { type: 'integer' }, hourly_price: { type: 'number', description: 'USD per hour' }, available: { type: 'integer', description: 'How many can start right now' } },
  },
  Ssh: { type: 'object', required: ['host', 'port', 'user', 'command'], properties: { host: { type: 'string' }, port: { type: 'integer' }, user: { type: 'string' }, command: { type: 'string' } } },
  Lease: {
    type: 'object', required: ['object', 'id', 'gpu_type', 'status', 'hours', 'seconds_purchased', 'seconds_used', 'seconds_left', 'ssh', 'created_at', 'ended_at'],
    properties: {
      object: { const: 'lease' }, id: { type: 'string', examples: ['CMP-KMRTQX'] }, gpu_type: { type: 'string' },
      status: { type: 'string', enum: ['ready', 'starting', 'running', 'stopped', 'expired', 'failed'] }, hours: { type: 'integer' },
      seconds_purchased: { type: 'integer' }, seconds_used: { type: 'integer' }, seconds_left: { type: 'integer' },
      ssh: nullable({ $ref: '#/components/schemas/Ssh' }), created_at: { type: 'string', format: 'date-time' }, ended_at: nullable({ type: 'string', format: 'date-time' }),
    },
  },
  GpuTypeList: { type: 'object', required: ['object', 'data'], properties: { object: { const: 'list' }, data: { type: 'array', items: { $ref: '#/components/schemas/GpuType' } } } },
  LeaseList: { type: 'object', required: ['object', 'data', 'has_more'], properties: { object: { const: 'list' }, data: { type: 'array', items: { $ref: '#/components/schemas/Lease' } }, has_more: { type: 'boolean' } } },
});
