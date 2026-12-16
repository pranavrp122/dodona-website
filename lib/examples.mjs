/**
 * Worked examples for the site, the guides and the agent guide, priced by the engine from pinned inputs
 * (data/examples-inputs.json) on the public supplier's parameters. Every dollar figure an example shows comes from here.
 * Pure: no I/O and no clock. scripts/build-examples.mjs writes the result to data/examples.json.
 */
import { assembleParams, engineInput, runEngine } from './booking/quote-terms.mjs';
import { PUBLIC_SUPPLIER_ID } from './booking/stand-ins.mjs';
import { FEE_RATES } from './booking/config.mjs';
import { formatDollars, roundHalfUp, splitHalfUp, toMicro } from './money.mjs';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const cents = micro => roundHalfUp(micro / 10_000);
const money = micro => formatDollars(micro, 2);
const rate = dollars => formatDollars(toMicro(dollars), 2);
const count = n => n.toLocaleString('en-US');
const dateText = iso => new Date(iso).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

function priceMain(inputs, overrides = {}) {
  const m = { ...inputs.main, ...overrides };
  const params = assembleParams({ supplierId: PUBLIC_SUPPLIER_ID, gpuModel: m.gpu_model, region: m.region });
  const terms = { kind: overrides.kind ?? 'cap', gpus: m.gpus, windowStart: m.window_start, windowEnd: m.window_end, claimBy: m.claim_by, capRate: m.cap_rate };
  const input = engineInput(terms, { asOf: inputs.as_of, rateMicro: toMicro(m.posted_rate) }, params);
  return { input, output: runEngine(terms.kind, input) };
}

function scenario(gpuHours, capRate, feeMicro, postedRate) {
  const billedRate = Math.min(capRate, postedRate);
  const compute = roundHalfUp(toMicro(billedRate) * gpuHours);
  const withoutCap = roundHalfUp(toMicro(postedRate) * gpuHours);
  const split = splitHalfUp(compute, FEE_RATES.delivered_fee_rate);
  return { posted_rate: postedRate, billed_rate: billedRate, compute, total: compute + feeMicro, without_cap: withoutCap, saving: withoutCap - compute - feeMicro, platform_compute: split.platform, supplier_compute: split.supplier };
}

/** Prices every example. Returns { as_of, model_id, params_version, values (numbers, money in micro-dollars), text (display strings) }. */
export function buildExamples(inputs) {
  const { input, output } = priceMain(inputs);
  const early = priceMain(inputs, { claim_by: inputs.early_claim.claim_by }).output;
  const fixed = priceMain(inputs, { kind: 'fixed', gpus: inputs.fixed.gpus }).output;
  const gpuHours = output.quantity_gpu_hours;
  const priceCapPart = roundHalfUp(output.fee_total_micro * output.option_share);
  const transferPrice = toMicro(inputs.transfer.price);
  const transferSplit = splitHalfUp(transferPrice, FEE_RATES.resale_fee_rate);
  const fixedCompute = roundHalfUp(fixed.quantity_gpu_hours * fixed.fixed_rate_micro);
  const values = {
    main: {
      gpu_model: inputs.main.gpu_model, region: inputs.main.region, gpus: inputs.main.gpus, gpu_hours: gpuHours,
      window_days: (Date.parse(inputs.main.window_end) - Date.parse(inputs.main.window_start)) / DAY_MS, claim_lead_days: output.lead_days,
      posted_rate: inputs.main.posted_rate, cap_rate: input.cap_rate, fee_total: output.fee_total_micro, fee_per_gpu_hour: output.gross,
      price_cap_part: priceCapPart, reservation_part: output.fee_total_micro - priceCapPart,
      platform_fee: output.platform_fee_micro, supplier_fee: output.supplier_fee_micro, break_even: output.break_even, intrinsic: output.intrinsic,
      scenarios: Object.fromEntries(Object.entries(inputs.main.scenarios).map(([name, s]) => [name, scenario(gpuHours, input.cap_rate, output.fee_total_micro, s.posted_rate)])),
    },
    // the saving is the difference of the two fees as shown, in cents, so the figures on the page add up
    early_claim: { claim_lead_days: early.lead_days, fee_total: early.fee_total_micro, fee_per_gpu_hour: early.gross, saving_vs_main: (cents(output.fee_total_micro) - cents(early.fee_total_micro)) * 10_000 },
    fixed: { gpus: inputs.fixed.gpus, fixed_rate_micro: fixed.fixed_rate_micro, deposit: fixed.deposit_micro, compute: fixedCompute },
    transfer: { price: transferPrice, platform: transferSplit.platform, seller: transferSplit.supplier },
  };
  const { main, early_claim: e, fixed: f, transfer: tr } = values;
  const text = {
    as_of: dateText(inputs.as_of),
    'main.gpu_model': main.gpu_model, 'main.gpus': count(main.gpus), 'main.gpu_hours': count(main.gpu_hours), 'main.window_days': count(main.window_days),
    'main.claim_lead_days': count(main.claim_lead_days), 'main.posted_rate': rate(main.posted_rate), 'main.cap_rate': rate(main.cap_rate),
    'main.fee_total': money(main.fee_total), 'main.fee_per_gpu_hour': formatDollars(toMicro(main.fee_per_gpu_hour), 4),
    'main.price_cap_part': money(main.price_cap_part), 'main.reservation_part': money(main.reservation_part),
    'main.platform_fee': money(main.platform_fee), 'main.supplier_fee': money(main.supplier_fee), 'main.break_even': rate(main.break_even),
    ...Object.fromEntries(Object.entries(main.scenarios).flatMap(([name, s]) => [
      [`main.${name}.posted_rate`, rate(s.posted_rate)], [`main.${name}.billed_rate`, rate(s.billed_rate)], [`main.${name}.compute`, money(s.compute)],
      [`main.${name}.total`, money(s.total)], [`main.${name}.without_cap`, money(s.without_cap)], [`main.${name}.saving`, money(Math.abs(s.saving))],
      [`main.${name}.platform_compute`, money(s.platform_compute)], [`main.${name}.supplier_compute`, money(s.supplier_compute)],
    ])),
    'early_claim.claim_lead_days': count(e.claim_lead_days), 'early_claim.fee_total': money(e.fee_total), 'early_claim.saving_vs_main': money(e.saving_vs_main),
    'fixed.fixed_rate': money(f.fixed_rate_micro), 'fixed.deposit': money(f.deposit), 'fixed.compute': money(f.compute),
    'transfer.price': money(tr.price), 'transfer.platform': money(tr.platform), 'transfer.seller': money(tr.seller),
  };
  return { as_of: inputs.as_of, model_id: output.model_id, params_version: output.params_version, values, text };
}

/**
 * The checks every build runs: each cap example's fee is at or above its intrinsic value, and every set of figures that
 * a page adds up adds up, both in micro-dollars and in the cents the pages show. Returns a list of failures.
 */
export function checkExamples({ values }) {
  const failures = [];
  const expect = (ok, what) => { if (!ok) failures.push(what); };
  const sumsInCents = (parts, total, what) => expect(parts.reduce((s, p) => s + cents(p), 0) === cents(total), `${what} does not add up to the cent`);
  const { main, early_claim: e, fixed: f, transfer: tr } = values;
  expect(main.fee_per_gpu_hour >= main.intrinsic, 'the main fee is below intrinsic value');
  expect(e.fee_per_gpu_hour >= main.intrinsic, 'the early claim-by fee is below intrinsic value');
  expect(main.platform_fee + main.supplier_fee === main.fee_total, 'fee split');
  sumsInCents([main.platform_fee, main.supplier_fee], main.fee_total, 'the fee split');
  expect(main.price_cap_part + main.reservation_part === main.fee_total, 'fee parts');
  sumsInCents([main.price_cap_part, main.reservation_part], main.fee_total, 'the fee parts');
  for (const [name, s] of Object.entries(main.scenarios)) {
    expect(s.compute + main.fee_total === s.total, `${name} total`);
    sumsInCents([s.compute, main.fee_total], s.total, `the ${name} total`);
    expect(s.without_cap - s.total === s.saving, `${name} saving`);
    sumsInCents([s.total, s.saving], s.without_cap, `the ${name} saving`);
    expect(s.platform_compute + s.supplier_compute === s.compute, `${name} compute split`);
    sumsInCents([s.platform_compute, s.supplier_compute], s.compute, `the ${name} compute split`);
    expect(s.billed_rate <= main.cap_rate && s.billed_rate <= s.posted_rate, `${name} billed above the lower of cap and posted rate`);
  }
  expect(e.fee_total < main.fee_total, 'an earlier claim-by should cost less');
  expect(Math.abs(e.saving_vs_main - (main.fee_total - e.fee_total)) < 10_000, 'early claim saving');
  sumsInCents([e.fee_total, e.saving_vs_main], main.fee_total, 'the early claim saving');
  expect(f.deposit > 0 && f.compute > 0, 'fixed price figures');
  expect(tr.platform + tr.seller === tr.price, 'transfer split');
  sumsInCents([tr.platform, tr.seller], tr.price, 'the transfer split');
  return failures;
}
