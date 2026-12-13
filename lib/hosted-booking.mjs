/**
 * The hosted booking page's routes and the admin fee-plan route, mounted on the platform router (session cookie, origin
 * check). A quote priced through a supplier's widget (POST /v1/quotes) is shown by id to anyone who has the link, and a
 * signed-in buying account books it through the contract service. The supplier then receives contract.booked by webhook.
 * Only here, while signed in, can a buyer let the supplier act for it through /v1 (a mandate), and only from its own
 * account can it see and revoke those mandates. Fee plans are set here by an admin only, and no supplier endpoint changes them.
 */
import { get, all } from './db.mjs';
import { route, ADMIN, ANY, BUYING_ROLES } from './route.mjs';
import { PlatformError, notFound, invalid } from './validate.mjs';
import { getQuote } from './booking/quotes.mjs';
import { bookContract } from './booking/contracts.mjs';
import { isConsoleContract } from './booking/contract-core.mjs';
import { setFeePlan, feePlanFor } from './booking/fee-plans.mjs';
import { apiQuote } from './provider-api/quotes.mjs';
import { apiContract } from './provider-api/views.mjs';
import { grantMandate, listMandates, revokeMandate } from './provider-api/mandates.mjs';

const BOOKINGS_PER_MINUTE = 20;
// what the buyer lets the supplier do for it through the API: nothing (the default), this contract, or all its contracts with them
const MANDATE_CHOICES = ['none', 'contract', 'all'];
const MINUTE = 60 * 1000;

// only quotes a supplier priced itself (its key, through /v1/quotes) can be booked here
function supplierQuote(db, id) {
  let quote;
  try { quote = getQuote(db, id); } catch { throw notFound('No quote with that id.'); }
  const maker = get(db, 'SELECT a.neocloud_id FROM quotes q JOIN accounts a ON a.id = q.account_id WHERE q.id = ?', quote.id);
  if (!maker || maker.neocloud_id !== quote.supplierId) throw notFound('No quote with that id.');
  return quote;
}

const contractFor = (db, quoteId) => get(db, 'SELECT * FROM contracts WHERE quote_id = ?', quoteId);

function pageView(db, quote, account, nowMs) {
  const supplier = get(db, 'SELECT name FROM neoclouds WHERE id = ?', quote.supplierId);
  const contract = contractFor(db, quote.id);
  const mine = Boolean(contract && account && contract.buyer_id === account.id);
  return {
    quote: apiQuote(quote), supplier: { id: quote.supplierId, name: supplier?.name ?? quote.supplierId },
    expired: nowMs > Date.parse(quote.expiresAt), signedIn: Boolean(account), canBook: Boolean(account && BUYING_ROLES.includes(account.role)),
    booked: Boolean(contract), contract: mine ? apiContract(db, contract) : null,
  };
}

export function hostedBookingRoutes({ now, limit, clientAddress, webhooks = null, logger = console }) {
  return [
    route('GET', '/api/offers/quote/:id', ({ db, params, account }) => ({ body: pageView(db, supplierQuote(db, params.id), account, now()) })),
    route('POST', '/api/offers/quote/:id/book', async ({ db, params, account, request, body }) => {
      limit(clientAddress(request), 'hosted-book', BOOKINGS_PER_MINUTE, MINUTE);
      const extra = Object.keys(body).find(k => k !== 'mandate');
      if (extra) throw invalid(`Unknown field ${extra}.`);
      const mandate = body.mandate ?? 'none';
      if (!MANDATE_CHOICES.includes(mandate)) throw invalid(`mandate must be one of ${MANDATE_CHOICES.join(', ')}.`);
      const quote = supplierQuote(db, params.id);
      const existing = contractFor(db, quote.id);
      if (existing && existing.buyer_id !== account.id) throw new PlatformError(409, 'already_booked', 'This quote has already been booked. Ask the supplier for a new one.');
      if (existing && isConsoleContract(db, existing.id)) throw new PlatformError(409, 'INVALID_STATE', 'This contract belongs to the sample console.');
      const at = new Date(now()).toISOString();
      const result = bookContract(db, { quoteId: quote.id, buyerId: account.id }, { at, idempotencyKey: `hosted:${account.id}:${quote.id}` });
      if (mandate !== 'none') grantMandate(db, { buyerId: account.id, supplierId: quote.supplierId, scope: mandate, contractId: result.contract.id }, at);
      // without a timer (Vercel) the supplier's contract.booked goes out now
      if (webhooks) await webhooks.kick(db, { supplierId: quote.supplierId }).catch(() => logger.error('[book] A webhook delivery pass failed.'));
      return { status: existing ? 200 : 201, body: { contract: apiContract(db, get(db, 'SELECT * FROM contracts WHERE id = ?', result.contract.id)) } };
    }, { roles: BUYING_ROLES, body: true }),
    route('GET', '/api/account/mandates', ({ db, account }) => ({ body: { mandates: listMandates(db, account.id) } }), { roles: ANY }),
    route('POST', '/api/account/mandates/:id/revoke', ({ db, account, params }) => ({ body: revokeMandate(db, account.id, params.id, new Date(now()).toISOString()) }), { roles: ANY }),
    route('GET', '/api/admin/fee-plans', ({ db }) => ({
      body: { feePlans: all(db, 'SELECT id, name FROM neoclouds ORDER BY name').map(n => ({ supplierId: n.id, name: n.name, ...feePlanFor(db, n.id) })) },
    }), { roles: ADMIN }),
    route('POST', '/api/admin/fee-plans/:id', ({ db, params, body }) => {
      if (!get(db, 'SELECT 1 AS x FROM neoclouds WHERE id = ?', params.id)) throw notFound('No supplier with that id.');
      const extra = Object.keys(body).find(k => !['plan', 'bps'].includes(k));
      if (extra) throw invalid(`Unknown field ${extra}.`);
      return { body: { feePlan: { supplierId: params.id, ...setFeePlan(db, params.id, { plan: body.plan, bps: body.bps ?? null }, new Date(now()).toISOString()) } } };
    }, { roles: ADMIN, body: true }),
  ];
}
