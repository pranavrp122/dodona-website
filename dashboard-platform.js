/** Dashboard and platform: signed-in session, the portfolio read, emails and statements. Claims, cancellation and transfers live on the order page. */
import * as v from '/dashboard-view.js';
import { api, emailItems, money, toast } from '/platform-shell.js';

const esc = v.escapeHtml;

export const sessionOf = account => ({
  email: account.email, company: account.company, role: account.role, kyb: account.kyb, demoNow: account.demoNow,
});

export async function loadPortfolio() {
  return api('/api/portfolio');
}

/* ---------- CSV download built in the browser ---------- */
export function saveCsv(lines, name, message) {
  const cell = value => `"${String(value).replace(/"/g, '""')}"`;
  const blob = new Blob([lines.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  toast(message);
}

/* ---------- emails ---------- */
export async function renderEmails(list, count) {
  list.innerHTML = '<li class="d-muted p-pad">Loading emails…</li>';
  try {
    const { emails = [] } = await api('/api/emails');
    count.textContent = String(emails.length);
    list.innerHTML = emailItems(emails) || '<li class="d-empty">No emails yet. Your first receipt arrives when you place an order.</li>';
  } catch (error) {
    list.innerHTML = `<li class="d-muted p-pad">${esc(error.message)}</li>`;
  }
}

/* ---------- statements ---------- */
const cell = value => `<td class="r d-num">${esc(money(value))}</td>`;

export async function renderStatements(box) {
  box.innerHTML = '<p class="d-muted p-pad">Loading statements…</p>';
  try {
    const { months = [] } = await api('/api/statements');
    const rows = months.map(m => `<tr><th scope="row">${esc(v.monthLabel(m.month))}</th>${cell(m.fees)}${cell(m.computeBills)}${cell(m.refunds)}${cell(m.payoutsIn)}<td class="r d-num"><b class="${v.tone(m.net)}">${esc(money(m.net))}</b></td></tr>`).join('');
    box.innerHTML = `<div class="d-scroll"><table class="d-table"><caption class="visually-hidden">Monthly statement</caption>
      <thead><tr><th scope="col">Month</th><th scope="col" class="r">Fees</th><th scope="col" class="r">Compute bills</th><th scope="col" class="r">Refunds</th><th scope="col" class="r">Payouts in</th><th scope="col" class="r">Net</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6" class="d-muted">No activity yet.</td></tr>'}</tbody></table></div>
      <p class="c-note">Net is refunds and payouts in, less fees and compute bills. A fixed price has no fee, so it shows up only when its compute bill settles. Every amount moves through an independent agent, and Dodona never holds funds.</p>`;
  } catch (error) {
    box.innerHTML = `<p class="d-muted p-pad">${esc(error.message)}</p>`;
  }
}
