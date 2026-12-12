/**
 * /v1 errors: one shape, { error: { code, message, param } }, with UPPER_SNAKE codes and the Request-Id header beside it.
 * Spec 4.9 guardrails answer 422; 401, 403, 404, 409 and 429 keep their usual meanings.
 */
import { PlatformError } from '../validate.mjs';

export class ApiError extends Error {
  constructor(status, code, message, { param = null, headers = {} } = {}) {
    super(message);
    this.status = status; this.code = code; this.param = param; this.headers = headers;
  }
}

export const badRequest = (message, param = null, code = 'INVALID_REQUEST') => new ApiError(400, code, message, { param });
export const notFound = (message = 'No such resource on this account.', param = null) => new ApiError(404, 'RESOURCE_MISSING', message, { param });
export const invalidState = (message, param = null) => new ApiError(409, 'INVALID_STATE', message, { param });
export const guardrail = (code, message, param = null) => new ApiError(422, code, message, { param });

/** The spec 4.9 codes; a PlatformError carrying one of them keeps it and answers 422. */
export const GUARDRAIL_CODES = Object.freeze(['RATE_STALE', 'WINDOW_INVALID', 'CLAIM_BY_INVALID', 'CAP_OUT_OF_RANGE', 'QUOTE_EXPIRED', 'REQUOTE_REQUIRED',
  'CAPACITY_UNAVAILABLE', 'FLOOR_NOT_BOOKABLE', 'CLAIM_QUANTITY_INVALID']);

// lowercase codes thrown by platform modules, mapped onto the API's status, code and the field they concern
const PLATFORM_CODES = {
  no_capacity: [503, 'POOL_UNAVAILABLE'], compute_unavailable: [503, 'POOL_UNAVAILABLE'],
  no_key: [409, 'SSH_KEY_MISSING'], invite_only: [403, 'INVITE_ONLY'],
  rate_backdated: [409, 'RATE_BACKDATED', 'effective_at'], too_many_keys: [409, 'TOO_MANY_KEYS'],
};

const fallback = status => (status === 404 ? 'RESOURCE_MISSING' : status === 409 ? 'INVALID_STATE' : status === 403 ? 'FORBIDDEN' : status === 422 ? 'UNPROCESSABLE' : 'INVALID_REQUEST');

/** Maps any thrown error onto an ApiError, or null for an unexpected one (which becomes a 500). */
export function toApiError(error) {
  if (error instanceof ApiError) return error;
  if (error instanceof PlatformError) {
    if (GUARDRAIL_CODES.includes(error.code)) return new ApiError(422, error.code, error.message, { param: error.param ?? null });
    const known = PLATFORM_CODES[error.code];
    if (known) return new ApiError(known[0], known[1], known[0] === 503 ? 'No GPU of this type can start right now. Try again shortly.' : error.message, { param: error.param ?? known[2] ?? null });
    if (/^[A-Z][A-Z_]+$/.test(error.code)) return new ApiError(error.status, error.code, error.message, { param: error.param ?? null });
    const status = [403, 404, 409, 422].includes(error.status) ? error.status : 400;
    return new ApiError(status, fallback(status), error.message, { param: error.param ?? null });
  }
  if (error?.status === 429) {
    return new ApiError(429, 'RATE_LIMITED', 'Too many requests. Wait and try again.', { headers: { 'Retry-After': String(error.details?.retryAfter || 60) } });
  }
  return null;
}

export const errorBody = error => ({ error: { code: error.code, message: error.message, param: error.param ?? null } });

export const internalError = () => new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
