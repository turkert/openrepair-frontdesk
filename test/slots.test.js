'use strict';
// Booking slots and the book_repair checks. See docs/PRODUCT.md, "Booking".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sl = require('../src/slots.js');

// Mon to Sat, split day on Saturday, closed on Sunday.
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }))
  .concat([{ weekday: 6, opens: '10:00', closes: '13:00' }, { weekday: 6, opens: '14:00', closes: '16:00' }]);
const IST = { timezone: 'Europe/Istanbul' };
const base = (extra = {}) => ({ settings: IST, hours: HOURS, closures: [], bookings: [], ...extra });

test('settings: defaults, and plain reasons for bad values', () => {
  const s = sl.readSettings({});
  assert.equal(s.slot_step_minutes, 30);
  assert.equal(s.default_repair_minutes, 60);
  assert.equal(s.lead_minutes, 120);
  assert.equal(s.horizon_days, 14);
  assert.equal(s.capacity, 1);
  assert.equal(s.time_format, '24h');
  assert.throws(() => sl.readSettings({ timezone: 'Mars/Base' }), /time zone/);
  assert.throws(() => sl.readSettings({ capacity: 0 }), /capacity/);
  assert.throws(() => sl.readSettings({ slot_step_minutes: 7.5 }), /slot_step_minutes/);
  assert.throws(() => sl.readSettings({ time_format: 'ampm' }), /24h or 12h/);
});

test('hours: rows past midnight, bad weekdays and overlaps are rejected', () => {
  const r = sl.readHours([
    { weekday: 1, opens: '09:00', closes: '13:00' },
    { weekday: 1, opens: '12:00', closes: '18:00' },
    { weekday: 2, opens: '20:00', closes: '02:00' },
    { weekday: 7, opens: '09:00', closes: '10:00' },
    { weekday: 3, opens: '9am', closes: '10:00' },
  ]);
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.rejected.map((x) => x.index), [2, 3, 4, -1]);
  assert.match(r.rejected[0].reason, /past midnight/);
  assert.match(r.rejected[3].reason, /overlap on Mon/);
});

test('today is the shop calendar day: 23:30 UTC Tuesday is Wednesday in Istanbul', () => {
  const r = sl.listSlots(base({ now: '2026-11-17T23:30:00Z' }));
  assert.equal(r.outcome, 'found');
  assert.equal(r.slots[0].text, 'Wed 18 Nov, 09:00');
  assert.equal(r.slots[0].starts_at, '2026-11-18T06:00:00.000Z');
  assert.equal(r.slots.length, 6);
  const tuesday = sl.listSlots(base({ now: '2026-11-17T23:30:00Z', date: '2026-11-17' }));
  assert.deepEqual(tuesday, { outcome: 'out_of_range', first_day: '2026-11-18', last_day: '2026-12-02' });
});

test('lead time, step and closing: no start too soon, no repair past closing', () => {
  const r = sl.listSlots(base({ now: '2026-11-18T07:10:00Z', date: '2026-11-18' })); // 10:10 in Istanbul
  assert.equal(r.slots[0].text, 'Wed 18 Nov, 12:30');
  const short = sl.listSlots(base({ now: '2026-11-18T07:10:00Z', date: '2026-11-18', minutes: 90, hours: [{ weekday: 3, opens: '15:00', closes: '18:00' }] }));
  assert.deepEqual(short.slots.map((s) => s.text.slice(-5)), ['15:00', '15:30', '16:00', '16:30']);
  const evening = sl.listSlots(base({ now: '2026-11-18T13:00:00Z', date: '2026-11-18' })); // 16:00, lead to 18:00
  assert.equal(evening.outcome, 'none_that_day');
  assert.equal(evening.next[0].text, 'Thu 19 Nov, 09:00');
  assert.equal(evening.next.length, 3);
});

test('split day: a repair never runs across the lunch break', () => {
  const r = sl.listSlots(base({ now: '2026-11-18T06:00:00Z', date: '2026-11-21', minutes: 60 }));
  assert.deepEqual(r.slots.map((s) => s.text), [
    'Sat 21 Nov, 10:00', 'Sat 21 Nov, 10:30', 'Sat 21 Nov, 11:00', 'Sat 21 Nov, 11:30', 'Sat 21 Nov, 12:00', 'Sat 21 Nov, 14:00',
  ]);
  const long = sl.listSlots(base({ now: '2026-11-18T06:00:00Z', date: '2026-11-21', minutes: 150 }));
  assert.deepEqual(long.slots.map((s) => s.text), ['Sat 21 Nov, 10:00', 'Sat 21 Nov, 10:30']);
});

test('closures, closed weekdays, past dates and the horizon', () => {
  const now = '2026-11-18T06:00:00Z';
  const closed = sl.listSlots(base({ now, closures: ['2026-11-19', { date: '2026-11-20', note: 'stock take' }], date: '2026-11-19' }));
  assert.equal(closed.outcome, 'none_that_day');
  assert.equal(closed.next[0].text, 'Sat 21 Nov, 10:00');
  assert.equal(sl.listSlots(base({ now, date: '2026-11-22' })).outcome, 'none_that_day');
  assert.equal(sl.listSlots(base({ now, date: '2026-11-17' })).outcome, 'out_of_range');
  assert.equal(sl.listSlots(base({ now, date: '2026-12-03' })).outcome, 'out_of_range');
  assert.equal(sl.listSlots(base({ now, date: '2026-12-02' })).outcome, 'found');
  assert.equal(sl.listSlots(base({ now, date: '2026-02-30' })).outcome, 'out_of_range');
  assert.equal(sl.listSlots(base({ now, hours: [] })).outcome, 'none');
  assert.equal(sl.listSlots(base({ now, hours: [], date: '2026-11-19' })).outcome, 'none');
});

test('capacity: bookings block overlapping starts, cancelled ones do not', () => {
  const now = '2026-11-18T06:00:00Z';
  const bookings = [
    { starts_at: '2026-11-19T07:00:00Z', minutes: 60, status: 'booked' }, // 10:00 to 11:00
    { starts_at: '2026-11-19T06:00:00Z', minutes: 30, status: 'cancelled' },
  ];
  const one = sl.listSlots(base({ now, date: '2026-11-19', bookings }));
  assert.deepEqual(one.slots.map((s) => s.text.slice(-5)), ['09:00', '11:00', '11:30', '12:00', '12:30', '13:00']);
  const two = sl.listSlots(base({ now, date: '2026-11-19', bookings, settings: { ...IST, capacity: 2 } }));
  assert.deepEqual(two.slots.map((s) => s.text.slice(-5)).slice(0, 4), ['09:00', '09:30', '10:00', '10:30']);
  const withEnd = sl.listSlots(base({ now, date: '2026-11-19', bookings: [{ starts_at: '2026-11-19T06:00:00Z', ends_at: '2026-11-19T09:00:00Z' }] }));
  assert.equal(withEnd.slots[0].text, 'Thu 19 Nov, 12:00');
});

test('clock change: New York, 14 March 2027 has no 02:xx starts', () => {
  const ny = { settings: { timezone: 'America/New_York', lead_minutes: 0 }, hours: [{ weekday: 0, opens: '01:00', closes: '05:00' }] };
  const r = sl.listSlots({ ...ny, now: '2027-03-13T12:00:00Z', date: '2027-03-14' });
  assert.deepEqual(r.slots.map((s) => s.text.slice(-5)), ['01:00', '01:30', '03:00', '03:30', '04:00']);
  assert.equal(r.slots[0].starts_at, '2027-03-14T06:00:00.000Z');
  assert.equal(r.slots[2].starts_at, '2027-03-14T07:00:00.000Z');
  assert.equal(sl.wallToUtc({ y: 2027, mo: 3, d: 14 }, 150, 'America/New_York'), null);
  // 01:30 happens twice on 7 November 2027: the first one is taken.
  assert.equal(new Date(sl.wallToUtc({ y: 2027, mo: 11, d: 7 }, 90, 'America/New_York')).toISOString(), '2027-11-07T05:30:00.000Z');
});

test('12 hour format and a requested time', () => {
  const s = { ...IST, time_format: '12h' };
  const r = sl.listSlots(base({ settings: s, now: '2026-11-18T06:00:00Z', date: '2026-11-19', time: '14:30' }));
  assert.equal(r.slots[0].text, 'Thu 19 Nov, 9:00 am');
  assert.equal(r.requested, 'Thu 19 Nov, 2:30 pm');
  assert.equal(r.requested_free, 'yes');
  const taken = sl.listSlots(base({
    now: '2026-11-18T06:00:00Z', date: '2026-11-19', time: '10:30',
    bookings: [{ starts_at: '2026-11-19T07:00:00Z', minutes: 60 }],
  }));
  assert.equal(taken.requested, 'Thu 19 Nov, 10:30');
  assert.equal(taken.requested_free, 'no');
  const noDate = sl.listSlots(base({ now: '2026-11-18T13:00:00Z', time: '09:00' })); // 16:00 now, so tomorrow
  assert.equal(noDate.requested, 'Thu 19 Nov, 09:00');
  assert.equal(noDate.requested_free, 'yes');
  assert.ok(!('requested' in sl.listSlots(base({ now: '2026-11-18T06:00:00Z', time: 'soon' }))));
});

test('phone numbers are kept as digits with a leading plus when given', () => {
  assert.equal(sl.normalisePhone('+90 (532) 111 22 33'), '+905321112233');
  assert.equal(sl.normalisePhone('0090 532 111 22 33'), '+905321112233');
  assert.equal(sl.normalisePhone('555-0100 123'), '5550100123');
  assert.equal(sl.normalisePhone('12'), '');
  assert.equal(sl.normalisePhone(null), '');
});

test('book_repair: checked again at write time, never trusting the model', () => {
  const now = '2026-11-18T06:00:00Z';
  const req = { conversation_id: 'c1', name: 'Ada', phone: '+90 532 111 22 33', device: 'iPhone 13', repair: 'Screen', starts_at: '2026-11-19T07:30:00Z', minutes: 60 };
  const ok = sl.planBooking(base({ now }), req);
  assert.equal(ok.outcome, 'booked');
  assert.equal(ok.booking.text, 'Thu 19 Nov, 10:30');
  assert.equal(ok.booking.ends_at, '2026-11-19T08:30:00.000Z');
  assert.equal(ok.booking.phone, '+905321112233');
  assert.ok(!('part' in ok.booking));

  const taken = sl.planBooking(base({ now, bookings: [{ starts_at: '2026-11-19T07:00:00Z', minutes: 60, conversation_id: 'c9', phone: '1234567', device: 'x' }] }), req);
  assert.equal(taken.outcome, 'error');
  assert.equal(taken.error, 'slot_taken_or_closed');
  assert.ok(taken.slots.length > 0);
  const offGrid = sl.planBooking(base({ now }), { ...req, starts_at: '2026-11-19T07:10:00Z' });
  assert.equal(offGrid.error, 'slot_taken_or_closed');
  const tooSoon = sl.planBooking(base({ now }), { ...req, starts_at: '2026-11-18T07:00:00Z' });
  assert.equal(tooSoon.error, 'slot_taken_or_closed');
  assert.equal(sl.planBooking(base({ now }), { ...req, starts_at: '2027-01-01T07:00:00Z' }).error, 'out_of_range');
  assert.equal(sl.planBooking(base({ now }), { ...req, starts_at: 'tomorrow' }).error, 'invalid_time');
  assert.equal(sl.planBooking(base({ now }), { ...req, name: ' ' }).error, 'name_required');
  assert.equal(sl.planBooking(base({ now }), { ...req, phone: 'call me' }).error, 'phone_required');
  assert.equal(sl.planBooking(base({ now }), { ...req, device: '' }).error, 'device_and_repair_required');
});

test('book_repair: a repeated call returns the same booking, and limits apply', () => {
  const now = '2026-11-18T06:00:00Z';
  const req = { conversation_id: 'c1', name: 'Ada', phone: '+905321112233', device: 'iPhone 13', repair: 'Screen', starts_at: '2026-11-19T07:30:00Z' };
  const first = sl.planBooking(base({ now }), req).booking;
  const again = sl.planBooking(base({ now, bookings: [first] }), { ...req, device: 'iphone 13' });
  assert.equal(again.outcome, 'already_booked');
  assert.equal(again.booking, first);

  const mk = (conversation_id, phone, at) => ({ conversation_id, phone, device: 'x', starts_at: at, minutes: 30, status: 'booked' });
  const twoForPhone = [mk('a', '0090 532 111 22 33', '2026-11-20T06:00:00Z'), mk('b', '+905321112233', '2026-11-21T07:00:00Z')];
  assert.equal(sl.planBooking(base({ now, bookings: twoForPhone }), req).error, 'too_many_bookings_for_phone');
  const past = [mk('a', '+905321112233', '2026-11-10T06:00:00Z'), mk('b', '+905321112233', '2026-11-11T06:00:00Z')];
  assert.equal(sl.planBooking(base({ now, bookings: past }), req).outcome, 'booked');
  const threeHere = ['1111111', '2222222', '3333333'].map((p, i) => mk('c1', p, '2026-11-2' + (3 + i) + 'T06:00:00Z'));
  assert.equal(sl.planBooking(base({ now, bookings: threeHere }), req).error, 'too_many_bookings_in_conversation');
  const raised = sl.planBooking(base({ now, bookings: threeHere, settings: { ...IST, max_per_conversation: 4 } }), req);
  assert.equal(raised.outcome, 'booked');
});

test('the slots module has no supplier, reads no settings from the environment', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'slots.js'), 'utf8');
  assert.doesNotMatch(source, /process\.env|parts4cells|supplier|require\(/i);
});
