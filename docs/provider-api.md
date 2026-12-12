# Provider API (v1)

The provider API lets a neocloud publish its posted on-demand rate, set the GPUs it can reserve each day, and receive signed webhooks. It shares the `/v1` dispatcher, keys, errors and idempotency with the lease endpoints in `docs/compute-api.md`.

Code: the dispatcher, keys, errors and idempotency are in `lib/api/`; the supplier routes, capacity ledger and webhooks are in `lib/provider-api/`. The OpenAPI 3.1 document at `/v1/openapi.json` is generated from the same route table.

Quotes, contracts, claims, transfers, usage and exposure arrive with the contract stage. Nothing here prices or books anything yet.

The examples use `DODONA_URL` (the site origin) and `DODONA_API_KEY` (your secret key).

## Keys

Create keys in the provider console under Integration, API keys.

| Prefix | Kind | Can call |
| --- | --- | --- |
| `sk_test_` | Secret, test mode | Every supplier endpoint, for your own neocloud only |
| `pk_test_` | Publishable, test mode | Only the quote endpoints (arriving later), so it can sit in a page you embed |
| `sk_live_`, `pk_live_` | Live mode | Not issued while the platform runs on sample data. A request for one is refused with `LIVE_KEYS_UNAVAILABLE`. |

A key is shown once, when it is created. Only a SHA-256 hash is stored. An account can have five active keys. Revoking a key stops it at once.

A provider key always acts for the neocloud of the account that made it. No endpoint takes a supplier id in the request, so one supplier can never read or write another's rates, capacity, webhook endpoints or events. A provider account can also use the lease endpoints for its own compute leases.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/account"
```

```json
{ "object": "account", "company": "Northwind Compute", "supplier_id": "nc_northwind", "key": { "name": "Ops", "kind": "secret", "mode": "test", "prefix": "sk_test_Ab3dE", "last4": "9xQz" } }
```

## Errors

Every error has one shape, with a `Request-Id` header beside it.

```json
{ "error": { "code": "RATE_BACKDATED", "message": "A posted rate must take effect after the newest one for this GPU model and region.", "param": "effective_at" } }
```

`code` is UPPER_SNAKE. `param` names the offending field (for example `rate_micro` or `days[2].reservable`), or is null.

| Status | Codes |
| --- | --- |
| 400 | `INVALID_REQUEST`, `INVALID_JSON`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_IDEMPOTENCY_KEY` |
| 401 | `MISSING_API_KEY`, `INVALID_API_KEY` |
| 403 | `ACCOUNT_NOT_ALLOWED` (not a provider key), `PUBLISHABLE_KEY_NOT_ALLOWED`, `LIVE_KEYS_UNAVAILABLE` |
| 404 | `RESOURCE_MISSING` |
| 405 | `METHOD_NOT_ALLOWED` |
| 409 | `INVALID_STATE`, `RATE_BACKDATED`, `TOO_MANY_ENDPOINTS`, `IDEMPOTENCY_CONFLICT` |
| 413 | `BODY_TOO_LARGE` (bodies are capped at 16 KB) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` (send `Content-Type: application/json`) |
| 422 | The pricing guardrails of spec 4.9: `RATE_STALE`, `WINDOW_INVALID`, `CLAIM_BY_INVALID`, `CAP_OUT_OF_RANGE`, `QUOTE_EXPIRED`, `REQUOTE_REQUIRED`, `CAPACITY_UNAVAILABLE`, `FLOOR_NOT_BOOKABLE`, `CLAIM_QUANTITY_INVALID` |
| 429 | `RATE_LIMITED`, with `Retry-After` |

## Idempotency

Every `POST` that changes state needs an `Idempotency-Key` header (1 to 255 printable characters). Without one it is refused with `IDEMPOTENCY_KEY_REQUIRED`. A retry with the same key, method and path returns the first answer with `Idempotent-Replayed: true` and does nothing again, for 24 hours. The same key on another request is refused with `IDEMPOTENCY_CONFLICT`. `PUT` calls set a value, so repeating one has the same effect and needs no key.

## Limits

120 requests a minute per key, and 30 writes (`PUT /v1/rates`, `PUT /v1/capacity`, `POST /v1/webhook_endpoints`) every ten minutes per key. Over the limit, 429 with `Retry-After`.

## Endpoints

### PUT /v1/rates

Publishes your posted on-demand rate for one GPU model and region. Each call appends to an append-only feed; earlier entries never change. Rates are integer micro-dollars per GPU-hour, so $3.19 is `3190000`. `effective_at` defaults to now, may be up to 30 days ahead, and is never in the past or at or before your newest entry for that GPU model and region.

A fixed-strike supplier (no on-demand rate to offer) publishes an indicative level with `"indicative": true`. It feeds pricing and is never used for billing.

```sh
curl -X PUT "$DODONA_URL/v1/rates" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" \
  -d '{ "gpu_model": "H100", "region": "US East", "rate_micro": 3190000 }'
```

```json
{ "object": "rate", "id": "rate_5c1d…", "gpu_model": "H100", "region": "US East", "rate_micro": 3190000, "indicative": false, "effective_at": "2026-12-12T15:00:00.000Z", "created_at": "2026-12-12T15:00:00.000Z" }
```

A quote is refused with `RATE_STALE` when your latest rate is older than `max_rate_age_hours` (24 by default), so publish at least daily.

### PUT /v1/capacity

Sets how many GPUs you can reserve per GPU model, region and UTC day. Up to 400 days per call. Lowering a day below what bookings have already reserved is refused with `INVALID_STATE` and nothing is written.

```sh
curl -X PUT "$DODONA_URL/v1/capacity" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" \
  -d '{ "gpu_model": "H100", "region": "US East", "days": [ { "day": "2027-01-04", "reservable": 64 }, { "day": "2027-01-05", "reservable": 64 } ] }'
```

```json
{ "object": "list", "has_more": false, "data": [ { "object": "capacity_day", "gpu_model": "H100", "region": "US East", "day": "2027-01-04", "reservable": 64, "reserved": 0, "available": 64 }, { "...": "..." } ] }
```

A booking reserves every day of its window in one transaction or none of them; if any day lacks room it is refused with `CAPACITY_UNAVAILABLE`. Lapse, cancellation and unclaimed quantity give the GPUs back.

### GET /v1/capacity

Your capacity by day. Optional filters `gpu_model`, `region`, `from` and `to` (dates, inclusive).

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/capacity?gpu_model=H100&from=2027-01-01&to=2027-01-31"
```

### POST /v1/webhook_endpoints

Adds an endpoint. The answer carries the signing secret (`whsec_…`) once. A supplier can have five endpoints.

```sh
curl -X POST "$DODONA_URL/v1/webhook_endpoints" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: hook-1" \
  -d '{ "url": "https://ops.example.com/dodona/webhooks" }'
```

```json
{ "object": "webhook_endpoint", "id": "we_8a1f…", "url": "https://ops.example.com/dodona/webhooks", "enabled": true, "created_at": "2026-12-12T15:00:00.000Z", "secret": "whsec_3f9c…" }
```

The URL must be `https` in production and must resolve only to public internet addresses. Loopback, private, link-local, cloud metadata (`169.254.169.254`) and similar addresses are refused, as are URLs with a user name or password.

### GET /v1/webhook_endpoints

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/webhook_endpoints"
```

The secret is never listed.

### DELETE /v1/webhook_endpoints/{id}

Deletes the endpoint and its pending deliveries.

```sh
curl -X DELETE -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/webhook_endpoints/we_8a1f…"
```

```json
{ "object": "webhook_endpoint", "id": "we_8a1f…", "deleted": true }
```

### GET /v1/events

Your events, oldest first, for replay after an outage. `limit` is 1 to 100 (20 by default); pass the last id you processed as `starting_after`.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/events?starting_after=evt_0a1b…&limit=100"
```

```json
{ "object": "list", "has_more": false, "data": [ { "object": "event", "id": "evt_0a1b…", "type": "contract.booked", "created_at": "2026-12-12T15:00:00.000Z", "data": { "...": "..." } } ] }
```

Event types are emitted by the contract stage: `quote.created`, `contract.booked`, `contract.transferred`, `contract.cancelled`, `contract.claimed`, `contract.lapsed`, `delivery.started`, `delivery.failed`, `usage.recorded`, `contract.settled`, `payout.released`. Publishing a rate emits nothing.

## Webhooks

Each event is POSTed to every enabled endpoint of your neocloud as JSON, the same object `GET /v1/events` returns. Headers:

- `Dodona-Event-Id`: the event id. It stays the same across retries, so use it to drop duplicates.
- `Dodona-Signature`: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">` under your endpoint's secret.

Answer with any 2xx within 10 seconds. The answer body is ignored and redirects are not followed. Anything else is retried after 1 minute, then 2, 4, 8 and so on, at most 6 hours apart, for 24 hours from the event, after which the delivery is given up (the event stays in `GET /v1/events`). Every attempt re-checks the endpoint address.

On a long-running server a timer sends deliveries every 30 seconds. On the serverless deploy there is no timer; your pending deliveries are sent after each of your own API calls.

### Verifying a signature

Use the raw request body, not re-serialised JSON. Reject a timestamp more than five minutes from your clock, and compare in constant time.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyDodona(header, rawBody, secret, nowMs = Date.now()) {
  const parts = Object.fromEntries(header.split(',').map(p => p.split('=')));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowMs / 1000 - t) > 300 || !/^[0-9a-f]{64}$/.test(parts.v1 || '')) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected));
}

// in an http handler
let raw = '';
for await (const chunk of request) raw += chunk;
if (!verifyDodona(request.headers['dodona-signature'], raw, process.env.DODONA_WEBHOOK_SECRET)) { response.writeHead(400); return response.end(); }
const event = JSON.parse(raw);
```

`lib/provider-api/webhooks.mjs` exports the same check as `verifySignature(header, body, secret, { nowMs })`; it also accepts several `v1` values while you rotate secrets. `tests/fixtures/webhook-receiver.mjs` is a sample receiver that uses it.
