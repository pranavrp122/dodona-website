/**
 * A quote priced in the browser when the pricing service does not answer, and in the standalone preview. It runs the
 * same engine through the same input builder as the server, on the stand-in's sample posted rate and the section 5
 * defaults (what the server uses when nothing is stored). Nothing is stored. Pure apart from the time passed in.
 */
import { assembleParams, engineInput, runEngine, quoteSummary } from './quote-terms.mjs';
import { standInFor } from './stand-ins.mjs';

/** request as for the quote service: { kind, gpuModel, region, gpus, windowStart, windowEnd, claimBy?, capRate?, floorRate? }. */
export function offlineQuote(request, nowMs) {
  const standIn = standInFor(request.gpuModel, request.region);
  if (!standIn) throw new RangeError(`No supplier posts a rate for ${request.gpuModel} in ${request.region}.`);
  const params = assembleParams({ supplierId: standIn.supplierId, gpuModel: standIn.gpuModel, region: standIn.region });
  const input = engineInput(request, { asOf: nowMs, rateMicro: standIn.rateMicro }, params);
  const output = runEngine(request.kind, input);
  return { ...quoteSummary({ kind: request.kind, input, output, supplierId: standIn.supplierId, gpuModel: standIn.gpuModel, region: standIn.region, rateMicro: standIn.rateMicro, rateAsOf: null }), offline: true };
}
