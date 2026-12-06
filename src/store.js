'use strict';
// Reading and writing the shop's own data in its Durable Object: price list,
// hours, closures, contacts, conversations, messages, messages for staff and
// bookings. See docs/PRODUCT.md.
//
// Every booking read from here carries the part it needs and the order link,
// built by src/parts.js at read time. Nothing about the part is stored, and a
// part sent in by a caller is ignored. Customer-facing code must pass tool
// results through parts.withoutPart before they reach the AI model.

const parts = require('./parts');
const slots = require('./slots');
const settingsStore = require('./settings');

const nowIso = (now) => new Date(now == null ? Date.now() : now).toISOString();
const bool = (v) => (v == null ? null : v ? 1 : 0);
const unbool = (v) => (v == null ? null : v === 1 || v === true);

// ---------- price list ----------

const PRICE_FIELDS = ['brand', 'device', 'repair', 'price_cents', 'price_max_cents', 'minutes', 'in_stock', 'notes'];

function priceRow(r) {
  return {
    id: r.id, brand: r.brand, device: r.device, repair: r.repair,
    price_cents: r.price_cents, price_max_cents: r.price_max_cents, minutes: r.minutes,
    in_stock: unbool(r.in_stock), notes: r.notes, updated_at: r.updated_at,
  };
}

function getPriceList(db) {
  return db.all('SELECT * FROM price_list ORDER BY brand, device, repair, id').map(priceRow);
}

// Saves the result of pricelist.previewUpload(...).result as the whole list.
function savePriceList(db, rows, actor, now) {
  const at = nowIso(now);
  db.tx(() => {
    db.run('DELETE FROM price_list');
    for (const r of rows) {
      db.run('INSERT INTO price_list (brand, device, repair, price_cents, price_max_cents, minutes, in_stock, notes, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        r.brand || '', r.device, r.repair, r.price_cents ?? null, r.price_max_cents ?? null, r.minutes ?? null,
        bool(r.in_stock), r.notes || '', r.updated_at || at);
    }
    db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', at, String(actor || ''), 'price_list.save', rows.length + ' rows');
  });
  return getPriceList(db);
}

// ---------- hours and closures ----------

function getHours(db) {
  return db.all('SELECT weekday, opens, closes FROM hours ORDER BY weekday, opens');
}

// Replaces all opening hours. Checked with the same rules the booking code uses,
// and nothing is written if any row fails.
function saveHours(db, rows, actor, now) {
  const checked = slots.readHours(rows);
  if (checked.rejected.length) {
    const err = new Error('Hours not saved: ' + checked.rejected.map((r) => r.reason).join('; ') + '.');
    err.status = 400;
    throw err;
  }
  const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  db.tx(() => {
    db.run('DELETE FROM hours');
    for (const r of checked.rows) db.run('INSERT INTO hours (weekday, opens, closes) VALUES (?, ?, ?)', r.weekday, hhmm(r.opens), hhmm(r.closes));
    db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', nowIso(now), String(actor || ''), 'hours.save', checked.rows.length + ' rows');
  });
  return getHours(db);
}

function getClosures(db) {
  return db.all('SELECT date, note FROM closures ORDER BY date');
}

function saveClosures(db, rows, actor, now) {
  const clean = (rows || []).map((r) => ({ date: String(r && r.date || '').trim(), note: String(r && r.note || '').trim().slice(0, 120) }));
  for (const r of clean) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) || Number.isNaN(Date.parse(r.date + 'T00:00:00Z'))) {
      const err = new Error('Closures not saved: ' + (r.date || 'an empty date') + ' is not a date like 2026-12-25.');
      err.status = 400;
      throw err;
    }
  }
  db.tx(() => {
    db.run('DELETE FROM closures');
    for (const r of clean) db.run('INSERT INTO closures (date, note) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET note = excluded.note', r.date, r.note);
    db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', nowIso(now), String(actor || ''), 'closures.save', clean.length + ' rows');
  });
  return getClosures(db);
}

// ---------- contacts, conversations and messages ----------

// One contact per person per channel. channel_ref is the visitor token, phone
// number or WhatsApp id the channel gives us.
function upsertContact(db, { channel, channel_ref, name, phone, email }, now) {
  const ref = String(channel_ref || '').trim();
  if (!channel || !ref) throw new Error('channel and channel_ref are required');
  const found = db.get('SELECT * FROM contacts WHERE channel = ? AND channel_ref = ?', channel, ref);
  if (found) {
    db.run('UPDATE contacts SET name = COALESCE(NULLIF(?, \'\'), name), phone = COALESCE(NULLIF(?, \'\'), phone), email = COALESCE(NULLIF(?, \'\'), email) WHERE id = ?',
      name || '', phone || '', email || '', found.id);
    return db.get('SELECT * FROM contacts WHERE id = ?', found.id);
  }
  const r = db.run('INSERT INTO contacts (name, phone, email, channel, channel_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    name || '', phone || '', email || '', channel, ref, nowIso(now));
  return db.get('SELECT * FROM contacts WHERE id = ?', r.lastInsertRowid);
}

function startConversation(db, { channel, contact_id }, now) {
  const at = nowIso(now);
  const r = db.run('INSERT INTO conversations (channel, contact_id, started_at, last_at) VALUES (?, ?, ?, ?)', channel, contact_id ?? null, at, at);
  return db.get('SELECT * FROM conversations WHERE id = ?', r.lastInsertRowid);
}

function getConversation(db, id) {
  return db.get('SELECT * FROM conversations WHERE id = ?', id) || null;
}

function setConversationStatus(db, id, status, actor, now) {
  const at = nowIso(now);
  db.tx(() => {
    const r = db.run('UPDATE conversations SET status = ?, last_at = ? WHERE id = ?', status, at, id);
    if (!r.changes) throw new Error('No such conversation: ' + id);
    db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', at, String(actor || ''), 'conversation.status', id + ' ' + status);
  });
  return getConversation(db, id);
}

// Tool results are stored as JSON without the part, so the model input rebuilt
// from stored messages can never carry a supplier link.
function addMessage(db, conversationId, { role, body, tool_name, tool_result }, now) {
  const at = nowIso(now);
  return db.tx(() => {
    const r = db.run('INSERT INTO messages (conversation_id, role, body, tool_name, tool_result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      conversationId, role, String(body == null ? '' : body), tool_name || null,
      tool_result === undefined ? null : JSON.stringify(parts.withoutPart(tool_result)), at);
    db.run('UPDATE conversations SET last_at = ? WHERE id = ?', at, conversationId);
    return r.lastInsertRowid;
  });
}

function getMessages(db, conversationId) {
  return db.all('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id', conversationId).map((m) => ({
    ...m, tool_result: m.tool_result == null ? null : JSON.parse(m.tool_result),
  }));
}

function takeMessage(db, { conversation_id, name, contact, body }, now) {
  const text = String(body == null ? '' : body).trim();
  if (!text) throw new Error('A message needs some text.');
  const r = db.run('INSERT INTO inbox_messages (conversation_id, name, contact, body, created_at) VALUES (?, ?, ?, ?, ?)',
    conversation_id ?? null, String(name || '').trim().slice(0, 80), String(contact || '').trim().slice(0, 120), text.slice(0, 2000), nowIso(now));
  return db.get('SELECT * FROM inbox_messages WHERE id = ?', r.lastInsertRowid);
}

function listInboxMessages(db, { open } = {}) {
  return db.all('SELECT * FROM inbox_messages' + (open ? ' WHERE handled_at IS NULL' : '') + ' ORDER BY id DESC');
}

function markHandled(db, id, now) {
  db.run('UPDATE inbox_messages SET handled_at = COALESCE(handled_at, ?) WHERE id = ?', nowIso(now), id);
  return db.get('SELECT * FROM inbox_messages WHERE id = ?', id) || null;
}

// ---------- bookings ----------

// Every booking leaves this file with its part and order link.
function bookingOut(row) {
  const b = {
    id: row.id, conversation_id: row.conversation_id, contact_id: row.contact_id,
    name: row.name, phone: row.phone, device: row.device, repair: row.repair,
    starts_at: row.starts_at, minutes: row.minutes,
    ends_at: new Date(Date.parse(row.starts_at) + row.minutes * 60000).toISOString(),
    status: row.status, quoted_cents: row.quoted_cents, source: row.source,
    external_id: row.external_id, created_at: row.created_at,
  };
  b.part = parts.partFor(b);
  return Object.freeze(b);
}

function listBookings(db, { from, to, status } = {}) {
  const where = [];
  const args = [];
  if (from) { where.push('starts_at >= ?'); args.push(nowIso(from)); }
  if (to) { where.push('starts_at < ?'); args.push(nowIso(to)); }
  if (status) { where.push('status = ?'); args.push(status); }
  const sql = 'SELECT * FROM bookings' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY starts_at, id';
  return db.all(sql, ...args).map(bookingOut);
}

function getBooking(db, id) {
  const row = db.get('SELECT * FROM bookings WHERE id = ?', id);
  return row ? bookingOut(row) : null;
}

// What src/slots.js needs to plan a booking, read from the database.
// extraBusy: bookings kept elsewhere (OpenRepairPOS appointments) that take a
// place in a slot too, in the same shape as a booking row.
function bookingInput(db, now, extraBusy) {
  const at = nowIso(now);
  const settings = settingsStore.getSettings(db);
  const slotSettings = {};
  for (const k of Object.keys(slots.DEFAULTS)) slotSettings[k] = settings[k];
  const since = new Date(Date.parse(at) - 2 * 24 * 60 * 60 * 1000).toISOString();
  return {
    now: at,
    settings: slotSettings,
    hours: getHours(db),
    closures: getClosures(db),
    bookings: db.all('SELECT * FROM bookings WHERE status != \'cancelled\' AND starts_at >= ? ORDER BY starts_at', since)
      .map((r) => ({ ...r, conversation_id: r.conversation_id == null ? null : String(r.conversation_id) }))
      .concat(Array.isArray(extraBusy) ? extraBusy : []),
  };
}

// The book_repair write. The plan is made again inside the transaction, so two
// customers cannot take the last place in the same slot.
// request.source is 'standalone' (default) or 'pos'; request.busy is passed to
// bookingInput as extraBusy.
function createBooking(db, request, now) {
  return db.tx(() => {
    const req = { ...request, conversation_id: request.conversation_id == null ? '' : String(request.conversation_id) };
    const plan = slots.planBooking(bookingInput(db, now, request.busy), req);
    if (plan.outcome === 'already_booked') return { outcome: 'already_booked', booking: getBooking(db, plan.booking.id) };
    if (plan.outcome !== 'booked') return plan;
    const b = plan.booking;
    const r = db.run('INSERT INTO bookings (conversation_id, contact_id, name, phone, device, repair, starts_at, minutes, status, quoted_cents, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      b.conversation_id == null ? null : Number(b.conversation_id), request.contact_id ?? null, b.name, b.phone, b.device, b.repair,
      b.starts_at, b.minutes, 'booked', Number.isInteger(request.quoted_cents) ? request.quoted_cents : null,
      request.source === 'pos' ? 'pos' : 'standalone', nowIso(now));
    return { outcome: 'booked', booking: getBooking(db, r.lastInsertRowid), text: b.text };
  });
}

// The id OpenRepairPOS gave the same booking.
function setBookingExternalId(db, id, externalId) {
  db.run('UPDATE bookings SET external_id = ? WHERE id = ?', String(externalId), id);
  return getBooking(db, id);
}

// Undoes a booking the shop system refused, so no customer is told it is booked.
function removeBooking(db, id) {
  db.run('DELETE FROM bookings WHERE id = ?', id);
}

function cancelBooking(db, id, actor, now) {
  const at = nowIso(now);
  db.tx(() => {
    const r = db.run('UPDATE bookings SET status = \'cancelled\' WHERE id = ? AND status = \'booked\'', id);
    if (r.changes) db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', at, String(actor || ''), 'booking.cancel', String(id));
  });
  return getBooking(db, id);
}

module.exports = Object.freeze({
  PRICE_FIELDS, getPriceList, savePriceList, getHours, saveHours, getClosures, saveClosures,
  upsertContact, startConversation, getConversation, setConversationStatus, addMessage, getMessages,
  takeMessage, listInboxMessages, markHandled,
  listBookings, getBooking, bookingInput, createBooking, cancelBooking, setBookingExternalId, removeBooking,
});
