/** Demo platform routes beyond the core: the account clock, buyer actions on contracts, transfers, statements, integration events, provider, admin and the compute pool. */
import { all, get, parseJson } from './db.mjs';
import { accountView } from './auth.mjs';
import { orderView, loadOrder, loadOwnOrder } from './orders.mjs';
import { advance, setScenario, runAccount } from './clock.mjs';
import { claimOrder, cancelOrder, disputeOrderHour, offerOrderTransfer, acceptOrderTransfer, transfersFor, statements, holderCutoff } from './console-contracts.mjs';
import { statementsCsv } from './settlement.mjs';
import { reseedAccount } from './seed.mjs';
import { providerRoutes } from './provider.mjs';
import { adminRoutes } from './admin.mjs';
import { activityRoutes } from './activity.mjs';
import { computeRoutes } from './compute/routes.mjs';
import { route, ANY, BUYING_ROLES } from './route.mjs';
import { invalid } from './validate.mjs';

/** Runs an account's contracts up to `toIso` on its clock; used by the seed and the admin reset. */
export const settleAccount = (db, account, toIso) => runAccount(db, account, toIso);

const MAX_EVENTS = 500;
const reload = (db, ref) => get(db, 'SELECT * FROM orders WHERE ref = ?', ref);

/** A supplier webhook event as the console's integration log shows it. */
export const apiEventView = row => ({ id: row.id, orderRef: null, direction: 'dodona_to_neocloud', type: row.type, payload: parseJson(row.payload_json, {}), httpStatus: 200, at: row.created_at });

function demoRoutes({ now, limit, clientAddress }) {
  return [
    route('POST', '/api/demo/advance', ({ db, account, body, request }) => {
      limit(clientAddress(request), 'demo', 120, 60 * 1000);
      return { body: advance(db, account, body, { nowMs: now() }) };
    }, { roles: ANY, body: true }),
    route('POST', '/api/demo/scenario', ({ db, account, body }) => {
      const row = setScenario(db, account, body, now());
      return { body: { scenario: row.scenario, demoNow: row.demo_now } };
    }, { roles: ANY, body: true }),
    route('POST', '/api/demo/reset', ({ db, account }) => {
      const row = reseedAccount(db, account, { nowMs: now() });
      return { body: { account: accountView(db, row) } };
    }, { roles: ANY }),
  ];
}

// Each buyer action runs on the holder's contract (at the account clock for a sample contract, else real time) and
// answers with the order as it now stands, and nothing about whom a transfer went to.
function orderAction(path, act, { now, needsBody = true }) {
  return route('POST', `/api/orders/:ref/${path}`, ({ db, account, params, body }) => {
    const order = loadOwnOrder(db, account, params.ref);
    act(db, account, order, body || {}, now());
    return { body: { order: orderView(db, reload(db, order.ref)) } };
  }, { roles: BUYING_ROLES, body: needsBody });
}

function orderRoutes({ now }) {
  return [
    orderAction('claim', claimOrder, { now }),
    orderAction('cancel', cancelOrder, { now, needsBody: false }),
    orderAction('transfer', offerOrderTransfer, { now }),
    orderAction('dispute', disputeOrderHour, { now }),
    route('GET', '/api/transfers', ({ db, account }) => ({ body: transfersFor(db, account) }), { roles: BUYING_ROLES }),
    route('POST', '/api/transfers/:id/accept', ({ db, account, params, body }) => {
      const result = acceptOrderTransfer(db, account, params.id, body, now());
      return { body: { order: orderView(db, reload(db, result.orderRef)) } };
    }, { roles: BUYING_ROLES, body: true }),
  ];
}

function accountRoutes() {
  return [
    route('GET', '/api/statements', ({ db, account }) => ({ body: statements(db, account) }), { roles: ANY }),
    route('GET', '/api/statements.csv', ({ db, account }) => ({ raw: statementsCsv(statements(db, account)), headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="dodona-demo-statement.csv"' } }), { roles: ANY }),
    route('GET', '/api/integration/events', ({ db, account, url }) => {
      const ref = url.searchParams.get('orderRef');
      if (ref) {
        const order = loadOrder(db, account, ref);
        if (account.role !== 'admin' && order.account_id !== account.id) throw invalid('Use the provider events for orders on your neocloud.');
        // the current holder sees all of its contract's events; a former holder only those up to its transfer
        const maxSeq = holderCutoff(db, account, order)?.apiSeq ?? Number.MAX_SAFE_INTEGER;
        const rows = order.contract_id ? all(db, "SELECT * FROM api_events WHERE json_extract(payload_json, '$.contract.id') = ? AND seq <= ? ORDER BY seq", order.contract_id, maxSeq) : [];
        return { body: { events: rows.map(row => ({ ...apiEventView(row), orderRef: order.ref })) } };
      }
      const rows = account.role === 'admin'
        ? all(db, 'SELECT * FROM api_events ORDER BY seq DESC LIMIT ?', MAX_EVENTS)
        : all(db, 'SELECT * FROM api_events WHERE account_id = ? ORDER BY seq DESC LIMIT ?', account.id, MAX_EVENTS);
      return { body: { events: rows.map(apiEventView) } };
    }, { roles: ANY }),
  ];
}

/** Every route after the core set, for createPlatform's `extraRoutes`. */
export const platformRoutes = deps => [...demoRoutes(deps), ...orderRoutes(deps), ...accountRoutes(), ...providerRoutes(deps), ...adminRoutes(deps), ...activityRoutes(deps), ...(deps.compute ? computeRoutes(deps) : [])];
