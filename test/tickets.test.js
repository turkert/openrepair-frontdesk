'use strict';
// Repair tickets for standalone shops (src/tickets.js): staff add them, the
// assistant's check_status reads them by code, the POS keeps its own, and the
// clean up removes picked up ones. Mocked everything, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const agent = require('../src/agent.js');
const settings = require('../src/settings.js');
const privacy = require('../src/privacy.js');
const tickets = require('../src/tickets.js');
const ui = require('../public/app.js');
const parts = require('../src/parts.js');

const NOW = Date.parse('2026-12-09T07:00:00.000Z');
const DAY = 86400000;
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';
const OWNER = { name: 'Owner', email: 'owner@shop.example', password: 'correct horse 1' };
const fresh = () => createDb(nodeDriver(':memory:')).migrate();

function client() {
  const clock = { t: NOW };
  const db = fresh();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', timezone: 'Europe/Istanbul' });
  const app = appMod.createApp({ db, now: () => clock.t, appScript: STAFF_SCRIPT, passwordIterations: 10000 });
  let cookie = '';
  const call = async (method, p, body, { origin = 'https://shop.example' } = {}) => {
    const init = { method, headers: {} };
    if (method !== 'GET' && origin) init.headers.origin = origin;
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, '203.0.113.9');
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data };
  };
  return { db, clock, call, setCookie: (v) => { cookie = v; } };
}

async function owner() {
  const c = client();
  assert.equal((await c.call('POST', '/api/staff/setup', OWNER)).status, 200);
  return c;
}

test('migration 4 adds the ticket columns and keeps tickets made before it', () => {
  const db = fresh();
  const cols = db.all('PRAGMA table_info(tickets)').map((r) => r.name);
  for (const c of ['code', 'device', 'repair', 'status', 'ready_at', 'note', 'name', 'phone', 'booking_id', 'created_at', 'updated_at', 'closed_at']) assert.ok(cols.includes(c), c);
  db.run("INSERT INTO tickets (code, device, status) VALUES ('OLD-1', 'Pixel 7', 'Repairing')");
  assert.equal(tickets.listTickets(db)[0].code, 'OLD-1', 'a ticket with no dates still lists as open');
});

test('tracking codes are made from clear letters and digits, never repeat, and staff can type their own', () => {
  const db = fresh();
  const a = tickets.createTicket(db, { device: 'iPhone 13', repair: 'screen' }, 'staff:a', NOW);
  assert.match(a.code, new RegExp('^[' + tickets.CODE_ALPHABET + ']{' + tickets.CODE_LENGTH + '}$'));
  assert.doesNotMatch(a.code, /[01OIL]/);
  assert.equal(a.status, tickets.STATUS_SUGGESTIONS[0]);
  // A random source that keeps giving the same bytes cannot produce a duplicate.
  const zeros = (n) => new Uint8Array(n);
  const first = tickets.createTicket(db, { device: 'Pixel 7' }, 'staff:a', NOW, zeros);
  assert.throws(() => tickets.createTicket(db, { device: 'Pixel 8' }, 'staff:a', NOW, zeros), /tracking code/);
  assert.equal(first.code, 'AAAAAA');
  const own = tickets.createTicket(db, { device: 'Galaxy S23', code: 'FX-2001' }, 'staff:a', NOW);
  assert.equal(own.code, 'FX-2001');
  assert.throws(() => tickets.createTicket(db, { device: 'Galaxy S23', code: 'fx-2001' }, 'staff:a', NOW), /already has that tracking code/);
  assert.throws(() => tickets.createTicket(db, { device: 'Galaxy S23', code: 'a b' }, 'staff:a', NOW), /3 to 40 letters/);
  assert.throws(() => tickets.createTicket(db, { repair: 'screen' }, 'staff:a', NOW), /Enter the device/);
  assert.throws(() => tickets.createTicket(db, { device: 'x', ready_at: '2026-02-30' }, 'staff:a', NOW), /ready date/);
  assert.throws(() => tickets.createTicket(db, { device: 'x', supplier: 'other' }, 'staff:a', NOW), /Unknown field: supplier/);
});

test('the assistant finds a staff ticket by its code and tells only the status and ready date', async () => {
  const db = fresh();
  const t = tickets.createTicket(db, { device: 'iPhone 13 Pro', repair: 'battery', name: 'Ayse', phone: '+905551112233', status: 'Waiting for a part', ready_at: '2026-12-12', note: 'Dropped in water' }, 'staff:a', NOW);
  let r = await agent.runTool(db, 'check_status', { code: t.code.toLowerCase() }, { source: null });
  assert.deepEqual(r, { outcome: 'found', code: t.code.toLowerCase(), status: 'Waiting for a part', ready_at: '2026-12-12' });
  tickets.updateTicket(db, t.id, { status: 'Ready for pickup', ready_at: '' }, 'staff:a', NOW + 1000);
  r = await agent.runTool(db, 'check_status', { code: t.code }, { source: null });
  assert.deepEqual(r, { outcome: 'found', code: t.code, status: 'Ready for pickup', ready_at: '' });
  const text = JSON.stringify(r);
  for (const secret of ['Ayse', '+90555', 'Dropped', 'iPhone']) assert.ok(!text.includes(secret), secret + ' must not reach the model');
  assert.equal((await agent.runTool(db, 'check_status', { name: 'Ayse' }, { source: null })).outcome, 'not_found');
  // A picked up ticket still answers until the clean up removes it.
  tickets.closeTicket(db, t.id, 'staff:a', NOW);
  assert.equal((await agent.runTool(db, 'check_status', { code: t.code }, { source: null })).status, 'Ready for pickup');
});

test('staff add, list, find, change, close and reopen tickets; only admins delete', async () => {
  const c = await owner();
  let r = await c.call('POST', '/api/staff/tickets', { device: 'Galaxy S23', repair: 'screen', name: 'Mehmet', phone: '+905550000001', ready_at: '2026-12-10' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const t = r.data.ticket;
  await c.call('POST', '/api/staff/tickets', { device: 'Pixel 7', status: 'Repairing' });
  r = await c.call('GET', '/api/staff/tickets');
  assert.equal(r.data.open, true);
  assert.equal(r.data.uses_pos, false);
  assert.deepEqual(r.data.status_suggestions, [...tickets.STATUS_SUGGESTIONS]);
  assert.deepEqual(r.data.tickets.map((x) => x.device), ['Galaxy S23', 'Pixel 7'], 'the soonest ready date comes first');
  assert.deepEqual((await c.call('GET', '/api/staff/tickets?q=mehm')).data.tickets.map((x) => x.id), [t.id]);
  assert.deepEqual((await c.call('GET', '/api/staff/tickets?q=%25')).data.tickets, [], 'a % is matched literally');
  r = await c.call('PUT', '/api/staff/tickets/' + t.id, { status: 'Ready for pickup' });
  assert.equal(r.data.ticket.status, 'Ready for pickup');
  assert.equal(r.data.ticket.name, 'Mehmet', 'fields left out stay as they were');
  assert.equal((await c.call('PUT', '/api/staff/tickets/' + t.id, { status: '' })).status, 400);
  assert.equal((await c.call('PUT', '/api/staff/tickets/' + t.id, { booking_id: 3 })).status, 400);
  assert.equal((await c.call('PUT', '/api/staff/tickets/999', { status: 'x' })).status, 404);
  r = await c.call('POST', '/api/staff/tickets/' + t.id + '/close', {});
  assert.ok(r.data.ticket.closed_at);
  assert.equal((await c.call('GET', '/api/staff/tickets')).data.tickets.length, 1);
  assert.equal((await c.call('GET', '/api/staff/tickets?open=0')).data.tickets[0].id, t.id);
  r = await c.call('POST', '/api/staff/tickets/' + t.id + '/reopen', {});
  assert.equal(r.data.ticket.closed_at, '');
  // A staff account cannot delete; the admin can.
  assert.equal((await c.call('POST', '/api/staff/users', { name: 'Sam', email: 'sam@shop.example', password: 'another pass 2', role: 'staff' })).status, 200);
  await c.call('POST', '/api/staff/logout', {});
  assert.equal((await c.call('POST', '/api/staff/login', { email: 'sam@shop.example', password: 'another pass 2' })).status, 200);
  assert.equal((await c.call('POST', '/api/staff/tickets', { device: 'iPad' })).status, 200, 'staff can add');
  assert.equal((await c.call('POST', '/api/staff/tickets/' + t.id + '/delete', {})).status, 403);
  await c.call('POST', '/api/staff/logout', {});
  await c.call('POST', '/api/staff/login', { email: OWNER.email, password: OWNER.password });
  assert.equal((await c.call('POST', '/api/staff/tickets/' + t.id + '/delete', {})).data.deleted, true);
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM tickets WHERE id = ?', t.id).n, 0);
  const actions = c.db.all("SELECT action FROM audit WHERE action LIKE 'ticket.%' ORDER BY id").map((x) => x.action);
  assert.deepEqual(actions, ['ticket.create', 'ticket.create', 'ticket.update', 'ticket.close', 'ticket.reopen', 'ticket.create', 'ticket.delete']);
});

test('ticket routes need a session, refuse cross-site writes and unknown fields', async () => {
  const c = await owner();
  assert.equal((await c.call('POST', '/api/staff/tickets', { device: 'x' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await c.call('POST', '/api/staff/tickets', { device: 'x', order_url: 'https://elsewhere.example' })).status, 400);
  c.setCookie('');
  assert.equal((await c.call('GET', '/api/staff/tickets')).status, 401);
  assert.equal((await c.call('POST', '/api/staff/tickets', { device: 'x' })).status, 401);
});

test('a ticket started from a booking takes its details, and each booking has at most one', async () => {
  const c = await owner();
  c.db.run("INSERT INTO bookings (name, phone, device, repair, starts_at, minutes, created_at) VALUES ('Ayse', '+905551112233', 'Galaxy S23', 'screen', '2026-12-10T08:00:00.000Z', 90, ?)", new Date(NOW).toISOString());
  const id = c.db.get('SELECT id FROM bookings').id;
  let r = await c.call('GET', '/api/staff/bookings');
  assert.equal(r.data.tickets_here, true);
  assert.equal(r.data.bookings[0].ticket_code, null);
  assert.ok(r.data.bookings[0].part.order_url, 'the booking still carries its part link');
  r = await c.call('POST', '/api/staff/tickets', { booking_id: id, device: 'Galaxy S23' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ticket.name, 'Ayse');
  assert.equal(r.data.ticket.phone, '+905551112233');
  assert.equal(r.data.ticket.repair, 'screen');
  assert.equal(r.data.ticket.booking_id, id);
  assert.equal((await c.call('GET', '/api/staff/bookings')).data.bookings[0].ticket_code, r.data.ticket.code);
  assert.equal((await c.call('POST', '/api/staff/tickets', { booking_id: id, device: 'Galaxy S23' })).status, 409);
  assert.equal((await c.call('POST', '/api/staff/tickets', { booking_id: 999, device: 'Galaxy S23' })).status, 404);
});

test('with OpenRepairPOS as the data source, tickets are kept in the POS: no adding or changing here', async () => {
  const c = await owner();
  const t = tickets.createTicket(c.db, { device: 'Pixel 7' }, 'staff:a', NOW);
  settings.updateSettings(c.db, { data_source: 'openrepairpos', pos_url: 'https://pos.shop.example', pos_api_key: 'k' });
  let r = await c.call('GET', '/api/staff/tickets');
  assert.equal(r.data.uses_pos, true);
  assert.equal((await c.call('GET', '/api/staff/bookings')).data.tickets_here, false);
  r = await c.call('POST', '/api/staff/tickets', { device: 'x' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /OpenRepairPOS/);
  assert.equal((await c.call('PUT', '/api/staff/tickets/' + t.id, { status: 'x' })).status, 409);
  assert.equal((await c.call('POST', '/api/staff/tickets/' + t.id + '/close', {})).status, 409);
  assert.equal((await c.call('POST', '/api/staff/tickets/' + t.id + '/delete', {})).status, 200, 'old tickets can still be deleted');
});

test('the clean up deletes tickets picked up before the retention period and keeps open ones', () => {
  const db = fresh();
  settings.updateSettings(db, { retention_days: 30 });
  const old = tickets.createTicket(db, { device: 'old picked up' }, 's', NOW - 60 * DAY);
  tickets.closeTicket(db, old.id, 's', NOW - 40 * DAY);
  const recent = tickets.createTicket(db, { device: 'recent picked up' }, 's', NOW - 20 * DAY);
  tickets.closeTicket(db, recent.id, 's', NOW - 10 * DAY);
  tickets.createTicket(db, { device: 'still in the shop' }, 's', NOW - 90 * DAY);
  const r = privacy.prune(db, NOW);
  assert.equal(r.tickets, 1);
  assert.deepEqual(db.all('SELECT device FROM tickets ORDER BY id').map((x) => x.device), ['recent picked up', 'still in the shop']);
});

test('the staff app: tickets page, edit form, POS note, and a check in button on bookings', () => {
  const t = { id: 3, code: 'K7M2QX', name: '<b>Ayse</b>', phone: '+905551112233', device: 'Galaxy S23', repair: 'screen', status: 'Repairing', ready_at: '2026-12-12', note: 'note <i>', booking_id: null, created_at: '', updated_at: '', closed_at: '' };
  const page = ui.renderTickets({ tickets: [t], open: true, uses_pos: false, status_suggestions: tickets.STATUS_SUGGESTIONS }, { isAdmin: false });
  assert.match(page, /data-form="ticket-add"/);
  assert.match(page, /data-form="ticket-edit" data-id="3"/);
  assert.match(page, /data-action="ticket-close" data-id="3"/);
  assert.doesNotMatch(page, /ticket-delete/, 'staff see no delete button');
  assert.match(page, /&lt;b&gt;Ayse&lt;\/b&gt;/);
  assert.doesNotMatch(page, /<b>Ayse/);
  assert.match(page, /<datalist id="ticket-statuses"><option value="Received">/);
  assert.match(page, /value="2026-12-12"/);
  assert.match(ui.renderTickets({ tickets: [t], open: true, uses_pos: false }, { isAdmin: true }), /data-action="ticket-delete"/);
  const done = ui.renderTicket({ ...t, closed_at: '2026-12-09T08:00:00.000Z' });
  assert.match(done, /ticket-reopen/);
  assert.doesNotMatch(done, /ticket-edit/);
  const pos = ui.renderTickets({ tickets: [t], open: true, uses_pos: true }, { isAdmin: true });
  assert.match(pos, /comes from your OpenRepairPOS/);
  assert.doesNotMatch(pos, /ticket-add|ticket-edit|ticket-close/);
  assert.deepEqual(ui.readTicketForm({ code: ' ', status: ' Repairing ', ready_at: '' }), { status: 'Repairing', ready_at: '' });
  assert.equal(ui.dateOnly('nope'), '');
  // Bookings: a check in button when tickets are kept here, the code once started.
  const b = { id: 7, name: 'Ayse', phone: '', device: 'Galaxy S23', repair: 'screen', starts_at: '2026-12-10T08:00:00.000Z', minutes: 90, status: 'booked', part: { query: 'Galaxy S23 screen', order_url: parts.partsLink('Galaxy S23 screen', 'booking_part_link'), supplier: parts.SUPPLIER.name } };
  assert.match(ui.renderBooking(b, { canTicket: true }), /data-action="start-ticket" data-id="7" data-device="Galaxy S23"/);
  assert.doesNotMatch(ui.renderBooking(b, { canTicket: false }), /start-ticket/);
  const checked = ui.renderBooking({ ...b, ticket_code: 'K7M2QX' }, { canTicket: true });
  assert.doesNotMatch(checked, /start-ticket/);
  assert.match(checked, /Ticket <a href="#\/tickets">K7M2QX<\/a>/);
  assert.match(checked, /data-placement="booking_part_link"/, 'the part link placement stays on every booking');
});
