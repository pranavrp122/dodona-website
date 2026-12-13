/** Demo platform schema: one SQLite database for accounts, offers, orders, the demo clock, the mock neocloud and the compute pool. */

export const SCHEMA_VERSION = 12;

const stamps = `created_at TEXT NOT NULL, updated_at TEXT NOT NULL`;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS neoclouds (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, regions_json TEXT NOT NULL DEFAULT '[]',
    auto_confirm INTEGER NOT NULL DEFAULT 1, webhook_url TEXT NOT NULL DEFAULT '',
    api_key_hash TEXT, api_key_last4 TEXT, owner_account_id TEXT, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS capacity (
    neocloud_id TEXT NOT NULL REFERENCES neoclouds(id) ON DELETE CASCADE, gpu TEXT NOT NULL, region TEXT NOT NULL,
    total INTEGER NOT NULL, ${stamps}, PRIMARY KEY (neocloud_id, gpu, region))`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, company TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('buyer','lender','provider','admin')),
    kyb TEXT NOT NULL DEFAULT 'pending' CHECK (kyb IN ('pending','verified','rejected')),
    stage TEXT NOT NULL DEFAULT 'demo' CHECK (stage IN ('lead','demo','kyb','active','churned')),
    phone TEXT NOT NULL DEFAULT '', demo_now TEXT NOT NULL,
    scenario TEXT NOT NULL DEFAULT 'market' CHECK (scenario IN ('market','rise','fall','spike','flat')),
    neocloud_id TEXT REFERENCES neoclouds(id), seed_key TEXT, last_active_at TEXT, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    author TEXT NOT NULL, text TEXT NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY, neocloud_id TEXT NOT NULL REFERENCES neoclouds(id), gpu TEXT NOT NULL, config TEXT NOT NULL,
    region TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('cap','floor','lock')), start TEXT NOT NULL, end TEXT NOT NULL,
    strike REAL NOT NULL, premium_per_gpu_hour REAL NOT NULL, min_gpus INTEGER NOT NULL, max_gpus INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '', ${stamps})`,
  `CREATE TABLE IF NOT EXISTS orders (
    ref TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, offer_id TEXT,
    neocloud_id TEXT NOT NULL REFERENCES neoclouds(id), gpu TEXT NOT NULL, config TEXT NOT NULL, region TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cap','floor','lock')), count INTEGER NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL,
    strike REAL NOT NULL, premium_per_gpu_hour REAL NOT NULL, premium_total REAL NOT NULL, platform_fee REAL NOT NULL,
    pay_now REAL NOT NULL, gpu_hours REAL NOT NULL, compute_cost_if_used REAL,
    break_even REAL, status TEXT NOT NULL, status_reason TEXT, delivery_choice TEXT NOT NULL DEFAULT 'deliver',
    listing_json TEXT, resold_to_json TEXT, settlement_json TEXT, notified_json TEXT NOT NULL DEFAULT '[]',
    usage_until TEXT, next_bid_at TEXT, reserve_requested_at TEXT, paid_at TEXT, meta_json TEXT NOT NULL DEFAULT '{}',
    ordered_at TEXT NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY, order_ref TEXT NOT NULL REFERENCES orders(ref) ON DELETE CASCADE, account_id TEXT NOT NULL,
    amount REAL NOT NULL, brand TEXT, last4 TEXT, status TEXT NOT NULL, code TEXT, at TEXT NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, order_ref TEXT, account_id TEXT, neocloud_id TEXT, direction TEXT NOT NULL, type TEXT NOT NULL,
    payload_json TEXT NOT NULL, http_status INTEGER NOT NULL DEFAULT 200, at TEXT NOT NULL, seq INTEGER NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, to_addr TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL, order_ref TEXT, at TEXT NOT NULL, seq INTEGER NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS prints (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, gpu TEXT NOT NULL, scenario TEXT NOT NULL,
    date TEXT NOT NULL, price REAL NOT NULL, ${stamps}, PRIMARY KEY (account_id, gpu, date))`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, ${stamps})`,
  // Version 2: the per-account activity log (lib/activity.mjs). account_id is null only for a request that names no account.
  `CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE, session_id TEXT, at TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('page','click','nav','api','error','auth')), page TEXT NOT NULL DEFAULT '', target TEXT,
    detail TEXT NOT NULL DEFAULT '{}', ok INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)), created_at TEXT NOT NULL)`,
  // Version 4: the pooled GPU inventory (lib/compute/). run_ref and the ssh columns stay on the server.
  `CREATE TABLE IF NOT EXISTS compute_classes (
    key TEXT PRIMARY KEY, label TEXT NOT NULL, gpu_model TEXT NOT NULL, vram_gb INTEGER NOT NULL, gpu_count INTEGER NOT NULL,
    hourly_price REAL NOT NULL, resources_json TEXT NOT NULL DEFAULT '{}', slots INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), ${stamps})`,
  `CREATE TABLE IF NOT EXISTS compute_keys (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, public_key TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS compute_leases (
    id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    class_key TEXT NOT NULL REFERENCES compute_classes(key), hours INTEGER NOT NULL,
    compute_total REAL NOT NULL, platform_fee REAL NOT NULL, processing_fee REAL NOT NULL, total_paid REAL NOT NULL,
    payment_ref TEXT NOT NULL, card_brand TEXT, card_last4 TEXT,
    status TEXT NOT NULL CHECK (status IN ('ready','starting','running','stopped','expired','failed')),
    run_ref TEXT, attempts INTEGER NOT NULL DEFAULT 0, ssh_host TEXT, ssh_port INTEGER, ssh_user TEXT,
    seconds_purchased INTEGER NOT NULL, seconds_used INTEGER NOT NULL DEFAULT 0,
    started_at TEXT, last_checked_at TEXT, ended_at TEXT, ${stamps})`,
  // Version 5: developer API keys (only a SHA-256 hash of each key is kept) and stored answers for Idempotency-Key replays.
  `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name TEXT NOT NULL,
    prefix TEXT NOT NULL, last4 TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS api_idempotency (
    api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE, idempotency_key TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL,
    response_status INTEGER, response_body TEXT, created_at TEXT NOT NULL, PRIMARY KEY (api_key_id, idempotency_key))`,
  // Version 7: market inputs for the pricing engine (lib/rates/). Each supplier's posted rate in integer micro-dollars per
  // GPU-hour, append-only; model parameters per GPU model and region and per-supplier parameters as immutable versioned rows.
  `CREATE TABLE IF NOT EXISTS rate_feed_entries (
    id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL, gpu_model TEXT NOT NULL, region TEXT NOT NULL,
    rate_micro INTEGER NOT NULL CHECK (typeof(rate_micro) = 'integer' AND rate_micro > 0),
    indicative INTEGER NOT NULL DEFAULT 0 CHECK (indicative IN (0, 1)), effective_at TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', ${stamps})`,
  `CREATE TABLE IF NOT EXISTS model_params (
    id TEXT PRIMARY KEY, gpu_model TEXT NOT NULL, region TEXT NOT NULL, version INTEGER NOT NULL,
    sigma REAL NOT NULL, kappa REAL NOT NULL, lam REAL NOT NULL, mu_j REAL NOT NULL, delta_j REAL NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('placeholder','calibrated','manual')), effective_from TEXT NOT NULL, ${stamps},
    UNIQUE (gpu_model, region, version))`,
  `CREATE TABLE IF NOT EXISTS supplier_params (
    id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, value REAL NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('placeholder','calibrated','manual')), effective_from TEXT NOT NULL, ${stamps},
    UNIQUE (supplier_id, name, version))`,
  // Version 8: the supplier API. Reservable and reserved GPUs per supplier, GPU model, region and UTC day; webhook endpoints
  // (the signing secret is kept so deliveries can be signed); API events with stable ids; and one delivery row per event and endpoint.
  `CREATE TABLE IF NOT EXISTS capacity_days (
    supplier_id TEXT NOT NULL, gpu_model TEXT NOT NULL, region TEXT NOT NULL, day TEXT NOT NULL,
    reservable INTEGER NOT NULL CHECK (reservable >= 0), reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= reservable),
    ${stamps}, PRIMARY KEY (supplier_id, gpu_model, region, day))`,
  `CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, supplier_id TEXT,
    url TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), ${stamps})`,
  `CREATE TABLE IF NOT EXISTS api_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, account_id TEXT, supplier_id TEXT, type TEXT NOT NULL,
    payload_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES api_events(id) ON DELETE CASCADE,
    endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE, attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT, last_status INTEGER, last_error TEXT, delivered_at TEXT, failed_at TEXT, ${stamps},
    UNIQUE (event_id, endpoint_id))`,
  // Version 9: every priced quote with its full engine input and output, so it can be replayed to the same result, and
  // each supplier's manual forward curve per GPU model and region, append-only. Money columns are integer micro-dollars.
  `CREATE TABLE IF NOT EXISTS quotes (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('cap','fixed','floor_indicative')), supplier_id TEXT NOT NULL,
    account_id TEXT, gpu_model TEXT NOT NULL, region TEXT NOT NULL, input_json TEXT NOT NULL, output_json TEXT NOT NULL,
    model_id TEXT NOT NULL, params_version TEXT NOT NULL, rate_micro INTEGER NOT NULL, rate_effective_at TEXT NOT NULL,
    fee_total_micro INTEGER, platform_fee_micro INTEGER, supplier_fee_micro INTEGER, fixed_rate_micro INTEGER, deposit_micro INTEGER,
    bookable INTEGER NOT NULL CHECK (bookable IN (0, 1)), as_of TEXT NOT NULL, expires_at TEXT NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS forward_curves (
    id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL, gpu_model TEXT NOT NULL, region TEXT NOT NULL, points_json TEXT NOT NULL,
    effective_from TEXT NOT NULL, ${stamps})`,
  // Version 10: contracts (spec 3.1) and their lifecycle. Money is integer micro-dollars, times are UTC. The holder changes
  // on a transfer; the buyer does not. The escrow figures are a summary of the contract's ledger entries.
  `CREATE TABLE IF NOT EXISTS contracts (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('cap','fixed')),
    status TEXT NOT NULL CHECK (status IN ('booked','claimed','delivering','delivery_failed','settled','cancelled','lapsed')),
    supplier_id TEXT NOT NULL, buyer_id TEXT NOT NULL, holder_id TEXT NOT NULL,
    gpu_model TEXT NOT NULL, variant TEXT NOT NULL DEFAULT '', gpus INTEGER NOT NULL CHECK (gpus > 0), gpus_per_node INTEGER NOT NULL,
    claim_increment_gpus INTEGER NOT NULL CHECK (claim_increment_gpus > 0), interconnect TEXT NOT NULL DEFAULT '', region TEXT NOT NULL,
    min_availability REAL NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL, claim_by TEXT,
    quantity_gpu_hours REAL NOT NULL, claimed_gpus INTEGER NOT NULL DEFAULT 0, cap_rate_micro INTEGER, fixed_rate_micro INTEGER,
    reference_type TEXT CHECK (reference_type IN ('supplier_posted','fixed_strike')), rate_feed_id TEXT NOT NULL,
    fee_total_micro INTEGER NOT NULL DEFAULT 0, platform_fee_micro INTEGER NOT NULL DEFAULT 0, supplier_fee_micro INTEGER NOT NULL DEFAULT 0,
    fee_plan TEXT NOT NULL CHECK (fee_plan IN ('take_rate','bps_notional')), fee_plan_bps INTEGER, deposit_micro INTEGER NOT NULL DEFAULT 0,
    advance_fraction REAL NOT NULL DEFAULT 0, escrow_held_micro INTEGER NOT NULL DEFAULT 0, escrow_advanced_micro INTEGER NOT NULL DEFAULT 0,
    escrow_released_micro INTEGER NOT NULL DEFAULT 0, escrow_refunded_micro INTEGER NOT NULL DEFAULT 0,
    cancellation_schedule_json TEXT NOT NULL, make_whole_json TEXT NOT NULL, replacement_rate_micro INTEGER,
    quote_id TEXT NOT NULL UNIQUE, model_id TEXT NOT NULL, params_version TEXT NOT NULL, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY, contract_id TEXT NOT NULL REFERENCES contracts(id), from_holder_id TEXT NOT NULL, to_account_id TEXT NOT NULL,
    price_micro INTEGER NOT NULL CHECK (price_micro >= 0), status TEXT NOT NULL CHECK (status IN ('offered','accepted','withdrawn')),
    accepted_at TEXT, ${stamps})`,
  `CREATE TABLE IF NOT EXISTS ledger_entries (
    id TEXT PRIMARY KEY, contract_id TEXT NOT NULL REFERENCES contracts(id), event_id TEXT NOT NULL,
    account TEXT NOT NULL CHECK (account IN ('buyer','escrow_held','supplier','platform','receivable_supplier')), party_id TEXT,
    direction TEXT NOT NULL CHECK (direction IN ('debit','credit')),
    amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0), memo TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS usage_records (
    contract_id TEXT NOT NULL REFERENCES contracts(id), hour_start TEXT NOT NULL, available_gpu_hours REAL NOT NULL CHECK (available_gpu_hours >= 0),
    disputed INTEGER NOT NULL DEFAULT 0 CHECK (disputed IN (0, 1)), dispute_reason TEXT, resolved_at TEXT, ${stamps},
    PRIMARY KEY (contract_id, hour_start))`,
  `CREATE TABLE IF NOT EXISTS contract_events (
    id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, type TEXT NOT NULL, from_status TEXT, to_status TEXT,
    idempotency_key TEXT UNIQUE, result_json TEXT NOT NULL, at TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS supplier_fee_plans (
    supplier_id TEXT PRIMARY KEY, plan TEXT NOT NULL CHECK (plan IN ('take_rate','bps_notional')),
    bps INTEGER CHECK (bps IS NULL OR (bps >= 0 AND bps <= 10000)), ${stamps})`,
  // Version 12: a buying account's consent for one supplier to act for it through /v1, for one contract or for all of
  // the buyer's contracts with that supplier, and the opaque reference each supplier sees in place of an account id.
  `CREATE TABLE IF NOT EXISTS supplier_mandates (
    id TEXT PRIMARY KEY, buyer_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, supplier_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('contract','all')), contract_id TEXT, revoked_at TEXT, ${stamps},
    CHECK ((scope = 'contract') = (contract_id IS NOT NULL)))`,
  `CREATE TABLE IF NOT EXISTS account_refs (
    supplier_id TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, ref TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, PRIMARY KEY (supplier_id, account_id))`,
];

// Version 7: the rate feed and both parameter tables refuse every UPDATE and DELETE, so a stored quote can always be replayed.
// Version 9: quotes and forward curves join them. Version 10: the ledger and the contract event log.
const IMMUTABLE_TABLES = ['rate_feed_entries', 'model_params', 'supplier_params', 'quotes', 'forward_curves', 'ledger_entries', 'contract_events'];
// Version 12: a quote that no contract, order or offer was made from may be removed (expired quotes are purged); every
// other quote still refuses removal, so a booking can always be replayed.
const PURGEABLE_TABLES = ['quotes'];
const TRIGGERS = [
  ...IMMUTABLE_TABLES.flatMap(table => ['UPDATE', 'DELETE'].filter(action => !(action === 'DELETE' && PURGEABLE_TABLES.includes(table))).map(action =>
    `CREATE TRIGGER IF NOT EXISTS ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table}
     BEGIN SELECT RAISE(ABORT, '${table} rows cannot be changed or removed'); END`)),
  `CREATE TRIGGER IF NOT EXISTS quotes_keep_used BEFORE DELETE ON quotes
   WHEN EXISTS (SELECT 1 FROM contracts WHERE quote_id = OLD.id) OR EXISTS (SELECT 1 FROM orders WHERE quote_id = OLD.id)
     OR EXISTS (SELECT 1 FROM offers WHERE quote_id = OLD.id)
   BEGIN SELECT RAISE(ABORT, 'a quote a contract, order or offer was made from cannot be removed'); END`,
];
// triggers replaced in a later version, dropped before the current ones are created
const DROPPED_TRIGGERS = ['quotes_no_delete'];

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS orders_account ON orders(account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS orders_neocloud ON orders(neocloud_id, status)',
  'CREATE INDEX IF NOT EXISTS events_order ON events(order_ref, seq)',
  'CREATE INDEX IF NOT EXISTS events_neocloud ON events(neocloud_id, seq)',
  'CREATE INDEX IF NOT EXISTS emails_account ON emails(account_id, seq)',
  'CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id)',
  'CREATE INDEX IF NOT EXISTS notes_account ON notes(account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS activity_account ON activity(account_id, at)',
  'CREATE INDEX IF NOT EXISTS activity_failures ON activity(at) WHERE ok = 0',
  'CREATE INDEX IF NOT EXISTS compute_leases_account ON compute_leases(account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS compute_leases_live ON compute_leases(class_key, status)',
  'CREATE INDEX IF NOT EXISTS api_keys_account ON api_keys(account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS api_idempotency_age ON api_idempotency(created_at)',
  'CREATE INDEX IF NOT EXISTS webhook_endpoints_account ON webhook_endpoints(account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS api_events_account ON api_events(account_id, seq)',
  'CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE delivered_at IS NULL AND failed_at IS NULL',
  'CREATE INDEX IF NOT EXISTS rate_feed_lookup ON rate_feed_entries(supplier_id, gpu_model, region, effective_at)',
  'CREATE INDEX IF NOT EXISTS model_params_lookup ON model_params(gpu_model, region, effective_from)',
  'CREATE INDEX IF NOT EXISTS supplier_params_lookup ON supplier_params(supplier_id, name, effective_from)',
  'CREATE INDEX IF NOT EXISTS quotes_account ON quotes(account_id, created_at)',
  'CREATE INDEX IF NOT EXISTS forward_curves_lookup ON forward_curves(supplier_id, gpu_model, region, effective_from)',
  'CREATE INDEX IF NOT EXISTS contracts_supplier ON contracts(supplier_id, status)',
  'CREATE INDEX IF NOT EXISTS contracts_holder ON contracts(holder_id, status)',
  'CREATE INDEX IF NOT EXISTS ledger_contract ON ledger_entries(contract_id, event_id)',
  'CREATE INDEX IF NOT EXISTS contract_events_contract ON contract_events(contract_id, type)',
  'CREATE INDEX IF NOT EXISTS transfers_contract ON transfers(contract_id, status)',
  'CREATE INDEX IF NOT EXISTS supplier_mandates_lookup ON supplier_mandates(supplier_id, buyer_id) WHERE revoked_at IS NULL',
  'CREATE INDEX IF NOT EXISTS quotes_expiry ON quotes(expires_at)',
  'CREATE INDEX IF NOT EXISTS api_events_age ON api_events(created_at)',
];

// Version 3: orders lose the old per-order flat fee column. Checking the columns first keeps this safe to run twice.
const DROPPED_COLUMNS = [['orders', 'booking_fee']];

function dropOldColumns(db) {
  for (const [table, column] of DROPPED_COLUMNS) {
    if (db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
}

// Version 6: invite-only access to a real compute backend, which backend each lease runs on ('sample' or 'main'),
// and stops still owed to the backend. Added only when missing, so this is safe to run twice.
const ADDED_COLUMNS = [
  ['accounts', 'compute_access', 'INTEGER NOT NULL DEFAULT 0'],
  ['compute_leases', 'backend', "TEXT NOT NULL DEFAULT 'main'"],
  ['compute_leases', 'stop_pending', 'INTEGER NOT NULL DEFAULT 0'],
  // Version 8: API keys are secret or publishable, and test or live.
  ['api_keys', 'kind', "TEXT NOT NULL DEFAULT 'secret' CHECK (kind IN ('secret','publishable'))"],
  ['api_keys', 'mode', "TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test','live'))"],
  // Version 9: the stored quote an offer or order was priced from.
  ['offers', 'quote_id', 'TEXT'],
  ['orders', 'quote_id', 'TEXT'],
  // Version 11: a paid order is a contract; the order row links to it.
  ['orders', 'contract_id', 'TEXT'],
  // the GPU-hours the holder says were available in a disputed hour
  ['usage_records', 'dispute_gpu_hours', 'REAL'],
];

// Version 11: the resale board's bids and the payouts split at payment give way to contracts and their ledger.
const DROPPED_TABLES = ['bids', 'payouts'];

function addNewColumns(db) {
  for (const [table, column, definition] of ADDED_COLUMNS) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/** Creates every table and index if missing, migrates older tables and records the schema version, raising it when an older database is upgraded. */
export function applySchema(db, nowIso = new Date().toISOString()) {
  for (const name of DROPPED_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  for (const sql of [...TABLES, ...INDEXES]) db.exec(sql);
  dropOldColumns(db);
  addNewColumns(db);
  for (const table of DROPPED_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  db.exec('CREATE INDEX IF NOT EXISTS orders_contract ON orders(contract_id)');
  // after the columns the triggers read (orders.quote_id, offers.quote_id) exist
  for (const sql of TRIGGERS) db.exec(sql);
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
  if (!row) db.prepare('INSERT INTO schema_version (version, created_at, updated_at) VALUES (?, ?, ?)').run(SCHEMA_VERSION, nowIso, nowIso);
  else if (row.version > SCHEMA_VERSION) throw new Error('The demo database was created by a newer version of this server.');
  else if (row.version < SCHEMA_VERSION) db.prepare('UPDATE schema_version SET version = ?, updated_at = ?').run(SCHEMA_VERSION, nowIso);
}
