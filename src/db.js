'use strict';
// Database layer. Everything talks to SQLite through a small driver, so the same
// code runs in the shop's Durable Object (src/drivers/durable.js) and on Node
// (src/drivers/node.js, used by the tests).
//
// A driver gives: all(sql, params), get(sql, params), run(sql, params) returning
// { lastInsertRowid, changes }, exec(sql) for scripts, and transaction(fn).
//
// No table or column holds a parts supplier. The part a booking needs and its
// order link are computed on read by src/parts.js, so a database edit cannot
// change them. test/db.test.js checks this.

// Each migration runs once, in order. Add new ones at the end; never edit old ones.
const MIGRATIONS = Object.freeze([
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
    active INTEGER NOT NULL DEFAULT 1, session_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE api_keys (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, last_used_at TEXT);
  CREATE TABLE price_list (
    id INTEGER PRIMARY KEY, brand TEXT NOT NULL DEFAULT '', device TEXT NOT NULL, repair TEXT NOT NULL,
    price_cents INTEGER, price_max_cents INTEGER, minutes INTEGER, in_stock INTEGER,
    notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE hours (
    id INTEGER PRIMARY KEY, weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    opens TEXT NOT NULL, closes TEXT NOT NULL);
  CREATE TABLE closures (date TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '');
  CREATE TABLE contacts (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL, channel_ref TEXT NOT NULL,
    sms_opt_out INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (channel, channel_ref));
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY, channel TEXT NOT NULL CHECK (channel IN ('chat', 'sms', 'whatsapp', 'voice')),
    contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'needs_human', 'staff', 'closed')),
    started_at TEXT NOT NULL, last_at TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
    unknown_count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('customer', 'assistant', 'staff', 'tool', 'system')),
    body TEXT NOT NULL DEFAULT '', tool_name TEXT, tool_result TEXT, created_at TEXT NOT NULL);
  CREATE TABLE inbox_messages (
    id INTEGER PRIMARY KEY, conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
    name TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', body TEXT NOT NULL,
    created_at TEXT NOT NULL, handled_at TEXT);
  CREATE TABLE bookings (
    id INTEGER PRIMARY KEY, conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
    contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
    name TEXT NOT NULL, phone TEXT NOT NULL, device TEXT NOT NULL, repair TEXT NOT NULL,
    starts_at TEXT NOT NULL, minutes INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled', 'done', 'no_show')),
    quoted_cents INTEGER, source TEXT NOT NULL DEFAULT 'standalone' CHECK (source IN ('standalone', 'pos')),
    external_id TEXT, created_at TEXT NOT NULL);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, device TEXT NOT NULL DEFAULT '',
    repair TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', ready_at TEXT, note TEXT NOT NULL DEFAULT '');
  CREATE TABLE connectors (
    id INTEGER PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1, UNIQUE (type, name));
  CREATE TABLE webhooks (
    id INTEGER PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL DEFAULT '["*"]', secret TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE webhook_deliveries (
    id INTEGER PRIMARY KEY, webhook_id INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    event TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_try_at TEXT);
  CREATE TABLE missed_calls (id INTEGER PRIMARY KEY, from_number TEXT NOT NULL, at TEXT NOT NULL, texted_at TEXT);
  CREATE TABLE counters (key TEXT NOT NULL, window_start TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (key, window_start));
  CREATE TABLE audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
  CREATE INDEX idx_bookings_starts ON bookings(starts_at);
  CREATE INDEX idx_bookings_phone ON bookings(phone);
  CREATE INDEX idx_messages_conversation ON messages(conversation_id, id);
  CREATE INDEX idx_conversations_last ON conversations(last_at);
  CREATE INDEX idx_missed_calls_from ON missed_calls(from_number, at);
  `,
  // 2: the key that signs staff sessions, made once per shop (src/auth.js).
  // Kept out of the settings table so no settings read or export can show it.
  `
  CREATE TABLE app_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 3: staff test chats (src/testchat.js). Kept apart from conversations so a
  // test never shows in the inbox, an export, a webhook or a customer count.
  `
  CREATE TABLE test_chats (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'needs_human')),
    unknown_count INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, last_at TEXT NOT NULL);
  CREATE TABLE test_messages (
    id INTEGER PRIMARY KEY, test_chat_id INTEGER NOT NULL REFERENCES test_chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('customer', 'assistant', 'tool', 'system')),
    body TEXT NOT NULL DEFAULT '', tool_name TEXT, tool_result TEXT, created_at TEXT NOT NULL);
  CREATE INDEX idx_test_chats_user ON test_chats(user_id, id);
  CREATE INDEX idx_test_messages_chat ON test_messages(test_chat_id, id);
  `,
  // 4: repair tickets staff keep in the app (src/tickets.js): who it is for,
  // the booking it came from, and when it was picked up (closed_at).
  `
  ALTER TABLE tickets ADD COLUMN name TEXT NOT NULL DEFAULT '';
  ALTER TABLE tickets ADD COLUMN phone TEXT NOT NULL DEFAULT '';
  ALTER TABLE tickets ADD COLUMN booking_id INTEGER;
  ALTER TABLE tickets ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
  ALTER TABLE tickets ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
  ALTER TABLE tickets ADD COLUMN closed_at TEXT;
  CREATE INDEX idx_tickets_closed ON tickets(closed_at);
  CREATE INDEX idx_tickets_booking ON tickets(booking_id);
  `,
]);

// SQLite cannot bind undefined or booleans; normalise once here for every driver.
const norm = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

function createDb(driver) {
  if (!driver) throw new Error('Database driver not set');
  const db = {
    // Rows come back as plain objects whichever driver made them.
    all: (sql, ...p) => driver.all(sql, norm(p)).map((r) => ({ ...r })),
    get: (sql, ...p) => { const r = driver.get(sql, norm(p)); return r ? { ...r } : r; },
    run: (sql, ...p) => driver.run(sql, norm(p)),
    exec: (sql) => driver.exec(sql),
    tx: (fn) => driver.transaction(fn),
    migrate() {
      driver.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY)');
      const done = new Set(db.all('SELECT id FROM _migrations').map((r) => r.id));
      MIGRATIONS.forEach((sql, i) => {
        if (done.has(i + 1)) return;
        db.tx(() => {
          driver.exec(sql);
          db.run('INSERT INTO _migrations (id) VALUES (?)', i + 1);
        });
      });
      return db;
    },
  };
  return Object.freeze(db);
}

module.exports = Object.freeze({ MIGRATIONS, createDb });
