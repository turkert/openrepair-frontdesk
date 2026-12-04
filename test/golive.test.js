'use strict';
// The go-live check (src/golive.js): until a shop has an AI model, a price
// list, opening hours and a saved disclosure, customers get a take-a-message
// reply written in code, the model is never called, and staff see what is
// missing. Mocked AI provider, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const agent = require('../src/agent.js');
const golive = require('../src/golive.js');
const guard = require('../src/guard.js');
const parts = require('../src/parts.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const pl = require('../src/pricelist.js');
const staffApp = require('../public/app.js');

const NOW = '2026-11-23T07:00:00.000Z';
const HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }));
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';

const emptyDb = () => createDb(nodeDriver(':memory:')).migrate();
const addPrices = (db) => store.savePriceList(db, pl.previewUpload([], pl.parsePriceList('device,repair,price\nGalaxy S23,screen,189\n').rows, 'replace').result, 'owner', NOW);

function readyShop() {
  const db = emptyDb();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', timezone: 'Europe/Istanbul', disclosure: settings.DEFAULT_DISCLOSURE });
  store.saveHours(db, HOURS);
  addPrices(db);
  return db;
}

function counting(text = 'Hello, how can I help?') {
  const p = { calls: 0, async chat() { p.calls++; return { text, toolCalls: [], usage: { input: 1, output: 1 } }; } };
  return p;
}

const keys = (r) => r.missing.map((m) => m.key);

test('an empty shop is missing all four items, in a fixed order', () => {
  const r = golive.check(emptyDb(), { providerSet: false });
  assert.equal(r.ready, false);
  assert.deepEqual(keys(r), ['ai_provider', 'price_list', 'opening_hours', 'disclosure']);
  for (const m of r.missing) assert.match(m.text, /Settings\.$/);
});

test('each item clears on its own, and the disclosure counts once saved, even unchanged', () => {
  const db = emptyDb();
  assert.deepEqual(keys(golive.check(db, { providerSet: true })), ['price_list', 'opening_hours', 'disclosure']);
  addPrices(db);
  assert.deepEqual(keys(golive.check(db, { providerSet: true })), ['opening_hours', 'disclosure']);
  store.saveHours(db, HOURS);
  assert.deepEqual(keys(golive.check(db, { providerSet: true })), ['disclosure']);
  // Saving other settings does not count. The default disclosure is shown but
  // not yet saved by the shop.
  settings.updateSettings(db, { shop_name: 'Fix It Corner', greeting: 'Hello.' });
  assert.deepEqual(keys(golive.check(db, { providerSet: true })), ['disclosure']);
  assert.equal(settings.getSettings(db).disclosure, settings.DEFAULT_DISCLOSURE);
  settings.updateSettings(db, { disclosure: settings.DEFAULT_DISCLOSURE });
  assert.deepEqual(golive.check(db, { providerSet: true }), { ready: true, missing: [] });
  // Only an explicit true counts as a provider.
  assert.deepEqual(keys(golive.check(db, {})), ['ai_provider']);
  assert.deepEqual(keys(golive.check(db, { providerSet: 'yes' })), ['ai_provider']);
});

test('before go-live the model is never called: a message is taken and the chat goes to staff', async () => {
  const db = emptyDb();
  settings.updateSettings(db, { disclosure: settings.DEFAULT_DISCLOSURE });
  store.saveHours(db, HOURS); // no price list yet
  const provider = counting();
  const { conversation } = agent.startChat(db, { channel: 'chat', channel_ref: 'v1' }, NOW);
  const one = await agent.handleMessage(db, provider, { conversation_id: conversation.id, text: 'How much for an S23 screen?', now: NOW });
  assert.equal(one.reply, golive.SETUP_REPLY);
  assert.equal(one.status, 'needs_human');
  const two = await agent.handleMessage(db, provider, { conversation_id: conversation.id, text: 'Deniz, deniz@example.com', now: NOW });
  assert.equal(two.reply, golive.SETUP_FOLLOWUP);
  assert.equal(provider.calls, 0);
  const taken = store.listInboxMessages(db, { open: true });
  assert.equal(taken.length, 1, 'one message taken per chat, not one per line');
  assert.equal(taken[0].body, 'How much for an S23 screen?');
  assert.equal(taken[0].conversation_id, conversation.id);
  // Staff see every line in the conversation itself.
  const bodies = store.getMessages(db, conversation.id).filter((m) => m.role === 'customer').map((m) => m.body);
  assert.deepEqual(bodies, ['How much for an S23 screen?', 'Deniz, deniz@example.com']);
  // Not counted as an unanswered reply.
  assert.equal(store.getConversation(db, conversation.id).unknown_count, 0);
});

test('a ready shop calls the model, and removing the price list goes back to taking messages', async () => {
  const db = readyShop();
  const provider = counting();
  const a = agent.startChat(db, { channel: 'chat', channel_ref: 'v1' }, NOW).conversation;
  const r = await agent.handleMessage(db, provider, { conversation_id: a.id, text: 'Hi', now: NOW });
  assert.equal(provider.calls, 1);
  assert.equal(r.reply, 'Hello, how can I help?');
  store.savePriceList(db, [], 'owner', NOW);
  const b = agent.startChat(db, { channel: 'chat', channel_ref: 'v2' }, NOW).conversation;
  const r2 = await agent.handleMessage(db, provider, { conversation_id: b.id, text: 'Hi', now: NOW });
  assert.equal(provider.calls, 1);
  assert.equal(r2.reply, golive.SETUP_REPLY);
});

test('staff who took over still reply themselves before go-live: the assistant stays quiet', async () => {
  const db = emptyDb();
  const { conversation } = agent.startChat(db, { channel: 'chat', channel_ref: 'v1' }, NOW);
  store.setConversationStatus(db, conversation.id, 'staff', 'owner', NOW);
  const r = await agent.handleMessage(db, counting(), { conversation_id: conversation.id, text: 'Hello?', now: NOW });
  assert.equal(r.reply, null);
});

test('the take-a-message texts pass the reply guard and name no supplier, price or time', () => {
  for (const text of [golive.SETUP_REPLY, golive.SETUP_FOLLOWUP]) {
    assert.doesNotMatch(text, /\d/);
    assert.equal(parts.namesSupplier(text), false);
    const checked = guard.checkReply(text, { toolResults: [], shopTexts: [] });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    assert.doesNotMatch(text, /[–—]/);
  }
});

test('there is no setting, environment name or switch that skips the check', () => {
  for (const k of ['golive', 'go_live', 'skip_golive', 'golive_skip', 'force_live', 'live']) {
    assert.throws(() => settings.updateSettings(emptyDb(), { [k]: true }), /is not a setting/);
  }
  assert.ok(!settings.KEYS.some((k) => /live/.test(k)));
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'golive.js'), 'utf8');
  assert.doesNotMatch(src, /process\.env|getSettings|settings\./);
});

async function staffClient(db, provider) {
  const app = appMod.createApp({ db, provider, now: () => Date.parse(NOW), appScript: STAFF_SCRIPT, passwordIterations: 10000 });
  let cookie = '';
  const call = async (method, p, body) => {
    const init = { method, headers: { origin: 'https://shop.example' } };
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, '203.0.113.5');
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  return { call };
}

test('staff see what is missing; the public health check shows only whether the shop is ready', async () => {
  const db = emptyDb();
  const c = await staffClient(db, null);
  let r = await c.call('GET', '/api/staff/golive');
  assert.equal(r.status, 401);
  r = await c.call('POST', '/api/staff/setup', { name: 'Owner', email: 'owner@example.com', password: 'a long enough password' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await c.call('GET', '/api/staff/golive');
  assert.equal(r.status, 200);
  assert.deepEqual(keys(r.data), ['ai_provider', 'price_list', 'opening_hours', 'disclosure']);
  const h = await c.call('GET', '/api/health');
  assert.equal(h.data.assistant.ready, false);
  assert.equal('missing' in h.data.assistant, false);

  const ready = readyShop();
  const c2 = await staffClient(ready, counting());
  await c2.call('POST', '/api/staff/setup', { name: 'Owner', email: 'owner@example.com', password: 'a long enough password' });
  r = await c2.call('GET', '/api/staff/golive');
  assert.deepEqual(r.data, { ready: true, missing: [] });
  assert.equal((await c2.call('GET', '/api/health')).data.assistant.ready, true);
});

test('the staff app lists what is missing, escaped, with a Settings link for admins only', () => {
  assert.equal(staffApp.renderGoLive({ ready: true, missing: [] }), '');
  assert.equal(staffApp.renderGoLive(null), '');
  const g = { ready: false, missing: [{ key: 'price_list', text: 'Upload <b>your</b> price list in Settings.' }] };
  const admin = staffApp.renderGoLive(g, { isAdmin: true });
  assert.match(admin, /Before the assistant answers customers/);
  assert.match(admin, /data-missing="price_list"/);
  assert.match(admin, /&lt;b&gt;your&lt;\/b&gt;/);
  assert.match(admin, /href="#\/settings"/);
  const staff = staffApp.renderGoLive(g, { isAdmin: false });
  assert.doesNotMatch(staff, /href=/);
  assert.match(staff, /Ask an admin/);
  assert.doesNotMatch(admin + staff, /[–—]/);
});
