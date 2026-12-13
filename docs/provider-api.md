# Provider API (v1)

The provider API lets a neocloud publish its posted on-demand rate, set the GPUs it can reserve each day, price and book contracts, claim, cancel and transfer them on behalf of the holder, report delivery and hourly usage, read its exposure, and receive signed webhooks. It shares the `/v1` dispatcher, keys, errors and idempotency with the lease endpoints in `docs/compute-api.md`.

Code: the dispatcher, keys, errors and idempotency are in `lib/api/`; the supplier, quote and contract routes, the capacity ledger and webhooks are in `lib/provider-api/`; the contract service they call is in `lib/booking/`. The OpenAPI 3.1 document at `/v1/openapi.json` is generated from the same route table.

Everything runs in test mode while the platform runs on sample data. Money is integer micro-dollars in fields ending `_micro`, and times are UTC ISO strings. `docs/provider-quickstart.md` walks through a first integration.

The examples use `DODONA_URL` (the site origin) and `DODONA_API_KEY` (your secret key).

## Keys

Create keys in the provider console under Integration, API keys.

| Prefix | Kind | Can call |
| --- | --- | --- |
| `sk_test_` | Secret, test mode | Every supplier endpoint, for your own neocloud only |
| `pk_test_` | Publishable, test mode | Only `POST /v1/quotes` and `GET /v1/quotes/{id}`, so it can sit in a page you embed (see the widget below) |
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
| 403 | `BUYER_CONSENT_REQUIRED` (the buyer or holder has not authorised you, see Buyer consent), `SAMPLE_SUPPLIER_NO_WEBHOOKS`, `ACCOUNT_NOT_ALLOWED` (not a provider key), `PUBLISHABLE_KEY_NOT_ALLOWED`, `SECRET_KEY_IN_BROWSER` (a secret key sent to a quote route from a web page), `LIVE_KEYS_UNAVAILABLE` |
| 404 | `RESOURCE_MISSING` |
| 405 | `METHOD_NOT_ALLOWED` |
| 409 | `INVALID_STATE` (for example claiming a cancelled contract), `RATE_BACKDATED`, `TOO_MANY_ENDPOINTS`, `IDEMPOTENCY_CONFLICT`, `SETTLEMENT_NOT_DUE`, `DISPUTE_OPEN` |
| 413 | `BODY_TOO_LARGE` (bodies are capped at 16 KB) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` (send `Content-Type: application/json`) |
| 422 | `RATE_OUT_OF_RANGE` (see below), and the pricing guardrails of spec 4.9: `RATE_STALE`, `WINDOW_INVALID`, `CLAIM_BY_INVALID`, `CAP_OUT_OF_RANGE`, `QUOTE_EXPIRED`, `REQUOTE_REQUIRED`, `CAPACITY_UNAVAILABLE`, `FLOOR_NOT_BOOKABLE`, `CLAIM_QUANTITY_INVALID` |
| 429 | `RATE_LIMITED`, with `Retry-After` |

## Idempotency

Every `POST` that changes state needs an `Idempotency-Key` header (1 to 255 printable characters). Without one it is refused with `IDEMPOTENCY_KEY_REQUIRED`. A retry with the same key, method and path returns the first answer with `Idempotent-Replayed: true` and does nothing again, for 24 hours. The same key on another request is refused with `IDEMPOTENCY_CONFLICT`. `PUT` calls set a value, so repeating one has the same effect and needs no key. `POST /v1/quotes` needs the header with a secret key. With a publishable key it is optional, since a page you embed cannot keep one.

## Limits

120 requests a minute per key, and 30 writes (`PUT /v1/rates`, `PUT /v1/capacity`, `POST /v1/webhook_endpoints` and the contract and usage `POST`s) every ten minutes per key. Over the limit, 429 with `Retry-After`.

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

The sample neoclouds seeded for the sample console share a one-click login. Their keys may only post between half and double the seeded sample rate for that GPU model and region. Outside that range, or for a GPU model and region with no sample rate, the call is refused with 422 `RATE_OUT_OF_RANGE`. Public, signed-out quotes price from a separate reference supplier that has no login, so no key can move them. A neocloud you add yourself has no such bound.

### POST /v1/quotes

Prices a contract for your neocloud from your latest posted rate, through the same engine as the site. `kind` is `cap` (each hour the buyer pays the lower of the cap and your posted rate) or `fixed` (a claimed hour costs the fixed rate, and a deposit is due). Floors are quoted by request on `/rfq` and cannot be priced here.

Fields are `kind`, `gpu_model`, `region`, `gpus` (1 to 10,000), `window_start`, `window_end`, `claim_by`, and for `cap` also `cap_rate_micro` and optionally `reference_type` and `claim_increment_gpus`. An unknown field is refused with 400.

```sh
curl -X POST "$DODONA_URL/v1/quotes" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: quote-1" \
  -d '{ "kind": "cap", "gpu_model": "H100", "region": "US East", "gpus": 64, "window_start": "2027-01-04T21:00:00Z", "window_end": "2027-01-11T21:00:00Z", "claim_by": "2027-01-01T21:00:00Z", "cap_rate_micro": 3500000 }'
```

```json
{ "object": "quote", "id": "qt_…", "kind": "cap", "supplier_id": "nc_northwind", "gpus": 64, "quantity_gpu_hours": 10752, "posted_rate_micro": 3190000, "cap_rate_micro": 3500000,
  "fee": { "total_micro": 2802245965, "price_cap_micro": 670747314, "capacity_reservation_micro": 2131498651, "platform_fee_micro": 420336895, "supplier_fee_micro": 2381909070, "...": "..." },
  "model_id": "capstrip-ou-jump-v1", "params_version": "model:H100/US East@default;…", "warnings": [], "breakdown": { "...": "..." }, "expires_at": "2026-12-12T15:15:00.000Z" }
```

The answer is 201. The fee is what the buyer pays. `platform_fee_micro` is Dodona's share, and `supplier_fee_micro` is what you keep. A quote expires after 15 minutes. A guardrail failure answers 422 with one of the codes above, such as `WINDOW_INVALID`, `CLAIM_BY_INVALID`, `CAP_OUT_OF_RANGE` or `RATE_STALE`. Each quote emits a `quote.created` event.

### GET /v1/quotes/{id}

One of your quotes. Another supplier's quote answers 404.

### POST /v1/quotes/presets

Prices the widget's three caps in one call: your posted rate, plus 10% and plus 20%, each rounded to the cent. Same fields as a cap quote, without `cap_rate_micro`. A publishable key may call it. The answer is a list of `{ "object": "quote_preset", "name", "quote", "error" }`. A preset the guardrails refuse has a null `quote` and the error's code and message. Each quote emits `quote.created`. Quotes that expire unbooked are removed after 7 days (`QUOTE_RETENTION_DAYS`). A booked quote is kept for good.

### POST /v1/contracts

Books one of your live quotes for a buyer who has authorised you to book for them, named by your reference for them (`buyer_ref`). Without that consent the answer is 403 `BUYER_CONSENT_REQUIRED`, and the buyer books for themselves on the hosted booking page at `/book?quote=` and the quote id. The buyer's fee (or a fixed price's deposit) is held, part of the supplier's share is advanced at once, and the GPUs are reserved for every day of the window in one transaction. One quote books one contract, so booking it again returns the same contract. Floors cannot be booked (`FLOOR_NOT_BOOKABLE`). An expired quote gives `QUOTE_EXPIRED`, a posted rate that has moved too far since the quote gives `REQUOTE_REQUIRED`, and a day without room gives `CAPACITY_UNAVAILABLE`.

```sh
curl -X POST "$DODONA_URL/v1/contracts" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: book-q_e67a" \
  -d '{ "quote_id": "q_e67a8d419c0eed43", "buyer_ref": "acct_3f9c0a1b2d4e5f607182" }'
```

```json
{ "object": "contract", "id": "ct_1a36c9d349cad623", "kind": "cap", "status": "booked", "supplier_id": "nc_alpha",
  "buyer_ref": "acct_3f9c0a1b2d4e5f607182", "holder_ref": "acct_3f9c0a1b2d4e5f607182",
  "delivery_spec": { "gpu_model": "H100", "variant": "", "gpus": 8, "gpus_per_node": 1, "claim_increment_gpus": 1, "interconnect": "", "region": "US East", "min_availability": 0.99 },
  "window_start": "2026-11-07T21:00:00.000Z", "window_end": "2026-11-14T21:00:00.000Z", "claim_by": "2026-11-04T21:00:00.000Z",
  "quantity_gpu_hours": 1344, "claimed_gpus": 0, "cap_rate_micro": 3500000, "fixed_rate_micro": null,
  "reference": { "type": "supplier_posted", "rate_feed_id": "feed:nc_alpha:H100:US East" },
  "fee_total_micro": 350280746, "platform_fee_micro": 52542112, "supplier_fee_micro": 297738634, "deposit_micro": 0,
  "escrow": { "advance_fraction": 0.25, "held_micro": 275846087, "advanced_micro": 74434659, "released_micro": 0, "refunded_micro": 0 },
  "cancellation_schedule": [ { "min_days_before_claim_by": 0, "refund_fraction": 0 } ], "make_whole": { "rate_cap_multiple": 2 }, "replacement_rate_micro": null,
  "quote_id": "q_e67a8d419c0eed43", "model_id": "capstrip-ou-jump-v1", "params_version": "model:H100/US East@default;…", "created_at": "2026-10-23T12:00:00.000Z", "updated_at": "2026-10-23T12:00:00.000Z" }
```

The answer is 201. A contract names its buyer and holder only by your references, never by their Dodona account. Each other supplier has its own references for the same account. Each hour of a cap bills at the lower of the cap and your posted rate for that hour, and a fixed-strike cap bills a claimed hour at the cap rate. `escrow` shows what is held for the contract now, what was advanced to you at booking, what was released at the end and what went back to the buyer. Emits `contract.booked`.

### GET /v1/contracts and GET /v1/contracts/{id}

Your contracts, oldest first. Optional `status`, `limit` (1 to 100, 20 by default) and `starting_after` (the last contract id of the previous page). Another supplier's contract answers 404.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/contracts?status=booked&limit=50"
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/contracts/ct_1a36c9d349cad623"
```

### POST /v1/contracts/{id}/claim

Claims a cap on behalf of the holder, by the claim-by time. `gpus` is all of the booked GPUs by default, or a multiple of `claim_increment_gpus` up to them. The unclaimed part lapses, its GPUs go back to your capacity and its fee is kept. Late claims give `CLAIM_BY_INVALID`, and a bad quantity gives `CLAIM_QUANTITY_INVALID`. Claimed capacity is paid for the whole window whether or not the holder runs jobs. Emits `contract.claimed`.

```sh
curl -X POST "$DODONA_URL/v1/contracts/ct_1a36c9d349cad623/claim" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: claim-ct_1a36" \
  -d '{ "gpus": 8 }'
```

### POST /v1/contracts/{id}/cancel

Cancels a booked cap on behalf of the holder, before the claim-by time. The refund follows the contract's cancellation schedule, which is zero by default, so the fee is kept unless the schedule says otherwise. The answer is the contract with `refund_micro`. The GPUs go back to your capacity. Emits `contract.cancelled`, and `payout.released` for your share.

```sh
curl -X POST -H "Authorization: Bearer $DODONA_API_KEY" -H "Idempotency-Key: cancel-ct_1a36" "$DODONA_URL/v1/contracts/ct_1a36c9d349cad623/cancel"
```

### POST /v1/contracts/{id}/transfer and POST /v1/transfers/{id}/accept

The holder offers a booked cap to a named account at a price, before the claim-by time. Nothing moves until that account accepts and pays. Then the seller receives the price less Dodona's 5% share, the holder changes and the terms do not. The new holder takes delivery on the same terms. The offer needs the holder's consent and the accept needs the named account's (a mandate for all its contracts with you). The named account is your reference for it (`to_ref`). After the transfer only the new holder's consent counts. The accept emits `contract.transferred`.

```sh
curl -X POST "$DODONA_URL/v1/contracts/ct_1a36c9d349cad623/transfer" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: transfer-ct_1a36" \
  -d '{ "to_ref": "acct_8d2e41c07b9a5f163e20", "price_micro": 2000000000 }'
curl -X POST -H "Authorization: Bearer $DODONA_API_KEY" -H "Idempotency-Key: accept-tr_5d0c" "$DODONA_URL/v1/transfers/tr_5d0c8e2b1a7f4c96/accept"
```

```json
{ "object": "transfer", "id": "tr_5d0c8e2b1a7f4c96", "contract_id": "ct_1a36c9d349cad623", "from_holder_ref": "acct_3f9c0a1b2d4e5f607182", "to_ref": "acct_8d2e41c07b9a5f163e20",
  "price_micro": 2000000000, "status": "accepted", "accepted_at": "2026-10-24T09:00:00.000Z", "created_at": "2026-10-24T08:00:00.000Z",
  "seller_receives_micro": 1900000000, "platform_fee_micro": 100000000, "contract": { "object": "contract", "holder_ref": "acct_8d2e41c07b9a5f163e20", "...": "..." } }
```

### POST /v1/contracts/{id}/delivery

`{ "status": "started" }` confirms access from the window start (`delivery.started`). `{ "status": "failed", "reason": "…" }` reports that you cannot provide the claimed GPUs (`delivery.failed`). After a failure the buyer gets a pro rata fee refund and make-whole at settlement, both netted against what you would otherwise receive.

```sh
curl -X POST "$DODONA_URL/v1/contracts/ct_1a36c9d349cad623/delivery" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: start-ct_1a36" \
  -d '{ "status": "started" }'
```

### POST /v1/usage

Hourly availability records, 1 to 200 per call. Each is `{ contract_id, hour_start, available_gpu_hours }`, the claimed GPU-hours you made available that hour, used or not. A record is upserted per contract and hour, so sending the same value again changes nothing. If one record is refused, none of the call is written and `param` names it, such as `records[1]`. The holder may dispute a record within the dispute window. Emits `usage.recorded`.

```sh
curl -X POST "$DODONA_URL/v1/usage" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: usage-2026-11-07T21" \
  -d '{ "records": [ { "contract_id": "ct_1a36c9d349cad623", "hour_start": "2026-11-07T21:00:00Z", "available_gpu_hours": 8 } ] }'
```

```json
{ "object": "list", "has_more": false, "data": [ { "object": "usage_record", "contract_id": "ct_1a36c9d349cad623", "hour_start": "2026-11-07T21:00:00.000Z", "available_gpu_hours": 8, "disputed": false, "created_at": "2026-11-07T21:00:00.000Z", "updated_at": "2026-11-07T21:00:00.000Z" } ] }
```

### GET /v1/exposure

Per UTC day: reservable and reserved GPUs, claimed GPUs, capped notional (GPUs times hours that day times the cap rate), fixed-price notional, and the money held and released for your contracts, spread over their window days by hours. `from` is today by default, `to` 31 days in, at most 400 days. Optional `gpu_model` and `region`.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/exposure?from=2026-11-07&to=2026-11-08"
```

```json
{ "object": "list", "has_more": false, "data": [
  { "object": "exposure_day", "day": "2026-11-07", "reservable_gpus": 64, "reserved_gpus": 8, "claimed_gpus": 8, "capped_notional_micro": 84000000, "fixed_notional_micro": 0, "fee_held_micro": 4925823, "fee_released_micro": 0 },
  { "object": "exposure_day", "day": "2026-11-08", "reservable_gpus": 64, "reserved_gpus": 8, "claimed_gpus": 8, "capped_notional_micro": 672000000, "fixed_notional_micro": 0, "fee_held_micro": 39406584, "fee_released_micro": 0 } ] }
```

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

Adds an endpoint. The answer carries the signing secret (`whsec_…`) once. A supplier can have five endpoints. A shared sample supplier, whose one-click login every visitor uses, cannot add any (403 `SAMPLE_SUPPLIER_NO_WEBHOOKS`). Sign up for a provider account of your own.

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

Publishing a rate and setting capacity emit nothing. The event types are listed under Webhooks.

## Webhooks

Each event is POSTed to every enabled endpoint of your neocloud as JSON, the same object `GET /v1/events` returns. Headers:

- `Dodona-Event-Id`: the event id. It stays the same across retries, so use it to drop duplicates.
- `Dodona-Signature`: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">` under your endpoint's secret.

Answer with any 2xx within 10 seconds. The answer body is ignored and redirects are not followed. Anything else is retried after 1 minute, then 2, 4, 8 and so on, at most 6 hours apart, for 24 hours from the event, after which the delivery is given up (the event stays in `GET /v1/events`). Every attempt re-checks the endpoint address.

On a long-running server a timer sends deliveries every 30 seconds. On the serverless deploy there is no timer, so your pending deliveries are sent after each of your own API calls, and a call waits at most two seconds on them. Deliveries to one endpoint go in order, and a few endpoints are served at once, so a slow endpoint delays only its own events. Delivered and given-up deliveries, and their events once nothing is pending, are removed after 30 days (`WEBHOOK_RETENTION_DAYS`), so `GET /v1/events` replays the last 30 days.

### Event types

Every event has the same envelope, `{ "object": "event", "id", "type", "created_at", "data" }`. Contract events carry the public contract object in `data.contract`, the same object `GET /v1/contracts/{id}` answers with at that moment. Accounts appear only as your references. The samples below show `data` and shorten `contract`.

| Type | When | `data` |
| --- | --- | --- |
| `quote.created` | `POST /v1/quotes` | the quote's id, kind, GPU, region, GPUs, window, fee and expiry |
| `contract.booked` | a booking, through the API or the hosted booking page | `contract` |
| `contract.claimed` | a claim | `contract` |
| `contract.cancelled` | a cancellation, or a fixed-price buyer default | `contract`, `refund_micro` or `reason` |
| `contract.lapsed` | the claim-by time passes with no claim | `contract` |
| `contract.transferred` | the named account accepts a transfer | `contract`, `transfer_id`, `from_holder_ref` |
| `delivery.started` | you confirm access | `contract` |
| `delivery.failed` | you report a failure, or availability falls below the minimum | `contract`, `reason` |
| `usage.recorded` | an hourly record, or a resolved dispute | `contract`, `usage` |
| `contract.settled` | settlement after the window and the dispute window | `contract`, `statement` |
| `payout.released` | money released to you at a lapse, cancellation, settlement or deposit forfeit | `contract`, `payout` |

```json
{ "object": "event", "id": "evt_599ee60a89b4968239ac0ef8", "type": "quote.created", "created_at": "2026-10-23T12:00:00.000Z",
  "data": { "quote_id": "q_e67a8d419c0eed43", "kind": "cap", "gpu_model": "H100", "region": "US East", "gpus": 8, "window_start": "2026-11-07T21:00:00.000Z", "window_end": "2026-11-14T21:00:00.000Z", "fee_total_micro": 350280746, "expires_at": "2026-10-23T12:15:00.000Z" } }
```

```json
{ "object": "event", "id": "evt_a00ff82f1810092d5cd593c1", "type": "contract.booked", "created_at": "2026-10-23T12:00:00.000Z",
  "data": { "contract": { "object": "contract", "id": "ct_1a36c9d349cad623", "kind": "cap", "status": "booked", "supplier_id": "nc_alpha",
    "buyer_ref": "acct_3f9c0a1b2d4e5f607182", "holder_ref": "acct_3f9c0a1b2d4e5f607182", "delivery_spec": { "gpu_model": "H100", "gpus": 8, "...": "..." },
    "window_start": "2026-11-07T21:00:00.000Z", "window_end": "2026-11-14T21:00:00.000Z", "claim_by": "2026-11-04T21:00:00.000Z", "cap_rate_micro": 3500000,
    "fee_total_micro": 350280746, "platform_fee_micro": 52542112, "supplier_fee_micro": 297738634,
    "escrow": { "advance_fraction": 0.25, "held_micro": 275846087, "advanced_micro": 74434659, "released_micro": 0, "refunded_micro": 0 }, "...": "..." } } }
```

```json
{ "type": "contract.claimed", "data": { "contract": { "id": "ct_1a36c9d349cad623", "status": "claimed", "claimed_gpus": 8, "...": "..." } } }
{ "type": "contract.cancelled", "data": { "contract": { "id": "ct_1a36c9d349cad623", "status": "cancelled", "...": "..." }, "refund_micro": 0 } }
{ "type": "contract.lapsed", "data": { "contract": { "id": "ct_1a36c9d349cad623", "status": "lapsed", "...": "..." } } }
{ "type": "contract.transferred", "data": { "contract": { "id": "ct_1a36c9d349cad623", "holder_ref": "acct_8d2e41c07b9a5f163e20", "...": "..." }, "transfer_id": "tr_5d0c8e2b1a7f4c96", "from_holder_ref": "acct_3f9c0a1b2d4e5f607182" } }
{ "type": "delivery.started", "data": { "contract": { "id": "ct_1a36c9d349cad623", "status": "delivering", "...": "..." } } }
{ "type": "delivery.failed", "data": { "contract": { "id": "ct_1a36c9d349cad623", "status": "delivery_failed", "...": "..." }, "reason": "rack power loss" } }
{ "type": "usage.recorded", "data": { "contract": { "id": "ct_1a36c9d349cad623", "...": "..." }, "usage": { "contract_id": "ct_1a36c9d349cad623", "hour_start": "2026-11-07T21:00:00.000Z", "available_gpu_hours": 8, "disputed": false, "created_at": "2026-11-07T21:00:00.000Z", "updated_at": "2026-11-07T21:00:00.000Z" } } }
{ "type": "contract.settled", "data": { "contract": { "id": "ct_1a36c9d349cad623", "status": "settled", "...": "..." }, "statement": { "failed": false, "billed_micro": 3745728000, "claimed_gpu_hours": 1344, "delivered_gpu_hours": 1344, "undelivered_gpu_hours": 0, "fee_refund_micro": 0, "make_whole_micro": 0, "retained_fee_micro": 350280746, "platform_fee_micro": 52542112, "supplier_fee_micro": 297738634, "compute_platform_micro": 37457280, "compute_supplier_micro": 3708270720, "supplier_paid_micro": 3931574695, "receivable_micro": 0 } } }
{ "type": "payout.released", "data": { "contract": { "id": "ct_1a36c9d349cad623", "...": "..." }, "payout": { "amount_micro": 3931574695, "reason": "settled" } } }
```

The settled and payout figures above are illustrative. The other samples come from a test-mode run.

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

`lib/provider-api/webhooks.mjs` exports the same check as `verifySignature(header, body, secret, { nowMs })`; it also accepts several `v1` values while you rotate secrets. `docs/examples/webhook-receiver.mjs` is a sample receiver with no dependencies that you can copy. It verifies each delivery, answers 200 only to a verified one and acts on each event id once.

## Idempotency of contract calls

Each state-changing contract call needs an `Idempotency-Key`. A retry with the same key returns the first answer. The key also reaches the contract service, so a transition is applied once even if two different keys ask for it (booking the same quote twice returns the same contract, and a second claim returns the first result).

## The Lock this rate widget

`widget/lock-rate.js` puts a Lock this rate button on your own pages. It takes a publishable test key and a SKU, prices three caps (your posted rate, plus 10% and plus 20%) in one call to `POST /v1/quotes/presets` and shows the fee and how it splits. The buyer continues on the hosted booking page at `/book`, signs in to Dodona and books, and you receive `contract.booked`.

```html
<script src="https://DODONA_HOST/widget/lock-rate.js" async
  data-key="pk_test_…" data-gpu-model="H100" data-region="US East" data-gpus="64"
  data-window-start="2027-01-04T21:00:00Z" data-window-end="2027-01-11T21:00:00Z"></script>
```

Optional are `data-claim-by` and `data-target` (a CSS selector to render into). The widget adds one global, `DodonaLockRate`, renders into a closed shadow root with its own stylesheet and sets all text as text. Only the quote routes answer cross-origin requests, with `Access-Control-Allow-Origin: *` and no credentials, and only for publishable keys. A secret key sent from a web page is refused with `SECRET_KEY_IN_BROWSER`. The hosted booking page cannot be framed. Each opening of the panel makes one call on your key, which counts toward its rate limit.

## Buyer consent

A supplier key never acts for a buyer by default. The buyer books for themselves on the hosted booking page, signed in to Dodona. There they may tick, unticked by default, to let you claim, cancel or offer a transfer of that one contract for them. Separately, they may let you do that for all their contracts with you, which also lets you book new contracts for them through `POST /v1/contracts`. This consent is a mandate. The buyer can revoke it at any time from their account, and a revoked mandate stops the next call.

| Call | Needs |
| --- | --- |
| `POST /v1/contracts` | the buyer's mandate for all their contracts with you |
| `/claim`, `/cancel`, `/transfer` | the current holder's mandate for this contract or for all |
| `POST /v1/transfers/{id}/accept` | the named account's mandate for all their contracts with you |
| delivery, usage, exposure, rates, capacity, quotes | nothing from the buyer |

Without it the answer is 403 `BUYER_CONSENT_REQUIRED`. Buyers and holders appear only as your references (`acct_…`). You learn a reference from a contract or an event, and it means nothing to another supplier.

A shared sample supplier's rate takes effect now. A post dated more than five minutes ahead is refused, so no visitor can make its quotes go stale for everyone.

## Fee plans

A supplier's fee plan is `take_rate` (the default, 15% of the fee you keep) or `bps_notional` (a basis-point fee on the cap notional at booking, instead of the 15%). Only a Dodona admin sets it, with `POST /api/admin/fee-plans/{supplier_id}` and `{ "plan": "bps_notional", "bps": 50 }`. There is no supplier endpoint for it. A booking keeps the plan in force when it was booked.
