# Compute pool

The compute pool lets a buyer rent GPU time from one shared inventory and reach it from the Compute page of the console (`/compute`). The buyer sees GPU classes, prices and how many are free. They never see which provider, machine or backend serves them.

## How it works

1. An operator defines GPU classes in the admin console (Admin, then Compute). Each class has a label, the GPU model, memory, GPU count, a price per hour, a number of slots and a backend-neutral `resources` object.
2. The buyer saves one SSH public key. Only single-line `ssh-ed25519`, `ssh-rsa` (2048 bits or more) and `ecdsa-sha2-nistp256/384/521` keys are accepted. The comment is dropped and a SHA-256 fingerprint is shown. Key text is stored as data and never passed to a shell.
3. The buyer buys a whole number of hours (1 to 72) in a class. The quote and the card check happen on the server, and the lease is stored as `ready`.
4. Start claims a free slot and fixes the run reference in the same database transaction, before the backend is asked for anything. The reference is the lease reference in lowercase plus the start number, for example `cmp-kmrtqx-1`. Then the backend is asked for a run with the time left on the lease. The lease shows `starting`, then `running` with an `ssh` command once the backend reports the run is up.
5. Time counts only while the lease is `running`, using real wall-clock time and never the per-account demo clock. Stop ends the run early and keeps the unused time. Start can be pressed again later. A `starting` lease can be stopped too.
6. When the purchased time is used up, the run is stopped through the backend and the lease becomes `expired`.
7. If the backend clearly refuses a start (an HTTP 4xx other than 408 or 429), the lease shows `failed` at once. Any other launch error means the outcome is unknown. The lease stays `starting` with its run reference, and reconcile settles it. A run that turns up carries on, a run that is not there or has stopped makes the lease `failed`, and after 15 minutes with no answer the run is stopped by name and the lease shows `failed`. No time is charged for a start that never ran, and the buyer can start again.

Lease states are `ready`, `starting`, `running`, `stopped`, `expired` and `failed`. A lease belongs to one account, and every buyer lookup filters by that account.

### Which backend a lease runs on

The server keeps two backends. `main` is the one `COMPUTE_BACKEND` configures. `sample` is always in memory. Seeded sample accounts (the shared one-click consoles, which have a `seed_key`) always use `sample`, whatever is configured, so a shared account can never reach real machines. Every other account uses `main`. One function, `nameFor(account)` in the backend set, makes that choice for the dashboard, `/v1` and reconcile alike.

A lease records the backend name it was bought and started on in an internal `backend` column. From then on it is checked, stopped and expired on that backend, even if the account changes later. Buyers never see the column.

### Invite-only access to a real backend

While payment is the test card, a real backend must not hand out machines to anyone who signs up. When `main` is not the in-memory backend, buying and starting need the account's `compute_access` flag, which is off by default. Without it the dashboard and `/v1` both answer 403 with the code `invite_only`, and the Compute page shows a short notice instead of the buy form. An admin turns the flag on or off for an account by email in the admin console (Admin, then Compute, then Compute access), or with `POST /api/admin/compute/access` and `{ email, enabled }`. With the in-memory backend nothing is gated.

### Stops that are still owed

If a stop call fails, the lease still ends. A buyer stop shows `stopped`, and a lease out of time shows `expired`. The run reference is kept and an internal `stop_pending` flag is set. While a stop is owed, the lease holds its slot so two buyers can never share a machine, and it cannot be started again. Reconcile retries the stop on every pass until it succeeds or the backend says the run is gone. The admin console marks such leases "Stop owed".

### Keeping leases in step with the backend

`reconcileAll` checks every live lease and every owed stop against the lease's own backend. On a long-running server a timer runs it every 30 seconds. It starts with the server when the configured backend is not the in-memory one, and otherwise on the first compute request. On Vercel there is no timer. Instead, each buyer's leases are checked whenever they open their compute list or read leases through `/v1`, and the admin view checks all leases when it loads.

## The backend interface

`lib/compute/backend.mjs` picks an implementation. Each one answers four calls with plain objects.

| Call | Returns |
| --- | --- |
| `launch({ runRef, leaseRef, attempt, gpuClass, sshPublicKey, maxSeconds })` | `{ runRef }`. The backend must use the `runRef` it is given as its run name. A thrown error with `definite: true` is a clear refusal. Any other error leaves the outcome unknown. |
| `status(runRef)` | `{ state, ssh, detail }`, where state is `starting`, `running`, `stopped` or `failed` and ssh is `{ host, port, user }` or null. A run the backend does not know reads as `stopped`. |
| `stop(runRef)` | `{ ok }`. Stopping a run that no longer exists counts as success. |
| `health()` | `{ ok, kind }` |

There are two implementations.

- `simulated` (`lib/compute/simulated.mjs`) is in memory and used for tests and the sample consoles. A run reports `running` on its first status check, gets a random 32-character hex SSH user like dstack's upstream id, and stops itself after its maximum duration.
- `dstack` (`lib/compute/dstack.mjs`) talks to a dstack server over its HTTP API. Its request and response shapes were read from dstack's docs and source. The automated tests use a local stand-in server in `tests/compute-dstack.test.mjs`. Health, submit, status, stop and the answers for a missing run were also run by hand against a real dstack 0.22.11 server with no machines attached, and all matched. A run that reaches `running`, and the SSH proxy details that come with it, have not been seen against a real server yet. That needs a machine in a fleet and the proxy deployed.

Companies can also drive their leases from their own systems through the developer API, described in `docs/compute-api.md`.

A cloud account such as Google Cloud can be added behind the same four calls, either through dstack's own cloud backends or as a third implementation.

## Environment variables

Names only. Set them in the server's environment, never in code.

| Name | What it does |
| --- | --- |
| `COMPUTE_BACKEND` | `simulated` (the default) or `dstack`. |
| `DSTACK_URL` | Base URL of the dstack server, http or https. |
| `DSTACK_TOKEN` | dstack user token, sent as a bearer token. It never appears in errors or buyer responses. |
| `DSTACK_PROJECT` | dstack project that runs are submitted to. |
| `COMPUTE_SSH_HOST` | Optional. Public hostname buyers connect to. For `dstack` it overrides the proxy hostname dstack reports. The in-memory backend shows it too when set. |
| `COMPUTE_SSH_PORT` | Optional. Port that goes with it. For `dstack` it overrides the proxy port dstack reports. |
| `COMPUTE_PROCESSING_RATE` | Card processing share used in the placeholder fee, 0.029 when not set. |
| `COMPUTE_PROCESSING_FIXED` | Fixed card processing amount in USD, 0.30 when not set. |
| `VERCEL` | Set by Vercel itself. When present, the reconcile timer stays off. |

## Fees and payment (placeholders)

All fee rules live in `lib/compute/fees.mjs`. `quoteLease({ hourlyPrice, hours })` returns the compute total, a processing fee grossed up so the processor's cut leaves the compute total intact, and the buyer's total (compute plus processing). Following decision D6, Dodona's share is not added on top: `platformFee` is `delivered_fee_rate` (1%, from `lib/booking/config.mjs`) of the compute total, taken from the supplier side, with `supplierProceeds` the rest. It is stored on the lease row as `platform_fee` and shown in the admin lease table. The processing line is still a placeholder.

Taking payment goes through one function, `chargeLease` in `lib/compute/payment.mjs`. Today it runs the existing test-card check and keeps only the card brand and last four digits. A Stripe test-mode charge can replace it without touching the lease code.

## Adding a GPU class

Use the admin API (or extend the admin page) with `POST /api/admin/compute/classes`. A new key needs every field.

```json
{
  "key": "h100-80",
  "label": "H100, 80 GB",
  "gpuModel": "H100",
  "vramGb": 80,
  "gpuCount": 1,
  "hourlyPrice": 2.40,
  "slots": 2,
  "resources": { "gpu": { "name": ["H100"], "count": 1 } }
}
```

Posting an existing key changes only the fields sent, for example `{ "key": "h100-80", "slots": 4 }` or `{ "key": "h100-80", "enabled": false }`. A class that is off sale leaves the pool but keeps its leases. `slots` is how many leases of the class may run at once across the whole pool. Set it to the number of machines that can serve the class. `resources` is passed to the backend unchanged. For dstack it is the `resources` block of a run configuration.

The sample data seeds one class, `rtx5090-32`, once per database.

## How the dstack adapter maps a lease to a run

- **Run name.** The run reference the lease code fixed and stored before the call, which is the lease reference in lowercase followed by the start number, for example `cmp-kmrtqx-1` and then `cmp-kmrtqx-2` after a stop and a new start. The adapter uses the name it is given. It carries no account, provider or machine identifier.
- **Submit.** `POST {DSTACK_URL}/api/project/{DSTACK_PROJECT}/runs/apply` with `{ plan: { run_spec: { run_name, configuration, ssh_key_pub } }, force: false }`. The configuration is a `task` with `commands: ["sleep infinity"]`, the class's `resources`, and `max_duration` set to the seconds left on the lease (for example `"5400s"`). `privileged` is never set. `ssh_key_pub` is the buyer's saved public key.
- **Unclear submits.** If the apply call times out, cannot be reached, answers with something unreadable, or answers 5xx, 408 or 429, dstack may still have accepted the run. The adapter sends a best-effort `runs/stop` with `{ runs_names: [run name], abort: true }`, ignores any error from it, and reports the original failure as an unknown outcome, so the lease stays `starting` for reconcile to settle. Any other 4xx is a clear refusal and the lease fails at once.
- **Status.** `POST .../runs/get` with `{ run_name }`. The lease follows the run status, not the job status. `pending`, `submitted` and `provisioning` read as `starting`. `running` reads as `running`. `terminating`, `terminated` and `done` read as `stopped`, and `failed` reads as `failed`. A missing run reads as `stopped`. dstack answers a missing resource with HTTP 400 and `{ detail: [{ msg, code: "resource_not_exists" }] }` (`ResourceNotExistsError` in its source). The adapter reads only the `code` from that body and never passes the body on. A 404 is treated the same way.
- **Stop.** `POST .../runs/stop` with `{ runs_names: [run name], abort: false }`. Stopping a run dstack no longer has counts as success.
- **Health.** `POST {DSTACK_URL}/api/server/get_info`.
- **SSH.** The connection details come from the first job's `job_connection_info` in the `runs/get` answer. The user is `sshproxy_upstream_id`, the job's id as 32 lowercase hex characters, and dstack's SSH proxy routes by it and accepts the run's `ssh_key_pub`. The host and port are `sshproxy_hostname` and `sshproxy_port`, unless `COMPUTE_SSH_HOST` and `COMPUTE_SSH_PORT` are set. Each value is checked before a buyer sees it (hex-only user, a plain hostname, a port from 1 to 65535). If a run is running but these details are missing or fail the check, the lease stays `starting` so no broken command is shown. This was read from dstack's source and has not been run against a live dstack server.
- **Errors.** Every request has a 10 second timeout. Failures become a `ComputeBackendError` with a short message that never includes the token, the upstream body or the server URL. The buyer sees only that the pool could not do that right now.
