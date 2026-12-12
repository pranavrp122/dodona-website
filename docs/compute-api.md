# Compute API (v1)

The compute API lets a company drive its GPU leases from its own systems. It can list GPU types, read leases, and start or stop a machine. Buying hours still happens in the dashboard, because the payment rules are being designed separately.

The lease endpoints live in `lib/compute/api.mjs`. They share one `/v1` dispatcher, key module, error shape and idempotency store with the supplier endpoints (`lib/api/`, documented in `docs/provider-api.md`). The OpenAPI 3.1 document is served at `/v1/openapi.json` and is built from the same route table, so it matches what the server serves.

The examples below use two shell variables. `DODONA_URL` is the site origin, such as the address of your Dodona console. `DODONA_API_KEY` is your key.

## Authentication

Create an API key on the Compute page of the console, under "API keys". The key starts with `sk_test_` and is shown once. Only a SHA-256 hash of it is stored, so a lost key cannot be recovered. Revoke it and make a new one instead. An account can have five active keys. A key keeps working after you sign out of the console and after a password change. It stops only when you revoke it, so revoke a key you think has leaked.

Live keys (`sk_live_`) cannot be issued while the platform runs on sample data; asking for one is refused with `LIVE_KEYS_UNAVAILABLE`.

Send the key as a bearer token on every call.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/account"
```

Only the bearer key authenticates `/v1`. A signed-in browser session does not, and no CORS headers are sent, so the API is meant for servers, not web pages. Keep the key on your servers.

An API key is not the same as the SSH key on the Compute page. The SSH key only opens a running machine.

## Endpoints

All answers are JSON in snake_case. Every answer carries a `Request-Id` header. Lease ids are the lease references shown in the dashboard, such as `CMP-KMRTQX`.

### GET /v1/account

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/account"
```

```json
{ "object": "account", "company": "Sample Labs", "supplier_id": null, "key": { "name": "Build server", "kind": "secret", "mode": "test", "prefix": "sk_test_7Hq2X", "last4": "k9Pz" } }
```

### GET /v1/gpu_types

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/gpu_types"
```

```json
{ "object": "list", "data": [ { "object": "gpu_type", "id": "rtx5090-32", "label": "RTX 5090, 32 GB", "gpu_model": "RTX 5090", "vram_gb": 32, "gpu_count": 1, "hourly_price": 0.89, "available": 1 } ] }
```

`available` is how many machines of the type can start right now.

### GET /v1/leases

Your leases, newest first. `limit` is 1 to 100 (20 by default). To get the next page, pass the id of the last lease you received as `starting_after`.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/leases?limit=2"
```

```json
{ "object": "list", "data": [ { "object": "lease", "id": "CMP-KMRTQX", "...": "..." } ], "has_more": true }
```

### GET /v1/leases/{id}

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/leases/CMP-KMRTQX"
```

```json
{
  "object": "lease", "id": "CMP-KMRTQX", "gpu_type": "rtx5090-32", "status": "running", "hours": 2,
  "seconds_purchased": 7200, "seconds_used": 900, "seconds_left": 6300,
  "ssh": { "host": "ssh.example.com", "port": 22, "user": "0f1e2d3c4b5a69788796a5b4c3d2e1f0", "command": "ssh 0f1e2d3c4b5a69788796a5b4c3d2e1f0@ssh.example.com" },
  "created_at": "2026-12-12T09:00:00.000Z", "ended_at": null
}
```

`status` is one of `ready`, `starting`, `running`, `stopped`, `expired` or `failed`. `ssh` is filled in only while the lease is running. Time counts only while it runs.

### POST /v1/leases/{id}/start

Starts a machine with the time left on the lease. It needs a saved SSH key and a free machine of the lease's type. The answer is the lease, usually `running` or `starting`. A lease can stay `starting` for a while when the pool has not yet confirmed the machine. Read it again to see where it ended up.

```sh
curl -X POST -H "Authorization: Bearer $DODONA_API_KEY" -H "Idempotency-Key: start-CMP-KMRTQX-1" "$DODONA_URL/v1/leases/CMP-KMRTQX/start"
```

### POST /v1/leases/{id}/stop

Stops the machine early. The unused time stays on the lease, and you can start it again later. The answer is the lease.

```sh
curl -X POST -H "Authorization: Bearer $DODONA_API_KEY" -H "Idempotency-Key: stop-CMP-KMRTQX-1" "$DODONA_URL/v1/leases/CMP-KMRTQX/stop"
```

### GET /v1/openapi.json

The OpenAPI document. It needs no key.

## Errors

Errors share one shape. `code` is UPPER_SNAKE, `param` names the field the error concerns or is null, and the `Request-Id` header identifies the call.

```json
{ "error": { "code": "INVALID_STATE", "message": "This lease is running, so it cannot be started.", "param": null } }
```

| Status | Codes | When |
| --- | --- | --- |
| 400 | `INVALID_REQUEST`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_IDEMPOTENCY_KEY`, `INVALID_JSON` | Bad input, such as `limit` or `starting_after`, or a POST without an Idempotency-Key |
| 401 | `MISSING_API_KEY`, `INVALID_API_KEY` | No key, a malformed header, an unknown key or a revoked key |
| 403 | `ACCOUNT_NOT_ALLOWED`, `PUBLISHABLE_KEY_NOT_ALLOWED` | The key cannot call this endpoint |
| 403 | `INVITE_ONLY` | Starting needs an invitation for this account while payments are being set up |
| 404 | `RESOURCE_MISSING` | No such lease or endpoint on this account |
| 405 | `METHOD_NOT_ALLOWED` | The path exists with another method, see `Allow` |
| 409 | `INVALID_STATE`, `SSH_KEY_MISSING`, `IDEMPOTENCY_CONFLICT` | Wrong state for the action, no SSH key saved, or an Idempotency-Key reused or still running |
| 429 | `RATE_LIMITED` | Too many requests. Wait for `Retry-After` seconds. |
| 503 | `POOL_UNAVAILABLE` | No machine of that type is free, or the pool cannot be reached |

Quote the `Request-Id` when you ask for help with a call.

## Idempotency

Every `POST` needs an `Idempotency-Key` header of up to 255 printable characters; without one the call is refused with `IDEMPOTENCY_KEY_REQUIRED` and nothing happens. Send a new value for each action you mean, and the same value when you retry it.

- A retry with the same key, method and path returns the first answer, with `Idempotent-Replayed: true`, and does nothing again. That holds for error answers too.
- The same key on a different method or path returns 409 `IDEMPOTENCY_CONFLICT`.
- While the first call is still running, a duplicate also gets 409 `IDEMPOTENCY_CONFLICT`. Retry it a moment later. If the first call never got an answer (for example the server restarted mid-call), a retry after five minutes takes the key over and runs.
- Answers are kept for 24 hours. A 5xx answer is not kept, so you can retry it with the same key.

## Limits

- 120 requests a minute for each key.
- 30 starts and 30 stops every ten minutes for each key, the same limits as the dashboard.
- Going over returns 429 with a `Retry-After` header.

## Pricing

The buyer pays one price for a lease: the compute and a card processing line (still a placeholder). Dodona's share is 1% of the compute (`delivered_fee_rate`), taken from what the provider receives, not added to the buyer's total.

## Not there yet

- Buying hours (use the dashboard).
- Webhooks for buyers. Poll `GET /v1/leases/{id}` for status for now; supplier webhooks are in `docs/provider-api.md`.
- Client libraries.
