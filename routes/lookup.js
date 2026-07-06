const express = require('express');
const fetch = require('node-fetch');
const { getSetting } = require('../lib/db');
const { browseSearch, itemPrice, shippingCost } = require('../lib/ebay');

const router = express.Router();

router.get('/lookup/barcode', async (req, res) => {
  const { upc } = req.query;
  if (!upc) return res.status(400).json({ error: 'upc required' });

  try {
    const apiKey = getSetting('UPC_API_KEY');
    const base = apiKey
      ? 'https://api.upcitemdb.com/prod/v1/lookup'
      : 'https://api.upcitemdb.com/prod/trial/lookup';
    const headers = apiKey ? { 'user_key': apiKey } : {};

    const response = await fetch(`${base}?upc=${encodeURIComponent(upc)}`, { headers });
    const data = await response.json();

    if (!data.items || data.items.length === 0) return res.json({ found: false });

    const item = data.items[0];
    res.json({
      found: true,
      name: item.title, description: item.description,
      brand: item.brand, category: item.category,
      image_url: item.images?.[0] || null, images: item.images || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Price stats from active eBay listings (Browse API). These are asking prices,
// not sold prices — `basis: 'active'` flags that for the UI. Sold comps need
// eBay's restricted Marketplace Insights API.
router.get('/lookup/ebay', async (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'q required' });

  try {
    const items = await browseSearch(q, { limit: 25 });
    const prices = items.map(itemPrice).filter(p => p > 0);
    if (prices.length === 0) return res.json({ found: false, count: 0, basis: 'active' });

    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;

    res.json({
      found: true, count: prices.length, basis: 'active',
      avg: +avg.toFixed(2), low: +Math.min(...prices).toFixed(2), high: +Math.max(...prices).toFixed(2),
      recentSales: items.slice(0, 5).map(i => ({
        title:   i.title,
        price:   itemPrice(i),
        condition: i.condition || null,
        itemUrl: i.itemWebUrl || null
      }))
    });
  } catch (err) {
    const status = err.code === 'NO_CREDS' ? 400 : 502;
    res.status(status).json({ error: err.message });
  }
});

router.get('/lookup/ebay/lowest', async (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'q required' });

  try {
    const items = await browseSearch(q, { limit: 5, sort: 'price' });
    if (!items.length) return res.json({ found: false });
    const price    = itemPrice(items[0]);
    const shipping = shippingCost(items[0]);
    res.json({ found: true, price, shipping, total: +(price + shipping).toFixed(2), basis: 'active' });
  } catch (err) {
    const status = err.code === 'NO_CREDS' ? 400 : 502;
    res.status(status).json({ error: err.message });
  }
});

module.exports = router;
