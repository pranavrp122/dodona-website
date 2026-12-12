/** The OpenAPI 3.1 document for /v1, built from the same route table the dispatcher serves so the two cannot drift. */

const ERROR_SCHEMA = {
  type: 'object', required: ['error'],
  properties: {
    error: {
      type: 'object', required: ['code', 'message', 'param'],
      properties: {
        code: { type: 'string', pattern: '^[A-Z][A-Z_]+$', examples: ['INVALID_API_KEY', 'RATE_STALE', 'CAPACITY_UNAVAILABLE'] },
        message: { type: 'string' },
        param: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'The field the error concerns, or null' },
      },
    },
  },
};

const ERRORS = {
  400: 'Bad input, a missing Idempotency-Key, or a body that is not a JSON object', 401: 'Missing, malformed, unknown or revoked API key',
  403: 'The key cannot call this endpoint (a publishable key, or an account of the wrong kind)', 404: 'No such resource for this key',
  409: 'Wrong state for this action, or an Idempotency-Key reused for a different request', 413: 'The body is larger than 16 KB',
  415: 'The body is not application/json', 422: 'A pricing or capacity guardrail refused the request (spec codes such as RATE_STALE)',
  429: 'Too many requests, see Retry-After', 503: 'No slot is free or the pool cannot be reached',
};
const errorResponse = status => ({ description: ERRORS[status], content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
const ref = name => ({ $ref: `#/components/schemas/${name}` });

function parameters(route) {
  const path = [...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' }, description: route.pathParams?.[name] || 'The resource id' }));
  const query = (route.query || []).map(q => ({ name: q.name, in: 'query', required: false, schema: q.schema, description: q.description }));
  const secretOnly = route.idempotency === 'secret';
  const header = route.method === 'POST' && route.scope !== 'public'
    ? [{ name: 'Idempotency-Key', in: 'header', required: !secretOnly, schema: { type: 'string', maxLength: 255 },
      description: `${secretOnly ? 'Required with a secret key, optional with a publishable key.' : 'Required on every POST.'} A retry with the same key replays the first answer for 24 hours.` }]
    : [];
  return [...path, ...query, ...header];
}

function operation(route) {
  const responses = { [route.status || 200]: { description: route.summary, content: { 'application/json': { schema: route.response ? ref(route.response) : { type: 'object' } } } } };
  const statuses = route.scope === 'public' ? [] : [401, 403, 429, ...(route.method === 'POST' ? [400, 409] : []), ...(['POST', 'PUT', 'DELETE'].includes(route.method) ? [413, 415] : []), ...(route.errors || [])];
  for (const status of [...new Set(statuses)].sort()) responses[status] = errorResponse(status);
  const op = { operationId: route.operationId, summary: route.summary, parameters: parameters(route), responses };
  if (route.request) op.requestBody = { required: true, content: { 'application/json': { schema: ref(route.request) } } };
  if (route.scope === 'public') op.security = [];
  const who = { any: 'Any secret key.', buyer: 'A buying account’s secret key.', supplier: 'A provider account’s secret key, acting for its own neocloud only.' }[route.scope];
  if (who) op.description = route.publishable ? `${who} Publishable keys may call it too.` : who;
  return op;
}

/** The OpenAPI document for `routes` (the dispatcher's table), with `schemas` from the route modules, served from `serverUrl`. */
export function openApiDocument(routes, schemas, serverUrl = '/') {
  const paths = {};
  for (const route of routes) paths[route.path] = { ...paths[route.path], [route.method.toLowerCase()]: operation(route) };
  return {
    openapi: '3.1.0',
    info: { title: 'Dodona API', version: '1', description: 'Leases on the compute pool for buyers; posted rates, capacity, webhook endpoints and events for providers.' },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'A secret key (sk_test_ or sk_live_) or, for quote endpoints only, a publishable key (pk_test_ or pk_live_)' } },
      schemas: { Error: ERROR_SCHEMA, ...schemas },
    },
    paths,
  };
}
