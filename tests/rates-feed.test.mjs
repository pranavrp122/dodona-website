// Supplier posted-rate feed: lookups in time, append-only storage, staleness, billing refusing indicative entries, and seeding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, all } from '../lib/db.mjs';
import { publishRate, rateAt, latestRate, freshRate, billingRateAt, referenceRateProvider, newestEntry } from '../lib/rates/feed.mjs';
import { seedPostedRates, SAMPLE_POSTED_RATES } from '../lib/rates/neocloud-rates.mjs';
import { NEOCLOUDS } from '../lib/seed.mjs';

const KEY = { supplierId: 'nc_test', gpuModel: 'H100', region: 'US East' };
const T1 = '2026-12-01T00:00:00.000Z';
const T2 = '2026-12-05T00:00:00.000Z';
const HOUR = 3600 * 1000;

function feedWithTwoEntries() {
  const db = openDatabase(':memory:');
  publishRate(db, { ...KEY, rateMicro: 3_000_000, effectiveAt: T1, label: 'first' }, T1);
  publishRate(db, { ...KEY, rateMicro: 3_190_000, effectiveAt: T2, label: 'second' }, T2);
  return db;
}

test('rateAt returns nothing before the first entry, the earlier entry between them and the later one after', () => {
  const db = feedWithTwoEntries();
  assert.equal(rateAt(db, KEY, '2026-11-30T23:59:59.999Z'), null);
  assert.equal(rateAt(db, KEY, T1).rateMicro, 3_000_000, 'an entry is in effect from its own effective time');
  assert.equal(rateAt(db, KEY, '2026-12-03T12:00:00Z').rateMicro, 3_000_000);
  assert.equal(rateAt(db, KEY, '2026-12-04T23:59:59.999Z').rateMicro, 3_000_000);
  assert.equal(rateAt(db, KEY, T2).rateMicro, 3_190_000);
  assert.equal(rateAt(db, KEY, '2027-01-01T00:00:00Z').rateMicro, 3_190_000);
  assert.equal(latestRate(db, KEY, '2026-12-06T00:00:00Z').label, 'second');
  assert.equal(rateAt(db, { ...KEY, region: 'US West' }, T2), null, 'regions are separate feeds');
  db.close();
});

test('the feed is append-only: rows cannot be changed or removed, and history cannot be backdated', () => {
  const db = feedWithTwoEntries();
  assert.throws(() => db.exec('UPDATE rate_feed_entries SET rate_micro = 1'), /cannot be changed or removed/);
  assert.throws(() => db.exec('DELETE FROM rate_feed_entries'), /cannot be changed or removed/);
  assert.throws(() => publishRate(db, { ...KEY, rateMicro: 2_000_000, effectiveAt: '2026-12-03T00:00:00Z' }), e => e.code === 'rate_backdated');
  assert.throws(() => publishRate(db, { ...KEY, rateMicro: 2_000_000, effectiveAt: T2 }), e => e.code === 'rate_backdated');
  assert.deepEqual(all(db, 'SELECT rate_micro FROM rate_feed_entries ORDER BY effective_at').map(r => r.rate_micro), [3_000_000, 3_190_000]);
  db.close();
});

test('rates must be positive whole micro-dollars', () => {
  const db = openDatabase(':memory:');
  for (const rateMicro of [0, -1, 3.19, 3_190_000.5, '3190000', null]) {
    assert.throws(() => publishRate(db, { ...KEY, rateMicro, effectiveAt: T1 }), e => e.code === 'invalid', String(rateMicro));
  }
  assert.throws(() => db.prepare("INSERT INTO rate_feed_entries (id, supplier_id, gpu_model, region, rate_micro, effective_at, created_at, updated_at) VALUES ('x', 's', 'g', 'r', 3.5, ?, ?, ?)").run(T1, T1, T1), /CHECK/);
  db.close();
});

test('staleness accepts a rate up to max_rate_age_hours old and rejects an older one or none with RATE_STALE', () => {
  const db = feedWithTwoEntries();
  const at = ms => new Date(Date.parse(T2) + ms).toISOString();
  assert.equal(freshRate(db, KEY, { at: at(24 * HOUR) }).rateMicro, 3_190_000, 'exactly 24 hours is still fresh');
  assert.throws(() => freshRate(db, KEY, { at: at(25 * HOUR) }), e => e.code === 'RATE_STALE' && e.status === 422);
  assert.equal(freshRate(db, KEY, { at: at(25 * HOUR), maxRateAgeHours: 48 }).rateMicro, 3_190_000, 'the limit comes from config');
  assert.throws(() => freshRate(db, KEY, { at: at(2 * HOUR), maxRateAgeHours: 1 }), e => e.code === 'RATE_STALE');
  assert.throws(() => freshRate(db, { ...KEY, gpuModel: 'B200' }, { at: T2 }), e => e.code === 'RATE_STALE', 'no rate at all is stale');
  const provider = referenceRateProvider(db, { maxRateAgeHours: 24 });
  assert.equal(provider.type, 'supplier_posted');
  assert.throws(() => provider.fresh(KEY, at(25 * HOUR)), e => e.code === 'RATE_STALE');
  db.close();
});

test('indicative entries feed the forward but never reach billing', () => {
  const db = openDatabase(':memory:');
  const fixed = { supplierId: 'nc_fixed', gpuModel: 'H100', region: 'Europe' };
  publishRate(db, { ...fixed, rateMicro: 3_190_000, indicative: true, effectiveAt: T1 }, T1);
  assert.equal(latestRate(db, fixed, T2).indicative, true, 'the forward can read it');
  assert.throws(() => billingRateAt(db, fixed, T2), e => e.code === 'RATE_INDICATIVE');
  publishRate(db, { ...KEY, rateMicro: 3_190_000, effectiveAt: T1 }, T1);
  publishRate(db, { ...KEY, rateMicro: 3_300_000, indicative: true, effectiveAt: T2 }, T2);
  assert.equal(billingRateAt(db, KEY, '2026-12-02T00:00:00Z').rateMicro, 3_190_000);
  assert.throws(() => billingRateAt(db, KEY, '2026-12-06T00:00:00Z'), e => e.code === 'RATE_INDICATIVE', 'not even by falling back to an older entry');
  assert.throws(() => billingRateAt(db, KEY, '2026-11-01T00:00:00Z'), e => e.code === 'RATE_MISSING');
  db.close();
});

test('seeding posts a current rate for every seeded neocloud GPU and region, H100 at $3.19, and reposts only when due', () => {
  const db = openDatabase(':memory:');
  const now = Date.parse('2026-12-12T15:00:00Z');
  const seeded = NEOCLOUDS.flatMap(nc => nc.capacity.map(([gpu, region]) => `${nc.id}|${gpu}|${region}`)).sort();
  assert.deepEqual(SAMPLE_POSTED_RATES.map(r => `${r.supplierId}|${r.gpuModel}|${r.region}`).sort(), seeded);
  assert.equal(seedPostedRates(db, now), seeded.length);
  for (const rate of SAMPLE_POSTED_RATES) assert.equal(freshRate(db, rate, { at: now }).rateMicro, rate.rateMicro);
  assert.equal(newestEntry(db, { supplierId: 'nc_northwind', gpuModel: 'H100', region: 'US East' }).rateMicro, 3_190_000);
  assert.ok(all(db, 'SELECT label FROM rate_feed_entries').every(r => r.label === 'sample posted rate'));
  assert.equal(seedPostedRates(db, now + 11 * HOUR), 0, 'nothing new within 12 hours');
  assert.equal(seedPostedRates(db, now - 48 * HOUR), 0, 'an earlier clock never backdates the feed');
  assert.equal(seedPostedRates(db, now + 12 * HOUR), seeded.length, 'reposted after 12 hours, so the rate never goes stale');
  assert.equal(all(db, 'SELECT id FROM rate_feed_entries').length, 2 * seeded.length);
  db.close();
});
