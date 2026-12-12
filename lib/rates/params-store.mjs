/** Parameter store (spec 5, WS2 item 4): immutable versioned model and supplier parameters, with section 5 defaults as the fallback. */
import { all, get, insert, newId, transaction } from '../db.mjs';
import { invalid, number, text } from '../validate.mjs';

export const PARAM_SOURCES = Object.freeze(['placeholder', 'calibrated', 'manual']);

// Section 5 defaults with their sources. Their eventual home is lib/booking/config.mjs; until it exists they live here.
const DEFAULTS = Object.freeze({
  version: 'spec5-2026-12-12',
  model: Object.freeze({ sigma: 0.50, kappa: 1.0, lam: 2.0, mu_j: 0.05, delta_j: 0.10 }),
  supplier: Object.freeze({ p_no_show: 0.25, loss_max: 0.35, tau_days: 5, supplier_markup: 0.10, forward_margin: 0.03, deposit_rate: 0.10 }),
  platform: Object.freeze({ take: { value: 0.15, source: 'site' }, min_fee: { value: 0.005, source: 'placeholder' } }),
});
export const PARAM_DEFAULTS = DEFAULTS;

export const MODEL_PARAM_NAMES = Object.freeze(Object.keys(DEFAULTS.model));
export const SUPPLIER_PARAM_NAMES = Object.freeze(Object.keys(DEFAULTS.supplier));

const MODEL_LIMITS = { sigma: { min: 0 }, kappa: { min: 0 }, lam: { min: 0 }, mu_j: {}, delta_j: { min: 0 } };
const SUPPLIER_LIMITS = {
  p_no_show: { min: 0, max: 1 }, loss_max: { min: 0, max: 1 }, tau_days: { min: Number.MIN_VALUE }, supplier_markup: { min: 0 },
  forward_margin: { min: 0 }, deposit_rate: { min: 0, max: 1 },
};

const isoTime = (value, name) => {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw invalid(`${name} must be a valid time.`);
  return new Date(ms).toISOString();
};

const source = value => {
  if (!PARAM_SOURCES.includes(value)) throw invalid(`Source must be one of ${PARAM_SOURCES.join(', ')}.`);
  return value;
};

/** Appends the next version of the model parameters for a GPU model and region. Older versions are never touched. */
export function writeModelParams(db, { gpuModel, region, params = {}, source: src, effectiveFrom }, at = new Date().toISOString()) {
  const extra = Object.keys(params).filter(name => !MODEL_PARAM_NAMES.includes(name));
  if (extra.length) throw invalid(`Unknown model parameter ${extra[0]}.`);
  const row = { gpu_model: text(gpuModel, 'GPU model'), region: text(region, 'Region'), source: source(src) };
  for (const name of MODEL_PARAM_NAMES) row[name] = number(params[name], name, MODEL_LIMITS[name]);
  const created = isoTime(at, 'Created time');
  row.effective_from = isoTime(effectiveFrom ?? created, 'Effective from');
  return transaction(db, () => {
    const version = get(db, 'SELECT COALESCE(MAX(version), 0) + 1 AS n FROM model_params WHERE gpu_model = ? AND region = ?', row.gpu_model, row.region).n;
    return insert(db, 'model_params', { id: newId('mp'), version, ...row }, created);
  });
}

/** Appends the next version of each given supplier parameter in one transaction. Older versions are never touched. */
export function writeSupplierParams(db, { supplierId, values = {}, source: src, effectiveFrom }, at = new Date().toISOString()) {
  const supplier = text(supplierId, 'Supplier');
  const names = Object.keys(values);
  if (!names.length) throw invalid('Give at least one supplier parameter.');
  for (const name of names) {
    if (!SUPPLIER_PARAM_NAMES.includes(name)) throw invalid(`Unknown supplier parameter ${name}.`);
    number(values[name], name, SUPPLIER_LIMITS[name]);
  }
  const kind = source(src);
  const created = isoTime(at, 'Created time');
  const effective = isoTime(effectiveFrom ?? created, 'Effective from');
  return transaction(db, () => names.map(name => {
    const version = get(db, 'SELECT COALESCE(MAX(version), 0) + 1 AS n FROM supplier_params WHERE supplier_id = ? AND name = ?', supplier, name).n;
    return insert(db, 'supplier_params', { id: newId('sp'), supplier_id: supplier, name, version, value: values[name], source: kind, effective_from: effective }, created);
  }));
}

/** The model parameters in effect at `at`: the row with the latest effective_from at or before it, newest version on a tie. */
export function activeModelParams(db, { gpuModel, region, at = Date.now() }) {
  const row = get(db, 'SELECT * FROM model_params WHERE gpu_model = ? AND region = ? AND effective_from <= ? ORDER BY effective_from DESC, version DESC LIMIT 1',
    text(gpuModel, 'GPU model'), text(region, 'Region'), isoTime(at, 'Time'));
  if (!row) return { params: { ...DEFAULTS.model }, source: 'placeholder', version: null, effectiveFrom: null };
  return { params: Object.fromEntries(MODEL_PARAM_NAMES.map(name => [name, row[name]])), source: row.source, version: row.version, effectiveFrom: row.effective_from };
}

/** Each supplier parameter in effect at `at`, by the same rule, or its section 5 default with source placeholder. */
export function activeSupplierParams(db, { supplierId, at = Date.now() }) {
  const rows = all(db, 'SELECT * FROM supplier_params WHERE supplier_id = ? AND effective_from <= ? ORDER BY name, effective_from DESC, version DESC',
    text(supplierId, 'Supplier'), isoTime(at, 'Time'));
  const values = {};
  const sources = {};
  const versions = {};
  for (const name of SUPPLIER_PARAM_NAMES) {
    const row = rows.find(r => r.name === name);
    values[name] = row ? row.value : DEFAULTS.supplier[name];
    sources[name] = row ? row.source : 'placeholder';
    versions[name] = row ? row.version : null;
  }
  return { values, sources, versions };
}

const tag = version => (version == null ? 'default' : `v${version}`);

/**
 * Everything a quote needs for one supplier, GPU model and region at `at`: model params, commercial params (spec 4.1),
 * the source of each value, and a params_version string naming exactly which rows (or defaults) were used.
 */
export function resolveParams(db, { supplierId, gpuModel, region, at = Date.now() }) {
  const model = activeModelParams(db, { gpuModel, region, at });
  const supplier = activeSupplierParams(db, { supplierId, at });
  const platform = Object.fromEntries(Object.entries(DEFAULTS.platform).map(([name, p]) => [name, p.value]));
  const sources = {
    ...Object.fromEntries(MODEL_PARAM_NAMES.map(name => [name, model.source])),
    ...supplier.sources,
    ...Object.fromEntries(Object.entries(DEFAULTS.platform).map(([name, p]) => [name, p.source])),
  };
  // platform values always come from the defaults, so the defaults tag is always part of the version string
  const paramsVersion = [
    `model:${gpuModel}/${region}@${tag(model.version)}`,
    `supplier:${supplierId}[${SUPPLIER_PARAM_NAMES.map(name => `${name}@${tag(supplier.versions[name])}`).join(',')}]`,
    `defaults:${DEFAULTS.version}`,
  ].join(';');
  return {
    modelParams: model.params,
    commercialParams: { ...supplier.values, ...platform },
    sources,
    placeholders: Object.values(sources).includes('placeholder'),
    paramsVersion,
  };
}
