/**
 * CSV export for statements and admin tables. Settlement itself is the contract service's: each hour bills the lower of
 * the cap and the supplier's posted rate (lib/booking/billing.mjs), and nothing pays out against a price.
 */

const csvCell = value => {
  const text = String(value ?? '');
  // Spreadsheet formula guard for text cells; plain signed numbers pass through.
  const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export const toCsv = (header, rows) => [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n') + '\n';

export const statementsCsv = data => toCsv(['date', 'orderRef', 'type', 'description', 'amount'], data.rows.map(r => [r.date, r.orderRef, r.type, r.description, r.amount.toFixed(2)]));
