/** The /v1 route table: the account, the lease endpoints, the supplier, quote and contract endpoints and the OpenAPI document built from them. */
import { LEASE_ROUTES, LEASE_SCHEMAS } from '../compute/api.mjs';
import { SUPPLIER_ROUTES, SUPPLIER_SCHEMAS } from '../provider-api/routes.mjs';
import { QUOTE_ROUTES, QUOTE_SCHEMAS } from '../provider-api/quotes.mjs';
import { CONTRACT_ROUTES, CONTRACT_SCHEMAS } from '../provider-api/contracts.mjs';
import { createApi } from './dispatcher.mjs';
import { openApiDocument } from './openapi.mjs';

const ACCOUNT_SCHEMA = {
  type: 'object', required: ['object', 'company', 'supplier_id', 'key'],
  properties: {
    object: { const: 'account' }, company: { type: 'string' },
    supplier_id: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'The neocloud a provider key acts for, null for a buying account' },
    key: { type: 'object', required: ['name', 'kind', 'mode', 'prefix', 'last4'], properties: { name: { type: 'string' }, kind: { enum: ['secret', 'publishable'] }, mode: { enum: ['test', 'live'] }, prefix: { type: 'string' }, last4: { type: 'string' } } },
  },
};

export const SCHEMAS = Object.freeze({ Account: ACCOUNT_SCHEMA, ...LEASE_SCHEMAS, ...SUPPLIER_SCHEMAS, ...QUOTE_SCHEMAS, ...CONTRACT_SCHEMAS });

const ACCOUNT_ROUTE = {
  method: 'GET', path: '/v1/account', operationId: 'getAccount', summary: 'The account and the key making the call', scope: 'any', response: 'Account',
  run: ({ account, key, scope }) => ({ object: 'account', company: account.company, supplier_id: scope.supplierId, key: { name: key.name, kind: key.kind, mode: key.mode, prefix: key.prefix, last4: key.last4 } }),
};

const OPENAPI_ROUTE = {
  method: 'GET', path: '/v1/openapi.json', operationId: 'getOpenApi', summary: 'This OpenAPI document', scope: 'public',
  run: ({ ctx }) => openApiDocument(ctx.routes, ctx.schemas, ctx.origin || '/'),
};

/** Every /v1 route; `extra` adds routes (tests only). */
export const apiRoutes = (extra = []) => [ACCOUNT_ROUTE, ...LEASE_ROUTES, ...SUPPLIER_ROUTES, ...QUOTE_ROUTES, ...CONTRACT_ROUTES, ...extra, OPENAPI_ROUTE];

/**
 * The /v1 handler. `compute` and `reconciler` serve the lease routes; `webhooks` is the delivery worker, whose options
 * (production, allowPrivateHosts) also govern which endpoint URLs are accepted.
 */
export function createV1({ demo, compute, reconciler = null, webhooks = null, now, limit, origin, logger, extraRoutes = [] }) {
  return createApi({
    demo, routes: apiRoutes(extraRoutes), now, limit, origin, logger, webhooks,
    ctx: { compute, reconciler, schemas: SCHEMAS, webhookOptions: webhooks?.options ?? {} },
  });
}
