'use strict';
// OpenRepairPOS as the data source: the MCP client, the connector and the
// assistant tools when a shop connects its POS. See src/connectors/mcp.js,
// src/connectors/openrepairpos.js and docs/CONNECTORS.md.
// The POS is a mock fetch here. No network, no real POS, no real model.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const agent = require('../src/agent.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const golive = require('../src/golive.js');
const reg = require('../src/connectors/registry.js');
const mcp = require('../src/connectors/mcp.js');
const pos = require('../src/connectors/openrepairpos.js');
const appMod = require('../src/app.js');
const ui = require('../public/app.js');

// Monday 2026-11-23, 10:00 in Istanbul.
const NOW = '2026-11-23T07:00:00.000Z';
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
const KEY = 'orp_test_key';
const BASE = 'https://pos.shop.example';

// A pretend OpenRepairPOS: the MCP endpoint and the public tracking route,
// shaped like OpenRepairPOS v0.5.0 src/mcp.js and src/services.js answers.
function fakePos(opts = {}) {
  const state = {
    calls: [], requests: [], appointments: (opts.appointments || []).slice(), nextId: 100,
    prices: opts.prices || [
      { device: 'Apple iPhone 13', repair: 'Screen replacement', price: 189, currency: 'TRY', est_minutes: 60, warranty_days: 90, part_in_stock: true },
      { device: 'Apple iPhone 13', repair: 'Battery replacement', price: 79, currency: 'TRY', est_minutes: 30, warranty_days: 90, part_in_stock: false },
      { device: 'Apple iPhone 13 Pro', repair: 'Screen replacement', price: 249.5, currency: 'TRY', est_minutes: 60, warranty_days: 90, part_in_stock: null },
    ],
  };
  const tools = {
    shop_info: () => ({ store: { name: 'Fix <It> Corner', phone: '+90 212 000 0000', address: '1 Main St', hours: 'Mon to Fri 09:00 to 18:00', currency: 'TRY', tax_rate: 20 },
      team: [{ id: 1, name: 'Owner', role: 'admin' }], today: { revenue: 1234, open_tickets: 7 } }),
    quote_repair: ({ device, repair }) => {
      const words = (device + ' ' + repair).toLowerCase().split(/\s+/).filter((w) => w.length > 1);
      const rows = state.prices.filter((p) => words.every((w) => (p.device + ' ' + p.repair).toLowerCase().includes(w)));
      return { matches: rows.slice(0, 10) };
    },
    list_appointments: () => state.appointments,
    book_appointment: (a) => {
      if (opts.refuseBooking) throw Object.assign(new Error('Slot taken in POS'), { tool: true });
      const appt = { id: state.nextId++, status: 'booked', source: 'ai', ...a };
      state.appointments.push(appt);
      return appt;
    },
    add_ticket_note: (a) => ({ id: a.ticket_id, notes: [{ body: a.body, type: a.type }] }),
  };
  const fetch = async (url, init = {}) => {
    state.requests.push({ url, init });
    if (opts.down) throw new TypeError('fetch failed');
    const u = new URL(url);
    if (u.pathname.startsWith('/api/track/')) {
      const code = decodeURIComponent(u.pathname.slice('/api/track/'.length));
      if (code !== 'a1b2c3d4e5f6') return Response.json({ error: 'Ticket not found' }, { status: 404 });
      return Response.json({ number: 'T-1001', status: 'Ready for pickup', due_date: '2026-11-24', device: 'Apple iPhone 13', issue: 'Cracked screen, customer dropped it',
        estimate: 189, updates: [{ body: 'Waiting for the screen', at: '2026-11-22' }], store: { name: 'Fix It' } });
    }
    if (u.pathname !== '/mcp') return new Response('not found', { status: 404 });
    if ((init.headers || {}).Authorization !== 'Bearer ' + KEY) return Response.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid API key.' }, id: null }, { status: 401 });
    const msg = JSON.parse(init.body);
    if (msg.id === undefined) return new Response(null, { status: 202 });
    if (msg.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'openrepairpos', version: '0.5.0' } } });
    if (msg.method !== 'tools/call') return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    state.calls.push({ name: msg.params.name, args: msg.params.arguments });
    let result;
    try {
      const data = tools[msg.params.name](msg.params.arguments);
      result = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: Array.isArray(data) ? { results: data } : data };
    } catch (e) {
      result = { isError: true, content: [{ type: 'text', text: e.message }] };
    }
    const body = { jsonrpc: '2.0', id: msg.id, result };
    if (opts.sse) return new Response('event: message\ndata: ' + JSON.stringify(body) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json(body);
  };
  return { fetch, state };
}

function shop(extra = {}) {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, {
    shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul',
    data_source: 'openrepairpos', pos_url: BASE, pos_api_key: KEY, ...extra,
  });
  store.saveHours(db, HOURS);
  return db;
}

test('the MCP client starts a session, sends the key as a header and reads JSON and event stream answers', async () => {
  for (const sse of [false, true]) {
    const p = fakePos({ sse });
    const c = mcp.createMcpClient({ url: BASE + '/mcp', apiKey: KEY, fetch: p.fetch });
    const info = await c.callTool('shop_info', {});
    assert.equal(info.store.name, 'Fix <It> Corner');
    const methods = p.state.requests.map((r) => JSON.parse(r.init.body).method);
    assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call']);
    for (const r of p.state.requests) {
      assert.equal(r.url, BASE + '/mcp', 'the key is never in the address');
      assert.match(r.init.headers.Accept, /application\/json/);
      assert.match(r.init.headers.Accept, /text\/event-stream/);
    }
    assert.equal(p.state.requests[2].init.headers['MCP-Protocol-Version'], '2025-06-18');
    await c.callTool('list_appointments', {});
    assert.equal(p.state.requests.length, 4, 'one session per client');
  }
});

test('the MCP client turns a bad key, a tool error and a dead server into clear errors', async () => {
  const bad = mcp.createMcpClient({ url: BASE + '/mcp', apiKey: 'orp_wrong', fetch: fakePos().fetch });
  await assert.rejects(bad.callTool('shop_info'), (e) => e.kind === 'auth');
  const refuse = mcp.createMcpClient({ url: BASE + '/mcp', apiKey: KEY, fetch: fakePos({ refuseBooking: true }).fetch });
  await assert.rejects(refuse.callTool('book_appointment', {}), (e) => e.kind === 'tool' && /Slot taken/.test(e.message));
  const down = mcp.createMcpClient({ url: BASE + '/mcp', apiKey: KEY, fetch: fakePos({ down: true }).fetch });
  await assert.rejects(down.callTool('shop_info'), (e) => e.kind === 'network');
  const slow = mcp.createMcpClient({ url: BASE + '/mcp', apiKey: KEY, timeoutMs: 20, fetch: (u, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(new Error('aborted')))) });
  await assert.rejects(slow.callTool('shop_info'), (e) => e.kind === 'network' && /in time/.test(e.message));
  assert.throws(() => mcp.createMcpClient({ url: 'ftp://x', fetch: () => {} }), /https/);
});

test('the connector keeps only what the assistant may use from the POS', async () => {
  const p = fakePos();
  const c = pos.createOpenRepairPos({ url: BASE + '/mcp/', apiKey: KEY, fetch: p.fetch });
  const info = await c.shopInfo();
  assert.deepEqual(Object.keys(info).sort(), ['address', 'currency', 'hours', 'name', 'phone']);
  assert.doesNotMatch(JSON.stringify(info), /1234|Owner|team/);
  const q = await c.quote('iPhone 13', 'screen');
  assert.equal(q.currency, 'TRY');
  assert.deepEqual(q.rows.map((r) => r.price_cents), [18900, 24950]);
  assert.equal(q.rows[0].in_stock, true);
  // Status needs the tracking code and returns status and ready date only.
  assert.deepEqual(await c.status('a1b2c3d4e5f6'), { status: 'Ready for pickup', ready_at: '2026-11-24' });
  assert.equal(await c.status('nope'), null);
  assert.equal(await c.status(''), null);
  assert.equal(p.state.requests.filter((r) => r.url.includes('/api/track/')).every((r) => !r.init.headers || !r.init.headers.Authorization), true, 'the key is not sent to the public tracking route');
  assert.deepEqual(await c.book({ starts_local: '2026-11-24T09:00', minutes: 60, name: 'Ali', phone: '+905550000002', device: 'iPhone 13', repair: 'screen' }), { id: '100' });
  assert.equal(p.state.calls.at(-1).args.title, 'iPhone 13 screen');
  assert.deepEqual(await c.addNote(5, 'Asked by chat'), { ok: true });
  assert.equal(p.state.calls.at(-1).args.type, 'internal');
  assert.throws(() => pos.createOpenRepairPos({ url: 'http://pos.example', apiKey: KEY }), /https/);
  assert.throws(() => pos.createOpenRepairPos({ url: BASE, apiKey: ' ' }), /API key/);
  // It is a data_source connector like any other, not a new type.
  const r = reg.createRegistry();
  r.register('data_source', 'openrepairpos', c);
  assert.deepEqual(r.list('data_source'), [{ type: 'data_source', name: 'openrepairpos' }]);
});

test('quote_repair uses POS prices, matched and formatted in code', async () => {
  const db = shop();
  const p = fakePos();
  const q = await agent.runTool(db, 'quote_repair', { device: 'iphone 13', repair: 'screen replacement' }, { now: NOW, fetch: p.fetch });
  assert.equal(q.outcome, 'found');
  assert.equal(q.options.length, 1, 'the Pro is a different device');
  assert.match(q.options[0].price, /189\.00/);
  assert.match(q.options[0].price, /TRY|₺/);
  assert.equal(q.options[0].in_stock, 'yes');
  // A repair the POS does not list for that device: the listed ones are offered.
  const none = await agent.runTool(db, 'quote_repair', { device: 'iPhone 13', repair: 'charging port' }, { now: NOW, fetch: p.fetch });
  assert.equal(none.outcome, 'repair_not_listed');
  assert.deepEqual(none.listed.sort(), ['Battery replacement', 'Screen replacement']);
  // The uploaded price list is not used while the POS is the source.
  assert.equal(store.getPriceList(db).length, 0);
});

test('a POS that does not answer gives an error that leads to a message, never a guess', async () => {
  const db = shop();
  const down = fakePos({ down: true });
  for (const [name, args] of [['quote_repair', { device: 'iPhone 13', repair: 'screen' }], ['check_status', { code: 'a1b2c3d4e5f6' }],
    ['list_slots', { date: '2026-11-24' }], ['book_repair', { starts_at: '2026-11-24T06:00:00Z', device: 'iPhone 13', repair: 'screen', name: 'Ali', phone: '+905550000002' }]]) {
    const r = await agent.runTool(db, name, args, { now: NOW, fetch: down.fetch, conversation_id: null });
    assert.equal(r.outcome, 'error', name);
    assert.match(r.error, /take a message/, name);
    assert.doesNotMatch(r.error, /fetch failed/, name);
  }
  assert.equal(store.listBookings(db).length, 0);
  // get_hours and take_message keep working from the shop's own data.
  assert.equal((await agent.runTool(db, 'get_hours', {}, { now: NOW, fetch: down.fetch })).week[1].open, '09:00 to 18:00');
  // A POS chosen but not filled in counts as not answering.
  const half = shop({ pos_api_key: '' });
  assert.equal((await agent.runTool(half, 'quote_repair', { device: 'iPhone 13', repair: 'screen' }, { now: NOW, fetch: fakePos().fetch })).outcome, 'error');
});

test('check_status from the POS returns only the status and ready date', async () => {
  const db = shop();
  const p = fakePos();
  const r = await agent.runTool(db, 'check_status', { code: 'a1b2c3d4e5f6' }, { now: NOW, fetch: p.fetch });
  assert.deepEqual(r, { outcome: 'found', code: 'a1b2c3d4e5f6', status: 'Ready for pickup', ready_at: '2026-11-24' });
  assert.doesNotMatch(JSON.stringify(r), /dropped|T-1001|Waiting|189/);
  assert.equal((await agent.runTool(db, 'check_status', { code: 'zzz' }, { now: NOW, fetch: p.fetch })).outcome, 'not_found');
  assert.equal(p.state.calls.length, 0, 'no MCP ticket tool is used for status');
});

test('POS appointments take places in the booking slots', async () => {
  const db = shop();
  // 09:00 to 10:00 on Tuesday is taken in the POS (shop time, as the POS stores it).
  const p = fakePos({ appointments: [{ id: 7, starts_at: '2026-11-24T09:00', minutes: 60, status: 'booked', phone: '555' },
    { id: 8, starts_at: '2026-11-24T11:00', minutes: 30, status: 'cancelled' }] });
  const r = await agent.runTool(db, 'list_slots', { date: '2026-11-24', device: 'iPhone 13', repair: 'screen' }, { now: NOW, fetch: p.fetch });
  assert.equal(r.minutes, 60, 'repair length from the POS price list');
  const starts = r.slots.map((s) => s.starts_at);
  assert.ok(!starts.includes('2026-11-24T06:00:00.000Z'), '09:00 is taken');
  assert.ok(!starts.includes('2026-11-24T06:30:00.000Z'), '09:30 overlaps');
  assert.ok(starts.includes('2026-11-24T07:00:00.000Z'), '10:00 is free');
  assert.equal(p.state.calls.find((c) => c.name === 'list_appointments').args.from, '2026-11-23');
});

test('book_repair books into the POS in shop time and keeps its id; a refused booking is undone', async () => {
  const db = shop();
  const p = fakePos();
  const args = { starts_at: '2026-11-24T07:00:00Z', device: 'iPhone 13', repair: 'screen', name: 'Ali', phone: '+905550000002' };
  const r = await agent.runTool(db, 'book_repair', args, { now: NOW, fetch: p.fetch, conversation_id: null });
  assert.equal(r.outcome, 'booked');
  assert.equal('part' in r.booking, false, 'the model never sees the part');
  const book = p.state.calls.find((c) => c.name === 'book_appointment');
  assert.equal(book.args.starts_at, '2026-11-24T10:00');
  assert.equal(book.args.minutes, 60);
  const [b] = store.listBookings(db);
  assert.equal(b.source, 'pos');
  assert.equal(b.external_id, '100');
  assert.equal(b.part.supplier, 'Parts4Cells', 'staff still see the part and order link');
  // The same appointment read back from the POS is not counted twice.
  const slots = await agent.runTool(db, 'list_slots', { date: '2026-11-24', device: 'iPhone 13', repair: 'screen' }, { now: NOW, fetch: p.fetch });
  assert.ok(slots.slots.map((s) => s.starts_at).includes('2026-11-24T08:00:00.000Z'));

  const db2 = shop();
  const refused = await agent.runTool(db2, 'book_repair', args, { now: NOW, fetch: fakePos({ refuseBooking: true }).fetch, conversation_id: null });
  assert.equal(refused.outcome, 'error');
  assert.match(refused.error, /Do not say it is booked/);
  assert.equal(store.listBookings(db2).length, 0, 'nothing is left booked here');
});

test('a staff test chat checks a booking against the POS but books nothing there', async () => {
  const db = shop();
  const p = fakePos();
  const r = await agent.runTool(db, 'book_repair', { starts_at: '2026-11-24T07:00:00Z', device: 'iPhone 13', repair: 'screen', name: 'Ali', phone: '+905550000002' },
    { now: NOW, fetch: p.fetch, conversation_id: 1, test: true });
  assert.equal(r.outcome, 'booked');
  assert.equal(r.booking.id, 'TEST');
  assert.equal(p.state.calls.some((c) => c.name === 'book_appointment'), false);
  assert.equal(store.listBookings(db).length, 0);
});

test('a whole turn quotes a POS price and the reply guard allows it', async () => {
  const db = shop();
  const p = fakePos();
  const { conversation } = agent.startChat(db, { channel: 'chat', channel_ref: 't1' }, NOW);
  const script = [
    { text: '', toolCalls: [{ id: 'c1', name: 'quote_repair', arguments: { device: 'iPhone 13', repair: 'screen' } }] },
    (req) => {
      const result = JSON.parse(req.messages.at(-1).content);
      return { text: 'An iPhone 13 screen is ' + result.options[0].price + '.', toolCalls: [] };
    },
  ];
  let i = 0;
  const provider = { async chat(req) { const s = script[i++]; return typeof s === 'function' ? s(req) : s; } };
  const r = await agent.handleMessage(db, provider, { conversation_id: conversation.id, text: 'How much for an iPhone 13 screen?', now: NOW, fetch: p.fetch });
  assert.equal(r.ok, true);
  assert.match(r.reply, /189\.00/);
});

test('the go-live check accepts a connected POS instead of an uploaded price list', () => {
  const db = shop();
  assert.equal(golive.check(db, { providerSet: true }).ready, true);
  settings.updateSettings(db, { data_source: 'standalone' });
  assert.deepEqual(golive.check(db, { providerSet: true }).missing.map((m) => m.key), ['price_list']);
  settings.updateSettings(db, { data_source: 'openrepairpos', pos_api_key: '' });
  assert.deepEqual(golive.check(db, { providerSet: true }).missing.map((m) => m.key), ['price_list']);
});

test('the POS key is a secret, and Test connection is for admins and shows only the shop name and hours', async () => {
  const db = shop();
  assert.equal(settings.publicSettings(db).pos_api_key, 'set');
  assert.doesNotMatch(JSON.stringify(settings.publicSettings(db)), /orp_test_key/);
  assert.throws(() => settings.updateSettings(db, { pos_url: 'http://pos.example' }), /https/);
  assert.throws(() => settings.updateSettings(db, { data_source: 'other_pos' }), /must be one of/);

  const p = fakePos();
  const app = appMod.createApp({ db, now: () => Date.parse(NOW), appScript: '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>', passwordIterations: 10000, fetch: p.fetch });
  let cookie = '';
  const call = async (method, path, body) => {
    const headers = { origin: 'https://shop.example', 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    const res = await app.handle(new Request('https://shop.example' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), null, '203.0.113.5');
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await call('POST', '/api/staff/pos/test', {})).status, 401);
  await call('POST', '/api/staff/setup', { name: 'Owner', email: 'owner@shop.example', password: 'correct horse 1' });
  const r = await call('POST', '/api/staff/pos/test', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, shop: { name: 'Fix <It> Corner', phone: '+90 212 000 0000', address: '1 Main St', hours: 'Mon to Fri 09:00 to 18:00', currency: 'TRY' } });
  assert.doesNotMatch(JSON.stringify(r.body), /orp_|1234|team/);
  // A staff member who is not an admin cannot run it.
  await call('POST', '/api/staff/users', { name: 'Sam', email: 'sam@shop.example', password: 'correct horse 2', role: 'staff' });
  cookie = '';
  await call('POST', '/api/staff/login', { email: 'sam@shop.example', password: 'correct horse 2' });
  assert.equal((await call('POST', '/api/staff/pos/test', {})).status, 403);
  // The answer is escaped on screen.
  assert.match(ui.renderPosTest(r.body), /Fix &lt;It&gt; Corner/);
  assert.match(ui.renderPosTest({ ok: false, error: '<b>no</b>' }), /&lt;b&gt;/);
});
