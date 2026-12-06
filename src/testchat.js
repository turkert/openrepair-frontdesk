'use strict';
// Staff test chats: staff ask the assistant sample questions in the staff app
// and see, for every answer, what it looked up and what the reply guard
// blocked. As many as they like; there is no plan that counts test runs.
//
// A test chat uses the same prompt, tools, price list, hours and reply guard as
// a customer chat (src/agent.js runTurn), with three differences:
//   - it skips the go-live check, so staff can test before going live;
//   - book_repair, take_message and handoff are checked and answered but not
//     saved: no booking, no message for staff, no inbox entry;
//   - it lives in its own tables, so it never shows in the inbox, an export, a
//     customer count, a webhook or anywhere a customer can see.
// Each staff member sees only their own test chats. They are deleted after a
// day (prune) and when all conversations are deleted. The shop's AI provider
// is still called, so tests use the shop's own allowance; a fixed hourly limit
// per staff member keeps a stuck button from using it up.

const agent = require('./agent');
const parts = require('./parts');
const settingsStore = require('./settings');

const KEEP_MS = 86400000;     // a day
const MAX_PER_USER = 5;       // older test chats of the same person are removed
const SENDS_PER_HOUR = 100;
const VISIBLE_ROLES = Object.freeze(['customer', 'assistant', 'tool', 'system']);

const iso = (t) => new Date(t == null ? Date.now() : t).toISOString();

function getChat(db, id, userId) {
  const c = db.get('SELECT * FROM test_chats WHERE id = ?', id);
  if (!c || (userId != null && c.user_id !== userId)) return null;
  return c;
}

function getMessages(db, id) {
  return db.all('SELECT * FROM test_messages WHERE test_chat_id = ? ORDER BY id', id).map((m) => ({
    ...m, tool_result: m.tool_result == null ? null : JSON.parse(m.tool_result),
  }));
}

function addMessage(db, id, { role, body, tool_name, tool_result }, now) {
  // Staff replies do not exist in a test chat; a staff role is stored as a note.
  const r = VISIBLE_ROLES.includes(role) ? role : 'system';
  return db.tx(() => {
    const out = db.run('INSERT INTO test_messages (test_chat_id, role, body, tool_name, tool_result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, r, String(body == null ? '' : body), tool_name || null,
      tool_result === undefined ? null : JSON.stringify(parts.withoutPart(tool_result)), iso(now));
    db.run('UPDATE test_chats SET last_at = ? WHERE id = ?', iso(now), id);
    return out.lastInsertRowid;
  });
}

function removeChats(db, ids) {
  let n = 0;
  for (const id of ids) {
    db.run('DELETE FROM test_messages WHERE test_chat_id = ?', id);
    n += db.run('DELETE FROM test_chats WHERE id = ?', id).changes;
  }
  return n;
}

// The thread src/agent.js runTurn works on. Nothing here touches
// conversations, contacts, bookings or messages taken.
function thread(db, id) {
  return {
    id,
    test: true,
    contact_id: null,
    get: () => db.get('SELECT * FROM test_chats WHERE id = ?', id),
    add: (msg, at) => addMessage(db, id, msg, at),
    messages: () => getMessages(db, id),
    setStatus: (status, at) => { db.run('UPDATE test_chats SET status = ?, last_at = ? WHERE id = ?', status, iso(at), id); },
    bumpUnknown: () => db.run('UPDATE test_chats SET unknown_count = unknown_count + 1 WHERE id = ?', id),
    takeMessage: () => null,
    contactPhone: () => undefined,
  };
}

// Starts a test chat for one staff member with the same opening line customers
// get. Keeps only their newest MAX_PER_USER test chats.
function start(db, userId, now) {
  const at = iso(now);
  return db.tx(() => {
    const r = db.run('INSERT INTO test_chats (user_id, started_at, last_at) VALUES (?, ?, ?)', userId, at, at);
    const id = r.lastInsertRowid;
    addMessage(db, id, { role: 'assistant', body: agent.openingLine(settingsStore.getSettings(db)) }, at);
    const old = db.all('SELECT id FROM test_chats WHERE user_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?', userId, MAX_PER_USER).map((x) => x.id);
    removeChats(db, old);
    return getChat(db, id);
  });
}

// What staff see: every message, with the lookups and notes. A test booking or
// message taken is marked so nobody mistakes it for a real one.
function view(db, chat) {
  return {
    test_chat: { id: chat.id, status: chat.status, started_at: chat.started_at, last_at: chat.last_at },
    messages: getMessages(db, chat.id).map((m) => ({
      id: m.id, role: m.role, text: m.body, tool_name: m.tool_name, tool_result: m.tool_result, at: m.created_at,
      not_saved: m.role === 'tool' && ['book_repair', 'take_message', 'handoff'].includes(m.tool_name),
    })),
  };
}

function list(db, userId) {
  return db.all('SELECT id, status, started_at, last_at FROM test_chats WHERE user_id = ? ORDER BY id DESC', userId);
}

// Fixed window counter in the shared counters table, like the chat limits.
function withinLimit(db, userId, nowMs) {
  const start = new Date(Math.floor(nowMs / 3600000) * 3600000).toISOString();
  const key = 'test:' + userId;
  return db.tx(() => {
    db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1', key, start);
    return db.get('SELECT count FROM counters WHERE key = ? AND window_start = ?', key, start).count <= SENDS_PER_HOUR;
  });
}

// One staff test message in, one checked reply out. Returns what runTurn
// returns plus the new messages, lookups and notes included.
async function send(db, provider, chat, { text, now, onStep, fetch }) {
  const lastId = (db.get('SELECT MAX(id) AS id FROM test_messages WHERE test_chat_id = ?', chat.id).id) || 0;
  const r = await agent.runTurn(db, provider, thread(db, chat.id), { text, now, onStep, fetch });
  const fresh = getChat(db, chat.id);
  return {
    reply: r.reply, ok: r.ok, status: r.status, rounds: r.rounds, usage: r.usage,
    messages: view(db, fresh).messages.filter((m) => m.id > lastId),
  };
}

function remove(db, id) {
  return db.tx(() => removeChats(db, [id]));
}

function removeAll(db) {
  return db.tx(() => removeChats(db, db.all('SELECT id FROM test_chats').map((r) => r.id)));
}

// Deletes test chats with nothing new for a day.
function prune(db, nowMs) {
  return db.tx(() => removeChats(db, db.all('SELECT id FROM test_chats WHERE last_at < ?', iso(nowMs - KEEP_MS)).map((r) => r.id)));
}

module.exports = Object.freeze({
  KEEP_MS, MAX_PER_USER, SENDS_PER_HOUR, start, getChat, list, view, send, remove, removeAll, prune, withinLimit, thread,
});
