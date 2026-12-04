'use strict';
// Streaming of chat replies: the agent's progress steps, the event stream from
// POST /api/chat/send, and the widget client reading it. The rule under test:
// progress shows at once, but nothing unchecked reaches the visitor, because
// the stream carries only fixed step words and then the checked result.
// No network, no real model, no browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const agent = require('../src/agent.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const pl = require('../src/pricelist.js');
const guard = require('../src/guard.js');
const widget = require('../public/widget.js');

const NOW = '2026-11-23T07:00:00.000Z'; // Monday 10:00 in Istanbul
const BASE = 'https://shop.example.workers.dev';

function seededDb() {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul', handoff_unknown_limit: 2 });
  store.saveHours(db, [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' })));
  const rows = pl.parsePriceList('device,repair,price,minutes\nGalaxy S23,screen,189,90\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  return db;
}

function mock(script) {
  let i = 0;
  const calls = [];
  return {
    calls,
    async chat(req) {
      calls.push(req);
      const step = script[Math.min(i++, script.length - 1)];
      if (step instanceof Error) throw step;
      return step;
    },
  };
}
const tool = (name, args) => ({ text: '', toolCalls: [{ id: name, name, arguments: args }], usage: { input: 1, output: 1 } });
const say = (text) => ({ text, toolCalls: [], usage: { input: 1, output: 1 } });
const quoteScript = () => [tool('quote_repair', { device: 'Galaxy S23', repair: 'screen' }), say('A Galaxy S23 screen is $189.')];

function parseEvents(text) {
  return text.split('\n\n').filter((b) => b.trim() && !b.startsWith(':')).map((b) => {
    const event = (b.match(/^event: (.+)$/m) || [])[1];
    const data = (b.match(/^data: (.+)$/m) || [])[1];
    return { event, data: JSON.parse(data) };
  });
}

function setup(provider) {
  const db = seededDb();
  const app = appMod.createApp({ db, provider, now: () => NOW });
  const post = (p, body, accept, ip = '203.0.113.5') => {
    const headers = { 'content-type': 'application/json' };
    if (accept) headers.accept = accept;
    return app.handle(new Request('https://shop.example' + p, { method: 'POST', headers, body: JSON.stringify(body) }), null, ip);
  };
  const start = async () => (await (await post('/api/chat/start', {})).json()).token;
  return { db, app, post, start };
}

test('the agent reports fixed progress steps in order, and never the data behind them', async () => {
  const db = seededDb();
  const { conversation } = agent.startChat(db, { channel: 'chat', channel_ref: 'c'.repeat(32) }, NOW);
  const steps = [];
  const r = await agent.handleMessage(db, mock(quoteScript()), { conversation_id: conversation.id, text: 'S23 screen price?', now: NOW, onStep: (s) => steps.push(s) });
  assert.equal(r.reply, 'A Galaxy S23 screen is $189.');
  assert.deepEqual(steps, [{ step: 'thinking' }, { step: 'looking_up', topic: 'prices' }, { step: 'thinking' }, { step: 'checking' }]);
  assert.doesNotMatch(JSON.stringify(steps), /189|S23|Galaxy/);
});

test('every agent tool has a step topic, and topics are plain fixed words', () => {
  assert.deepEqual(Object.keys(agent.STEP_TOPICS).sort(), [...agent.TOOL_NAMES].sort());
  for (const t of Object.values(agent.STEP_TOPICS)) assert.match(t, /^[a-z]+$/);
  assert.ok(Object.isFrozen(agent.STEP_TOPICS));
});

test('a failing step listener does not stop the reply from being made and stored', async () => {
  const db = seededDb();
  const { conversation } = agent.startChat(db, { channel: 'chat', channel_ref: 'd'.repeat(32) }, NOW);
  const r = await agent.handleMessage(db, mock(quoteScript()), { conversation_id: conversation.id, text: 'price?', now: NOW, onStep: () => { throw new Error('connection closed'); } });
  assert.equal(r.reply, 'A Galaxy S23 screen is $189.');
  assert.ok(store.getMessages(db, conversation.id).some((m) => m.role === 'assistant' && m.body === r.reply));
});

test('with Accept: text/event-stream, send streams steps and then the same result as JSON', async () => {
  const one = setup(mock(quoteScript()));
  const res = await one.post('/api/chat/send', { token: await one.start(), text: 'How much for a Galaxy S23 screen?' }, 'text/event-stream');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const text = await res.text();
  assert.ok(text.startsWith(': ok\n\n'), 'a comment goes out first so the visitor sees progress at once');
  const events = parseEvents(text);
  assert.deepEqual(events.map((e) => e.event), ['step', 'step', 'step', 'step', 'done']);
  assert.deepEqual(events[1].data, { step: 'looking_up', topic: 'prices' });
  // Only the done event may hold the reply, after the guard.
  for (const e of events.slice(0, -1)) assert.doesNotMatch(JSON.stringify(e.data), /189|\$|Galaxy/);

  const two = setup(mock(quoteScript()));
  const plain = await (await two.post('/api/chat/send', { token: await two.start(), text: 'How much for a Galaxy S23 screen?' })).json();
  const done = events[events.length - 1].data;
  assert.equal(done.reply, plain.reply);
  assert.equal(done.status, plain.status);
  assert.deepEqual(done.messages.map((m) => [m.role, m.text]), plain.messages.map((m) => [m.role, m.text]));
});

test('the app passes on only known step words, whatever the agent hands it', async (t) => {
  // Swap in an agent that tries to leak data through a step, then load a fresh app.
  const agentPath = require.resolve('../src/agent.js');
  const appPath = require.resolve('../src/app.js');
  const cached = require.cache[agentPath];
  const real = cached.exports;
  cached.exports = Object.freeze({
    ...real,
    async handleMessage(db, provider, opts) {
      opts.onStep({ step: 'looking_up', topic: 'prices', price: 189 });
      opts.onStep({ step: 'looking_up', topic: 'Galaxy S23 is $189' });
      opts.onStep({ step: 'draft', text: '$189' });
      return real.handleMessage(db, provider, opts);
    },
  });
  delete require.cache[appPath];
  const freshApp = require('../src/app.js');
  t.after(() => { cached.exports = real; delete require.cache[appPath]; require('../src/app.js'); });
  const db = seededDb();
  const app = freshApp.createApp({ db, provider: mock([say('Hello there.')]), now: () => NOW });
  const post = (p, body, accept) => app.handle(new Request('https://shop.example' + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(accept ? { accept } : {}) }, body: JSON.stringify(body) }), null, '203.0.113.5');
  const token = (await (await post('/api/chat/start', {})).json()).token;
  const events = parseEvents(await (await post('/api/chat/send', { token, text: 'hi' }, 'text/event-stream')).text());
  const steps = events.filter((e) => e.event === 'step').map((e) => e.data);
  assert.deepEqual(steps.slice(0, 2), [{ step: 'looking_up', topic: 'prices' }, { step: 'looking_up' }]);
  assert.doesNotMatch(JSON.stringify(steps), /189|draft|Galaxy/);
});

test('a made-up price is still stopped when streaming: the stream ends with the safe reply', async () => {
  const { post, start, db } = setup(mock([say('A Galaxy S23 screen is $99.'), say('Only $99 today.')]));
  const events = parseEvents(await (await post('/api/chat/send', { token: await start(), text: 'S23 screen?' }, 'text/event-stream')).text());
  const done = events[events.length - 1];
  assert.equal(done.event, 'done');
  assert.equal(done.data.reply, guard.SAFE_REPLY);
  assert.doesNotMatch(JSON.stringify(events), /\$99/);
  // The blocked drafts stay on the staff side.
  assert.ok(db.all("SELECT body FROM messages WHERE role = 'system'").some((m) => /\$99/.test(m.body)));
});

test('refused messages get a plain JSON error with their status code even when a stream is asked for', async () => {
  const { post, start } = setup(mock([say('Hello')]));
  const token = await start();
  const missing = await post('/api/chat/send', { token: 'b'.repeat(32), text: 'hi' }, 'text/event-stream');
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type'), /application\/json/);
  assert.equal((await post('/api/chat/send', { token, text: '  ' }, 'text/event-stream')).status, 400);
  for (let i = 0; i < appMod.LIMITS.send_per_ip_hour; i++) {
    await post('/api/chat/send', { token, text: 'hi ' + i }, 'text/event-stream', '198.51.100.8').then((r) => r.text());
  }
  const limited = await post('/api/chat/send', { token, text: 'one more' }, 'text/event-stream', '198.51.100.8');
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Too many/);
});

test('an unexpected failure ends the stream with a plain error that shows no details', async () => {
  const db = seededDb();
  const app = appMod.createApp({ db, provider: () => { throw new Error('secret internal detail'); }, now: () => NOW });
  const post = (p, body, accept) => app.handle(new Request('https://shop.example' + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(accept ? { accept } : {}) }, body: JSON.stringify(body) }), null, '203.0.113.5');
  const token = (await (await post('/api/chat/start', {})).json()).token;
  const text = await (await post('/api/chat/send', { token, text: 'hi' }, 'text/event-stream')).text();
  const events = parseEvents(text);
  assert.deepEqual(events.map((e) => e.event), ['error']);
  assert.equal(events[0].data.error, 'Something went wrong. Please try again.');
  assert.doesNotMatch(text, /secret/);
});

test('when the visitor goes away mid-stream the reply is still made and stored', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const provider = { async chat() { await gate; return say('Yes, we can help with that.'); } };
  const { post, start, db } = setup(provider);
  const token = await start();
  const res = await post('/api/chat/send', { token, text: 'Open today?' }, 'text/event-stream');
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  release();
  for (let i = 0; i < 20 && !db.get("SELECT id FROM messages WHERE role = 'assistant' AND body LIKE 'Yes, we can help%'"); i++) await new Promise((r) => setTimeout(r, 5));
  const h = await (await post('/api/chat/history', { token })).json();
  assert.deepEqual(h.messages.map((m) => m.role), ['assistant', 'customer', 'assistant']);
  assert.equal(h.messages[2].text, 'Yes, we can help with that.');
});

test('the stream never names a parts supplier, even for a booking', async () => {
  const script = [
    tool('book_repair', { starts_at: '2026-11-24T10:00', device: 'Galaxy S23', repair: 'screen', name: 'Deniz', phone: '+90 555 000 0000' }),
    say('You are booked.'),
  ];
  const { post, start } = setup(mock(script));
  const text = await (await post('/api/chat/send', { token: await start(), text: 'Book me in' }, 'text/event-stream')).text();
  assert.doesNotMatch(text, /parts4cells|supplier|utm_/i);
  assert.ok(parseEvents(text).some((e) => e.event === 'step' && e.data.topic === 'booking'));
});

// The widget client against the real handler, the way a browser would use it.
function widgetSetup(provider) {
  const s = setup(provider);
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return s.app.handle(new Request(url, init), null, '203.0.113.7');
  };
  const memory = new Map();
  const storage = { getItem: (k) => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
  return { ...s, fetch, calls, storage };
}

test('the widget asks for a stream only when it listens for steps, and shows each step', async () => {
  const { fetch, calls, storage } = widgetSetup(mock(quoteScript()));
  const c = widget.createClient({ base: BASE, fetch, storage });
  await c.start();
  const steps = [];
  assert.deepEqual(await c.send('How much for a Galaxy S23 screen?', (s) => steps.push(widget.stepText(s))), {});
  assert.deepEqual(steps, ['The assistant is replying...', 'Checking the price list...', 'The assistant is replying...', 'Checking the answer...']);
  assert.deepEqual(c.state.messages.map((m) => m.role), ['assistant', 'customer', 'assistant']);
  assert.equal(c.state.messages[2].text, 'A Galaxy S23 screen is $189.');
  const sent = calls[calls.length - 1].init;
  assert.match(sent.headers.Accept, /text\/event-stream/);
  assert.equal(sent.credentials, 'omit');
  assert.equal(calls[0].init.headers.Accept, undefined);
});

test('the widget reads events split anywhere, including inside a character', async () => {
  const done = { reply: 'Caf' + String.fromCharCode(233) + ' open', status: 'open', messages: [{ id: 2, role: 'customer', text: 'hi' }, { id: 3, role: 'assistant', text: 'Caf' + String.fromCharCode(233) + ' open' }] };
  const body = ': ok\r\n\r\nevent: step\r\ndata: {"step":"looking_up","topic":"hours"}\r\n\r\nevent: done\ndata: ' + JSON.stringify(done) + '\n\n';
  const bytes = new TextEncoder().encode(body);
  const fetch = async (url) => {
    if (url.endsWith('/start')) return new Response(JSON.stringify({ token: 'a'.repeat(32), status: 'open', messages: [{ id: 1, role: 'assistant', text: 'Hello' }] }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    const stream = new ReadableStream({
      start(ctl) { for (let i = 0; i < bytes.length; i++) ctl.enqueue(bytes.slice(i, i + 1)); ctl.close(); },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const c = widget.createClient({ base: BASE, fetch, storage: null });
  await c.start();
  const steps = [];
  assert.deepEqual(await c.send('hi', (s) => steps.push(s)), {});
  assert.deepEqual(steps, [{ step: 'looking_up', topic: 'hours' }]);
  assert.equal(c.state.messages[2].text, 'Caf' + String.fromCharCode(233) + ' open');
});

test('an app that answers with JSON still works when the widget asks for a stream', async () => {
  const fetch = async (url) => new Response(JSON.stringify(url.endsWith('/start')
    ? { token: 'a'.repeat(32), status: 'open', messages: [] }
    : { reply: 'Hi', status: 'open', messages: [{ id: 1, role: 'customer', text: 'hi' }, { id: 2, role: 'assistant', text: 'Hi' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const c = widget.createClient({ base: BASE, fetch, storage: null });
  const steps = [];
  assert.deepEqual(await c.send('hi', (s) => steps.push(s)), {});
  assert.deepEqual(steps, []);
  assert.deepEqual(c.state.messages.map((m) => m.text), ['hi', 'Hi']);
});

test('a cut-off stream checks history: the reply that was stored is shown, otherwise an error', async () => {
  const cut = () => new Response(': ok\n\nevent: step\ndata: {"step":"thinking"}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const start = () => new Response(JSON.stringify({ token: 'a'.repeat(32), status: 'open', messages: [{ id: 1, role: 'assistant', text: 'Hello' }] }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  const history = (messages) => new Response(JSON.stringify({ status: 'open', messages }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const make = (stored) => async (url) => (url.endsWith('/start') ? start() : url.endsWith('/send') ? cut() : history(stored));

  const answered = widget.createClient({ base: BASE, fetch: make([{ id: 2, role: 'customer', text: 'hi' }, { id: 3, role: 'assistant', text: 'Hi there' }]), storage: null });
  await answered.start();
  assert.deepEqual(await answered.send('hi', () => {}), {});
  assert.equal(answered.state.messages[2].text, 'Hi there');

  const pending = widget.createClient({ base: BASE, fetch: make([{ id: 2, role: 'customer', text: 'hi' }]), storage: null });
  await pending.start();
  assert.deepEqual(await pending.send('hi', () => {}), { later: true });

  const lost = widget.createClient({ base: BASE, fetch: make([]), storage: null });
  await lost.start();
  const r = await lost.send('hi', () => {});
  assert.match(r.error, /cut off/);
});

test('an error event comes back as plain words', async () => {
  const fetch = async (url) => (url.endsWith('/start')
    ? new Response(JSON.stringify({ token: 'a'.repeat(32), status: 'open', messages: [] }), { status: 201, headers: { 'Content-Type': 'application/json' } })
    : new Response('event: error\ndata: {"error":"Something went wrong. Please try again."}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  const c = widget.createClient({ base: BASE, fetch, storage: null });
  await c.start();
  assert.deepEqual(await c.send('hi', () => {}), { error: 'Something went wrong. Please try again.' });
});

test('every step word the app can send has a line in the widget, in plain words', () => {
  for (const topic of Object.values(agent.STEP_TOPICS)) {
    assert.notEqual(widget.stepText({ step: 'looking_up', topic }), widget.STEP_TEXT.thinking, 'no widget text for ' + topic);
  }
  for (const s of appMod.STREAM_STEPS) assert.equal(typeof widget.stepText({ step: s }), 'string');
  assert.equal(widget.stepText({ step: 'looking_up', topic: '__proto__' }), widget.STEP_TEXT.thinking);
  assert.equal(widget.stepText({ step: 'looking_up', topic: 'toString' }), widget.STEP_TEXT.thinking);
  assert.equal(widget.stepText(null), widget.STEP_TEXT.thinking);
  for (const t of Object.values(widget.STEP_TEXT)) {
    assert.match(t, /^[A-Z][A-Za-z ]+\.\.\.$/);
    assert.doesNotMatch(t, /supplier|parts4cells/i);
  }
});
