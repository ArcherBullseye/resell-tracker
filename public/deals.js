// ── Deals tab ─────────────────────────────────────────────────────────────────
// Browses scan_results — everything the extension / Apify scans have found,
// persisted server-side with price history and alert state.

let _dealsCache = [];
let _dealsSearchDebounce = null;

const RETAILER_NAMES = {
  lowes: "Lowe's", homedepot: 'Home Depot',
  tractorsupply: 'Tractor Supply', walmart: 'Walmart', browser: 'Browser',
};

// Maps deal retailers onto the fixed Store / Source dropdown options
const DEAL_STORE_OPTIONS = {
  lowes: "Lowe's", homedepot: 'Home Depot', tractorsupply: 'TSC', walmart: 'Walmart',
};

function dealsFilterParams() {
  const params = new URLSearchParams();
  const retailer = document.getElementById('deals-retailer').value;
  const minDisc  = document.getElementById('deals-min-disc').value.trim();
  const maxPrice = document.getElementById('deals-max-price').value.trim();
  const q        = document.getElementById('deals-search').value.trim();
  if (retailer) params.set('retailer', retailer);
  if (minDisc)  params.set('min_discount', minDisc);
  if (maxPrice) params.set('max_price', maxPrice);
  if (q)        params.set('q', q);
  params.set('sort', document.getElementById('deals-sort').value || 'newest');
  params.set('hidden', document.getElementById('deals-show-hidden').checked ? '1' : '0');
  return params;
}

async function loadDeals() {
  const data = await api('/api/deals?' + dealsFilterParams());
  _dealsCache = data.deals || [];

  // Keep retailer dropdown in sync without losing the current selection
  const sel = document.getElementById('deals-retailer');
  const current = sel.value;
  sel.innerHTML = '<option value="">All retailers</option>' + (data.retailers || [])
    .map(r => `<option value="${esc(r.retailer)}">${esc(RETAILER_NAMES[r.retailer] || r.retailer)} (${r.count})</option>`)
    .join('');
  sel.value = current;

  const summary = document.getElementById('deals-summary');
  const showingHidden = document.getElementById('deals-show-hidden').checked;
  summary.textContent = _dealsCache.length
    ? `Showing ${_dealsCache.length}${showingHidden ? ' hidden' : ''} of ${data.total} scanned products` +
      (data.hidden_count && !showingHidden ? ` (${data.hidden_count} hidden)` : '')
    : '';

  const grid  = document.getElementById('deals-grid');
  const empty = document.getElementById('deals-empty');
  grid.innerHTML = _dealsCache.map(renderDealCard).join('');
  empty.style.display = _dealsCache.length ? 'none' : 'block';
}

function dealsFilterChanged() { loadDeals(); }

function dealsSearchInput() {
  clearTimeout(_dealsSearchDebounce);
  _dealsSearchDebounce = setTimeout(loadDeals, 250);
}

function fmtSeen(iso) {
  if (!iso) return '';
  // SQLite CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC
  const d = new Date(iso.replace(' ', 'T') + (iso.endsWith('Z') ? '' : 'Z'));
  if (isNaN(d)) return '';
  const days = Math.round((Date.now() - d.getTime()) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days}d ago`;
}

function renderDealCard(d) {
  const hasDisc = d.discount_pct != null && d.discount_pct > 0;
  const discountCls = d.discount_pct >= 70 ? 'scan-badge-red' : d.discount_pct >= 50 ? 'scan-badge-orange' : 'scan-badge-yellow';
  const dropped = d.prev_price != null && d.now_price != null && d.now_price < d.prev_price;
  const badge = hasDisc
    ? `<div class="scan-badge ${discountCls}">${Math.round(d.discount_pct)}% OFF</div>`
    : dropped
      ? `<div class="scan-badge scan-badge-orange">&#8595; PRICE DROP</div>`
      : `<div class="scan-badge scan-badge-neutral">${esc(RETAILER_NAMES[d.retailer] || d.retailer)}</div>`;
  const imgHtml = d.image
    ? `<img class="scan-card-img" src="${esc(d.image)}" loading="lazy" onerror="this.style.display='none'" />`
    : '<div class="scan-card-img-ph">&#128230;</div>';

  const alertBadge = d.alerted_at
    ? `<span class="deal-alerted" title="Telegram alert sent">&#128225;</span>`
    : '';

  return renderScoreAndCard(d, badge, imgHtml, alertBadge, dropped);
}

// Projected economics row + resale basis line. est_profit is null until a
// product has a resale basis (retailer was-price, or real eBay sold comps).
function dealScoreHtml(d) {
  if (d.est_profit == null) {
    return `<div class="deal-score deal-score-none">No price basis yet &middot;
      <button class="deal-score-link" onclick="dealEbayCheck(${d.id})">check eBay</button></div>`;
  }
  const profitCls = d.est_profit >= 0 ? 'profit-pos' : 'profit-neg';
  const sold = d.resale_basis === 'sold';
  const scoreCls = d.buy_score >= 25 ? 'score-hot' : d.buy_score > 0 ? 'score-ok' : 'score-cold';
  const basis = sold
    ? `eBay sold ~${fmt(d.resale_price)}` +
      (d.sell_through != null ? ` &middot; ${Math.round(d.sell_through * 100)}% sold-through` : '') +
      (d.sold_count ? ` (${d.sold_count})` : '')
    : `est. vs retail ${d.resale_price != null ? fmt(d.resale_price) : '—'}`;
  return `
    <div class="deal-score">
      <span class="deal-score-badge ${scoreCls}" title="Projected net profit × sell-through velocity">${Math.round(d.buy_score)}</span>
      <span class="deal-net ${profitCls}">${d.est_profit >= 0 ? '+' : ''}${fmt(d.est_profit)} net</span>
      ${d.roi != null ? `<span class="deal-roi">${d.roi}% ROI</span>` : ''}
    </div>
    <div class="deal-basis ${sold ? 'basis-sold' : 'basis-retail'}">${basis}</div>`;
}

function renderScoreAndCard(d, badge, imgHtml, alertBadge, dropped) {
  return `
    <div class="scan-card ${d.hidden ? 'deal-hidden' : ''}" id="deal-card-${d.id}">
      ${imgHtml}
      <div class="scan-card-body">
        ${badge}
        <div class="scan-card-name">${esc(d.name)}</div>
        ${d.model ? `<div class="scan-card-model">Model: ${esc(d.model)}</div>` : ''}
        <div class="scan-card-prices">
          ${d.was_price ? `<span class="scan-was">${fmt(d.was_price)}</span>` : (dropped ? `<span class="scan-was">${fmt(d.prev_price)}</span>` : '')}
          <span class="scan-now">${d.now_price != null ? fmt(d.now_price) : '—'}</span>
        </div>
        ${dealScoreHtml(d)}
        <div class="deal-meta">
          ${esc(RETAILER_NAMES[d.retailer] || d.retailer)} · seen ${fmtSeen(d.last_seen)} ${alertBadge}
        </div>
        <div class="deal-ebay" id="deal-ebay-${d.id}"></div>
        <div class="scan-card-actions">
          ${d.url ? `<a class="btn btn-ghost btn-xs" href="${esc(d.url)}" target="_blank" rel="noopener">View &#8599;</a>` : ''}
          <button class="btn btn-ghost btn-xs" onclick="dealEbayCheck(${d.id})" title="Check eBay listing prices">&#128176; eBay</button>
          <button class="btn btn-primary btn-xs" onclick="addDealToTracker(${d.id})">+ Add</button>
          <button class="btn btn-ghost btn-xs deal-hide-btn" onclick="toggleDealHidden(${d.id}, ${d.hidden ? 0 : 1})" title="${d.hidden ? 'Unhide' : 'Hide from deals'}">${d.hidden ? '&#128064;' : '&#10005;'}</button>
        </div>
      </div>
    </div>`;
}

async function dealEbayCheck(id) {
  const deal = _dealsCache.find(d => d.id === id);
  const el = document.getElementById(`deal-ebay-${id}`);
  if (!deal || !el) return;
  el.innerHTML = '<span class="deal-ebay-loading">Checking eBay…</span>';
  try {
    const r = await api('/api/lookup/ebay?q=' + encodeURIComponent(ebayQuery(deal)));
    if (r && r.found) {
      const profit = deal.now_price != null ? +(r.avg * 0.87 - deal.now_price).toFixed(2) : null;
      const cls = profit == null ? '' : (profit > 0 ? 'profit-pos' : 'profit-neg');
      const profitTxt = profit == null ? '' : ` · <strong class="${cls}">${profit > 0 ? '+' : ''}${fmt(profit)} est</strong>`;
      el.innerHTML = `<span class="scan-ebay">eBay listed ~${fmt(r.avg)} (${r.count})${profitTxt}</span>`;
    } else {
      el.innerHTML = `<span class="scan-ebay scan-ebay-none">${esc(r?.error || 'No eBay listings found')}</span>`;
    }
  } catch {
    el.innerHTML = '<span class="scan-ebay scan-ebay-none">eBay lookup failed</span>';
  }
}

async function toggleDealHidden(id, hidden) {
  await api(`/api/deals/${id}/hide`, 'POST', { hidden });
  loadDeals();
}

function addDealToTracker(id) {
  const d = _dealsCache.find(x => x.id === id);
  if (!d) return;
  openModal('add');
  if (d.name)              document.getElementById('item-name').value     = d.name;
  if (d.image)             document.getElementById('item-image').value    = d.image;
  if (d.category)          document.getElementById('item-category').value = d.category;
  if (d.now_price != null) document.getElementById('buy-price').value     = d.now_price;
  if (d.retailer)          setStoreSelect(DEAL_STORE_OPTIONS[d.retailer] || 'Other');
  if (d.image) previewImage(d.image);
  updateProfitPreview();
}

async function clearDeals(scope) {
  const label = scope === 'hidden' ? 'all hidden deals' : 'ALL scanned deals';
  if (!confirm(`Delete ${label}? This cannot be undone.`)) return;
  const r = await api('/api/deals' + (scope ? `?scope=${scope}` : ''), 'DELETE');
  toast(`Deleted ${r.deleted} deals`, 'success');
  loadDeals();
}

// ── Watches (auto-scan schedule) ──────────────────────────────────────────────

async function loadWatches() {
  const data = await api('/api/watches');
  const list = document.getElementById('watches-list');
  const watches = data.watches || [];
  if (!watches.length) {
    list.innerHTML = '<div class="watches-empty">No watched pages yet. Paste a clearance-page URL above.</div>';
    return;
  }
  list.innerHTML = watches.map(renderWatchRow).join('');
}

function watchIntervalLabel(mins) {
  if (mins < 60) return `${mins}m`;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  return `${Math.round(mins / 60)}h`;
}

function renderWatchRow(w) {
  const lastRun = w.last_run ? `last: ${fmtSeen(w.last_run)} (${w.last_count})` : 'never run';
  let host = w.url;
  try { host = new URL(w.url).hostname.replace('www.', '') + new URL(w.url).pathname.slice(0, 30); } catch {}
  return `
    <div class="watch-row ${w.enabled ? '' : 'watch-disabled'}">
      <div class="watch-row-main">
        <div class="watch-row-name" title="${esc(w.url)}">${esc(w.name || host)}</div>
        <div class="watch-row-meta">every ${watchIntervalLabel(w.interval_minutes)} · ${esc(lastRun)}</div>
      </div>
      <label class="watch-toggle" title="${w.enabled ? 'Pause' : 'Resume'}">
        <input type="checkbox" ${w.enabled ? 'checked' : ''} onchange="toggleWatch(${w.id}, this.checked)" />
      </label>
      <button class="btn-icon-tiny" onclick="deleteWatch(${w.id})" title="Delete">&#128465;</button>
    </div>`;
}

async function addWatch() {
  const urlEl = document.getElementById('watch-url');
  const url = urlEl.value.trim();
  const interval = document.getElementById('watch-interval').value;
  if (!url) return toast('Paste a retailer page URL first', 'error');
  const r = await api('/api/watches', 'POST', { url, interval_minutes: interval });
  if (r.error) return toast(r.error, 'error');
  urlEl.value = '';
  toast('Watch added — the extension will scan it on schedule', 'success');
  loadWatches();
}

async function toggleWatch(id, enabled) {
  await api(`/api/watches/${id}`, 'PUT', { enabled });
  loadWatches();
}

async function deleteWatch(id) {
  if (!confirm('Delete this watch?')) return;
  await api(`/api/watches/${id}`, 'DELETE');
  loadWatches();
}
