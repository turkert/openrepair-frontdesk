'use strict';
// Conversation export, delete and the retention clean up (src/privacy.js and
// the staff routes in src/staff.js). No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const privacy = require('../src/privacy.js');
const ui = require('../public/app.js');
const parts = require('../src/parts.js');

const NOW = Date.parse('2026-12-03T07:00:00.000Z');
const DAY = 86400000;
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';
const OWNER = { name: 'Turker', email: 'owner@shop.example', password: 'correct horse 1' };
const HELPER = { name: 'Ali', email: 'ali@shop.example', password: 'ali password 1', role: 'staff' };

function freshDb() {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul' });
  return db;
}

// A chat with a customer message, an assistant reply, a tool result that had a
// part in it, a message taken and a booking. lastAt sets how old it looks.
function seedChat(db, { ref, name, phone, text, lastAt }) {
  const at = lastAt - 60000;
  const contact = store.upsertContact(db, { channel: 'chat', channel_ref: ref, name, phone }, at);
  const conv = store.startConversation(db, { channel: 'chat', contact_id: contact.id }, at);
  store.addMessage(db, conv.id, { role: 'customer', body: text }, at);
  store.addMessage(db, conv.id, { role: 'tool', tool_name: 'quote_repair', tool_result: { outcome: 'found', price: '189.00', part: { query: 'Galaxy S23 screen', order_url: parts.partsLink('Galaxy S23 screen', 'booking_part_link') } } }, at);
  store.addMessage(db, conv.id, { role: 'assistant', body: 'It is 189.00.' }, lastAt);
  store.takeMessage(db, { conversation_id: conv.id, name, contact: phone, body: 'Call me back' }, lastAt);
  db.run("INSERT INTO bookings (conversation_id, contact_id, name, phone, device, repair, starts_at, minutes, created_at) VALUES (?, ?, ?, ?, 'Galaxy S23', 'screen', ?, 90, ?)",
    conv.id, contact.id, name, phone, new Date(lastAt + DAY).toISOString(), new Date(lastAt).toISOString());
  return { conv: store.getConversation(db, conv.id), contact };
}

function client() {
  const clock = { t: NOW };
  const db = freshDb();
  const app = appMod.createApp({ db, now: () => clock.t, appScript: STAFF_SCRIPT, passwordIterations: 10000 });
  let cookie = '';
  const call = async (method, p, body, { headers = {}, useCookie = true } = {}) => {
    const init = { method, headers: { ...headers } };
    if (method !== 'GET' && !('origin' in init.headers)) init.headers.origin = 'https://shop.example';
    if (useCookie && cookie && !init.headers.cookie) init.headers.cookie = cookie;
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, '203.0.113.5');
    const set = res.headers.get('set-cookie');
    if (set && useCookie) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, headers: res.headers, data, text };
  };
  return { app, db, clock, call, get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}

async function admin() {
  const c = client();
  assert.equal((await c.call('POST', '/api/staff/setup', OWNER)).status, 200);
  return c;
}

test('staff download one conversation; the file holds shop data and no supplier links', async () => {
  const c = await admin();
  const { conv } = seedChat(c.db, { ref: 'a'.repeat(32), name: 'Ayse', phone: '+905551112233', text: 'How much for a Galaxy S23 screen?', lastAt: NOW - DAY });
  const r = await c.call('GET', '/api/staff/conversations/' + conv.id + '/export');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="conversation-\d+\.json"/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const out = r.data;
  assert.equal(out.export_version, 1);
  assert.equal(out.shop_name, 'Fix It Corner');
  const one = out.conversations[0];
  assert.equal(one.contact.name, 'Ayse');
  assert.deepEqual(one.messages.map((m) => m.role), ['customer', 'tool', 'assistant']);
  assert.equal(one.messages[1].tool_result.price, '189.00');
  assert.equal(one.messages_taken.length, 1);
  assert.equal(one.bookings.length, 1);
  assert.equal(one.bookings[0].device, 'Galaxy S23');
  assert.equal('part' in one.bookings[0], false);
  assert.doesNotMatch(r.text, /parts4cells/i);
  assert.equal((await c.call('GET', '/api/staff/conversations/999/export')).status, 404);
  c.cookie = '';
  assert.equal((await c.call('GET', '/api/staff/conversations/' + conv.id + '/export')).status, 401);
});

test('only an admin downloads all conversations, in pages, as JSON or CSV with date filters', async () => {
  const c = await admin();
  seedChat(c.db, { ref: 'b'.repeat(32), name: 'Old', phone: '+1', text: 'old one', lastAt: Date.parse('2026-11-01T10:00:00Z') });
  seedChat(c.db, { ref: 'c'.repeat(32), name: 'New', phone: '+2', text: '=HYPERLINK("http://x")', lastAt: Date.parse('2026-12-02T10:00:00Z') });
  let r = await c.call('GET', '/api/staff/conversations/export');
  assert.equal(r.status, 200);
  assert.equal(r.data.conversations.length, 2);
  assert.equal(r.data.more, false);
  assert.equal(r.headers.get('x-export-more'), '0');
  r = await c.call('GET', '/api/staff/conversations/export?from=2026-12-01');
  assert.deepEqual(r.data.conversations.map((x) => x.contact.name), ['New']);
  r = await c.call('GET', '/api/staff/conversations/export?to=2026-11-01');
  assert.deepEqual(r.data.conversations.map((x) => x.contact.name), ['Old'], 'a bare "to" date includes that whole day');
  assert.equal((await c.call('GET', '/api/staff/conversations/export?from=yesterday')).status, 400);
  assert.equal((await c.call('GET', '/api/staff/conversations/export?format=xml')).status, 400);

  r = await c.call('GET', '/api/staff/conversations/export?format=csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/csv/);
  const lines = r.text.trim().split('\r\n');
  assert.equal(lines[0], privacy.CSV_COLUMNS.join(','));
  assert.equal(lines.length, 1 + 4, 'customer and assistant lines only; tool results stay in the JSON');
  assert.ok(lines.some((l) => l.includes('"\'=HYPERLINK(""http://x"")"')), 'formula cells are made safe');

  // Pages: after_id continues where the last page stopped.
  const page = privacy.exportConversations(c.db, { limit: 1 }, NOW);
  assert.equal(page.more, true);
  const next = privacy.exportConversations(c.db, { limit: 1, after_id: page.next_after_id }, NOW);
  assert.equal(next.more, false);
  assert.notEqual(next.conversations[0].id, page.conversations[0].id);

  assert.equal((await c.call('POST', '/api/staff/users', HELPER)).status, 200);
  await c.call('POST', '/api/staff/logout', {});
  assert.equal((await c.call('POST', '/api/staff/login', { email: HELPER.email, password: HELPER.password })).status, 200);
  assert.equal((await c.call('GET', '/api/staff/conversations/export')).status, 403);
  assert.equal((await c.call('POST', '/api/staff/conversations/1/delete', {})).status, 403);
  assert.equal((await c.call('POST', '/api/staff/conversations/delete-all', { confirm: 'DELETE ALL' })).status, 403);
  assert.equal((await c.call('POST', '/api/staff/retention/run', {})).status, 403);
  // Staff can still download a single conversation.
  assert.equal((await c.call('GET', '/api/staff/conversations/1/export')).status, 200);
});

test('deleting one conversation removes its messages and messages taken, keeps and unlinks its booking', async () => {
  const c = await admin();
  const keep = seedChat(c.db, { ref: 'd'.repeat(32), name: 'Keep', phone: '+3', text: 'hello', lastAt: NOW - DAY });
  const gone = seedChat(c.db, { ref: 'e'.repeat(32), name: 'Gone', phone: '+4', text: 'delete me', lastAt: NOW - DAY });
  let r = await c.call('POST', '/api/staff/conversations/' + gone.conv.id + '/delete', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  r = await c.call('POST', '/api/staff/conversations/' + gone.conv.id + '/delete', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.deleted, { conversations: 1, messages: 3, messages_taken: 1, contacts: 0 });
  assert.equal(store.getConversation(c.db, gone.conv.id), null);
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', gone.conv.id).n, 0);
  assert.equal(c.db.get("SELECT COUNT(*) AS n FROM inbox_messages WHERE name = 'Gone'").n, 0);
  // The booking is a business record: still there, still showing its part to staff.
  const b = c.db.get("SELECT * FROM bookings WHERE name = 'Gone'");
  assert.equal(b.conversation_id, null);
  assert.match(store.getBooking(c.db, b.id).part.order_url, /utm_campaign=booking_part_link/);
  // The other conversation is untouched.
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', keep.conv.id).n, 3);
  assert.equal((await c.call('POST', '/api/staff/conversations/' + gone.conv.id + '/delete', {})).status, 404);
  assert.match(c.db.get("SELECT detail FROM audit WHERE action = 'conversation.delete'").detail, new RegExp('^' + gone.conv.id + '$'));
});

test('a deleted chat is not resumed: the visitor starts a new one', async () => {
  const c = await admin();
  let r = await c.call('POST', '/api/chat/start', {}, { useCookie: false });
  assert.equal(r.status, 201);
  const token = r.data.token;
  const first = c.db.get('SELECT id FROM conversations ORDER BY id DESC LIMIT 1').id;
  assert.equal((await c.call('POST', '/api/staff/conversations/' + first + '/delete', {})).status, 200);
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM contacts').n, 0, 'the contact had nothing else and is gone');
  r = await c.call('POST', '/api/chat/history', { token }, { useCookie: false });
  assert.notEqual(r.status, 200);
  r = await c.call('POST', '/api/chat/start', { token }, { useCookie: false });
  assert.equal(r.status, 201);
  assert.notEqual(r.data.token, token, 'a fresh token, nothing of the old chat comes back');
  assert.equal(r.data.messages.filter((m) => m.role === 'customer').length, 0);
});

test('delete all needs the typed phrase and keeps bookings, price list and settings', async () => {
  const c = await admin();
  seedChat(c.db, { ref: 'g'.repeat(32), name: 'One', phone: '+5', text: 'a', lastAt: NOW - DAY });
  seedChat(c.db, { ref: 'h'.repeat(32), name: 'Two', phone: '+6', text: 'b', lastAt: NOW - 2 * DAY });
  store.takeMessage(c.db, { name: 'Loose', contact: '+7', body: 'no chat' }, NOW);
  assert.equal((await c.call('POST', '/api/staff/conversations/delete-all', {})).status, 400);
  assert.equal((await c.call('POST', '/api/staff/conversations/delete-all', { confirm: 'delete all' })).status, 400);
  assert.equal((await c.call('POST', '/api/staff/conversations/delete-all', { confirm: 'DELETE ALL', extra: 1 })).status, 400);
  const r = await c.call('POST', '/api/staff/conversations/delete-all', { confirm: 'DELETE ALL' });
  assert.equal(r.status, 200);
  assert.equal(r.data.deleted.conversations, 2);
  assert.equal(r.data.deleted.messages_taken, 3);
  for (const t of ['conversations', 'messages', 'inbox_messages']) assert.equal(c.db.get('SELECT COUNT(*) AS n FROM ' + t).n, 0, t);
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM bookings').n, 2);
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM contacts').n, 2, 'contacts with a booking stay');
  assert.equal(settings.getSettings(c.db).shop_name, 'Fix It Corner');
});

test('the clean up deletes only what is older than retention_days and keeps bookings', () => {
  const db = freshDb();
  settings.updateSettings(db, { retention_days: 30 });
  const old = seedChat(db, { ref: 'i'.repeat(32), name: 'Old', phone: '+8', text: 'old', lastAt: NOW - 31 * DAY });
  const recent = seedChat(db, { ref: 'j'.repeat(32), name: 'Recent', phone: '+9', text: 'new', lastAt: NOW - 29 * DAY });
  // An old contact with no conversation and no booking, and an old missed call.
  db.run("INSERT INTO contacts (channel, channel_ref, created_at) VALUES ('sms', '+10', ?)", new Date(NOW - 40 * DAY).toISOString());
  db.run('INSERT INTO missed_calls (from_number, at) VALUES (?, ?), (?, ?)', '+11', new Date(NOW - 40 * DAY).toISOString(), '+12', new Date(NOW - DAY).toISOString());
  db.run('INSERT INTO inbox_messages (name, body, created_at, handled_at) VALUES (?, ?, ?, ?), (?, ?, ?, NULL)',
    'h', 'handled long ago', new Date(NOW - 40 * DAY).toISOString(), new Date(NOW - 39 * DAY).toISOString(),
    'u', 'never handled', new Date(NOW - 40 * DAY).toISOString());
  // An old chat whose message taken is still open is kept until it is handled.
  const waiting = seedChat(db, { ref: 'o'.repeat(32), name: 'Waiting', phone: '+17', text: 'call me', lastAt: NOW - 50 * DAY });
  db.run("UPDATE inbox_messages SET handled_at = ? WHERE name != 'Waiting' AND conversation_id IS NOT NULL", new Date(NOW).toISOString());
  const r = privacy.prune(db, NOW);
  assert.equal(r.retention_days, 30);
  assert.ok(store.getConversation(db, waiting.conv.id));
  db.run("UPDATE inbox_messages SET handled_at = ? WHERE name = 'Waiting'", new Date(NOW).toISOString());
  assert.equal(privacy.prune(db, NOW).conversations, 1);
  assert.equal(store.getConversation(db, waiting.conv.id), null);
  assert.equal(r.conversations, 1);
  assert.equal(r.missed_calls, 1);
  assert.equal(r.more, false);
  assert.equal(store.getConversation(db, old.conv.id), null);
  assert.ok(store.getConversation(db, recent.conv.id));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM bookings').n, 3);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM contacts WHERE channel_ref = '+10'").n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM inbox_messages WHERE body = 'never handled'").n, 1, 'an unhandled message is never dropped by the clean up');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM inbox_messages WHERE body = 'handled long ago'").n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'retention.prune'").n, 2);
  // Nothing left to do: no new audit line.
  privacy.prune(db, NOW);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit WHERE action = 'retention.prune'").n, 2);
  // A longer setting keeps more.
  settings.updateSettings(db, { retention_days: 365 });
  seedChat(db, { ref: 'k'.repeat(32), name: 'Kept', phone: '+13', text: 'k', lastAt: NOW - 100 * DAY });
  assert.equal(privacy.prune(db, NOW).conversations, 0);
});

test('the clean up works in batches and says when more is left', () => {
  const db = freshDb();
  settings.updateSettings(db, { retention_days: 7 });
  const at = new Date(NOW - 10 * DAY).toISOString();
  db.tx(() => {
    for (let i = 0; i < privacy.PRUNE_BATCH + 3; i++) db.run("INSERT INTO conversations (channel, started_at, last_at) VALUES ('chat', ?, ?)", at, at);
  });
  const first = privacy.prune(db, NOW);
  assert.equal(first.conversations, privacy.PRUNE_BATCH);
  assert.equal(first.more, true);
  const second = privacy.prune(db, NOW);
  assert.equal(second.conversations, 3);
  assert.equal(second.more, false);
});

test('housekeeping and the admin button run the clean up; settings show what is kept', async () => {
  const c = await admin();
  settings.updateSettings(c.db, { retention_days: 7 });
  seedChat(c.db, { ref: 'l'.repeat(32), name: 'Old', phone: '+14', text: 'x', lastAt: NOW - 8 * DAY });
  seedChat(c.db, { ref: 'm'.repeat(32), name: 'Old2', phone: '+15', text: 'y', lastAt: NOW - 9 * DAY });
  c.db.run('UPDATE inbox_messages SET handled_at = created_at');
  let r = await c.call('GET', '/api/staff/settings');
  assert.equal(r.data.retention.conversations, 2);
  assert.equal(r.data.retention.retention_days, 7);
  assert.equal(r.data.retention.last_cleanup, null);
  assert.equal(c.app.housekeeping(NOW).conversations, 0 + 2);
  seedChat(c.db, { ref: 'n'.repeat(32), name: 'Old3', phone: '+16', text: 'z', lastAt: NOW - 8 * DAY });
  c.db.run('UPDATE inbox_messages SET handled_at = created_at');
  r = await c.call('POST', '/api/staff/retention/run', {});
  assert.equal(r.status, 200);
  assert.equal(r.data.cleanup.conversations, 1);
  assert.equal(r.data.retention.conversations, 0);
  assert.match(r.data.retention.last_cleanup.detail, /^1 conversations older than 7 days$/);
  assert.equal((await c.call('GET', '/api/staff/retention')).data.retention_days, 7);
});

test('no export or delete route can reach the parts supplier', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'privacy.js'), 'utf8');
  assert.doesNotMatch(src, /parts4cells\.com/i);
  assert.doesNotMatch(src, /SUPPLIER|partsLink/);
  // The CSV cell guard.
  for (const bad of ['=1+1', '+1', '-1', '@x', '\t=1']) assert.ok(privacy.csvCell(bad).replace(/^"/, '').startsWith("'"), bad);
  assert.equal(privacy.csvCell('plain'), 'plain');
});

test('the staff app: download link for all staff, delete only for admins, privacy card in settings', () => {
  const detail = {
    conversation: { id: 5, channel: 'chat', status: 'open', started_at: '2026-12-01T10:00:00Z', last_at: '2026-12-01T10:00:00Z', contact: null },
    messages: [], bookings: [], inbox_messages: [],
  };
  const staffHtml = ui.renderConversation(detail);
  assert.match(staffHtml, /href="\/api\/staff\/conversations\/5\/export"/);
  assert.doesNotMatch(staffHtml, /delete-conversation/);
  assert.match(ui.renderConversation(detail, { isAdmin: true }), /data-action="delete-conversation" data-id="5"/);
  const view = {
    settings: { ...settings.defaults(), ai_api_key: '' }, hours: [], closures: [],
    price_list: { rows: 0 }, retention: { retention_days: 365, conversations: 3, oldest_last_at: '2026-11-01T10:00:00Z', last_cleanup: null },
  };
  const html = ui.renderSettings(view);
  assert.match(html, /id="set-privacy"/);
  assert.match(html, /name="retention_days" data-type="int"/);
  assert.equal(html.split('name="retention_days"').length - 1, 1, 'one retention field');
  assert.match(html, /action="\/api\/staff\/conversations\/export"/);
  assert.match(html, /data-form="delete-all"/);
  assert.match(html, /data-action="retention-run"/);
  assert.match(html, /3 conversations kept/);
});
