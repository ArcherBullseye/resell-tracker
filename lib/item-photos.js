const { db } = require('./db');
const { rasterMime } = require('./item-image-cache');

const MAX_PHOTOS = 6;
const MAX_IMAGE_BYTES = 500 * 1024;
const RASTER_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;

const selectPhotos = db.prepare(`SELECT item_photos.id, item_photos.source, cache.id AS cache_id
  FROM item_photos
  LEFT JOIN item_image_cache AS cache ON cache.source = item_photos.source AND cache.bytes IS NOT NULL
  WHERE item_id = ? ORDER BY position`);
const insertPhoto = db.prepare('INSERT INTO item_photos (item_id, position, source) VALUES (?, ?, ?)');
const movePhoto = db.prepare('UPDATE item_photos SET position = ? WHERE item_id = ? AND id = ?');
const deletePhoto = db.prepare('DELETE FROM item_photos WHERE item_id = ? AND id = ?');
const selectPhoto = db.prepare('SELECT source FROM item_photos WHERE item_id = ? AND id = ?');

function decodePhoto(source) {
  const match = RASTER_DATA_URL.exec(source);
  if (!match) return null;
  const bytes = Buffer.from(match[2], 'base64');
  return bytes.length <= MAX_IMAGE_BYTES && rasterMime(bytes) === match[1] ? { type: match[1], bytes } : null;
}

function photoUrl(itemId, photo) {
  if (photo.cache_id) return `/api/item-images/${photo.cache_id}`;
  return photo.source.startsWith('data:') ? `/api/items/${itemId}/photos/${photo.id}` : photo.source;
}

function readPhotos(itemId) {
  return selectPhotos.all(itemId).map(photo => ({ id: photo.id, url: photoUrl(itemId, photo) }));
}

function validatePhotos(photos, existing) {
  if (photos === undefined) return null;
  if (!Array.isArray(photos) || photos.length > MAX_PHOTOS) return 'Add up to six photos per item.';
  const ids = new Set(existing.map(photo => photo.id));
  const seen = new Set();
  for (const photo of photos) {
    if (seen.has(photo)) return 'Remove duplicate photos before saving.';
    seen.add(photo);
    if (ids.has(photo)) continue;
    if (typeof photo !== 'string') return 'A photo no longer belongs to this item.';
    if (photo.length <= 8192) {
      try {
        if (['http:', 'https:'].includes(new URL(photo).protocol)) continue;
      } catch { /* The photo can also be inline raster data. */ }
    }
    if (photo.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 32 || !decodePhoto(photo)) {
      return 'Use an HTTP(S) image URL or a PNG, JPEG, WebP, or GIF image up to 500 KB.';
    }
  }
  return null;
}

function writePhotos(itemId, photos, existing = []) {
  const keep = new Set(photos);
  for (const photo of existing) {
    if (!keep.has(photo.id)) deletePhoto.run(itemId, photo.id);
  }
  photos.forEach((photo, position) => {
    if (typeof photo === 'number') movePhoto.run(position, itemId, photo);
    else insertPhoto.run(itemId, position, photo);
  });
}

function sendPhoto(req, res) {
  const photo = selectPhoto.get(req.params.id, req.params.photoId);
  const decoded = photo && decodePhoto(photo.source);
  if (!decoded) return res.sendStatus(404);
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' }).type(decoded.type).send(decoded.bytes);
}

// The list needs a thumbnail URL, but it never needs the image bytes.
const thumbnailColumn = `(
  SELECT CASE
    WHEN cache.id IS NOT NULL THEN '/api/item-images/' || cache.id
    WHEN substr(item_photos.source, 1, 5) = 'data:' THEN '/api/items/' || items.id || '/photos/' || item_photos.id
    ELSE item_photos.source END
  FROM item_photos
  LEFT JOIN item_image_cache AS cache ON cache.source = item_photos.source AND cache.bytes IS NOT NULL
  WHERE item_id = items.id ORDER BY position LIMIT 1
) AS thumbnail_url`;

module.exports = { readPhotos, validatePhotos, writePhotos, sendPhoto, thumbnailColumn };
