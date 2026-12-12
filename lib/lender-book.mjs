/**
 * Lender view on contracts (spec WS5 item 7): for each facility, the fee income contracted on the borrower's fleet and
 * the GPU-hours committed, each split into what is still held and what has been released. Read from the contracts
 * table and the ledger through the provider view's figures; nothing here reads a market price or an index.
 */
import { all } from './db.mjs';
import { providerContract } from './provider.mjs';

const HOUR_MS = 3600 * 1000;
const OPEN = ['booked', 'claimed', 'delivering', 'delivery_failed'];
const CLOSED = ['settled', 'lapsed', 'cancelled'];
const inList = list => list.map(() => '?').join(',');
const windowHours = c => (Date.parse(c.window_end) - Date.parse(c.window_start)) / HOUR_MS;
const EMPTY = Object.freeze({ contracts: 0, feeHeld: 0, feeReleased: 0, gpuHoursHeld: 0, gpuHoursReleased: 0 });

// GPU-hours a contract still commits the supplier to: the booked GPUs before a claim, the claimed ones after it
const committedGpuHours = c => (c.status === 'booked' && c.kind === 'cap' ? c.gpus : c.claimed_gpus) * windowHours(c);

/**
 * One facility's book from the contracts on its fleet (its supplier and GPU model). Fee held is the escrow still held
 * on open contracts; fee released is the advances plus the releases at a terminal state. GPU-hours held are still to
 * be delivered on open contracts; GPU-hours released were delivered on settled ones.
 */
export function facilityBook(db, facility) {
  if (!facility.supplierId) return { ...EMPTY };
  const statuses = [...OPEN, ...CLOSED];
  const rows = all(db, `SELECT * FROM contracts WHERE supplier_id = ? AND gpu_model = ? AND status IN (${inList(statuses)}) ORDER BY window_start, id`, facility.supplierId, facility.gpu, ...statuses);
  return rows.reduce((book, row) => {
    const view = providerContract(db, row);
    return {
      contracts: book.contracts + 1,
      feeHeld: book.feeHeld + view.feeHeld,
      feeReleased: book.feeReleased + view.feeReleased,
      gpuHoursHeld: book.gpuHoursHeld + (OPEN.includes(row.status) ? committedGpuHours(row) : 0),
      gpuHoursReleased: book.gpuHoursReleased + (row.status === 'settled' ? view.statement?.deliveredGpuHours ?? 0 : 0),
    };
  }, { ...EMPTY });
}

/** Every facility with its book, and the totals across them. */
export function lenderBook(db, facilities) {
  const fleets = facilities.map(f => ({ ...f, book: facilityBook(db, f) }));
  const total = key => fleets.reduce((sum, f) => sum + f.book[key], 0);
  const totals = Object.fromEntries(Object.keys(EMPTY).map(key => [key, total(key)]));
  return { fleets, totals: { ...totals, loanBalance: fleets.reduce((sum, f) => sum + (f.loanBalance ?? 0), 0) } };
}
