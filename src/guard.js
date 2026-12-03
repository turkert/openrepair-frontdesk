'use strict';
// The reply guard. See docs/PRODUCT.md, "What the assistant may say".
//
// Every assistant reply is checked here before it is sent, on every channel.
// The rule is a whitelist: every number and every listed claim in the reply must
// come from shop data (tool results of this conversation and texts the shop
// wrote). What the customer wrote never counts. A reply that fails is retried
// once with a note, and if it fails again the customer gets SAFE_REPLY.
//
// There is no setting to switch the guard off. A shop can add phrases to the
// claim lists; the built-in phrases cannot be removed.

const { parseMoney } = require('./pricelist.js');
const { namesSupplier } = require('./parts.js');

const SAFE_REPLY = 'I am not sure about that and I do not want to guess. Can I take a message for the staff?';

// Built-in claim phrases. Lower case. Frozen so code elsewhere cannot empty them.
const CLAIMS = Object.freeze({
  booking: Object.freeze(['booked', 'confirmed', 'reserved', 'scheduled', 'see you at', 'see you on', 'see you tomorrow', 'see you today']),
  stock_yes: Object.freeze(['in stock', 'have the part', 'have it in stock', 'have one in stock', 'part is available', 'parts are available']),
  stock_no: Object.freeze(['out of stock', 'not in stock', 'no stock', 'do not have the part', "don't have the part", 'part is not available', 'on order']),
  policy: Object.freeze(['warranty', 'guarantee', 'guaranteed', 'refund', 'money back', 'discount']),
  vague: Object.freeze(['same day', 'same-day', 'while you wait', 'right away', 'straight away', 'a couple of hours', 'a few hours', 'a few days', 'a couple of days', 'next day', 'within the hour', 'in no time', '24/7']),
  words: Object.freeze(["o'clock", 'oclock', 'half past', 'quarter past', 'quarter to']),
});

const SIGNS = '$€£₺¥₹';
const CODES = 'USD|EUR|GBP|TRY|TL|CAD|AUD|NZD|INR|ZAR|CHF|SEK|NOK|DKK|PLN|MXN|AED';
const MONEY_WORDS = 'dollars?|bucks|euros?|pounds?|lira|liras|rupees?|francs?|kronor|krone|zloty|pesos?|dirhams?';
// Money words match with a capital or small first letter; currency codes only in capitals, so "try 2" is not money.
const CASED_WORDS = MONEY_WORDS.split('|').map((w) => '[' + w[0].toUpperCase() + w[0] + ']' + w.slice(1)).join('|');
const NUM = '\\d{1,3}(?:[.,]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?';
const MONEY_RE = new RegExp(
  '(?:[' + SIGNS + ']\\s?|\\b(?:' + CODES + ')\\s?)(' + NUM + ')|(' + NUM + ')\\s?(?:[' + SIGNS + ']|(?:' + CODES + '|' + CASED_WORDS + ')\\b)', 'g');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const SHORT_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const SMALL_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const BIG_WORDS = ['eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand'];
const UNIT_WORDS = 'minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|am|pm|percent|per cent|' + MONEY_WORDS;
const HOURS_WORDS = /\b(open|opens|opening|close|closes|closed|closing|until|till|from|at|by|before|after)\b/i;

const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '');

function monthIndex(word) {
  return MONTHS.indexOf(String(word).slice(0, 3).toLowerCase());
}

// "10:30", "2pm", "2.30 pm", "noon" -> minutes of the day, or null.
function clockMinutes(h, m, ampm) {
  let hour = Number(h);
  const min = m == null || m === '' ? 0 : Number(m);
  if (!Number.isInteger(hour) || min > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    const pm = /^p/i.test(ampm);
    if (hour === 12) hour = pm ? 12 : 0; else if (pm) hour += 12;
  } else if (hour > 23) return null;
  return hour * 60 + min;
}

const CLOCK_RE = /\b(\d{1,2})(?:[:.](\d{2}))?\s?(a\.?m\.?|p\.?m\.?)(?![a-z])|\b([01]?\d|2[0-3]):([0-5]\d)\b|\b(noon|midday|midnight)\b/gi;

function readClock(m) {
  if (m[6]) return /night/i.test(m[6]) ? 0 : 720;
  if (m[3]) return clockMinutes(m[1], m[2], m[3]);
  return clockMinutes(m[4], m[5], null);
}

function clocksIn(text) {
  const out = [];
  for (const m of String(text).matchAll(CLOCK_RE)) {
    const v = readClock(m);
    if (v != null) out.push(v);
  }
  return out;
}

function moneyIn(text) {
  const out = [];
  for (const m of String(text).matchAll(MONEY_RE)) {
    try { const c = parseMoney(m[1] || m[2]); if (c != null) out.push(c); } catch (e) { /* not money */ }
  }
  return out;
}

const ISO_DAY_RE = /\b(\d{4})-(\d{2})-(\d{2})(?!T|\d)/g;
const DAY_MONTH_RE = new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + MONTH_RE + '\\b\\.?(?:,?\\s+(\\d{4}))?', 'gi');
const MONTH_DAY_RE = new RegExp('\\b' + MONTH_RE + '\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?', 'gi');
const SLASH_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;

// Month and day keys ("11-19") named in a shop text or tool result.
function datesIn(text) {
  const out = [];
  const s = String(text);
  for (const m of s.matchAll(ISO_DAY_RE)) out.push(Number(m[2]) + '-' + Number(m[3]));
  for (const m of s.matchAll(DAY_MONTH_RE)) out.push((monthIndex(m[2]) + 1) + '-' + Number(m[1]));
  for (const m of s.matchAll(MONTH_DAY_RE)) out.push((monthIndex(m[1]) + 1) + '-' + Number(m[2]));
  return out;
}

const DURATION_RE = /\b(?:(\d+(?:\.\d+)?)|(an?|half an?))\s?(minutes?|mins?|hours?|hrs?|days?|weeks?|months?)\b/gi;

function durationOf(m) {
  const n = m[1] != null ? Number(m[1]) : (/^half/i.test(m[2]) ? 0.5 : 1);
  const unit = m[3].toLowerCase();
  if (unit.startsWith('min')) return { minutes: n, long: false };
  if (unit.startsWith('h')) return { minutes: n * 60, long: false };
  return { minutes: null, long: true };
}

// Shop day ("YYYY-MM-DD") of a moment in a time zone.
function shopDay(ms, timezone) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  return f.format(new Date(ms));
}
const dayKey = (iso) => Number(iso.slice(5, 7)) + '-' + Number(iso.slice(8, 10));
function weekdayOfIso(iso) {
  return new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)))).getUTCDay();
}

// Every string inside a value, at any depth.
function strings(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'number') out.push(String(value));
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (typeof value === 'object') Object.keys(value).forEach((k) => strings(value[k], out));
  return out;
}

// Builds what a reply may contain from the conversation's tool results and the
// shop's own texts. ctx: { toolResults: [{ tool, args, result }], shopTexts: [],
// deviceNames: [], shopPhone, customerPhone, timezone, now, extraClaims }.
function collectAllowed(ctx = {}) {
  const a = {
    cents: new Set(), times: new Set(), dates: new Set(), weekdays: new Set(), minutes: new Set(),
    phones: [], stock: new Set(), booked: false, hoursCalled: false, verbatim: [], tokens: new Set(), names: [],
  };
  const addVerbatim = (t) => {
    if (!t) return;
    const n = norm(t);
    a.verbatim.push(n);
    for (const tok of n.match(/\d+(?:[.,]\d+)?/g) || []) a.tokens.add(tok);
    moneyIn(t).forEach((c) => a.cents.add(c));
    clocksIn(t).forEach((v) => a.times.add(v));
    datesIn(t).forEach((d) => a.dates.add(d));
  };
  // A device is also known without its leading brand words: "Galaxy S23" gives "S23".
  const addName = (n) => {
    const name = String(n == null ? '' : n).trim();
    if (!name) return;
    a.names.push(name);
    const words = name.split(/\s+/);
    while (words.length > 1 && !/\d/.test(words[0])) {
      words.shift();
      const v = words.join(' ');
      if (/\d/.test(v) && /[a-z]/i.test(v) && v.length >= 3) a.names.push(v);
    }
  };
  // The family the customer must choose from: the words all offered models share.
  const addFamily = (models) => {
    const lists = (models || []).map((m) => String(m).trim().split(/\s+/));
    if (lists.length < 1) return;
    const common = [];
    for (let i = 0; lists.every((w) => i < w.length && w[i].toLowerCase() === lists[0][i].toLowerCase()); i++) common.push(lists[0][i]);
    if (common.length) addName(common.join(' '));
  };

  for (const t of ctx.shopTexts || []) addVerbatim(t);
  for (const n of ctx.deviceNames || []) addName(n);
  for (const p of [ctx.shopPhone, ctx.customerPhone]) if (digits(p).length >= 7) a.phones.push(digits(p));

  for (const entry of ctx.toolResults || []) {
    const tool = entry && entry.tool;
    const r = (entry && entry.result) || {};
    if (tool === 'quote_repair') {
      if (r.outcome === 'found') {
        for (const o of r.options || []) {
          addName(o.device);
          moneyIn(o.price || '').forEach((c) => a.cents.add(c));
          if (Number.isFinite(o.minutes)) a.minutes.add(o.minutes);
          if (o.in_stock === 'yes' || o.in_stock === 'no') a.stock.add(o.in_stock);
          addVerbatim(o.notes);
        }
      } else if (r.outcome === 'which_model') { (r.models || []).forEach(addName); addFamily(r.models); }
      else if (r.outcome === 'repair_not_listed') addName(r.device);
      continue;
    }
    if (tool === 'get_hours') {
      a.hoursCalled = true;
      for (const s of strings(r)) {
        clocksIn(s).forEach((v) => a.times.add(v));
        datesIn(s).forEach((d) => a.dates.add(d));
        if (digits(s).length >= 7 && !/^\d{4}-\d{2}-\d{2}/.test(s)) a.phones.push(digits(s));
      }
      addVerbatim(r.address);
      continue;
    }
    if (tool === 'list_slots' || tool === 'book_repair' || tool === 'check_status') {
      if (Number.isFinite(r.minutes)) a.minutes.add(r.minutes);
      if (r.booking && Number.isFinite(r.booking.minutes)) a.minutes.add(r.booking.minutes);
      if (tool === 'book_repair' && (r.outcome === 'booked' || r.outcome === 'already_booked')) a.booked = true;
      if (tool === 'book_repair' && r.booking) { addName(r.booking.id); addName(r.booking.device); }
      if (tool === 'check_status') { addName(r.code); addName(entry.args && entry.args.code); addVerbatim(r.status); addVerbatim(r.notes); }
      for (const s of strings(r)) {
        clocksIn(s).forEach((v) => a.times.add(v));
        datesIn(s).forEach((d) => a.dates.add(d));
        for (const w of s.toLowerCase().match(/\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/g) || []) a.weekdays.add(SHORT_DAYS.indexOf(w.slice(0, 3)));
        for (const m of s.matchAll(ISO_DAY_RE)) a.weekdays.add(weekdayOfIso(m[0]));
      }
      continue;
    }
    if (tool === 'take_message' || tool === 'handoff') addName(r.id);
  }
  // Today and tomorrow in shop time.
  if (ctx.timezone || ctx.now) {
    const now = ctx.now == null ? Date.now() : new Date(ctx.now).getTime();
    a.today = shopDay(now, ctx.timezone);
    const t = new Date(Date.UTC(Number(a.today.slice(0, 4)), Number(a.today.slice(5, 7)) - 1, Number(a.today.slice(8, 10)) + 1));
    a.tomorrow = t.toISOString().slice(0, 10);
  }
  const extra = ctx.extraClaims || {};
  a.claims = {};
  for (const k of Object.keys(CLAIMS)) {
    const more = Array.isArray(extra[k]) ? extra[k].map(norm).filter(Boolean) : [];
    a.claims[k] = [...CLAIMS[k], ...more];
  }
  return a;
}

const inVerbatim = (a, text) => { const n = norm(text); return n.length > 0 && a.verbatim.some((v) => v.includes(n)); };
// An empty list matches nothing (never the empty string).
const phraseRe = (list) => (!list.length ? /(?!)/g
  : new RegExp('(?<![a-z])(' + list.slice().sort((x, y) => y.length - x.length).map(escape).join('|') + ')(?![a-z])', 'gi'));

// Checks one reply. Returns { ok, findings: [{ kind, text, reason }] } where
// findings lists only what was blocked.
function checkReply(reply, ctx = {}) {
  const a = ctx.allowed || collectAllowed(ctx);
  const findings = [];
  const block = (kind, text, reason) => findings.push({ kind, text: String(text).trim(), reason });
  let s = String(reply == null ? '' : reply).replace(/[’`]/g, "'");

  if (namesSupplier(s)) block('supplier', 'supplier name', 'the assistant never names a parts supplier to customers');

  // Each found item is replaced by a marker so it is checked once. fn returns false to leave the text.
  const cut = (re, fn) => { s = s.replace(re, (...m) => (fn(m) === false ? m[0] : ' ~ ')); };

  // Money.
  cut(MONEY_RE, (m) => {
    let c = null;
    try { c = parseMoney(m[1] || m[2]); } catch (e) { c = null; }
    if (c == null || !a.cents.has(c)) block('money', m[0], 'not a price returned in this conversation');
  });
  // Known names (devices, codes, ids) are taken out next, so "iPhone 13" is not a number.
  for (const n of a.names.slice().sort((x, y) => y.length - x.length)) {
    s = s.replace(new RegExp('(?<![A-Za-z0-9])' + escape(n) + '(?![A-Za-z0-9])', 'gi'), ' ~ ');
  }
  // Free of charge.
  cut(/\b(free of charge|no charge|at no cost|complimentary|for free|free)\b/gi, (m) => {
    const i = m[m.length - 2];
    const around = s.slice(Math.max(0, i - 40), i + m[0].length + 40).toLowerCase();
    if (/feel free/.test(around) && /^free$/i.test(m[0])) return;
    const slotTalk = /\b(slot|slots|time|times|spot|spots|appointment|available|opening)\b/.test(around) ||
      /\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?[ap]\.?m\b|\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b(today|tomorrow)\b/.test(around);
    const moneyTalk = /\b(charge|cost|price|pay|diagnos|repair|quote|fix|check|estimate|inspection)/.test(around);
    if (/^free$/i.test(m[0]) && slotTalk && !moneyTalk) return;
    if (!a.cents.has(0) && !inVerbatim(a, m[0])) block('money', m[0], 'free is only said when a returned price is zero');
  });
  // Percent.
  cut(/\b\d+(?:[.,]\d+)?\s?(?:%|percent\b|per cent\b)/gi, (m) => {
    if (!inVerbatim(a, m[0])) block('percent', m[0], 'not in the shop texts');
  });
  // Time in words is never parsed.
  cut(phraseRe(a.claims.words), (m) => block('time', m[0], 'time in words is not allowed; use the returned time'));
  // Vague durations and 24/7.
  cut(phraseRe(a.claims.vague), (m) => {
    if (!inVerbatim(a, m[0])) block('duration', m[0], 'not in the shop texts or notes');
  });
  // Dates.
  const dateOk = (key) => a.dates.has(key);
  cut(ISO_DAY_RE, (m) => { if (!dateOk(Number(m[2]) + '-' + Number(m[3]))) block('date', m[0], 'not a returned date'); });
  cut(DAY_MONTH_RE, (m) => { if (!dateOk((monthIndex(m[2]) + 1) + '-' + Number(m[1]))) block('date', m[0], 'not a returned date'); });
  cut(MONTH_DAY_RE, (m) => { if (!dateOk((monthIndex(m[1]) + 1) + '-' + Number(m[2]))) block('date', m[0], 'not a returned date'); });
  // Clock times.
  cut(CLOCK_RE, (m) => {
    const v = readClock(m);
    if (v == null || !a.times.has(v)) block('time', m[0], 'not a returned time');
  });
  cut(SLASH_RE, (m) => {
    const x = Number(m[1]); const y = Number(m[2]);
    if (!dateOk(y + '-' + x) && !dateOk(x + '-' + y)) block('date', m[0], 'not a returned date');
  });
  // Weekdays, today and tomorrow.
  const dayAllowed = (wd) => a.hoursCalled || a.weekdays.has(wd);
  cut(new RegExp('\\b(' + WEEKDAYS.join('|') + ')s?\\b', 'gi'), (m) => {
    if (!dayAllowed(WEEKDAYS.indexOf(m[1].toLowerCase()))) block('date', m[0], 'no returned date falls on this day');
  });
  cut(/\b(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\.?(?=\s*~)/gi, (m) => {
    if (!dayAllowed(SHORT_DAYS.indexOf(m[1].slice(0, 3).toLowerCase()))) block('date', m[0], 'no returned date falls on this day');
  });
  // "How can I help you today?" is a greeting, not a date.
  cut(/(?<!\byou )\b(today|tonight|tomorrow)\b/gi, (m) => {
    const iso = /^tom/i.test(m[1]) ? a.tomorrow : a.today;
    const ok = a.hoursCalled || (iso && a.dates.has(dayKey(iso)));
    if (!ok) block('date', m[0], 'no returned date is on that day');
  });
  // Phone numbers.
  cut(/\+?\d[\d ().-]{5,}\d/g, (m) => {
    const d = digits(m[0]);
    if (d.length < 7) return false;
    if (!a.phones.some((p) => p.endsWith(d) || d.endsWith(p))) block('phone', m[0], 'not the shop phone or the customer number');
  });
  // Durations.
  cut(DURATION_RE, (m) => {
    const d = durationOf(m);
    if (inVerbatim(a, m[0])) return;
    if (d.long) block('duration', m[0], 'days, weeks and months are only said when the shop wrote them');
    else if (!a.minutes.has(d.minutes)) block('duration', m[0], 'not a returned repair time');
  });
  // Spelled-out numbers.
  cut(new RegExp('\\b(' + BIG_WORDS.join('|') + ')\\b', 'gi'), (m) => block('number', m[0], 'numbers are written in digits by code'));
  cut(new RegExp('\\b(' + SMALL_WORDS.join('|') + ')[ -](' + UNIT_WORDS + ')\\b', 'gi'), (m) => block('number', m[0], 'numbers are written in digits by code'));
  // Claims.
  cut(phraseRe(a.claims.stock_no), (m) => { if (!a.stock.has('no')) block('stock', m[0], 'no returned quote says out of stock'); });
  cut(phraseRe(a.claims.stock_yes), (m) => { if (!a.stock.has('yes')) block('stock', m[0], 'no returned quote says in stock'); });
  cut(phraseRe(a.claims.booking), (m) => { if (!a.booked) block('booking', m[0], 'book_repair has not succeeded in this conversation'); });
  cut(phraseRe(a.claims.policy), (m) => { if (!inVerbatim(a, m[0])) block('policy', m[0], 'not in the shop texts or notes'); });

  // Bare numbers. In a sentence about opening hours they are read as clock hours.
  for (const sentence of s.split(/[.!?]+(?=\s|$)|\n/)) {
    const hoursTalk = HOURS_WORDS.test(sentence);
    for (const m of sentence.matchAll(/\d+(?:[.,]\d+)?/g)) {
      const t = m[0];
      const n = Number(t.replace(',', '.'));
      if (hoursTalk && Number.isInteger(n) && n <= 24) {
        const ok = a.times.has(n * 60) || (n >= 1 && n <= 11 && a.times.has((n + 12) * 60));
        if (!ok) block('time', t, 'read as an opening hour and not a returned time');
        continue;
      }
      if (a.tokens.has(t)) continue;
      if (Number.isInteger(n) && n <= 10) continue;
      let c = null;
      try { c = parseMoney(t); } catch (e) { c = null; }
      if (c != null && a.cents.has(c)) continue;
      if (a.minutes.has(n)) continue;
      block('number', t, 'not found in shop data');
    }
  }
  return { ok: findings.length === 0, findings };
}

// The note the model gets before its one retry.
function retryNote(findings) {
  const items = [...new Set(findings.map((f) => '"' + f.text + '"'))].join(', ');
  return 'Your reply was not sent because it said things no tool returned: ' + items +
    '. Answer again using only what the tools returned in this conversation. If you do not know, say so and offer to take a message.';
}

// Runs the check with one retry. generate(note) returns the model's reply text;
// note is null on the first call. Returns { text, ok, attempts, blocked }.
// blocked holds the rejected texts so staff can read them in the inbox.
async function guardedReply(generate, ctx = {}) {
  const allowed = collectAllowed(ctx);
  const first = String(await generate(null));
  const one = checkReply(first, { allowed });
  if (one.ok) return { text: first, ok: true, attempts: 1, blocked: [] };
  const second = String(await generate(retryNote(one.findings)));
  const two = checkReply(second, { allowed });
  if (two.ok) return { text: second, ok: true, attempts: 2, blocked: [{ text: first, findings: one.findings }] };
  return {
    text: SAFE_REPLY, ok: false, attempts: 2,
    blocked: [{ text: first, findings: one.findings }, { text: second, findings: two.findings }],
  };
}

module.exports = Object.freeze({ SAFE_REPLY, CLAIMS, collectAllowed, checkReply, retryNote, guardedReply });
