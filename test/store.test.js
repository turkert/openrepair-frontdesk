'use strict';
// The shop's own data: price list, hours, closures, conversations, messages for
// staff and bookings. See src/store.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const parts = require('../src/parts.js');
const pl = require('../src/pricelist.js');

const fresh = () => createDb(nodeDriver(':memory:')).migrate();
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
// Monday 2026-11-23, 10:00 in Istanbul.
const NOW = '2026-11-23T07:00:00.000Z';

function shop() {
  const db = fresh();
  settings.updateSettings(db, { timezone: 'Europe/Istanbul' });
  store.saveHours(db, HOURS);
  return db;
}

test('price list: an upload preview result is saved and read back the same', () => {
  const db = fresh();
  const parsed = pl.parsePriceList('device,repair,price,price_max,minutes,in_stock,notes\n' +
    'Galaxy S23,screen,189,,60,yes,\niPhone 13,battery,79,99,45,no,genuine or compatible\nPixel 7,charging port,,,,,bring it in\n');
  assert.equal(parsed.rejected.length, 0);
  const preview = pl.previewUpload(store.getPriceList(db), parsed.rows, 'replace');
  const saved = store.savePriceList(db, preview.result, 'owner', NOW);
  assert.equal(saved.length, 3);
  const s23 = saved.find((r) => r.device === 'Galaxy S23');
  assert.equal(s23.price_cents, 18900);
  assert.equal(s23.in_stock, true);
  const pixel = saved.find((r) => r.device === 'Pixel 7');
  assert.equal(pixel.price_cents, null);
  assert.equal(pixel.in_stock, null);
  const q = pl.quoteRepair(store.getPriceList(db), 'galaxy s23', 'screen', { currency: 'USD' });
  assert.equal(q.outcome, 'found');
  assert.equal(q.options[0].price, '$189.00');
  // A merge keeps rows that are not in the new sheet.
  const more = pl.parsePriceList('device,repair,price\nGalaxy S23,battery,69\n').rows;
  store.savePriceList(db, pl.previewUpload(store.getPriceList(db), more, 'merge').result, 'owner', NOW);
  assert.equal(store.getPriceList(db).length, 4);
  assert.equal(db.get('SELECT COUNT(*) AS c FROM audit WHERE action = ?', 'price_list.save').c, 2);
});

test('hours and closures: bad rows save nothing, good rows replace the old ones', () => {
  const db = fresh();
  store.saveHours(db, HOURS);
  assert.equal(store.getHours(db).length, 5);
  assert.throws(() => store.saveHours(db, [{ weekday: 1, opens: '09:00', closes: '13:00' }, { weekday: 1, opens: '12:00', closes: '18:00' }]), /overlap/);
  assert.equal(store.getHours(db).length, 5);
  assert.deepEqual(store.saveHours(db, [{ weekday: 6, opens: '9:30', closes: '13:00' }]), [{ weekday: 6, opens: '09:30', closes: '13:00' }]);
  store.saveClosures(db, [{ date: '2026-12-25', note: 'Holiday' }]);
  assert.throws(() => store.saveClosures(db, [{ date: '25/12/2026' }]), /not a date/);
  assert.deepEqual(store.getClosures(db), [{ date: '2026-12-25', note: 'Holiday' }]);
});

test('every booking read back carries its part and order link, built at read time', () => {
  const db = shop();
  const r = store.createBooking(db, { name: 'Ayse', phone: '+90 555 000 0001', device: 'Galaxy S23', repair: 'screen', starts_at: '2026-11-23T10:00:00Z', part: { order_url: 'https://example.test/x' } }, NOW);
  assert.equal(r.outcome, 'booked');
  // A booking written straight into the table gets its part too.
  db.run("INSERT INTO bookings (name, phone, device, repair, starts_at, minutes, created_at) VALUES ('Ali', '+905550000002', 'iPhone 13', 'battery', '2026-11-24T08:00:00.000Z', 45, ?)", NOW);
  const list = store.listBookings(db);
  assert.equal(list.length, 2);
  for (const b of list) {
    assert.equal(b.part.order_url, parts.partsLink(parts.partQuery(b.device, b.repair), 'booking_part_link'));
    assert.equal(b.part.supplier, 'Parts4Cells');
    assert.ok(Object.isFrozen(b));
  }
  assert.equal(list[0].part.query, 'Galaxy S23 screen');
  assert.doesNotMatch(JSON.stringify(parts.withoutPart(list)), /parts4cells|order_url/i);
});

test('book_repair rechecks at write time: the last place in a slot goes once', () => {
  const db = shop();
  const c1 = store.startConversation(db, { channel: 'chat' }, NOW).id;
  const c2 = store.startConversation(db, { channel: 'sms' }, NOW).id;
  const ask = (name, phone, conv) => store.createBooking(db, { name, phone, device: 'Pixel 7', repair: 'battery', starts_at: '2026-11-23T10:00:00Z', conversation_id: conv }, NOW);
  const first = ask('Ayse', '+905550000001', c1);
  assert.equal(first.outcome, 'booked');
  assert.match(first.text, /13:00/);
  assert.equal(first.booking.conversation_id, c1);
  const again = ask('Ayse', '+905550000001', c1);
  assert.equal(again.outcome, 'already_booked');
  assert.equal(again.booking.id, first.booking.id);
  const second = ask('Ali', '+905550000002', c2);
  assert.equal(second.outcome, 'error');
  assert.ok(Array.isArray(second.slots) && second.slots.length > 0);
  assert.equal(db.get('SELECT COUNT(*) AS c FROM bookings').c, 1);
  // Once cancelled, the place is free again.
  const c = store.cancelBooking(db, first.booking.id, 'staff', NOW);
  assert.equal(c.status, 'cancelled');
  assert.equal(ask('Ali', '+905550000002', c2).outcome, 'booked');
  assert.equal(store.listBookings(db, { status: 'booked' }).length, 1);
});

test('conversations: messages are kept in order and tool results are stored without the part', () => {
  const db = fresh();
  const contact = store.upsertContact(db, { channel: 'chat', channel_ref: 'visitor-1' }, NOW);
  const again = store.upsertContact(db, { channel: 'chat', channel_ref: 'visitor-1', name: 'Ayse' }, NOW);
  assert.equal(again.id, contact.id);
  assert.equal(again.name, 'Ayse');
  const conv = store.startConversation(db, { channel: 'chat', contact_id: contact.id }, NOW);
  assert.equal(conv.status, 'open');
  store.addMessage(db, conv.id, { role: 'customer', body: 'Can I book a screen?' }, NOW);
  const booking = { id: 1, device: 'Galaxy S23', repair: 'screen' };
  store.addMessage(db, conv.id, { role: 'tool', tool_name: 'book_repair', tool_result: { outcome: 'booked', booking: { ...booking, part: parts.partFor(booking) } } }, NOW);
  const msgs = store.getMessages(db, conv.id);
  assert.deepEqual(msgs.map((m) => m.role), ['customer', 'tool']);
  assert.equal(msgs[1].tool_result.booking.device, 'Galaxy S23');
  assert.equal('part' in msgs[1].tool_result.booking, false);
  assert.doesNotMatch(db.get('SELECT tool_result FROM messages WHERE role = ?', 'tool').tool_result, /parts4cells/i);
  assert.equal(store.setConversationStatus(db, conv.id, 'needs_human', 'assistant', NOW).status, 'needs_human');
  assert.throws(() => store.setConversationStatus(db, conv.id, 'lost', 'x', NOW));
  assert.throws(() => store.setConversationStatus(db, 999, 'open', 'x', NOW), /No such conversation/);
});

test('messages for staff: taken, listed open first, marked handled once', () => {
  const db = fresh();
  assert.throws(() => store.takeMessage(db, { name: 'Ayse', body: '  ' }, NOW), /needs some text/);
  const m = store.takeMessage(db, { name: 'Ayse', contact: '+905550000001', body: 'Is my phone ready?' }, NOW);
  store.takeMessage(db, { name: 'Ali', contact: 'ali@example.test', body: 'Do you buy old phones?' }, NOW);
  assert.equal(store.listInboxMessages(db, { open: true }).length, 2);
  const h = store.markHandled(db, m.id, NOW);
  assert.equal(h.handled_at, NOW);
  assert.equal(store.markHandled(db, m.id, '2026-11-24T00:00:00Z').handled_at, NOW);
  assert.equal(store.listInboxMessages(db, { open: true }).length, 1);
  assert.equal(store.listInboxMessages(db).length, 2);
});
