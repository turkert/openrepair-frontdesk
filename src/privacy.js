'use strict';
// Conversation export, delete and the retention clean up. See docs/PRIVACY.md.
//
// The shop owns every conversation. Staff can download one conversation, an
// admin can download all of them (JSON, or CSV for a spreadsheet), delete one
// conversation (for example when a customer asks), or delete all of them.
// Conversations older than the retention_days setting are deleted by the daily
// clean up (the Durable Object alarm in src/worker.mjs), and an admin can run it
// at once from Settings.
//
// Exports hold the shop's own data only. The part a booking needs and its order
// link are computed for staff screens by src/parts.js and are not part of the
// shop's data, so they are left out here (parts.withoutPart), as they are from
// stored tool results.
//
// Bookings are business records: deleting a conversation keeps its bookings and
// only unlinks them. Messages taken during that conversation are deleted with it,
// and so is the contact when nothing else refers to it.

const parts = require('./parts');
const store = require('./store');
const settingsStore = require('./settings');

const EXPORT_VERSION = 1;
const EXPORT_PAGE = 500;      // conversations per download
const PRUNE_BATCH = 2000;     // conversations per clean up pass; the alarm comes back soon when more are left
const DAY = 86400000;
const CSV_COLUMNS = Object.freeze(['conversation_id', 'channel', 'status', 'started_at', 'contact_name', 'contact_phone', 'contact_email', 'message_id', 'role', 'text', 'at']);
const CSV_ROLES = Object.freeze(['customer', 'assistant', 'staff']);

const iso = (t) => new Date(t == null ? Date.now() : t).toISOString();

function audit(db, actor, action, detail, now) {
  db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', iso(now), String(actor || ''), action, String(detail || ''));
}

// ---------- export ----------

function contactOut(db, id) {
  if (id == null) return null;
  return db.get('SELECT id, name, phone, email, channel, created_at FROM contacts WHERE id = ?', id) || null;
}

function conversationOut(db, c) {
  return {
    id: c.id, channel: c.channel, status: c.status, started_at: c.started_at, last_at: c.last_at,
    summary: c.summary, unknown_count: c.unknown_count,
    contact: contactOut(db, c.contact_id),
    messages: store.getMessages(db, c.id).map((m) => ({
      id: m.id, role: m.role, text: m.body, tool_name: m.tool_name || null,
      tool_result: m.tool_result == null ? null : parts.withoutPart(m.tool_result), at: m.created_at,
    })),
    messages_taken: db.all('SELECT id, name, contact, body, created_at, handled_at FROM inbox_messages WHERE conversation_id = ? ORDER BY id', c.id),
    bookings: db.all('SELECT id FROM bookings WHERE conversation_id = ? ORDER BY starts_at, id', c.id)
      .map((r) => parts.withoutPart({ ...store.getBooking(db, r.id) })),
  };
}

function exportConversation(db, id, now) {
  const c = store.getConversation(db, id);
  if (!c) return null;
  return { export_version: EXPORT_VERSION, exported_at: iso(now), shop_name: settingsStore.getSettings(db).shop_name, conversations: [conversationOut(db, c)] };
}

function dateArg(v, name) {
  if (v == null || v === '') return null;
  const s = String(v);
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + 'T00:00:00Z') : Date.parse(s);
  if (Number.isNaN(t)) {
    const err = new Error(name + ' must be a date like 2026-12-01.');
    err.status = 400;
    throw err;
  }
  return t;
}

// Conversations started in [from, to) (to is inclusive of that whole day when a
// bare date is given), oldest first, one page at a time. after_id continues.
function exportConversations(db, { from, to, after_id, limit } = {}, now) {
  const f = dateArg(from, 'from');
  let t = dateArg(to, 'to');
  if (t != null && /^\d{4}-\d{2}-\d{2}$/.test(String(to))) t += DAY;
  const after = Number.isInteger(Number(after_id)) && Number(after_id) > 0 ? Number(after_id) : 0;
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, EXPORT_PAGE) : EXPORT_PAGE;
  const where = ['id > ?'];
  const args = [after];
  if (f != null) { where.push('started_at >= ?'); args.push(iso(f)); }
  if (t != null) { where.push('started_at < ?'); args.push(iso(t)); }
  const rows = db.all('SELECT * FROM conversations WHERE ' + where.join(' AND ') + ' ORDER BY id LIMIT ?', ...args, size + 1);
  const more = rows.length > size;
  const page = rows.slice(0, size);
  return {
    export_version: EXPORT_VERSION,
    exported_at: iso(now),
    shop_name: settingsStore.getSettings(db).shop_name,
    from: f == null ? null : iso(f), to: t == null ? null : iso(t),
    conversations: page.map((c) => conversationOut(db, c)),
    more,
    next_after_id: more ? page[page.length - 1].id : null,
  };
}

// Spreadsheet programs run cells that start with = + - @ (or a tab or carriage
// return) as formulas. Customer text is never trusted, so such cells get a
// leading apostrophe.
function csvCell(v) {
  let t = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return /[",;\r\n]/.test(t) || /^\s|\s$/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
}

// One row per visible message (customer, assistant, staff). Tool results and
// system notes are in the JSON export only.
function toCsv(exported) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const c of exported.conversations) {
    const k = c.contact || {};
    for (const m of c.messages) {
      if (!CSV_ROLES.includes(m.role)) continue;
      lines.push([c.id, c.channel, c.status, c.started_at, k.name, k.phone, k.email, m.id, m.role, m.text, m.at].map(csvCell).join(','));
    }
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------- delete ----------

// Removes conversations by id, with their messages and messages taken. Bookings
// stay and are unlinked. Contacts left with no conversation and no booking go.
// Foreign keys are not relied on: every step is written out, so it behaves the
// same on every SQLite. Call inside a transaction.
function removeConversations(db, ids) {
  if (!ids.length) return { conversations: 0, messages: 0, messages_taken: 0, contacts: 0 };
  const out = { conversations: 0, messages: 0, messages_taken: 0, contacts: 0 };
  const contactIds = new Set();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const q = chunk.map(() => '?').join(',');
    for (const r of db.all('SELECT DISTINCT contact_id FROM conversations WHERE id IN (' + q + ') AND contact_id IS NOT NULL', ...chunk)) contactIds.add(r.contact_id);
    out.messages += db.run('DELETE FROM messages WHERE conversation_id IN (' + q + ')', ...chunk).changes;
    out.messages_taken += db.run('DELETE FROM inbox_messages WHERE conversation_id IN (' + q + ')', ...chunk).changes;
    db.run('UPDATE bookings SET conversation_id = NULL WHERE conversation_id IN (' + q + ')', ...chunk);
    out.conversations += db.run('DELETE FROM conversations WHERE id IN (' + q + ')', ...chunk).changes;
  }
  out.contacts = removeOrphanContacts(db, [...contactIds]);
  return out;
}

function removeOrphanContacts(db, ids) {
  let n = 0;
  for (const id of ids) {
    // A number that replied STOP is kept (number and flag only), so the opt
    // out still holds after its conversations are deleted.
    const used = db.get('SELECT (SELECT COUNT(*) FROM conversations WHERE contact_id = ?) + (SELECT COUNT(*) FROM bookings WHERE contact_id = ?) + (SELECT COUNT(*) FROM contacts WHERE id = ? AND sms_opt_out = 1) AS n', id, id, id).n;
    if (!used) n += db.run('DELETE FROM contacts WHERE id = ?', id).changes;
  }
  return n;
}

function deleteConversation(db, id, actor, now) {
  return db.tx(() => {
    if (!store.getConversation(db, id)) return null;
    const out = removeConversations(db, [id]);
    audit(db, actor, 'conversation.delete', String(id), now);
    return out;
  });
}

function deleteAllConversations(db, actor, now) {
  return db.tx(() => {
    const ids = db.all('SELECT id FROM conversations ORDER BY id').map((r) => r.id);
    const out = removeConversations(db, ids);
    // Messages taken outside any conversation, and contacts nobody refers to.
    out.messages_taken += db.run('DELETE FROM inbox_messages WHERE conversation_id IS NULL').changes;
    out.contacts += removeOrphanContacts(db, db.all('SELECT id FROM contacts').map((r) => r.id));
    audit(db, actor, 'conversation.delete_all', out.conversations + ' conversations', now);
    return out;
  });
}

// ---------- retention ----------

// Deletes what is older than the shop's retention_days: conversations whose last
// message is older (unless a message taken in them is still open), handled messages taken outside a conversation, missed call
// records, repair tickets picked up before then, and old rate limit counters. Bookings are kept. Returns the counts
// and whether more is left for another pass.
function prune(db, nowMs, days) {
  const keep = Number.isInteger(days) && days > 0 ? days : settingsStore.getSettings(db).retention_days;
  const cutoff = iso(nowMs - keep * DAY);
  return db.tx(() => {
    // A conversation with a message taken that nobody has handled yet is kept.
    const ids = db.all('SELECT id FROM conversations WHERE last_at < ? AND id NOT IN (SELECT conversation_id FROM inbox_messages WHERE handled_at IS NULL AND conversation_id IS NOT NULL) ORDER BY id LIMIT ?', cutoff, PRUNE_BATCH + 1).map((r) => r.id);
    const more = ids.length > PRUNE_BATCH;
    const out = removeConversations(db, ids.slice(0, PRUNE_BATCH));
    out.messages_taken += db.run('DELETE FROM inbox_messages WHERE conversation_id IS NULL AND handled_at IS NOT NULL AND created_at < ?', cutoff).changes;
    out.missed_calls = db.run('DELETE FROM missed_calls WHERE at < ?', cutoff).changes;
    // Repair tickets picked up longer ago than that. Open tickets are kept.
    out.tickets = db.run('DELETE FROM tickets WHERE closed_at IS NOT NULL AND closed_at < ?', cutoff).changes;
    db.run('DELETE FROM counters WHERE window_start < ?', iso(nowMs - 2 * DAY));
    out.contacts += removeOrphanContacts(db, db.all('SELECT id FROM contacts WHERE created_at < ?', cutoff).map((r) => r.id));
    if (out.conversations || out.messages_taken || out.missed_calls || out.contacts || out.tickets) {
      audit(db, 'retention', 'retention.prune', out.conversations + ' conversations older than ' + keep + ' days', nowMs);
    }
    return { ...out, retention_days: keep, cutoff, more };
  });
}

function retentionInfo(db) {
  const last = db.get("SELECT at, detail FROM audit WHERE action = 'retention.prune' ORDER BY id DESC LIMIT 1");
  return {
    retention_days: settingsStore.getSettings(db).retention_days,
    conversations: db.get('SELECT COUNT(*) AS n FROM conversations').n,
    oldest_last_at: db.get('SELECT MIN(last_at) AS at FROM conversations').at || null,
    last_cleanup: last ? { at: last.at, detail: last.detail } : null,
  };
}

module.exports = Object.freeze({
  EXPORT_VERSION, EXPORT_PAGE, PRUNE_BATCH, CSV_COLUMNS,
  exportConversation, exportConversations, toCsv, csvCell,
  deleteConversation, deleteAllConversations, prune, retentionInfo,
});
