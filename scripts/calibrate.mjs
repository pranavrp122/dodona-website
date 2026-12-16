// Proposes model parameters from a posted-rate history: node scripts/calibrate.mjs rates.csv (columns date, rate).
// It only prints a proposal. Nothing is written to the parameter store.
import { readFile } from 'node:fs/promises';
import { calibrateCsv } from '../lib/rates/calibrate.mjs';

const file = process.argv[2];
if (!file) {
  console.error('Usage is node scripts/calibrate.mjs <rates.csv>, with one "date, rate" pair per line.');
  process.exit(2);
}

try {
  const result = calibrateCsv(await readFile(file, 'utf8'));
  if (!result.ok) {
    console.log(result.message);
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ status: 'proposed, not active', observations: result.observations, proposed: result.proposed, sources: result.sources, diagnostics: { ...result.diagnostics, flaggedWeeks: undefined } }, null, 2));
  }
} catch (error) {
  console.error(`Calibration failed. ${error.message}`);
  process.exitCode = 2;
}
