'use strict';
// SQLite driver for Node.js 22.5 or newer (built-in node:sqlite, nothing to compile).
// Used by the tests and by anyone who runs the app on their own machine.
// Pass ':memory:' for a throwaway database.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

function nodeDriver(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(file === ':memory:' ? 'PRAGMA foreign_keys = ON;' : 'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  let depth = 0; // nestable transactions through savepoints
  return {
    all: (sql, p) => db.prepare(sql).all(...p),
    get: (sql, p) => db.prepare(sql).get(...p),
    run: (sql, p) => {
      const r = db.prepare(sql).run(...p);
      return { lastInsertRowid: Number(r.lastInsertRowid), changes: Number(r.changes) };
    },
    exec: (sql) => db.exec(sql),
    transaction(fn) {
      const sp = 'sp' + depth;
      db.exec(depth === 0 ? 'BEGIN' : 'SAVEPOINT ' + sp);
      depth++;
      try {
        const r = fn();
        depth--;
        db.exec(depth === 0 ? 'COMMIT' : 'RELEASE ' + sp);
        return r;
      } catch (e) {
        depth--;
        db.exec(depth === 0 ? 'ROLLBACK' : 'ROLLBACK TO ' + sp);
        throw e;
      }
    },
    close: () => db.close(),
  };
}

module.exports = { nodeDriver };
