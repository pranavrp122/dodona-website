import { ACCEPTED_INTERESTS, INTEREST_VALUES, LEGACY_INTERESTS } from './interests.mjs';
export function openApiDocument(origin = '') {
  const response = (description, schema, headers) => ({ description, content: { 'application/json': { schema } }, ...(headers ? { headers } : {}) });
  const error = { $ref: '#/components/schemas/Error' };
  return {
    openapi: '3.1.0',
    info: { title: 'Dodona public API', version: '1.0.0', description: 'Read the proposed product and join the waitlist with user consent. MCP is available separately at /mcp; see /agents for the demo reservation flow. No live reservation, purchase, trading, resale, buyback, or compute access endpoints exist. Signup requires healthy configured storage; 503 means unavailable.' },
    servers: [{ url: origin || '/', description: origin ? 'Configured Dodona origin' : 'Same origin as this document' }],
    paths: {
      '/api/site': { get: { operationId: 'readProduct', summary: 'Read product terms, illustrative figures, and supported capabilities', responses: { '200': response('Public product summary. Examples are not live offers or final prices.', { type: 'object' }) } } },
      '/api/waitlist/status': { get: {
        operationId: 'checkWaitlist', summary: 'Check whether signup is available and obtain a short-lived token',
        description: 'Read-only. Default limit: 120 status/readiness requests per client per minute. A token must be at least 1.5 seconds old at submission and expires after two hours. This endpoint does not save signup details.',
        responses: {
          '200': response('Available; token issued.', { type: 'object', required: ['available', 'token'], properties: { available: { const: true }, token: { type: 'string', maxLength: 160 } } }),
          '503': response('Unavailable; no token issued.', { type: 'object', required: ['available', 'message'], properties: { available: { const: false }, message: { type: 'string' } } }),
          '429': response('Rate limit reached. Respect Retry-After.', error, { 'Retry-After': { schema: { type: 'string' }, description: 'Seconds to wait.' } }),
          '500': response('Unexpected server error.', error),
        },
      } },
      '/api/waitlist': { post: {
        operationId: 'joinWaitlist', summary: 'Join the waitlist after the user asks to join',
        description: 'Use the user-provided email and preferences only with permission to join. Fetch a token first and wait at least 1.5 seconds. No API key is needed. Server-to-server clients may submit JSON; browser requests must use the Dodona origin. Maximum body size: 4 KB. Default limit: 20 attempts per client per 10 minutes. Duplicate emails return the same saved acknowledgement without overwriting preferences or revealing membership. No automated email is sent. A lost response may follow a committed write; retry the same email safely.',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Signup' } } } },
        responses: {
          '200': response('Storage confirmed a saved signup or an existing duplicate.', { type: 'object', required: ['status'], properties: { status: { const: 'saved' } } }),
          '400': response('Malformed JSON or invalid body shape.', error),
          '403': response('Rejected origin or token. FORM_EXPIRED requires a new token.', error),
          '413': response('Request body exceeds 4 KB.', error),
          '415': response('Content-Type must be application/json.', error),
          '422': response('Invalid email, interest, useCase, or populated website spam trap.', error),
          '429': response('FORM_TOO_FAST or RATE_LIMIT. Respect Retry-After.', error, { 'Retry-After': { schema: { type: 'string' }, description: 'Seconds to wait.' } }),
          '503': response('Signup was not confirmed. Do not report success.', error),
          '500': response('Unexpected server error. Do not report success.', error),
        },
      } },
      '/api/quote': { get: {
        operationId: 'quoteCap', summary: 'Price a GPU-hour price cap, fixed price or indicative floor (pricing capstrip-ou-jump-v1, demo quote)',
        description: 'A strip of daily caplets on the supplier’s posted rate plus a capacity-reservation charge. Each delivered hour of a cap bills at the lower of the cap and the supplier’s posted rate; no index is used. The quote is stored with its full inputs and can be replayed. See docs/pricing-v1.md. Read-only for the caller: nothing is booked, held or charged. Every parameter marked placeholder is uncalibrated.',
        parameters: [
          { name: 'gpu', in: 'query', required: true, schema: { type: 'string', enum: ['A100', 'B200', 'H100', 'H200'] } },
          { name: 'count', in: 'query', required: true, schema: { type: 'integer', minimum: 1, maximum: 10000 } },
          { name: 'start', in: 'query', required: true, description: 'ISO 8601 date-time with a zone, no later than 120 days ahead.', schema: { type: 'string', format: 'date-time' } },
          { name: 'end', in: 'query', required: true, description: 'ISO 8601 date-time with a zone. The window is at most 31 days.', schema: { type: 'string', format: 'date-time' } },
          { name: 'type', in: 'query', required: false, description: 'call or cap = price cap, lock or fixed = fixed price, put or floor = indicative floor (not bookable).', schema: { type: 'string', enum: ['call', 'cap', 'lock', 'fixed', 'put', 'floor'], default: 'call' } },
          { name: 'strike', in: 'query', required: false, description: 'Cap or floor in USD per GPU-hour, within 0.5 to 3 times the window’s average forward. Defaults to the supplier’s posted rate. Ignored for a fixed price.', schema: { type: 'number', exclusiveMinimum: 0 } },
          { name: 'claim_by', in: 'query', required: false, description: 'Cap only. When the holder must claim the GPUs, at least 24 hours before start and not before now. Defaults to 24 hours before start.', schema: { type: 'string', format: 'date-time' } },
          { name: 'reference_type', in: 'query', required: false, schema: { type: 'string', enum: ['supplier_posted', 'fixed_strike'], default: 'supplier_posted' } },
          { name: 'region', in: 'query', required: false, schema: { type: 'string', enum: ['US East', 'US West', 'Europe'], default: 'US East' } },
          { name: 'config', in: 'query', required: false, schema: { type: 'string', enum: ['SXM-IB', 'PCIe'], default: 'SXM-IB' } },
        ],
        responses: {
          '200': response('Demo quote, stored. Not an offer; no capacity is held.', { $ref: '#/components/schemas/Quote' }, { 'Cache-Control': { schema: { type: 'string', const: 'no-store' } } }),
          '400': response('Invalid input, or no supplier posts a rate for that GPU and region.', { $ref: '#/components/schemas/QuoteError' }),
          '422': response('A pricing guardrail: RATE_STALE, WINDOW_INVALID, CLAIM_BY_INVALID, CAP_OUT_OF_RANGE, CLAIM_QUANTITY_INVALID or INPUT_INVALID.', { $ref: '#/components/schemas/QuoteError' }),
          '429': response('RATE_LIMIT. Respect Retry-After.', error, { 'Retry-After': { schema: { type: 'string' }, description: 'Seconds to wait.' } }),
          '500': response('Unexpected server error.', error),
        },
      } },
    },
    components: { schemas: {
      Signup: {
        type: 'object', required: ['email', 'token'], properties: {
          email: { type: 'string', format: 'email', maxLength: 254, description: 'The email supplied by the user who asked to join. Trimmed and lowercased by the server.' },
          token: { type: 'string', maxLength: 160, description: 'Signed token from GET /api/waitlist/status. Do not construct or alter it.' },
          interest: { type: 'string', enum: [...ACCEPTED_INTERESTS], description: `Optional. One of ${INTEREST_VALUES.join(', ')}, matching the form. The older values ${Object.keys(LEGACY_INTERESTS).join(', ')} are still accepted.` },
          monthlyGpuHours: { type: 'string', enum: ['', 'under_1k', '1k_10k', '10k_100k', 'over_100k', 'not_sure'], description: 'Optional. Expected GPU-hours per month: under 1,000; 1,000 to 10,000; 10,000 to 100,000; over 100,000; or not sure yet.' },
          useCase: { type: 'string', maxLength: 280, description: 'Optional user-supplied description; control characters are rejected.' },
          website: { type: 'string', const: '', description: 'Spam trap. Omit or leave empty; do not put a URL here.' },
        },
      },
      Quote: {
        type: 'object',
        required: ['id', 'kind', 'bookable', 'modelId', 'paramsVersion', 'supplierId', 'gpu', 'region', 'count', 'start', 'end', 'gpuHours', 'postedRate', 'rateMicro', 'forward', 'strike', 'fee', 'payNowMicro', 'computeIfUsedMicro', 'warnings', 'asOf', 'expiresAt', 'output', 'computeMs'],
        description: 'Money fields ending in Micro are integer micro-dollars (1e-6 USD). Rates are USD per GPU-hour.',
        properties: {
          id: { type: 'string' }, kind: { type: 'string', enum: ['cap', 'fixed', 'floor_indicative'] }, bookable: { type: 'boolean', description: 'False for an indicative floor.' },
          modelId: { type: 'string', const: 'capstrip-ou-jump-v1' }, paramsVersion: { type: 'string', description: 'Exactly which parameter rows, or defaults, priced the quote.' },
          supplierId: { type: 'string' }, gpu: { type: 'string' }, region: { type: 'string' }, count: { type: 'integer' }, start: { type: 'string', format: 'date-time' }, end: { type: 'string', format: 'date-time' },
          claimBy: { type: ['string', 'null'], format: 'date-time' }, claimLeadDays: { type: ['number', 'null'] }, referenceType: { type: ['string', 'null'], enum: ['supplier_posted', 'fixed_strike', null] },
          gpuHours: { type: 'number' }, postedRate: { type: 'number' }, rateMicro: { type: 'integer' }, rateAsOf: { type: ['string', 'null'], format: 'date-time' },
          forward: { type: 'number', description: 'The window’s average forward.' }, strike: { type: 'number', description: 'Cap or floor; for a fixed price, the fixed rate.' },
          fee: { type: ['object', 'null'], description: 'Cap: totalMicro, priceCapMicro, reservationMicro, platformMicro (Dodona’s 15%), supplierMicro, perGpuHour, source. Floor: an indicative totalMicro and perGpuHour. Fixed price: null.' },
          payNowMicro: { type: 'integer' }, depositMicro: { type: ['integer', 'null'] }, computeIfUsedMicro: { type: 'integer', description: 'strike × gpuHours.' },
          breakEven: { type: ['number', 'null'] }, paramSource: { type: 'string', enum: ['placeholder', 'calibrated'] },
          warnings: { type: 'array', items: { type: 'object', properties: { code: { type: 'string', enum: ['IN_THE_MONEY', 'PLACEHOLDER_PARAMS', 'REFUND_NOT_PRICED'] }, text: { type: 'string' } } } },
          claimOptions: { type: ['array', 'null'], description: 'Cap only: the fee at claim-by 1, 3, 7 and 14 days before the window.' },
          asOf: { type: 'string', format: 'date-time' }, expiresAt: { type: 'string', format: 'date-time' },
          output: { type: 'object', description: 'The full engine output with every diagnostic (spec 4.8).' }, computeMs: { type: 'number', description: 'Server time to price and store the quote.' },
        },
      },
      QuoteError: { type: 'object', required: ['error', 'code'], properties: { error: { type: 'string' }, code: { type: 'string' } } },
      Error: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, code: { type: 'string', enum: ['FORM_EXPIRED', 'FORM_TOO_FAST', 'RATE_LIMIT'] }, field: { type: 'string', const: 'email' }, retryAfter: { type: 'integer' } } },
    } },
  };
}
