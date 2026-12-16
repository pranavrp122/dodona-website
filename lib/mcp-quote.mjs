/** MCP tool quote_cap: prices a GPU-hour price cap, fixed price or indicative floor through the quote service. Demo quotes only. */
import { z } from 'zod';
import { quoteStandIn } from './booking/quotes.mjs';
import { STAND_IN_GPUS, STAND_IN_REGIONS } from './booking/stand-ins.mjs';
import { formatDollars } from './money.mjs';

const KIND = Object.freeze({ call: 'cap', lock: 'fixed', put: 'floor_indicative' });
const MAX_GPUS = 256;
const DISCLAIMER = 'Demo quote only. No payment, capacity hold or booking is created. Priced on a stand-in supplier’s sample posted rate; every parameter marked placeholder is uncalibrated.';

export const quoteCapInput = z.object({
  gpu: z.enum(STAND_IN_GPUS),
  count: z.number().int().min(1).max(MAX_GPUS).describe(`GPUs in the block, 1 to ${MAX_GPUS}. Larger blocks go through a quote request.`),
  start: z.string().max(40).describe('Window start, ISO 8601 with a zone, e.g. 2027-01-04T09:00:00Z. At most 120 days ahead.'),
  end: z.string().max(40).describe('Window end, ISO 8601 with a zone. The window is at most 31 days.'),
  type: z.enum(['call', 'lock', 'put']).default('call').describe('call = price cap, lock = fixed price, put = price floor (indicative only, not bookable).'),
  strike: z.number().positive().max(1000).optional().describe('Cap or floor price in USD per GPU-hour, within 0.5 to 3 times the forward. Defaults to the supplier’s posted rate.'),
  claimBy: z.string().max(40).optional().describe('Cap only. When the holder must claim the GPUs, ISO 8601 with a zone, at least 24 hours before the start. Defaults to 24 hours before the start. An earlier claim-by gives a lower fee.'),
  region: z.enum(STAND_IN_REGIONS).default('US East'),
  config: z.enum(['SXM-IB', 'PCIe']).default('SXM-IB'),
}).strict();

const usd = micro => formatDollars(micro, 2);
const perHour = value => `$${value.toFixed(4)} per GPU-hour`;
const label = { cap: 'Price cap', fixed: 'Fixed price', floor_indicative: 'Price floor (indicative)' };

/** Plain-words summary of a quote for the chat transcript. */
export function describeQuote(q) {
  const lines = [
    `${q.gpu} ${label[q.kind].toLowerCase()}: ${q.count} GPUs, ${q.start} to ${q.end} (${q.gpuHours.toLocaleString('en-US')} GPU-hours), ${q.region}.`,
    `${label[q.kind]} at $${q.strike.toFixed(2)} per GPU-hour. The supplier’s posted rate is $${q.postedRate.toFixed(2)}.`,
  ];
  if (q.kind === 'cap') {
    lines.push(`Fee ${usd(q.fee.totalMicro)} (${perHour(q.fee.perGpuHour)}), made of price cap ${usd(q.fee.priceCapMicro)} and capacity reservation ${usd(q.fee.reservationMicro)}, of which Dodona fee ${usd(q.fee.platformMicro)}.`);
    lines.push(`Claim by ${q.claimBy}. Each delivered hour bills at the lower of the cap and the supplier’s posted rate. Break-even $${q.breakEven.toFixed(4)} per GPU-hour.`);
  } else if (q.kind === 'fixed') {
    lines.push(`No fee. Deposit ${usd(q.depositMicro)} held against invoices.`);
  } else {
    lines.push(`Indicative fee ${usd(q.fee.totalMicro)}. A price floor cannot be booked yet; ask for it through a quote request.`);
  }
  lines.push(`Most you pay for compute if you use every hour ${usd(q.computeIfUsedMicro)}.`);
  for (const warning of q.warnings) lines.push(warning.text);
  lines.push(`Model ${q.modelId}, parameters ${q.paramsVersion}. Quote ${q.id}, valid until ${q.expiresAt}.`);
  lines.push(DISCLAIMER);
  return lines.join('\n');
}

/** The service request for quote_cap arguments. */
export const quoteCapRequest = args => ({
  kind: KIND[args.type], gpuModel: args.gpu, region: args.region, gpus: args.count, windowStart: args.start, windowEnd: args.end,
  ...(args.type === 'call' ? { capRate: args.strike, claimBy: args.claimBy } : args.type === 'put' ? { floorRate: args.strike } : {}),
});

/** Registers quote_cap on an McpServer. `quoteDb` resolves the database quotes are stored in; `now` is injectable for tests. */
export function registerQuoteCap(server, { quoteDb, now = Date.now }) {
  server.registerTool('quote_cap', {
    title: 'Quote a GPU price cap',
    description: 'Price a cap (call), fixed price (lock) or indicative floor (put) on a block of GPU-hours with Dodona pricing capstrip-ou-jump-v1: a strip of daily caplets on the supplier’s posted rate plus a capacity-reservation charge. Each delivered hour of a cap bills at the lower of the cap and the supplier’s posted rate. Returns the fee with its breakdown, the model id and the parameter version. Demo quote only: nothing is booked or charged.',
    inputSchema: quoteCapInput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async args => {
    try {
      const quote = { ...quoteStandIn(await quoteDb(), quoteCapRequest(args), { at: now() }), disclaimer: DISCLAIMER };
      return { content: [{ type: 'text', text: describeQuote(quote) }, { type: 'text', text: JSON.stringify(quote) }], structuredContent: quote, isError: false };
    } catch (error) {
      const known = Number.isInteger(error.status) && error.status < 500;
      const data = { status: 'not_completed', code: known ? error.code : 'INTERNAL_ERROR', message: known ? error.message : 'The quote could not be prepared. Try again later.' };
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: true };
    }
  });
}
