/**
 * The seeded stand-in suppliers and their sample posted rates. A public quote with no named supplier uses the stand-in
 * that posts a rate for that GPU model and region, the first by supplier id. Pure; safe to load as a browser module.
 */
import samples from '../../data/sample-posted-rates.json' with { type: 'json' };

export const SAMPLE_RATE_LABEL = samples.label;

export const STAND_IN_RATES = Object.freeze(samples.rates
  .map(r => Object.freeze({ supplierId: r.supplier_id, gpuModel: r.gpu_model, region: r.region, rateMicro: Math.round(r.rate_usd * 1e6) }))
  .sort((a, b) => a.supplierId.localeCompare(b.supplierId) || a.gpuModel.localeCompare(b.gpuModel) || a.region.localeCompare(b.region)));

export const STAND_IN_GPUS = Object.freeze([...new Set(STAND_IN_RATES.map(r => r.gpuModel))]);
export const STAND_IN_REGIONS = Object.freeze([...new Set(STAND_IN_RATES.map(r => r.region))]);

/** The stand-in that posts a rate for this GPU model and region, or null. */
export const standInFor = (gpuModel, region) => STAND_IN_RATES.find(r => r.gpuModel === gpuModel && r.region === region) ?? null;
