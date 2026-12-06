'use strict';
// The assistant loop with a mocked AI provider. See src/agent.js.
// No real model, phone number or network is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const agent = require('../src/agent.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const guard = require('../src/guard.js');
const pl = require('../src/pricelist.js');
const reg = require('../src/connectors/registry.js');

// Monday 2026-11-23, 10:00 in Istanbul.
const NOW = '2026-11-23T07:00:00.000Z';
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));

function shop() {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul', handoff_unknown_limit: 2 });
  store.saveHours(db, HOURS);
  const rows = pl.parsePriceList('device,repair,price,minutes,in_stock\nGalaxy S23,screen,189,90,yes\niPhone 13 Pro,battery,79,45,\niPhone 13 mini,battery,69,45,\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  return db;
}

// A provider that answers from a script and records every request it gets.
function mock(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async chat(req) {
      calls.push(JSON.parse(JSON.stringify(req)));
      const step = script[Math.min(i++, script.length - 1)];
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step(req) : step;
    },
  };
}
const tool = (name, args, id) => ({ text: '', toolCalls: [{ id: id || name, name, arguments: args }], usage: { input: 100, output: 10 } });
const say = (text) => ({ text, toolCalls: [], usage: { input: 100, output: 20 } });

function chat(db) {
  return agent.startChat(db, { channel: 'chat', channel_ref: 'visitor-1' }, NOW).conversation.id;
}

test('there are exactly the seven planned tools, and none is about a supplier', () => {
  assert.deepEqual([...agent.TOOL_NAMES], ['get_hours', 'quote_repair', 'list_slots', 'book_repair', 'check_status', 'take_message', 'handoff']);
  assert.ok(Object.isFrozen(agent.TOOLS));
  const text = JSON.stringify(agent.TOOLS) + agent.systemPrompt(settings.defaults());
  assert.doesNotMatch(text, /parts4cells|supplier|order_url|order link/i);
  // check_status can only look up by code, never by name or phone.
  const cs = agent.TOOLS.find((t) => t.name === 'check_status');
  assert.deepEqual(Object.keys(cs.parameters.properties), ['code']);
});

test('the opening line is sent by code and always says it is automated', () => {
  const db = shop();
  const { opening, conversation } = agent.startChat(db, { channel: 'chat', channel_ref: 'v' }, NOW);
  assert.match(opening, /automated assistant/);
  settings.updateSettings(db, { greeting: 'Hello!', disclosure: '' });
  assert.equal(agent.openingLine(settings.getSettings(db)), 'Hello! ' + settings.DEFAULT_DISCLOSURE);
  assert.equal(store.getMessages(db, conversation.id)[0].role, 'assistant');
  assert.equal(agent.openingLine({ greeting: 'Hi.', disclosure: '' }), 'Hi. ' + settings.DEFAULT_DISCLOSURE);
});

test('a provider must have chat, the ai_provider contract', () => {
  assert.throws(() => agent.assertProvider({}), /missing: chat/);
  assert.throws(() => agent.assertProvider(null), /missing: chat/);
  assert.deepEqual([...reg.CONTRACTS.ai_provider], ['chat']);
});

test('a quote: the tool runs in code and the returned price passes the guard', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([tool('quote_repair', { device: 'galaxy s23', repair: 'screen' }), say('A Galaxy S23 screen is $189.00 and takes 90 minutes.')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'How much for a Galaxy S23 screen?', now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.reply, 'A Galaxy S23 screen is $189.00 and takes 90 minutes.');
  assert.equal(r.rounds, 2);
  assert.deepEqual(r.usage, { input: 200, output: 30 });
  // The second request carries the tool result the code produced.
  const toolMsg = p.calls[1].messages.find((m) => m.role === 'tool');
  assert.equal(JSON.parse(toolMsg.content).options[0].price, '$189.00');
  assert.equal(p.calls[0].tools.length, 7);
  assert.match(p.calls[0].system, /Fix It Corner/);
  const roles = store.getMessages(db, id).map((m) => m.role);
  assert.deepEqual(roles, ['assistant', 'customer', 'tool', 'assistant']);
});

test('an invented price is retried once, then the safe reply goes out and staff see both drafts', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([tool('quote_repair', { device: 'Galaxy S23', repair: 'screen' }), say('That is $150.'), say('Around $149 then.')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'S23 screen price?', now: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.reply, guard.SAFE_REPLY);
  assert.equal(p.calls.length, 3);
  assert.match(p.calls[2].messages.at(-1).content, /not sent because/);
  assert.deepEqual(p.calls[2].tools, []);
  const blocked = store.getMessages(db, id).filter((m) => m.role === 'system');
  assert.equal(blocked.length, 2);
  assert.match(blocked[0].body, /\$150/);
  assert.equal(store.getConversation(db, id).unknown_count, 1);
  assert.equal(r.status, 'open');
  // Blocked drafts are never shown to the model on the next turn.
  const p2 = mock([say('I do not know, can I take a message?')]);
  await agent.handleMessage(db, p2, { conversation_id: id, text: 'ok', now: NOW });
  assert.doesNotMatch(JSON.stringify(p2.calls[0].messages), /\$150|\$149|Blocked draft/);
});

test('a second unanswered reply hands the conversation to staff', async () => {
  const db = shop();
  const id = chat(db);
  for (let i = 0; i < 2; i++) {
    await agent.handleMessage(db, mock([say('We fix it in 20 minutes.')]), { conversation_id: id, text: 'how long?', now: NOW });
  }
  const c = store.getConversation(db, id);
  assert.equal(c.unknown_count, 2);
  assert.equal(c.status, 'needs_human');
});

test('a booking: the model never sees the part or order link, staff always do', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([
    tool('list_slots', { date: '2026-11-23', device: 'Galaxy S23', repair: 'screen' }),
    tool('book_repair', { starts_at: '2026-11-23T10:00:00Z', device: 'Galaxy S23', repair: 'screen', name: 'Ayse', phone: '+90 555 000 0001' }),
    (req) => say('You are booked for ' + JSON.parse(req.messages.at(-1).content).text + '.'),
  ]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'Book me in today at 13:00, Ayse, +90 555 000 0001', now: NOW });
  assert.equal(r.ok, true, JSON.stringify(store.getMessages(db, id)));
  assert.match(r.reply, /^You are booked for Mon 23 Nov, 13:00\.$/);
  for (const req of p.calls) assert.doesNotMatch(JSON.stringify(req), /parts4cells|order_url|"part"/i);
  assert.doesNotMatch(JSON.stringify(store.getMessages(db, id)), /parts4cells|order_url/i);
  const [b] = store.listBookings(db);
  assert.equal(b.minutes, 90, 'repair minutes come from the price list');
  assert.equal(b.conversation_id, id);
  assert.match(b.part.order_url, /^https:\/\/parts4cells\.com\/.*utm_source=/);
});

test('saying booked without a booking is blocked', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([say('Done, you are booked!'), say('All booked, see you then.')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'book me', now: NOW });
  assert.equal(r.reply, guard.SAFE_REPLY);
  assert.equal(store.listBookings(db).length, 0);
});

test('a handoff word goes straight to staff without calling the model', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([say('should not be used')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'I want to talk to a human please', now: NOW });
  assert.equal(r.reply, agent.HANDOFF_REPLY);
  assert.equal(r.status, 'needs_human');
  assert.equal(p.calls.length, 0);
  // "humane" is not the word "human".
  const id2 = chat(db);
  const p2 = mock([say('I can help with that.')]);
  await agent.handleMessage(db, p2, { conversation_id: id2, text: 'is it humane', now: NOW });
  assert.equal(p2.calls.length, 1);
});

test('when staff have taken over, the assistant stays quiet', async () => {
  const db = shop();
  const id = chat(db);
  store.setConversationStatus(db, id, 'staff', 'owner', NOW);
  const p = mock([say('hi')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'hello?', now: NOW });
  assert.equal(r.reply, null);
  assert.equal(p.calls.length, 0);
  assert.equal(store.getMessages(db, id).at(-1).role, 'customer');
});

test('the handoff tool and take_message write for staff', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([
    { text: '', toolCalls: [{ id: 'a', name: 'take_message', arguments: '{"name":"Ali","contact":"+905550000002","message":"Call me about a tablet"}' }, { id: 'b', name: 'handoff', arguments: { reason: 'tablet' } }] },
    say('I have passed your message to the team.'),
  ]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'Do you fix tablets? call me', now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'needs_human');
  const [m] = store.listInboxMessages(db);
  assert.equal(m.body, 'Call me about a tablet');
  assert.equal(m.conversation_id, id);
});

test('check_status finds a ticket by code only and returns only status and ready date', async () => {
  const db = shop();
  db.run("INSERT INTO tickets (code, device, repair, status, ready_at, note) VALUES ('FX-1001', 'iPhone 13 Pro', 'battery', 'Ready for pickup', '2026-11-24', 'Customer said the phone was dropped')");
  assert.deepEqual(await agent.runTool(db, 'check_status', { code: 'fx-1001' }), { outcome: 'found', code: 'fx-1001', status: 'Ready for pickup', ready_at: '2026-11-24' });
  assert.equal((await agent.runTool(db, 'check_status', { code: '' })).outcome, 'not_found');
  assert.equal((await agent.runTool(db, 'check_status', { name: 'Ali', phone: '+905550000002' })).outcome, 'not_found');
});

test('get_hours gives the week, upcoming closed dates and the shop contact', async () => {
  const db = shop();
  settings.updateSettings(db, { shop_address: '1 Main St', shop_phone: '+90 212 000 0000' });
  store.saveClosures(db, [{ date: '2026-11-01', note: 'past' }, { date: '2026-12-25', note: 'Holiday' }]);
  const h = await agent.runTool(db, 'get_hours', {}, { now: NOW });
  assert.equal(h.today, '2026-11-23');
  assert.equal(h.today_weekday, 'Monday');
  assert.equal(h.week[1].open, '09:00 to 18:00');
  assert.equal(h.week[0].open, 'closed');
  assert.deepEqual(h.closed_dates, [{ date: '2026-12-25', note: 'Holiday' }]);
  assert.equal(h.address, '1 Main St');
});

test('bad tool calls return an error result and never crash the turn', async () => {
  const db = shop();
  assert.deepEqual(await agent.runTool(db, 'order_part', {}), { outcome: 'error', error: 'unknown_tool' });
  assert.equal((await agent.runTool(db, 'book_repair', null)).outcome, 'error');
  assert.equal((await agent.runTool(db, 'take_message', { message: ' ' })).outcome, 'error');
  // A booking result straight from the tool already has no part in it.
  const booked = await agent.runTool(db, 'book_repair', { starts_at: '2026-11-24T10:00:00Z', device: 'Galaxy S23', repair: 'screen', name: 'Ali', phone: '+905550000002' }, { now: NOW });
  assert.equal(booked.outcome, 'booked');
  assert.equal('part' in booked.booking, false);
  assert.equal(store.listBookings(db)[0].part.supplier, 'Parts4Cells');
  const id = chat(db);
  const p = mock([tool('order_part', { q: 'screen' }), say('I can take a message for the team.')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'order me a part', now: NOW });
  assert.equal(r.ok, true);
  assert.match(p.calls[1].messages.at(-1).content, /unknown_tool/);
});

test('a model that only calls tools is stopped after the round limit', async () => {
  const db = shop();
  const id = chat(db);
  const p = mock([tool('get_hours', {})]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'hours?', now: NOW });
  assert.equal(p.calls.length, agent.MAX_TOOL_ROUNDS);
  assert.equal(r.reply, guard.SAFE_REPLY);
});

test('a provider error gives the safe reply and a note for staff', async () => {
  const db = shop();
  const id = chat(db);
  const r = await agent.handleMessage(db, mock([new Error('rate limited')]), { conversation_id: id, text: 'hi', now: NOW });
  assert.equal(r.reply, guard.SAFE_REPLY);
  assert.match(store.getMessages(db, id).find((m) => m.role === 'system').body, /rate limited/);
});

test('a price from an earlier turn is still allowed, because history keeps tool results', async () => {
  const db = shop();
  const id = chat(db);
  await agent.handleMessage(db, mock([tool('quote_repair', { device: 'iPhone 13', repair: 'battery' }), say('Which one: iPhone 13 Pro or iPhone 13 mini?')]), { conversation_id: id, text: 'iphone 13 battery?', now: NOW });
  await agent.handleMessage(db, mock([tool('quote_repair', { device: 'iPhone 13 mini', repair: 'battery' }), say('The iPhone 13 mini battery is $69.00.')]), { conversation_id: id, text: 'mini', now: NOW });
  const p = mock([say('Yes, $69.00 for the iPhone 13 mini battery.')]);
  const r = await agent.handleMessage(db, p, { conversation_id: id, text: 'so 69?', now: NOW });
  assert.equal(r.ok, true);
  const hist = p.calls[0].messages;
  assert.ok(hist.some((m) => m.role === 'tool' && /\$69\.00/.test(m.content)));
  // Every tool result in the history follows the call that asked for it.
  hist.forEach((m, i) => { if (m.role === 'tool') assert.ok(hist.slice(0, i).some((x) => (x.toolCalls || []).some((c) => c.id === m.tool_call_id))); });
  // What the customer wrote never makes a number allowed.
  const p2 = mock([say('Sure, $45 it is.'), say('Ok $45.')]);
  assert.equal((await agent.handleMessage(db, p2, { conversation_id: id, text: 'can you do $45?', now: NOW })).reply, guard.SAFE_REPLY);
});

test('the agent names no supplier and reads no environment variables', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8');
  assert.doesNotMatch(src, /parts4cells\.com|process\.env|globalThis\.env/i);
  const db = shop();
  assert.doesNotMatch(agent.systemPrompt(settings.getSettings(db)), /parts4cells|supplier/i);
});
