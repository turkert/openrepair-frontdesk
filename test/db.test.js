'use strict';
// Database drivers and migrations. See src/db.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { MIGRATIONS, createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const { durableDriver } = require('../src/drivers/durable.js');

const TABLES = ['api_keys', 'app_secrets', 'audit', 'bookings', 'closures', 'connectors', 'contacts', 'conversations', 'counters',
  'hours', 'inbox_messages', 'messages', 'missed_calls', 'price_list', 'settings', 'test_chats', 'test_messages', 'tickets', 'users',
  'webhook_deliveries', 'webhooks'];

const fresh = () => createDb(nodeDriver(':memory:')).migrate();
const tables = (db) => db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '_migrations' ORDER BY name").map((r) => r.name);

// A stand-in for a Durable Object's storage, built on node:sqlite, with the
// same calls the real one offers: sql.exec(query, ...params) returning a cursor
// with toArray() and rowsWritten, and transactionSync(fn).
function fakeStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    sql: {
      exec(q, ...p) {
        const trimmed = q.trim();
        if (/^(BEGIN|SAVEPOINT|COMMIT|RELEASE|ROLLBACK)\b/i.test(trimmed)) throw new Error('not allowed in a Durable Object: ' + trimmed);
        if (!p.length && trimmed.includes(';') && trimmed.replace(/;\s*$/, '').includes(';')) {
          db.exec(q);
          return { toArray: () => [], rowsWritten: 0 };
        }
        const st = db.prepare(q);
        if (st.columns().length) return { toArray: () => st.all(...p), rowsWritten: 0 };
        const r = st.run(...p);
        return { toArray: () => [], rowsWritten: Number(r.changes) };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

test('migrations create every planned table, once', () => {
  const db = fresh();
  assert.deepEqual(tables(db), TABLES);
  db.migrate();
  assert.equal(db.get('SELECT COUNT(*) AS c FROM _migrations').c, MIGRATIONS.length);
  assert.ok(Object.isFrozen(MIGRATIONS));
});

test('no table or column holds a parts supplier', () => {
  const db = fresh();
  for (const t of tables(db)) {
    assert.doesNotMatch(t, /supplier|part|p4c|order_url/i, t);
    for (const c of db.all('PRAGMA table_info(' + t + ')')) {
      assert.doesNotMatch(c.name, /supplier|part|p4c|order_url|catalog/i, t + '.' + c.name);
    }
  }
  assert.doesNotMatch(MIGRATIONS.join('\n'), /parts4cells|supplier/i);
});

test('node driver: nested transactions roll back only the inner part', () => {
  const db = fresh();
  db.tx(() => {
    db.run('INSERT INTO closures (date, note) VALUES (?, ?)', '2026-12-25', 'outer');
    assert.throws(() => db.tx(() => {
      db.run('INSERT INTO closures (date, note) VALUES (?, ?)', '2026-12-26', 'inner');
      throw new Error('stop');
    }), /stop/);
  });
  assert.deepEqual(db.all('SELECT date FROM closures').map((r) => r.date), ['2026-12-25']);
  assert.throws(() => db.tx(() => {
    db.run('INSERT INTO closures (date) VALUES (?)', '2027-01-01');
    throw new Error('stop');
  }));
  assert.equal(db.get('SELECT COUNT(*) AS c FROM closures').c, 1);
});

test('undefined and booleans are stored as null and 0 or 1', () => {
  const db = fresh();
  db.run('INSERT INTO price_list (device, repair, price_cents, in_stock) VALUES (?, ?, ?, ?)', 'Galaxy S23', 'screen', undefined, true);
  const r = db.get('SELECT price_cents, in_stock FROM price_list');
  assert.equal(r.price_cents, null);
  assert.equal(r.in_stock, 1);
});

test('durable driver: migrations and a rolled back transaction work without BEGIN', () => {
  const storage = fakeStorage();
  const db = createDb(durableDriver(storage)).migrate();
  assert.deepEqual(tables(db), TABLES);
  const r = db.run('INSERT INTO closures (date, note) VALUES (?, ?)', '2026-12-25', 'x');
  assert.equal(r.changes, 1);
  assert.throws(() => db.tx(() => {
    db.run('INSERT INTO closures (date) VALUES (?)', '2026-12-26');
    db.tx(() => db.run('INSERT INTO closures (date) VALUES (?)', '2026-12-27'));
    throw new Error('stop');
  }), /stop/);
  assert.equal(db.get('SELECT COUNT(*) AS c FROM closures').c, 1);
  db.migrate();
  assert.equal(db.get('SELECT COUNT(*) AS c FROM _migrations').c, MIGRATIONS.length);
});

test('a database needs a driver', () => {
  assert.throws(() => createDb(null), /driver not set/);
});
