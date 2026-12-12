# Provider quickstart

This takes a neocloud from no integration to a booked contract with usage posted, in test mode. Each step is one command. `tests/provider-quickstart.test.mjs` runs these exact commands, in order, against a local server, so they stay correct.

You need two keys from the provider console, under Integration, API keys. One is a secret key (`sk_test_…`) for your server and one is a publishable key (`pk_test_…`) for the widget. Set them, and the site origin, in your shell.

```sh
export DODONA_URL="https://dodona.example"
export DODONA_API_KEY="sk_test_…"
export DODONA_PUBLISHABLE_KEY="pk_test_…"
```

Money is integer micro-dollars, so $3.19 is `3190000`. Times are UTC. The full reference is `docs/provider-api.md`, and `/v1/openapi.json` describes every endpoint.

## 1. Publish your rate

Post your on-demand rate for a GPU model and region. Each hour of a cap is billed at the lower of the cap and the rate you have posted for that hour, so post it whenever it changes and at least once a day. A quote on a rate older than 24 hours is refused with `RATE_STALE`.

```sh
curl -X PUT "$DODONA_URL/v1/rates" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" \
  -d '{ "gpu_model": "H100", "region": "US East", "rate_micro": 3190000 }'
```

## 2. Set your capacity

Say how many GPUs you can reserve on each day. A booking reserves every day of its window or none of them.

```sh
curl -X PUT "$DODONA_URL/v1/capacity" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" \
  -d '{ "gpu_model": "H100", "region": "US East", "days": [ { "day": "2027-01-04", "reservable": 64 }, { "day": "2027-01-05", "reservable": 64 }, { "day": "2027-01-06", "reservable": 64 }, { "day": "2027-01-07", "reservable": 64 }, { "day": "2027-01-08", "reservable": 64 }, { "day": "2027-01-09", "reservable": 64 }, { "day": "2027-01-10", "reservable": 64 }, { "day": "2027-01-11", "reservable": 64 } ] }'
```

## 3. Receive webhooks

Register the address your receiver listens on as `WEBHOOK_URL`. In production it must be `https` on the public internet. The answer shows the signing secret once.

```sh
curl -X POST "$DODONA_URL/v1/webhook_endpoints" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: quickstart-hook" \
  -d "{ \"url\": \"$WEBHOOK_URL\" }"
```

Start the sample receiver with that secret. It checks every signature and prints each event it accepts.

```sh
DODONA_WEBHOOK_SECRET="whsec_…" PORT=4242 node docs/examples/webhook-receiver.mjs
```

## 4. Embed the widget

Put the Lock this rate button on your pricing page with your publishable key and the GPUs on offer. A visitor picks a cap, sees the fee and how it splits, and continues to Dodona to book.

```html
<script src="https://dodona.example/widget/lock-rate.js" async
  data-key="pk_test_…" data-gpu-model="H100" data-region="US East" data-gpus="64"
  data-window-start="2027-01-04T21:00:00Z" data-window-end="2027-01-11T21:00:00Z"></script>
```

Behind the button the widget prices caps with your publishable key. This is the same call. Keep the `id` of the answer as `QUOTE_ID`.

```sh
curl -X POST "$DODONA_URL/v1/quotes" \
  -H "Authorization: Bearer $DODONA_PUBLISHABLE_KEY" -H "Content-Type: application/json" \
  -d '{ "kind": "cap", "gpu_model": "H100", "region": "US East", "gpus": 64, "window_start": "2027-01-04T21:00:00Z", "window_end": "2027-01-11T21:00:00Z" }'
```

When a buyer books on the hosted page, your receiver gets `contract.booked`. To try the flow from your server instead, book the quote for a test buyer account, `BUYER_ACCOUNT_ID`, within 15 minutes of the quote. Keep the `id` of the answer as `CONTRACT_ID`.

```sh
curl -X POST "$DODONA_URL/v1/contracts" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: quickstart-book" \
  -d "{ \"quote_id\": \"$QUOTE_ID\", \"buyer_account_id\": \"$BUYER_ACCOUNT_ID\" }"
```

## 5. Deliver and post usage

The holder claims the GPUs by the claim-by time. In test mode you can claim on their behalf.

```sh
curl -X POST "$DODONA_URL/v1/contracts/$CONTRACT_ID/claim" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Idempotency-Key: quickstart-claim"
```

At the window start, confirm access.

```sh
curl -X POST "$DODONA_URL/v1/contracts/$CONTRACT_ID/delivery" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: quickstart-start" \
  -d '{ "status": "started" }'
```

Then post each hour's availability, the claimed GPU-hours you made available whether or not the buyer ran jobs.

```sh
curl -X POST "$DODONA_URL/v1/usage" \
  -H "Authorization: Bearer $DODONA_API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: quickstart-usage-1" \
  -d "{ \"records\": [ { \"contract_id\": \"$CONTRACT_ID\", \"hour_start\": \"2027-01-04T21:00:00Z\", \"available_gpu_hours\": 64 } ] }"
```

Check your exposure by day at any time.

```sh
curl -H "Authorization: Bearer $DODONA_API_KEY" "$DODONA_URL/v1/exposure?from=2027-01-04&to=2027-01-11"
```

The contract settles after the window ends and the dispute window closes. You then receive `contract.settled` and `payout.released`.
