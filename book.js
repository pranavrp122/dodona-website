// Hosted booking page. Shows a supplier's quote by id (from the "Lock this rate" widget) and books it for the signed-in
// buying account. Every value is set with textContent.
const QUOTE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const $ = id => document.getElementById(id);
const money = micro => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(micro / 1e6);
const rate = micro => `${money(micro)} per GPU-hour`;
const when = iso => `${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(iso))} UTC`;

function show(id, visible = true) { $(id).hidden = !visible; }

function fail(message) {
  $('bk-status').textContent = '';
  $('bk-error').textContent = message;
  show('bk-error');
}

function fill(view) {
  const q = view.quote;
  $('bk-supplier').textContent = view.supplier.name;
  for (const node of document.querySelectorAll('.bk-supplier-name')) node.textContent = view.supplier.name;
  $('bk-gpus').textContent = `${q.gpus} ${q.gpu_model} in ${q.region}`;
  $('bk-window').textContent = `${when(q.window_start)} to ${when(q.window_end)}`;
  $('bk-claim').textContent = q.claim_by ? when(q.claim_by) : 'Not needed';
  $('bk-cap').textContent = rate(q.cap_rate_micro ?? q.fixed_rate_micro);
  $('bk-rate').textContent = rate(q.posted_rate_micro);
  if (q.fee) {
    $('bk-fee').textContent = `${money(q.fee.total_micro)}, or ${money(q.fee.per_gpu_hour * 1e6)} per GPU-hour`;
    $('bk-fee-cap').textContent = money(q.fee.price_cap_micro);
    $('bk-fee-res').textContent = money(q.fee.capacity_reservation_micro);
    $('bk-fee-platform').textContent = money(q.fee.platform_fee_micro);
  } else {
    $('bk-fee').textContent = q.deposit_micro ? `No fee. Deposit ${money(q.deposit_micro)}` : 'No fee';
    for (const id of ['bk-fee-cap', 'bk-fee-res', 'bk-fee-platform']) $(id).parentElement.hidden = true;
  }
  $('bk-expires').textContent = when(q.expires_at);
  $('bk-model').textContent = `Priced by ${q.model_id}, with parameters ${q.param_source === 'calibrated' ? 'calibrated on supplier data' : 'not yet calibrated'}.`;
  show('bk-quote');
  show('bk-model');
}

function booked(contract) {
  $('bk-status').textContent = '';
  show('bk-book', false);
  show('bk-consent', false);
  show('bk-error', false);
  const claim = contract.claim_by ? ` Claim the GPUs by ${when(contract.claim_by)}.` : '';
  $('bk-done-text').textContent = `Contract ${contract.id} is booked for ${contract.delivery_spec.gpus} ${contract.delivery_spec.gpu_model}.${claim}`;
  show('bk-done');
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

async function book(id) {
  const button = $('bk-book');
  button.disabled = true;
  $('bk-status').textContent = 'Booking…';
  show('bk-error', false);
  try {
    const mandate = !$('bk-mandate').checked ? 'none' : $('bk-mandate-all').checked ? 'all' : 'contract';
    const response = await fetch(`/api/offers/quote/${encodeURIComponent(id)}/book`, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mandate }),
    });
    const data = await readJson(response);
    if (!response.ok) {
      button.disabled = false;
      return fail(data?.error?.message || 'The booking did not go through. Please try again.');
    }
    booked(data.contract);
  } catch {
    button.disabled = false;
    fail('The booking did not go through. Check your connection and try again.');
  }
}

async function start() {
  const id = new URLSearchParams(location.search).get('quote') || '';
  if (!QUOTE_ID.test(id)) return fail('This link has no quote in it. Go back to the supplier’s page and lock the rate again.');
  let view;
  try {
    const response = await fetch(`/api/offers/quote/${encodeURIComponent(id)}`, { credentials: 'same-origin' });
    view = await readJson(response);
    if (!response.ok) return fail(view?.error?.message || 'This quote could not be found.');
  } catch {
    return fail('The quote could not be loaded. Check your connection and try again.');
  }
  fill(view);
  if (view.contract) return booked(view.contract);
  if (view.booked) return fail('This quote has already been booked. Ask the supplier for a new one.');
  if (view.expired) return fail('This quote has expired. Go back to the supplier’s page and lock the rate again for a fresh price.');
  if (!view.signedIn) {
    $('bk-status').textContent = 'Sign in with a buying account to book. You come back to this page after.';
    $('bk-signin').href = `/sign-in?next=${encodeURIComponent(`/book?quote=${id}`)}`;
    return show('bk-signin');
  }
  if (!view.canBook) return fail('This account cannot book. Sign in with a buyer account.');
  $('bk-status').textContent = 'Ready to book.';
  show('bk-book');
  show('bk-consent');
  // the wider consent can only be given together with the narrower one
  $('bk-mandate').addEventListener('change', () => {
    $('bk-mandate-all').disabled = !$('bk-mandate').checked;
    if (!$('bk-mandate').checked) $('bk-mandate-all').checked = false;
  });
  $('bk-book').addEventListener('click', () => book(id));
}

start();
