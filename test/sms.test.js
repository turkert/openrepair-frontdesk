'use strict';
// The assistant answering texts (src/smsreply.js), through the Twilio route.
// Twilio and the AI model are mocks: no network, no real number is texted.
const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const settings = require('../src/settings.js');
const store = require('../src/store.js');
const pl = require('../src/pricelist.js');
const agent = require('../src/agent.js');
const golive = require('../src/golive.js');
const phone = require('../src/phone.js');
const slots = require('../src/slots.js');
const smsreply = require('../src/smsreply.js');
const tw = require('../src/connectors/twilio.js');

// Monday 2026-12-07, 12:00 in Istanbul.
const NOW = Date.parse('2026-12-07T09:00:00.000Z');
const HOUR = 3600000;
const SID = 'AC' + '0123456789abcdef'.repeat(2);
const TOKEN = 'test_auth_token_123';
const NUMBER = '+15005550006';
const CALLER = '+447700900123';
const ORIGIN = 'https://shop.example';
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';

function shop(extra = {}, { ready = true } = {}) {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, {
    shop_name: 'Fix It Corner', timezone: 'Europe/Istanbul', telephony: 'twilio', twilio_account_sid: SID, twilio_auth_token: TOKEN,
    twilio_number: NUMBER, forward_to: '+905321112233', sms_assistant: 'on', disclosure: settings.DEFAULT_DISCLOSURE, ...extra,
  });
  if (ready) {
    store.saveHours(db, [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' })));
    const rows = pl.parsePriceList('device,repair,price,minutes,in_stock\nGalaxy S23,screen,189,90,yes\n').rows;
    store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  }
  return db;
}

const tool = (name, args) => ({ text: '', toolCalls: [{ id: name, name, arguments: args }] });
const say = (text) => ({ text, toolCalls: [] });

// script: one entry per model call. A function may be async, to act mid turn.
function client(script = [say('Hello, how can I help?')], { db = shop(), fail } = {}) {
  const clock = { t: NOW };
  const sent = [];
  const requests = [];
  const work = [];
  let i = 0;
  const provider = {
    async chat(req) {
      requests.push(JSON.parse(JSON.stringify(req)));
      const s = script[Math.min(i++, script.length - 1)];
      if (s instanceof Error) throw s;
      return typeof s === 'function' ? s(req) : s;
    },
  };
  const fetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/api\.twilio\.com\//);
    if (fail) return new Response(JSON.stringify({ message: 'The To number is not valid' }), { status: 400 });
    sent.push(Object.fromEntries(new URLSearchParams(init.body)));
    return new Response(JSON.stringify({ sid: 'SM' + sent.length }), { status: 201 });
  };
  const app = appMod.createApp({ db, provider, now: () => clock.t, appScript: STAFF_SCRIPT, passwordIterations: 10000, fetch, background: (p) => work.push(p) });
  let n = 0;
  const post = async (path, params) => {
    const url = ORIGIN + path;
    const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
    const res = await app.handle(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': nodeCrypto.createHmac('sha1', TOKEN).update(data).digest('base64') },
      body: new URLSearchParams(params).toString(),
    }), null, '');
    return { status: res.status, text: await res.text() };
  };
  const textIn = (body, sid) => post('/api/twilio/sms', { MessageSid: sid || 'SM' + (900 + n++), From: CALLER, To: NUMBER, Body: body, AccountSid: SID });
  const settle = async () => { while (work.length) await work.shift(); };
  const text = async (body, sid) => { const r = await textIn(body, sid); await settle(); return r; };
  const conv = () => db.get("SELECT * FROM conversations WHERE channel = 'sms' ORDER BY id DESC LIMIT 1");
  const notes = () => store.getMessages(db, conv().id).filter((m) => m.role === 'system').map((m) => m.body).join('\n');
  return { app, db, clock, sent, requests, work, post, textIn, text, settle, conv, notes };
}

test('a text gets one answer with the price from the price list, sent after Twilio has its response', async () => {
  let finish;
  const slowModel = new Promise((resolve) => { finish = resolve; });
  const c = client([
    async () => { await slowModel; return tool('quote_repair', { device: 'galaxy s23', repair: 'screen' }); },
    say('A Galaxy S23 screen is $189.00 and takes 90 minutes.'),
  ]);
  const res = await c.textIn('How much for an S23 screen?');
  assert.equal(res.text, '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  assert.equal(c.sent.length, 0, 'Twilio is not kept waiting');
  finish();
  await c.settle();
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0].To, CALLER);
  assert.equal(c.sent[0].From, NUMBER);
  assert.match(c.sent[0].Body, /\$189\.00/);
  assert.equal(c.conv().status, 'open', 'staff are not needed');
  const msgs = store.getMessages(c.db, c.conv().id);
  assert.deepEqual(msgs.map((m) => m.role), ['customer', 'tool', 'assistant'], 'the text is stored once');
  assert.equal(msgs[2].body, c.sent[0].Body, 'the inbox shows what was sent');
  assert.match(c.requests[0].system, /by text message/);
  assert.doesNotMatch(agent.systemPrompt(settings.defaults()), /by text message/, 'the website chat prompt is unchanged');
});

test('a price that is not in the price list is never texted', async () => {
  const c = client([say('That is $99.')]);
  await c.text('How much for an S23 screen?');
  assert.equal(c.sent.length, 1);
  assert.doesNotMatch(c.sent[0].Body, /99/);
  assert.match(c.sent[0].Body, /do not want to guess/);
});

test('only the first answer says it is automated and how to stop texts', async () => {
  const c = client([say('Hello, how can I help?'), say('Sure.')]);
  await c.text('Hi');
  await c.text('Can you help?');
  assert.ok(c.sent[0].Body.startsWith(settings.DEFAULT_DISCLOSURE));
  assert.match(c.sent[0].Body, /Reply STOP to stop texts\.$/);
  assert.equal(c.sent[1].Body, 'Sure.');
});

test('nothing is sent when it is off, which is the default, and the text waits for staff', async () => {
  assert.equal(settings.defaults().sms_assistant, 'off');
  const c = client(undefined, { db: shop({ sms_assistant: 'off' }) });
  await c.text('Hi');
  assert.deepEqual([c.sent.length, c.requests.length, c.conv().status], [0, 0, 'needs_human']);
});

test('no answer to STOP, to START, to an opted out number or to a repeat; YES is a normal answer', async () => {
  const c = client();
  await c.text('Hi', 'SM1');
  await c.text('Hi', 'SM1');
  assert.equal(c.sent.length, 1, 'a text Twilio sends twice is answered once');
  await c.text('Yes');
  assert.equal(c.sent.length, 2);
  await c.text('STOP');
  await c.text('Are you there?');
  await c.text('START');
  assert.equal(c.sent.length, 2);
  assert.equal(c.conv().status, 'needs_human');
});

test('no answer once a person has it or is needed, until staff hand it back', async () => {
  for (const status of ['staff', 'needs_human']) {
    const c = client();
    await c.text('Hi');
    store.setConversationStatus(c.db, c.conv().id, status, 'test', NOW);
    await c.text('Hello?');
    assert.equal(c.sent.length, 1, status);
    store.setConversationStatus(c.db, c.conv().id, 'open', 'test', NOW);
    await c.text('Still there?');
    assert.equal(c.sent.length, 2, status);
  }
});

test('asking for a person sends one handoff text and then the assistant is quiet', async () => {
  const c = client();
  await c.text('I want a human');
  assert.ok(c.sent[0].Body.includes(agent.HANDOFF_REPLY));
  await c.text('Hello?');
  assert.deepEqual([c.sent.length, c.requests.length, c.conv().status], [1, 0, 'needs_human']);
});

test('before go-live the fixed reply goes out once, a message is taken and the model is not asked', async () => {
  const c = client(undefined, { db: shop({}, { ready: false }) });
  await c.text('How much for an S23 screen?');
  await c.text('Sam');
  assert.equal(c.sent.length, 1);
  assert.ok(c.sent[0].Body.includes(golive.SETUP_REPLY));
  assert.equal(c.requests.length, 0);
  assert.equal(store.listInboxMessages(c.db, { open: true }).length, 1);
});

test('answers only in opening hours when the shop chose that', async () => {
  const db = shop({ sms_reply_hours: 'open_hours' });
  const c = client(undefined, { db });
  await c.text('Hi');
  assert.equal(c.sent.length, 1, 'Monday 12:00');
  c.clock.t = NOW + 8 * HOUR;
  await c.text('Hi again');
  assert.deepEqual([c.sent.length, c.conv().status], [1, 'needs_human'], 'Monday 20:00');
  const input = { hours: store.getHours(db), closures: [{ date: '2026-12-08' }], timezone: 'Europe/Istanbul' };
  const at = (iso) => slots.isOpenAt(input, Date.parse(iso));
  assert.deepEqual([at('2026-12-07T06:00:00Z'), at('2026-12-07T05:59:00Z'), at('2026-12-07T15:00:00Z')], [true, false, false], 'opens at 09:00, closed from 18:00');
  assert.deepEqual([at('2026-12-08T09:00:00Z'), at('2026-12-06T09:00:00Z')], [false, false], 'a closed date and a Sunday');
});

test('two quick texts get one reply that has seen both', async () => {
  let c;
  c = client([async () => { await c.textIn('It is an S23'); return say('Which phone is it?'); }, say('Thanks, what is wrong with the S23?')]);
  await c.text('My screen broke');
  assert.equal(c.sent.length, 1);
  assert.match(c.sent[0].Body, /what is wrong with the S23/);
  const asked = c.requests[1].messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.deepEqual(asked, ['My screen broke', 'It is an S23']);
});

test('a text that lands while the reply is being sent is answered next, and the model ends on it', async () => {
  const c = client([say('First answer.'), say('Second answer.')]);
  const late = [];
  const sms = { async send(m) { late.push(m.body); if (late.length === 1) phone.inboundText(c.db, { from: CALLER, body: 'And a battery?', ref: 'SMlate', now: NOW }); } };
  const seen = [];
  const provider = { async chat(req) { seen.push(req.messages[req.messages.length - 1]); return say(seen.length === 1 ? 'First answer.' : 'Second answer.'); } };
  const r = phone.inboundText(c.db, { from: CALLER, body: 'A screen?', ref: 'SMa', now: NOW });
  await smsreply.createResponder({ db: c.db, getProvider: () => provider, getSms: () => sms, clock: () => NOW }).answer(r.conversation_id);
  assert.equal(late.length, 2);
  assert.equal(late[1], 'Second answer.');
  assert.deepEqual(seen.map((m) => [m.role, m.content]), [['user', 'A screen?'], ['user', 'And a battery?']]);
});

test('STOP or a takeover while the model writes means the reply is not sent', async () => {
  let c;
  c = client([async () => { await c.textIn('STOP'); return say('Hello!'); }]);
  await c.text('Hi');
  assert.equal(c.sent.length, 0);
  c = client([() => { store.setConversationStatus(c.db, c.conv().id, 'staff', 'test', NOW); return say('Hello!'); }]);
  await c.text('Hi');
  assert.equal(c.sent.length, 0);
  assert.equal(c.conv().status, 'staff');
});

test('a reply Twilio refuses is shown to staff as not sent and is not tried again', async () => {
  const c = client(undefined, { fail: true });
  await c.text('Hi');
  assert.equal(c.conv().status, 'needs_human');
  assert.match(c.notes(), /could not send this reply: ".*how can I help\?.*not valid/s);
  assert.doesNotMatch(c.notes(), new RegExp(TOKEN));
  assert.ok(!store.getMessages(c.db, c.conv().id).some((m) => m.role === 'assistant'));
  assert.equal(c.requests.length, 1);
});

test('a long reply is cut at the end of a sentence and keeps the automated and STOP lines', () => {
  const long = 'This is one sentence. '.repeat(120);
  const s = settings.defaults();
  const out = smsreply.smsText(long, s, []);
  assert.ok(out.length <= smsreply.MAX_TEXT);
  assert.ok(out.startsWith(s.disclosure));
  assert.match(out, /one sentence\.\n\nReply STOP to stop texts\.$/);
  assert.equal(smsreply.cutText('It costs $189.00 today and more', 14), 'It costs', 'never inside a price');
  assert.equal(smsreply.cutText('Short.', 100), 'Short.');
});

test('a booking by text uses the number they text from; staff see the part and order link, the customer never does', async () => {
  const c = client([
    tool('book_repair', { starts_at: '2026-12-08T07:00:00.000Z', device: 'Galaxy S23', repair: 'screen', name: 'Sam', phone: '' }),
    say('You are booked. See you then.'),
  ]);
  await c.text('Book me in tomorrow at 10, I am Sam');
  const [b] = store.listBookings(c.db);
  assert.equal(b.phone, CALLER);
  assert.equal(b.part.supplier, 'Parts4Cells');
  assert.match(b.part.order_url, /parts4cells\.com.*utm_campaign=booking_part_link/);
  assert.match(c.sent[0].Body, /You are booked/);
  const customerSide = JSON.stringify(c.sent) + JSON.stringify(c.requests);
  assert.doesNotMatch(customerSide, /parts4cells|order_url|supplier/i);

  const named = client([say('We buy our parts from Parts4Cells.')]);
  await named.text('Where do your parts come from?');
  assert.doesNotMatch(named.sent[0].Body, /parts4cells/i);
});

test('after a missed call text the assistant can answer; a caller who gets no text waits for staff', async () => {
  const missed = { CallSid: 'CA1', From: CALLER, To: NUMBER, DialCallStatus: 'no-answer', AccountSid: SID };
  const c = client();
  await c.post('/api/twilio/dial', missed);
  assert.match(c.sent[0].Body, /our automated assistant will answer/);
  assert.equal(c.conv().status, 'open');
  await c.text('Hi, I just called');
  assert.equal(c.sent.length, 2);
  assert.ok(c.sent[1].Body.startsWith(settings.DEFAULT_DISCLOSURE));
  assert.doesNotMatch(c.sent[1].Body, /Reply STOP/, 'the first text already said it');
  const bad = client(undefined, { fail: true });
  await bad.post('/api/twilio/dial', missed);
  assert.equal(bad.conv().status, 'needs_human');
});

test('two machines texting each other stop at the daily limit', async () => {
  const c = client();
  for (let i = 0; i < smsreply.REPLIES_PER_DAY + 3; i++) {
    c.clock.t = NOW + i * 5 * 60000;
    await c.text('Auto reply ' + i);
  }
  assert.equal(c.sent.length, smsreply.REPLIES_PER_DAY);
  assert.equal(c.conv().status, 'needs_human');
  assert.match(c.notes(), /stopped answering/);
});

test('a model error still gets the safe reply, and a text cut off by a restart goes to staff', async () => {
  const c = client([new Error('model down')]);
  await c.text('Hi');
  assert.match(c.sent[0].Body, /take a message/);

  const db = shop();
  phone.inboundText(db, { from: CALLER, body: 'Anyone?', ref: 'SM1', now: NOW });
  const after = client(undefined, { db });
  assert.equal(after.conv().status, 'needs_human');
  assert.match(after.notes(), /no answer yet/);
  assert.equal(tw.fromSettings(settings.defaults()), null);
});
