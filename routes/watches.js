const express = require('express');
const { db } = require('../lib/db');

const router = express.Router();

function detectRetailer(url) {
  try {
    const host = new URL(url).hostname.replace('www.', '');
    if (host.includes('lowes.com'))         return 'lowes';
    if (host.includes('tractorsupply.com')) return 'tractorsupply';
    if (host.includes('homedepot.com'))     return 'homedepot';
    if (host.includes('walmart.com'))       return 'walmart';
  } catch {}
  return '';
}

router.get('/watches', (req, res) => {
  const rows = db.prepare('SELECT * FROM watches ORDER BY created_at DESC').all();
  res.json({ watches: rows });
});

// Watches whose interval has elapsed — polled by the browser extension.
// Ordered so never-run watches go first, then the most overdue.
router.get('/watches/due', (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM watches
    WHERE enabled = 1
      AND (last_run IS NULL
           OR (julianday('now') - julianday(last_run)) * 24 * 60 >= interval_minutes)
    ORDER BY last_run IS NULL DESC, last_run ASC
  `).all();
  res.json({ watches: rows });
});

router.post('/watches', (req, res) => {
  const { url, name, interval_minutes } = req.body;
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Valid URL required' });
  const retailer = detectRetailer(url);
  if (!retailer) return res.status(400).json({ error: "URL must be a Lowe's, Home Depot, Tractor Supply, or Walmart page" });

  const interval = Math.max(30, parseInt(interval_minutes, 10) || 360);
  const r = db.prepare(
    'INSERT INTO watches (name, url, retailer, interval_minutes) VALUES (?, ?, ?, ?)'
  ).run((name || '').trim(), url.trim(), retailer, interval);
  res.status(201).json({ id: r.lastInsertRowid, retailer });
});

router.put('/watches/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM watches WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  const enabled = 'enabled' in req.body ? (req.body.enabled ? 1 : 0) : existing.enabled;
  const interval = 'interval_minutes' in req.body
    ? Math.max(30, parseInt(req.body.interval_minutes, 10) || existing.interval_minutes)
    : existing.interval_minutes;
  const name = 'name' in req.body ? String(req.body.name || '').trim() : existing.name;

  db.prepare('UPDATE watches SET enabled = ?, interval_minutes = ?, name = ? WHERE id = ?')
    .run(enabled, interval, name, req.params.id);
  res.json({ ok: true });
});

router.delete('/watches/:id', (req, res) => {
  db.prepare('DELETE FROM watches WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Extension reports a completed scan run (even when 0 products were found,
// so the watch doesn't stay perpetually due).
router.post('/watches/:id/ran', (req, res) => {
  const count = parseInt(req.body?.count, 10) || 0;
  const r = db.prepare(
    'UPDATE watches SET last_run = CURRENT_TIMESTAMP, last_count = ? WHERE id = ?'
  ).run(count, req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

module.exports = router;
