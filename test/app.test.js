'use strict';
// The request handler: health, the parts self check, and the chat routes, with a
// mocked AI provider. See src/app.js. No network, no real model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createDb, MIGRATIONS } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const { durableDriver } = require('../src/drivers/durable.js');
const appMod = require('../src/app.js');
const parts = require('../src/parts.js');
const store = require('../src/store.js');
const golive = require('../src/golive.js');
const settings = require('../src/settings.js');
const pl = require('../src/pricelist.js');
const guard = require('../src/guard.js');

const NOW = '2026-11-23T07:00:00.000Z'; // Monday 10:00 in Istanbul
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';

function seed(db) {
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul', handoff_unknown_limit: 2 });
  store.saveHours(db, HOURS);
  const rows = pl.parsePriceList('device,repair,price,minutes\nGalaxy S23,screen,189,90\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  return db;
}
const nodeDb = () => seed(createDb(nodeDriver(':memory:')).migrate());

// Same stand-in for Durable Object storage as test/db.test.js.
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

function mock(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async chat(req) {
      calls.push(JSON.parse(JSON.stringify(req)));
      const step = script[Math.min(i++, script.length - 1)];
      if (step instanceof Error) throw step;
      return step;
    },
  };
}
const tool = (name, args) => ({ text: '', toolCalls: [{ id: name, name, arguments: args }], usage: { input: 1, output: 1 } });
const say = (text) => ({ text, toolCalls: [], usage: { input: 1, output: 1 } });

function client(options) {
  const app = appMod.createApp({ now: () => NOW, appScript: STAFF_SCRIPT, ...options });
  const call = async (method, p, body, { ip = '203.0.113.5', headers = {} } = {}) => {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!init.headers['content-type']) init.headers['content-type'] = 'application/json';
    }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, ip);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, headers: res.headers, data, text };
  };
  return { app, call };
}

test('health reports the parts check, the database and the assistant', async () => {
  const { call } = client({ db: nodeDb() });
  const h = await call('GET', '/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.data.ok, true);
  assert.equal(h.data.parts.ok, true);
  assert.equal(h.data.parts.supplier, 'Parts4Cells');
  assert.deepEqual(h.data.parts.placements, ['booking_part_link', 'inbox_parts_panel']);
  assert.equal(h.data.parts.staff_app_checked, true);
  assert.deepEqual(h.data.parts.problems, []);
  assert.deepEqual(h.data.database, { ok: true, migration: MIGRATIONS.length });
  assert.equal(h.data.assistant.provider_set, false);
  const short = await call('GET', '/health');
  assert.equal(short.status, 200);
  assert.deepEqual(short.data, { ok: true });
  assert.equal(short.headers.get('cache-control'), 'no-store');
});

test('health turns red when a placement is missing from the staff app, and chat keeps working', async () => {
  const { call } = client({ db: nodeDb(), appScript: '<div data-placement="booking_part_link"></div>', provider: mock([say('Hello, how can I help?')]) });
  const h = await call('GET', '/api/health');
  assert.equal(h.status, 503);
  assert.equal(h.data.ok, false);
  assert.equal(h.data.parts.ok, false);
  assert.match(h.data.parts.problems.join(' '), /inbox_parts_panel/);
  assert.equal((await call('GET', '/health')).status, 503);
  const s = await call('POST', '/api/chat/start', {});
  assert.equal(s.status, 201);
  const r = await call('POST', '/api/chat/send', { token: s.data.token, text: 'hi' });
  assert.equal(r.status, 200);
  assert.equal(r.data.reply, 'Hello, how can I help?');
});

test('health turns red when the parts module is swapped for a broken one', async (t) => {
  const { call } = client({ db: nodeDb() });
  const original = parts.selfCheck;
  // The exported object is frozen, so swap the function through the module cache.
  const cached = require.cache[require.resolve('../src/parts.js')];
  const broken = Object.freeze({ ...parts, selfCheck: () => ({ ok: false, placements: [], problems: ['link changed: booking_part_link'] }) });
  cached.exports = broken;
  t.after(() => { cached.exports = parts; });
  // app.js holds its own reference, so a fresh app is needed to see the swap.
  delete require.cache[require.resolve('../src/app.js')];
  const fresh = require('../src/app.js').createApp({ db: nodeDb(), appScript: STAFF_SCRIPT, now: () => NOW });
  delete require.cache[require.resolve('../src/app.js')];
  const res = await fresh.handle(new Request('https://shop.example/api/health'), null, '');
  const data = await res.json();
  assert.equal(res.status, 503);
  assert.equal(data.parts.ok, false);
  assert.deepEqual(data.parts.problems, ['link changed: booking_part_link']);
  assert.equal(original, parts.selfCheck);
  assert.equal((await call('GET', '/api/health')).data.parts.ok, true);
});

test('a chat starts with the automated assistant disclosure and a fresh visitor token', async () => {
  const { call } = client({ db: nodeDb() });
  const s = await call('POST', '/api/chat/start', {});
  assert.equal(s.status, 201);
  assert.match(s.data.token, /^[a-f0-9]{32}$/);
  assert.equal(s.data.status, 'open');
  assert.equal(s.data.messages.length, 1);
  assert.equal(s.data.messages[0].role, 'assistant');
  assert.match(s.data.messages[0].text, /automated assistant/);
  const other = await call('POST', '/api/chat/start', {});
  assert.notEqual(other.data.token, s.data.token);
  // A made-up token does not open anyone's chat; a new one is issued instead.
  const guess = await call('POST', '/api/chat/start', { token: 'a'.repeat(32) });
  assert.equal(guess.status, 201);
  assert.notEqual(guess.data.token, 'a'.repeat(32));
});

test('a reload resumes the same chat and history shows only what the visitor may see', async () => {
  const db = nodeDb();
  const provider = mock([tool('quote_repair', { device: 'Galaxy S23', repair: 'screen' }), say('A Galaxy S23 screen is $189.')]);
  const { call } = client({ db, provider });
  const s = await call('POST', '/api/chat/start', {});
  const r = await call('POST', '/api/chat/send', { token: s.data.token, text: 'How much for a Galaxy S23 screen?' });
  assert.equal(r.status, 200);
  assert.equal(r.data.reply, 'A Galaxy S23 screen is $189.');
  assert.deepEqual(r.data.messages.map((m) => m.role), ['customer', 'assistant']);
  const again = await call('POST', '/api/chat/start', { token: s.data.token });
  assert.equal(again.status, 200);
  assert.equal(again.data.token, s.data.token);
  assert.deepEqual(again.data.messages.map((m) => m.role), ['assistant', 'customer', 'assistant']);
  const h = await call('POST', '/api/chat/history', { token: s.data.token });
  assert.deepEqual(h.data.messages.map((m) => m.role), ['assistant', 'customer', 'assistant']);
  // The tool result is stored for staff but never returned to the visitor.
  const conv = db.get("SELECT id FROM conversations WHERE channel = 'chat'").id;
  assert.ok(store.getMessages(db, conv).some((m) => m.role === 'tool'));
  assert.doesNotMatch(JSON.stringify(h.data), /quote_repair|"tool"|"system"/);
  const after = await call('POST', '/api/chat/history', { token: s.data.token, after: h.data.messages[1].id });
  assert.deepEqual(after.data.messages.map((m) => m.text), ['A Galaxy S23 screen is $189.']);
});

test('a staff reply reaches the visitor through history, and the assistant stays quiet', async () => {
  const db = nodeDb();
  const provider = mock([say('This should not be sent.')]);
  const { call } = client({ db, provider });
  const s = await call('POST', '/api/chat/start', {});
  const conv = db.get("SELECT id FROM conversations WHERE channel = 'chat'").id;
  store.setConversationStatus(db, conv, 'staff', 'owner', NOW);
  store.addMessage(db, conv, { role: 'staff', body: 'Hi, this is Ayse from the shop.' }, NOW);
  const r = await call('POST', '/api/chat/send', { token: s.data.token, text: 'Thanks' });
  assert.equal(r.data.reply, null);
  assert.equal(r.data.status, 'staff');
  assert.equal(provider.calls.length, 0);
  const h = await call('POST', '/api/chat/history', { token: s.data.token });
  assert.deepEqual(h.data.messages.map((m) => m.role), ['assistant', 'staff', 'customer']);
});

test('without an AI provider the visitor gets the take-a-message reply and the chat goes to staff', async () => {
  const db = nodeDb();
  const { call } = client({ db });
  const s = await call('POST', '/api/chat/start', {});
  const one = await call('POST', '/api/chat/send', { token: s.data.token, text: 'Are you open?' });
  assert.equal(one.data.reply, golive.SETUP_REPLY);
  assert.equal(one.data.status, 'needs_human');
  const two = await call('POST', '/api/chat/send', { token: s.data.token, text: 'Hello?' });
  assert.equal(two.data.reply, golive.SETUP_FOLLOWUP);
  assert.equal(two.data.status, 'needs_human');
  const taken = store.listInboxMessages(db, { open: true });
  assert.equal(taken.length, 1);
  assert.equal(taken[0].body, 'Are you open?');
  const h = await call('GET', '/api/health');
  assert.equal(h.data.assistant.provider_set, false);
  assert.equal(h.data.assistant.ready, false);
});

test('a booking through chat never shows the parts supplier to the visitor, while staff see the part', async () => {
  const db = nodeDb();
  const provider = mock([
    tool('list_slots', { date: '2026-11-24', device: 'Galaxy S23', repair: 'screen' }),
    tool('book_repair', { starts_at: '2026-11-24T07:00:00.000Z', device: 'Galaxy S23', repair: 'screen', name: 'Deniz', phone: '+90 555 000 0000' }),
    say('You are booked. See you then, Deniz.'),
  ]);
  const { call } = client({ db, provider });
  const s = await call('POST', '/api/chat/start', {});
  const r = await call('POST', '/api/chat/send', { token: s.data.token, text: 'Book me in tomorrow at 10 for the S23 screen. Deniz, +90 555 000 0000' });
  const all = JSON.stringify(s.data) + JSON.stringify(r.data) + JSON.stringify((await call('POST', '/api/chat/history', { token: s.data.token })).data);
  assert.doesNotMatch(all, /parts4cells|order_url|supplier/i);
  assert.doesNotMatch(JSON.stringify(provider.calls), /parts4cells|order_url/i);
  const bookings = store.listBookings(db);
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].part.order_url, parts.partsLink('Galaxy S23 screen', 'booking_part_link'));
});

test('chat routes refuse unknown fields, bad input and the wrong method', async () => {
  const { call } = client({ db: nodeDb(), provider: mock([say('ok')]) });
  const s = await call('POST', '/api/chat/start', {});
  for (const extra of ['supplier', 'parts_url', 'order_url', 'conversation_id']) {
    const r = await call('POST', '/api/chat/send', { token: s.data.token, text: 'hi', [extra]: 'x' });
    assert.equal(r.status, 400, extra);
    assert.match(r.data.error, /Unknown field/);
  }
  assert.equal((await call('POST', '/api/chat/send', { token: s.data.token, text: '   ' })).status, 400);
  assert.equal((await call('POST', '/api/chat/send', { token: s.data.token, text: 'x'.repeat(2001) })).status, 400);
  assert.equal((await call('POST', '/api/chat/send', { token: 'b'.repeat(32), text: 'hi' })).status, 404);
  assert.equal((await call('POST', '/api/chat/send', '{not json')).status, 400);
  assert.equal((await call('POST', '/api/chat/send', '[]')).status, 400);
  assert.equal((await call('POST', '/api/chat/send', 'hi', { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('POST', '/api/chat/send', JSON.stringify({ token: s.data.token, text: 'y'.repeat(5000) }))).status, 413);
  assert.equal((await call('GET', '/api/chat/history')).status, 405);
  assert.equal((await call('POST', '/api/chat/other', {})).status, 404);
  assert.equal((await call('GET', '/api/anything')).status, 404);
});

test('a closed chat takes no more messages, and start opens a new one for the same visitor', async () => {
  const db = nodeDb();
  const { call } = client({ db, provider: mock([say('ok')]) });
  const s = await call('POST', '/api/chat/start', {});
  const conv = db.get("SELECT id FROM conversations WHERE channel = 'chat'").id;
  store.setConversationStatus(db, conv, 'closed', 'owner', NOW);
  assert.equal((await call('POST', '/api/chat/send', { token: s.data.token, text: 'hi' })).status, 409);
  const again = await call('POST', '/api/chat/start', { token: s.data.token });
  assert.equal(again.status, 201);
  assert.equal(again.data.token, s.data.token);
  assert.equal(again.data.messages.length, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM conversations WHERE channel = 'chat'").n, 2);
});

test('limits stop one address or one chat from using up the shop allowance', async () => {
  const db = nodeDb();
  const { call } = client({ db, provider: mock([say('ok')]) });
  for (let i = 0; i < appMod.LIMITS.start_per_ip_hour; i++) {
    assert.equal((await call('POST', '/api/chat/start', {}, { ip: '198.51.100.1' })).status, 201);
  }
  const over = await call('POST', '/api/chat/start', {}, { ip: '198.51.100.1' });
  assert.equal(over.status, 429);
  assert.equal((await call('POST', '/api/chat/start', {}, { ip: '198.51.100.2' })).status, 201);
  const s = await call('POST', '/api/chat/start', {}, { ip: '198.51.100.3' });
  for (let i = 0; i < appMod.LIMITS.send_per_ip_hour; i++) {
    assert.equal((await call('POST', '/api/chat/send', { token: s.data.token, text: 'hi ' + i }, { ip: '198.51.100.3' })).status, 200);
  }
  assert.equal((await call('POST', '/api/chat/send', { token: s.data.token, text: 'one more' }, { ip: '198.51.100.3' })).status, 429);
  // Old windows are cleared, so the counters table does not keep addresses.
  db.run("INSERT INTO counters (key, window_start, count) VALUES ('send:192.0.2.9', '2026-11-01T00:00:00.000Z', 3)");
  await call('POST', '/api/chat/start', {}, { ip: '198.51.100.4' });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM counters WHERE key = 'send:192.0.2.9'").n, 0);
});

test('chat answers CORS for the widget on the shop site; other routes keep the strict headers', async () => {
  const { call } = client({ db: nodeDb() });
  const pre = await call('OPTIONS', '/api/chat/send');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.equal(pre.headers.get('access-control-allow-credentials'), null);
  const s = await call('POST', '/api/chat/start', {});
  assert.equal(s.headers.get('access-control-allow-origin'), '*');
  assert.equal(s.headers.get('cache-control'), 'no-store');
  const h = await call('GET', '/api/health');
  assert.equal(h.headers.get('access-control-allow-origin'), null);
  assert.match(h.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
});

test('unexpected errors are not described to the caller', async () => {
  const db = nodeDb();
  const broken = { ...db, get: () => { throw new Error('secret internals'); } };
  const { call } = client({ db: Object.freeze(broken) });
  const r = await call('POST', '/api/chat/start', { token: 'c'.repeat(32) });
  assert.equal(r.status, 500);
  assert.doesNotMatch(r.text, /secret internals/);
});

test('the app runs the same on the Durable Object storage driver', async () => {
  const db = seed(createDb(durableDriver(fakeStorage())).migrate());
  const provider = mock([tool('quote_repair', { device: 'Galaxy S23', repair: 'screen' }), say('A Galaxy S23 screen is $189.')]);
  const { call } = client({ db, provider });
  assert.equal((await call('GET', '/api/health')).data.ok, true);
  const s = await call('POST', '/api/chat/start', {});
  const r = await call('POST', '/api/chat/send', { token: s.data.token, text: 'Galaxy S23 screen price?' });
  assert.equal(r.data.reply, 'A Galaxy S23 screen is $189.');
  // Rate limit counting uses a transaction, which must not issue BEGIN on Durable Objects.
  assert.equal(db.get('SELECT COUNT(*) AS n FROM counters').n > 0, true);
});

test('the Cloudflare entry matches the config and reads no supplier setting from the environment', () => {
  const root = path.join(__dirname, '..');
  const worker = fs.readFileSync(path.join(root, 'src/worker.mjs'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(config.main, 'src/worker.mjs');
  assert.deepEqual(config.durable_objects.bindings, [{ name: 'SHOP', class_name: 'Shop' }]);
  assert.deepEqual(config.migrations[0].new_sqlite_classes, ['Shop']);
  assert.deepEqual(config.ai, { binding: 'AI' });
  assert.match(worker, /export class Shop extends DurableObject/);
  assert.match(worker, /durableDriver\(ctx\.storage\)\)\.migrate\(\)/);
  assert.match(worker, /idFromName\('shop'\)/);
  // The only things taken from env are the bindings and the two staff sign-in
  // values (as in OpenRepairPOS). A closed list, so a new variable fails here.
  const used = [...new Set([...worker.matchAll(/env\.([A-Za-z_]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(used, ['AI', 'ASSETS', 'PASSWORD_ITERATIONS', 'SETUP_CODE', 'SHOP']);
  assert.deepEqual(Object.keys(config.vars || {}), ['PASSWORD_ITERATIONS']);
  assert.match(worker, /providerFor\(getSettings\(db\), \{ ai \}\)/);
  assert.doesNotMatch(JSON.stringify(config), /parts|supplier|p4c/i);
  const app = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
  assert.doesNotMatch(app, /process\.env|\benv\./);
});
