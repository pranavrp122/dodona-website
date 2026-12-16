# Dodona pricing, model v1 (`capstrip-ou-jump-v1`)

This is how the demo prices a price cap on a block of GPU-hours. It replaces the v0 model described in `pricing-v0.md`. It is a demo method, not an offer or advice.

**Every parameter marked placeholder below is uncalibrated.** Until suppliers give real posted-rate and lapse histories, the fees it produces are illustrations, and the reservation charge, which is usually the larger part of the fee, rests on three placeholder numbers.

The code is pure: `lib/engine/capstrip.mjs` (the model, ported line for line from the reference implementation in the build spec), `lib/engine/engine.mjs` (inputs, guardrails, diagnostics), `lib/engine/normal.mjs` (double-precision normal CDF), `lib/money.mjs` (integer micro-dollars) and `lib/booking/config.mjs` (parameters). No I/O, no clock and no randomness, so a stored quote input always reproduces the same output.

## What the buyer gets

A cap reserves GPUs for a window. The holder claims them by `claim_by`, all of them or in whole claim increments. Every delivered hour of a claimed GPU is billed at the lower of the cap and the supplier's own posted on-demand rate for that hour. No third-party index is used. A supplier with no posted rate can sell a fixed-strike cap instead, where a claimed hour is billed at the cap.

## The two legs

The fee per GPU-hour is the sum of two costs to the supplier.

1. **Option leg.** The value of capping each hour's rate. The window is split into 24-hour buckets, and each bucket is a caplet: the expected value of `max(rate − cap, 0)` at that horizon. The rate's distribution is lognormal with mean-reverting volatility (`sigma`, `kappa`), so uncertainty grows with horizon but levels off, plus occasional jumps (`lam`, `mu_j`, `delta_j`) for repricing steps. The leg is the time-weighted sum of the caplets. There is no discounting and no averaging approximation.
2. **Reservation leg.** The cost of holding capacity for a buyer who may never claim it: `p_no_show × loss_max × exp(−lead_days / tau_days) × forward`. `lead_days` is the gap between `claim_by` and the window start. An earlier `claim_by` gives the supplier more notice to resell, so the fee is lower.

For a fixed-strike cap, the holder decides once at `claim_by`, so the option leg is one call on the window's average forward, and the chance of no claim rises to `1 − (1 − p_no_show) × p_itm`. That makes the reservation leg, and the fee, larger than for the same cap on a posted rate.

## Fee build

```
cost          = option_leg + reservation_leg
gross         = max(cost × (1 + supplier_markup) / (1 − take), min_fee)    per GPU-hour
fee_total     = gross × GPUs × window hours, rounded up to the micro-dollar
platform_fee  = take × fee_total, rounded half up
supplier_fee  = fee_total − platform_fee
```

The buyer pays one fee. Dodona's share (15%) comes out of it, and the supplier gets the remainder. Money is held as integer micro-dollars (1e-6 USD): fees round up, refunds round down, splits round half up with the supplier taking the remainder.

A supplier may set its own fee per GPU-hour. The quote then shows `fee_source: "supplier_override"`, charges that fee, and keeps the model's own figures in `model_fee`.

Fixed price has no fee: the rate is the window's average forward plus `forward_margin`, rounded up to the cent, and the buyer puts down `deposit_rate` of the contract value. A price floor is quoted as an indication only and can never be booked.

## Diagnostics on every cap quote

| Field | Meaning |
|---|---|
| `option_leg`, `reservation_leg`, `cost`, `gross` | The fee build above, per GPU-hour |
| `option_share` | Option leg as a share of cost |
| `break_even` | Cap plus fee: the posted rate above which the cap pays for itself |
| `intrinsic`, `in_the_money` | Time-weighted `max(forward − cap, 0)`; a cap below the forward is in the money |
| `implied_flat_vol` | The plain lognormal volatility at which caplets alone would equal the fee. A high figure means most of the fee is not option value. Null when none exists |
| `delta` | Change in the option leg per $1 parallel move of the forward |
| `vega` | Change in the option leg per 1.00 of `sigma` |
| `p_itm`, `p_unclaimed` | Fixed strike only: chance the cap is worth claiming, and chance it goes unclaimed |
| `model_id`, `params_version`, `fee_source`, `warnings` | What priced it and what to watch |

Warnings do not block a quote: `IN_THE_MONEY`, `PLACEHOLDER_PARAMS` (lists the uncalibrated parameters in use; a parameter with no recorded source counts as a placeholder) and `REFUND_NOT_PRICED` (the cancellation schedule refunds part of the fee, which the model does not price).

## Guardrails

A quote is rejected with HTTP 422 and one of these codes. Limits come from the parameters below, never from the engine.

| Code | When |
|---|---|
| `WINDOW_INVALID` | Start not before end, start in the past, window longer than `max_window_days`, or start more than `max_start_days_ahead` away |
| `CLAIM_BY_INVALID` | `claim_by` before the quote time, or less than `min_lead_hours` before the window start |
| `CAP_OUT_OF_RANGE` | Cap (or floor) outside `min_cap_ratio` to `max_cap_ratio` times the average forward |
| `CLAIM_QUANTITY_INVALID` | Booked GPUs not a multiple of the claim increment |
| `INPUT_INVALID` | A malformed input: missing or non-numeric field, unknown reference type, or a `futures_ratio` forward with no licensed feed |

The booking-time checks (`RATE_STALE`, `QUOTE_EXPIRED`, `REQUOTE_REQUIRED`, `CAPACITY_UNAVAILABLE`, `FLOOR_NOT_BOOKABLE`, and claims above the booked GPUs) need stored state and live outside the engine.

## Parameters

Defaults live in `lib/booking/config.mjs`, each with its source. **Placeholder means uncalibrated.** Site means the figure published on the site today. Only the feature flags can be overridden from the environment.

| Group | Parameter | Default | Source |
|---|---|---|---|
| Model | `sigma` | 0.50 | placeholder |
| | `kappa` | 1.0 | placeholder |
| | `lam` | 2.0 jumps a year | placeholder |
| | `mu_j` | 0.05 | placeholder |
| | `delta_j` | 0.10 | placeholder |
| Reservation | `p_no_show` | 0.25 | placeholder |
| | `loss_max` | 0.35 | placeholder |
| | `tau_days` | 5 | placeholder |
| Commercial | `supplier_markup` | 0.10 | placeholder |
| | `take` | 0.15 | site |
| | `delivered_fee_rate` | 0.01 | site |
| | `resale_fee_rate` | 0.05 | site |
| | `min_fee` | $0.005 per GPU-hour | placeholder |
| | `forward_margin` | 0.03 | placeholder |
| | `deposit_rate` | 0.10 | placeholder |
| Lifecycle | `advance_tiers` | 0.25 from 0 clean deliveries, 0.50 from 3, 0.75 from 10 | placeholder |
| | `cancellation_schedule` | all zeros, non-refundable | decision D4 |
| | `claim_increment_gpus` | GPUs per node, 1 for single-GPU SKUs | decision D3 |
| | `rate_cap_multiple` | 2.0 | placeholder |
| | `min_availability` | 0.99 | placeholder |
| | `dispute_window_hours` | 72 | placeholder |
| | `default_claim_lead_hours` | 24 (the site's current claim-by default) | placeholder |
| Limits | `quote_ttl_seconds` | 900 | site |
| | `max_rate_age_hours` | 24 | placeholder |
| | `requote_threshold` | 0.01 | placeholder |
| | `min_lead_hours` | 24 | placeholder |
| | `max_window_days` | 31 | site |
| | `max_start_days_ahead` | 120 | placeholder |
| | `min_cap_ratio`, `max_cap_ratio` | 0.5, 3.0 | placeholder |
| Flags | `INDEX_DISPLAY_LICENSED`, `FLOOR_BOOKABLE`, `RESALE_BOARD_ENABLED` | false | |
| | `ALLOW_INDIVIDUAL_BUYERS` | true | |
| | `FEE_PLAN` | `take_rate` | |

## Where quotes come from

Every quote on the site goes through one service, `lib/booking/quotes.mjs`: `GET /api/quote`, the offer board, orders from an offer or a custom request, and the MCP tools `quote_cap` and `quote_demo_reservation`. It reads the supplier's latest posted rate (refusing with `RATE_STALE` when it is more than `max_rate_age_hours` old), the supplier's manual forward curve if it has one (otherwise the forward is flat at the posted rate), and the parameter rows in effect, runs the engine, and stores the quote with its full input and output in the `quotes` table. A stored quote can be read back and replayed to a byte-identical result. A public quote with no named supplier uses the stand-in supplier for that GPU model and region. The console prices at each account's own clock; the public calculator, the API and agents price at real time.

When the pricing service does not answer, the home calculator prices in the browser with the same engine and the same input builder (`lib/booking/quote-terms.mjs`), on the stand-in's sample posted rate and the defaults below, and labels the result indicative. The standalone preview does the same offline.

## Checks

`tests/engine-golden.test.mjs` reproduces every reference vector (`tests/golden/capstrip-v1.json`) within 1e-9 per GPU-hour and 1 micro-dollar. `tests/engine-properties.test.mjs` checks the model's no-arbitrage properties over seeded random inputs, the guardrails, the warnings, replay, and that a 31-day quote prices in under 10 ms.
