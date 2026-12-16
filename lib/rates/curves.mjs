/** Manual forward curves per supplier, GPU model and region (spec 4.3 `manual`), append-only. A quote uses `flat` unless one is in effect. */
import { get, insert, newId } from '../db.mjs';
import { invalid, number, text } from '../validate.mjs';

function checkPoints(points) {
  if (!Array.isArray(points) || points.length === 0 || points.length > 50) throw invalid('A manual curve needs between 1 and 50 points.');
  return points.map((point, i) => {
    if (!Array.isArray(point) || point.length !== 2) throw invalid('Each curve point is [days ahead, multiplier].');
    const [days, multiplier] = point;
    number(days, 'Days ahead', { min: 0, max: 3650 });
    number(multiplier, 'Multiplier', { min: Number.MIN_VALUE, max: 10 });
    if (i > 0 && days <= points[i - 1][0]) throw invalid('Manual curve points must be in increasing order of days ahead.');
    return [days, multiplier];
  });
}

const iso = value => new Date(value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value)).toISOString();

/** Appends a manual curve that takes effect at `effectiveFrom` (default now). Earlier curves stay as they were. */
export function publishCurve(db, { supplierId, gpuModel, region, points, effectiveFrom }, at = new Date().toISOString()) {
  const created = iso(at);
  const row = {
    id: newId('fc'), supplier_id: text(supplierId, 'Supplier'), gpu_model: text(gpuModel, 'GPU model'), region: text(region, 'Region'),
    points_json: JSON.stringify(checkPoints(points)), effective_from: iso(effectiveFrom ?? created),
  };
  insert(db, 'forward_curves', row, created);
  return { id: row.id, points: JSON.parse(row.points_json), effectiveFrom: row.effective_from };
}

/** The points of the curve in effect at `at`, or null when the supplier has none (the forward is then flat). */
export function activeCurve(db, { supplierId, gpuModel, region }, at) {
  const row = get(db, 'SELECT points_json FROM forward_curves WHERE supplier_id = ? AND gpu_model = ? AND region = ? AND effective_from <= ? ORDER BY effective_from DESC, rowid DESC LIMIT 1',
    supplierId, gpuModel, region, iso(at));
  return row ? JSON.parse(row.points_json) : null;
}
