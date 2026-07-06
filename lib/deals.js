const { db, getSetting } = require('./db');
const { notifyDeals } = require('./telegram');
const { scoreDeal } = require('./scoring');

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

function settingNum(key, fallback) {
  const n = num(getSetting(key));
  return n != null && n > 0 ? n : fallback;
}

const getStmt = db.prepare('SELECT * FROM scan_results WHERE retailer = ? AND product_key = ?');

const insertStmt = db.prepare(`
  INSERT INTO scan_results (
    retailer, product_key, name, now_price, was_price, discount_pct,
    url, image, category, model, lowest_price, prev_price,
    resale_price, resale_basis, est_profit, roi, buy_score, scored_at
  ) VALUES (
    @retailer, @product_key, @name, @now_price, @was_price, @discount_pct,
    @url, @image, @category, @model, @lowest_price, @prev_price,
    @resale_price, @resale_basis, @est_profit, @roi, @buy_score, @scored_at
  )
`);

const updateStmt = db.prepare(`
  UPDATE scan_results SET
    name = @name, now_price = @now_price, was_price = @was_price,
    discount_pct = @discount_pct, url = @url, image = @image,
    category = COALESCE(@category, category), model = COALESCE(@model, model),
    lowest_price = @lowest_price, prev_price = @prev_price,
    resale_price = @resale_price, resale_basis = @resale_basis,
    est_profit = @est_profit, roi = @roi, buy_score = @buy_score, scored_at = @scored_at,
    last_seen = CURRENT_TIMESTAMP, times_seen = times_seen + 1
  WHERE retailer = @retailer AND product_key = @product_key
`);

const alertStmt = db.prepare(`
  UPDATE scan_results SET alerted_at = CURRENT_TIMESTAMP, alerted_price = ?
  WHERE retailer = ? AND product_key = ?
`);

// Import a batch of scanned products for one retailer.
//
// Persists/updates each product in scan_results and detects "big deals":
//   1. discount_pct >= DEAL_MIN_DISCOUNT (when the retailer exposes a was-price)
//   2. price dropped >= DEAL_MIN_DROP % vs the previous scan of the same product
// A product is only alerted once per price level — it re-alerts only if the
// price falls at least 3% below the previously alerted price.
//
// Returns { added, updated, deals } and (optionally) sends Telegram alerts.
async function importScanResults(retailer, products, { notify = true } = {}) {
  const minDiscount = settingNum('DEAL_MIN_DISCOUNT', 40);
  const minDrop     = settingNum('DEAL_MIN_DROP', 20);
  const feePct      = settingNum('DEAL_FEE_PCT', 13);
  const shipEst     = num(getSetting('DEAL_SHIP_EST')) || 0;

  // Build the scoring columns for one product. Prefers a real eBay sold comp
  // (resale_basis 'sold') carried on the existing row; otherwise falls back to
  // the retailer's was-price as a retail-basis resale estimate.
  const scoreFor = (buyPrice, was, existing) => {
    let resale = null, basis = null, sellThrough = null;
    if (existing && existing.resale_basis === 'sold' && existing.resale_price != null) {
      resale = existing.resale_price; basis = 'sold'; sellThrough = existing.sell_through;
    } else if (was != null) {
      resale = was; basis = 'retail';
    }
    if (resale == null) {
      return { resale_price: null, resale_basis: null, est_profit: null, roi: null, buy_score: null, scored_at: null };
    }
    const s = scoreDeal({ buyPrice, resalePrice: resale, sellThrough, feePct, shipEst });
    return {
      resale_price: resale, resale_basis: basis,
      est_profit: s.est_profit, roi: s.roi, buy_score: s.buy_score,
      scored_at: new Date().toISOString(),
    };
  };

  let added = 0, updated = 0;
  const deals = [];

  const run = db.transaction(() => {
    for (const p of products) {
      const key = String(p.id || p.url || '').trim();
      const name = (p.name || '').trim();
      if (!key || !name) continue;

      const now = num(p.now_price);
      const was = num(p.was_price);
      let discount = (was && now != null && was > now)
        ? Math.round((1 - now / was) * 100)
        : null;
      if (discount == null && num(p.discount_pct) != null) discount = Math.round(num(p.discount_pct));

      const existing = getStmt.get(retailer, key);
      let isDeal = false;
      let dropPct = null;
      let prevPrice = null;

      if (!existing) {
        insertStmt.run({
          retailer, product_key: key, name,
          now_price: now, was_price: was, discount_pct: discount,
          url: p.url || null, image: p.image || null,
          category: p.category || null, model: p.model || null,
          lowest_price: now, prev_price: null,
          ...scoreFor(now, was, null),
        });
        added++;
        if (discount != null && discount >= minDiscount) isDeal = true;
      } else {
        prevPrice = num(existing.now_price);
        if (prevPrice != null && now != null && now < prevPrice) {
          dropPct = Math.round((1 - now / prevPrice) * 100);
        }
        const lowest = Math.min(
          ...[num(existing.lowest_price), now].filter(v => v != null)
        );
        updateStmt.run({
          retailer, product_key: key, name,
          now_price: now, was_price: was, discount_pct: discount,
          url: p.url || existing.url, image: p.image || existing.image,
          category: p.category || null, model: p.model || null,
          lowest_price: isFinite(lowest) ? lowest : null,
          prev_price: prevPrice,
          ...scoreFor(now, was, existing),
        });
        updated++;

        if (discount != null && discount >= minDiscount) isDeal = true;
        if (dropPct != null && dropPct >= minDrop) isDeal = true;

        // Alert dedupe: only re-alert if price fell ≥3% below last alerted price
        if (isDeal && existing.alerted_price != null &&
            (now == null || now >= existing.alerted_price * 0.97)) {
          isDeal = false;
        }
      }

      if (isDeal && now != null) {
        alertStmt.run(now, retailer, key);
        deals.push({
          name, url: p.url || (existing && existing.url) || null,
          now_price: now, was_price: was, discount_pct: discount,
          drop_pct: dropPct, prev_price: prevPrice,
        });
      }
    }
  });
  run();

  if (notify && deals.length) {
    try { await notifyDeals(retailer, deals); }
    catch (e) { console.error('Telegram notify failed:', e.message); }
  }

  return { added, updated, deals: deals.length };
}

// Recompute est_profit/roi/buy_score for every row from its stored resale data
// and the current fee/shipping settings. No network — used after a settings
// change. Returns the number of rows updated.
function rescoreAll() {
  const feePct  = settingNum('DEAL_FEE_PCT', 13);
  const shipEst = num(getSetting('DEAL_SHIP_EST')) || 0;
  const rows = db.prepare('SELECT id, now_price, was_price, resale_price, resale_basis, sell_through FROM scan_results').all();
  const upd = db.prepare('UPDATE scan_results SET est_profit=@est_profit, roi=@roi, buy_score=@buy_score, resale_price=@resale_price, resale_basis=@resale_basis, scored_at=@scored_at WHERE id=@id');
  let n = 0;
  const run = db.transaction(() => {
    for (const r of rows) {
      const useSold = r.resale_basis === 'sold' && r.resale_price != null;
      const resale = useSold ? r.resale_price : num(r.was_price);
      const basis  = useSold ? 'sold' : (resale != null ? 'retail' : null);
      if (resale == null) continue;
      const s = scoreDeal({ buyPrice: num(r.now_price), resalePrice: resale, sellThrough: useSold ? r.sell_through : null, feePct, shipEst });
      upd.run({ id: r.id, resale_price: resale, resale_basis: basis, est_profit: s.est_profit, roi: s.roi, buy_score: s.buy_score, scored_at: new Date().toISOString() });
      n++;
    }
  });
  run();
  return n;
}

// Attach real eBay sold comps to one scan result (fed by the browser extension,
// which can read eBay's sold-search HTML the server is blocked from). Upgrades
// the row to resale_basis 'sold' and re-scores it with the actual sell-through.
function applySoldComp(id, { resale_price, sold_count = null, sell_through = null }) {
  const row = db.prepare('SELECT * FROM scan_results WHERE id = ?').get(id);
  if (!row) return null;
  const resale = num(resale_price);
  if (resale == null || resale <= 0) return null;
  const feePct  = settingNum('DEAL_FEE_PCT', 13);
  const shipEst = num(getSetting('DEAL_SHIP_EST')) || 0;
  const st = num(sell_through);
  const s = scoreDeal({ buyPrice: num(row.now_price), resalePrice: resale, sellThrough: st, feePct, shipEst });
  db.prepare(`
    UPDATE scan_results SET
      resale_price=@resale_price, resale_basis='sold', sold_count=@sold_count,
      sell_through=@sell_through, est_profit=@est_profit, roi=@roi,
      buy_score=@buy_score, scored_at=@scored_at
    WHERE id=@id
  `).run({
    id, resale_price: resale, sold_count: sold_count != null ? Number(sold_count) : null,
    sell_through: st, est_profit: s.est_profit, roi: s.roi, buy_score: s.buy_score,
    scored_at: new Date().toISOString(),
  });
  return db.prepare('SELECT * FROM scan_results WHERE id = ?').get(id);
}

module.exports = { importScanResults, rescoreAll, applySoldComp };
