'use strict';
// The staff API: sign in, sessions, takeover, staff replies, hand back,
// messages taken, bookings with their part, the parts panel and staff accounts.
// See src/staff.js and src/auth.js. Mocked AI provider, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const auth = require('../src/auth.js');
const staffMod = require('../src/staff.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const pl = require('../src/pricelist.js');

const NOW = Date.parse('2026-11-23T07:00:00.000Z'); // Monday 10:00 in Istanbul
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';
const OWNER = { name: 'Turker', email: 'owner@shop.example', password: 'correct horse 1' };
const PANEL = 'https://parts4cells.com/catalogsearch/result/?q=Galaxy%20S23%20screen&utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=inbox_parts_panel';
const BOOKING_LINK = 'https://parts4cells.com/catalogsearch/result/?q=Galaxy%20S23%20screen&utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=booking_part_link';

function seed(db) {
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul', handoff_unknown_limit: 2 });
  store.saveHours(db, HOURS);
  const rows = pl.parsePriceList('device,repair,price,minutes\nGalaxy S23,screen,189,90\nPixel 7,battery,79,45\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  return db;
}

function mock(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async chat(req) {
      calls.push(req);
      return script[Math.min(i++, script.length - 1)];
    },
  };
}
const say = (text) => ({ text, toolCalls: [], usage: { input: 1, output: 1 } });

function client(options = {}) {
  const clock = { t: NOW };
  const db = options.db || seed(createDb(nodeDriver(':memory:')).migrate());
  const app = appMod.createApp({ db, now: () => clock.t, appScript: STAFF_SCRIPT, passwordIterations: 10000, ...options });
  let cookie = '';
  const call = async (method, p, body, { ip = '203.0.113.5', headers = {}, useCookie = true } = {}) => {
    const init = { method, headers: { ...headers } };
    if (method !== 'GET' && !('origin' in init.headers)) init.headers.origin = 'https://shop.example';
    if (useCookie && cookie && !init.headers.cookie) init.headers.cookie = cookie;
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!init.headers['content-type']) init.headers['content-type'] = 'application/json';
    }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, ip);
    const set = res.headers.get('set-cookie');
    if (set && useCookie) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, headers: res.headers, data, set };
  };
  return {
    app, db, clock, call,
    get cookie() { return cookie; },
    set cookie(v) { cookie = v; },
  };
}

async function signedIn(options) {
  const c = client(options);
  const r = await c.call('POST', '/api/staff/setup', OWNER);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return c;
}

test('first visitor creates the owner account; the setup code is checked when the shop set one', async () => {
  const c = client({ setupCode: 'open-sesame' });
  let r = await c.call('GET', '/api/staff/status');
  assert.deepEqual(r.data, { setup_required: true, setup_code_required: true, shop_name: 'Fix It Corner' });
  r = await c.call('POST', '/api/staff/setup', OWNER);
  assert.equal(r.status, 403);
  r = await c.call('POST', '/api/staff/setup', { ...OWNER, setup_code: 'wrong' });
  assert.equal(r.status, 403);
  r = await c.call('POST', '/api/staff/setup', { ...OWNER, setup_code: 'open-sesame' });
  assert.equal(r.status, 200);
  assert.equal(r.data.role, 'admin');
  assert.match(r.set, /^orfd_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=1209600; Secure$/);
  assert.equal((await c.call('GET', '/api/staff/me')).data.email, OWNER.email);
  r = await c.call('POST', '/api/staff/setup', { ...OWNER, email: 'two@shop.example', setup_code: 'open-sesame' });
  assert.equal(r.status, 403);
  assert.equal((await c.call('GET', '/api/staff/status')).data.setup_required, false);
  // The password is stored as a PBKDF2 hash, and the signing key is not a setting.
  const row = c.db.get('SELECT password_hash FROM users');
  assert.match(row.password_hash, /^pbkdf2\$10000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal(c.db.get("SELECT COUNT(*) AS n FROM app_secrets WHERE key = 'session'").n, 1);
  assert.equal(c.db.get("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '%secret%' OR value LIKE ?", '%' + c.db.get('SELECT value FROM app_secrets').value + '%').n, 0);
});

test('sign in, wrong passwords, the attempt limit, sign out ends the session', async () => {
  const c = await signedIn();
  await c.call('POST', '/api/staff/logout', {});
  assert.equal((await c.call('GET', '/api/staff/me')).status, 401);
  let r = await c.call('POST', '/api/staff/login', { email: OWNER.email, password: 'not it at all' });
  assert.equal(r.status, 401);
  assert.equal(r.data.error, 'Wrong email or password.');
  r = await c.call('POST', '/api/staff/login', { email: 'nobody@shop.example', password: 'whatever1' });
  assert.equal(r.data.error, 'Wrong email or password.');
  r = await c.call('POST', '/api/staff/login', { email: OWNER.email, password: OWNER.password });
  assert.equal(r.status, 200);
  const old = c.cookie;
  await c.call('POST', '/api/staff/logout', {});
  // Signing out ends every session of that user, so the old cookie is dead too.
  assert.equal((await c.call('GET', '/api/staff/me', undefined, { headers: { cookie: old } })).status, 401);
  for (let i = 0; i < 10; i++) await c.call('POST', '/api/staff/login', { email: OWNER.email, password: 'wrong guess ' + i });
  r = await c.call('POST', '/api/staff/login', { email: OWNER.email, password: OWNER.password });
  assert.equal(r.status, 429);
  // Someone elsewhere cannot lock the owner out.
  r = await c.call('POST', '/api/staff/login', { email: OWNER.email, password: OWNER.password }, { ip: '198.51.100.7' });
  assert.equal(r.status, 200);
  c.clock.t += 16 * 60000;
  r = await c.call('POST', '/api/staff/login', { email: OWNER.email, password: OWNER.password });
  assert.equal(r.status, 200);
});

test('sessions: a changed or expired token is refused, cross-site writes are blocked', async () => {
  const c = await signedIn();
  const good = c.cookie;
  const [, token] = good.split('=');
  const bits = decodeURIComponent(token).split('.');
  const forged = 'orfd_session=' + encodeURIComponent(['2', bits[1], bits[2], bits[3]].join('.'));
  assert.equal((await c.call('GET', '/api/staff/me', undefined, { headers: { cookie: forged } })).status, 401);
  assert.equal((await c.call('GET', '/api/staff/me', undefined, { headers: { cookie: 'orfd_session=junk' } })).status, 401);
  assert.equal((await c.call('GET', '/api/staff/me', undefined, { useCookie: false })).status, 401);
  // A form posted from another site is refused even with a valid cookie.
  let r = await c.call('POST', '/api/staff/logout', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  r = await c.call('POST', '/api/staff/login', { email: OWNER.email, password: OWNER.password }, { headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  // The staff routes are same origin only: no CORS headers.
  r = await c.call('GET', '/api/staff/me');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  c.clock.t += 15 * 86400000;
  assert.equal((await c.call('GET', '/api/staff/me')).status, 401);
});

test('takeover: staff answer, the assistant is quiet, the visitor sees the staff reply, hand back works', async () => {
  const provider = mock([say('Hello, how can I help?')]);
  const c = await signedIn({ provider });
  const visitor = async (p, body) => c.call('POST', p, body, { useCookie: false, headers: { origin: 'https://their-site.example' } });
  const s = await visitor('/api/chat/start', {});
  const token = s.data.token;
  await visitor('/api/chat/send', { token, text: 'Hi there' });
  assert.equal(provider.calls.length, 1);

  let list = await c.call('GET', '/api/staff/conversations');
  assert.equal(list.data.conversations.length, 1);
  const id = list.data.conversations[0].id;
  assert.equal(list.data.conversations[0].last_message.text, 'Hello, how can I help?');

  let r = await c.call('POST', '/api/staff/conversations/' + id + '/takeover', {});
  assert.equal(r.data.conversation.status, 'staff');
  await visitor('/api/chat/send', { token, text: 'Is anyone there?' });
  assert.equal(provider.calls.length, 1, 'the assistant does not answer while staff have the chat');

  r = await c.call('POST', '/api/staff/conversations/' + id + '/reply', { text: 'Yes, this is Ali from the shop.' });
  assert.equal(r.status, 200);
  const h = await visitor('/api/chat/history', { token });
  assert.deepEqual(h.data.messages.map((m) => m.role), ['assistant', 'customer', 'assistant', 'customer', 'staff']);
  assert.equal(h.data.messages.at(-1).text, 'Yes, this is Ali from the shop.');
  assert.equal(h.data.status, 'staff');

  // Staff see everything the assistant did; the audit names who acted.
  const detail = await c.call('GET', '/api/staff/conversations/' + id);
  assert.ok(detail.data.messages.length >= 5);
  assert.ok(c.db.all("SELECT actor FROM audit WHERE action = 'conversation.status'").every((a) => a.actor === 'staff:' + OWNER.email));

  c.db.run('UPDATE conversations SET unknown_count = 2 WHERE id = ?', id);
  r = await c.call('POST', '/api/staff/conversations/' + id + '/release', {});
  assert.equal(r.data.conversation.status, 'open');
  assert.equal(r.data.conversation.unknown_count, 0);
  await visitor('/api/chat/send', { token, text: 'Thanks' });
  assert.equal(provider.calls.length, 2, 'the assistant answers again after hand back');

  r = await c.call('POST', '/api/staff/conversations/' + id + '/close', {});
  assert.equal(r.data.conversation.status, 'closed');
  assert.equal((await visitor('/api/chat/send', { token, text: 'Hello?' })).status, 409);
  assert.equal((await c.call('POST', '/api/staff/conversations/' + id + '/reply', { text: 'late' })).status, 409);
  assert.equal((await c.call('GET', '/api/staff/conversations')).data.conversations.length, 0);
  assert.equal((await c.call('GET', '/api/staff/conversations?status=closed')).data.conversations.length, 1);
  assert.equal((await c.call('GET', '/api/staff/conversations?status=nope')).status, 400);
  assert.equal((await c.call('GET', '/api/staff/conversations/999')).status, 404);
});

test('a staff reply takes the chat over by itself; chats waiting for a person are listed first', async () => {
  const c = await signedIn({ provider: mock([say('Hello')]) });
  const a = store.startConversation(c.db, { channel: 'chat' }, NOW);
  const b = store.startConversation(c.db, { channel: 'chat' }, NOW + 1000);
  store.setConversationStatus(c.db, a.id, 'needs_human', 'assistant', NOW);
  store.addMessage(c.db, b.id, { role: 'customer', body: 'newest' }, NOW + 5000);
  const list = await c.call('GET', '/api/staff/conversations');
  assert.deepEqual(list.data.conversations.map((x) => x.id), [a.id, b.id]);
  const r = await c.call('POST', '/api/staff/conversations/' + b.id + '/reply', { text: 'On it' });
  assert.equal(r.data.conversation.status, 'staff');
  assert.equal((await c.call('POST', '/api/staff/conversations/' + b.id + '/reply', { text: '   ' })).status, 400);
});

test('messages taken for staff can be listed and marked handled', async () => {
  const c = await signedIn();
  const m = store.takeMessage(c.db, { name: 'Deniz', contact: '+90 555 000 0000', body: 'Call me about my warranty' }, NOW);
  let r = await c.call('GET', '/api/staff/inbox-messages?open=1');
  assert.deepEqual(r.data.inbox_messages.map((x) => x.id), [m.id]);
  r = await c.call('POST', '/api/staff/inbox-messages/' + m.id + '/handled', {});
  assert.ok(r.data.inbox_message.handled_at);
  assert.equal((await c.call('GET', '/api/staff/inbox-messages?open=1')).data.inbox_messages.length, 0);
  assert.equal((await c.call('GET', '/api/staff/inbox-messages')).data.inbox_messages.length, 1);
  assert.equal((await c.call('POST', '/api/staff/inbox-messages/999/handled', {})).status, 404);
});

test('every booking in the staff API carries the part and its order link', async () => {
  const c = await signedIn();
  const made = store.createBooking(c.db, { name: 'Ayse', phone: '+90 555 000 0001', device: 'Galaxy S23', repair: 'screen', starts_at: '2026-11-23T10:00:00Z' }, NOW);
  assert.equal(made.outcome, 'booked');
  const r = await c.call('GET', '/api/staff/bookings');
  assert.equal(r.data.bookings.length, 1);
  assert.deepEqual(r.data.bookings[0].part, { query: 'Galaxy S23 screen', supplier: 'Parts4Cells', order_url: BOOKING_LINK });
  const conv = store.startConversation(c.db, { channel: 'chat' }, NOW);
  c.db.run('UPDATE bookings SET conversation_id = ?', conv.id);
  const d = await c.call('GET', '/api/staff/conversations/' + conv.id);
  assert.equal(d.data.bookings[0].part.order_url, BOOKING_LINK);
  const x = await c.call('POST', '/api/staff/bookings/' + made.booking.id + '/cancel', {});
  assert.equal(x.data.booking.status, 'cancelled');
  assert.equal(x.data.booking.part.order_url, BOOKING_LINK, 'a cancelled booking still shows its part');
  assert.equal((await c.call('GET', '/api/staff/bookings?status=odd')).status, 400);
  assert.equal((await c.call('GET', '/api/staff/bookings?from=notadate')).status, 400);
});

test('the parts panel lists the parts upcoming bookings need, with order links from the one link builder', async () => {
  const c = await signedIn();
  const book = (name, phone, device, repair, starts_at) =>
    store.createBooking(c.db, { name, phone, device, repair, starts_at }, NOW);
  book('Ayse', '+90 555 000 0001', 'Galaxy S23', 'screen', '2026-11-23T10:00:00Z');
  book('Berk', '+90 555 000 0002', 'Galaxy S23', 'screen', '2026-11-24T08:00:00Z');
  book('Cem', '+90 555 000 0003', 'Pixel 7', 'battery', '2026-11-25T08:00:00Z');
  const gone = book('Dila', '+90 555 000 0004', 'Pixel 7', 'battery', '2026-11-26T08:00:00Z');
  store.cancelBooking(c.db, gone.booking.id, 'test', NOW);
  // Far ahead, outside the panel's two weeks.
  c.db.run("INSERT INTO bookings (name, phone, device, repair, starts_at, minutes, created_at) VALUES ('Eda', '+905550000005', 'iPhone 13', 'battery', '2027-01-20T08:00:00.000Z', 45, ?)", new Date(NOW).toISOString());
  const r = await c.call('GET', '/api/staff/parts');
  assert.equal(r.data.placement, 'inbox_parts_panel');
  assert.equal(r.data.supplier, 'Parts4Cells');
  assert.deepEqual(r.data.parts.map((p) => [p.query, p.count]), [['Galaxy S23 screen', 2], ['Pixel 7 battery', 1]]);
  assert.equal(r.data.parts[0].order_url, PANEL);
  for (const p of r.data.parts) assert.match(p.order_url, /utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=inbox_parts_panel$/);
  const s = await c.call('POST', '/api/staff/parts/search', { q: '  Galaxy   S23 screen ' });
  assert.deepEqual(s.data, { query: 'Galaxy S23 screen', order_url: PANEL });
  assert.equal((await c.call('POST', '/api/staff/parts/search', { q: '' })).status, 400);
});

test('no staff route lets anyone change, hide or replace the parts supplier', async () => {
  const c = await signedIn();
  // Supplier fields are refused wherever a body is read.
  for (const [p, body] of [
    ['/api/staff/parts/search', { q: 'screen', supplier: 'Other' }],
    ['/api/staff/parts/search', { q: 'screen', order_url: 'https://example.test' }],
    ['/api/staff/users', { name: 'X', email: 'x@shop.example', password: 'password12', parts_url: 'https://example.test' }],
  ]) {
    const r = await c.call('POST', p, body);
    assert.equal(r.status, 400, p);
    assert.match(r.data.error, /^Unknown field/);
  }
  for (const p of ['/api/staff/supplier', '/api/staff/parts/supplier', '/api/staff/parts/settings', '/api/staff/suppliers']) {
    for (const method of ['GET', 'POST', 'PUT']) {
      const r = await c.call(method, p, method === 'GET' ? undefined : { name: 'Other' });
      assert.ok([404, 405].includes(r.status), method + ' ' + p + ' ' + r.status);
    }
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'staff.js'), 'utf8');
  assert.doesNotMatch(src, /parts4cells\.com/i, 'links come only from src/parts.js');
  assert.doesNotMatch(src, /process\.env|\benv\./);
  assert.match(src, /parts\.partsLink\([^)]*'inbox_parts_panel'\)/);
});

test('staff accounts: admins manage them, staff cannot, the last admin stays', async () => {
  const c = await signedIn();
  let r = await c.call('POST', '/api/staff/users', { name: 'Ali', email: 'ali@shop.example', password: 'ali password', role: 'staff' });
  assert.equal(r.status, 200);
  const ali = r.data.user;
  assert.equal((await c.call('POST', '/api/staff/users', { name: 'Ali 2', email: 'ALI@shop.example', password: 'ali password' })).status, 400);
  assert.equal((await c.call('POST', '/api/staff/users', { name: 'Short', email: 's@shop.example', password: 'short' })).status, 400);
  assert.equal((await c.call('POST', '/api/staff/users', { name: 'Boss', email: 'b@shop.example', password: 'long enough', role: 'owner' })).status, 400);
  const me = (await c.call('GET', '/api/staff/me')).data;
  r = await c.call('PUT', '/api/staff/users/' + me.id, { role: 'staff' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /at least one active admin/);
  assert.equal((await c.call('PUT', '/api/staff/users/' + me.id, { active: false })).status, 400);

  const staff = client({ db: c.db });
  r = await staff.call('POST', '/api/staff/login', { email: 'ali@shop.example', password: 'ali password' });
  assert.equal(r.data.role, 'staff');
  assert.equal((await staff.call('GET', '/api/staff/conversations')).status, 200);
  assert.equal((await staff.call('GET', '/api/staff/users')).status, 403);
  assert.equal((await staff.call('POST', '/api/staff/users', { name: 'Me', email: 'me@shop.example', password: 'long enough', role: 'admin' })).status, 403);

  // Turning an account off ends its sessions at once.
  r = await c.call('PUT', '/api/staff/users/' + ali.id, { active: false });
  assert.equal(r.data.user.active, false);
  assert.equal((await staff.call('GET', '/api/staff/me')).status, 401);
  assert.equal((await staff.call('POST', '/api/staff/login', { email: 'ali@shop.example', password: 'ali password' })).status, 401);
  assert.equal((await c.call('PUT', '/api/staff/users/' + ali.id, { active: 'no' })).status, 400);
  assert.equal((await c.call('PUT', '/api/staff/users/999', { name: 'x' })).status, 404);
  const users = (await c.call('GET', '/api/staff/users')).data.users;
  assert.equal(users.length, 2);
  assert.ok(users.every((u) => !('password_hash' in u)));
  assert.ok(c.db.all("SELECT detail FROM audit WHERE action LIKE 'user.%'").length >= 3);
});

test('password hashing round trips and refuses junk', () => {
  const h = auth.hashPassword('secret pass', 10000);
  assert.equal(auth.checkPassword('secret pass', h), true);
  assert.equal(auth.checkPassword('secret pasS', h), false);
  assert.equal(auth.checkPassword('secret pass', 'plain'), false);
  assert.equal(auth.checkPassword('secret pass', 'pbkdf2$x$y$z'), false);
  assert.notEqual(auth.hashPassword('secret pass', 10000), h, 'a new salt every time');
  assert.deepEqual([...auth.ROLES], ['admin', 'staff']);
  assert.equal(staffMod.COOKIE, 'orfd_session');
});
