'use strict';
// Shop settings: a closed list of keys, each with a default and a check.
// See docs/PRODUCT.md, "Settings".
//
// Writing a key that is not in this list fails, and rows that are not in this
// list are ignored on read, so a direct database edit cannot add a setting.
// There is on purpose no supplier setting: Parts4Cells is built in (src/parts.js)
// and test/settings.test.js fails if a key about suppliers or parts appears.
// Nothing here reads environment variables.

const slots = require('./slots');

const DEFAULT_DISCLOSURE = 'Hi, I am the automated assistant for this shop. I can answer from the shop\'s own prices and hours, book a repair, check a repair, or take a message for the team.';

const text = (max) => (v) => {
  if (typeof v !== 'string') throw new Error('must be text');
  const t = v.replace(/\r\n/g, '\n').trim();
  if (t.length > max) throw new Error('must be at most ' + max + ' characters');
  return t;
};
const oneOf = (...values) => (v) => {
  if (!values.includes(v)) throw new Error('must be one of: ' + values.join(', '));
  return v;
};
const whole = (min, max) => (v) => {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < min || n > max) {
    throw new Error('must be a whole number from ' + min + ' to ' + max);
  }
  return n;
};
const textList = (maxItems, maxLen) => (v) => {
  if (!Array.isArray(v)) throw new Error('must be a list');
  if (v.length > maxItems) throw new Error('must have at most ' + maxItems + ' items');
  return v.map((x) => text(maxLen)(x)).filter(Boolean);
};
const canned = (v) => {
  if (!Array.isArray(v)) throw new Error('must be a list');
  if (v.length > 100) throw new Error('must have at most 100 items');
  return v.map((x) => {
    if (!x || typeof x !== 'object') throw new Error('each item needs a question and an answer');
    const question = text(200)(x.question == null ? '' : x.question);
    const answer = text(1000)(x.answer == null ? '' : x.answer);
    if (!question || !answer) throw new Error('each item needs a question and an answer');
    return { question, answer };
  });
};
const httpsUrl = (v) => {
  const t = text(300)(v);
  if (t && !/^https:\/\/[^\s]+$/i.test(t)) throw new Error('must start with https://');
  return t;
};
// An E.164 phone number such as +905321234567, or empty.
const e164 = (v) => {
  const t = text(20)(v).replace(/[\s()-]/g, '');
  if (t && !/^\+[1-9]\d{6,14}$/.test(t)) throw new Error('must start with + and the country code, for example +905321234567');
  return t;
};
const twilioSid = (v) => {
  const t = text(34)(v);
  if (t && !/^AC[0-9a-fA-F]{32}$/.test(t)) throw new Error('must start with AC and have 34 characters');
  return t;
};
const currency = (v) => {
  const t = text(3)(v).toUpperCase();
  if (!/^[A-Z]{3}$/.test(t)) throw new Error('must be a three letter currency code such as USD');
  return t;
};
const slotKey = (key) => (v) => slots.readSettings({ [key]: v })[key];

// key: [default, check, secret]
const SCHEMA = Object.freeze({
  shop_name: ['', text(80)],
  shop_phone: ['', text(40)],
  shop_address: ['', text(200)],
  greeting: ['', text(300)],
  disclosure: [DEFAULT_DISCLOSURE, text(300)],
  tone: ['friendly', oneOf('friendly', 'brief', 'formal')],
  prompt_extra: ['', text(4000)],
  canned_answers: [[], canned],
  currency: ['USD', currency],
  handoff_keywords: [['human', 'person', 'manager', 'complaint'], textList(50, 40)],
  handoff_unknown_limit: [2, whole(1, 10)],
  handoff_topics: [[], textList(50, 80)],
  after_hours: ['take_message', oneOf('take_message', 'answer')],
  retention_days: [365, whole(7, 3650)],
  missed_call_text: ['', text(300)],
  missed_call_period_hours: [24, whole(1, 720)],
  sms_assistant: ['off', oneOf('off', 'on')],
  sms_reply_hours: ['always', oneOf('always', 'open_hours')],
  telephony: ['none', oneOf('none', 'twilio')],
  twilio_account_sid: ['', twilioSid],
  twilio_auth_token: ['', text(100), true],
  twilio_number: ['', e164],
  forward_to: ['', e164],
  ring_seconds: [20, whole(5, 60)],
  ai_provider: ['workers_ai', oneOf('workers_ai', 'openai_compatible', 'anthropic')],
  ai_model: ['@cf/zai-org/glm-4.7-flash', text(120)],
  ai_base_url: ['', httpsUrl],
  ai_api_key: ['', text(400), true],
  data_source: ['standalone', oneOf('standalone', 'openrepairpos')],
  pos_url: ['', httpsUrl],
  pos_api_key: ['', text(200), true],
  timezone: [slots.DEFAULTS.timezone, slotKey('timezone')],
  time_format: [slots.DEFAULTS.time_format, slotKey('time_format')],
  slot_step_minutes: [slots.DEFAULTS.slot_step_minutes, slotKey('slot_step_minutes')],
  default_repair_minutes: [slots.DEFAULTS.default_repair_minutes, slotKey('default_repair_minutes')],
  lead_minutes: [slots.DEFAULTS.lead_minutes, slotKey('lead_minutes')],
  horizon_days: [slots.DEFAULTS.horizon_days, slotKey('horizon_days')],
  capacity: [slots.DEFAULTS.capacity, slotKey('capacity')],
  max_active_per_phone: [slots.DEFAULTS.max_active_per_phone, slotKey('max_active_per_phone')],
  max_per_conversation: [slots.DEFAULTS.max_per_conversation, slotKey('max_per_conversation')],
});

const KEYS = Object.freeze(Object.keys(SCHEMA));
const SECRET_KEYS = Object.freeze(KEYS.filter((k) => SCHEMA[k][2] === true));
const copy = (v) => (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);

function defaults() {
  const out = {};
  for (const k of KEYS) out[k] = copy(SCHEMA[k][0]);
  return out;
}

// A stored value that no longer passes its check (for example after an upgrade)
// falls back to the default instead of breaking the shop.
function readValue(key, raw) {
  try {
    return SCHEMA[key][1](JSON.parse(raw));
  } catch (e) {
    return copy(SCHEMA[key][0]);
  }
}

// The disclosure can be reworded but never emptied.
function finish(s) {
  if (!s.disclosure) s.disclosure = DEFAULT_DISCLOSURE;
  return s;
}

function getSettings(db) {
  const s = defaults();
  for (const r of db.all('SELECT key, value FROM settings')) {
    if (Object.prototype.hasOwnProperty.call(SCHEMA, r.key)) s[r.key] = readValue(r.key, r.value);
  }
  return finish(s);
}

// What the staff app and the API show: secrets are masked, never returned.
function publicSettings(db) {
  const s = getSettings(db);
  for (const k of SECRET_KEYS) s[k] = s[k] ? 'set' : '';
  return s;
}

// Checks every key first and writes nothing unless all of them pass.
// A secret sent back as the mask 'set' keeps its stored value.
function updateSettings(db, patch, actor) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Settings must be an object.');
  const clean = {};
  const errors = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.prototype.hasOwnProperty.call(SCHEMA, k)) {
      errors.push(k + ' is not a setting');
      continue;
    }
    if (SECRET_KEYS.includes(k) && v === 'set') continue;
    try {
      clean[k] = SCHEMA[k][1](v);
    } catch (e) {
      errors.push(k + ' ' + e.message);
    }
  }
  if (errors.length) {
    const err = new Error('Settings not saved: ' + errors.join('; ') + '.');
    err.status = 400;
    err.errors = errors;
    throw err;
  }
  db.tx(() => {
    for (const [k, v] of Object.entries(clean)) {
      db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
    }
    const names = Object.keys(clean);
    if (names.length) {
      db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)',
        new Date().toISOString(), String(actor || ''), 'settings.update', names.join(', '));
    }
  });
  return publicSettings(db);
}

module.exports = Object.freeze({ DEFAULT_DISCLOSURE, KEYS, SECRET_KEYS, defaults, getSettings, publicSettings, updateSettings });
