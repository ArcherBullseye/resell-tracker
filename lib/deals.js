const { db, getSetting } = require('./db');
const { notifyDeals } = require('./telegram');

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
    url, image, category, model, lowest_price, prev_price
  ) VALUES (
    @retailer, @product_key, @name, @now_price, @was_price, @discount_pct,
    @url, @image, @category, @model, @lowest_price, @prev_price
  )
`);

const updateStmt = db.prepare(`
  UPDATE scan_results SET
    name = @name, now_price = @now_price, was_price = @was_price,
    discount_pct = @discount_pct, url = @url, image = @image,
    category = COALESCE(@category, category), model = COALESCE(@model, model),
    lowest_price = @lowest_price, prev_price = @prev_price,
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

module.exports = { importScanResults };
