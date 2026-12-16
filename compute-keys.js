/** API keys on the Compute page: create (the secret shows once), list, revoke with a confirm, and the curl example. */
import { escapeHtml as esc, icon } from '/dashboard-view.js';
import { api, toast, fmtDate } from '/platform-shell.js';

const $ = id => document.getElementById(id);
const state = { keys: [], armed: '', secret: '', leaseRef: '', onChange: null };

const curlLines = (origin, ref) => [
  `curl -H "Authorization: Bearer $DODONA_API_KEY" ${origin}/v1/leases`,
  `curl -X POST -H "Authorization: Bearer $DODONA_API_KEY" -H "Idempotency-Key: $(uuidgen)" ${origin}/v1/leases/${ref}/start`,
  `curl -H "Authorization: Bearer $DODONA_API_KEY" ${origin}/v1/leases/${ref}`,
].join('\n');

function keyItem(k) {
  const armed = state.armed === k.id;
  const acts = armed
    ? `<button type="button" class="btn btn-sm p-danger" data-key-act="revoke" data-id="${esc(k.id)}">${icon('circle-x')}<span>Revoke now</span></button><button type="button" class="btn btn-sm" data-key-act="keep">${icon('x')}<span>Keep it</span></button>`
    : `<button type="button" class="btn btn-sm" data-key-act="arm" data-id="${esc(k.id)}" aria-label="Revoke the API key ${esc(k.name)}">${icon('circle-x')}<span>Revoke</span></button>`;
  return `<li class="p-lease"><div class="p-lease-h"><div><b>${esc(k.name)}</b><span class="d-sub p-mono">${esc(k.prefix)}…${esc(k.last4)}</span></div></div>
    <dl class="p-lease-meta"><div><dt>Created</dt><dd>${esc(fmtDate(k.createdAt))}</dd></div><div><dt>Last used</dt><dd>${esc(k.lastUsedAt ? fmtDate(k.lastUsedAt) : 'Not yet')}</dd></div></dl>
    ${armed ? '<p class="fine">Programs using this key stop working at once.</p>' : ''}<div class="p-lease-acts">${acts}</div></li>`;
}

function render() {
  $('cp-api-count').textContent = String(state.keys.length);
  $('cp-api-keys').innerHTML = state.keys.map(keyItem).join('') || '<li class="d-muted">No API keys yet.</li>';
  $('cp-curl').textContent = curlLines(location.origin, state.leaseRef || 'CMP-XXXXXX');
  const box = $('cp-api-new');
  box.hidden = !state.secret;
  box.innerHTML = state.secret ? `<p><b>Copy this key now. It will not be shown again.</b></p>
    <div class="p-ssh"><code class="p-mono" id="cp-api-secret" tabindex="0" aria-label="Your new API key">${esc(state.secret)}</code><button type="button" class="btn btn-sm" data-key-act="copy">${icon('copy')}<span>Copy</span></button></div>
    <button type="button" class="btn btn-sm" data-key-act="done">${icon('check')}<span>I have saved it</span></button>` : '';
}

/** Shows the account's keys and points the example at `leaseRef` (the first lease, when there is one). */
export function renderApiKeys(keys, leaseRef) {
  state.keys = keys || [];
  state.leaseRef = leaseRef || '';
  if (state.armed && !state.keys.some(k => k.id === state.armed)) state.armed = '';
  render();
}

async function create(event) {
  event.preventDefault();
  const name = $('cp-api-name').value.trim();
  $('cp-api-err').textContent = '';
  if (!name) { $('cp-api-err').textContent = 'Give the key a name.'; $('cp-api-name').focus(); return; }
  $('cp-api-create').disabled = true;
  try {
    const { key, secret } = await api('/api/compute/keys', { method: 'POST', body: { name } });
    state.keys = [key, ...state.keys];
    state.secret = secret;
    $('cp-api-name').value = '';
    render();
    $('cp-live').textContent = 'API key created. Copy it now, it will not be shown again.';
    $('cp-api-new').querySelector('[data-key-act="copy"]').focus();
  } catch (error) {
    $('cp-api-err').textContent = error.message;
  } finally { $('cp-api-create').disabled = false; }
}

async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch { toast('Select the text and copy it by hand.'); }
}

async function revoke(id) {
  try {
    await api(`/api/compute/keys/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
    state.armed = '';
    state.keys = state.keys.filter(k => k.id !== id);
    render();
    toast('API key revoked.');
    await state.onChange?.();
  } catch (error) { toast(error.message); }
}

const ACTIONS = {
  arm: button => { state.armed = button.dataset.id; render(); document.querySelector('[data-key-act="revoke"]')?.focus(); },
  keep: () => { state.armed = ''; render(); },
  revoke: button => revoke(button.dataset.id),
  copy: () => copyText(state.secret, 'API key copied.'),
  done: () => { state.secret = ''; render(); $('cp-api-name').focus(); },
};

/** Wires the form and buttons once; `onChange` reloads the page data after a revoke. */
export function mountApiKeys({ onChange } = {}) {
  state.onChange = onChange;
  $('cp-api-form').addEventListener('submit', create);
  document.querySelector('[aria-labelledby="cp-api-h"]').addEventListener('click', event => {
    const button = event.target.closest('[data-key-act]');
    if (button && ACTIONS[button.dataset.keyAct]) ACTIONS[button.dataset.keyAct](button);
  });
  $('cp-curl-copy').addEventListener('click', () => copyText($('cp-curl').textContent, 'Example copied.'));
}
