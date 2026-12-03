'use strict';
// SQLite driver for Cloudflare: the shop's Durable Object and its built-in SQLite.
// Its API is synchronous, so every other file is the same on Node and on Cloudflare.
function durableDriver(storage) {
  const sql = storage.sql;
  let depth = 0;
  return {
    all: (q, p) => sql.exec(q, ...p).toArray(),
    get: (q, p) => sql.exec(q, ...p).toArray()[0],
    run(q, p) {
      const c = sql.exec(q, ...p);
      c.toArray(); // drain the cursor so the statement completes
      const id = sql.exec('SELECT last_insert_rowid() AS id').toArray()[0].id;
      return { lastInsertRowid: Number(id), changes: c.rowsWritten };
    },
    exec: (q) => { sql.exec(q).toArray(); },
    // Durable Objects do not allow BEGIN or SAVEPOINT. transactionSync wraps the
    // outermost call, and an error inside rolls all of it back.
    transaction(fn) {
      if (depth > 0) return fn();
      depth++;
      try { return storage.transactionSync(fn); } finally { depth--; }
    },
  };
}

module.exports = { durableDriver };
