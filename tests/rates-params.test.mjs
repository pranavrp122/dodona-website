// Parameter store: section 5 defaults with their sources, immutable versioned rows, effective times and a stable params_version.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, all } from '../lib/db.mjs';
import { writeModelParams, writeSupplierParams, activeModelParams, activeSupplierParams, resolveParams } from '../lib/rates/params-store.mjs';
import { PARAMS_VERSION } from '../lib/booking/config.mjs';

const H100 = { gpuModel: 'H100', region: 'US East' };
const SUPPLIER = { supplierId: 'nc_northwind', ...H100 };
const NOW = '2026-12-12T15:00:00.000Z';
const CALIBRATED = { sigma: 0.42, kappa: 2.1, lam: 1.5, mu_j: 0.04, delta_j: 0.12 };

test('with nothing stored every value is the section 5 default with its source', () => {
  const db = openDatabase(':memory:');
  const r = resolveParams(db, { ...SUPPLIER, at: NOW });
  assert.deepEqual(r.modelParams, { sigma: 0.5, kappa: 1.0, lam: 2.0, mu_j: 0.05, delta_j: 0.1 });
  assert.deepEqual(r.commercialParams, { p_no_show: 0.25, loss_max: 0.35, tau_days: 5, supplier_markup: 0.1, forward_margin: 0.03, deposit_rate: 0.1, take: 0.15, min_fee: 0.005 });
  assert.equal(r.sources.sigma, 'placeholder');
  assert.equal(r.sources.p_no_show, 'placeholder');
  assert.equal(r.sources.take, 'site');
  assert.equal(r.sources.min_fee, 'placeholder');
  assert.equal(r.placeholders, true);
  assert.match(r.paramsVersion, /^model:H100\/US East@default;supplier:nc_northwind\[p_no_show@default,.*\];defaults:/);
  db.close();
});

test('each write appends the next version and leaves older rows exactly as they were', () => {
  const db = openDatabase(':memory:');
  const first = writeModelParams(db, { ...H100, params: CALIBRATED, source: 'calibrated', effectiveFrom: '2026-12-01T00:00:00Z' }, '2026-12-01T00:00:00Z');
  const before = all(db, 'SELECT * FROM model_params');
  const second = writeModelParams(db, { ...H100, params: { ...CALIBRATED, sigma: 0.6 }, source: 'manual', effectiveFrom: '2026-12-10T00:00:00Z' }, '2026-12-10T00:00:00Z');
  assert.equal(first.version, 1);
  assert.equal(second.version, 2);
  assert.deepEqual(all(db, 'SELECT * FROM model_params WHERE version = 1'), before, 'version 1 is unchanged');
  assert.equal(writeModelParams(db, { gpuModel: 'H100', region: 'Europe', params: CALIBRATED, source: 'manual' }, NOW).version, 1, 'versions count per GPU model and region');
  const sp = writeSupplierParams(db, { supplierId: 'nc_northwind', values: { p_no_show: 0.2, loss_max: 0.3 }, source: 'manual', effectiveFrom: '2026-12-01T00:00:00Z' }, '2026-12-01T00:00:00Z');
  assert.deepEqual(sp.map(r => [r.name, r.version]), [['p_no_show', 1], ['loss_max', 1]]);
  assert.equal(writeSupplierParams(db, { supplierId: 'nc_northwind', values: { p_no_show: 0.22 }, source: 'calibrated' }, NOW)[0].version, 2);
  db.close();
});

test('rows are immutable in the database too', () => {
  const db = openDatabase(':memory:');
  writeModelParams(db, { ...H100, params: CALIBRATED, source: 'calibrated' }, NOW);
  writeSupplierParams(db, { supplierId: 'nc_northwind', values: { tau_days: 3 }, source: 'manual' }, NOW);
  for (const table of ['model_params', 'supplier_params']) {
    assert.throws(() => db.exec(`UPDATE ${table} SET source = 'manual'`), /cannot be changed or removed/);
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /cannot be changed or removed/);
  }
  db.close();
});

test('the active row is the one in effect at the given time, newest version on a tie', () => {
  const db = openDatabase(':memory:');
  writeModelParams(db, { ...H100, params: CALIBRATED, source: 'calibrated', effectiveFrom: '2026-12-01T00:00:00Z' }, '2026-11-30T00:00:00Z');
  writeModelParams(db, { ...H100, params: { ...CALIBRATED, sigma: 0.7 }, source: 'manual', effectiveFrom: '2026-12-20T00:00:00Z' }, '2026-12-02T00:00:00Z');
  assert.equal(activeModelParams(db, { ...H100, at: '2026-11-15T00:00:00Z' }).source, 'placeholder', 'before any row, the default');
  assert.equal(activeModelParams(db, { ...H100, at: NOW }).params.sigma, 0.42);
  assert.equal(activeModelParams(db, { ...H100, at: '2026-12-21T00:00:00Z' }).params.sigma, 0.7, 'a future-dated row takes over on its date');
  writeModelParams(db, { ...H100, params: { ...CALIBRATED, sigma: 0.45 }, source: 'manual', effectiveFrom: '2026-12-01T00:00:00Z' }, '2026-12-03T00:00:00Z');
  assert.deepEqual([activeModelParams(db, { ...H100, at: NOW }).params.sigma, activeModelParams(db, { ...H100, at: NOW }).version], [0.45, 3]);
  writeSupplierParams(db, { supplierId: 'nc_northwind', values: { p_no_show: 0.2 }, source: 'calibrated', effectiveFrom: '2026-12-05T00:00:00Z' }, NOW);
  const s = activeSupplierParams(db, { supplierId: 'nc_northwind', at: NOW });
  assert.deepEqual([s.values.p_no_show, s.sources.p_no_show, s.versions.p_no_show], [0.2, 'calibrated', 1]);
  assert.deepEqual([s.values.loss_max, s.sources.loss_max, s.versions.loss_max], [0.35, 'placeholder', null]);
  assert.equal(activeSupplierParams(db, { supplierId: 'nc_northwind', at: '2026-12-04T00:00:00Z' }).values.p_no_show, 0.25);
  db.close();
});

test('params_version names exactly the rows used and is stable for the same inputs', () => {
  const db = openDatabase(':memory:');
  writeModelParams(db, { ...H100, params: CALIBRATED, source: 'calibrated', effectiveFrom: '2026-12-01T00:00:00Z' }, '2026-12-01T00:00:00Z');
  writeSupplierParams(db, { supplierId: 'nc_northwind', values: { p_no_show: 0.2 }, source: 'calibrated', effectiveFrom: '2026-12-01T00:00:00Z' }, '2026-12-01T00:00:00Z');
  const a = resolveParams(db, { ...SUPPLIER, at: NOW });
  assert.equal(a.paramsVersion, resolveParams(db, { ...SUPPLIER, at: NOW }).paramsVersion);
  assert.equal(a.paramsVersion, 'model:H100/US East@v1;supplier:nc_northwind[p_no_show@v1,loss_max@default,tau_days@default,supplier_markup@default,forward_margin@default,deposit_rate@default];defaults:' + PARAMS_VERSION);
  assert.equal(a.sources.sigma, 'calibrated');
  writeModelParams(db, { ...H100, params: CALIBRATED, source: 'calibrated', effectiveFrom: '2026-12-20T00:00:00Z' }, NOW);
  assert.equal(resolveParams(db, { ...SUPPLIER, at: NOW }).paramsVersion, a.paramsVersion, 'a row not yet in effect changes nothing');
  assert.match(resolveParams(db, { ...SUPPLIER, at: '2026-12-21T00:00:00Z' }).paramsVersion, /^model:H100\/US East@v2;/);
  db.close();
});

test('writes are validated', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => writeModelParams(db, { ...H100, params: CALIBRATED, source: 'site' }), e => e.code === 'invalid');
  assert.throws(() => writeModelParams(db, { ...H100, params: { ...CALIBRATED, sigma: -1 }, source: 'manual' }), e => e.code === 'invalid');
  assert.throws(() => writeModelParams(db, { ...H100, params: { sigma: 0.5 }, source: 'manual' }), e => e.code === 'invalid');
  assert.throws(() => writeModelParams(db, { ...H100, params: { ...CALIBRATED, theta: 1 }, source: 'manual' }), e => e.code === 'invalid');
  assert.throws(() => writeSupplierParams(db, { supplierId: 'nc_northwind', values: { p_no_show: 1.5 }, source: 'manual' }), e => e.code === 'invalid');
  assert.throws(() => writeSupplierParams(db, { supplierId: 'nc_northwind', values: { take: 0.1 }, source: 'manual' }), e => e.code === 'invalid', 'take is not a supplier parameter');
  assert.throws(() => writeSupplierParams(db, { supplierId: 'nc_northwind', values: {}, source: 'manual' }), e => e.code === 'invalid');
  assert.equal(all(db, 'SELECT id FROM model_params').length + all(db, 'SELECT id FROM supplier_params').length, 0);
  db.close();
});
