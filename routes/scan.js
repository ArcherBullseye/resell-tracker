const express = require('express');
const fetch = require('node-fetch');
const { getSetting } = require('../lib/db');
const { APIFY_BASE, RETAILER_ACTORS } = require('../lib/apify');
const { importScanResults } = require('../lib/deals');

const router = express.Router();

// ── Apify cloud scanner ───────────────────────────────────────────────────────

router.get('/scan/retailers', (req, res) => {
  res.json(Object.entries(RETAILER_ACTORS).map(([key, r]) => ({ key, label: r.label })));
});

router.post('/scan/run', async (req, res) => {
  const { retailer, keyword, opts = {} } = req.body;
  const token = getSetting('APIFY_TOKEN');
  if (!token) return res.status(400).json({ error: 'APIFY_TOKEN not configured — add it in Settings → Apify.' });
  const config = RETAILER_ACTORS[retailer];
  if (!config) return res.status(400).json({ error: `Unknown retailer: ${retailer}` });
  const actorId = getSetting(`APIFY_ACTOR_${retailer.toUpperCase()}`) || config.actorId;

  // Merge saved per-retailer settings into opts
  if (retailer === 'tractorsupply' && !opts.storeNumber) {
    const saved = getSetting('TSC_STORE_NUMBER');
    if (saved) opts.storeNumber = saved;
  }

  try {
    const r = await fetch(
      `${APIFY_BASE}/acts/${encodeURIComponent(actorId)}/runs?token=${token}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config.buildInput(keyword || 'clearance', opts)) }
    );
    if (!r.ok) {
      const txt = await r.text();
      return res.status(r.status).json({ error: `Apify error (${r.status}): ${txt.slice(0, 200)}` });
    }
    const { data } = await r.json();
    res.json({ runId: data.id, datasetId: data.defaultDatasetId, status: data.status });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/scan/status/:runId', async (req, res) => {
  const token = getSetting('APIFY_TOKEN');
  if (!token) return res.status(400).json({ error: 'APIFY_TOKEN not configured' });
  try {
    const r = await fetch(`${APIFY_BASE}/actor-runs/${req.params.runId}?token=${token}`);
    const { data: run } = await r.json();
    if (run.status === 'SUCCEEDED') {
      const retailer = req.query.retailer || 'lowes';
      const config = RETAILER_ACTORS[retailer] || RETAILER_ACTORS.lowes;
      const ir = await fetch(`${APIFY_BASE}/datasets/${run.defaultDatasetId}/items?token=${token}&limit=1000`);
      const items = await ir.json();
      const products = items.map(config.normalize).filter(p => p.name);
      // Apify results feed the Deals tab + Telegram alerts too
      importScanResults(retailer, products).catch(() => {});
      res.json({ status: 'SUCCEEDED', products, total: items.length });
    } else if (['FAILED', 'ABORTED', 'TIMED-OUT'].includes(run.status)) {
      res.json({ status: run.status, error: `Scan ${run.status.toLowerCase()}. Check your Apify console for details.` });
    } else {
      res.json({ status: run.status });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Browser-extension import ──────────────────────────────────────────────────

// Legacy in-memory buffer kept for old bookmarklets that poll /scan/pending
let _pendingImportBuffer = [];

// Chrome extension (or bookmarklet) POSTs scraped products from retailer pages.
// Products are persisted to scan_results, deal detection runs, and Telegram
// alerts fire for anything that clears the thresholds.
router.post('/scan/import', async (req, res) => {
  const { retailer = 'browser', products = [], notify } = req.body;
  if (!Array.isArray(products) || products.length === 0)
    return res.status(400).json({ error: 'No products provided' });

  let result = { added: 0, updated: 0, deals: 0 };
  try {
    result = await importScanResults(retailer, products, { notify: notify !== false });
  } catch (e) {
    console.error('Scan import failed:', e.message);
    return res.status(500).json({ error: e.message });
  }

  // Keep the legacy pending buffer in sync for older clients (capped — the
  // current UI reads from /api/deals instead of polling this buffer)
  const seen = new Set(_pendingImportBuffer.map(p => p.id || p.url).filter(Boolean));
  for (const p of products) {
    const key = p.id || p.url;
    if (!key || !seen.has(key)) {
      _pendingImportBuffer.push({ ...p, _retailer: retailer });
      if (key) seen.add(key);
    }
  }
  if (_pendingImportBuffer.length > 2000) {
    _pendingImportBuffer = _pendingImportBuffer.slice(-2000);
  }

  res.json({ ok: true, ...result, total: _pendingImportBuffer.length });
});

// Legacy: returns accumulated products and clears the buffer
router.get('/scan/pending', (req, res) => {
  if (_pendingImportBuffer.length === 0) return res.json({ products: null });
  const products = [..._pendingImportBuffer];
  _pendingImportBuffer = [];
  res.json({ products, count: products.length });
});

module.exports = router;
