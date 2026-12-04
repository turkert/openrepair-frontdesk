'use strict';
// The chat widget (public/widget.js): the chat client against the real request
// handler with a mocked AI provider, plus checks on the script itself.
// No network, no real model, no browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const widget = require('../public/widget.js');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const { createApp } = require('../src/app.js');
const settings = require('../src/settings.js');
const store = require('../src/store.js');
const pl = require('../src/pricelist.js');

const BASE = 'https://shop.example.workers.dev';
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'widget.js'), 'utf8');
const NOW = '2026-11-23T07:00:00.000Z';

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m };
}

// A provider that always answers in plain words, with no tool calls.
const plainProvider = (text) => ({ async chat() { return { text, toolCalls: [], usage: { input: 1, output: 1 } }; } });

function setup(provider = plainProvider('We are open until 18:00 today.')) {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul' });
  store.saveHours(db, [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' })));
  const rows = pl.parsePriceList('device,repair,price,minutes\nGalaxy S23,screen,189,90\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  const app = createApp({ db, provider, now: () => NOW });
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return app.handle(new Request(url, init), null, '203.0.113.7');
  };
  return { db, app, fetch, calls };
}

test('start creates a chat, keeps the token and shows the opening line', async () => {
  const { fetch } = setup();
  const storage = memoryStorage();
  const c = widget.createClient({ base: BASE, fetch, storage });
  assert.deepEqual(await c.start(), {});
  assert.match(c.state.token, /^[a-f0-9]{32}$/);
  assert.equal(storage.getItem(widget.TOKEN_KEY), c.state.token);
  assert.equal(c.state.status, 'open');
  assert.equal(c.state.messages.length, 1);
  assert.equal(c.state.messages[0].role, 'assistant');
});

test('send adds the customer message and the reply once each', async () => {
  const { fetch } = setup();
  const c = widget.createClient({ base: BASE, fetch, storage: memoryStorage() });
  await c.start();
  assert.deepEqual(await c.send('  Are you open today?  '), {});
  const roles = c.state.messages.map((m) => m.role);
  assert.deepEqual(roles, ['assistant', 'customer', 'assistant']);
  assert.equal(c.state.messages[1].text, 'Are you open today?');
  assert.equal(c.state.lastId, c.state.messages[2].id);
  await c.poll();
  assert.equal(c.state.messages.length, 3, 'poll must not duplicate messages');
});

test('a reload resumes the same chat from the stored token', async () => {
  const { fetch } = setup();
  const storage = memoryStorage();
  const a = widget.createClient({ base: BASE, fetch, storage });
  await a.start();
  await a.send('Hello');
  const b = widget.createClient({ base: BASE, fetch, storage });
  await b.start();
  assert.equal(b.state.token, a.state.token);
  assert.deepEqual(b.state.messages.map((m) => m.id), a.state.messages.map((m) => m.id));
});

test('send starts a chat first when there is none', async () => {
  const { fetch, calls } = setup();
  const c = widget.createClient({ base: BASE, fetch, storage: memoryStorage() });
  assert.deepEqual(await c.send('Hi'), {});
  assert.deepEqual(calls.map((x) => new URL(x.url).pathname), ['/api/chat/start', '/api/chat/send']);
});

test('a closed chat starts again once and the message still goes through', async () => {
  const { fetch, db } = setup();
  const c = widget.createClient({ base: BASE, fetch, storage: memoryStorage() });
  await c.start();
  const first = c.state.token;
  const conv = db.get("SELECT id FROM conversations ORDER BY id DESC LIMIT 1");
  store.setConversationStatus(db, conv.id, 'closed', 'staff', NOW);
  assert.deepEqual(await c.send('Is my phone ready?'), {});
  assert.notEqual(c.state.token, first);
  assert.equal(c.state.messages.filter((m) => m.role === 'customer').length, 1);
});

test('poll picks up a staff reply after a handoff', async () => {
  const { fetch, db } = setup();
  const c = widget.createClient({ base: BASE, fetch, storage: memoryStorage() });
  await c.start();
  await c.send('I want to talk to a person');
  const conv = db.get("SELECT id, status FROM conversations ORDER BY id DESC LIMIT 1");
  assert.equal(conv.status, 'needs_human');
  assert.equal(c.waiting(), true);
  store.addMessage(db, conv.id, { role: 'staff', body: 'Hi, this is Ayse from the shop.' }, NOW);
  await c.poll();
  const last = c.state.messages[c.state.messages.length - 1];
  assert.equal(last.role, 'staff');
  assert.equal(last.text, 'Hi, this is Ayse from the shop.');
});

test('errors come back as plain words and leave the state alone', async () => {
  const { fetch } = setup();
  const c = widget.createClient({ base: BASE, fetch, storage: memoryStorage() });
  await c.start();
  const before = c.state.messages.length;
  const r = await c.send('x'.repeat(2001));
  assert.match(r.error, /too long/);
  assert.equal(c.state.messages.length, before);
  assert.match((await c.send('   ')).error, /Type a message/);
  const offline = widget.createClient({ base: BASE, fetch: async () => { throw new TypeError('offline'); }, storage: memoryStorage() });
  assert.match((await offline.start()).error, /Could not reach the shop/);
});

test('a blocked or broken browser storage does not stop the chat', async () => {
  const { fetch } = setup();
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const c = widget.createClient({ base: BASE, fetch, storage: throwing });
  assert.deepEqual(await c.start(), {});
  const bad = memoryStorage();
  bad.setItem(widget.TOKEN_KEY, '<script>');
  const d = widget.createClient({ base: BASE, fetch, storage: bad });
  assert.equal(d.state.token, null, 'a malformed stored token is ignored');
});

test('every call goes to the shop app only, as JSON, with no cookies', async () => {
  const { fetch, calls } = setup();
  const c = widget.createClient({ base: BASE + '/', fetch, storage: memoryStorage() });
  await c.start(); await c.send('Hi'); await c.poll();
  assert.equal(calls.length, 3);
  // poll asks only for messages after the last one it has
  assert.deepEqual(JSON.parse(calls[2].init.body), { token: c.state.token, after: c.state.lastId });
  for (const { url, init } of calls) {
    assert.equal(new URL(url).origin, BASE);
    assert.ok(Object.values(widget.PATHS).includes(new URL(url).pathname));
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers['Content-Type'], 'application/json');
  }
});

test('messages from unknown roles are never shown', async () => {
  const fetch = async () => new Response(JSON.stringify({
    token: 'a'.repeat(32), status: 'open',
    messages: [{ id: 1, role: 'tool', text: 'secret' }, { id: 2, role: 'system', text: 'x' }, { id: 3, role: 'assistant', text: 'Hello' }],
  }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  const c = widget.createClient({ base: BASE, fetch, storage: memoryStorage() });
  await c.start();
  assert.deepEqual(c.state.messages.map((m) => m.role), ['assistant']);
});

test('only a plain hex colour is accepted', () => {
  assert.equal(widget.validColor('#0b6e4f'), '#0b6e4f');
  assert.equal(widget.validColor('#abc'), '#abc');
  assert.equal(widget.validColor('red;background:url(x)'), '#1f5fae');
  assert.equal(widget.validColor(undefined), '#1f5fae');
});

test('the script adds text as text and never as HTML', () => {
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'document.cookie']) {
    assert.ok(!SOURCE.includes(banned), 'widget.js must not use ' + banned);
  }
});

test('the script sends nothing anywhere else and names no supplier', () => {
  const urls = SOURCE.match(/https?:\/\/[^\s'"`)]+/g) || [];
  assert.deepEqual(urls.filter((u) => u !== 'https://YOUR-APP.workers.dev/widget.js'), [], 'no hard-coded addresses');
  assert.ok(!/sendBeacon|XMLHttpRequest|WebSocket|navigator\.(userAgent|language)|analytics|telemetry/i.test(SOURCE.replace(/no telemetry/gi, '')));
  // The customer side never mentions a parts supplier (see docs/PARTS.md).
  assert.ok(!/parts4cells/i.test(SOURCE));
  assert.ok(!/supplier/i.test(SOURCE.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//')).join('\n')));
});

test('the widget says it is an automated assistant and is built for screen readers and keyboards', () => {
  assert.match(widget.DISCLOSURE, /Automated assistant/);
  for (const needle of ["role: 'log'", "'aria-live': 'polite'", "'aria-expanded'", "'aria-controls'", "role: 'dialog'", "'aria-labelledby'", "role: 'status'", "for: 'orfd-input'", "'Escape'", 'focus-visible', 'prefers-reduced-motion', 'prefers-color-scheme', 'attachShadow']) {
    assert.ok(SOURCE.includes(needle), 'widget.js should include ' + needle);
  }
  assert.ok(!SOURCE.includes(String.fromCharCode(0x2013)) && !SOURCE.includes(String.fromCharCode(0x2014)), 'no en or em dashes in public text');
  // Plain ASCII, so it reads the same on a host page with any character set.
  assert.ok(!/[^\t\n\r -~]/.test(SOURCE), 'widget.js must be plain ASCII, use String.fromCharCode for other characters');
});

test('wrangler serves public/ through the Worker so the checks and headers apply', () => {
  const cfg = fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
  assert.match(cfg, /"assets":\s*\{[^}]*"directory":\s*"\.\/public"/);
  assert.match(cfg, /"binding":\s*"ASSETS"/);
  assert.match(cfg, /"run_worker_first":\s*true/);
});

test('the app serves widget.js through serveAsset with the security headers', async () => {
  const { app } = setup();
  const serveAsset = async (p) => (p === '/widget.js'
    ? new Response(SOURCE, { headers: { 'Content-Type': 'text/javascript' } })
    : new Response('Not found', { status: 404 }));
  const res = await app.handle(new Request(BASE + '/widget.js'), serveAsset, '203.0.113.7');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Content-Type'), 'text/javascript');
  assert.equal(await res.text(), SOURCE);
});
