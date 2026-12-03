'use strict';
// The shop's own price list: CSV upload, preview, and the quote lookup.
//
// Matching is done here in code and never by the AI model. A quote needs an
// exact device match, so the assistant can only ever repeat a price the shop
// wrote. The price list has no supplier field: a column named supplier, part or
// order link is treated like any other unknown column and ignored.

const MAX_ROWS = 5000;

const COLUMNS = Object.freeze(['device', 'repair', 'price', 'price_max', 'minutes', 'in_stock', 'notes', 'brand']);
const REQUIRED = Object.freeze(['device', 'repair']);

const BRAND_WORDS = new Set([
  'samsung', 'galaxy', 'apple', 'google', 'motorola', 'moto', 'oneplus', 'xiaomi', 'huawei', 'lg', 'sony', 'nokia',
]);

// Repair phrases, each mapped to one group. Longest phrase wins.
const REPAIR_GROUPS = Object.freeze({
  'back glass': ['back glass', 'rear glass', 'back cover', 'back panel'],
  'camera lens': ['camera lens'],
  'front camera': ['front camera', 'selfie camera'],
  'charging port': ['charging port', 'charge port', 'charger port', 'usb port', 'lightning port', 'not charging'],
  screen: ['screen', 'display', 'lcd', 'oled', 'digitizer', 'front glass', 'glass'],
  battery: ['battery'],
  camera: ['camera', 'rear camera', 'back camera'],
  speaker: ['speaker'],
  earpiece: ['earpiece'],
  microphone: ['microphone', 'mic'],
  'water damage': ['water damage', 'liquid damage'],
  diagnostic: ['diagnostic'],
});
const FILLER = new Set(['repair', 'replacement', 'replace', 'fix', 'new', 'broken', 'cracked']);

// ---------- text keys ----------

function normalise(text) {
  return String(text == null ? '' : text)
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\+/g, ' plus ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function deviceKey(text) {
  const words = normalise(text)
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-z])/g, '$1 $2')
    .split(' ').filter(Boolean);
  const kept = words.filter((w) => !BRAND_WORDS.has(w));
  return (kept.length ? kept : words).join(' ');
}

// extra: the shop's own synonyms, { phrase: group }.
function phraseTable(extra) {
  const rows = [];
  for (const [group, phrases] of Object.entries(REPAIR_GROUPS)) for (const p of phrases) rows.push([p, group]);
  if (extra && typeof extra === 'object') {
    for (const [phrase, group] of Object.entries(extra)) {
      const p = normalise(phrase);
      const g = normalise(group);
      if (p && g) rows.push([p, g]);
    }
  }
  return rows.sort((a, b) => b[0].length - a[0].length);
}

function repairKey(text, extra) {
  const n = ' ' + normalise(text) + ' ';
  for (const [phrase, group] of phraseTable(extra)) {
    if (n.includes(' ' + phrase + ' ')) return group;
  }
  return n.trim().split(' ').filter((w) => w && !FILLER.has(w)).join(' ');
}

// ---------- CSV ----------

function detectSeparator(headerLine) {
  let commas = 0;
  let semis = 0;
  let quoted = false;
  for (const ch of headerLine) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ',') commas++;
    else if (!quoted && ch === ';') semis++;
  }
  return semis > commas ? ';' : ',';
}

// Returns an array of rows, each an array of fields. Handles quotes, doubled
// quotes, separators and line breaks inside quotes, and CRLF.
function parseCsv(text) {
  let src = String(text == null ? '' : text);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const sep = detectSeparator(firstLine);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field.trim() === '') {
      quoted = true;
      field = '';
    } else if (ch === sep) {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

// ---------- values ----------

// Money text to whole cents, or null for empty. Throws on unreadable or negative.
// One separator followed by exactly three digits is a thousands mark (1,299 is
// 1299); followed by one or two digits it is a decimal mark (89,50 is 89.50).
function parseMoney(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (text === '') return null;
  if (/-|\(.*\)/.test(text)) throw new Error('negative or unreadable price');
  const s = text.replace(/[^\d.,]/g, '');
  if (!/^\d/.test(s) || !/\d$/.test(s) || /[.,]{2}/.test(s)) throw new Error('unreadable price');
  const groups = s.split(/[.,]/);
  const marks = s.replace(/\d/g, '');
  let whole = s;
  let frac = '';
  const last = groups[groups.length - 1];
  if (marks.length && (last.length === 1 || last.length === 2)) {
    frac = last;
    const thousands = marks.slice(0, -1);
    if (thousands && (new Set(thousands).size > 1 || thousands.includes(marks.slice(-1)))) throw new Error('unreadable price');
    if (groups.slice(1, -1).some((g) => g.length !== 3)) throw new Error('unreadable price');
    whole = groups.slice(0, -1).join('');
  } else if (marks.length) {
    if (new Set(marks).size > 1 || groups.slice(1).some((g) => g.length !== 3)) throw new Error('unreadable price');
    whole = groups.join('');
  }
  if (groups[0].length > 3 && marks.length > (frac ? 1 : 0)) throw new Error('unreadable price');
  const cents = Number(whole) * 100 + Number((frac + '0').slice(0, 2));
  if (!Number.isSafeInteger(cents)) throw new Error('unreadable price');
  return cents;
}

function parseStock(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (s === '') return null;
  if (['yes', 'y', 'true', '1'].includes(s)) return true;
  if (['no', 'n', 'false', '0'].includes(s)) return false;
  throw new Error('in_stock must be yes, no or empty');
}

function parseMinutes(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === '') return null;
  if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 1440) throw new Error('minutes must be a whole number from 1 to 1440');
  return Number(s);
}

// "Price Max", "price_max" and "PRICE-MAX" are the same column.
const flat = (h) => String(h).toLowerCase().replace(/[\s_-]+/g, '');
const headerKey = (h) => COLUMNS.find((c) => flat(c) === flat(h)) || flat(h);
const tidy = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();

// Parses an uploaded CSV. Writes nothing. Returns { rows, rejected, unknownColumns, error }.
function parsePriceList(text) {
  const table = parseCsv(text);
  if (!table.length) return { rows: [], rejected: [], unknownColumns: [], error: 'The file is empty.' };
  const header = table[0].map(headerKey);
  const index = {};
  const unknownColumns = [];
  header.forEach((h, i) => {
    if (COLUMNS.includes(h) && !(h in index)) index[h] = i;
    else if (h) unknownColumns.push(table[0][i].trim());
  });
  const missing = REQUIRED.filter((c) => !(c in index));
  if (missing.length) {
    return { rows: [], rejected: [], unknownColumns, error: 'Missing column: ' + missing.join(', ') + '.' };
  }
  const body = table.slice(1);
  if (body.length > MAX_ROWS) {
    return { rows: [], rejected: [], unknownColumns, error: 'Too many rows: ' + body.length + '. The limit is ' + MAX_ROWS + ' per upload.' };
  }
  const rows = [];
  const rejected = [];
  body.forEach((cells, i) => {
    const line = i + 2;
    const get = (c) => (c in index ? tidy(cells[index[c]]) : '');
    try {
      const device = get('device');
      const repair = get('repair');
      if (!device) throw new Error('device is empty');
      if (!repair) throw new Error('repair is empty');
      const price = parseMoney(get('price'));
      const priceMax = parseMoney(get('price_max'));
      if (priceMax != null && price == null) throw new Error('price_max is set but price is empty');
      if (priceMax != null && priceMax <= price) throw new Error('price_max must be higher than price');
      rows.push({
        line,
        brand: get('brand'),
        device,
        repair,
        price_cents: price,
        price_max_cents: priceMax,
        minutes: parseMinutes(get('minutes')),
        in_stock: parseStock(get('in_stock')),
        notes: get('notes').slice(0, 200),
      });
    } catch (e) {
      rejected.push({ line, reason: e.message });
    }
  });
  return { rows, rejected, unknownColumns, error: null };
}

// Key used to merge an upload into the current list.
const rowKey = (r) => [deviceKey(r.device), repairKey(r.repair), tidy(r.notes).toLowerCase()].join('|');
const SAME = ['brand', 'device', 'repair', 'price_cents', 'price_max_cents', 'minutes', 'in_stock', 'notes'];

// What an upload would do, before anything is written. mode: 'replace' or 'merge'.
function previewUpload(current, incoming, mode) {
  if (mode !== 'replace' && mode !== 'merge') throw new Error('mode must be replace or merge');
  const now = new Map((current || []).map((r) => [rowKey(r), r]));
  const added = [];
  const changed = [];
  const seen = new Set();
  for (const r of incoming) {
    const k = rowKey(r);
    seen.add(k);
    const old = now.get(k);
    if (!old) added.push(r);
    else if (SAME.some((f) => (old[f] ?? null) !== (r[f] ?? null))) changed.push({ before: old, after: r });
  }
  const removed = mode === 'replace' ? [...now.entries()].filter(([k]) => !seen.has(k)).map(([, r]) => r) : [];
  const unchanged = incoming.length - added.length - changed.length;
  const kept = mode === 'merge' ? [...now.entries()].filter(([k]) => !seen.has(k)).map(([, r]) => r) : [];
  const result = mode === 'replace' ? incoming.slice() : [...kept, ...incoming];
  return { added, changed, removed, unchanged, result };
}

// ---------- export ----------

// The shop's list as a CSV file in the upload format, so a downloaded list can
// be edited in a spreadsheet and uploaded again unchanged.
const EXPORT_COLUMNS = Object.freeze(['brand', 'device', 'repair', 'price', 'price_max', 'minutes', 'in_stock', 'notes']);
const centsText = (c) => (c == null ? '' : Math.floor(c / 100) + '.' + String(c % 100).padStart(2, '0'));
function csvCell(v) {
  const t = String(v == null ? '' : v);
  return /[",;\r\n]/.test(t) || /^\s|\s$/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}
function toCsv(rows) {
  const lines = [EXPORT_COLUMNS.join(',')];
  for (const r of rows || []) {
    lines.push([
      r.brand, r.device, r.repair, centsText(r.price_cents), centsText(r.price_max_cents),
      r.minutes == null ? '' : r.minutes, r.in_stock == null ? '' : r.in_stock ? 'yes' : 'no', r.notes,
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------- quotes ----------

function formatMoney(cents, currency) {
  const code = /^[A-Z]{3}$/.test(String(currency || '')) ? currency : 'USD';
  return new Intl.NumberFormat('en', { style: 'currency', currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .format(cents / 100);
}

function priceText(row, currency) {
  if (row.price_cents == null) return null;
  const from = formatMoney(row.price_cents, currency);
  return row.price_max_cents == null ? from : from + ' to ' + formatMoney(row.price_max_cents, currency);
}

// The quote_repair tool. list: the shop's rows. options: { currency, synonyms }.
// Outcomes: found, which_model, repair_not_listed, not_found. Only found has prices.
function quoteRepair(list, device, repair, options = {}) {
  const dk = deviceKey(device);
  const rk = repairKey(repair, options.synonyms);
  if (!dk) return { outcome: 'not_found' };
  const forDevice = (list || []).filter((r) => deviceKey(r.device) === dk);
  if (forDevice.length) {
    const hits = forDevice.filter((r) => repairKey(r.repair, options.synonyms) === rk);
    if (hits.length && rk) {
      return {
        outcome: 'found',
        options: hits.map((r) => ({
          device: r.device,
          repair: r.repair,
          price: priceText(r, options.currency),
          bring_it_in: r.price_cents == null,
          minutes: r.minutes == null ? null : r.minutes,
          in_stock: r.in_stock == null ? 'unknown' : (r.in_stock ? 'yes' : 'no'),
          notes: r.notes || '',
        })),
      };
    }
    return { outcome: 'repair_not_listed', device: forDevice[0].device, listed: [...new Set(forDevice.map((r) => r.repair))] };
  }
  const prefix = dk.split(' ');
  const models = [];
  for (const r of list || []) {
    const words = deviceKey(r.device).split(' ');
    if (words.length > prefix.length && prefix.every((w, i) => words[i] === w) && !models.includes(r.device)) models.push(r.device);
  }
  if (prefix.length >= 2 && models.length >= 1) return { outcome: 'which_model', models: models.slice(0, 8) };
  return { outcome: 'not_found' };
}

module.exports = Object.freeze({
  MAX_ROWS, COLUMNS, normalise, deviceKey, repairKey, parseCsv, parseMoney, parsePriceList, previewUpload,
  formatMoney, priceText, quoteRepair, EXPORT_COLUMNS, toCsv,
});
