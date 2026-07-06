const express = require('express');
const fs = require('fs');
const path = require('path');
const { db, getSetting, BACKUP_DIR } = require('../lib/db');
const { sendTelegram } = require('../lib/telegram');
const VERSION = require('../lib/version');

const router = express.Router();

router.get('/settings', (req, res) => {
  const masked = ['EBAY_APP_ID', 'EBAY_CERT_ID', 'UPC_API_KEY', 'TELEGRAM_BOT_TOKEN', 'APIFY_TOKEN'];
  const result = {};
  for (const key of masked) {
    const val = getSetting(key);
    result[key] = val
      ? { configured: true, preview: val.slice(-4).padStart(val.length, '•') }
      : { configured: false, preview: '' };
  }
  result.TELEGRAM_CHAT_ID   = getSetting('TELEGRAM_CHAT_ID');
  result.TSC_STORE_NUMBER   = getSetting('TSC_STORE_NUMBER');
  result.DEAL_MIN_DISCOUNT  = getSetting('DEAL_MIN_DISCOUNT');
  result.DEAL_MIN_DROP      = getSetting('DEAL_MIN_DROP');
  result.DEAL_FEE_PCT       = getSetting('DEAL_FEE_PCT');
  result.DEAL_SHIP_EST      = getSetting('DEAL_SHIP_EST');
  result.VERSION = VERSION;
  res.json(result);
});

router.post('/settings', (req, res) => {
  const allowed = [
    'EBAY_APP_ID', 'EBAY_CERT_ID', 'UPC_API_KEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID',
    'APIFY_TOKEN', 'TSC_STORE_NUMBER', 'DEAL_MIN_DISCOUNT', 'DEAL_MIN_DROP',
    'DEAL_FEE_PCT', 'DEAL_SHIP_EST'
  ];
  const upsert = db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);

  db.transaction(() => {
    for (const key of allowed) {
      if (key in req.body) {
        const val = (req.body[key] || '').trim();
        if (val === '') {
          db.prepare('DELETE FROM settings WHERE key = ?').run(key);
        } else {
          upsert.run(key, val);
        }
      }
    }
  })();

  res.json({ success: true });
});

router.post('/telegram/test', async (req, res) => {
  const result = await sendTelegram('✅ <b>Resell Tracker</b> — Telegram is connected! You\'ll get alerts here when scans find big deals.');
  if (result.ok) res.json({ ok: true });
  else res.status(400).json({ ok: false, error: result.description || result.error || 'Failed' });
});

// ── Schema info ──────────────────────────────────────────────────────────────

router.get('/schema', (req, res) => {
  const versions = db.prepare('SELECT * FROM _schema_version ORDER BY version').all();
  const columns  = db.prepare('PRAGMA table_info(items)').all();
  res.json({ migrations_applied: versions.length, versions, columns });
});

// ── Backup download ──────────────────────────────────────────────────────────

router.get('/backup/download', async (req, res) => {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const tmpPath = path.join(BACKUP_DIR, `download-${Date.now()}.db`);
  try {
    await db.backup(tmpPath);
    res.download(tmpPath, 'resell-backup.db', () => {
      try { fs.unlinkSync(tmpPath); } catch {}
    });
  } catch (e) {
    res.status(500).json({ error: 'Backup failed: ' + e.message });
  }
});

module.exports = router;
