// eBay Browse API client (OAuth2 client-credentials).
//
// Replaces the legacy Finding API (svcs.ebay.com/FindingService). eBay locked
// down findCompletedItems (sold data), which is why the old lookup broke even
// with a valid App ID. The Browse API returns *active* listings — asking
// prices, not sold prices — which is a solid "what's it going for" proxy for
// arbitrage. True sold comps now require the restricted Marketplace Insights API.
//
// Credentials (both from one production keyset at developer.ebay.com):
//   EBAY_APP_ID  = Client ID
//   EBAY_CERT_ID = Client Secret

const fetch = require('node-fetch');
const { getSetting } = require('./db');

const OAUTH_URL  = 'https://api.ebay.com/identity/v1/oauth2/token';
const BROWSE_URL = 'https://api.ebay.com/buy/browse/v1/item_summary/search';
const SCOPE      = 'https://api.ebay.com/oauth/api_scope';

let _token = null; // { access_token, expires_at }

function credError() {
  const e = new Error('eBay App ID and Cert ID are both required. Add them in Settings — the Browse API needs the Client Secret (Cert ID), not just the App ID.');
  e.code = 'NO_CREDS';
  return e;
}

async function getToken() {
  const appId  = getSetting('EBAY_APP_ID');
  const certId = getSetting('EBAY_CERT_ID');
  if (!appId || !certId) throw credError();

  // Reuse the cached token until a minute before it expires.
  if (_token && _token.expires_at > Date.now() + 60_000) return _token.access_token;

  const basic = Buffer.from(`${appId}:${certId}`).toString('base64');
  const resp = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${basic}`,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPE }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    const e = new Error('eBay OAuth failed: ' + (data.error_description || data.error || `HTTP ${resp.status}`));
    e.code = 'OAUTH_FAIL';
    throw e;
  }
  _token = {
    access_token: data.access_token,
    expires_at: Date.now() + (data.expires_in || 7200) * 1000,
  };
  return _token.access_token;
}

// Search active listings. sort: undefined (best match) or 'price' (low→high).
async function browseSearch(q, { limit = 25, sort } = {}) {
  const token = await getToken();
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (sort) params.set('sort', sort);
  // Fixed-price only so avg/low/high aren't skewed by mid-auction bids.
  params.set('filter', 'buyingOptions:{FIXED_PRICE}');

  const resp = await fetch(`${BROWSE_URL}?${params}`, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      'Content-Type': 'application/json',
    },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const e = new Error('eBay Browse error: ' + (data.errors?.[0]?.message || `HTTP ${resp.status}`));
    e.code = 'BROWSE_FAIL';
    throw e;
  }
  return data.itemSummaries || [];
}

function itemPrice(i) {
  return parseFloat(i?.price?.value || 0);
}

function shippingCost(i) {
  const opt = Array.isArray(i?.shippingOptions) ? i.shippingOptions[0] : null;
  return parseFloat(opt?.shippingCost?.value || 0);
}

module.exports = { getToken, browseSearch, itemPrice, shippingCost };
