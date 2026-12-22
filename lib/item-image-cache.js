const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const ipaddr = require('ipaddr.js');
const fetch = require('node-fetch');
const { db } = require('./db');

const MAX_BYTES = 5 * 1024 * 1024;
const RETRY_DELAY = 12 * 60 * 60 * 1000;
const pendingImages = db.prepare(`
  SELECT source FROM (
    SELECT image_url AS source FROM items WHERE image_url LIKE 'http://%' OR image_url LIKE 'https://%'
    UNION
    SELECT source FROM item_photos WHERE source LIKE 'http://%' OR source LIKE 'https://%'
  ) AS photos
  WHERE NOT EXISTS (
    SELECT 1 FROM item_image_cache AS cached
    WHERE cached.source = photos.source AND (cached.bytes IS NOT NULL OR cached.retry_after > ?)
  )
  LIMIT 6
`);
const storeImage = db.prepare(`
  INSERT INTO item_image_cache (source, mime, bytes, retry_after) VALUES (?, ?, ?, ?)
  ON CONFLICT(source) DO UPDATE SET mime = excluded.mime, bytes = excluded.bytes, retry_after = excluded.retry_after
  WHERE item_image_cache.bytes IS NULL
`);
const removeUnusedImages = db.prepare(`
  DELETE FROM item_image_cache
  WHERE source NOT IN (
    SELECT image_url FROM items WHERE image_url LIKE 'http://%' OR image_url LIKE 'https://%'
    UNION ALL
    SELECT source FROM item_photos WHERE source LIKE 'http://%' OR source LIKE 'https://%'
  )
`);
const findImage = db.prepare('SELECT mime, bytes FROM item_image_cache WHERE id = ? AND bytes IS NOT NULL');

function rasterMime(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)$/.test(bytes.toString('ascii', 8, 12))) return 'image/avif';
  return null;
}

function isPublicAddress(address) {
  return ipaddr.isValid(address) && ipaddr.process(address).range() === 'unicast';
}

// Resolve and filter the addresses at connection time, including on redirects.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, family: options.family || 0 }, (error, addresses) => {
    if (error) return callback(error);
    const allowed = addresses.filter(({ address }) => isPublicAddress(address));
    if (!allowed.length) return callback(new Error('Image host has no public IP address'));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

const agents = {
  'http:': new http.Agent({ lookup: publicLookup }),
  'https:': new https.Agent({ lookup: publicLookup }),
};

async function downloadImage(source) {
  if (source.length > 8192) return null;
  let url = new URL(source);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      if (!agents[url.protocol] || url.port || url.username || url.password ||
          (ipaddr.isValid(hostname) && !isPublicAddress(hostname))) return null;

      const response = await fetch(url.href, {
        agent: agents[url.protocol],
        redirect: 'manual',
        signal: controller.signal,
        size: MAX_BYTES,
        headers: { Accept: 'image/*' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        response.body.destroy();
        const location = response.headers.get('location');
        if (!location) return null;
        url = new URL(location, url);
        continue;
      }
      if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) {
        response.body.destroy();
        return null;
      }

      const bytes = await response.buffer();
      const mime = rasterMime(bytes);
      return mime ? { mime, bytes } : null;
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function cacheImage(source) {
  let image;
  try {
    image = await downloadImage(source);
  } catch {
    // The original URL remains usable while a temporarily unavailable photo is retried.
  }
  storeImage.run(source, image?.mime ?? null, image?.bytes ?? null, image ? 0 : Date.now() + RETRY_DELAY);
}

let scheduled = false;
function scheduleImageCache() {
  if (scheduled) return;
  scheduled = true;
  setImmediate(async () => {
    try {
      let batch = pendingImages.all(Date.now());
      while (batch.length) {
        await Promise.all(batch.map(({ source }) => cacheImage(source)));
        batch = pendingImages.all(Date.now());
      }
      removeUnusedImages.run();
    } catch (error) {
      console.error('Item photo cache failed:', error.message);
    } finally {
      scheduled = false;
    }
  });
}

function sendCachedImage(req, res) {
  const image = findImage.get(req.params.id);
  if (!image) return res.sendStatus(404);
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' }).type(image.mime).send(image.bytes);
}

const displayImageColumn = `COALESCE((
  SELECT '/api/item-images/' || id FROM item_image_cache WHERE source = items.image_url AND bytes IS NOT NULL
), items.image_url) AS display_image_url`;

module.exports = { displayImageColumn, rasterMime, scheduleImageCache, sendCachedImage };
