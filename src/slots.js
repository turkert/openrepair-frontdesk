'use strict';
// Booking slots: which start times can be offered, and whether a booking may be
// written. See docs/PRODUCT.md, "Booking".
//
// All of this is done in code and never by the AI model. The model only ever
// copies slot text that this file wrote, and a booking is checked again here
// at write time, so the model's word that a slot is free is never trusted.
// Hours and closures are in the shop's wall-clock time; stored times are UTC.

const DEFAULTS = Object.freeze({
  timezone: 'UTC',
  slot_step_minutes: 30,
  default_repair_minutes: 60,
  lead_minutes: 120,
  horizon_days: 14,
  capacity: 1,
  time_format: '24h',
  max_active_per_phone: 2,
  max_per_conversation: 3,
});

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------- settings ----------

function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch (e) {
    return false;
  }
}

function wholeNumber(value, fallback, min, max, name) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(name + ' must be a whole number from ' + min + ' to ' + max);
  return n;
}

// Settings with defaults filled in. Throws with a plain reason on a bad value.
function readSettings(input = {}) {
  const tz = input.timezone == null || input.timezone === '' ? DEFAULTS.timezone : String(input.timezone);
  if (!validTimezone(tz)) throw new Error('timezone is not a known time zone name: ' + tz);
  const format = input.time_format == null ? DEFAULTS.time_format : String(input.time_format);
  if (format !== '24h' && format !== '12h') throw new Error('time_format must be 24h or 12h');
  return Object.freeze({
    timezone: tz,
    slot_step_minutes: wholeNumber(input.slot_step_minutes, DEFAULTS.slot_step_minutes, 5, 240, 'slot_step_minutes'),
    default_repair_minutes: wholeNumber(input.default_repair_minutes, DEFAULTS.default_repair_minutes, 5, 1440, 'default_repair_minutes'),
    lead_minutes: wholeNumber(input.lead_minutes, DEFAULTS.lead_minutes, 0, 10080, 'lead_minutes'),
    horizon_days: wholeNumber(input.horizon_days, DEFAULTS.horizon_days, 0, 90, 'horizon_days'),
    capacity: wholeNumber(input.capacity, DEFAULTS.capacity, 1, 50, 'capacity'),
    time_format: format,
    max_active_per_phone: wholeNumber(input.max_active_per_phone, DEFAULTS.max_active_per_phone, 1, 20, 'max_active_per_phone'),
    max_per_conversation: wholeNumber(input.max_per_conversation, DEFAULTS.max_per_conversation, 1, 20, 'max_per_conversation'),
  });
}

// "09:00" to minutes of the day, or throws.
function clockMinutes(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text == null ? '' : text).trim());
  if (!m || Number(m[1]) > 24 || Number(m[2]) > 59 || (Number(m[1]) === 24 && m[2] !== '00')) {
    throw new Error('time must look like 09:00');
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

// Hours rows: { weekday: 0 (Sunday) to 6, opens: '09:00', closes: '13:00' }.
// Several rows a day make a split day. Returns { rows, rejected }.
function readHours(input) {
  const rows = [];
  const rejected = [];
  (input || []).forEach((row, i) => {
    try {
      const weekday = Number(row && row.weekday);
      if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error('weekday must be 0 (Sunday) to 6');
      const opens = clockMinutes(row.opens);
      const closes = clockMinutes(row.closes);
      if (closes <= opens) throw new Error('closes must be later than opens; hours past midnight are not supported yet');
      rows.push({ weekday, opens, closes });
    } catch (e) {
      rejected.push({ index: i, reason: e.message });
    }
  });
  rows.sort((a, b) => a.weekday - b.weekday || a.opens - b.opens);
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].weekday === rows[i - 1].weekday && rows[i].opens < rows[i - 1].closes) {
      rejected.push({ index: -1, reason: 'two rows overlap on ' + WEEKDAYS[rows[i].weekday] });
    }
  }
  return { rows, rejected };
}

// ---------- time zones ----------

const formatters = new Map();
function wallParts(ms, tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    formatters.set(tz, f);
  }
  const p = {};
  for (const { type, value } of f.formatToParts(new Date(ms))) p[type] = value;
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute) };
}

// Offset of the zone from UTC at an instant, in ms.
function offsetAt(ms, tz) {
  const w = wallParts(ms, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - Math.floor(ms / MIN) * MIN;
}

// A shop wall-clock time to a UTC instant. null when that time does not exist
// on a clock-change day; the first of the two when it happens twice.
function wallToUtc(day, minutes, tz) {
  const naive = Date.UTC(day.y, day.mo - 1, day.d) + minutes * MIN;
  const offsets = new Set([offsetAt(naive - DAY, tz), offsetAt(naive, tz), offsetAt(naive + DAY, tz)]);
  const hits = [];
  for (const off of offsets) {
    const ms = naive - off;
    const w = wallParts(ms, tz);
    if (Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) === naive) hits.push(ms);
  }
  return hits.length ? Math.min(...hits) : null;
}

// Calendar day helpers; a day is { y, mo, d } in shop time.
const dayOf = (ms, tz) => { const w = wallParts(ms, tz); return { y: w.y, mo: w.mo, d: w.d }; };
const addDays = (day, n) => {
  const t = new Date(Date.UTC(day.y, day.mo - 1, day.d) + n * DAY);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
};
const weekdayOf = (day) => new Date(Date.UTC(day.y, day.mo - 1, day.d)).getUTCDay();
const pad = (n) => String(n).padStart(2, '0');
const isoDay = (day) => day.y + '-' + pad(day.mo) + '-' + pad(day.d);
const dayNumber = (day) => Date.UTC(day.y, day.mo - 1, day.d) / DAY;

function parseDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text == null ? '' : text).trim());
  if (!m) return null;
  const day = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) };
  return isoDay(addDays(day, 0)) === m[0] ? day : null;
}

function clockText(minutes, format) {
  const h = Math.floor(minutes / 60);
  const mi = minutes % 60;
  if (format === '12h') return (h % 12 === 0 ? 12 : h % 12) + ':' + pad(mi) + (h < 12 ? ' am' : ' pm');
  return pad(h) + ':' + pad(mi);
}

// "Thu 19 Nov, 10:30". Written by code so the model copies it word for word.
function slotText(day, minutes, format) {
  return WEEKDAYS[weekdayOf(day)] + ' ' + day.d + ' ' + MONTHS[day.mo - 1] + ', ' + clockText(minutes, format);
}

// ---------- slots ----------

function toMs(value) {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const active = (b) => b && b.status !== 'cancelled';

function bookingSpan(b, settings) {
  const start = toMs(b.starts_at);
  if (start == null) return null;
  const end = b.ends_at != null ? toMs(b.ends_at) : start + (Number(b.minutes) || settings.default_repair_minutes) * MIN;
  return [start, end];
}

// Whether the shop is open at an instant, by its hours and closed dates.
function isOpenAt({ hours, closures, timezone }, ms) {
  const w = wallParts(ms, timezone);
  if (closedDays(closures).has(isoDay(w))) return false;
  const minutes = w.h * 60 + w.mi;
  return readHours(hours).rows.some((r) => r.weekday === weekdayOf(w) && r.opens <= minutes && minutes < r.closes);
}

function overlapping(bookings, start, end, settings) {
  let n = 0;
  for (const b of bookings || []) {
    if (!active(b)) continue;
    const span = bookingSpan(b, settings);
    if (span && span[0] < end && span[1] > start) n++;
  }
  return n;
}

function closedDays(closures) {
  return new Set((closures || []).map((c) => (typeof c === 'string' ? c : c && c.date)).filter(Boolean));
}

// Every free start on one shop day, in order.
function startsOnDay(ctx, day, nowMs, minutes) {
  const { settings, hours, closures, bookings } = ctx;
  if (closures.has(isoDay(day))) return [];
  const out = [];
  const earliest = nowMs + settings.lead_minutes * MIN;
  for (const row of hours) {
    if (row.weekday !== weekdayOf(day)) continue;
    for (let t = row.opens; t + minutes <= row.closes; t += settings.slot_step_minutes) {
      const start = wallToUtc(day, t, settings.timezone);
      if (start == null || start < earliest) continue;
      if (overlapping(bookings, start, start + minutes * MIN, settings) >= settings.capacity) continue;
      out.push({ starts_at: new Date(start).toISOString(), text: slotText(day, t, settings.time_format) });
    }
  }
  return out;
}

function context(input) {
  const settings = readSettings(input.settings);
  return {
    settings,
    hours: readHours(input.hours).rows,
    closures: closedDays(input.closures),
    bookings: input.bookings || [],
  };
}

function repairMinutes(value, settings) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : settings.default_repair_minutes;
}

// The list_slots tool. input: { settings, hours, closures, bookings, now,
// date ('YYYY-MM-DD', optional), time ('14:30', optional), minutes (optional) }.
// Outcomes: found, none_that_day, out_of_range, none.
function listSlots(input = {}) {
  const ctx = context(input);
  const { settings } = ctx;
  const nowMs = toMs(input.now == null ? new Date() : input.now);
  if (nowMs == null) throw new Error('now is not a valid time');
  const minutes = repairMinutes(input.minutes, settings);
  const today = dayOf(nowMs, settings.timezone);
  const last = addDays(today, settings.horizon_days);
  const days = (from, to) => {
    const out = [];
    for (let day = from; dayNumber(day) <= dayNumber(to); day = addDays(day, 1)) out.push(day);
    return out;
  };
  const collect = (list, limit) => {
    const out = [];
    for (const day of list) {
      for (const s of startsOnDay(ctx, day, nowMs, minutes)) {
        out.push(s);
        if (out.length >= limit) return out;
      }
    }
    return out;
  };

  let asked = null;
  if (input.date != null && input.date !== '') {
    asked = parseDay(input.date);
    if (!asked || dayNumber(asked) < dayNumber(today) || dayNumber(asked) > dayNumber(last)) {
      return { outcome: 'out_of_range', first_day: isoDay(today), last_day: isoDay(last) };
    }
  }

  let requested = null;
  if (input.time != null && input.time !== '') {
    let t;
    try { t = clockMinutes(input.time); } catch (e) { t = null; }
    if (t != null && t < 24 * 60) {
      let day = asked || today;
      const startToday = wallToUtc(day, t, settings.timezone);
      if (!asked && (startToday == null || startToday < nowMs)) day = addDays(day, 1);
      const free = startsOnDay(ctx, day, nowMs, minutes);
      const text = slotText(day, t, settings.time_format);
      requested = { text, requested_free: free.some((s) => s.text === text) ? 'yes' : 'no' };
    }
  }
  const withRequest = (result) => (requested ? { ...result, requested: requested.text, requested_free: requested.requested_free } : result);

  if (asked) {
    const found = collect([asked], 6);
    if (found.length) return withRequest({ outcome: 'found', minutes, slots: found });
    const later = collect(days(addDays(asked, 1), last), 3);
    if (later.length) return withRequest({ outcome: 'none_that_day', date: isoDay(asked), minutes, next: later });
    return withRequest({ outcome: 'none' });
  }
  const found = collect(days(today, last), 6);
  return withRequest(found.length ? { outcome: 'found', minutes, slots: found } : { outcome: 'none' });
}

// ---------- booking ----------

// Digits only, with a leading plus when one was given (or 00). '' when unusable.
function normalisePhone(raw) {
  const text = String(raw == null ? '' : raw).trim();
  const digits = text.replace(/\D/g, '');
  if (digits.length < 6 || digits.length > 15) return '';
  if (text.startsWith('+')) return '+' + digits;
  if (digits.startsWith('00') && digits.length > 8) return '+' + digits.slice(2);
  return digits;
}

const tidy = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();

// Is this exact start still bookable? Same rules as listSlots.
function checkStart(input, startsAt, minutesIn) {
  const ctx = context(input);
  const { settings } = ctx;
  const nowMs = toMs(input.now == null ? new Date() : input.now);
  const start = toMs(startsAt);
  if (start == null) return { ok: false, reason: 'invalid_time' };
  const minutes = repairMinutes(minutesIn, settings);
  const day = dayOf(start, settings.timezone);
  const today = dayOf(nowMs, settings.timezone);
  if (dayNumber(day) < dayNumber(today) || dayNumber(day) > dayNumber(addDays(today, settings.horizon_days))) {
    return { ok: false, reason: 'out_of_range' };
  }
  const free = startsOnDay(ctx, day, nowMs, minutes).some((s) => toMs(s.starts_at) === start);
  return free ? { ok: true } : { ok: false, reason: 'slot_taken_or_closed' };
}

// The decision part of book_repair: what to write, or why not. Pure, so the
// storage layer can run it inside the Durable Object, one request at a time.
// request: { conversation_id, name, phone, device, repair, starts_at, minutes }.
// Returns { outcome: 'booked', booking } (a new row to insert),
// { outcome: 'already_booked', booking } (the existing row), or
// { outcome: 'error', error, slots? }. Never 'booked' without every check.
function planBooking(input, request = {}) {
  const ctx = context(input);
  const { settings, bookings } = ctx;
  const name = tidy(request.name).slice(0, 80);
  const phone = normalisePhone(request.phone);
  const device = tidy(request.device).slice(0, 80);
  const repair = tidy(request.repair).slice(0, 80);
  const conversation = tidy(request.conversation_id);
  const minutes = repairMinutes(request.minutes, settings);
  const start = toMs(request.starts_at);
  const fresh = () => {
    const s = listSlots({ ...input, minutes });
    return s.slots || s.next || [];
  };

  if (!name) return { outcome: 'error', error: 'name_required' };
  if (!phone) return { outcome: 'error', error: 'phone_required' };
  if (!device || !repair) return { outcome: 'error', error: 'device_and_repair_required' };
  if (start == null) return { outcome: 'error', error: 'invalid_time', slots: fresh() };
  const startsAt = new Date(start).toISOString();

  const same = bookings.find((b) => active(b) && conversation && b.conversation_id === conversation &&
    toMs(b.starts_at) === start && tidy(b.device).toLowerCase() === device.toLowerCase());
  if (same) return { outcome: 'already_booked', booking: same };

  const byPhone = bookings.filter((b) => active(b) && normalisePhone(b.phone) === phone && toMs(b.starts_at) >= toMs(input.now == null ? new Date() : input.now)).length;
  if (byPhone >= settings.max_active_per_phone) return { outcome: 'error', error: 'too_many_bookings_for_phone' };
  const byConversation = conversation ? bookings.filter((b) => active(b) && b.conversation_id === conversation).length : 0;
  if (byConversation >= settings.max_per_conversation) return { outcome: 'error', error: 'too_many_bookings_in_conversation' };

  const check = checkStart(input, startsAt, minutes);
  if (!check.ok) return { outcome: 'error', error: check.reason, slots: fresh() };

  const day = dayOf(start, settings.timezone);
  const w = wallParts(start, settings.timezone);
  return {
    outcome: 'booked',
    booking: {
      conversation_id: conversation || null,
      name, phone, device, repair, minutes,
      starts_at: startsAt,
      ends_at: new Date(start + minutes * MIN).toISOString(),
      status: 'booked',
      text: slotText(day, w.h * 60 + w.mi, settings.time_format),
    },
  };
}

module.exports = Object.freeze({
  DEFAULTS, readSettings, readHours, clockMinutes, wallToUtc, isOpenAt, slotText, listSlots, checkStart, planBooking, normalisePhone,
});
