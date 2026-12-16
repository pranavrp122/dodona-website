/** Mock email outbox: plain-text messages stored per account at the demo time they would have been sent. Nothing is ever delivered. */
import { insert, get, newId, nextSeq } from './db.mjs';
import { formatDollars } from './money.mjs';

const day = iso => iso.slice(0, 10);
const SIGN_OFF = '\n\nPayments and payouts run through the escrow agent. Dodona never holds funds.';

// Each template returns [subject, body] from the account or the contract (and extra context where needed).
export const TEMPLATES = Object.freeze({
  welcome: ({ account }) => ['Welcome to Dodona', `Hello ${account.company},\n\nYour ${account.role} account is ready. Sign in any time with this email.`],
  contract_booked: ({ contract }) => [`Booked ${contract.id}`, [`You booked ${describeContract(contract)}.`, ...(contract.kind === 'cap'
    ? [`Fee held until delivery: ${usdMicro(contract.fee_total_micro)}`, `Claim by: ${stamp(contract.claim_by)}`, 'Unclaimed GPUs lapse at that time and the fee is kept.']
    : [`Deposit held until delivery: ${usdMicro(contract.deposit_micro)}`, 'The deposit is credited against your compute invoices.'])].join('\n')],
  contract_claim_reminder: ({ contract, hours }) => [`Claim ${contract.id} within ${hours} hours`,
    `Claim the GPUs for ${describeContract(contract)} by ${stamp(contract.claim_by)}. Unclaimed GPUs lapse then, and the fee is kept.`],
  contract_claimed: ({ contract }) => [`Claimed ${contract.id}`, `You claimed ${contract.claimed_gpus} of ${contract.gpus} GPUs for ${describeContract(contract)}. Each hour is billed on the capacity made available, at the lower of the cap and the supplier's posted rate.`],
  contract_lapsed: ({ contract }) => [`Lapsed ${contract.id}`, `${describeContract(contract)} was not claimed by ${stamp(contract.claim_by)}, so it lapsed and the capacity was released. The fee is kept.`],
  contract_cancelled: ({ contract, refundMicro }) => [`Cancelled ${contract.id}`, [`${describeContract(contract)} was cancelled and the capacity was released.`, `Refund: ${usdMicro(refundMicro)}`].join('\n')],
  contract_delivery_failed: ({ contract }) => [`Delivery failed on ${contract.id}`, `The supplier did not deliver ${describeContract(contract)} as agreed. At settlement the fee for undelivered hours is refunded, with a make-whole payment if you documented a replacement.`],
  contract_settled: ({ contract, statement }) => [`Statement for ${contract.id}`, `The window for ${describeContract(contract)} has closed and settled.\n\n${contractLines(statement)}`],
});

// contract money is integer micro-dollars, shown to the micro-dollar
const usdMicro = micro => formatDollars(micro, 6);

const stamp = iso => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

// a rate to the cent when it is whole cents, otherwise to the micro-dollar
const rateText = micro => formatDollars(micro, micro % 10_000 === 0 ? 2 : 6);

function describeContract(c) {
  const rate = c.kind === 'cap' ? `capped at ${rateText(c.cap_rate_micro)}/GPU-h` : `at a fixed ${rateText(c.fixed_rate_micro)}/GPU-h`;
  return `${c.gpus} ${c.gpu_model} ${rate}, ${day(c.window_start)} to ${day(c.window_end)} (${c.region})`;
}

function contractLines(s) {
  const lines = [`Compute billed: ${usdMicro(s.billedMicro)}`, `GPU-hours made available: ${s.deliveredGpuHours.toLocaleString('en-US')} of ${s.claimedGpuHours.toLocaleString('en-US')}`];
  if (s.feeRefundMicro) lines.push(`Fee refund: ${usdMicro(s.feeRefundMicro)}`);
  if (s.makeWholeMicro) lines.push(`Make-whole payment: ${usdMicro(s.makeWholeMicro)}`);
  if (s.depositCreditMicro) lines.push(`Deposit credited: ${usdMicro(s.depositCreditMicro)}`);
  return lines.join('\n');
}

/** Stores one email for an account. Returns the row. */
export function sendEmail(db, { accountId, template, at, orderRef = null, ...context }) {
  const account = get(db, 'SELECT id, email, company, role FROM accounts WHERE id = ?', accountId);
  if (!account) return null;
  const [subject, body] = TEMPLATES[template]({ account, ...context });
  return insert(db, 'emails', { id: newId('em'), account_id: account.id, to_addr: account.email, subject, body: body + SIGN_OFF, order_ref: orderRef, at, seq: nextSeq(db, 'emails') }, at);
}

/** Emails the neocloud's portal owner, when the neocloud has one (Helix Cloud has no login). */
export function sendProviderEmail(db, neocloudId, { template, at, orderRef, ...context }) {
  const owner = get(db, 'SELECT owner_account_id AS id FROM neoclouds WHERE id = ?', neocloudId)?.id;
  return owner ? sendEmail(db, { accountId: owner, template, at, orderRef, ...context }) : null;
}

export const emailView = row => ({ id: row.id, accountId: row.account_id, to: row.to_addr, subject: row.subject, body: row.body, orderRef: row.order_ref, at: row.at });
