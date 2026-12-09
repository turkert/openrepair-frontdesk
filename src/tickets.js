'use strict';
// Repair tickets for shops that do not use OpenRepairPOS. Staff add a ticket when
// a device comes in, give the customer its tracking code, and change the status
// and ready date as the repair moves on. The assistant's check_status tool reads
// this table (src/agent.js) and tells a customer only the status and the ready
// date, and only for the exact code (AGENTS.md rule 7).
//
// Shops on OpenRepairPOS keep their tickets in the POS, so this module refuses
// writes while the POS is the data source (the assistant reads status from the
// POS then, never from here).
//
// The customer name, phone and staff note are for staff only. Picked up tickets
// are deleted by the daily clean up after the shop's retention period
// (src/privacy.js), the same as old conversations.

const settingsStore = require('./settings');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L, so a code read out loud is clear
const CODE_LENGTH = 6;
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
// Suggestions only: staff can type any status, and the customer sees exactly that text.
const STATUS_SUGGESTIONS = Object.freeze(['Received', 'Checking the device', 'Waiting for a part', 'Repairing', 'Ready for pickup']);
const FIELDS = Object.freeze(['code', 'name', 'phone', 'device', 'repair', 'status', 'ready_at', 'note', 'booking_id']);
const LIST_LIMIT = 300;

class TicketError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const iso = (t) => new Date(t == null ? Date.now() : t).toISOString();
const clean = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '').slice(0, max);

function audit(db, actor, action, detail, now) {
  db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', iso(now), String(actor || ''), action, String(detail || ''));
}

// The same test the assistant uses to pick its data source (openrepairpos.sourceFor).
function usesPos(db) {
  return settingsStore.getSettings(db).data_source === 'openrepairpos';
}

function newCode(db, random = defaultRandom) {
  for (let tries = 0; tries < 20; tries++) {
    const bytes = random(CODE_LENGTH);
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (!db.get('SELECT id FROM tickets WHERE code = ? COLLATE NOCASE', code)) return code;
  }
  throw new TicketError(500, 'Could not make a tracking code. Please try again.');
}

function defaultRandom(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

function validDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

// Checks one input; `partial` is for updates, where missing fields stay as they are.
function readInput(input, partial) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k) && input[k] !== undefined;
  const unknown = Object.keys(input || {}).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw new TicketError(400, 'Unknown field: ' + unknown.join(', '));
  if (has('code')) {
    const code = clean(input.code, 40);
    if (code && !CODE_PATTERN.test(code)) throw new TicketError(400, 'A tracking code has 3 to 40 letters, numbers or dashes.');
    if (code || !partial) out.code = code;
  }
  for (const [k, max] of [['name', 80], ['phone', 40], ['device', 120], ['repair', 120], ['status', 80]]) {
    if (has(k)) out[k] = clean(input[k], max);
  }
  if (has('note')) out.note = typeof input.note === 'string' ? input.note.trim().slice(0, 2000) : '';
  if (has('ready_at')) {
    const v = clean(input.ready_at, 10);
    if (v && !validDate(v)) throw new TicketError(400, 'The ready date must be a date like 2026-12-24.');
    out.ready_at = v || null;
  }
  if (has('booking_id')) {
    if (input.booking_id !== null && !(Number.isInteger(input.booking_id) && input.booking_id > 0)) throw new TicketError(400, 'booking_id must be a booking number.');
    out.booking_id = input.booking_id;
  }
  if (!partial) {
    if (!out.device) throw new TicketError(400, 'Enter the device.');
    if (!out.status) out.status = STATUS_SUGGESTIONS[0];
  } else if ('device' in out && !out.device) throw new TicketError(400, 'Enter the device.');
  else if ('status' in out && !out.status) throw new TicketError(400, 'Enter a status. The customer sees this text.');
  return out;
}

function ticketOut(r) {
  if (!r) return null;
  return {
    id: r.id, code: r.code, name: r.name, phone: r.phone, device: r.device, repair: r.repair,
    status: r.status, ready_at: r.ready_at || '', note: r.note, booking_id: r.booking_id == null ? null : r.booking_id,
    created_at: r.created_at || '', updated_at: r.updated_at || '', closed_at: r.closed_at || '',
  };
}

function getTicket(db, id) {
  return ticketOut(db.get('SELECT * FROM tickets WHERE id = ?', id));
}

// open: true lists tickets not yet picked up (default), false the picked up ones.
// q matches the code, name, phone or device.
function listTickets(db, { open = true, q = '' } = {}) {
  const where = [open ? 'closed_at IS NULL' : 'closed_at IS NOT NULL'];
  const args = [];
  const term = clean(q, 80);
  if (term) {
    where.push("(code LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR device LIKE ? ESCAPE '\\')");
    const like = '%' + term.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    args.push(like, like, like, like);
  }
  const order = open ? 'ORDER BY CASE WHEN ready_at IS NULL THEN 1 ELSE 0 END, ready_at, id' : 'ORDER BY closed_at DESC, id DESC';
  return db.all('SELECT * FROM tickets WHERE ' + where.join(' AND ') + ' ' + order + ' LIMIT ' + LIST_LIMIT, ...args).map(ticketOut);
}

function guardWrites(db) {
  if (usesPos(db)) throw new TicketError(409, 'Repair status comes from your OpenRepairPOS. Add and change tickets there.');
}

function createTicket(db, input, actor, now, random) {
  guardWrites(db);
  const t = readInput(input || {}, false);
  if (t.booking_id != null) {
    const b = db.get('SELECT name, phone, device, repair FROM bookings WHERE id = ?', t.booking_id);
    if (!b) throw new TicketError(404, 'Booking not found.');
    // A ticket started from a booking fills in what staff left empty.
    for (const k of ['name', 'phone', 'repair']) if (!t[k]) t[k] = b[k];
    if (db.get('SELECT id FROM tickets WHERE booking_id = ?', t.booking_id)) throw new TicketError(409, 'This booking already has a ticket.');
  }
  return db.tx(() => {
    const code = t.code || newCode(db, random);
    if (db.get('SELECT id FROM tickets WHERE code = ? COLLATE NOCASE', code)) throw new TicketError(409, 'Another ticket already has that tracking code.');
    const at = iso(now);
    const r = db.run('INSERT INTO tickets (code, name, phone, device, repair, status, ready_at, note, booking_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      code, t.name || '', t.phone || '', t.device, t.repair || '', t.status, t.ready_at || null, t.note || '', t.booking_id == null ? null : t.booking_id, at, at);
    audit(db, actor, 'ticket.create', code, now);
    return getTicket(db, r.lastInsertRowid);
  });
}

function updateTicket(db, id, input, actor, now) {
  guardWrites(db);
  const cur = db.get('SELECT * FROM tickets WHERE id = ?', id);
  if (!cur) throw new TicketError(404, 'Ticket not found.');
  const t = readInput(input || {}, true);
  if ('booking_id' in t) throw new TicketError(400, 'A ticket stays with the booking it was started from.');
  return db.tx(() => {
    if (t.code && t.code.toLowerCase() !== cur.code.toLowerCase() && db.get('SELECT id FROM tickets WHERE code = ? COLLATE NOCASE AND id != ?', t.code, id)) {
      throw new TicketError(409, 'Another ticket already has that tracking code.');
    }
    const keys = Object.keys(t);
    if (keys.length) {
      db.run('UPDATE tickets SET ' + keys.map((k) => k + ' = ?').join(', ') + ', updated_at = ? WHERE id = ?', ...keys.map((k) => t[k]), iso(now), id);
      audit(db, actor, 'ticket.update', cur.code + ': ' + keys.join(', '), now);
    }
    return getTicket(db, id);
  });
}

// Picked up: the ticket leaves the open list. The status stays as the customer
// last saw it, so a late status question still gets an answer until clean up.
function closeTicket(db, id, actor, now) {
  guardWrites(db);
  const cur = db.get('SELECT * FROM tickets WHERE id = ?', id);
  if (!cur) throw new TicketError(404, 'Ticket not found.');
  if (!cur.closed_at) {
    db.run('UPDATE tickets SET closed_at = ?, updated_at = ? WHERE id = ?', iso(now), iso(now), id);
    audit(db, actor, 'ticket.close', cur.code, now);
  }
  return getTicket(db, id);
}

function reopenTicket(db, id, actor, now) {
  guardWrites(db);
  const cur = db.get('SELECT * FROM tickets WHERE id = ?', id);
  if (!cur) throw new TicketError(404, 'Ticket not found.');
  if (cur.closed_at) {
    db.run('UPDATE tickets SET closed_at = NULL, updated_at = ? WHERE id = ?', iso(now), id);
    audit(db, actor, 'ticket.reopen', cur.code, now);
  }
  return getTicket(db, id);
}

// Deleting works with either data source, so a shop that moved to the POS can
// still remove old tickets.
function deleteTicket(db, id, actor, now) {
  const cur = db.get('SELECT code FROM tickets WHERE id = ?', id);
  if (!cur) throw new TicketError(404, 'Ticket not found.');
  db.tx(() => {
    db.run('DELETE FROM tickets WHERE id = ?', id);
    audit(db, actor, 'ticket.delete', cur.code, now);
  });
  return { deleted: true };
}

module.exports = Object.freeze({
  CODE_ALPHABET, CODE_LENGTH, STATUS_SUGGESTIONS, FIELDS, LIST_LIMIT, TicketError,
  usesPos, newCode, readInput, listTickets, getTicket, createTicket, updateTicket, closeTicket, reopenTicket, deleteTicket,
});
