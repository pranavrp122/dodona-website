/** The OpenAPI 3.1 document for the /v1 compute API, built from the same route list the handler serves so the two cannot drift. */

const ERROR_TYPES = ['invalid_request_error', 'authentication_error', 'rate_limit_error', 'api_error'];
const nullable = schema => ({ oneOf: [schema, { type: 'null' }] });

const SCHEMAS = {
  Error: {
    type: 'object', required: ['error'],
    properties: { error: { type: 'object', required: ['type', 'code', 'message', 'request_id'], properties: { type: { type: 'string', enum: ERROR_TYPES }, code: { type: 'string' }, message: { type: 'string' }, request_id: { type: 'string' } } } },
  },
  Account: {
    type: 'object', required: ['object', 'company', 'key'],
    properties: { object: { const: 'account' }, company: { type: 'string' }, key: { type: 'object', properties: { name: { type: 'string' }, prefix: { type: 'string' }, last4: { type: 'string' } } } },
  },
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
};

const ERRORS = {
  400: 'Bad input', 401: 'Missing, malformed, unknown or revoked API key', 403: 'The key belongs to an account that cannot use the API', 404: 'No such resource on this account',
  409: 'Wrong state for this action, or an Idempotency-Key reused for a different request', 429: 'Too many requests, see Retry-After', 503: 'No slot is free or the pool cannot be reached',
};
const errorResponse = status => ({ description: ERRORS[status], content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });

function parameters(route) {
  const path = [...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' }, description: 'The lease id, such as CMP-KMRTQX' }));
  const query = (route.query || []).map(q => ({ name: q.name, in: 'query', required: false, schema: q.schema, description: q.description }));
  const header = route.idempotent ? [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 255 }, description: 'Replays the stored answer for 24 hours instead of acting twice' }] : [];
  return [...path, ...query, ...header];
}

function operation(route) {
  const responses = { 200: { description: route.summary, content: { 'application/json': { schema: route.response ? { $ref: `#/components/schemas/${route.response}` } : { type: 'object' } } } } };
  for (const status of route.auth ? [401, 403, 429, ...(route.errors || [])] : []) responses[status] = errorResponse(status);
  return { operationId: route.operationId, summary: route.summary, parameters: parameters(route), responses, ...(route.auth ? {} : { security: [] }) };
}

/** The OpenAPI document for `routes` (the handler's own list), served from `serverUrl`. */
export function openApiDocument(routes, serverUrl = '/') {
  const paths = {};
  for (const route of routes) paths[route.path] = { ...paths[route.path], [route.method.toLowerCase()]: operation(route) };
  return {
    openapi: '3.1.0',
    info: { title: 'Dodona compute API', version: '1', description: 'List GPU types, read your leases, and start or stop them. Buying hours stays in the dashboard for now.' },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'An API key that starts with dod_sk_' } }, schemas: SCHEMAS },
    paths,
  };
}
