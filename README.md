# Dodona · Milestone 1

A responsive landing page for proposed GPU rental-price protection, with a private Supabase-backed early-access waitlist and an MCP reservation demo. The original plain HTML/CSS/JavaScript approach is retained. A small Node server provides the same-origin API and MCP endpoint; there is no frontend framework, required build step, live pricing engine, or trading functionality.

The proposed product is **delivery-backed compute options**. A call holder can trade during its trading life when a counterparty is available, or choose to exercise by the deadline, pay the strike, and claim defined GPU-hours in the agreed usage window. Delivery means usable compute access. The intended backing is reserved capacity or binding provider commitments; actual supplier arrangements and delivery remedies are still in development. This milestone implements the landing page and waitlist only, not trading, exercise processing, or provisioning.

The public copy explains the product through compute-budget protection: secure a rental price, use it if costs rise, or rent elsewhere if a lower price is available. It uses an insurance analogy without presenting the agreement as an insurance policy. The secured price does not automatically fall with the market, and the upfront fee is non-refundable. Technical option mechanics remain the underlying proposed model.

The static example covers 100 H100 GPU-hours at a $3/GPU-hour secured price with a $20 upfront protection payment to the supplier. Using the compute costs an additional $300, or $320 including protection, excluding taxes or other charges. The $4/hour comparison saves $80 versus renting without protection; choosing an available $2/hour rental instead costs $220 including the original protection payment. Letting protection expire unused does not refund that payment.

Dodona takes 10% of what the buyer pays through it. That is 10% of each cap fee and, under the proposed model, 10% of the rental when the cap is used, plus a transaction fee on completed user-to-user resales. The rental commission is not wired into settlement or payouts. Supplier failure, protection-payment refunds, and capacity backing still require final funded arrangements and terms; the demo does not claim those arrangements exist.

Customers could list protection at their original purchase price or another asking price; completion depends on a willing buyer. The resale illustration shows a $20 sale less a 5% transaction fee, paying the seller $19. Buybacks require a supplier's committed funds before acceptance, and use current executable value rather than a fixed discount from original purchase price. The illustration shows a funded $20 purchase value less a total $1.50 deduction (7.5%), paying the customer $18.50 with no additional resale fee. The deduction covers processing and Dodona's service margin, including its risk allowance. These are explanatory examples, not a final fee schedule, guaranteed quote, or promise of profit. Selling transfers the remaining compute access under the original agreement's terms. The existing protection price, quantity, and usage window remain fixed.

All figures are illustrative; there is no current capacity offer, live price, real trading, resale, buyback, exercise processing, or provisioning implementation. The public site explains customer fees and payouts; business costs and margins are documented here rather than presented as customer promises.

The design follows the supplied Dodona HTML: cream, navy, lime, lavender, rounded term sheets, and purple cards. Bricolage Grotesque and Albert Sans are self-hosted with their OFL licenses in `assets/fonts/`, so no external font connection is needed.

The demo’s public identity is stored in `site.json`: **Dodona**, with **dodonamarkets@gmail.com** as its contact address. The owner’s current preference is to keep waitlist details until removal is requested. `/privacy` explains the short demo policy; no scheduled data expiry is enabled. `OPERATOR_NAME`, `CONTACT_EMAIL`, and optional `WAITLIST_RETENTION_DAYS` can override these settings later. No founder biographies or supplier agreements have been invented.

The signup form offers **Check again**, retries availability every 30 seconds while visible, and rechecks when connectivity or focus returns. Recovery preserves entered details. The illustration uses readable mobile cards, and hypothetical $4/$2 rental-price comparisons explain the exercise decision. A local social-sharing image is included; setting `APP_ORIGIN` supplies absolute sharing URLs and canonical links.

## Human and agent access

The landing page uses short descriptions, separate cost and payout examples, native FAQ controls, and a section menu that also works on mobile. Important product information is server-rendered, so readers and crawlers do not need JavaScript to read it. Keyboard navigation, visible focus, labels, and live form status remain supported. JavaScript powers the signup form and checkout calculator; agents can use the signup API directly.

### Browser checkout calculator

“How it works” includes a browser-only checkout calculator at `/#paper-order`. GPU tabs (H100, H200, B200, A100, RTX 5090) show today’s price and a sparkline, above a 90-day chart with today, high, low, and change tiles. Choose a quantity (1, 2, or 4 GPUs, or 1–16 nodes of 8), a region preference, a time zone (your own by default), and exact start and end dates and hours, or use the 1 day, 1 week, 2 weeks, and 1 month presets. The window is shown in local time and UTC. Starts must be at least 48 hours and at most 12 months away; the end must follow the start by at least 4 hours.

Lock fixes the price per GPU-hour; Cap pays the market price up to a cap. The quote shows GPU-hours, the price, the protection fee and its per-GPU-hour rate, the amount paid now (the fee alone, or nothing for a lock), compute if used, the total, and the key dates, including the claim deadline. Fees are illustrative and scale with the GPU’s recent volatility and the time until the window. **Buy protection** opens a review; after the demo acknowledgement it shows a `DEMO-` receipt, and **Start another** resets the form.

The calculator lives in `checkout.js`, an external script, so the CSP still blocks inline scripts. On load it requests `GET /api/prices` with a 3-second timeout and labels the as-of date as live or cached; if that fails it keeps the Ornn daily index embedded in the script. It makes **no API writes**, takes no payment, holds no capacity, creates no account, does not join the waitlist, and uses no browser storage. The self-contained HTML preview inlines the same script with the embedded prices. `demo-model.js` still prices the MCP reservation demo; the page no longer loads `paper-order.js`.

Public discovery routes:

| Route | Purpose |
| --- | --- |
| `/agents` | Readable integration guide, linked from the footer |
| `/llms.txt` | Short text guide with links |
| `/llms-full.txt` | Product terms, illustrative figures, and signup instructions |
| `/api/site` | JSON product summary and capability flags; no live pricing or signup records |
| `/openapi.json` | OpenAPI 3.1 schema for the product and waitlist API |
| `/robots.txt` | Crawl rules and the configured sitemap URL |
| `/sitemap.xml` | Home, privacy, and agent documentation URLs |

HTTP `Link` headers advertise the guides and API schema; HTML alternate links advertise the text guide and product JSON. The home page includes Schema.org WebSite and Organization JSON-LD with public contact information, and no invented offers, ratings, or live availability. Its script receives a matching CSP hash; arbitrary inline scripts remain blocked.

Canonical URLs, absolute discovery links, and the sitemap use **only `APP_ORIGIN`**, never incoming Host or forwarded-host headers. Without a configured public origin, document links stay relative and `/sitemap.xml` returns 503 instead of inventing a public address. The text guide is a discovery aid, not a guarantee that search engines or agents will index the site. A public HTTPS deployment and a real domain are still required for public discovery.

Agents may submit a signup only when a user asks to join and provides their email. They fetch a token from `GET /api/waitlist/status`, wait at least 1.5 seconds, then POST the JSON fields described by the schema. A confirmed `200 {"status":"saved"}` is the only success signal; configured Supabase remains required. The existing token checks, origin checks, rate limits, validation, and duplicate handling apply. No cross-origin browser permissions or credential access were added. API interest values retain the original vocabulary; the guide maps them to the clearer form labels. Agent instructions do not expose an endpoint to trade, request a buyback, provision compute, or read/remove signup records.

## Contract values (sample)

This area is hidden by default because the demo focuses on price caps. Set `SHOW_CONTRACT_VALUES=1` to serve `/contracts`, `/contracts/<id>` and `/api/contracts` and to list them in `llms.txt` and the sitemap. When it is off those paths return the usual 404 and no page links to them.

`/contracts` is a listing board of sample GPU rental contracts. Each one has a daily **Dodona Value**, much like a home-value estimate for compute. `/contracts/<id>` shows one contract with its value, a 90-day value history, a term sheet and the method in plain words. "List for sale" and "Make an offer" are demo-only forms. They create, send and store nothing, and Dodona never holds funds. The contracts and loans are illustrative and name no real counterparties. Dodona Values are impersonal analytics, not ratings or offers.

- `GET /api/prices` returns the Ornn daily GPU index for H100, H200, B200, A100 and RTX 5090. `lib/prices.mjs` fetches it server-side, with a 5 s timeout per request and a one-hour cache. When Ornn is unreachable it serves the saved copy in `data/ornn-index.json` with `live: false`.
- `GET /api/contracts` returns the board: contracts with valuations, region totals, and the lender view of the sample GPU-backed loans. `GET /api/contracts/<id>` returns one contract with its valuation, history and inputs. An unknown id returns a 404.
- The test valuation method `v0.1-test` lives in `lib/valuation.mjs`. Its formulas and assumptions are documented in `docs/valuation-v0.md`. The sample book is `data/sample-contracts.json`.
- The pages render on the server, so they read without JavaScript. `contracts.js` and `contract.js` refresh the values from the API and run the map filter and demo forms. They share `contracts-view.js` with the server. The page styles are in `contracts.css`.

## Market strip and methodology

The home page shows a market strip: Ornn daily index tiles (demonstration only; not licensed for commercial valuation) and the status of compute futures at CME, ICE and Kalshi. `GET /api/market` returns that data with `Cache-Control: public, max-age=300`.

The Kalshi market-implied view appears only on the signed-in demo dashboard, never on public pages. The dashboard requests `GET /api/market?implied=1`, which adds an `implied` object and is sent with `Cache-Control: no-store`. The strip renders it only inside a `#market-strip` section marked `data-implied="true"`. For each month it shows a bid/ask bracket, a median from quotes with spreads of 20 cents or less, and a last-trade median with its trade date. It reads Kalshi's public monthly ladders (`KXB200MS`, `KXH100MS`) without a key, holds the results in server memory for 10 minutes, and backs off on rate limits. Kalshi data is never written to disk or logs, never used in a value or quote, and not reachable through any MCP tool.

`/methodology` explains Dodona Value and cap pricing in plain words.

## Cap pricing (v0)

A cap is priced with Black-76 on the Ornn index forward, with an average-price adjustment because a cap covers every hour in its window and settles on the window's average index price. It reuses the valuation's volatility and drift, so a quote and a Dodona Value read the same market. The formulas are in `docs/pricing-v0.md` and the engine is `lib/pricing.mjs`.

- `GET /api/quote?gpu=H100&count=64&start=<iso>&end=<iso>&type=call&strike=2.50&region=US%20East&config=SXM-IB` returns the premium per GPU-hour, total premium, fees, pay-now amount, cost if used, break-even, forward, spot, volatility, method, `asOf` and `computeMs`. `type` is `call`, `lock` or `put` (the provider floor). Invalid input returns 400 with `{ error }`. Responses are `no-store`. The route is listed in `/openapi.json`.
- The home page calculator calls the route on every change and falls back to an offline estimate when it cannot reach it. Its receipts stay in the browser tab only; orders that reach the dashboard are placed on the demo platform's `/offers` and `/checkout` pages.
- The MCP tool `quote_cap` returns the same quote. It is a demo quote only; nothing is booked, held or charged.

## Customer dashboard

`/dashboard` is the buyer and lender console of the demo platform. Sign in at `/sign-in` with any email or a seeded demo login; the session is an HttpOnly cookie and positions come from the account's paid orders through `/api/portfolio`. It has an overview with the portfolio value and chart ranges from one day to all history, positions with the delivery choice, listing, counters and bid acceptance (each an API call), a what-if payoff on the window average for caps, floors and fixed prices, provider tools to quote caps and floors, a lender view with loan-to-value, a rent shock and CSV export, alerts, the mock outbox under Emails, and monthly statements with a CSV under Settings. A demo clock in the top bar moves the account's date, runs every due step and shows each one as a toast. The buyer pages are `/offers` (the board and a price-your-own form), `/checkout` (mock card), `/orders` and `/orders/:ref` (timeline, term sheet, resale, settlement statement, payouts, emails and what the neocloud saw). Without a session the dashboard shows a sign-in gate.

- `GET /api/portfolio` returns the signed-in account's paid demo orders, valued with the Dodona Value method at the account's demo clock. Caps get their time value from `quoteCap` and floors from `quotePut`. It answers 401 when signed out.
- The Kalshi-implied view from the market strip appears only here.

## Demo platform

An end-to-end demo that founders can walk an investor through. A visitor signs in with a demo email, browses offers from mock neoclouds, pays with a mock card, and watches the order reserve, deliver and settle as a demo clock moves forward. Everything runs on a separate SQLite database with mock payment, a mock neocloud and a mock email outbox. No money moves; payments run through "the escrow agent (simulated)".

- **Consoles by role.** Buyer and lender accounts land on `/dashboard`, provider accounts on `/provider` and the admin on `/admin`.
- **Demo logins.** Whenever the platform is on, the three demo consoles open with one click and no password, from the sign-in page and from the signed-out dashboard (`POST /api/auth/demo` with `{ role: 'buyer' | 'lender' | 'provider' }`). They are `demo@dodona.markets` (Sample Labs, with the seven sample positions as paid orders), `credit@meridian.example` (Meridian Credit, lender) and `ops@northwind.example` (Northwind Compute, provider). The admin, `admin@dodona.markets`, has no one-click entry because the admin screen lists every account. Outside production all four also sign in with the password `demo-dodona-2026`. Helix Cloud is a second neocloud that supplies offers but has no login.
- **Test cards.** `4242 4242 4242 4242` succeeds, `4000 0000 0000 0002` is declined and `4000 0000 0000 9995` has insufficient funds. Any other number that passes the Luhn check succeeds. Only the brand and the last four digits are stored.
- **Settlement.** Every contract settles on the average of the daily index over its window. A cap holder pays the lower of the average and the cap. A floor holder receives the shortfall below the floor. A lock pays its fixed price.
- **Demo clock.** `POST /api/demo/advance` takes `{ days }`, `{ to }` or `{ until: 'next-event' | 'settlement' }` and runs every due step in time order: confirmations, window starts, daily usage, settlements, payouts, resale bids and emails. After the real Ornn as-of date, prices are synthetic, seeded per account and scenario (`market`, `rise`, `fall`, `spike`, `flat`).
- **Activity log.** Each account's page views, clicks, platform API calls with their status and error code, script errors and sign-ins are kept per account (newest 5,000, cleared by a reset) and shown on the admin account screen with filters and a CSV export; failures across accounts are on the admin Activity screen and mirror to `demo_activity_failures` in Supabase. It never records request bodies, input or form field values, card details, passwords or session tokens, and query strings keep their keys only.
- **Code.** The routes live in `lib/platform.mjs` and `lib/platform-routes.mjs`, the provider API in `lib/provider.mjs` and the admin API in `lib/admin.mjs`. The rest is split by domain: accounts, orders, payments, clock, settlement, listing, neocloud, outbox and seed.

Settings:

- `DEMO_PLATFORM` switches the platform. It is on by default outside production and off in production unless set to `1`; `0` turns it off anywhere. When it is off, every platform API and page answers 404 and `/dashboard` shows a one-line notice. The public site and its Supabase forms are unaffected.
- `DEMO_SEED_PASSWORD` is optional. When set it becomes the password of the four seeded logins, and in production it must be at least 12 characters. In production without it, the seeded logins get a random password nobody knows, so the published password never works on a public host and this variable is the only way into the seeded admin account.
- `DEMO_DB_FILE` sets the database path. The default is `data/demo.sqlite`, which is gitignored with its `-wal` and `-shm` files. The Docker image declares `/app/data` as a volume. Delete the file to start again from the seed.

The database is separate from Supabase on purpose. The public signup keeps using Supabase.

## Signups, contact and quote requests

`/signup`, `/contact` and `/rfq` save to three Supabase tables: `signups`, `contact_messages` and `rfq_requests`. They reuse the waitlist's signed form tokens, origin checks and per-client rate limits. Bodies are capped at 8 KB. Without storage the routes answer an honest 503 and nothing is saved. Submissions are never logged.

To connect storage, run `supabase/signups.sql`, `supabase/contact.sql` and `supabase/rfq.sql` in the Supabase SQL editor. Create a Secret key, set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (the new `sb_secret_` format and the legacy JWT both work), then restart the app.

## Audit trail

`/audit` shows an append-only, hash-chained log of demo activity: quotes, bookings, exercises, listings, offers, signups, RFQs, daily marks and server events. Each entry stores the SHA-256 of the previous one, starting from 64 zeros, and the page can verify the whole chain in the browser. Entries never hold personal data.

- `GET /api/audit` returns the entries. `POST /api/audit/events` accepts demo events from the site's own pages.
- The server keeps the last 1,000 entries in memory and appends to `data/audit.jsonl` when it can write there. `AUDIT_LOG_FILE` sets another path and `AUDIT_LOG_FILE=off` keeps it in memory only.

## MCP reservation demo

The app serves a **stateless Streamable HTTP MCP server at `/mcp`**, using the pinned official SDK. Connect `http://127.0.0.1:3000/mcp` from a local compatible MCP client. For remote Claude/ChatGPT clients that support MCP connectors, first deploy the app behind HTTPS and add `<APP_ORIGIN>/mcp` in that client's connector settings. The endpoint must be connected before a chat can use its tools. The code has been verified with the SDK client, not by connecting a user's Claude or ChatGPT account. No public deployment or automatic connector registration has been performed.

Once connected, ask: **“Help me book a demo H100 reservation with Dodona.”** The server supplies these tools:

| Tool | Purpose |
| --- | --- |
| `get_product` | Read the product, proposed terms, and example figures |
| `get_reservation_requirements` | Get missing-detail questions, supported values, and server time |
| `quote_demo_reservation` | Validate preferences and return a signed illustrative quote |
| `confirm_demo_reservation` | Return a simulated receipt after user confirmation |
| `get_waitlist_status` | Check real signup availability and obtain a token |
| `join_waitlist` | Save an authorized signup through the existing storage integration |
| `quote_cap` | Price a cap, floor or fixed-price lock with pricing v0; demo quote only |

Resources: `dodona://product`, `dodona://guide`. Prompt: `reserve_compute_demo`. All tool responses include text and structured JSON, and failures use `isError: true`. Tool metadata identifies the real waitlist write separately from read-only information and stateless simulations.

The reservation conversation collects GPU type/count, **total** GPU-hours, start/end times with explicit timezone, and region. It asks only for missing details. Optional `maxUpfrontUsd` and `maxTotalIfUsedUsd` caps prevent silently exceeding the user's budget. H100 only; 1–8 GPUs; 1–10,000 total GPU-hours; a future usage window starting within one year and long enough for the requested hours divided by GPU count. Regions are preferences, not provider inventory.

Demo prices scale the site's illustrative example: $3/GPU-hour compute, $0.20/GPU-hour protection, and nothing else upfront. Monetary results are integer cents. For 100 GPU-hours, the quote shows $20 upfront and another $300 if the compute is used, totaling $320 before taxes or other charges. The agent must show the amounts, window, deadline, terms, and demo disclaimer, then ask for confirmation. Quote tokens bind those exact details, expire after 15 minutes or when the usage window starts, and reject tampering. Repeated confirmation of the same valid token gives the same receipt ID. Stable `WAITLIST_FORM_SECRET` is also used to sign demo quotes; production already requires it.

**No money is charged, no capacity is held, and no reservation is saved.** The receipt includes `mode: "demo"`, `status: "simulated"`, `paymentCharged: false`, `capacityHeld: false`, `realReservationCreated: false`, and `persisted: false`. It is an agent interaction demo, not a simulated successful payment or a live capacity offer. Signup remains an independent, real write when Supabase is configured; its token, validation, and per-client limits are shared across REST and MCP. MCP signup needs `userConsent: true` and an aged status token; it never signs someone up merely because they requested a demo reservation.

Run the local scripted walkthrough after starting the server:

```sh
npm run demo:mcp
```

It calls the actual MCP endpoint, programmatically confirms **only the demo**, and writes an ignored example receipt at `artifacts/mcp-demo-receipt.json`. It never calls the signup tool. Optional `MCP_SERVER_URL` selects another reachable HTTPS endpoint; local HTTP is restricted to loopback addresses. This script uses sample dates from the server's clock and a clearly named demo region preference.

MCP requests are POST-only, accept JSON and event-stream response types per the protocol, and receive JSON responses. GET/DELETE return 405; there are no persistent sessions. Request bodies are limited to 4 KB; default transport limit is 120 requests/client/minute, using the same trusted-proxy address resolver as the site. Host and Origin checks prevent unconfigured hosts and cross-site browser requests; reverse proxies must preserve the configured Host or a loopback Host. No permissive CORS or OAuth is added for public read/demo tools. The app does not log tool arguments or emails. The SDK and zod are pinned runtime dependencies; Docker installs them with `npm ci --omit=dev --ignore-scripts`.

The updated image has been built and its MCP demo tested with production dependencies only. In this cloud environment the Docker builder needed proxy build arguments, a mapping for the proxy hostname, and the platform's trusted CA supplied as the optional `npm_ca` BuildKit secret. Those are build-environment settings, not app configuration. The certificate and proxy values are not copied into the image. Normal hosts with public registry access can use `docker build` directly; keep TLS verification enabled when configuring a corporate or platform proxy.

Real bookings require a separate implementation and launch review: authenticated customer identity, live supplier inventory and enforceable capacity backing, final fees/terms, hosted checkout, verified payment webhooks, durable reservation records, idempotent booking/fulfillment, and funded failure/refund handling. Those systems cannot be replaced by MCP. Until they exist, the reservation tools remain explicitly demo-only.

## Run the review preview

Requires **Node 24 or later**. Install the pinned MCP SDK and validation dependencies with `npm ci --ignore-scripts` before starting the app. The frontend remains plain HTML/CSS/JavaScript.

```sh
cd /workspace/dodona-website
npm ci --ignore-scripts
npm start
```

The server uses port 3000 and binds to `127.0.0.1` by default. `HOST` and `PORT` override those defaults. On a host that needs container ingress, set `HOST=0.0.0.0` in the host settings. Use HTTPS through the hosting platform before collecting real signups. Serve the HTML and API together; a static-only host cannot collect signups.

**Without Supabase configuration, the landing page works and the form honestly says signups are temporarily unavailable.** It cannot display signup success without a confirmed database write. There are no production mock-success modes, localStorage fallbacks, or public signup-list routes.

For a self-contained design preview that can be opened without the server, run `npm run preview:html` and open `artifacts/dodona-preview.html` in a browser. It embeds the fonts, styles, and navigation behavior. Its form explicitly cannot collect signups; use the Node server and configured Supabase for real collection. Generated previews and screenshots are ignored by Git.

## Connect shared, durable waitlist storage

1. Create or select a Supabase project controlled by Dodona. In its authenticated **SQL Editor**, run [`supabase/waitlist.sql`](supabase/waitlist.sql). This creates the `public.waitlist` table, a unique email constraint, row-level security, and server-role permissions. The table has no public access policies, and grants are revoked from `public`, `anon`, and `authenticated`.
2. In local development, copy `.env.example` to `.env`. In hosting, use the platform’s **server-side secret/environment settings**, not files in the public site. Set:
   - `SUPABASE_URL`: the project URL, such as `https://your-project.supabase.co`.
   - `SUPABASE_SERVICE_ROLE_KEY`: a **Secret key** (`sb_secret_…`) or the **legacy `service_role` JWT** from the project API key settings, never an anon or publishable key. Never put it in client JavaScript, a public environment prefix, chat, Git, or build output.
   - `APP_ORIGIN`: the exact deployed HTTPS origin, with no path or trailing slash. For local checks, leave it empty or use the exact local origin including its port.
   - `WAITLIST_FORM_SECRET`: a private random value shared by all server instances. Generate one locally with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. A single local process can use the generated in-memory default. Set a stable value in production to keep form tokens valid across restarts/replicas.
3. If your environment restricts outbound traffic, allow HTTPS to **your exact Supabase project hostname**. Node runs with normal certificate validation and proxy support (`--use-env-proxy`). Do not disable TLS checks.
4. Restart the Node server. `/api/waitlist/status` checks access to the table without returning signup data. The form becomes available only when that check succeeds. Failures are cached for at most 2 seconds; use **Check again** after fixing configuration. Healthy results are cached for up to 30 seconds.
5. Run the real storage check below before enabling collection publicly.

The current cloud machine has no Supabase URL or service-role credential. Therefore a real durable write, removal of its test row, and live verification of Supabase permissions **remain blocked by external setup**. The supplied migration and integration are ready for configuration; local fixture tests do not establish that a Supabase project works.

## Verify real storage and remove the test record

```sh
npm run verify:storage
```

With real configuration, this command starts a temporary local API, submits a unique `dodona-verification-<uuid>@example.invalid` address twice, reads the private Supabase table to verify there is exactly one row, and deletes **only that generated test record**. It then checks that the record is absent. It exits nonzero on unavailable storage, failure, or unconfirmed cleanup. If cleanup cannot be verified, it prints only the test address for the owner to remove in the private dashboard. No credentials are logged.

For an owner-run manual check, submit your own test address through the page, confirm it appears in the private Table Editor, and delete that exact test row afterward.

## Owner access to submissions

Sign in to the **Supabase dashboard** with your owner/team account and open **Table Editor → `waitlist`**. The columns are `email`, `interest`, `use_case`, and `created_at`, plus the row ID. Restrict Supabase project membership to authorized Dodona team members. Use the dashboard’s authenticated export controls if you need a CSV, and keep exports private. There is intentionally no public or unauthenticated list/export endpoint on this website. The service-role key grants privileged database access and must stay on the server.

For a private local CSV, run `npm run waitlist:export` with server-side Supabase configuration. It writes only email, interest, use case, and signup time into the Git-ignored `exports/` directory, with private file permissions and spreadsheet-formula protection. It never prints signup details or credentials, and the server does not serve exported files.

For this demo, review the private table regularly and manage product-update emails through the owner’s existing email workflow. A signup does not trigger an automatic confirmation or notification email. Verify unsubscribe/deletion requests from the signup address, remove that exact record in the private dashboard, and remove it from any private mailing exports too. The website’s contact and privacy links provide the request address. Do not use the list for unrelated campaigns or publish exports. Automated mailing and visitor analytics are not connected in this demo.

Duplicate email addresses are normalized and ignored atomically by Postgres. They produce the same successful acknowledgement as new signups, without revealing whether an address was already on the list. Existing signup preferences are preserved rather than overwritten by a duplicate request. A lost response may follow a committed write; retrying safely checks the same unique address.

## Validation and basic spam protection

The server enforces required email syntax and length, the three allowed interests, the 280-character optional use case, and a 4 KB request-body limit. It requires a server-signed, short-lived form token with a minimum completion time, rejects a populated honeypot, checks request origins, accepts only JSON, and limits each TCP peer to 20 attempts per 10 minutes. SQL uniqueness handles concurrent duplicate submissions.

The rate limiter is intentionally basic and in-memory. Direct connections use their socket address. For a reverse-proxy deployment, set `TRUSTED_PROXY_CIDRS` to the exact proxy addresses or private networks controlled by your host. The server walks `X-Forwarded-For` from the socket toward the first untrusted hop, so different visitors are counted separately and client-prepended identities cannot replace the real visitor. Untrusted peers and malformed chains use the socket address. IPv4-mapped and IPv6 addresses are normalized. All-network trust (`/0` or `*`) is rejected.

Only trust a proxy that appends or overwrites visitor addresses correctly, and keep the app’s port private behind that proxy. Do not guess a broad trust network just to make limits work. Use hosting-edge limits for multiple replicas and keep `WAITLIST_FORM_SECRET` shared. The status endpoints have their own request limits. This milestone does not add CAPTCHA, email verification, automated mail delivery, or a marketing dashboard.

Public assets are explicitly allowlisted; `.env`, server code, SQL, tests, and directory listings are not served. The API does not return addresses, storage error details, or service credentials. The page uses a restrictive content-security policy, visible focus states, labeled controls, accessible status/error messages, and reduced-motion support.

## Tests

Backend tests use Node’s built-in test runner:

```sh
npm test
```

Browser tests use pinned dev dependencies and an installed Chromium:

```sh
npm ci --ignore-scripts
npm run test:browser
```

`tests/browser.mjs` uses `/usr/bin/chromium` by default. Set `BROWSER_EXECUTABLE` to your installed Chromium path on another machine. The prepared cloud machine already has Chromium. The browser tests generate ignored desktop/mobile screenshots in `artifacts/`, check layouts at 320, 390, 768, 1024, 1440, and 1920 px, run axe accessibility checks, and exercise keyboard navigation and waitlist states.

`tests/fixture.mjs` is a **test-only, in-memory PostgREST fixture**. It verifies HTTP integration, validation, duplicate/concurrent writes, confirmation timing, spam controls, storage failures, and recovery without touching a live project. It is never served or enabled in the production app. Test-fixture success does not mean genuine expressions of interest were stored in Supabase.

## Review and deployment

### Vercel deployment

This repository is deployed as the full Node app, not as a static-only site. Keep the Vercel project root set to `.` and use the committed `vercel.json`: it installs production dependencies with `npm ci --omit=dev --ignore-scripts` and emits the Build Output API bundle with `node scripts/build-vercel.mjs`. Use Node 24, and set the runtime variables `APP_ORIGIN` (the exact HTTPS site origin), `WAITLIST_FORM_SECRET` (at least 32 private characters), `SUPABASE_URL`, and `SUPABASE_SERVICE_ROLE_KEY` in Vercel's server-side environment settings. `SHOW_CONTRACT_VALUES=1` is optional. When `APP_ORIGIN` is unset, preview deployments derive an HTTPS origin from `VERCEL_URL` and other deployments fall back to the project's production domain from `VERCEL_PROJECT_PRODUCTION_URL`.

A demo project on Vercel needs only `DEMO_PLATFORM=1`. With no `WAITLIST_FORM_SECRET` and no Supabase storage, each instance makes its own random form secret, which is enough because the public forms cannot save anything without storage. Once `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set, `WAITLIST_FORM_SECRET` is required again and the app refuses to start without it. Set `DEMO_SEED_PASSWORD` only if you need the seeded admin account.

The optional `DEMO_PLATFORM=1` mode uses a temporary database path in the serverless instance when `DEMO_DB_FILE` is unset; its data is ephemeral and is not a durable production store. Audit entries likewise use a temporary path unless `AUDIT_LOG_FILE` is explicitly configured. After changing these settings, let the committed build run; do not repeat an empty redeploy without the install/build commands.

The local preview is for review; no production domain has been published. Once the owner supplies Supabase settings and the real storage check passes, deploy the same Node app behind HTTPS, set `APP_ORIGIN`, and restart it with server-side secrets. The page must continue to state that Dodona is in development and real-money trading is unavailable. Signup is for product updates and possible early access, not a purchase or a guarantee of trading eligibility.

`Dockerfile` installs the lockfile's production dependencies with lifecycle scripts disabled and excludes test tools, exports, and `.env` files. It runs the app as the unprivileged `node` user. To review the demo in a container with signups unavailable:

```sh
docker build --tag dodona-demo:review .
docker run --rm --publish 127.0.0.1:3101:3000 --env NODE_ENV=development dodona-demo:review
```

In this cloud workspace, Docker’s usual config directory is read-only. If needed, use `DOCKER_CONFIG=/tmp/dodona-docker-config` for those commands. This isolated Docker config was used for the verified build.

Before external collection, run:

```sh
npm run check:deployment -- --verify
npm run verify:storage
```

The first command validates the required settings and read-only storage connectivity without logging values; the second verifies an actual signup, duplicate handling, and test-record cleanup. Both must succeed before live collection is claimed. Production mode requires an exact HTTPS `APP_ORIGIN` and a stable private `WAITLIST_FORM_SECRET` of at least 32 characters. The Docker image defaults to production mode; supply runtime settings through the host’s secret settings or a private `--env-file`, never bake them into an image.

Use `/healthz` for server liveness and `/readyz` for waitlist readiness. `/readyz` returns 503 until storage is genuinely available. Set up an external readiness alert on the chosen host before collecting publicly. An operational web server alone does not prove signup storage works. Configure the host’s TLS termination, domain, private proxy network, and runtime secrets once the host is selected. These external settings and live Supabase verification remain outstanding.
