const SUPPORTED = { lowes: "Lowe's", tractorsupply: 'TSC', homedepot: 'Home Depot', walmart: 'Walmart' };

const $ = id => document.getElementById(id);
const statusEl  = $('status');
const scanBtn   = $('scan-btn');
const autoBtn   = $('auto-btn');
const sendBtn   = $('send-btn');
const dlBtn     = $('download-btn');
const clearBtn  = $('clear-btn');
const badge     = $('site-badge');
const countEl   = $('buffer-count');
const serverInp = $('server-url');

function setStatus(msg, type = 'info') {
  statusEl.textContent = msg;
  statusEl.className = `status ${type}`;
}

function updateCount(n) {
  countEl.textContent = n > 0 ? `${n} product${n === 1 ? '' : 's'} buffered` : 'Buffer empty';
  sendBtn.disabled = n === 0;
  sendBtn.textContent = n > 0 ? `📤 Send to App (${n})` : '📤 Send to App';
  dlBtn.disabled = n === 0;
  clearBtn.style.display = n > 0 ? 'inline' : 'none';
}

// Load server URL + buffer count on open; also check if an auto-scan is running
chrome.storage.local.get(['serverUrl', 'autoScanning'], ({ serverUrl, autoScanning }) => {
  if (serverUrl) serverInp.value = serverUrl;
  if (autoScanning) showScanning();
});
chrome.runtime.sendMessage({ type: 'GET_COUNT' }, r => updateCount(r?.count || 0));

$('save-server').addEventListener('click', () => {
  const url = serverInp.value.trim().replace(/\/+$/, '');
  chrome.storage.local.set({ serverUrl: url }, () => {
    setStatus(url ? `✓ App URL saved: ${url}` : 'App URL cleared.', url ? 'ok' : 'info');
  });
});

function showScanning() {
  autoBtn.textContent = '⏹ Stop Scanning';
  autoBtn.classList.add('scanning');
  autoBtn.disabled = false;
  scanBtn.disabled = true;
  setStatus('Scanning all pages… Badge shows running count.\nClick Stop to abort.', 'info');
}

function clearScanningState() {
  autoBtn.textContent = '⚡ All Pages';
  autoBtn.classList.remove('scanning');
  if (_tabId) { scanBtn.disabled = false; autoBtn.disabled = false; }
}

let _tabId = null;
let _isScanning = false;

chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
  if (!tab) { setStatus('No active tab.', 'err'); return; }
  chrome.tabs.sendMessage(tab.id, { type: 'PING' }, response => {
    if (chrome.runtime.lastError || !response?.ok) {
      badge.textContent = 'Not supported';
      badge.className = 'site-badge unsupported';
      setStatus("Go to a retailer clearance page.\nSupported: Lowe's, TSC, Home Depot, Walmart", 'info');
      return;
    }
    const name = SUPPORTED[response.retailer] || response.retailer;
    badge.textContent = name;
    badge.className = 'site-badge';
    scanBtn.disabled = false;
    autoBtn.disabled = false;
    setStatus(`On ${name} — choose scan mode.`, 'info');
    _tabId = tab.id;
  });
});

// Single-page manual scan
scanBtn.addEventListener('click', () => {
  if (!_tabId) return;
  scanBtn.disabled = true;
  setStatus('Scanning this page…', 'info');
  chrome.tabs.sendMessage(_tabId, { type: 'EXTRACT_AND_SEND' }, result => {
    scanBtn.disabled = false;
    if (chrome.runtime.lastError || !result?.ok) {
      setStatus('Error: ' + (chrome.runtime.lastError?.message || result?.error || 'Unknown'), 'err');
      return;
    }
    updateCount(result.total);
    setStatus(`✓ Added ${result.added} (${result.total} total).\nScan more or send to the app when done.`, 'ok');
  });
});

// Auto-scan all pages (or stop if already scanning)
autoBtn.addEventListener('click', () => {
  if (_isScanning) {
    // Stop
    _isScanning = false;
    chrome.storage.local.set({ autoScanning: false }, () => {
      clearScanningState();
      setStatus('Scan stopped.', 'info');
    });
    return;
  }
  if (!_tabId) return;

  _isScanning = true;
  chrome.storage.local.set({ autoScanning: true }, () => {
    showScanning();
    chrome.tabs.sendMessage(_tabId, { type: 'START_AUTO_SCAN' }, result => {
      // Response comes quickly (before page navigates); errors handled here
      if (chrome.runtime.lastError || !result?.ok) {
        _isScanning = false;
        chrome.storage.local.set({ autoScanning: false });
        clearScanningState();
        setStatus('Error: ' + (chrome.runtime.lastError?.message || result?.error || 'Failed to start'), 'err');
      }
      // On success the page will navigate and content script takes over;
      // auto-scan continues across page loads via storage flag.
    });
  });
});

// Poll buffer count while popup is open (to reflect scanning progress)
const poller = setInterval(() => {
  chrome.runtime.sendMessage({ type: 'GET_COUNT' }, r => {
    if (r) updateCount(r.count);
  });
  chrome.storage.local.get('autoScanning', ({ autoScanning }) => {
    if (!autoScanning && _isScanning) {
      // Auto-scan finished
      _isScanning = false;
      clearScanningState();
      chrome.runtime.sendMessage({ type: 'GET_COUNT' }, r => {
        updateCount(r?.count || 0);
        setStatus(`✓ Scan complete — ${r?.count || 0} products buffered.\nClick Send to App when ready.`, 'ok');
      });
    }
  });
}, 1500);

window.addEventListener('unload', () => clearInterval(poller));

// Send buffer to the Resell Tracker server
sendBtn.addEventListener('click', () => {
  sendBtn.disabled = true;
  setStatus('Sending to app…', 'info');
  chrome.runtime.sendMessage({ type: 'SEND_TO_SERVER' }, result => {
    if (!result?.ok) {
      setStatus('Send failed: ' + (result?.error || 'Unknown'), 'err');
      sendBtn.disabled = false;
      return;
    }
    updateCount(0);
    const dealNote = result.deals > 0 ? `\n🔥 ${result.deals} deal alert${result.deals === 1 ? '' : 's'} sent to Telegram!` : '';
    setStatus(`✓ Sent ${result.sent} products to Resell Tracker.\nBrowse them in the 🔥 Deals tab.${dealNote}`, 'ok');
  });
});

// Legacy: download buffer as a JSON file
dlBtn.addEventListener('click', () => {
  dlBtn.disabled = true;
  chrome.runtime.sendMessage({ type: 'DOWNLOAD_AND_CLEAR' }, result => {
    if (!result?.ok) {
      setStatus('Download failed: ' + (result?.error || 'Unknown'), 'err');
      dlBtn.disabled = false;
      return;
    }
    updateCount(0);
    setStatus(`✓ Saved ${result.count} products to file.\nUpload it in Resell Tracker → Scanner.`, 'ok');
  });
});

clearBtn.addEventListener('click', () => {
  _isScanning = false;
  chrome.runtime.sendMessage({ type: 'CLEAR_BUFFER' }, () => {
    clearScanningState();
    updateCount(0);
    setStatus('Buffer cleared.', 'info');
  });
});
