'use strict';
// Missed-call text back and texts from customers with Twilio: the signature
// check, the two connectors, the one-text-per-period rule, STOP and START,
// the Twilio routes and staff replies by text. See src/phone.js and
// src/connectors/twilio.js. Twilio is a mock fetch here: no network, no real
// number is texted or called.
const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const settings = require('../src/settings.js');
const store = require('../src/store.js');
const privacy = require('../src/privacy.js');
const reg = require('../src/connectors/registry.js');
const tw = require('../src/connectors/twilio.js');
const phone = require('../src/phone.js');
const ui = require('../public/app.js');

const NOW = Date.parse('2026-12-07T09:00:00.000Z');
const HOUR = 3600000;
const SID = 'AC' + '0123456789abcdef'.repeat(2);
const TOKEN = 'test_auth_token_123';
const NUMBER = '+15005550006';
const SHOP_PHONE = '+905321112233';
const CALLER = '+447700900123';
const ORIGIN = 'https://shop.example';
const OWNER = { name: 'Turker', email: 'owner@shop.example', password: 'correct horse 1' };
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';

const fresh = () => createDb(nodeDriver(':memory:')).migrate();

function withTwilio(db, extra = {}) {
  settings.updateSettings(db, {
    shop_name: 'Fix It Corner', telephony: 'twilio', twilio_account_sid: SID, twilio_auth_token: TOKEN,
    twilio_number: NUMBER, forward_to: SHOP_PHONE, ...extra,
  });
  return db;
}

// A pretend Twilio REST API that records every text it is asked to send.
function fakeTwilio({ fail } = {}) {
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url: String(url), init, form: Object.fromEntries(new URLSearchParams(init.body)) });
    if (fail) return new Response(JSON.stringify({ code: 21211, message: 'The To number is not valid' }), { status: 400 });
    return new Response(JSON.stringify({ sid: 'SM' + sent.length }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };
  return { sent, fetch };
}

// The signature as Twilio documents it, computed with node:crypto so the
// WebCrypto code is checked against an independent implementation.
function nodeSign(token, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return nodeCrypto.createHmac('sha1', token).update(data).digest('base64');
}

function twilioRequest(pathName, params, { token = TOKEN, signature } = {}) {
  const url = ORIGIN + pathName;
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature || nodeSign(token, url, params) },
    body: new URLSearchParams(params).toString(),
  });
}

function client({ db = withTwilio(fresh()), fail } = {}) {
  const clock = { t: NOW };
  const twilio = fakeTwilio({ fail });
  const app = appMod.createApp({ db, now: () => clock.t, appScript: STAFF_SCRIPT, passwordIterations: 10000, fetch: twilio.fetch });
  const post = (p, params, opts) => app.handle(twilioRequest(p, params, opts), null, '198.51.100.7');
  let cookie = '';
  const staff = async (method, p, body) => {
    const init = { method, headers: { origin: ORIGIN } };
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    const res = await app.handle(new Request(ORIGIN + p, init), null, '203.0.113.5');
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  return { app, db, clock, twilio, post, staff };
}

const missedCall = (status = 'no-answer', from = CALLER) => ({ CallSid: 'CA1', From: from, To: NUMBER, DialCallStatus: status, AccountSid: SID });
const smsIn = (body, sid = 'SM100', from = CALLER) => ({ MessageSid: sid, From: from, To: NUMBER, Body: body, AccountSid: SID });

// ---------- the connectors ----------

test('the signature matches Twilio\'s documented method, field order does not matter', async () => {
  const url = 'https://shop.example/api/twilio/sms?x=1';
  const params = { To: NUMBER, From: CALLER, Body: 'Hi & bye', AccountSid: SID };
  assert.equal(await tw.signature(TOKEN, url, params), nodeSign(TOKEN, url, params));
  const shuffled = new URLSearchParams([['Body', 'Hi & bye'], ['AccountSid', SID], ['To', NUMBER], ['From', CALLER]]);
  assert.equal(await tw.signature(TOKEN, url, shuffled), nodeSign(TOKEN, url, params));
  assert.notEqual(await tw.signature('other', url, params), nodeSign(TOKEN, url, params));
  assert.equal(tw.signingString('https://a.example/x', { b: '2', a: '1' }), 'https://a.example/xa1b2');
});

test('a webhook passes only with the right signature, the right token and a form body', async () => {
  const params = smsIn('hello');
  const good = await tw.readSigned(twilioRequest('/api/twilio/sms', params), TOKEN);
  assert.equal(good.ok, true);
  assert.equal(good.params.get('Body'), 'hello');
  assert.equal((await tw.readSigned(twilioRequest('/api/twilio/sms', params, { token: 'wrong' }), TOKEN)).ok, false);
  assert.equal((await tw.readSigned(twilioRequest('/api/twilio/sms', params, { signature: 'x' }), TOKEN)).ok, false);
  assert.equal((await tw.readSigned(twilioRequest('/api/twilio/sms', params), '')).ok, false, 'no token saved, nothing passes');
  const asJson = new Request(ORIGIN + '/api/twilio/sms', { method: 'POST', headers: { 'content-type': 'application/json', 'x-twilio-signature': 'x' }, body: '{"a":1}' });
  assert.equal((await tw.readSigned(asJson, TOKEN)).ok, false);
});

test('twilio_voice and twilio_sms fit the telephony and messaging contracts, and no type was added', () => {
  const t = tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: NUMBER });
  const r = reg.createRegistry();
  r.register('telephony', 'twilio_voice', t.voice);
  r.register('messaging', 'twilio_sms', t.sms);
  assert.deepEqual([...reg.TYPES], ['ai_provider', 'messaging', 'telephony', 'calendar', 'data_source']);
  const p = new URLSearchParams(missedCall('busy'));
  assert.deepEqual(t.voice.onCallStatus(p), { from: CALLER, to: NUMBER, call: 'CA1', status: 'busy', outcome: 'missed' });
  assert.equal(t.voice.onCallStatus(new URLSearchParams(missedCall('completed'))).outcome, 'answered');
  for (const s of ['no-answer', 'failed', 'canceled', 'something-new']) assert.equal(t.voice.onCallStatus(new URLSearchParams(missedCall(s))).outcome, 'missed', s);
  assert.equal(t.voice.onCallStatus(new URLSearchParams(missedCall('no-answer', 'anonymous'))).from, '', 'a hidden number is not a number');
  assert.deepEqual(t.sms.parseInbound(new URLSearchParams(smsIn('  hi  '))), { from: CALLER, body: 'hi', ref: 'SM100' });
});

test('a text is sent with the shop\'s own account, and errors never show the token', async () => {
  const f = fakeTwilio();
  const t = tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: NUMBER, fetch: f.fetch });
  assert.deepEqual(await t.sms.send({ to: CALLER, body: 'Hello' }), { ref: 'SM1' });
  assert.equal(f.sent[0].url, 'https://api.twilio.com/2010-04-01/Accounts/' + SID + '/Messages.json');
  assert.equal(f.sent[0].init.method, 'POST');
  assert.equal(f.sent[0].init.headers.Authorization, 'Basic ' + Buffer.from(SID + ':' + TOKEN).toString('base64'));
  assert.deepEqual(f.sent[0].form, { To: CALLER, From: NUMBER, Body: 'Hello' });

  const bad = fakeTwilio({ fail: true });
  const t2 = tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: NUMBER, fetch: bad.fetch });
  await assert.rejects(t2.sms.send({ to: CALLER, body: 'Hello' }), (e) => /not valid/.test(e.message) && !e.message.includes(TOKEN));
  const down = tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: NUMBER, fetch: async () => { throw new Error('boom ' + TOKEN); } });
  await assert.rejects(down.sms.send({ to: CALLER, body: 'Hello' }), (e) => /did not answer/.test(e.message) && !e.message.includes(TOKEN));
  // Nothing is sent without a full setup or to a number that is not a phone number.
  const none = fakeTwilio();
  await assert.rejects(tw.createTwilio({ accountSid: '', authToken: TOKEN, number: NUMBER, fetch: none.fetch }).sms.send({ to: CALLER, body: 'x' }));
  await assert.rejects(tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: '', fetch: none.fetch }).sms.send({ to: CALLER, body: 'x' }));
  await assert.rejects(tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: NUMBER, fetch: none.fetch }).sms.send({ to: '12', body: 'x' }));
  assert.equal(none.sent.length, 0);
});

test('the call is passed to the shop phone, and shop settings cannot break the TwiML', () => {
  const x = tw.forwardTwiml({ forwardTo: SHOP_PHONE, seconds: 25, actionUrl: ORIGIN + '/api/twilio/dial' });
  assert.equal(x, '<Dial timeout="25" action="https://shop.example/api/twilio/dial" method="POST"><Number>+905321112233</Number></Dial>');
  assert.equal(tw.forwardTwiml({ forwardTo: '"><Hangup/>', actionUrl: 'x' }), '<Hangup/>');
  assert.match(tw.forwardTwiml({ forwardTo: SHOP_PHONE, seconds: 999, actionUrl: 'a"b' }), /timeout="60" action="a&quot;b"/);
  assert.equal(tw.fromSettings(settings.defaults()), null, 'off by default');
});

// ---------- settings ----------

test('phone settings are checked, the token is a secret, and phone is off by default', () => {
  const db = fresh();
  const d = settings.getSettings(db);
  assert.equal(d.telephony, 'none');
  assert.equal(d.ring_seconds, 20);
  assert.ok(settings.SECRET_KEYS.includes('twilio_auth_token'));
  assert.throws(() => settings.updateSettings(db, { forward_to: '0532 111 22 33' }), /country code/);
  assert.throws(() => settings.updateSettings(db, { twilio_account_sid: 'AB123' }), /AC/);
  assert.throws(() => settings.updateSettings(db, { telephony: 'plivo' }), /one of/);
  assert.throws(() => settings.updateSettings(db, { ring_seconds: 2 }));
  const s = settings.updateSettings(db, { forward_to: '+90 532 111 22 33', twilio_auth_token: TOKEN });
  assert.equal(s.forward_to, SHOP_PHONE, 'spaces are taken out');
  assert.equal(s.twilio_auth_token, 'set');
  assert.doesNotMatch(JSON.stringify(settings.publicSettings(db)), new RegExp(TOKEN));
  assert.deepEqual(phone.phoneMissing(settings.getSettings(db)), ['Choose Twilio']);
  assert.deepEqual(phone.phoneMissing(settings.getSettings(withTwilio(fresh(), { forward_to: '' }))), ['The phone that rings first']);
  assert.deepEqual(phone.phoneMissing(settings.getSettings(withTwilio(fresh()))), []);
});

test('the missed call text: the shop\'s wording, says it is automated by default, always says how to stop', () => {
  const s = settings.defaults();
  s.shop_name = 'Fix It Corner';
  const def = phone.missedCallText(s);
  assert.match(def, /automated text from Fix It Corner/);
  assert.match(def, /Reply STOP to stop texts\.$/);
  s.missed_call_text = 'Sorry we missed you, text us here.';
  assert.equal(phone.missedCallText(s), 'Sorry we missed you, text us here. Reply STOP to stop texts.');
  s.missed_call_text = 'Missed you! Text STOP to opt out.';
  assert.equal(phone.missedCallText(s), 'Missed you! Text STOP to opt out.');
  assert.doesNotMatch(def, /parts4cells|supplier|[–—]/i);
});

// ---------- missed calls ----------

test('a missed call sends exactly one text, and a second call inside the period sends none', async () => {
  const db = withTwilio(fresh(), { missed_call_period_hours: 24 });
  const f = fakeTwilio();
  const sms = tw.fromSettings(settings.getSettings(db), { fetch: f.fetch }).sms;
  const first = await phone.missedCall(db, { from: CALLER, now: NOW, sms });
  assert.equal(first.texted, true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].form.To, CALLER);
  assert.equal(f.sent[0].form.From, NUMBER);
  const second = await phone.missedCall(db, { from: CALLER, now: NOW + 2 * HOUR, sms });
  assert.deepEqual([second.texted, second.reason], [false, 'recently_texted']);
  assert.equal(f.sent.length, 1);
  assert.equal(second.conversation_id, first.conversation_id, 'the same SMS conversation');
  // Another caller is texted; the first caller is texted again after the period.
  assert.equal((await phone.missedCall(db, { from: '+447700900999', now: NOW + 3 * HOUR, sms })).texted, true);
  assert.equal((await phone.missedCall(db, { from: CALLER, now: NOW + 25 * HOUR, sms })).texted, true);
  assert.equal(f.sent.length, 3);

  const conv = store.getConversation(db, first.conversation_id);
  assert.equal(conv.channel, 'sms');
  assert.equal(conv.status, 'needs_human', 'staff see it waiting');
  const msgs = store.getMessages(db, conv.id);
  assert.ok(msgs.some((m) => m.role === 'system' && /Missed call from \+447700900123/.test(m.body)));
  assert.ok(msgs.some((m) => m.role === 'assistant' && m.body === f.sent[0].form.Body), 'the text sent is in the conversation');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM missed_calls').n, 4);
});

test('no text to a hidden number, a number that said STOP, or when Twilio is off; a failed send is retried next call', async () => {
  const db = withTwilio(fresh());
  const f = fakeTwilio();
  const sms = tw.fromSettings(settings.getSettings(db), { fetch: f.fetch }).sms;
  assert.equal((await phone.missedCall(db, { from: '', now: NOW, sms })).reason, 'no_number');
  assert.equal((await phone.missedCall(db, { from: CALLER, now: NOW, sms: null })).reason, 'not_set_up');
  phone.inboundText(db, { from: '+447700900555', body: 'STOP', ref: 'SM9', now: NOW });
  assert.equal((await phone.missedCall(db, { from: '+447700900555', now: NOW, sms })).reason, 'opted_out');
  assert.equal(f.sent.length, 0);

  const bad = fakeTwilio({ fail: true });
  const failing = tw.createTwilio({ accountSid: SID, authToken: TOKEN, number: NUMBER, fetch: bad.fetch }).sms;
  const r = await phone.missedCall(db, { from: '+447700900777', now: NOW, sms: failing });
  assert.deepEqual([r.texted, r.reason], [false, 'send_failed']);
  assert.ok(store.getMessages(db, r.conversation_id).some((m) => m.role === 'system' && /not sent/.test(m.body)));
  assert.equal((await phone.missedCall(db, { from: '+447700900777', now: NOW + 60000, sms })).texted, true, 'a failed text does not count');
});

// ---------- texts in ----------

test('a text from a customer goes to the staff inbox; STOP and START are kept', () => {
  const db = withTwilio(fresh());
  const r = phone.inboundText(db, { from: CALLER, body: 'Is my phone ready?', ref: 'SM1', now: NOW });
  assert.equal(r.stored, true);
  const conv = store.getConversation(db, r.conversation_id);
  assert.deepEqual([conv.channel, conv.status], ['sms', 'needs_human']);
  assert.equal(store.getMessages(db, conv.id)[0].body, 'Is my phone ready?');
  assert.equal(phone.inboundText(db, { from: CALLER, body: 'Is my phone ready?', ref: 'SM1', now: NOW }).reason, 'repeat', 'Twilio retries are stored once');

  assert.equal(phone.inboundText(db, { from: CALLER, body: ' stop. ', ref: 'SM2', now: NOW }).opt, 'out');
  assert.equal(phone.isOptedOut(db, CALLER), true);
  assert.ok(store.getMessages(db, conv.id).some((m) => m.role === 'system' && /replied STOP/.test(m.body)));
  assert.equal(phone.inboundText(db, { from: CALLER, body: 'Please stop by later', ref: 'SM3', now: NOW }).opt, null, 'only the word alone counts');
  assert.equal(phone.inboundText(db, { from: CALLER, body: 'START', ref: 'SM4', now: NOW }).opt, 'in');
  assert.equal(phone.isOptedOut(db, CALLER), false);
  assert.equal(db.all("SELECT action FROM audit WHERE action LIKE 'sms.%' ORDER BY id").map((a) => a.action).join(','), 'sms.opt_out,sms.opt_in');
});

test('a flood of texts from one number is capped', () => {
  const db = withTwilio(fresh());
  for (let i = 0; i < phone.INBOUND_PER_HOUR; i++) assert.equal(phone.inboundText(db, { from: CALLER, body: 'hi ' + i, ref: 'SMx' + i, now: NOW }).stored, true);
  assert.equal(phone.inboundText(db, { from: CALLER, body: 'one more', ref: 'SMy', now: NOW }).reason, 'too_many');
  assert.equal(phone.inboundText(db, { from: CALLER, body: 'next hour', ref: 'SMz', now: NOW + HOUR }).stored, true);
});

test('an opt out survives clean up and delete all, so it keeps working', () => {
  const db = withTwilio(fresh());
  phone.inboundText(db, { from: CALLER, body: 'STOP', ref: 'SM1', now: NOW });
  phone.inboundText(db, { from: '+447700900999', body: 'hello', ref: 'SM2', now: NOW });
  privacy.deleteAllConversations(db, 'owner', NOW);
  assert.equal(phone.isOptedOut(db, CALLER), true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM contacts').n, 1, 'only the opted out number is kept');
  privacy.prune(db, NOW + 400 * 24 * HOUR);
  assert.equal(phone.isOptedOut(db, CALLER), true);
});

// ---------- the routes ----------

test('POST /api/twilio/voice rings the shop phone and asks Twilio to report back', async () => {
  const c = client();
  const res = await c.post('/api/twilio/voice', { CallSid: 'CA1', From: CALLER, To: NUMBER, AccountSid: SID });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/xml/);
  assert.equal(await res.text(), '<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="20" action="https://shop.example/api/twilio/dial" method="POST"><Number>+905321112233</Number></Dial></Response>');
});

test('the Twilio routes refuse a bad signature, a GET, and work only when phone is switched on', async () => {
  const c = client();
  assert.equal((await c.post('/api/twilio/sms', smsIn('hi'), { signature: 'forged' })).status, 403);
  assert.equal((await c.post('/api/twilio/dial', missedCall(), { token: 'guessed' })).status, 403);
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM messages').n, 0, 'nothing stored');
  assert.equal(c.twilio.sent.length, 0, 'nothing sent');
  const get = await c.app.handle(new Request(ORIGIN + '/api/twilio/voice'), null, '');
  assert.equal(get.status, 405);
  const off = client({ db: fresh() });
  assert.equal((await off.post('/api/twilio/voice', { From: CALLER })).status, 404);
});

test('end to end: a missed call texts the caller once, an answered call texts no one, the reply reaches staff', async () => {
  const c = client();
  assert.equal(await (await c.post('/api/twilio/dial', missedCall('completed'))).text(), '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  assert.equal(c.twilio.sent.length, 0);
  assert.equal((await c.post('/api/twilio/dial', missedCall('no-answer'))).status, 200);
  assert.equal(c.twilio.sent.length, 1);
  assert.match(c.twilio.sent[0].form.Body, /automated text from Fix It Corner/);
  c.clock.t += HOUR;
  await c.post('/api/twilio/dial', missedCall('busy'));
  assert.equal(c.twilio.sent.length, 1, 'still one text inside the period');

  const res = await c.post('/api/twilio/sms', smsIn('Can you fix an S23 screen today?'));
  assert.equal(await res.text(), '<?xml version="1.0" encoding="UTF-8"?><Response></Response>', 'no automatic reply');

  assert.equal((await c.staff('POST', '/api/staff/setup', OWNER)).status, 200);
  const list = (await c.staff('GET', '/api/staff/conversations')).data.conversations;
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].channel, list[0].status, list[0].contact.phone], ['sms', 'needs_human', CALLER]);
  assert.equal(list[0].last_message.text, 'Can you fix an S23 screen today?');
});

test('staff reply to a text conversation by text, never to a number that said STOP', async () => {
  const c = client();
  await c.post('/api/twilio/sms', smsIn('Is my phone ready?'));
  await c.staff('POST', '/api/staff/setup', OWNER);
  const id = (await c.staff('GET', '/api/staff/conversations')).data.conversations[0].id;
  const ok = await c.staff('POST', '/api/staff/conversations/' + id + '/reply', { text: 'Yes, ready after 3pm.' });
  assert.equal(ok.status, 200);
  assert.equal(c.twilio.sent.length, 1);
  assert.deepEqual(c.twilio.sent[0].form, { To: CALLER, From: NUMBER, Body: 'Yes, ready after 3pm.' });
  assert.equal(ok.data.conversation.status, 'staff');

  await c.post('/api/twilio/sms', smsIn('STOP', 'SM101'));
  const refused = await c.staff('POST', '/api/staff/conversations/' + id + '/reply', { text: 'Sorry to bother you' });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /STOP/);
  assert.equal(c.twilio.sent.length, 1);
});

test('a staff text Twilio refuses is not stored as sent', async () => {
  const c = client({ fail: true });
  await c.post('/api/twilio/sms', smsIn('hello'));
  await c.staff('POST', '/api/staff/setup', OWNER);
  const id = (await c.staff('GET', '/api/staff/conversations')).data.conversations[0].id;
  const r = await c.staff('POST', '/api/staff/conversations/' + id + '/reply', { text: 'Hi there' });
  assert.equal(r.status, 502);
  assert.match(r.data.error, /Not sent/);
  assert.ok(!store.getMessages(c.db, id).some((m) => m.role === 'staff'));
  // With Twilio switched off a text conversation cannot be answered by text.
  settings.updateSettings(c.db, { telephony: 'none' });
  assert.equal((await c.staff('POST', '/api/staff/conversations/' + id + '/reply', { text: 'Hi there' })).status, 409);
});

test('the Settings page has a Phone card with the two Twilio addresses and no token', () => {
  const view = { settings: { ...settings.defaults(), telephony: 'twilio', twilio_auth_token: 'set' }, hours: [], closures: [], price_list: {}, retention: {}, phone: { missing: ['Your Twilio number'] }, origin: 'https://fix.example' };
  const html = ui.renderSettings(view);
  assert.match(html, /Phone: missed call text back/);
  assert.match(html, /<code>https:\/\/fix\.example\/api\/twilio\/voice<\/code>/);
  assert.match(html, /<code>https:\/\/fix\.example\/api\/twilio\/sms<\/code>/);
  assert.match(html, /Still needed: Your Twilio number\./);
  assert.match(html, /id="s-twilio_auth_token"[^>]*placeholder="Saved\. Leave empty to keep it\."/);
  assert.doesNotMatch(html, /id="s-twilio_auth_token"[^>]*value=/);
  assert.doesNotMatch(html, /coming later/);
});
