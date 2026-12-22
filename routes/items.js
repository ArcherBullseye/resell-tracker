const express = require('express');
const { db } = require('../lib/db');
const { displayImageColumn, scheduleImageCache, sendCachedImage } = require('../lib/item-image-cache');
const { readPhotos, validatePhotos, writePhotos, sendPhoto, thumbnailColumn } = require('../lib/item-photos');

const router = express.Router();

// ── Items CRUD ───────────────────────────────────────────────────────────────

router.get('/items', (req, res) => {
  const { status } = req.query;
  let rows;
  if (status === 'inventory') {
    rows = db.prepare(`SELECT items.*, ${displayImageColumn}, ${thumbnailColumn} FROM items WHERE status = ? ORDER BY buy_date DESC, created_at DESC`).all(status);
  } else if (status === 'sold') {
    rows = db.prepare(`SELECT items.*, ${displayImageColumn}, ${thumbnailColumn} FROM items WHERE status = ? ORDER BY sell_date DESC, created_at DESC`).all(status);
  } else if (status === 'returned') {
    rows = db.prepare(`SELECT items.*, ${displayImageColumn}, ${thumbnailColumn} FROM items WHERE status = ? ORDER BY return_date DESC, created_at DESC`).all(status);
  } else {
    // All items: inventory first, each group sorted by its relevant date
    rows = db.prepare(`
      SELECT items.*, ${displayImageColumn}, ${thumbnailColumn} FROM items
      ORDER BY
        CASE WHEN status = 'inventory' THEN 0 ELSE 1 END ASC,
        CASE WHEN status = 'inventory' THEN buy_date
             ELSE COALESCE(sell_date, return_date, buy_date) END DESC,
        created_at DESC
    `).all();
  }
  res.json(rows);
});

router.get('/item-images/:id', sendCachedImage);
router.get('/items/:id/photos/:photoId', sendPhoto);

router.get('/items/:id', (req, res) => {
  const row = db.prepare(`SELECT items.*, ${displayImageColumn} FROM items WHERE id = ?`).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json({ ...row, photos: readPhotos(row.id) });
});

function itemValues(body, existing) {
  return {
    barcode: body.barcode || null,
    name: body.name,
    description: body.description === undefined ? existing?.description ?? null : body.description || null,
    image_url: body.image_url || null,
    category: body.category || null,
    shelf: body.shelf || null,
    buy_price: body.buy_price ?? null,
    buy_date: body.buy_date || null,
    buy_store: body.buy_store || null,
    msrp: body.msrp ?? null,
    sell_price: body.sell_price ?? null,
    sell_date: body.sell_date || null,
    shipping_cost: body.shipping_cost || 0,
    selling_platform: body.selling_platform || null,
    platform_fee_pct: body.platform_fee_pct || 0,
    ebay_avg_price: body.ebay_avg_price ?? null,
    ebay_low_price: body.ebay_low_price ?? null,
    ebay_high_price: body.ebay_high_price ?? null,
    status: body.status || 'inventory',
    notes: body.notes || null,
    quantity: body.quantity || 1,
    quantity_sold: body.quantity_sold ?? existing?.quantity_sold ?? 0,
    return_date: body.return_date === undefined ? existing?.return_date ?? null : body.return_date || null,
  };
}

const insertItem = db.prepare(`
  INSERT INTO items (
    barcode, name, description, image_url, category, shelf,
    buy_price, buy_date, buy_store, msrp, sell_price, sell_date,
    shipping_cost, selling_platform, platform_fee_pct,
    ebay_avg_price, ebay_low_price, ebay_high_price,
    status, notes, quantity, quantity_sold, return_date
  ) VALUES (
    @barcode, @name, @description, @image_url, @category, @shelf,
    @buy_price, @buy_date, @buy_store, @msrp, @sell_price, @sell_date,
    @shipping_cost, @selling_platform, @platform_fee_pct,
    @ebay_avg_price, @ebay_low_price, @ebay_high_price,
    @status, @notes, @quantity, @quantity_sold, @return_date
  )
`);

const insertItems = db.transaction((item, photos, copies) => {
  let firstId;
  for (let index = 0; index < copies; index++) {
    const id = insertItem.run(item).lastInsertRowid;
    if (photos?.length) writePhotos(id, photos);
    firstId ??= id;
  }
  return firstId;
});

function validateItem(body, item) {
  if (typeof item.name !== 'string' || !item.name.trim()) return 'Name is required.';
  if (body.quantity_sold !== undefined && (!Number.isSafeInteger(item.quantity_sold) ||
      item.quantity_sold < 0 || item.quantity_sold > item.quantity)) {
    return 'Quantity sold must be between zero and the purchase quantity.';
  }
  return null;
}

const importItems = db.transaction(items => items.map(({ item, photos }) => {
  const id = insertItem.run(item).lastInsertRowid;
  if (photos?.length) writePhotos(id, photos);
  return id;
}));

router.post('/items/import', (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    return res.status(400).json({ error: 'Import between 1 and 50 items at a time.' });
  }
  const records = [];
  for (const [index, body] of items.entries()) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: `Item ${index + 1} is invalid.`, index });
    }
    const item = itemValues(body);
    const error = validateItem(body, item) || validatePhotos(body.photos, []);
    if (error) return res.status(400).json({ error: `Item ${index + 1}: ${error}`, index });
    records.push({ item, photos: body.photos });
  }
  const ids = importItems(records);
  scheduleImageCache();
  res.status(201).json({ ids });
});

router.post('/items', (req, res) => {
  const { photos, copies = 1 } = req.body;
  if (!Number.isSafeInteger(copies) || copies < 1 || copies > 1000 || (copies > 1 && photos?.length)) {
    return res.status(400).json({ error: 'Use a quantity of up to 1,000 for separate cards. Photos belong to one item record.' });
  }
  const item = itemValues(req.body);
  const error = validateItem(req.body, item) || validatePhotos(photos, []);
  if (error) return res.status(400).json({ error });
  const id = insertItems(item, photos, copies);
  scheduleImageCache();
  res.status(201).json({ id });
});

const updateItem = db.prepare(`
  UPDATE items SET
    barcode = @barcode, name = @name, description = @description,
    image_url = @image_url, category = @category, shelf = @shelf,
    buy_price = @buy_price, buy_date = @buy_date, buy_store = @buy_store,
    msrp = @msrp,
    sell_price = @sell_price, sell_date = @sell_date,
    shipping_cost = @shipping_cost, selling_platform = @selling_platform,
    platform_fee_pct = @platform_fee_pct,
    ebay_avg_price = @ebay_avg_price, ebay_low_price = @ebay_low_price,
    ebay_high_price = @ebay_high_price,
    status = @status, notes = @notes, quantity = @quantity,
    quantity_sold = @quantity_sold, return_date = @return_date,
    updated_at = CURRENT_TIMESTAMP
  WHERE id = @id
`);

const updateItemAndPhotos = db.transaction((item, photos, existingPhotos) => {
  updateItem.run(item);
  if (photos !== undefined) writePhotos(item.id, photos, existingPhotos);
});

router.put('/items/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const { photos } = req.body;
  const existingPhotos = photos === undefined ? [] : readPhotos(existing.id);
  const item = itemValues(req.body, existing);
  const error = validateItem(req.body, item) || validatePhotos(photos, existingPhotos);
  if (error) return res.status(400).json({ error });
  updateItemAndPhotos({ ...item, id: existing.id }, photos, existingPhotos);
  scheduleImageCache();
  res.json({ success: true });
});

router.delete('/items/:id', (req, res) => {
  const existing = db.prepare('SELECT id FROM items WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM items WHERE id = ?').run(req.params.id);
  scheduleImageCache();
  res.json({ success: true });
});

// Mark an item returned to the retailer for a full refund. The buy cost comes
// back, so returned items are excluded from invested/revenue/profit entirely.
router.post('/items/:id/return', (req, res) => {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });

  if (req.body && req.body.undo) {
    // Restore to sold if it had a completed sale, otherwise back to inventory
    const restored = (item.sell_price != null && (item.quantity_sold || 0) >= (item.quantity || 1))
      ? 'sold' : 'inventory';
    db.prepare(`
      UPDATE items SET status = ?, return_date = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(restored, item.id);
    return res.json({ success: true, status: restored });
  }

  const returnDate = (req.body && req.body.return_date) || new Date().toISOString().slice(0, 10);
  db.prepare(`
    UPDATE items SET status = 'returned', return_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(returnDate, item.id);
  res.json({ success: true, status: 'returned' });
});

// Quick-sell one unit from a multi-quantity item
router.post('/items/:id/sell', (req, res) => {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });

  const { sell_price, sell_date, selling_platform, platform_fee_pct, shipping_cost } = req.body;
  const newQtySold = (item.quantity_sold || 0) + 1;
  const fullySold  = newQtySold >= (item.quantity || 1);

  db.prepare(`
    UPDATE items SET
      quantity_sold    = @quantity_sold,
      sell_price       = @sell_price,
      sell_date        = @sell_date,
      selling_platform = @selling_platform,
      platform_fee_pct = @platform_fee_pct,
      shipping_cost    = @shipping_cost,
      status           = @status,
      updated_at       = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({
    id: item.id,
    quantity_sold:    newQtySold,
    sell_price:       sell_price || null,
    sell_date:        sell_date || null,
    selling_platform: selling_platform || null,
    platform_fee_pct: platform_fee_pct || 0,
    shipping_cost:    shipping_cost || 0,
    status:           fullySold ? 'sold' : 'inventory'
  });

  res.json({ success: true, fully_sold: fullySold, quantity_sold: newQtySold });
});

// ── Dashboard stats ──────────────────────────────────────────────────────────

router.get('/stats', (req, res) => {
  const total     = db.prepare('SELECT COUNT(*) as c FROM items').get().c;
  const inventory = db.prepare("SELECT COUNT(*) as c FROM items WHERE status='inventory'").get().c;
  const sold      = db.prepare("SELECT COUNT(*) as c FROM items WHERE status='sold'").get().c;
  const returned  = db.prepare("SELECT COUNT(*) as c FROM items WHERE status='returned'").get().c;

  // Returned items were fully refunded, so their cost (and any recorded sale
  // figures) are excluded from every money stat — a return is a wash.
  const inventoryValue = db.prepare("SELECT COALESCE(SUM(buy_price * COALESCE(quantity,1)),0) as s FROM items WHERE status='inventory'").get().s;
  const totalInvested = db.prepare("SELECT COALESCE(SUM(buy_price * COALESCE(quantity,1)),0) as s FROM items WHERE status != 'returned'").get().s;
  const totalRevenue  = db.prepare("SELECT COALESCE(SUM(sell_price * COALESCE(quantity_sold,1)),0) as s FROM items WHERE quantity_sold > 0 AND status != 'returned'").get().s;
  const totalShipping = db.prepare("SELECT COALESCE(SUM(shipping_cost * COALESCE(quantity_sold,1)),0) as s FROM items WHERE quantity_sold > 0 AND status != 'returned'").get().s;
  const totalFees     = db.prepare(
    "SELECT COALESCE(SUM(sell_price * platform_fee_pct / 100 * COALESCE(quantity_sold,1)), 0) as s FROM items WHERE quantity_sold > 0 AND status != 'returned'"
  ).get().s;
  const totalExpenses = db.prepare('SELECT COALESCE(SUM(amount),0) as s FROM expenses').get().s;
  const agingCount   = db.prepare(
    "SELECT COUNT(*) as c FROM items WHERE status='inventory' AND buy_date IS NOT NULL AND julianday('now') - julianday(buy_date) >= 20"
  ).get().c;

  res.json({
    total, inventory, sold, returned, inventoryValue, totalInvested, totalRevenue,
    netProfit: totalRevenue - totalInvested - totalExpenses,
    totalShipping, totalFees, totalExpenses, agingCount
  });
});

// ── Analytics ─────────────────────────────────────────────────────────────────

router.get('/analytics', (req, res) => {
  const categories = db.prepare(`
    SELECT
      COALESCE(NULLIF(TRIM(category),''), 'Uncategorized') as category,
      COUNT(*) as total_items,
      SUM(CASE WHEN status='sold' THEN 1 ELSE 0 END) as sold_count,
      COALESCE(SUM(CASE WHEN status='sold' THEN sell_price ELSE 0 END), 0) as revenue,
      COALESCE(SUM(CASE WHEN status != 'returned' THEN buy_price ELSE 0 END), 0) as invested,
      COALESCE(AVG(CASE WHEN status='sold' AND buy_price > 0
        THEN (sell_price - buy_price) / buy_price * 100.0 END), 0) as avg_roi,
      COALESCE(AVG(CASE WHEN status='sold' AND sell_date IS NOT NULL AND buy_date IS NOT NULL
        THEN julianday(sell_date) - julianday(buy_date) END), 0) as avg_days
    FROM items
    GROUP BY COALESCE(NULLIF(TRIM(category),''), 'Uncategorized')
    ORDER BY revenue DESC
  `).all();

  const platforms = db.prepare(`
    SELECT
      selling_platform as platform,
      COUNT(*) as sold_count,
      COALESCE(SUM(sell_price), 0) as revenue,
      COALESCE(AVG(CASE WHEN buy_price > 0
        THEN (sell_price - buy_price - COALESCE(shipping_cost,0) - sell_price * platform_fee_pct / 100.0) / buy_price * 100.0 END), 0) as avg_roi
    FROM items
    WHERE status='sold' AND selling_platform IS NOT NULL AND TRIM(selling_platform) != ''
    GROUP BY selling_platform
    ORDER BY revenue DESC
  `).all();

  const stores = db.prepare(`
    SELECT
      TRIM(buy_store) as store,
      COUNT(*) as total_items,
      SUM(CASE WHEN status='sold' THEN 1 ELSE 0 END) as sold_count,
      SUM(CASE WHEN status='returned' THEN 1 ELSE 0 END) as returned_count,
      COALESCE(SUM(CASE WHEN status='sold' THEN sell_price ELSE 0 END), 0) as revenue,
      COALESCE(SUM(CASE WHEN status != 'returned' THEN buy_price ELSE 0 END), 0) as invested,
      COALESCE(AVG(CASE WHEN status='sold' AND buy_price > 0
        THEN (sell_price - buy_price) / buy_price * 100.0 END), 0) as avg_roi
    FROM items
    WHERE buy_store IS NOT NULL AND TRIM(buy_store) != ''
    GROUP BY TRIM(buy_store) COLLATE NOCASE
    ORDER BY revenue DESC, invested DESC
  `).all();

  res.json({ categories, platforms, stores });
});

// ── Expenses ───────────────────────────────────────────────────────────────────

router.get('/expenses', (req, res) => {
  const rows = db.prepare('SELECT * FROM expenses ORDER BY date DESC, id DESC').all();
  const total = rows.reduce((s, r) => s + (r.amount || 0), 0);
  res.json({ expenses: rows, total });
});

router.post('/expenses', (req, res) => {
  const { date, description, category, amount } = req.body;
  const amt = Number(amount);
  if (!description || !String(description).trim()) return res.status(400).json({ error: 'description required' });
  if (amount == null || isNaN(amt)) return res.status(400).json({ error: 'valid amount required' });
  const r = db.prepare('INSERT INTO expenses (date, description, category, amount) VALUES (?, ?, ?, ?)')
    .run(date || new Date().toISOString().slice(0, 10), String(description).trim(), (category || '').trim(), amt);
  res.status(201).json({ id: r.lastInsertRowid });
});

router.delete('/expenses/:id', (req, res) => {
  db.prepare('DELETE FROM expenses WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
