const fetch = require('node-fetch');
const { getSetting } = require('./db');

const RETAILER_LABELS = {
  lowes: "Lowe's",
  homedepot: 'Home Depot',
  tractorsupply: 'Tractor Supply',
  walmart: 'Walmart',
  browser: 'Browser scan',
};

function retailerLabel(key) {
  return RETAILER_LABELS[key] || key || 'Scan';
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function sendTelegram(text) {
  const token  = getSetting('TELEGRAM_BOT_TOKEN');
  const chatId = getSetting('TELEGRAM_CHAT_ID');
  if (!token || !chatId) return { ok: false, error: 'not configured' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function fmtUsd(n) {
  return '$' + Number(n).toFixed(2);
}

// Send one or more messages listing the deals found in a scan (chunked so a
// big scan doesn't exceed Telegram's message length limit).
async function notifyDeals(retailer, deals) {
  if (!deals.length) return;
  const label = retailerLabel(retailer);
  const CHUNK = 8;

  for (let i = 0; i < deals.length; i += CHUNK) {
    const chunk = deals.slice(i, i + CHUNK);
    const lines = [`\u{1F525} <b>${chunk.length === deals.length ? deals.length : `${i + 1}–${i + chunk.length} of ${deals.length}`} deal${deals.length === 1 ? '' : 's'} — ${escHtml(label)}</b>`, ''];

    for (const d of chunk) {
      const name = d.url
        ? `<a href="${escHtml(d.url)}">${escHtml(d.name)}</a>`
        : `<b>${escHtml(d.name)}</b>`;
      let priceLine = `<b>${fmtUsd(d.now_price)}</b>`;
      if (d.was_price && d.discount_pct != null) {
        priceLine += ` — was ${fmtUsd(d.was_price)} (<b>${d.discount_pct}% off</b>)`;
      } else if (d.drop_pct != null && d.prev_price != null) {
        priceLine += ` — dropped ${d.drop_pct}% from ${fmtUsd(d.prev_price)}`;
      }
      lines.push(name, priceLine, '');
    }

    await sendTelegram(lines.join('\n').trim());
  }
}

module.exports = { sendTelegram, notifyDeals, retailerLabel, escHtml, RETAILER_LABELS };
