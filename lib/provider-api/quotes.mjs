/**
 * Quote endpoints of /v1: price a cap or fixed-price contract for the key's own supplier through the quote service, and
 * read a stored quote back. The only routes a publishable key may call. Guardrail failures answer 422 with the spec codes.
 */
import { transaction } from '../db.mjs';
import { createQuote, getQuote } from '../booking/quotes.mjs';
import { badRequest, notFound, toApiError } from '../api/errors.mjs';
import { emit } from './webhooks.mjs';

export const API_QUOTE_KINDS = Object.freeze(['cap', 'fixed']);
const REFERENCE_TYPES = ['supplier_posted', 'fixed_strike'];
const FIELDS = ['kind', 'gpu_model', 'region', 'gpus', 'window_start', 'window_end', 'claim_by', 'cap_rate_micro', 'reference_type', 'claim_increment_gpus'];
const MAX_RATE_MICRO = 1_000_000_000;
const MAX_GPUS = 10_000;

const toMicro = dollars => (dollars == null ? null : Math.round(dollars * 1e6));

function instant(value, param, optional = false) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw badRequest(`${param} must be an ISO 8601 time.`, param);
  return new Date(Date.parse(value)).toISOString();
}

function wholeNumber(value, param, min, max, optional = false) {
  if (value === undefined && optional) return undefined;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw badRequest(`${param} must be a whole number from ${min} to ${max}.`, param);
  return value;
}

/** The body checked field by field, so every error names its field, then as the quote service's request. */
function quoteRequest(body, supplierId) {
  const extra = Object.keys(body).find(k => !FIELDS.includes(k));
  if (extra) throw badRequest(`Unknown field ${extra}.`, extra);
  if (!API_QUOTE_KINDS.includes(body.kind)) throw badRequest(`kind must be one of ${API_QUOTE_KINDS.join(', ')}. Price floors are indicative only and come through a quote request.`, 'kind');
  for (const param of ['gpu_model', 'region']) if (typeof body[param] !== 'string' || !body[param].trim() || body[param].length > 40) throw badRequest(`${param} must be 1 to 40 characters.`, param);
  const capOnly = ['claim_by', 'cap_rate_micro', 'reference_type', 'claim_increment_gpus'].find(k => body.kind === 'fixed' && body[k] !== undefined);
  if (capOnly) throw badRequest(`${capOnly} applies to caps only.`, capOnly);
  if (body.reference_type !== undefined && !REFERENCE_TYPES.includes(body.reference_type)) throw badRequest(`reference_type must be one of ${REFERENCE_TYPES.join(', ')}.`, 'reference_type');
  const capRateMicro = wholeNumber(body.cap_rate_micro, 'cap_rate_micro', 1, MAX_RATE_MICRO, true);
  return {
    kind: body.kind, supplierId, gpuModel: body.gpu_model.trim(), region: body.region.trim(), gpus: wholeNumber(body.gpus, 'gpus', 1, MAX_GPUS),
    windowStart: instant(body.window_start, 'window_start'), windowEnd: instant(body.window_end, 'window_end'), claimBy: instant(body.claim_by, 'claim_by', true),
    capRate: capRateMicro === undefined ? undefined : capRateMicro / 1e6, referenceType: body.reference_type,
    claimIncrementGpus: wholeNumber(body.claim_increment_gpus, 'claim_increment_gpus', 1, MAX_GPUS, true),
  };
}

/** A stored quote as the API shows it: integer micro-dollars for money, the engine's full output as the breakdown. */
export function apiQuote(q) {
  const fee = q.fee && !q.fee.indicative ? {
    total_micro: q.fee.totalMicro, price_cap_micro: q.fee.priceCapMicro, capacity_reservation_micro: q.fee.reservationMicro,
    platform_fee_micro: q.fee.platformMicro, supplier_fee_micro: q.fee.supplierMicro, per_gpu_hour: q.fee.perGpuHour, source: q.fee.source ?? 'model',
  } : null;
  return {
    object: 'quote', id: q.id, kind: q.kind, supplier_id: q.supplierId, gpu_model: q.gpu, region: q.region, gpus: q.count,
    window_start: q.start, window_end: q.end, claim_by: q.claimBy, reference_type: q.referenceType, quantity_gpu_hours: q.gpuHours,
    posted_rate_micro: q.rateMicro, rate_effective_at: q.rateAsOf, forward_average: q.forward,
    cap_rate_micro: q.kind === 'cap' ? toMicro(q.strike) : null, fixed_rate_micro: q.kind === 'fixed' ? toMicro(q.strike) : null,
    fee, deposit_micro: q.depositMicro, break_even: q.breakEven, bookable: q.bookable,
    claim_options: q.claimOptions?.map(o => ({ days_before_window: o.days, claim_by: o.claimBy, available: o.available, fee_total_micro: o.feeTotalMicro })) ?? null,
    model_id: q.modelId, params_version: q.paramsVersion, param_source: q.paramSource,
    warnings: q.warnings.map(w => ({ code: w.code, message: w.text })),
    breakdown: q.output, as_of: q.asOf, expires_at: q.expiresAt, created_at: q.createdAt,
  };
}

function postQuote({ db, account, scope, body, ctx }) {
  const request = quoteRequest(body, scope.supplierId);
  const at = new Date(ctx.now()).toISOString();
  return transaction(db, () => {
    const quote = apiQuote(createQuote(db, request, { at, accountId: account.id }));
    emit(db, { type: 'quote.created', supplierId: scope.supplierId, accountId: account.id, data: {
      quote_id: quote.id, kind: quote.kind, gpu_model: quote.gpu_model, region: quote.region, gpus: quote.gpus,
      window_start: quote.window_start, window_end: quote.window_end, fee_total_micro: quote.fee?.total_micro ?? null, expires_at: quote.expires_at,
    } }, at);
    return quote;
  });
}

// the caps the widget offers: the supplier's posted rate, plus 10% and plus 20%, rounded to the cent
export const CAP_PRESETS = Object.freeze([{ name: 'posted_rate', bump: 0 }, { name: 'plus_10', bump: 0.1 }, { name: 'plus_20', bump: 0.2 }]);
const CENT_MICRO = 10_000;

/**
 * Prices the three widget presets in one call, so a page view costs one request against the key's limit. A preset the
 * guardrails refuse (such as a cap too far above the forward) comes back with its error instead of a quote.
 */
function postPresets(input) {
  const { body } = input;
  if (body.kind !== undefined && body.kind !== 'cap') throw badRequest('Presets are caps, so kind must be cap or left out.', 'kind');
  if (body.cap_rate_micro !== undefined) throw badRequest('Presets set the cap themselves, so leave cap_rate_micro out.', 'cap_rate_micro');
  const base = postQuote({ ...input, body: { ...body, kind: 'cap' } });
  const data = [{ object: 'quote_preset', name: CAP_PRESETS[0].name, quote: base, error: null }];
  for (const preset of CAP_PRESETS.slice(1)) {
    const cap = Math.round((base.posted_rate_micro * (1 + preset.bump)) / CENT_MICRO) * CENT_MICRO;
    try {
      data.push({ object: 'quote_preset', name: preset.name, quote: postQuote({ ...input, body: { ...body, kind: 'cap', cap_rate_micro: cap } }), error: null });
    } catch (error) {
      const known = toApiError(error);
      if (!known || known.status !== 422) throw error;
      data.push({ object: 'quote_preset', name: preset.name, quote: null, error: { code: known.code, message: known.message } });
    }
  }
  return { object: 'list', data, has_more: false };
}

function readQuote({ db, scope, params }) {
  let quote;
  try { quote = getQuote(db, params.id); } catch { throw notFound('No quote with that id.', 'id'); }
  if (quote.supplierId !== scope.supplierId) throw notFound('No quote with that id.', 'id');
  return apiQuote(quote);
}

export const QUOTE_ROUTES = Object.freeze([
  { method: 'POST', path: '/v1/quotes', operationId: 'createQuote', summary: 'Price a cap or fixed-price contract on your posted rate', scope: 'supplier', publishable: true, idempotency: 'secret', cors: true,
    status: 201, request: 'QuoteInput', response: 'Quote', errors: [400, 422], run: postQuote },
  { method: 'POST', path: '/v1/quotes/presets', operationId: 'createQuotePresets', summary: 'Price the widget’s three caps (posted rate, plus 10%, plus 20%) in one call', scope: 'supplier', publishable: true,
    idempotency: 'secret', cors: true, status: 201, request: 'QuotePresetsInput', response: 'QuotePresetList', errors: [400, 422], run: postPresets },
  { method: 'GET', path: '/v1/quotes/{id}', operationId: 'getQuote', summary: 'A quote you priced', scope: 'supplier', publishable: true, cors: true, response: 'Quote', errors: [404],
    pathParams: { id: 'The quote id, such as q_0a1b2c3d4e5f6a7b' }, run: readQuote },
]);

const micro = description => ({ type: 'integer', description });
const nullableMicro = description => ({ oneOf: [micro(description), { type: 'null' }] });
const isoTime = { type: 'string', format: 'date-time' };

export const QUOTE_SCHEMAS = Object.freeze({
  QuotePresetsInput: {
    type: 'object', required: ['gpu_model', 'region', 'gpus', 'window_start', 'window_end'], additionalProperties: false,
    properties: {
      kind: { const: 'cap' }, gpu_model: { type: 'string' }, region: { type: 'string' }, gpus: { type: 'integer', minimum: 1, maximum: MAX_GPUS },
      window_start: isoTime, window_end: isoTime, claim_by: isoTime, reference_type: { enum: REFERENCE_TYPES }, claim_increment_gpus: { type: 'integer', minimum: 1 },
    },
  },
  QuotePreset: {
    type: 'object', required: ['object', 'name', 'quote', 'error'],
    properties: {
      object: { const: 'quote_preset' }, name: { enum: CAP_PRESETS.map(p => p.name) },
      quote: { oneOf: [{ $ref: '#/components/schemas/Quote' }, { type: 'null' }] },
      error: { oneOf: [{ type: 'null' }, { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } }], description: 'Why the guardrails refused this preset' },
    },
  },
  QuotePresetList: { type: 'object', required: ['object', 'data', 'has_more'], properties: { object: { const: 'list' }, data: { type: 'array', items: { $ref: '#/components/schemas/QuotePreset' } }, has_more: { type: 'boolean' } } },
  QuoteInput: {
    type: 'object', required: ['kind', 'gpu_model', 'region', 'gpus', 'window_start', 'window_end'], additionalProperties: false,
    properties: {
      kind: { enum: API_QUOTE_KINDS }, gpu_model: { type: 'string', examples: ['H100'] }, region: { type: 'string', examples: ['US East'] },
      gpus: { type: 'integer', minimum: 1, maximum: MAX_GPUS }, window_start: isoTime, window_end: isoTime,
      claim_by: { ...isoTime, description: 'Caps only. When the holder must claim. 24 hours before the window by default.' },
      cap_rate_micro: micro('Caps only. The cap in micro-dollars per GPU-hour; your posted rate when left out.'),
      reference_type: { enum: REFERENCE_TYPES, default: 'supplier_posted', description: 'Caps only. fixed_strike when you post no on-demand rate.' },
      claim_increment_gpus: { type: 'integer', minimum: 1, description: 'Caps only. Claims come in multiples of this, 1 by default.' },
    },
  },
  Quote: {
    type: 'object', required: ['object', 'id', 'kind', 'model_id', 'params_version', 'warnings', 'breakdown', 'expires_at'],
    properties: {
      object: { const: 'quote' }, id: { type: 'string' }, kind: { enum: API_QUOTE_KINDS }, supplier_id: { type: 'string' },
      gpu_model: { type: 'string' }, region: { type: 'string' }, gpus: { type: 'integer' }, window_start: isoTime, window_end: isoTime,
      claim_by: { oneOf: [isoTime, { type: 'null' }] }, reference_type: { oneOf: [{ enum: REFERENCE_TYPES }, { type: 'null' }] },
      quantity_gpu_hours: { type: 'number' }, posted_rate_micro: micro('The posted rate the quote used'), rate_effective_at: isoTime,
      forward_average: { type: 'number', description: 'Average expected rate over the window, USD per GPU-hour' },
      cap_rate_micro: nullableMicro('The cap, for caps'), fixed_rate_micro: nullableMicro('The fixed rate, for fixed price'),
      fee: {
        oneOf: [{ type: 'null' }, {
          type: 'object', description: 'Caps only. One fee paid by the buyer; Dodona’s share comes out of what the supplier receives.',
          properties: {
            total_micro: micro('The fee'), price_cap_micro: micro('The part that pays for the cap'), capacity_reservation_micro: micro('The part that pays for holding capacity'),
            platform_fee_micro: micro('Dodona’s share'), supplier_fee_micro: micro('What the supplier receives'), per_gpu_hour: { type: 'number' }, source: { type: 'string' },
          },
        }],
      },
      deposit_micro: nullableMicro('Fixed price only. The buyer’s deposit, held in escrow'), break_even: { oneOf: [{ type: 'number' }, { type: 'null' }] },
      bookable: { type: 'boolean' },
      claim_options: { oneOf: [{ type: 'null' }, { type: 'array', items: { type: 'object' } }], description: 'Caps only. The same cap at each claim-by preset; an earlier claim-by costs less.' },
      model_id: { type: 'string', examples: ['capstrip-ou-jump-v1'] }, params_version: { type: 'string' }, param_source: { enum: ['placeholder', 'calibrated'] },
      warnings: { type: 'array', items: { type: 'object', properties: { code: { enum: ['IN_THE_MONEY', 'PLACEHOLDER_PARAMS', 'REFUND_NOT_PRICED'] }, message: { type: 'string' } } } },
      breakdown: { type: 'object', description: 'The engine output: option and reservation legs, cost, gross, intrinsic value and diagnostics' },
      as_of: isoTime, expires_at: isoTime, created_at: isoTime,
    },
  },
});
