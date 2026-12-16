/** Seeds the demo platform idempotently: the seeded neoclouds, the offer board, the four demo logins and Sample Labs' contracts. */
import { all, get, insert, update, newId, transaction, getMeta, setMeta } from './db.mjs';
import { createNeocloud } from './neocloud.mjs';
import { createAccount, hashPasswordSync } from './auth.mjs';
import { recordPaid } from './payments.mjs';
import { createOrder, syncOrders } from './orders.mjs';
import { runAccount } from './clock.mjs';
import { claimContract } from './booking/contracts.mjs';
import { closeForReset } from './booking/console-clock.mjs';
import { latestRate } from './rates/feed.mjs';
import { quoteStandIn } from './booking/quotes.mjs';
import { sampleRateFor } from './booking/stand-ins.mjs';
import { seedComputeClasses } from './compute/classes.mjs';
import { seedPostedRates } from './rates/neocloud-rates.mjs';

export const DEMO_PASSWORD = 'demo-dodona-2026';
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const SEED_FLAG = 'seeded_v1';
const split = (gpu, total) => [[gpu, 'US East', total / 2], [gpu, 'US West', total / 2]];

export const NEOCLOUDS = Object.freeze([
  { id: 'nc_northwind', name: 'Northwind Compute', capacity: [...split('H100', 2048), ...split('H200', 512), ...split('B200', 256), ...split('A100', 1024)] },
  // Helix also holds a small H200 block in Europe so the Sample Labs H200 order has a home.
  { id: 'nc_helix', name: 'Helix Cloud', capacity: [['H100', 'Europe', 1024], ['B200', 'Europe', 256], ['H200', 'Europe', 64]] },
  // The public supplier prices every quote that names no supplier. It has no login account, so no API key can move its rate.
  { id: 'nc_reference', name: 'Reference Cloud', capacity: [...split('H100', 512), ...split('H200', 256), ...split('B200', 128), ...split('A100', 256), ['H100', 'Europe', 256], ['H200', 'Europe', 64], ['B200', 'Europe', 64]] },
]);

export const SEEDED_ACCOUNTS = Object.freeze([
  { seedKey: 'demo-buyer', email: 'demo@dodona.markets', company: 'Sample Labs', role: 'buyer', kyb: 'verified', stage: 'demo' },
  { seedKey: 'demo-lender', email: 'credit@meridian.example', company: 'Meridian Credit', role: 'lender', kyb: 'verified', stage: 'demo' },
  { seedKey: 'demo-provider', email: 'ops@northwind.example', company: 'Northwind Compute', role: 'provider', kyb: 'verified', stage: 'active', neocloudId: 'nc_northwind' },
  { seedKey: 'demo-admin', email: 'admin@dodona.markets', company: 'Dodona', role: 'admin', kyb: 'verified', stage: 'active' },
]);

// [neocloud, gpu, region, kind, days until start, window days]
const OFFER_PLAN = Object.freeze([
  ['nc_northwind', 'H100', 'US East', 'cap', 7, 7], ['nc_northwind', 'H100', 'US West', 'cap', 14, 14], ['nc_northwind', 'H100', 'US East', 'lock', 10, 7],
  ['nc_northwind', 'H200', 'US East', 'cap', 21, 14], ['nc_northwind', 'H200', 'US West', 'lock', 28, 28], ['nc_northwind', 'B200', 'US East', 'cap', 35, 14],
  ['nc_northwind', 'A100', 'US West', 'lock', 7, 28], ['nc_northwind', 'A100', 'US East', 'cap', 42, 28], ['nc_helix', 'H100', 'Europe', 'cap', 14, 14],
  ['nc_helix', 'H100', 'Europe', 'lock', 21, 28], ['nc_helix', 'B200', 'Europe', 'cap', 56, 28], ['nc_northwind', 'H100', 'US East', 'floor', 28, 28],
  ['nc_helix', 'H100', 'Europe', 'floor', 49, 28], ['nc_northwind', 'A100', 'US East', 'floor', 70, 14],
]);
const NOTES = Object.freeze({
  cap: 'Each hour you pay the lower of the cap and the supplier’s posted rate. Claim by the claim-by date.',
  floor: 'Indicative only. A price floor cannot be booked yet, so send a quote request.',
  lock: 'One fixed price per GPU-hour for the whole window. The deposit is held until delivery.',
});

// board strikes from the supplier's posted rate: caps at the +10% preset, floors 10% below
const STRIKE_FACTOR = Object.freeze({ cap: 1.1, floor: 0.9 });
const QUOTE_KIND = Object.freeze({ cap: 'cap', floor: 'floor_indicative', lock: 'fixed' });

// Each offer is a stored quote for 8 GPUs from its supplier, at the supplier's posted rate and the default claim-by.
function priceOffer(db, { neocloudId, gpu, region, kind, start, end }, nowMs) {
  const posted = sampleRateFor(neocloudId, gpu, region).rateMicro / 1e6;
  const strike = Math.round(posted * (STRIKE_FACTOR[kind] ?? 1) * 100) / 100;
  const quote = quoteStandIn(db, { kind: QUOTE_KIND[kind], supplierId: neocloudId, gpuModel: gpu, region, gpus: 8, windowStart: start, windowEnd: end,
    ...(kind === 'cap' ? { capRate: strike } : kind === 'floor' ? { floorRate: strike } : {}) }, { at: nowMs });
  return { strike: quote.strike, premium: quote.fee ? quote.fee.perGpuHour : 0, quoteId: quote.id };
}

/** One batch of fourteen offers with windows one to ten weeks after `nowMs`, each priced through the quote service. */
export function seedOffers(db, nowMs) {
  const midnight = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const at = new Date(nowMs).toISOString();
  for (const [neocloudId, gpu, region, kind, lead, length] of OFFER_PLAN) {
    const start = new Date(midnight + lead * DAY_MS).toISOString();
    const end = new Date(midnight + (lead + length) * DAY_MS).toISOString();
    const { strike, premium, quoteId } = priceOffer(db, { neocloudId, gpu, region, kind, start, end }, nowMs);
    insert(db, 'offers', { id: newId('of'), neocloud_id: neocloudId, gpu, config: 'SXM-IB', region, kind, start, end, strike, premium_per_gpu_hour: premium, min_gpus: 8, max_gpus: 128, note: NOTES[kind], quote_id: quoteId }, at);
  }
}

/** Adds a fresh batch when every offer on the board starts within a week (a long-running server keeps a live board). */
export function refreshOffers(db, nowMs) {
  const horizon = new Date(nowMs + 7 * DAY_MS).toISOString();
  if (!get(db, 'SELECT 1 AS x FROM offers WHERE start > ? LIMIT 1', horizon)) transaction(db, () => seedOffers(db, nowMs));
}

// Sample Labs' contracts on Northwind's H100 in US East: [kind, start day, window days, GPUs, claim { day, gpus } or null],
// days counted from the sample start. Run on the account clock for SAMPLE_CLOCK_DAYS, they end in a spread of states.
const SAMPLE_PLAN = Object.freeze([
  ['cap', 2, 3, 16, { day: 0.5, gpus: 8 }], // settled, after a partial claim
  ['cap', 3, 2, 8, null], // lapsed, never claimed
  ['cap', 9, 3, 8, { day: 7, gpus: 8 }], // delivering
  ['lock', 9, 7, 8, null], // fixed price, delivering
  ['cap', 12, 3, 8, { day: 9.5, gpus: 8 }], // claimed, window not started
  ['cap', 20, 7, 16, null], // booked, before claim-by: two nodes, so a part claim is possible
]);
export const SAMPLE_CLOCK_DAYS = 10;
const SAMPLE_MARKET = Object.freeze({ supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East' });

const accountRow = (db, id) => get(db, 'SELECT * FROM accounts WHERE id = ?', id);

/**
 * When the sample contracts start: SAMPLE_CLOCK_DAYS before `nowMs`, so the account clock ends at real time and the
 * shared rate feed is never written ahead of it. An older feed that starts later moves the start up to its first entry.
 */
function sampleStart(db, nowMs) {
  const wanted = nowMs - SAMPLE_CLOCK_DAYS * DAY_MS;
  const first = get(db, 'SELECT MIN(effective_at) AS at FROM rate_feed_entries WHERE supplier_id = ? AND gpu_model = ? AND region = ?', SAMPLE_MARKET.supplierId, SAMPLE_MARKET.gpuModel, SAMPLE_MARKET.region).at;
  return first ? Math.max(wanted, Date.parse(first)) : wanted;
}

/**
 * Sample Labs' orders as contracts, built by the real services on the account clock: each is quoted, paid and booked at
 * the sample start, claims happen on their days, and the clock then runs SAMPLE_CLOCK_DAYS on. Every time is counted
 * from the sample start (rounded up to the hour), so the plan holds for any start time. Each contract is built in its
 * own savepoint: one that fails is logged and left out, and never stops the rest of the seed.
 */
export function seedSampleOrders(db, account, { nowMs, logger = console }) {
  const startMs = sampleStart(db, nowMs);
  const baseMs = Math.ceil(startMs / HOUR_MS) * HOUR_MS;
  const at = d => new Date(baseMs + d * DAY_MS).toISOString();
  const seededAt = new Date(startMs).toISOString();
  update(db, 'accounts', { id: account.id }, { demo_now: seededAt });
  seedPostedRates(db, startMs);
  const posted = latestRate(db, SAMPLE_MARKET, startMs).rateMicro / 1e6;
  const claims = [];
  for (const [kind, start, length, gpus, claim] of SAMPLE_PLAN) {
    try {
      const contract = transaction(db, () => {
        const custom = { gpu: SAMPLE_MARKET.gpuModel, region: SAMPLE_MARKET.region, count: gpus, kind, start: at(start), end: at(start + length), ...(kind === 'cap' ? { strike: Math.round(posted * 110) / 100 } : {}) };
        return recordPaid(db, createOrder(db, accountRow(db, account.id), { custom }), { brand: 'Visa', last4: '4242', at: seededAt });
      });
      if (claim) claims.push({ at: at(claim.day), contractId: contract.id, gpus: claim.gpus });
    } catch (error) {
      logger.error(`[seed] A sample ${kind} contract was left out: ${error.code || error.message}`);
    }
  }
  for (const claim of claims.sort((a, b) => (a.at < b.at ? -1 : 1))) {
    try {
      transaction(db, () => {
        runAccount(db, accountRow(db, account.id), claim.at);
        update(db, 'accounts', { id: account.id }, { demo_now: claim.at });
        claimContract(db, claim.contractId, { gpus: claim.gpus, by: account.id }, { at: claim.at });
      });
    } catch (error) {
      logger.error(`[seed] A sample claim was left out: ${error.code || error.message}`);
    }
  }
  const end = new Date(Math.max(nowMs, startMs + SAMPLE_CLOCK_DAYS * DAY_MS)).toISOString();
  try {
    transaction(db, () => runAccount(db, accountRow(db, account.id), end));
  } catch (error) {
    logger.error(`[seed] The sample clock stopped early: ${error.code || error.message}`);
  }
  update(db, 'accounts', { id: account.id }, { demo_now: end });
  syncOrders(db, end);
}

/** Seeds everything once; later calls only top up the offer board. */
export function seedPlatform(db, { nowMs = Date.now(), password = DEMO_PASSWORD, logger = console } = {}) {
  // the compute pool's sample class has its own flag, so databases seeded before it existed get it too
  seedComputeClasses(db, new Date(nowMs).toISOString());
  // the stand-in neoclouds keep a current posted rate in the feed, on new and older databases alike
  // a new feed starts early enough for the sample contracts; then it is topped up to now
  seedPostedRates(db, nowMs - SAMPLE_CLOCK_DAYS * DAY_MS);
  seedPostedRates(db, nowMs);
  const at = new Date(nowMs).toISOString();
  // seeded neoclouds added later (the public supplier) appear on older databases too
  transaction(db, () => { for (const nc of NEOCLOUDS) if (!get(db, 'SELECT 1 AS x FROM neoclouds WHERE id = ?', nc.id)) createNeocloud(db, { ...nc, at }); });
  if (getMeta(db, SEED_FLAG)) return refreshOffers(db, nowMs);
  transaction(db, () => {
    const passwordHash = hashPasswordSync(password);
    for (const seed of SEEDED_ACCOUNTS) {
      if (get(db, 'SELECT 1 AS x FROM accounts WHERE email = ?', seed.email)) continue;
      const account = createAccount(db, { ...seed, passwordHash, at });
      if (seed.seedKey === 'demo-buyer') seedSamplesSafely(db, account, { nowMs, logger });
    }
    seedOffers(db, nowMs);
    setMeta(db, SEED_FLAG, at, at);
  });
}

/** Sample contracts never take down the seed: anything unexpected is logged and the account keeps what was built. */
function seedSamplesSafely(db, account, options) {
  try {
    transaction(db, () => seedSampleOrders(db, account, options));
  } catch (error) {
    options.logger.error(`[seed] The sample contracts were left out: ${error.code || error.message}`);
  }
}

/** Clears an account's demo state (closes the contracts it holds; orders, prints, emails, activity log, clock) and reseeds Sample Labs' contracts when it is that account. */
export function reseedAccount(db, account, { nowMs, logger = console }) {
  const at = new Date(nowMs).toISOString();
  transaction(db, () => {
    // contracts are kept for the ledger; the ones still open close and give their capacity back
    closeForReset(db, account.id, account.demo_now > at ? account.demo_now : at);
    for (const { ref } of all(db, 'SELECT ref FROM orders WHERE account_id = ?', account.id)) db.prepare('DELETE FROM events WHERE order_ref = ?').run(ref);
    db.prepare('DELETE FROM orders WHERE account_id = ?').run(account.id);
    db.prepare('DELETE FROM prints WHERE account_id = ?').run(account.id);
    db.prepare('DELETE FROM emails WHERE account_id = ?').run(account.id);
    db.prepare('DELETE FROM activity WHERE account_id = ?').run(account.id);
    update(db, 'accounts', { id: account.id }, { demo_now: at, scenario: 'market' }, at);
    if (account.seed_key === 'demo-buyer') seedSamplesSafely(db, get(db, 'SELECT * FROM accounts WHERE id = ?', account.id), { nowMs, logger });
  });
  return get(db, 'SELECT * FROM accounts WHERE id = ?', account.id);
}
