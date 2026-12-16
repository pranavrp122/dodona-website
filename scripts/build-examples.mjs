// Prices the pinned example inputs with the engine and writes data/examples.json, which the pages, guides and agent guide
// read. Fails (exit 1) when an example's fee is below its intrinsic value or its figures do not add up.
// node scripts/build-examples.mjs            writes the file
// node scripts/build-examples.mjs --check    only checks that the file is current
import { readFile, writeFile } from 'node:fs/promises';
import { buildExamples, checkExamples } from '../lib/examples.mjs';

const inputsUrl = new URL('../data/examples-inputs.json', import.meta.url);
const outputUrl = new URL('../data/examples.json', import.meta.url);
const checkOnly = process.argv.includes('--check');

const examples = buildExamples(JSON.parse(await readFile(inputsUrl, 'utf8')));
const failures = checkExamples(examples);
if (failures.length) {
  console.error(`The examples failed their checks. ${failures.join('. ')}.`);
  process.exit(1);
}
const json = `${JSON.stringify(examples, null, 2)}\n`;
if (checkOnly) {
  const current = await readFile(outputUrl, 'utf8').catch(() => '');
  if (current !== json) {
    console.error('data/examples.json is out of date. Run npm run build:examples.');
    process.exit(1);
  }
} else {
  await writeFile(outputUrl, json);
  console.log(`Wrote data/examples.json, main example fee ${examples.text['main.fee_total']} as of ${examples.text.as_of}.`);
}
