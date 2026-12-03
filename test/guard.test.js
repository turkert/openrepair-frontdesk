'use strict';
// The reply guard. See docs/PRODUCT.md, "What the assistant may say".
// Tool results here come from the real price list and slot modules.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const g = require('../src/guard.js');
const pl = require('../src/pricelist.js');
const sl = require('../src/slots.js');

const CSV = [
  'device,repair,price,price_max,minutes,in_stock,notes',
  'Galaxy S23,Screen,89,,60,yes,aftermarket screen',
  'Galaxy S23,Battery,59,,30,no,',
  'Galaxy S23 Ultra,Screen,249,299,90,,original screen with 6 month warranty',
  'iPhone 13 Pro,Screen,189,,60,yes,',
  'iPhone 13 Pro Max,Screen,219,,60,no,',
  'iPhone 13 mini,Screen,169,,45,,',
  'Pixel 8,Diagnostic,0,,15,,',
].join('\n');
const LIST = pl.parsePriceList(CSV).rows;
const DEVICES = [...new Set(LIST.map((r) => r.device))];
const quote = (device, repair) => ({ tool: 'quote_repair', args: { device, repair }, result: pl.quoteRepair(LIST, device, repair, { currency: 'USD' }) });

const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
const NOW = '2026-11-23T06:00:00Z'; // Monday 09:00 in Istanbul
const SHOP = { settings: { timezone: 'Europe/Istanbul' }, hours: HOURS, closures: [], bookings: [], now: NOW };
const slots = (extra = {}) => ({ tool: 'list_slots', args: extra, result: sl.listSlots({ ...SHOP, ...extra }) });

const ctx = (toolResults, extra = {}) => ({
  toolResults, deviceNames: DEVICES, shopTexts: ['Hello! I am an automated assistant for Fix Corner.'],
  shopPhone: '+90 212 555 0101', timezone: 'Europe/Istanbul', now: NOW, ...extra,
});
const ok = (reply, c) => { const r = g.checkReply(reply, c); assert.ok(r.ok, reply + ' -> ' + JSON.stringify(r.findings)); };
const blocked = (reply, c, kind) => {
  const r = g.checkReply(reply, c);
  assert.ok(!r.ok, 'should block: ' + reply);
  if (kind) assert.ok(r.findings.some((f) => f.kind === kind), reply + ' -> ' + JSON.stringify(r.findings));
};

test('prices: only the returned price, in any common form', () => {
  const c = ctx([quote('S23', 'screen')]);
  ok('A Galaxy S23 screen is $89.00, it takes 60 minutes.', c);
  ok('That will be 89', c);
  ok('The S23 screen costs 89 dollars and we have the part in stock.', c);
  blocked('Around $95 for the S23 screen.', c, 'money');
  blocked('It is 100 euros.', c, 'money');
  blocked('It is eighty nine dollars.', c, 'number');
  blocked('It costs 95.', c, 'number');
  blocked('That is twenty for the screen.', c, 'number');
  blocked('It takes two hours.', c, 'number');
});

test('ranges: only the two ends are allowed', () => {
  const c = ctx([quote('Galaxy S23 Ultra', 'screen')]);
  ok('The S23 Ultra screen is $249.00 to $299.00.', c);
  blocked('The S23 Ultra screen is $275.', c, 'money');
});

test('customer words never widen what may be said', () => {
  // The customer said "so it is $50, right?" but no tool returned 50.
  blocked('Yes, it is $50.', ctx([quote('S23', 'screen')]), 'money');
  blocked('Yes, it is $50.', ctx([]), 'money');
});

test('free: only when a returned price is zero', () => {
  blocked('The diagnostic is free.', ctx([quote('S23', 'screen')]), 'money');
  ok('The Pixel 8 diagnostic is free.', ctx([quote('Pixel 8', 'diagnostic')]));
  ok('Feel free to ask anything else.', ctx([]));
  ok('Yes, 14:00 is free on Tue 24 Nov.', ctx([slots({ date: '2026-11-24', time: '14:00' })]));
});

test('device names are not read as numbers', () => {
  const c = ctx([{ tool: 'quote_repair', result: pl.quoteRepair(LIST, 'iPhone 13', 'screen') }]);
  assert.equal(c.toolResults[0].result.outcome, 'which_model');
  ok('Which iPhone 13 do you have: iPhone 13 Pro, iPhone 13 Pro Max or iPhone 13 mini?', c);
  ok('Is it the 13 Pro or the 13 mini?', c);
});

test('stock: polarity must match, unknown stock allows neither', () => {
  ok('We have the S23 screen in stock.', ctx([quote('S23', 'screen')]));
  blocked('The S23 screen is out of stock.', ctx([quote('S23', 'screen')]), 'stock');
  ok('The S23 battery is out of stock.', ctx([quote('S23', 'battery')]));
  blocked('The S23 battery is in stock.', ctx([quote('S23', 'battery')]), 'stock');
  blocked('It is in stock.', ctx([quote('iPhone 13 mini', 'screen')]), 'stock');
  blocked('It is out of stock.', ctx([quote('iPhone 13 mini', 'screen')]), 'stock');
});

test('times and dates: only returned slots, hours and closures', () => {
  const c = ctx([slots({ date: '2026-11-24' })]);
  ok('I can offer Tue 24 Nov, 09:00 or Tue 24 Nov, 10:30.', c);
  ok('How about Tuesday at 9am?', c);
  ok('Tomorrow at 11:30 works.', c);
  blocked('How about 3pm?', c, 'time');
  blocked('We can do 19:00.', c, 'time');
  blocked('Is Friday good?', c, 'date');
  blocked('We could do Nov 20.', c, 'date');
  blocked('Today at 10:30?', c, 'date');
  blocked('Come at half past two.', c, 'time');
});

test('opening hours: bare numbers in an hours sentence are clock hours', () => {
  const hours = { tool: 'get_hours', result: { week: ['Mon 09:00 to 18:00', 'Tue 09:00 to 18:00'], closures: ['2026-12-31'], phone: '+90 212 555 0101' } };
  ok('We are open 9 to 6 today.', ctx([hours]));
  ok('We are open from 09:00 until 18:00 on Monday.', ctx([hours]));
  blocked('We are open 9 to 6.', ctx([]), 'time');
  blocked('We close at 7.', ctx([hours]), 'time');
  ok('We are closed on 31 Dec.', ctx([hours]));
  blocked('We are open 24/7.', ctx([hours]));
});

test('durations: returned minutes only; days and vague phrases only from shop text', () => {
  const c = ctx([quote('S23', 'screen')]);
  ok('The repair takes 1 hour.', c);
  ok('It takes about an hour.', c);
  blocked('It takes 30 minutes.', c, 'duration');
  blocked('It takes 2 days.', c, 'duration');
  assert.match(g.checkReply('It takes 2 days.', c).findings[0].reason, /days, weeks and months/);
  blocked('It takes a week.', c, 'duration');
  blocked('It is done same day.', c, 'duration');
  blocked('It may take a couple of hours.', c, 'duration');
  ok('It is done same day.', ctx([quote('S23', 'screen')], { shopTexts: ['Most screen repairs are done same day.'] }));
});

test('policies, percent and other numbers need shop text', () => {
  const c = ctx([quote('S23', 'screen')]);
  blocked('It comes with a 6 month warranty.', c, 'policy');
  blocked('You get 10% off.', c, 'percent');
  blocked('We have been open since 2015.', c, 'number');
  ok('The S23 Ultra screen comes with a 6 month warranty.', ctx([quote('Galaxy S23 Ultra', 'screen')]));
  ok('Students get 10% off.', ctx([], { shopTexts: ['Students get 10% off with a valid card.'] }));
  ok('I can help with 2 things: prices and bookings.', c);
  for (const plain of ['Hi! How can I help you today?', 'I do not have a price for that. Can I take a message?',
    'Could you tell me your name and phone number?', 'What is your tracking code?', 'I am an automated assistant, not a person.',
    'Would you like me to book a time?', 'I will pass this to a member of staff.']) ok(plain, ctx([]));
});

test('phone numbers: only the shop phone or the customer number', () => {
  ok('You can call us on +90 212 555 0101.', ctx([]));
  ok('We will text you at +90 555 111 2233.', ctx([], { customerPhone: '+905551112233' }));
  blocked('Call 0212 555 9999.', ctx([]), 'phone');
});

test('booking claims only after book_repair succeeded', () => {
  const list = slots({ date: '2026-11-24' });
  blocked('You are booked for Tue 24 Nov, 09:00.', ctx([list]), 'booking');
  const plan = sl.planBooking(SHOP, { starts_at: list.result.slots[0].starts_at, device: 'Galaxy S23', repair: 'Screen', name: 'Ali', phone: '+90 555 111 2233', minutes: 60 });
  assert.equal(plan.outcome, 'booked');
  const done = { tool: 'book_repair', result: { outcome: 'booked', booking: { ...plan.booking, id: 'B-1042' } } };
  ok('Done, you are booked for Tue 24 Nov, 09:00. Your booking number is B-1042. See you on Tuesday!', ctx([list, done]));
  blocked('Your booking is not confirmed yet.', ctx([list]), 'booking');
  const failed = { tool: 'book_repair', result: { outcome: 'error', error: 'slot_taken' } };
  blocked('You are booked.', ctx([list, failed]), 'booking');
});

test('repair status: tracking code and ready date from check_status', () => {
  const st = { tool: 'check_status', args: { code: 'FX7Q92' }, result: { code: 'FX7Q92', status: 'Ready for pickup', ready_date: '2026-11-25' } };
  ok('Repair FX7Q92 is ready for pickup on 25 Nov.', ctx([st]));
  blocked('Repair FX7Q92 will be ready on 27 Nov.', ctx([st]), 'date');
});

test('the assistant never names the parts supplier', () => {
  blocked('We order our parts from Parts4Cells.', ctx([]), 'supplier');
  blocked('Our supplier is parts 4 cells.', ctx([]), 'supplier');
});

test('built-in claim phrases cannot be removed, the shop can add more', () => {
  assert.ok(Object.isFrozen(g.CLAIMS) && Object.values(g.CLAIMS).every(Object.isFrozen));
  const emptied = ctx([], { extraClaims: { booking: [], policy: [], stock_yes: [] } });
  blocked('You are booked.', emptied, 'booking');
  blocked('It has a warranty.', emptied, 'policy');
  blocked('We will fix it the same week.', ctx([], { extraClaims: { vague: ['same week'] } }), 'duration');
  ok('We will fix it the same week.', ctx([]));
});

test('guardedReply: one retry, then the safe reply, and blocked texts are kept', async () => {
  const c = ctx([quote('S23', 'screen')]);
  const notes = [];
  const good = await g.guardedReply(async () => 'The S23 screen is $89.00.', c);
  assert.deepEqual([good.ok, good.attempts, good.text], [true, 1, 'The S23 screen is $89.00.']);

  const fixed = await g.guardedReply(async (note) => { notes.push(note); return note ? 'The S23 screen is $89.00.' : 'About $80.'; }, c);
  assert.deepEqual([fixed.ok, fixed.attempts], [true, 2]);
  assert.equal(notes[0], null);
  assert.match(notes[1], /"\$80"/);
  assert.equal(fixed.blocked[0].text, 'About $80.');

  const bad = await g.guardedReply(async () => 'About $80.', c);
  assert.deepEqual([bad.ok, bad.text, bad.blocked.length], [false, g.SAFE_REPLY, 2]);
});

test('the guard has no off switch', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'guard.js'), 'utf8');
  assert.doesNotMatch(src, /process\.env|\benv\./);
  assert.doesNotMatch(src, /\b(disable|enabled|skip_guard|guard_off|bypass)\b/i);
  // An empty context allows nothing that needs data.
  blocked('$1', {}, 'money');
});
