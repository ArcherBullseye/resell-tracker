// Verified actors (confirmed live on 2026-06-27):
//   lowes: sian.agency~lowes-product-scraper — keyword search, ~$0.56/25 results (has commercial tier)
//   tsc:   chimerical_quicklime~tractor-supply-products — keyword search, ~$0.027/100 results (compute-only)

const APIFY_BASE = 'https://api.apify.com/v2';

const RETAILER_ACTORS = {
  lowes: {
    label: "Lowe's",
    actorId: 'sian.agency~lowes-product-scraper',
    buildInput: (kw, _opts) => ({ keywords: [kw], maxResults: 100, scrapeMode: 'overview', sort: 'featured' }),
    normalize: raw => ({
      id:           String(raw.item_id || ''),
      name:         raw.productTitle || '',
      now_price:    raw.price          != null ? Number(raw.price)           : null,
      was_price:    raw.original_price != null ? Number(raw.original_price)  : null,
      discount_pct: null,
      url:          raw.url || '',
      image:        (Array.isArray(raw.images) && raw.images[0]) || raw.thumbnail || null,
      category:     raw.department || raw.brand || null,
      model:        raw.model_number || null,
    }),
  },
  tractorsupply: {
    label: 'Tractor Supply',
    actorId: 'chimerical_quicklime~tractor-supply-products',
    buildInput: (kw, opts) => ({
      keywords: kw.split(',').map(s => s.trim()).filter(Boolean),
      maxItems: 100,
      storeNumber: Number(opts?.storeNumber) || 10151,
    }),
    normalize: raw => ({
      id:           String(raw.uniqueID || raw.partNumber || ''),
      name:         raw.name || '',
      now_price:    raw.price != null ? Number(raw.price) : null,
      was_price:    null,
      discount_pct: null,
      url:          raw.productUrl || '',
      image:        raw.thumbnail || null,
      category:     raw.manufacturer || null,
      model:        raw.partNumber || null,
    }),
  },
};

module.exports = { APIFY_BASE, RETAILER_ACTORS };
