'use strict';
// Staff test chats (src/testchat.js): staff try the assistant in the staff app,
// see what it looked up and what the reply guard blocked, and nothing reaches a
// customer, the inbox, the bookings list or the messages taken. Mocked AI
// provider, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const agent = require('../src/agent.js');
const guard = require('../src/guard.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const testchat = require('../src/testchat.js');
const pl = require('../src/pricelist.js');

const NOW = Date.parse('2026-11-23T07:00:00.000Z'); // Monday 10:00 in Istanbul
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';
const OWNER = { name: 'Turker', email: 'owner@shop.example', password: 'correct horse 1' };

// A shop that is NOT live yet: hours and prices, but the disclosure was never
// saved, so the go-live check is still open for customers.
function notLiveShop() {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', timezone: 'Europe/Istanbul' });
  store.saveHours(db, HOURS);
  const rows = pl.parsePriceList('device,repair,price,minutes\nGalaxy S23,screen,189,90\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  return db;
}

function mock(script) {
  const p = {
    calls: [],
    async chat(req) {
      p.calls.push(JSON.parse(JSON.stringify(req)));
      const step = script[Math.min(p.calls.length - 1, script.length - 1)];
      return typeof step === 'function' ? step(req) : step;
    },
  };
  return p;
}
const say = (text) => ({ text, toolCalls: [], usage: { input: 3, output: 2 } });
const tool = (name, args) => ({ text: '', toolCalls: [{ id: 'c_' + name, name, arguments: args }], usage: { input: 3, output: 2 } });

function client({ provider, db } = {}) {
  const clock = { t: NOW };
  const shopDb = db || notLiveShop();
  const app = appMod.createApp({ db: shopDb, provider, now: () => clock.t, appScript: STAFF_SCRIPT, passwordIterations: 10000 });
  let cookie = '';
  const call = async (method, p, body, { useCookie = true } = {}) => {
    const init = { method, headers: {} };
    if (method !== 'GET') init.headers.origin = 'https://shop.example';
    if (useCookie && cookie) init.headers.cookie = cookie;
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, '203.0.113.5');
    const set = res.headers.get('set-cookie');
    if (set && useCookie) cookie = set.split(';')[0];
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data };
  };
  return { app, db: shopDb, clock, call, setCookie(v) { cookie = v; }, get cookie() { return cookie; } };
}

async function owner(provider, db) {
  const c = client({ provider, db });
  const r = await c.call('POST', '/api/staff/setup', OWNER);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return c;
}

const count = (db, table) => db.get('SELECT COUNT(*) AS n FROM ' + table).n;

test('a test chat answers before the shop is live, while customers still get the take-a-message reply', async () => {
  const p = mock([say('Hello from the assistant.')]);
  const c = await owner(p);
  const g = await c.call('GET', '/api/staff/golive');
  assert.equal(g.data.ready, false, 'the disclosure was never saved');

  const started = await c.call('POST', '/api/staff/test-chats', {});
  assert.equal(started.status, 200);
  assert.equal(started.data.messages[0].role, 'assistant');
  assert.equal(started.data.messages[0].text, agent.openingLine(settings.getSettings(c.db)), 'the same opening line customers get');

  const r = await c.call('POST', '/api/staff/test-chats/' + started.data.test_chat.id + '/send', { text: 'hi' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.reply, 'Hello from the assistant.');
  assert.equal(p.calls.length, 1, 'the model is asked in a test chat');

  // A customer at the same moment gets the fixed setup reply and no model call.
  const s = await c.call('POST', '/api/chat/start', {});
  const sent = await c.call('POST', '/api/chat/send', { token: s.data.token, text: 'hi' });
  assert.match(sent.data.reply, /passed it to the team/);
  assert.equal(p.calls.length, 1);
});

test('a test booking runs every check and shows the lookups, but saves nothing a customer or staff list could show', async () => {
  const p = mock([
    tool('quote_repair', { device: 'Galaxy S23', repair: 'screen' }),
    tool('list_slots', { date: '2026-11-23', device: 'Galaxy S23', repair: 'screen' }),
    tool('book_repair', { starts_at: '2026-11-23T10:00:00Z', device: 'Galaxy S23', repair: 'screen', name: 'Test', phone: '+90 555 000 0001' }),
    tool('take_message', { name: 'Test', message: 'Please call me about a case' }),
    (req) => say('You are booked for ' + JSON.parse(req.messages.find((m) => m.name === 'book_repair').content).text + '.'),
  ]);
  const c = await owner(p);
  const id = (await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const r = await c.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'Book a Galaxy S23 screen today at 13:00' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ok, true, JSON.stringify(r.data.messages));
  assert.equal(r.data.reply, 'You are booked for Mon 23 Nov, 13:00.');

  const lookups = r.data.messages.filter((m) => m.role === 'tool');
  assert.deepEqual(lookups.map((m) => m.tool_name), ['quote_repair', 'list_slots', 'book_repair', 'take_message']);
  const booking = lookups.find((m) => m.tool_name === 'book_repair');
  assert.equal(booking.tool_result.result.outcome, 'booked');
  assert.equal(booking.tool_result.result.booking.id, 'TEST');
  assert.equal(booking.not_saved, true);
  assert.equal(lookups.find((m) => m.tool_name === 'quote_repair').not_saved, false);
  assert.deepEqual(r.data.usage, { input: 15, output: 10 });

  // Nothing real was written.
  assert.equal(count(c.db, 'bookings'), 0);
  assert.equal(count(c.db, 'inbox_messages'), 0);
  assert.equal(count(c.db, 'conversations'), 0);
  assert.equal(count(c.db, 'messages'), 0);
  assert.equal(count(c.db, 'contacts'), 0);
  assert.deepEqual((await c.call('GET', '/api/staff/conversations?status=all')).data.conversations, []);
  assert.deepEqual((await c.call('GET', '/api/staff/bookings')).data.bookings, []);
  assert.deepEqual((await c.call('GET', '/api/staff/inbox-messages')).data.inbox_messages, []);
  assert.deepEqual((await c.call('GET', '/api/staff/parts')).data.parts, []);

  // The test chat and the model never carry a part or supplier link.
  for (const req of p.calls) assert.doesNotMatch(JSON.stringify(req), /parts4cells|order_url|"part"/i);
  assert.doesNotMatch(JSON.stringify((await c.call('GET', '/api/staff/test-chats/' + id)).data), /parts4cells|order_url|"part"/i);
});

test('a test chat keeps the slot rules: a closed time is refused and nothing is saved', async () => {
  const p = mock([
    tool('book_repair', { starts_at: '2026-11-22T10:00:00Z', device: 'Galaxy S23', repair: 'screen', name: 'Test', phone: '+905550000001' }),
    say('Sorry, that time is not available.'),
  ]);
  const c = await owner(p);
  const id = (await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const r = await c.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'Sunday please' });
  const b = r.data.messages.find((m) => m.tool_name === 'book_repair');
  assert.equal(b.tool_result.result.outcome, 'error');
  assert.equal(count(c.db, 'bookings'), 0);
});

test('a blocked draft shows in the test chat as a note for staff, and the customer-safe reply is used', async () => {
  const p = mock([say('A screen is 99 lira.'), say('It costs 99 lira.')]);
  const c = await owner(p);
  const id = (await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const r = await c.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'how much for a screen?' });
  assert.equal(r.data.ok, false);
  assert.equal(r.data.reply, guard.SAFE_REPLY);
  const notes = r.data.messages.filter((m) => m.role === 'system');
  assert.ok(notes.length >= 1);
  assert.match(notes[0].text, /^Blocked draft: A screen is 99 lira\./);
});

test('handoff in a test chat marks only the test chat', async () => {
  const p = mock([tool('handoff', { reason: 'upset' }), say('I have asked a member of the team to take over.')]);
  const c = await owner(p);
  const id = (await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const r = await c.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'this is not working' });
  assert.equal(r.data.status, 'needs_human');
  assert.equal(r.data.messages.find((m) => m.tool_name === 'handoff').not_saved, true);
  assert.equal(count(c.db, 'conversations'), 0);
  // Handoff words work the same way, without the model.
  const before = p.calls.length;
  const id2 = (await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const w = await c.call('POST', '/api/staff/test-chats/' + id2 + '/send', { text: 'can I talk to a human' });
  assert.equal(w.data.reply, agent.HANDOFF_REPLY);
  assert.equal(p.calls.length, before);
});

test('test chats need an AI model, a signed in staff member, and belong to one person', async () => {
  const none = await owner(undefined);
  const id = (await none.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const r = await none.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'hi' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Choose an AI model in Settings first/);

  const c = await owner(mock([say('Hello.')]));
  const mine = (await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id;
  const add = await c.call('POST', '/api/staff/users', { name: 'Ali', email: 'ali@shop.example', password: 'another horse 2', role: 'staff' });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const ownerCookie = c.cookie;
  c.setCookie('');
  const login = await c.call('POST', '/api/staff/login', { email: 'ali@shop.example', password: 'another horse 2' });
  assert.equal(login.status, 200);
  assert.equal((await c.call('GET', '/api/staff/test-chats/' + mine)).status, 404, 'staff see only their own test chats');
  assert.equal((await c.call('POST', '/api/staff/test-chats/' + mine + '/send', { text: 'hi' })).status, 404);
  assert.deepEqual((await c.call('GET', '/api/staff/test-chats')).data.test_chats, []);
  const theirs = await c.call('POST', '/api/staff/test-chats', {});
  assert.equal(theirs.status, 200, 'the staff role may test');
  c.setCookie(ownerCookie);
  assert.equal((await c.call('GET', '/api/staff/test-chats')).data.test_chats.length, 1);

  c.setCookie('');
  assert.equal((await c.call('GET', '/api/staff/test-chats')).status, 401);
  assert.equal((await c.call('POST', '/api/staff/test-chats', {})).status, 401);
  c.setCookie(ownerCookie);
  assert.equal((await c.call('POST', '/api/staff/test-chats', { channel: 'chat' })).status, 400, 'unknown fields are refused');
});

test('test chats are limited per hour, kept to five per person, removed after a day and with delete all', async () => {
  const c = await owner(mock([say('Hello.')]));
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await c.call('POST', '/api/staff/test-chats', {})).data.test_chat.id);
  const listed = (await c.call('GET', '/api/staff/test-chats')).data.test_chats.map((t) => t.id);
  assert.deepEqual(listed, ids.slice(-testchat.MAX_PER_USER).reverse());
  assert.equal((await c.call('GET', '/api/staff/test-chats/' + ids[0])).status, 404);

  const id = ids.at(-1);
  c.db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, ?)', 'test:1', new Date(Math.floor(NOW / 3600000) * 3600000).toISOString(), testchat.SENDS_PER_HOUR);
  assert.equal((await c.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'hi' })).status, 429);
  c.clock.t = NOW + 3600000;
  assert.equal((await c.call('POST', '/api/staff/test-chats/' + id + '/send', { text: 'hi' })).status, 200);

  const out = c.app.housekeeping(NOW + 3600000 + testchat.KEEP_MS - 1000);
  assert.equal(out.test_chats, testchat.MAX_PER_USER - 1, 'the one used an hour later is kept');
  assert.equal(c.app.housekeeping(NOW + 3600000 + testchat.KEEP_MS + 1000).test_chats, 1);
  assert.equal(count(c.db, 'test_messages'), 0);

  await c.call('POST', '/api/staff/test-chats', {});
  const del = await c.call('POST', '/api/staff/conversations/delete-all', { confirm: 'DELETE ALL' });
  assert.equal(del.status, 200);
  assert.equal(count(c.db, 'test_chats'), 0);
});

test('runTool in test mode writes nothing and still answers like the real tool', async () => {
  const db = notLiveShop();
  const ctx = { conversation_id: 7, now: new Date(NOW).toISOString(), test: true };
  const b = await agent.runTool(db, 'book_repair', { starts_at: '2026-11-24T10:00:00Z', device: 'Galaxy S23', repair: 'screen', name: 'Ali', phone: '+905550000002' }, ctx);
  assert.equal(b.outcome, 'booked');
  assert.equal(b.booking.id, 'TEST');
  assert.equal(b.booking.minutes, 90);
  assert.equal(b.part, undefined);
  assert.equal(b.booking.part, undefined);
  assert.deepEqual(await agent.runTool(db, 'take_message', { message: 'call me' }, ctx), { outcome: 'taken', id: 'TEST' });
  assert.equal((await agent.runTool(db, 'take_message', { message: ' ' }, ctx)).outcome, 'error');
  assert.equal(count(db, 'bookings'), 0);
  assert.equal(count(db, 'inbox_messages'), 0);
});

test('the staff app shows a test chat with its lookups, marks what was not saved, and escapes text', () => {
  const ui = require('../public/app.js');
  const detail = {
    test_chat: { id: 3, status: 'needs_human', started_at: '2026-11-23T07:00:00.000Z', last_at: '2026-11-23T07:00:00.000Z' },
    messages: [
      { id: 1, role: 'customer', text: '<b>hi</b>', at: '2026-11-23T07:00:00.000Z' },
      { id: 2, role: 'tool', tool_name: 'book_repair', tool_result: { args: {}, result: { outcome: 'booked', booking: { id: 'TEST' } } }, not_saved: true, at: '2026-11-23T07:00:00.000Z' },
      { id: 3, role: 'system', text: 'Blocked draft: <i>x</i>', at: '2026-11-23T07:00:00.000Z' },
    ],
  };
  const html = ui.renderTestChat(detail);
  assert.match(html, /Looked up: Booking &middot; booked &middot; <strong>test only, not saved<\/strong>/);
  assert.match(html, /<details><summary>What it got back/);
  assert.match(html, /Reply check/);
  assert.match(html, /data-form="test-send" data-id="3"/);
  assert.match(html, /would now wait for staff/);
  assert.doesNotMatch(html, /<b>hi<\/b>|<i>x<\/i>/);
  assert.match(ui.renderTestChat(null, { ready: false }), /Choose an AI model in Settings first/);
  assert.match(ui.renderTestChat(null), /data-action="test-start"/);
  assert.doesNotMatch(html + ui.renderTestChat(null), /[–—]/);
});
