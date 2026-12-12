/**
 * The seeded stand-in suppliers and their sample posted rates. A public quote with no named supplier (the calculator,
 * GET /api/quote, the agent tools, the generated examples) uses the public supplier, a seeded neocloud with no login
 * account, so no key anyone can get can move the prices everyone sees. Pure; safe to load as a browser module.
 */
import samples from '../../data/sample-posted-rates.json' with { type: 'json' };

export const SAMPLE_RATE_LABEL = samples.label;
export const PUBLIC_SUPPLIER_ID = samples.public_supplier;

const byKey = (a, b) => a.supplierId.localeCompare(b.supplierId) || a.gpuModel.localeCompare(b.gpuModel) || a.region.localeCompare(b.region);

/** Every seeded supplier's sample posted rate, the public supplier's included. */
export const SAMPLE_RATES = Object.freeze(samples.rates
  .map(r => Object.freeze({ supplierId: r.supplier_id, gpuModel: r.gpu_model, region: r.region, rateMicro: Math.round(r.rate_usd * 1e6) }))
  .sort(byKey));

/** The public supplier's sample posted rates: the only rates a quote with no named supplier is priced on. */
export const STAND_IN_RATES = Object.freeze(SAMPLE_RATES.filter(r => r.supplierId === PUBLIC_SUPPLIER_ID));

export const STAND_IN_GPUS = Object.freeze([...new Set(STAND_IN_RATES.map(r => r.gpuModel))]);
export const STAND_IN_REGIONS = Object.freeze([...new Set(STAND_IN_RATES.map(r => r.region))]);

/** The public supplier's rate for this GPU model and region, or null. */
export const standInFor = (gpuModel, region) => STAND_IN_RATES.find(r => r.gpuModel === gpuModel && r.region === region) ?? null;

/** A seeded supplier's sample rate for one GPU model and region, or null. */
export const sampleRateFor = (supplierId, gpuModel, region) => SAMPLE_RATES.find(r => r.supplierId === supplierId && r.gpuModel === gpuModel && r.region === region) ?? null;
