const express = require('express');
const { db } = require('../lib/db');
const { rescoreAll, applySoldComp } = require('../lib/deals');

const router = express.Router();

// Browse persisted scan results ("deals")
router.get('/deals', (req, res) => {
  const { retailer, min_discount, max_price, q, sort = 'newest', hidden = '0' } = req.query;

  const where = [];
  const params = {};

  if (hidden === '0' || hidden === '1') { where.push('hidden = @hidden'); params.hidden = Number(hidden); }
  if (retailer) { where.push('retailer = @retailer'); params.retailer = retailer; }
  if (min_discount) { where.push('discount_pct >= @min_discount'); params.min_discount = Number(min_discount); }
  if (max_price) { where.push('(now_price IS NOT NULL AND now_price <= @max_price)'); params.max_price = Number(max_price); }
  if (q) { where.push('(name LIKE @q OR model LIKE @q OR category LIKE @q)'); params.q = `%${q}%`; }

  const orderMap = {
    score:      'buy_score IS NULL, buy_score DESC, last_seen DESC',
    profit:     'est_profit IS NULL, est_profit DESC',
    roi:        'roi IS NULL, roi DESC',
    discount:   'discount_pct IS NULL, discount_pct DESC, last_seen DESC',
    price_asc:  'now_price IS NULL, now_price ASC',
    price_desc: 'now_price IS NULL, now_price DESC',
    newest:     'last_seen DESC, id DESC',
    alerted:    'alerted_at IS NULL, alerted_at DESC',
  };
  const orderBy = orderMap[sort] || orderMap.newest;

  const sql = `
    SELECT * FROM scan_results
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${orderBy}
    LIMIT 500
  `;
  const deals = db.prepare(sql).all(params);

  const retailers = db.prepare(
    'SELECT retailer, COUNT(*) as count FROM scan_results GROUP BY retailer ORDER BY count DESC'
  ).all();
  const totals = db.prepare(
    'SELECT COUNT(*) as total, SUM(CASE WHEN hidden=1 THEN 1 ELSE 0 END) as hidden FROM scan_results'
  ).get();

  res.json({ deals, retailers, total: totals.total, hidden_count: totals.hidden || 0 });
});

// Recompute all scores from stored resale data + current fee/ship settings.
router.post('/deals/rescore', (req, res) => {
  const n = rescoreAll();
  res.json({ ok: true, rescored: n });
});

// Ingest real eBay sold comps for one deal (posted by the browser extension).
router.post('/deals/:id/comps', (req, res) => {
  const row = applySoldComp(req.params.id, req.body || {});
  if (!row) return res.status(400).json({ error: 'Invalid deal id or resale_price' });
  res.json({ ok: true, deal: row });
});

router.post('/deals/:id/hide', (req, res) => {
  const hidden = req.body.hidden ? 1 : 0;
  const r = db.prepare('UPDATE scan_results SET hidden = ? WHERE id = ?').run(hidden, req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true, hidden });
});

// Clear scan results. scope=hidden deletes only hidden rows; scope=stale deletes
// rows not seen in 14+ days; default deletes everything.
router.delete('/deals', (req, res) => {
  const { scope } = req.query;
  let r;
  if (scope === 'hidden') {
    r = db.prepare('DELETE FROM scan_results WHERE hidden = 1').run();
  } else if (scope === 'stale') {
    r = db.prepare("DELETE FROM scan_results WHERE julianday('now') - julianday(last_seen) >= 14").run();
  } else {
    r = db.prepare('DELETE FROM scan_results').run();
  }
  res.json({ ok: true, deleted: r.changes });
});

module.exports = router;
