'use strict';
// The staff app (public/index.html, public/app.js, public/app.css): the two
// parts placement markers, the links it renders, what it may talk to, and how
// the self check and the worker use it. No browser needed: the render
// functions run in Node. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const parts = require('../src/parts.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const staffMod = require('../src/staff.js');
const ui = require('../public/app.js');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SCRIPT = read('public/app.js');
const HTML = read('public/index.html');
const CSS = read('public/app.css');
const NOW = Date.parse('2026-11-23T07:00:00.000Z');

const BOOKING = Object.freeze({
  id: 7, name: 'Ayse', phone: '+905551112233', device: 'Galaxy S23', repair: 'screen',
  starts_at: '2026-11-24T08:00:00.000Z', minutes: 90, status: 'booked',
});
const withPart = (b) => ({ ...b, part: parts.partFor(b) });

function serveFrom(dir) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  return async (p) => {
    const file = path.join(dir, path.normalize(p).replace(/^([/\\])+/, ''));
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response('Not found', { status: 404 });
    return new Response(fs.readFileSync(file), { headers: { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' } });
  };
}

test('the staff app script carries both placement markers and passes the parts self check', () => {
  for (const placement of parts.PLACEMENTS) assert.ok(SCRIPT.includes('data-placement="' + placement + '"'), placement);
  assert.equal(parts.selfCheck(SCRIPT).ok, true);
  for (const placement of parts.PLACEMENTS) {
    const cut = SCRIPT.split('data-placement="' + placement + '"').join('data-x="' + placement + '"');
    const r = parts.selfCheck(cut);
    assert.equal(r.ok, false);
    assert.deepEqual([...r.problems], ['placement missing from the staff app: ' + placement]);
  }
});

test('health is green with the real staff app script and red without a marker', async () => {
  const ok = appMod.createApp({ db: createDb(nodeDriver(':memory:')).migrate(), appScript: SCRIPT, now: () => NOW });
  const h = ok.health();
  assert.equal(h.parts.ok, true);
  assert.equal(h.parts.staff_app_checked, true);
  const broken = appMod.createApp({
    db: createDb(nodeDriver(':memory:')).migrate(),
    appScript: SCRIPT.replace('data-placement="inbox_parts_panel"', ''),
    now: () => NOW,
  });
  const res = await broken.handle(new Request('https://shop.example/api/health'), null, '203.0.113.9');
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.parts.ok, false);
  assert.deepEqual(body.parts.problems, ['placement missing from the staff app: inbox_parts_panel']);
});

test('a rendered booking shows its part with the order link from src/parts.js', () => {
  const b = withPart(BOOKING);
  const html = ui.renderBooking(b);
  assert.match(html, /data-placement="booking_part_link"/);
  const expected = parts.partsLink('Galaxy S23 screen', 'booking_part_link');
  assert.ok(html.includes('href="' + ui.esc(expected) + '"'), html);
  assert.match(html, /Part needed: Galaxy S23 screen/);
  assert.match(html, /Order at Parts4Cells/);
  assert.match(html, /rel="noopener"/);
  assert.match(html, /data-action="cancel-booking"/);
  assert.doesNotMatch(ui.renderBooking({ ...b, status: 'cancelled' }), /cancel-booking/);
});

test('every booking card in a rendered conversation has its part link', () => {
  const bookings = [withPart(BOOKING), withPart({ ...BOOKING, id: 8, device: 'Pixel 7', repair: 'battery' })];
  const html = ui.renderConversation({
    conversation: { id: 3, channel: 'chat', status: 'needs_human', started_at: BOOKING.starts_at, last_at: BOOKING.starts_at, contact: null },
    messages: [{ id: 1, role: 'customer', text: 'hi', at: BOOKING.starts_at }],
    bookings,
    inbox_messages: [],
  });
  assert.equal(html.split('data-placement="booking_part_link"').length - 1, 2);
  for (const b of bookings) assert.ok(html.includes(ui.esc(b.part.order_url)));
});

test('the parts panel renders the server links and a search box', () => {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { timezone: 'Europe/Istanbul' });
  db.run("INSERT INTO bookings (name, phone, device, repair, starts_at, minutes, created_at) VALUES ('A', '+1', 'Galaxy S23', 'screen', '2026-11-24T08:00:00.000Z', 90, '2026-11-23T07:00:00.000Z')");
  db.run("INSERT INTO bookings (name, phone, device, repair, starts_at, minutes, created_at) VALUES ('B', '+2', 'Galaxy S23', 'screen', '2026-11-25T08:00:00.000Z', 90, '2026-11-23T07:00:00.000Z')");
  const panel = staffMod.partsPanel(db, NOW);
  const html = ui.renderPartsPanel(panel);
  assert.match(html, /data-placement="inbox_parts_panel"/);
  assert.ok(html.includes('href="' + ui.esc(parts.partsLink('Galaxy S23 screen', 'inbox_parts_panel')) + '"'));
  assert.match(html, /2 booked/);
  assert.match(html, /data-form="parts-search"/);
  assert.match(html, /built-in parts supplier/);
  const empty = ui.renderPartsPanel({ placement: 'inbox_parts_panel', supplier: 'Parts4Cells', parts: [] });
  assert.match(empty, /data-placement="inbox_parts_panel"/);
  assert.match(empty, /No booked repairs/);
});

test('only https links from the server are rendered; text is escaped', () => {
  assert.equal(ui.safeLink('javascript:alert(1)'), '');
  assert.equal(ui.safeLink('http://example.com/'), '');
  assert.equal(ui.safeLink(''), '');
  const evil = { ...BOOKING, name: '<img src=x onerror=alert(1)>', part: { query: '"><script>', supplier: 'X', order_url: 'javascript:alert(1)' } };
  const html = ui.renderBooking(evil);
  assert.doesNotMatch(html, /<img|<script|javascript:/);
  assert.doesNotMatch(html, /class="order"/);
  const msg = ui.renderMessage({ role: 'customer', text: '<b>hi</b>', at: '' });
  assert.match(msg, /&lt;b&gt;hi&lt;\/b&gt;/);
  const tool = ui.renderMessage({ role: 'tool', tool_name: 'quote_repair', tool_result: '{"price":"<x>"}', text: '' });
  assert.match(tool, /<details>/);
  assert.match(tool, /&lt;x&gt;/);
  assert.match(ui.renderMessage({ role: 'weird', text: 'x' }), /class="msg system"/);
  const list = ui.renderConversationList([{ id: 1, status: 'open', last_at: '', open_messages: 0, contact: { name: '<i>' }, last_message: null }], 1);
  assert.match(list, /&lt;i&gt;/);
  assert.match(list, /aria-current="true"/);
});

test('the staff app talks only to its own /api/staff/ and /api/health routes', () => {
  const urls = [...SCRIPT.matchAll(/['"`](\/api\/[^'"`?]*)/g)].map((m) => m[1]);
  assert.ok(urls.length > 0);
  // The two Twilio addresses are shown on the Settings page for the shop to
  // copy into Twilio; the staff app never calls them (see the fetch check).
  const shown = ['/api/twilio/voice', '/api/twilio/sms'];
  for (const u of urls) assert.ok(u.startsWith('/api/staff') || u === '/api/health' || shown.includes(u), u);
  const fetches = [...SCRIPT.matchAll(/fetch\(([^,)]+)/g)].map((m) => m[1].trim());
  assert.deepEqual(fetches.sort(), ["'/api/health'", 'url']);
  assert.doesNotMatch(SCRIPT, /https?:\/\/(?!assets\.local)[a-z0-9.-]+\.[a-z]{2,}/i, 'no outside addresses in the staff app');
  assert.doesNotMatch(SCRIPT, /parts4cells\.com|utm_/i, 'supplier links come only from the server');
  assert.doesNotMatch(SCRIPT, /localStorage|sessionStorage|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket/);
});

test('the page works under the app Content Security Policy', () => {
  assert.match(HTML, /<script src="\/app\.js"><\/script>/);
  assert.match(HTML, /<link rel="stylesheet" href="\/app\.css">/);
  assert.equal([...HTML.matchAll(/<script/g)].length, 1, 'no inline scripts');
  for (const text of [HTML, SCRIPT]) assert.doesNotMatch(text, /\son[a-z]+\s*=\s*["']/i, 'no inline event handlers');
  assert.match(appMod.SECURITY_HEADERS['Content-Security-Policy'], /script-src 'self'/);
  assert.match(HTML, /<html lang="en">/);
  assert.match(HTML, /role="alert"/);
});

test('public text is plain: no en or em dashes, no emojis', () => {
  for (const [name, text] of [['index.html', HTML], ['app.js', SCRIPT], ['app.css', CSS]]) {
    assert.ok(!text.includes(String.fromCharCode(0x2013)) && !text.includes(String.fromCharCode(0x2014)), name);
    assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, name);
    assert.doesNotMatch(text, /[^\x00-\x7F]/, name + ' is plain ASCII');
  }
});

test('the customer side never shows the supplier; the staff app is the only public file that does', () => {
  const widget = read('public/widget.js');
  assert.ok(!parts.namesSupplier(widget));
  assert.ok(!/data-placement/.test(widget));
});

test('the app serves the staff app at / with the security headers', async () => {
  const app = appMod.createApp({ db: createDb(nodeDriver(':memory:')).migrate(), appScript: SCRIPT, now: () => NOW });
  const serve = serveFrom(path.join(ROOT, 'public'));
  const home = await app.handle(new Request('https://shop.example/'), serve, '203.0.113.9');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<script src="\/app\.js">/);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  const js = await app.handle(new Request('https://shop.example/app.js'), serve, '203.0.113.9');
  assert.equal(await js.text(), SCRIPT);
  assert.equal(js.headers.get('x-content-type-options'), 'nosniff');
});

test('the worker reads the staff app script from its own assets for the self check', () => {
  const worker = read('src/worker.mjs');
  assert.match(worker, /blockConcurrencyWhile/);
  assert.match(worker, /env\.ASSETS\.fetch\(new Request\('https:\/\/assets\.local\/app\.js'\)\)/);
  assert.match(worker, /createApp\(\{\s*db,\s*appScript,/);
  const cfg = read('wrangler.jsonc');
  assert.match(cfg, /"html_handling":\s*"none"/);
});

test('booking cards from the store still carry the part after a database edit', () => {
  const db = createDb(nodeDriver(':memory:')).migrate();
  db.run("INSERT INTO bookings (name, phone, device, repair, starts_at, minutes, created_at) VALUES ('A', '+1', 'iPhone 13', 'battery', '2026-11-24T08:00:00.000Z', 45, '2026-11-23T07:00:00.000Z')");
  const [b] = store.listBookings(db, {});
  const html = ui.renderBooking(b);
  assert.ok(html.includes(ui.esc(parts.partsLink('iPhone 13 battery', 'booking_part_link'))));
});
