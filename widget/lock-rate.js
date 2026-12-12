/*
 * Dodona "Lock this rate" widget. A supplier adds one script tag with a publishable test key and a SKU, and the page shows
 * a button that opens a quote panel with three cap presets (the supplier's posted rate, plus 10% and plus 20%) and the fee
 * breakdown from POST /v1/quotes. Continuing opens the hosted booking page on the Dodona site in a new tab.
 *
 *   <script src="https://DODONA_HOST/widget/lock-rate.js" async
 *     data-key="pk_test_..." data-gpu-model="H100" data-region="US East" data-gpus="64"
 *     data-window-start="2027-01-04T21:00:00Z" data-window-end="2027-01-11T21:00:00Z"></script>
 *
 * Optional are data-claim-by (24 hours before the window by default) and data-target (a CSS selector to render into,
 * otherwise the widget goes right after the script tag). Pages can also call DodonaLockRate.mount(element, options).
 *
 * It has no dependencies and adds one global, DodonaLockRate. It renders into a closed shadow root with its own
 * stylesheet, so the host page's styles cannot reach it and its styles cannot leak out. Every text is set with
 * textContent. Only publishable keys are accepted.
 */
(function () {
  'use strict';
  if (window.DodonaLockRate) return;

  var PRESETS = [{ label: 'Posted rate', bump: 0 }, { label: 'Plus 10%', bump: 0.1 }, { label: 'Plus 20%', bump: 0.2 }];
  var PUBLISHABLE = /^pk_test_[0-9A-Za-z]{20,80}$/;
  var CENT_MICRO = 10000;
  var SETTLEMENT = 'Each hour you use is billed at the lower of the cap and the posted rate for that hour.';
  var script = document.currentScript;
  var defaultOrigin = script && script.src ? new URL(script.src).origin : location.origin;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function money(micro) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(micro / 1e6);
  }

  function when(iso) {
    return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(iso)) + ' UTC';
  }

  function readOptions(source) {
    var gpus = Number(source.gpus);
    var options = {
      key: String(source.key || ''), gpuModel: String(source.gpuModel || ''), region: String(source.region || ''), gpus: gpus,
      windowStart: String(source.windowStart || ''), windowEnd: String(source.windowEnd || ''), claimBy: source.claimBy ? String(source.claimBy) : null,
      origin: source.origin ? new URL(String(source.origin)).origin : defaultOrigin,
    };
    if (!PUBLISHABLE.test(options.key)) return { error: 'This widget needs a publishable test key (pk_test_). Never put a secret key in a web page.' };
    if (!options.gpuModel || !options.region || !Number.isInteger(gpus) || gpus < 1) return { error: 'This widget needs a GPU model, a region and a whole number of GPUs.' };
    if (!Number.isFinite(Date.parse(options.windowStart)) || !Number.isFinite(Date.parse(options.windowEnd))) return { error: 'This widget needs a window start and end as ISO times.' };
    return { options: options };
  }

  function requestQuote(options, capRateMicro) {
    var body = { kind: 'cap', gpu_model: options.gpuModel, region: options.region, gpus: options.gpus, window_start: options.windowStart, window_end: options.windowEnd };
    if (options.claimBy) body.claim_by = options.claimBy;
    if (capRateMicro) body.cap_rate_micro = capRateMicro;
    return fetch(options.origin + '/v1/quotes', {
      method: 'POST', mode: 'cors', credentials: 'omit',
      headers: { Authorization: 'Bearer ' + options.key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (!response.ok) throw new Error((data && data.error && data.error.message) || 'The quote could not be priced.');
        return data;
      });
    });
  }

  function row(list, label, value) {
    var wrap = el('div');
    wrap.appendChild(el('dt', null, label));
    wrap.appendChild(el('dd', null, value));
    list.appendChild(wrap);
  }

  function shell(target, origin) {
    var host = document.createElement('dodona-lock-rate');
    target.appendChild(host);
    var root = host.attachShadow({ mode: 'closed' });
    var link = el('link');
    link.rel = 'stylesheet';
    link.href = origin + '/widget/lock-rate.css';
    var box = el('div', 'dlr');
    // shown once its own stylesheet has loaded (or failed), so it never flashes unstyled
    box.hidden = true;
    link.addEventListener('load', function () { box.hidden = false; });
    link.addEventListener('error', function () { box.hidden = false; });
    root.appendChild(link);
    root.appendChild(box);
    return { host: host, box: box };
  }

  function mount(target, source) {
    var parsed = readOptions(source || {});
    var made = shell(target, parsed.options ? parsed.options.origin : defaultOrigin);
    var box = made.box;
    if (parsed.error) {
      box.appendChild(el('p', 'dlr-error', parsed.error));
      return made.host;
    }
    var options = parsed.options;
    var button = el('button', 'dlr-open', 'Lock this rate');
    button.type = 'button';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', 'dlr-panel');
    var panel = el('section', 'dlr-panel');
    panel.id = 'dlr-panel';
    panel.hidden = true;
    panel.setAttribute('aria-label', 'Lock this rate');
    box.appendChild(button);
    box.appendChild(panel);

    var status = el('p', 'dlr-status', '');
    status.setAttribute('role', 'status');
    var presets = el('div', 'dlr-presets');
    presets.setAttribute('role', 'group');
    presets.setAttribute('aria-label', 'Cap');
    var details = el('dl', 'dlr-details');
    var go = el('a', 'dlr-go', 'Continue to book on Dodona');
    go.target = '_blank';
    go.rel = 'noopener noreferrer';
    go.hidden = true;
    [
      el('p', 'dlr-title', options.gpus + ' ' + options.gpuModel + ' in ' + options.region),
      el('p', 'dlr-sub', when(options.windowStart) + ' to ' + when(options.windowEnd)),
      presets, status, details,
      el('p', 'dlr-fine', SETTLEMENT + ' The fee is paid once and is non-refundable unless the contract says otherwise.'),
      go, el('p', 'dlr-mode', 'Test mode. No payment is taken.'),
    ].forEach(function (node) { panel.appendChild(node); });

    var quotes = [];
    var loaded = false;

    function select(index) {
      var q = quotes[index];
      Array.prototype.forEach.call(presets.children, function (node, i) { node.setAttribute('aria-pressed', String(i === index)); });
      details.textContent = '';
      if (!q || !q.fee) return;
      row(details, 'Cap', money(q.cap_rate_micro) + ' per GPU-hour');
      row(details, 'Fee', money(q.fee.total_micro));
      row(details, 'Per GPU-hour', money(q.fee.per_gpu_hour * 1e6));
      row(details, 'Price cap part', money(q.fee.price_cap_micro));
      row(details, 'Capacity reservation part', money(q.fee.capacity_reservation_micro));
      row(details, 'Of which Dodona’s share', money(q.fee.platform_fee_micro));
      row(details, 'Claim by', when(q.claim_by));
      row(details, 'Quote valid until', when(q.expires_at));
      go.href = options.origin + '/book?quote=' + encodeURIComponent(q.id);
      go.hidden = false;
    }

    function presetButton(preset, index) {
      var choice = el('button', 'dlr-preset');
      choice.type = 'button';
      choice.disabled = true;
      choice.setAttribute('aria-pressed', 'false');
      choice.appendChild(el('span', 'dlr-preset-label', preset.label));
      var value = el('span', 'dlr-preset-value', '…');
      choice.appendChild(value);
      choice.addEventListener('click', function () { select(index); });
      presets.appendChild(choice);
      return value;
    }

    function load() {
      loaded = true;
      status.textContent = 'Pricing…';
      var values = PRESETS.map(presetButton);
      var settle = function (index, q) {
        quotes[index] = q;
        values[index].textContent = money(q.cap_rate_micro) + ' cap, fee ' + money(q.fee.total_micro);
        presets.children[index].disabled = false;
      };
      requestQuote(options, null).then(function (base) {
        settle(0, base);
        select(0);
        status.textContent = '';
        return Promise.all(PRESETS.slice(1).map(function (preset, i) {
          var cap = Math.round((base.posted_rate_micro * (1 + preset.bump)) / CENT_MICRO) * CENT_MICRO;
          return requestQuote(options, cap).then(function (q) { settle(i + 1, q); }, function () { values[i + 1].textContent = 'Not available'; });
        }));
      }).catch(function (error) {
        status.textContent = error.message;
        status.className = 'dlr-status dlr-error';
        values.forEach(function (value) { value.textContent = 'Not available'; });
      });
    }

    button.addEventListener('click', function () {
      var open = panel.hidden;
      panel.hidden = !open;
      button.setAttribute('aria-expanded', String(open));
      if (open && !loaded) load();
    });
    return made.host;
  }

  window.DodonaLockRate = Object.freeze({ mount: mount });

  if (script && script.dataset && script.dataset.key) {
    var place = function () {
      var target = script.dataset.target ? document.querySelector(script.dataset.target) : null;
      if (target) return mount(target, script.dataset);
      var holder = document.createElement('dodona-lock-rate-slot');
      script.parentNode.insertBefore(holder, script.nextSibling);
      return mount(holder, script.dataset);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', place);
    else place();
  }
}());
