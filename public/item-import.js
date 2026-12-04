const importFields = {
  name: ['item-name', 'Item Name', 'Title', 'Product', 'Product Name'],
  barcode: ['lookup-query', 'UPC', 'EAN', 'GTIN', 'UPC Barcode'],
  description: ['item-description', 'Product Description'],
  category: ['item-category'],
  shelf: ['item-shelf', 'Location', 'Shelf Location'],
  notes: ['item-notes', 'Note'],
  image_url: ['item-image', 'Image', 'Photo', 'Picture', 'Photo URL', 'Picture URL'],
  photos: [null, 'Images', 'Image URLs', 'Pictures', 'Photo URLs'],
  buy_price: ['buy-price', 'Purchase Price', 'Cost', 'Cost of Item'],
  buy_date: ['buy-date', 'Purchase Date', 'Date Purchased'],
  buy_store: ['buy-store', 'Store', 'Source', 'Store / Source', 'Retailer'],
  msrp: ['item-msrp', 'Retail Price', 'List Price', 'Original Price'],
  quantity: ['item-quantity', 'Qty', 'Quantity Purchased'],
  quantity_sold: ['item-quantity-sold', 'Qty Sold', 'Units Sold'],
  sell_price: ['sell-price', 'Sale Price', 'Sold Price'],
  sell_date: ['sell-date', 'Sale Date', 'Date Sold'],
  selling_platform: ['selling-platform', 'Platform', 'Marketplace'],
  shipping_cost: ['shipping-cost', 'Shipping'],
  platform_fee_pct: ['fee-pct', 'Fee', 'Fee Percent', 'Platform Fee', 'Platform Fee Percent'],
  ebay_low_price: ['ebay-low-val', 'eBay Low'],
  ebay_avg_price: ['ebay-avg-val', 'eBay Average', 'eBay Avg', 'eBay Average Price'],
  ebay_high_price: ['ebay-high-val', 'eBay High'],
  status: ['item-status'],
  return_date: ['item-return-date', 'Date Returned'],
};

function importKey(label) {
  return label.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const importAliases = new Map(Object.entries(importFields).flatMap(([key, [, ...labels]]) =>
  [key, ...labels].map(label => [importKey(label), key])
));
const importDates = new Set(['buy_date', 'sell_date', 'return_date']);
const importCounts = new Set(['quantity', 'quantity_sold']);
const importNumbers = new Set([
  'buy_price', 'sell_price', 'msrp', 'shipping_cost', 'platform_fee_pct',
  'ebay_low_price', 'ebay_avg_price', 'ebay_high_price',
]);

const MAX_ITEM_PHOTOS = 6;
const MAX_IMPORT_ITEMS = 50;
let itemPhotos = [];
let itemFormRevision = 0;
let itemImportBusy = false;
let quickImportOpen = false;
let itemImportReview = null;

function resetItemImport() {
  itemFormRevision++;
  itemImportBusy = false;
  quickImportOpen = false;
  itemImportReview = null;
  document.getElementById('item-import').hidden = true;
  document.getElementById('item-import-entry').hidden = false;
  document.getElementById('item-import-review').hidden = true;
  document.getElementById('save-btn').textContent = 'Save Item';
  document.getElementById('item-import-text').value = '';
  setImportMessage('');
  setItemPhotos([]);
  setImportBusy(false);
}

function openItemImport() {
  openModal('add');
  quickImportOpen = true;
  document.getElementById('modal-title').textContent = 'Quick Import';
  document.getElementById('item-import').hidden = false;
  document.getElementById('item-import-text').focus();
}

function setImportMessage(message) {
  document.getElementById('item-import-message').textContent = message;
}

function setImportBusy(busy) {
  itemImportBusy = busy;
  for (const id of ['item-import-apply', 'item-paste', 'item-choose-photos', 'save-btn']) {
    document.getElementById(id).disabled = busy;
  }
  if (itemImportReview) {
    const { drafts, index } = itemImportReview;
    document.getElementById('item-import-prev').disabled = busy || index === 0;
    document.getElementById('item-import-next').disabled = busy || index === drafts.length - 1;
  }
}

function setItemPhotos(photos) {
  itemPhotos = photos;
  const list = document.getElementById('item-photo-list');
  list.replaceChildren();
  photos.forEach((photo, index) => {
    const card = document.createElement('div');
    const image = document.createElement('img');
    image.src = photo.url;
    image.alt = `Item photo ${index + 1}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove photo ${index + 1}`);
    remove.addEventListener('click', () => setItemPhotos(itemPhotos.filter(entry => entry !== photo)));
    card.append(image, remove);
    list.append(card);
  });
}

function imageLink(value) {
  if (typeof value !== 'string') return null;
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(value)) return value;
  if (!/^(?:https?:\/\/|\/\/)/i.test(value) || /\s/.test(value) || value.length > 8192) return null;
  try { return new URL(value, location.href).href; } catch { return null; }
}

function parseItemPaste(text) {
  const source = text.trim();
  if (!source) return [];
  if (/^(?:\{|\[\s*[{\]])/.test(source)) {
    let data;
    try { data = JSON.parse(source); } catch { throw new Error('The pasted JSON is incomplete or invalid.'); }
    const items = Array.isArray(data) ? data : [data];
    if (!items.length || items.some(item => !item || Array.isArray(item) || typeof item !== 'object')) {
      throw new Error('Paste a JSON item or an array of items.');
    }
    return items.map(item => Object.entries(item));
  }
  const firstLine = source.split(/\r?\n/, 1)[0];
  const delimiter = firstLine.includes('\t') ? '\t' : ',';
  const headers = firstLine.split(delimiter).map(header => importAliases.get(importKey(header)));
  if (headers.includes('name') && (headers.length > 1 || firstLine.trim() === 'Name')) {
    const [, ...rows] = readImportRows(source, delimiter);
    if (rows.length) {
      return rows.map((row, index) => {
        if (row.length > headers.length) throw new Error(`Spreadsheet row ${index + 2} has more cells than headers.`);
        return row.flatMap((cell, column) => headers[column] && cell.trim() ? [[headers[column], cell]] : []);
      });
    }
  }
  return source.split(/^\s*---\s*$/m).map(chunk => chunk.trim()).filter(Boolean).map(parseLabeledItem);
}

// Spreadsheet clipboards quote cells containing tabs, newlines, or quotes.
function readImportRows(source, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cell += '"';
        index++;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && !cell) quoted = true;
    else if (char === delimiter || char === '\n') {
      row.push(cell.replace(/\r$/, ''));
      cell = '';
      if (char === '\n') {
        if (row.some(value => value.trim())) rows.push(row);
        row = [];
      }
    } else cell += char;
  }
  if (quoted) throw new Error('A spreadsheet cell has an unclosed quote.');
  row.push(cell);
  if (row.some(value => value.trim())) rows.push(row);
  return rows;
}

function parseLabeledItem(source) {
  if (imageLink(source)) return [['photos', [source]]];

  const entries = [];
  const unlabelled = [];
  let multiline;
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*(?:[-*•]\s+)?(?:\*\*)?([^:=\t]+?)(?:\*\*)?\s*[:=\t]\s*(?:\*\*)?\s*(.*)$/.exec(line);
    const key = match && importAliases.get(importKey(match[1]));
    if (key) {
      const entry = [key, match[2]];
      entries.push(entry);
      multiline = ['description', 'notes'].includes(key) ? entry : null;
    } else if (multiline) {
      multiline[1] += `\n${line}`;
    } else if (line.trim()) {
      unlabelled.push(line.trim());
    }
  }
  if (!entries.some(([key]) => key === 'name') && unlabelled.length) entries.unshift(['name', unlabelled.shift()]);
  if (!entries.some(([key]) => key === 'description') && unlabelled.length) entries.push(['description', unlabelled.join('\n')]);
  return entries;
}

function normalizeImportValue(key, value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text) return '';
  if (importNumbers.has(key) || importCounts.has(key)) {
    const plain = text.replace(/[$,%\s]/g, '');
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(plain)) return null;
    const number = Number(plain);
    if (!Number.isFinite(number) || (importCounts.has(key) && !Number.isSafeInteger(number))) return null;
    if ((key === 'quantity' && number < 1) || (key === 'platform_fee_pct' && number > 100)) return null;
    return String(number);
  }
  if (importDates.has(key)) {
    const usDate = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
    let date = text;
    if (usDate) {
      const [, month, day, year] = usDate;
      date = `${year.length === 2 ? `20${year}` : year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    }
    const parsed = new Date(date);
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date)
      ? date : null;
  }
  if (key === 'status') {
    const status = importKey(text);
    if (status === 'instock' || status === 'ininventory' || status === 'available') return 'inventory';
    return ['inventory', 'sold', 'returned'].includes(status) ? status : null;
  }
  return text;
}

async function compressItemPhoto(blob) {
  const image = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.65, 0.45, 0.25]) {
      const url = canvas.toDataURL('image/jpeg', quality);
      if (url.length <= Math.floor(500 * 1024 / 3) * 4) return url;
    }
    throw new Error('Image is too large');
  } finally {
    image.close();
  }
}

async function collectItemPhotos(sources, existing) {
  const photos = [];
  let skipped = 0;
  for (const source of sources) {
    if (existing.length + photos.length >= MAX_ITEM_PHOTOS) {
      skipped++;
      continue;
    }
    try {
      let url = typeof source === 'string' ? imageLink(source.trim()) : await compressItemPhoto(source);
      if (typeof source === 'string' && url?.startsWith('data:')) {
        url = await compressItemPhoto(await (await fetch(url)).blob());
      }
      if (!url) throw new Error('Invalid image');
      if (![...existing, ...photos].some(photo => photo.url === url)) photos.push({ url });
    } catch { skipped++; }
  }
  return { photos, skipped };
}

async function addItemPhotos(sources) {
  if (itemImportBusy || !sources.length) return;
  const revision = itemFormRevision;
  setImportBusy(true);
  try {
    const { photos, skipped } = await collectItemPhotos(sources, itemPhotos);
    if (revision !== itemFormRevision) return;
    setItemPhotos([...itemPhotos, ...photos]);
    if (photos.length) toast(`${photos.length} ${photos.length === 1 ? 'photo' : 'photos'} attached`, 'success');
    if (skipped) toast('Some photos could not be added. Use up to six supported images.', 'error');
  } finally {
    if (revision === itemFormRevision) setImportBusy(false);
  }
}

function captureItemDraft() {
  const values = new Map(Object.entries(importFields).flatMap(([key, [id]]) =>
    id ? [[key, document.getElementById(id).value.trim()]] : []
  ));
  return { values, photos: itemPhotos };
}

function renderItemDraft({ values, photos }) {
  for (const [key, [id]] of Object.entries(importFields)) {
    if (!id) continue;
    const value = values.get(key) ?? '';
    if (key === 'buy_store' || key === 'selling_platform') setNamedOption(id, value);
    else document.getElementById(id).value = value;
  }
  document.getElementById('item-extra-fields').open = ['status', 'quantity_sold', 'return_date',
    'ebay_low_price', 'ebay_avg_price', 'ebay_high_price'].some(key => values.get(key));
  document.getElementById('lookup-result').style.display = 'none';
  previewImage(values.get('image_url'));
  setItemPhotos(photos);
  updateProfitPreview();
}

function showItemImportDraft(index) {
  const review = itemImportReview;
  review.drafts[review.index] = captureItemDraft();
  review.index = index;
  renderItemDraft(review.drafts[index]);
  document.getElementById('item-import-position').textContent = `Item ${index + 1} of ${review.drafts.length}`;
  setImportBusy(itemImportBusy);
}

function readItemImportBatch() {
  itemImportReview.drafts[itemImportReview.index] = captureItemDraft();
  return itemImportReview.drafts;
}

async function prepareItemDraft(entries, draft) {
  const sources = [];
  const invalid = [];
  const updated = new Map();
  for (const [label, raw] of entries) {
    const key = importAliases.get(importKey(label));
    if (!key) continue;
    if (key === 'photos') {
      if (raw === null || raw === '') continue;
      const links = Array.isArray(raw) ? raw : String(raw).split(/\s+(?=(?:https?:|\/\/|data:))/i);
      sources.push(...links.map(entry => typeof entry === 'string' ? entry : entry?.url));
      continue;
    }
    const value = normalizeImportValue(key, raw ?? '');
    if (key === 'image_url' && value) {
      const url = imageLink(value);
      if (url?.startsWith('data:') || (url && updated.has(key))) sources.push(url);
      else if (url) updated.set(key, url);
      else invalid.push(label);
    } else if (value === null) invalid.push(label);
    else updated.set(key, value);
  }
  if (updated.has('selling_platform') && !updated.has('platform_fee_pct')) {
    const platform = updated.get('selling_platform').toLowerCase();
    const match = Object.keys(PLATFORM_FEES).find(name => name.toLowerCase() === platform);
    updated.set('platform_fee_pct', String(PLATFORM_FEES[match] ?? 0));
  }
  const { photos, skipped } = await collectItemPhotos(sources, draft.photos);
  return {
    draft: { values: new Map([...draft.values, ...updated]), photos: [...draft.photos, ...photos] },
    invalid,
    skipped,
    changed: updated.size > 0 || photos.length > 0,
  };
}

async function fillItemImport() {
  if (itemImportBusy) return;
  const revision = itemFormRevision;
  const input = document.getElementById('item-import-text');
  let items;
  try { items = parseItemPaste(input.value); }
  catch (error) { setImportMessage(error.message); return; }
  if (items.length > MAX_IMPORT_ITEMS) {
    setImportMessage(`Paste up to ${MAX_IMPORT_ITEMS} items at a time.`);
    return;
  }
  if (!items.length && !itemPhotos.length) {
    setImportMessage('Paste item details or a photo to get started.');
    return;
  }
  if (!items.length) {
    setImportMessage('Review the item below, then select Save Item.');
    document.getElementById('item-name').focus();
    return;
  }

  const drafts = [];
  const issues = [];
  setImportBusy(true);
  try {
    for (const [index, entries] of items.entries()) {
      const initial = index === 0 ? captureItemDraft() : { values: new Map([['buy_date', today()], ['quantity', '1']]), photos: [] };
      const { draft, invalid, skipped, changed } = await prepareItemDraft(entries, initial);
      if (revision !== itemFormRevision) return;
      drafts.push(draft);
      const label = items.length > 1 ? `Item ${index + 1}: ` : '';
      if (invalid.length) issues.push(`${label}check ${invalid.join(', ')}.`);
      if (skipped) issues.push(`${label}some photos could not be added.`);
      if (!changed && !invalid.length && !skipped && !draft.photos.length) issues.push(`${label}no recognized fields.`);
    }
    renderItemDraft(drafts[0]);
    input.value = '';
    if (drafts.length > 1) {
      itemImportReview = { drafts, index: 0 };
      document.getElementById('item-import-entry').hidden = true;
      document.getElementById('item-import-review').hidden = false;
      document.getElementById('save-btn').textContent = `Save ${drafts.length} Items`;
      showItemImportDraft(0);
      setImportMessage(['Review each item, then save them together.', ...issues].join(' '));
    } else {
      setImportMessage(['Review the item below, then select Save Item.', ...issues].join(' '));
    }
    if (!issues.length) document.getElementById('item-name').focus();
  } finally {
    if (revision === itemFormRevision) setImportBusy(false);
  }
}

function readClipboardMarkup(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return {
    text: template.content.textContent.trim(),
    links: [...template.content.querySelectorAll('img')].map(img =>
      imageLink(img.getAttribute('src')) || imageLink(img.getAttribute('data-src'))
    ).filter(Boolean),
  };
}

function stageItemPaste(text, html, files) {
  const markup = readClipboardMarkup(html);
  const input = document.getElementById('item-import-text');
  const content = text || markup.text;
  if (content) {
    input.setRangeText(content, input.selectionStart, input.selectionEnd, 'end');
    setImportMessage('Select Fill Item Form to apply the pasted details.');
  } else if (files.length || markup.links.length) {
    setImportMessage('Enter the item name below, then select Save Item.');
  } else {
    setImportMessage('The clipboard has no supported item details or photos.');
  }
  addItemPhotos([...files, ...(files.length && markup.links.length === 1 ? [] : markup.links)]);
}

async function pasteItemFromClipboard() {
  const input = document.getElementById('item-import-text');
  const revision = itemFormRevision;
  input.focus();
  try {
    if (navigator.clipboard?.read) {
      const entries = await navigator.clipboard.read();
      const readText = async type => {
        const entry = entries.find(item => item.types.includes(type));
        return entry ? (await entry.getType(type)).text() : '';
      };
      const files = await Promise.all(entries.flatMap(item => item.types.filter(type => type.startsWith('image/'))
        .slice(0, 1).map(type => item.getType(type))));
      const [text, html] = await Promise.all([readText('text/plain'), readText('text/html')]);
      if (revision === itemFormRevision) stageItemPaste(text, html, files);
      return;
    }
    if (navigator.clipboard?.readText) {
      const text = await navigator.clipboard.readText();
      if (revision === itemFormRevision) stageItemPaste(text, '', []);
      return;
    }
  } catch { /* The regular paste event also works on Umbrel's HTTP connection. */ }
  if (revision === itemFormRevision) setImportMessage('Press Ctrl+V or ⌘V here, or use your device’s Paste menu.');
}

const itemImportText = document.getElementById('item-import-text');
itemImportText.addEventListener('paste', event => {
  if (!event.clipboardData) return;
  event.preventDefault();
  if (itemImportBusy) return;
  const clipboard = event.clipboardData;
  stageItemPaste(clipboard.getData('text/plain'), clipboard.getData('text/html'),
    [...clipboard.files].filter(file => file.type.startsWith('image/')));
});
document.getElementById('item-paste').addEventListener('click', pasteItemFromClipboard);
document.getElementById('item-import-apply').addEventListener('click', fillItemImport);
const itemPhotoInput = document.getElementById('item-photo-files');
document.getElementById('item-choose-photos').addEventListener('click', () => itemPhotoInput.click());
itemPhotoInput.addEventListener('change', () => {
  addItemPhotos([...itemPhotoInput.files]);
  itemPhotoInput.value = '';
});

document.getElementById('item-import-prev').addEventListener('click', () => showItemImportDraft(itemImportReview.index - 1));
document.getElementById('item-import-next').addEventListener('click', () => showItemImportDraft(itemImportReview.index + 1));
document.getElementById('item-modal').addEventListener('paste', event => {
  if (!itemImportReview || itemImportBusy || !event.clipboardData) return;
  const clipboard = event.clipboardData;
  const files = [...clipboard.files].filter(file => file.type.startsWith('image/'));
  const { links } = readClipboardMarkup(clipboard.getData('text/html'));
  if (files.length || links.length) {
    event.preventDefault();
    addItemPhotos(files.length ? files : links);
  }
});
