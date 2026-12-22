require('dotenv').config();
const express = require('express');
const path = require('path');

const VERSION = require('./lib/version');
const { scheduleImageCache } = require('./lib/item-image-cache');
const { startBackups } = require('./lib/db'); // requiring lib/db also runs migrations

const app = express();
const PORT = process.env.PORT || 3000;

startBackups();
scheduleImageCache();
setInterval(scheduleImageCache, 60000).unref();

app.use('/api/items/import', express.json({ limit: '32mb' }));
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Allow browser extensions running on retailer sites to reach local API
app.use('/api', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use('/api', require('./routes/items'));     // items CRUD, sell, stats, analytics, expenses
app.use('/api', require('./routes/settings'));  // settings, telegram test, schema, backup
app.use('/api', require('./routes/lookup'));    // barcode + eBay lookups
app.use('/api', require('./routes/scan'));      // Apify scanner + extension import
app.use('/api', require('./routes/deals'));     // browse persisted scan results
app.use('/api', require('./routes/watches'));   // auto-scan watch schedule

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Resell Tracker v${VERSION} running on port ${PORT}`);
});
