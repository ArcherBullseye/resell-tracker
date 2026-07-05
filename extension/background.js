// ── Scan buffer ───────────────────────────────────────────────────────────────

async function getBuffer() {
  const { scanBuffer = [] } = await chrome.storage.local.get('scanBuffer');
  return scanBuffer;
}

async function addToBuffer(products, retailer) {
  const current = await getBuffer();
  const seen = new Set(current.map(p => p.url).filter(Boolean));
  const tagged = products.map(p => ({ ...p, _retailer: retailer }));
  const fresh = tagged.filter(p => !p.url || !seen.has(p.url));
  const buffer = [...current, ...fresh];
  await chrome.storage.local.set({ scanBuffer: buffer });
  updateBadge(buffer.length, true);
  return { ok: true, added: fresh.length, total: buffer.length };
}

function updateBadge(count, scanning) {
  chrome.action.setBadgeBackgroundColor({ color: scanning ? '#2a7a5a' : '#2d4070' });
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
}

// ── Server connection ─────────────────────────────────────────────────────────

async function getServerUrl() {
  const { serverUrl = '' } = await chrome.storage.local.get('serverUrl');
  return serverUrl.trim().replace(/\/+$/, '');
}

// POST the whole buffer to the Resell Tracker server, grouped by retailer.
// Clears the buffer on full success. The server persists results, runs deal
// detection, and fires Telegram alerts.
async function sendBufferToServer() {
  const server = await getServerUrl();
  if (!server) return { ok: false, error: 'Set the app URL first (e.g. http://umbrel.local:3001)' };
  const buffer = await getBuffer();
  if (!buffer.length) return { ok: true, sent: 0, deals: 0 };

  const groups = {};
  for (const p of buffer) (groups[p._retailer || 'browser'] ||= []).push(p);

  let sent = 0, deals = 0, firstErr = null;
  for (const [retailer, products] of Object.entries(groups)) {
    try {
      const r = await fetch(`${server}/api/scan/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retailer, products }),
      });
      if (r.ok) {
        const data = await r.json();
        sent += products.length;
        deals += data.deals || 0;
      } else if (!firstErr) {
        firstErr = `Server error (HTTP ${r.status})`;
      }
    } catch (e) {
      if (!firstErr) firstErr = 'Cannot reach app: ' + e.message;
    }
  }

  if (!firstErr) {
    await chrome.storage.local.set({ scanBuffer: [] });
    updateBadge(0, false);
    return { ok: true, sent, deals };
  }
  return { ok: false, error: firstErr, sent };
}

// ── Legacy file download ──────────────────────────────────────────────────────

async function downloadAndClear() {
  const buffer = await getBuffer();
  if (!buffer.length) return { ok: false, error: 'Nothing buffered yet' };
  const payload = JSON.stringify({ products: buffer, scanned_at: new Date().toISOString() }, null, 2);
  const dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(payload);
  const filename = `resell-scan-${new Date().toISOString().slice(0, 10)}.json`;
  await chrome.downloads.download({ url: dataUrl, filename, saveAs: false });
  await chrome.storage.local.set({ scanBuffer: [] });
  updateBadge(0, false);
  return { ok: true, count: buffer.length };
}

// ── Watch auto-scan ───────────────────────────────────────────────────────────
// Every few minutes, ask the server which watched pages are due, open the first
// one in a background tab, let the content script scan it, send results to the
// server, then close the tab. Requires Chrome to be running — the server can't
// scrape retailer sites itself (bot detection blocks it).

const WATCH_POLL_MINUTES = 5;
const WATCH_TIMEOUT_MS = 6 * 60 * 1000;

function ensureAlarm() {
  chrome.alarms.create('watchPoll', { periodInMinutes: WATCH_POLL_MINUTES, delayInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'watchPoll') pollWatches().catch(() => {});
});

async function pollWatches() {
  const server = await getServerUrl();
  if (!server) return;

  const { activeWatch } = await chrome.storage.local.get('activeWatch');
  if (activeWatch) {
    if (Date.now() - activeWatch.startedAt < WATCH_TIMEOUT_MS) return; // still running
    await finishActiveWatch(); // hung — flush what we have and clean up
  }

  let due;
  try {
    due = await (await fetch(`${server}/api/watches/due`)).json();
  } catch {
    return; // server unreachable; try again next alarm
  }

  const watch = (due.watches || [])[0];
  if (!watch) return;

  const tab = await chrome.tabs.create({ url: watch.url, active: false });
  await chrome.storage.local.set({
    activeWatch: { id: watch.id, tabId: tab.id, startedAt: Date.now() },
  });
}

// When the watch tab finishes loading, kick off the scan in its content script
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'complete') return;
  const { activeWatch } = await chrome.storage.local.get('activeWatch');
  if (!activeWatch || activeWatch.tabId !== tabId || activeWatch.scanStarted) return;
  await chrome.storage.local.set({ activeWatch: { ...activeWatch, scanStarted: true } });

  // Give client-side rendering a moment before scanning
  setTimeout(() => {
    chrome.tabs.sendMessage(tabId, { type: 'RUN_WATCH_SCAN' }, resp => {
      if (chrome.runtime.lastError || !resp?.ok) {
        // Content script missing or errored — finish with whatever is buffered
        finishActiveWatch().catch(() => {});
      }
    });
  }, 3000);
});

// If the watch tab is closed manually, clean up state
chrome.tabs.onRemoved.addListener(async tabId => {
  const { activeWatch } = await chrome.storage.local.get('activeWatch');
  if (activeWatch && activeWatch.tabId === tabId) {
    await chrome.storage.local.remove('activeWatch');
  }
});

async function finishActiveWatch() {
  const { activeWatch } = await chrome.storage.local.get('activeWatch');
  if (!activeWatch) return;

  const buffer = await getBuffer();
  const count = buffer.length;
  await sendBufferToServer();

  const server = await getServerUrl();
  if (server && activeWatch.id) {
    try {
      await fetch(`${server}/api/watches/${activeWatch.id}/ran`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count }),
      });
    } catch {}
  }

  await chrome.storage.local.remove('activeWatch');
  try { await chrome.tabs.remove(activeWatch.tabId); } catch {}
}

// ── Message handlers ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'SEND_PRODUCTS') {
    addToBuffer(msg.products, msg.retailer).then(sendResponse).catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'GET_COUNT') {
    getBuffer().then(buf => sendResponse({ count: buf.length })).catch(() => sendResponse({ count: 0 }));
    return true;
  }
  if (msg.type === 'AUTO_SCAN_COMPLETE') {
    getBuffer().then(buf => {
      updateBadge(buf.length, false);
      sendResponse({ ok: true, total: buf.length });
    });
    return true;
  }
  if (msg.type === 'WATCH_SCAN_DONE') {
    finishActiveWatch().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'SEND_TO_SERVER') {
    sendBufferToServer().then(sendResponse).catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'DOWNLOAD_AND_CLEAR') {
    downloadAndClear().then(sendResponse).catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'CLEAR_BUFFER') {
    chrome.storage.local.set({ scanBuffer: [], autoScanning: false }).then(() => {
      updateBadge(0, false);
      sendResponse({ ok: true });
    });
    return true;
  }
});
