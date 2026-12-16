/**
 * Supplier endpoints of /v1: publish the posted rate, set and read capacity, manage webhook endpoints, list events. Every
 * route acts for the key's own neocloud; a supplier id is never read from the request.
 */
import { publishRate } from '../rates/feed.mjs';
import { badRequest, guardrail } from '../api/errors.mjs';
import { SAMPLE_RATES, sampleRateFor } from '../booking/stand-ins.mjs';
import { listCapacity, setCapacity } from './capacity.mjs';
import { createEndpoint, deleteEndpoint, listEndpoints, listEvents } from './webhooks.mjs';
import { pageSize } from '../compute/api.mjs';

const MINUTE = 60 * 1000;
const MAX_RATE_MICRO = 1_000_000_000;
const BACKDATE_GRACE_MS = 5 * MINUTE;
const MAX_FUTURE_MS = 30 * 24 * 60 * MINUTE;

function onlyFields(body, allowed) {
  const extra = Object.keys(body).find(k => !allowed.includes(k));
  if (extra) throw badRequest(`Unknown field ${extra}.`, extra);
  return body;
}

function textField(value, param) {
  if (typeof value !== 'string' || !value.trim() || value.length > 60) throw badRequest(`${param} must be 1 to 60 characters.`, param);
  return value.trim();
}

function effectiveAt(value, nowMs) {
  if (value === undefined) return new Date(nowMs).toISOString();
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw badRequest('effective_at must be an ISO 8601 time.', 'effective_at');
  if (ms < nowMs - BACKDATE_GRACE_MS) throw badRequest('effective_at cannot be in the past. Posted rates are never backdated.', 'effective_at');
  if (ms > nowMs + MAX_FUTURE_MS) throw badRequest('effective_at can be at most 30 days ahead.', 'effective_at');
  return new Date(ms).toISOString();
}

const SAMPLE_BOUNDS = { low: 0.5, high: 2 };
// a shared sample supplier's rate takes effect now, so no visitor can date one far ahead and starve its quotes
const SAMPLE_MAX_AHEAD_MS = 5 * MINUTE;
// exact dollars, so a bound such as $1.595 is never shown rounded the wrong way
const dollars = micro => `$${Number((micro / 1e6).toFixed(6))}`;

/**
 * A seeded sample supplier has a one-click login anyone can use, so its key may only publish within half and double its
 * sample level, and only for the GPU models and regions it was seeded with. Other suppliers are not bounded here.
 */
function checkSampleBounds(supplierId, gpuModel, region, rateMicro) {
  if (!SAMPLE_RATES.some(r => r.supplierId === supplierId)) return;
  const sample = sampleRateFor(supplierId, gpuModel, region);
  if (!sample) throw guardrail('RATE_OUT_OF_RANGE', `This sample supplier posts rates only for the GPU models and regions it was seeded with, and ${gpuModel} in ${region} is not one of them.`, 'gpu_model');
  const low = Math.ceil(sample.rateMicro * SAMPLE_BOUNDS.low);
  const high = Math.floor(sample.rateMicro * SAMPLE_BOUNDS.high);
  if (rateMicro < low || rateMicro > high) {
    throw guardrail('RATE_OUT_OF_RANGE', `This sample supplier can post ${gpuModel} in ${region} only between ${dollars(low)} and ${dollars(high)}, half and double its sample rate of ${dollars(sample.rateMicro)}.`, 'rate_micro');
  }
}

const rateView = e => ({ object: 'rate', id: e.id, gpu_model: e.gpuModel, region: e.region, rate_micro: e.rateMicro, indicative: e.indicative, effective_at: e.effectiveAt, created_at: e.createdAt });
const capacityView = d => ({ object: 'capacity_day', gpu_model: d.gpuModel, region: d.region, day: d.day, reservable: d.reservable, reserved: d.reserved, available: d.available });

function putRate({ db, scope, body, ctx }) {
  onlyFields(body, ['gpu_model', 'region', 'rate_micro', 'indicative', 'effective_at']);
  const gpuModel = textField(body.gpu_model, 'gpu_model');
  const region = textField(body.region, 'region');
  if (!Number.isInteger(body.rate_micro) || body.rate_micro < 1 || body.rate_micro > MAX_RATE_MICRO) throw badRequest(`rate_micro must be a whole number of micro-dollars from 1 to ${MAX_RATE_MICRO}.`, 'rate_micro');
  if (body.indicative !== undefined && typeof body.indicative !== 'boolean') throw badRequest('indicative must be true or false.', 'indicative');
  const nowMs = ctx.now();
  const effective = effectiveAt(body.effective_at, nowMs);
  checkSampleBounds(scope.supplierId, gpuModel, region, body.rate_micro);
  const sample = SAMPLE_RATES.some(r => r.supplierId === scope.supplierId);
  if (sample && Date.parse(effective) > nowMs + SAMPLE_MAX_AHEAD_MS) {
    throw badRequest('A sample supplier’s rate takes effect now. Leave effective_at out, or set it at most five minutes ahead.', 'effective_at');
  }
  const entry = publishRate(db, { supplierId: scope.supplierId, gpuModel, region, rateMicro: body.rate_micro, indicative: body.indicative ?? false, effectiveAt: effective, label: 'supplier API' },
    new Date(nowMs).toISOString(), { fill: sample });
  return rateView(entry);
}

function putCapacity({ db, scope, body, ctx }) {
  onlyFields(body, ['gpu_model', 'region', 'days']);
  const days = setCapacity(db, scope.supplierId, { gpuModel: body.gpu_model, region: body.region, days: body.days }, new Date(ctx.now()).toISOString());
  return { object: 'list', data: days.map(capacityView), has_more: false };
}

function getCapacity({ db, scope, url }) {
  const q = name => url.searchParams.get(name) ?? undefined;
  return { object: 'list', data: listCapacity(db, scope.supplierId, { gpuModel: q('gpu_model'), region: q('region'), from: q('from'), to: q('to') }).map(capacityView), has_more: false };
}

const EVENTS_QUERY = [
  { name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, description: 'How many to return' },
  { name: 'starting_after', schema: { type: 'string' }, description: 'An event id; the page starts after it' },
];
const CAPACITY_QUERY = ['gpu_model', 'region'].map(name => ({ name, schema: { type: 'string' }, description: `Only this ${name.replace('_', ' ')}` }))
  .concat(['from', 'to'].map(name => ({ name, schema: { type: 'string', format: 'date' }, description: `Days ${name === 'from' ? 'on or after' : 'on or before'} this date` })));

export const SUPPLIER_ROUTES = Object.freeze([
  { method: 'PUT', path: '/v1/rates', operationId: 'publishRate', summary: 'Publish the posted on-demand rate for a GPU model and region', scope: 'supplier', action: 'write', request: 'RateInput', response: 'Rate', errors: [400, 409],
    run: putRate },
  { method: 'PUT', path: '/v1/capacity', operationId: 'setCapacity', summary: 'Set reservable GPUs per GPU model, region and day', scope: 'supplier', action: 'write', request: 'CapacityInput', response: 'CapacityList', errors: [400, 409],
    run: putCapacity },
  { method: 'GET', path: '/v1/capacity', operationId: 'listCapacity', summary: 'Your capacity by day, with reserved and available GPUs', scope: 'supplier', response: 'CapacityList', errors: [400], query: CAPACITY_QUERY,
    run: getCapacity },
  { method: 'POST', path: '/v1/webhook_endpoints', operationId: 'createWebhookEndpoint', summary: 'Add a webhook endpoint; the signing secret is shown once', scope: 'supplier', action: 'write', status: 201, request: 'WebhookEndpointInput', response: 'WebhookEndpointCreated',
    run: ({ db, account, scope, body, ctx }) => createEndpoint(db, { account, supplierId: scope.supplierId }, body, { ...ctx.webhookOptions, at: new Date(ctx.now()).toISOString() }) },
  { method: 'GET', path: '/v1/webhook_endpoints', operationId: 'listWebhookEndpoints', summary: 'Your webhook endpoints', scope: 'supplier', response: 'WebhookEndpointList',
    run: ({ db, scope }) => ({ object: 'list', data: listEndpoints(db, scope.supplierId), has_more: false }) },
  { method: 'DELETE', path: '/v1/webhook_endpoints/{id}', operationId: 'deleteWebhookEndpoint', summary: 'Delete a webhook endpoint and its pending deliveries', scope: 'supplier', response: 'Deleted', errors: [404], pathParams: { id: 'The endpoint id, such as we_0a1b2c3d4e5f6a7b' },
    run: ({ db, scope, params }) => deleteEndpoint(db, scope.supplierId, params.id) },
  { method: 'GET', path: '/v1/events', operationId: 'listEvents', summary: 'Your events, oldest first, for replay', scope: 'supplier', response: 'EventList', errors: [400], query: EVENTS_QUERY,
    run: ({ db, scope, url }) => listEvents(db, scope.supplierId, { limit: pageSize(url.searchParams.get('limit')), startingAfter: url.searchParams.get('starting_after') }) },
]);

const list = item => ({ type: 'object', required: ['object', 'data', 'has_more'], properties: { object: { const: 'list' }, data: { type: 'array', items: { $ref: `#/components/schemas/${item}` } }, has_more: { type: 'boolean' } } });
const time = { type: 'string', format: 'date-time' };

export const SUPPLIER_SCHEMAS = Object.freeze({
  RateInput: {
    type: 'object', required: ['gpu_model', 'region', 'rate_micro'], additionalProperties: false,
    properties: {
      gpu_model: { type: 'string', examples: ['H100'] }, region: { type: 'string', examples: ['US East'] },
      rate_micro: { type: 'integer', minimum: 1, description: 'USD per GPU-hour in micro-dollars, so $3.19 is 3190000' },
      indicative: { type: 'boolean', default: false, description: 'True for a fixed-strike supplier. An indicative rate feeds pricing and is never used for billing.' },
      effective_at: { ...time, description: 'When it takes effect, now by default. Never in the past.' },
    },
  },
  Rate: {
    type: 'object', required: ['object', 'id', 'gpu_model', 'region', 'rate_micro', 'indicative', 'effective_at', 'created_at'],
    properties: { object: { const: 'rate' }, id: { type: 'string' }, gpu_model: { type: 'string' }, region: { type: 'string' }, rate_micro: { type: 'integer' }, indicative: { type: 'boolean' }, effective_at: time, created_at: time },
  },
  CapacityInput: {
    type: 'object', required: ['gpu_model', 'region', 'days'], additionalProperties: false,
    properties: {
      gpu_model: { type: 'string' }, region: { type: 'string' },
      days: { type: 'array', minItems: 1, maxItems: 400, items: { type: 'object', required: ['day', 'reservable'], additionalProperties: false, properties: { day: { type: 'string', format: 'date' }, reservable: { type: 'integer', minimum: 0 } } } },
    },
  },
  CapacityDay: {
    type: 'object', required: ['object', 'gpu_model', 'region', 'day', 'reservable', 'reserved', 'available'],
    properties: { object: { const: 'capacity_day' }, gpu_model: { type: 'string' }, region: { type: 'string' }, day: { type: 'string', format: 'date' }, reservable: { type: 'integer' }, reserved: { type: 'integer' }, available: { type: 'integer' } },
  },
  CapacityList: list('CapacityDay'),
  WebhookEndpointInput: { type: 'object', required: ['url'], additionalProperties: false, properties: { url: { type: 'string', format: 'uri', description: 'https, on a public address' } } },
  WebhookEndpoint: { type: 'object', required: ['object', 'id', 'url', 'enabled', 'created_at'], properties: { object: { const: 'webhook_endpoint' }, id: { type: 'string' }, url: { type: 'string' }, enabled: { type: 'boolean' }, created_at: time } },
  WebhookEndpointCreated: { allOf: [{ $ref: '#/components/schemas/WebhookEndpoint' }, { type: 'object', required: ['secret'], properties: { secret: { type: 'string', description: 'whsec_ secret for Dodona-Signature, shown once' } } }] },
  WebhookEndpointList: list('WebhookEndpoint'),
  Deleted: { type: 'object', required: ['object', 'id', 'deleted'], properties: { object: { type: 'string' }, id: { type: 'string' }, deleted: { const: true } } },
  Event: { type: 'object', required: ['object', 'id', 'type', 'created_at', 'data'], properties: { object: { const: 'event' }, id: { type: 'string', examples: ['evt_0a1b2c3d4e5f6a7b8c9d0e1f'] }, type: { type: 'string' }, created_at: time, data: { type: 'object' } } },
  EventList: list('Event'),
});
