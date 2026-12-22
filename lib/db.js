const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'resell.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ── Migrations ───────────────────────────────────────────────────────────────
// Append new entries to add columns/tables. Never edit or reorder existing ones.

const MIGRATIONS = [
  // v1 — initial items table
  `CREATE TABLE IF NOT EXISTS items (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    barcode          TEXT,
    name             TEXT NOT NULL,
    description      TEXT,
    image_url        TEXT,
    category         TEXT,
    buy_price        REAL,
    buy_date         TEXT,
    sell_price       REAL,
    sell_date        TEXT,
    shipping_cost    REAL DEFAULT 0,
    selling_platform TEXT,
    platform_fee_pct REAL DEFAULT 0,
    ebay_avg_price   REAL,
    ebay_low_price   REAL,
    ebay_high_price  REAL,
    status           TEXT DEFAULT 'inventory',
    notes            TEXT,
    created_at       TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at       TEXT DEFAULT CURRENT_TIMESTAMP
  )`,

  // v2 — settings table for API keys configured via the UI
  `CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL DEFAULT '',
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`,

  // v3 — quantity: how many units were purchased in one buy
  `ALTER TABLE items ADD COLUMN quantity INTEGER DEFAULT 1`,

  // v4 — quantity_sold: units sold so far (item fully sold when quantity_sold >= quantity)
  `ALTER TABLE items ADD COLUMN quantity_sold INTEGER DEFAULT 0`,

  // v5 — saved scanner filters with optional schedule and Telegram alerts
  `CREATE TABLE IF NOT EXISTS scanner_filters (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT NOT NULL,
    store_id       TEXT NOT NULL,
    store_name     TEXT DEFAULT '',
    min_discount   INTEGER DEFAULT 40,
    category       TEXT DEFAULT '',
    interval_hours INTEGER DEFAULT 0,
    notify_telegram INTEGER DEFAULT 1,
    last_run       TEXT,
    last_count     INTEGER DEFAULT 0,
    enabled        INTEGER DEFAULT 1,
    created_at     TEXT DEFAULT CURRENT_TIMESTAMP
  )`,

  // v6 — shelf location for physical storage
  `ALTER TABLE items ADD COLUMN shelf TEXT`,

  // v7 — business expenses (supplies, fees, subscriptions); deducted from net profit
  `CREATE TABLE IF NOT EXISTS expenses (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    date        TEXT,
    description TEXT NOT NULL,
    category    TEXT DEFAULT '',
    amount      REAL NOT NULL DEFAULT 0,
    created_at  TEXT DEFAULT CURRENT_TIMESTAMP
  )`,

  // v8 — persistent scan results: every product ever seen by a scan, with price
  //      history highlights and Telegram alert dedupe state
  `CREATE TABLE IF NOT EXISTS scan_results (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    retailer      TEXT NOT NULL,
    product_key   TEXT NOT NULL,
    name          TEXT NOT NULL,
    now_price     REAL,
    was_price     REAL,
    discount_pct  REAL,
    url           TEXT,
    image         TEXT,
    category      TEXT,
    model         TEXT,
    lowest_price  REAL,
    prev_price    REAL,
    first_seen    TEXT DEFAULT CURRENT_TIMESTAMP,
    last_seen     TEXT DEFAULT CURRENT_TIMESTAMP,
    times_seen    INTEGER DEFAULT 1,
    alerted_at    TEXT,
    alerted_price REAL,
    hidden        INTEGER DEFAULT 0,
    UNIQUE(retailer, product_key)
  )`,

  // v9 — watched pages: the browser extension polls these and re-scans on schedule
  `CREATE TABLE IF NOT EXISTS watches (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    name             TEXT DEFAULT '',
    url              TEXT NOT NULL,
    retailer         TEXT DEFAULT '',
    interval_minutes INTEGER DEFAULT 360,
    enabled          INTEGER DEFAULT 1,
    last_run         TEXT,
    last_count       INTEGER DEFAULT 0,
    created_at       TEXT DEFAULT CURRENT_TIMESTAMP
  )`,

  // v10 — return_date: when an item was returned to the retailer for a full
  //       refund (status = 'returned'; excluded from invested/revenue/profit)
  `ALTER TABLE items ADD COLUMN return_date TEXT`,

  // v11 — buy_store: where the item was purchased (the form field existed but
  //       was never persisted); feeds the By Store analytics breakdown
  `ALTER TABLE items ADD COLUMN buy_store TEXT`,

  // v12 — deal scoring: projected resale economics per scanned product, so the
  //       Deals tab can rank by buy-score (projected net profit × velocity).
  //       resale_basis: 'retail' (was_price) now, 'sold' (eBay comps) later.
  `ALTER TABLE scan_results ADD COLUMN resale_price REAL`,
  `ALTER TABLE scan_results ADD COLUMN resale_basis TEXT`,
  `ALTER TABLE scan_results ADD COLUMN sell_through REAL`,
  `ALTER TABLE scan_results ADD COLUMN sold_count INTEGER`,
  `ALTER TABLE scan_results ADD COLUMN est_profit REAL`,
  `ALTER TABLE scan_results ADD COLUMN roi REAL`,
  `ALTER TABLE scan_results ADD COLUMN buy_score REAL`,
  `ALTER TABLE scan_results ADD COLUMN scored_at TEXT`,

  // v13 — backfill retail-basis scores for products scanned before v12, using
  //       default fee 13% / $0 ship (0.87 = 1 - 0.13). New scans and a Settings
  //       save recompute with the user's actual fee/shipping values.
  `UPDATE scan_results
     SET resale_price = was_price,
         resale_basis = 'retail',
         est_profit   = ROUND(was_price * 0.87 - now_price, 2),
         roi          = CAST(ROUND((was_price * 0.87 - now_price) / now_price * 100) AS INTEGER),
         buy_score    = ROUND(MAX(was_price * 0.87 - now_price, 0) * 0.6, 2),
         scored_at    = CURRENT_TIMESTAMP
   WHERE scored_at IS NULL AND was_price IS NOT NULL AND now_price IS NOT NULL AND now_price > 0`,

  // v14 — msrp: manufacturer's suggested retail price, a reference point to judge
  //       at a glance how good a buy (or resale target) a price is.
  `ALTER TABLE items ADD COLUMN msrp REAL`,

  // Photos are kept out of the item list and included in SQLite backups.
  `CREATE TABLE item_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    source TEXT NOT NULL
  );
  CREATE INDEX item_photos_item_position ON item_photos (item_id, position)`,

  // Shared snapshots of remote item photos, included in SQLite backups.
  `CREATE TABLE item_image_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL UNIQUE,
    mime TEXT,
    bytes BLOB,
    retry_after INTEGER NOT NULL DEFAULT 0
  )`,
];

function runMigrations() {
  db.exec(`CREATE TABLE IF NOT EXISTS _schema_version (
    version INTEGER PRIMARY KEY,
    applied TEXT DEFAULT CURRENT_TIMESTAMP
  )`);

  const applied = new Set(
    db.prepare('SELECT version FROM _schema_version').all().map(r => r.version)
  );
  const insert = db.prepare('INSERT INTO _schema_version (version) VALUES (?)');

  db.transaction(() => {
    MIGRATIONS.forEach((sql, idx) => {
      const v = idx + 1;
      if (!applied.has(v)) {
        db.exec(sql);
        insert.run(v);
        console.log(`Migration v${v} applied`);
      }
    });
  })();
}

// Run migrations at load time so any module that prepares statements against
// these tables (lib/deals.js, routes/*) can safely require this module.
runMigrations();

// ── Daily backups ─────────────────────────────────────────────────────────────

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = 14;

async function doBackup() {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const filename = `resell-${new Date().toISOString().slice(0, 10)}.db`;
  try {
    await db.backup(path.join(BACKUP_DIR, filename));
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('resell-') && f.endsWith('.db'))
      .sort();
    while (files.length > BACKUP_KEEP) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    console.log(`Backup saved: ${filename}`);
  } catch (e) {
    console.error('Backup failed:', e.message);
  }
}

function startBackups() {
  doBackup();
  setInterval(doBackup, 24 * 60 * 60 * 1000);
}

// ── Settings ──────────────────────────────────────────────────────────────────
// DB setting takes priority over env var, env var is the fallback.

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return (row && row.value) || process.env[key] || '';
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value);
}

module.exports = { db, DATA_DIR, BACKUP_DIR, runMigrations, startBackups, getSetting, setSetting };
