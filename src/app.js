'use strict';
// The whole app as one fetch-style handler: (Request) -> Response.
// src/worker.mjs (Cloudflare) is a thin wrapper around it, and the tests call it
// directly on Node with the same database code.
//
// Routes in this version:
//   GET  /health              ok or not, nothing else (for uptime checks)
//   GET  /api/health          the checks behind it: parts, database, assistant
//   POST /api/chat/start      start a chat, or resume one with the visitor token
//   POST /api/chat/send       one customer message in, one checked reply out.
//                             With "Accept: text/event-stream" the answer is a
//                             stream of progress events, then the same result.
//   POST /api/chat/history    the visible messages of a chat, for reloads and staff replies
//   POST /api/twilio/voice    Twilio: a call came in; ring the shop's own phone
//   POST /api/twilio/dial     Twilio: how that ringing ended; text the caller if missed
//   POST /api/twilio/sms      Twilio: a text came in; it goes to the staff inbox,
//                             and the assistant answers it when that is switched on
//                             (all three check the X-Twilio-Signature; see src/phone.js)
//   /api/staff/...            the staff API: sign in, inbox, takeover, bookings,
//                             parts panel, staff accounts (see src/staff.js)
//
// The chat routes are called by the widget from the shop's own website, which
// is another origin, so they answer CORS requests. They use no cookies: the
// visitor token travels in the request body and lives in the visitor's browser.
//
// The parts self check runs once when the app is created (the Durable Object
// start). A failed check turns health red; customer chat keeps working so the
// shop's customers are not hurt. See docs/PARTS.md.
//
// Nothing here reads environment variables. The provider, the optional setup
// code and the password hashing strength are handed in by the caller, and there
// is no option of any kind for the parts supplier.

const parts = require('./parts');
const agent = require('./agent');
const store = require('./store');
const { MIGRATIONS } = require('./db');
const { createAuth } = require('./auth');
const { createStaffApi } = require('./staff');
const golive = require('./golive');
const privacy = require('./privacy');
const testchat = require('./testchat');
const phone = require('./phone');
const smsreply = require('./smsreply');
const twilio = require('./connectors/twilio');
const settingsStore = require('./settings');

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'",
});

// Any website may embed the widget, so any origin may call the chat routes.
// No cookies or credentials are involved, which is what makes '*' safe here.
const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
});

// Fixed limits for now, counted inside the shop's own Durable Object. They keep
// one visitor or script from using up the shop's AI allowance. Making them
// editable is on the roadmap (spam and quote limits).
const LIMITS = Object.freeze({
  start_per_ip_hour: 20,
  send_per_ip_hour: 60,
  send_per_chat_day: 100,
});
const MAX_BODY = 4096;
const TOKEN_RE = /^[a-f0-9]{32}$/;
const VISIBLE_ROLES = Object.freeze(['customer', 'assistant', 'staff']);

const NO_PROVIDER = Object.freeze({
  // Used when the shop has not set up an AI provider yet. notSetUp keeps the
  // go-live check open (src/golive.js), so the model is never called.
  notSetUp: true,
  async chat() { throw new Error('No AI provider is set up yet. Choose one in Settings.'); },
});

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (status, value) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

function newToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Reads a small JSON object and refuses any field not in `allowed`, so nothing
// unexpected (a supplier field included) can be sent.
async function readBody(request, allowed) {
  const type = request.headers.get('content-type') || '';
  if (!/^application\/json\b/i.test(type)) throw new HttpError(415, 'Send JSON.');
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'Request too large.');
  let body;
  try { body = raw ? JSON.parse(raw) : {}; } catch (e) { throw new HttpError(400, 'Invalid JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object.');
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new HttpError(400, 'Unknown field: ' + unknown.join(', '));
  return body;
}

// Fixed window counter in the counters table. Old windows are removed as we go,
// so the table never keeps addresses for long.
function hit(db, key, windowMs, max, nowMs) {
  const start = new Date(Math.floor(nowMs / windowMs) * windowMs).toISOString();
  return db.tx(() => {
    db.run('DELETE FROM counters WHERE window_start < ?', new Date(nowMs - 2 * 86400000).toISOString());
    db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1', key, start);
    return db.get('SELECT count FROM counters WHERE key = ? AND window_start = ?', key, start).count <= max;
  });
}

function limit(db, key, windowMs, max, nowMs) {
  if (!hit(db, key, windowMs, max, nowMs)) throw new HttpError(429, 'Too many messages. Please try again later.');
}

// The latest chat of the visitor with this token, or null.
function chatFor(db, token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const contact = db.get('SELECT id FROM contacts WHERE channel = ? AND channel_ref = ?', 'chat', token);
  if (!contact) return null;
  return db.get("SELECT * FROM conversations WHERE contact_id = ? AND channel = 'chat' ORDER BY id DESC LIMIT 1", contact.id) || null;
}

// What the visitor may see: their own words, the assistant's replies and staff
// replies. Tool results and system notes stay on the staff side.
function visible(db, conversationId, after) {
  const from = Number.isInteger(after) && after > 0 ? after : 0;
  return store.getMessages(db, conversationId)
    .filter((m) => VISIBLE_ROLES.includes(m.role) && m.id > from)
    .map((m) => ({ id: m.id, role: m.role, text: m.body, at: m.created_at }));
}

// Server-sent events for /api/chat/send. The reply guard needs the whole reply,
// so the model's words are never streamed as they are written: the stream
// carries only fixed progress steps (see agent.STEP_TOPICS) and then the
// checked result. That keeps the rule that nothing unchecked reaches the
// customer, while the visitor sees at once that something is happening.
//   event: step   data: {"step":"thinking"} or {"step":"looking_up","topic":"prices"}
//   event: done   data: the same object the JSON answer has
//   event: error  data: {"error":"..."}
const STREAM_STEPS = Object.freeze(['thinking', 'looking_up', 'checking']);

function wantsStream(request) {
  return /\btext\/event-stream\b/i.test(request.headers.get('accept') || '');
}

function sse(event, value) {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n';
}

// Runs work(emit) and streams what it emits. Work goes on to the end even if
// the visitor goes away, so the reply is stored and shows on their next visit.
function streamResponse(work) {
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  let open = true;
  const write = (text) => {
    if (!open) return;
    writer.write(encoder.encode(text)).catch(() => { open = false; });
  };
  write(': ok\n\n');
  Promise.resolve()
    .then(() => work((event, value) => write(sse(event, value))))
    .catch((e) => {
      write(sse('error', { error: e instanceof HttpError ? e.message : 'Something went wrong. Please try again.' }));
    })
    .finally(() => { if (open) writer.close().catch(() => {}); open = false; });
  return new Response(readable, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' },
  });
}

// fetch: what the OpenRepairPOS data source calls the shop's POS with;
// globalThis.fetch when not given. Tests pass a mock.
// background: keeps the app alive until a promise is done, for work that goes on
// after the response (ctx.waitUntil on Cloudflare).
function createApp({ db, provider, appScript, now, setupCode, passwordIterations, fetch: fetchFn, background } = {}) {
  if (!db) throw new Error('createApp needs a database');
  const clock = () => (now ? new Date(now()).getTime() : Date.now());
  const auth = createAuth(db, { setupCode, iterations: passwordIterations, now: clock });
  const getProvider = () => (typeof provider === 'function' ? provider() : provider) || NO_PROVIDER;
  const providerSet = () => !getProvider().notSetUp;
  const staff = createStaffApi({ db, auth, clock, providerSet, getProvider, fetch: fetchFn });

  const texts = smsreply.createResponder({
    db, getProvider, clock, fetch: fetchFn,
    getSms: () => { const tw = twilio.fromSettings(settingsStore.getSettings(db), { fetch: fetchFn }); return tw && tw.sms; },
  });
  try { texts.recover(); } catch (e) { /* the health check reports a broken database */ }

  // The startup self check, kept for the health route.
  let startup;
  try { startup = parts.selfCheck(appScript); } catch (e) { startup = { ok: false, placements: [], problems: ['self check failed to run'] }; }
  const checkedAt = new Date(clock()).toISOString();

  function goLive() {
    try { return golive.check(db, { providerSet: providerSet() }); } catch (e) { return { ready: false, missing: [] }; }
  }

  function health() {
    let database;
    try {
      const done = db.get('SELECT MAX(id) AS id FROM _migrations').id || 0;
      database = { ok: done === MIGRATIONS.length, migration: done };
    } catch (e) {
      database = { ok: false, migration: 0 };
    }
    let current;
    try { current = parts.selfCheck(appScript); } catch (e) { current = { ok: false, placements: [], problems: ['self check failed to run'] }; }
    const partsOk = startup.ok && current.ok;
    return {
      ok: partsOk && database.ok,
      parts: {
        ok: partsOk,
        supplier: parts.SUPPLIER.name,
        placements: [...parts.PLACEMENTS],
        staff_app_checked: typeof appScript === 'string',
        problems: [...new Set([...startup.problems, ...current.problems])],
        checked_at: checkedAt,
      },
      database,
      // ready only, not what is missing: the list is for signed in staff.
      assistant: { provider_set: providerSet(), ready: goLive().ready },
    };
  }

  // Calls and texts from Twilio. Each request must carry a valid signature made
  // with the shop's own auth token, or nothing is read or stored.
  async function twilioRoute(request, action) {
    const settings = settingsStore.getSettings(db);
    const tw = twilio.fromSettings(settings, { fetch: fetchFn });
    if (!tw) return new Response('Phone is not switched on in Settings.', { status: 404 });
    const connector = action === 'sms' ? tw.sms : tw.voice;
    const { ok, params } = await connector.verify(request);
    if (!ok) return new Response('Signature check failed.', { status: 403 });
    const nowMs = clock();
    if (action === 'voice') {
      const actionUrl = new URL('/api/twilio/dial', request.url).toString();
      return twilio.twimlResponse(twilio.forwardTwiml({ forwardTo: settings.forward_to, seconds: settings.ring_seconds, actionUrl }));
    }
    if (action === 'dial') {
      const call = tw.voice.onCallStatus(params);
      if (call.outcome === 'missed') await phone.missedCall(db, { from: call.from, now: nowMs, sms: tw.sms });
      return twilio.twimlResponse('<Hangup/>');
    }
    if (action === 'sms') {
      const msg = tw.sms.parseInbound(params);
      const r = phone.inboundText(db, { from: msg.from, body: msg.body, ref: msg.ref, now: nowMs });
      // Twilio waits only a few seconds, so the answer goes out as its own text.
      if (r.answer) {
        const work = texts.answer(r.conversation_id);
        if (background) background(work);
      }
      return twilio.twimlResponse('');
    }
    return new Response('Not found', { status: 404 });
  }

  async function chatRoute(request, action, ip) {
    const nowMs = clock();
    const at = new Date(nowMs).toISOString();
    if (action === 'start') {
      const body = await readBody(request, ['token']);
      const existing = chatFor(db, body.token);
      if (existing && existing.status !== 'closed') {
        return json(200, { token: body.token, status: existing.status, messages: visible(db, existing.id) });
      }
      limit(db, 'start:' + ip, 3600000, LIMITS.start_per_ip_hour, nowMs);
      const token = existing ? body.token : newToken();
      const { conversation } = agent.startChat(db, { channel: 'chat', channel_ref: token }, at);
      return json(201, { token, status: conversation.status, messages: visible(db, conversation.id) });
    }
    if (action === 'send') {
      const body = await readBody(request, ['token', 'text']);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw new HttpError(400, 'Type a message first.');
      if (text.length > 2000) throw new HttpError(400, 'That message is too long.');
      const conversation = chatFor(db, body.token);
      if (!conversation) throw new HttpError(404, 'Chat not found. Start a new one.');
      if (conversation.status === 'closed') throw new HttpError(409, 'This chat has ended. Start a new one.');
      limit(db, 'send:' + ip, 3600000, LIMITS.send_per_ip_hour, nowMs);
      limit(db, 'chat:' + conversation.id, 86400000, LIMITS.send_per_chat_day, nowMs);
      const lastId = (db.get('SELECT MAX(id) AS id FROM messages WHERE conversation_id = ?', conversation.id).id) || 0;
      const run = async (onStep) => {
        const r = await agent.handleMessage(db, getProvider(), { conversation_id: conversation.id, text, now: at, onStep, fetch: fetchFn });
        return { reply: r.reply, status: r.status, messages: visible(db, conversation.id, lastId) };
      };
      // Every check above has run, so a refused message still gets a plain
      // JSON error with its status code, streaming or not.
      if (wantsStream(request)) {
        return streamResponse(async (emit) => {
          const result = await run((s) => {
            if (!STREAM_STEPS.includes(s.step)) return;
            const out = { step: s.step };
            if (s.step === 'looking_up' && Object.values(agent.STEP_TOPICS).includes(s.topic)) out.topic = s.topic;
            emit('step', out);
          });
          emit('done', result);
        });
      }
      return json(200, await run());
    }
    if (action === 'history') {
      const body = await readBody(request, ['token', 'after']);
      const conversation = chatFor(db, body.token);
      if (!conversation) throw new HttpError(404, 'Chat not found. Start a new one.');
      return json(200, { status: conversation.status, messages: visible(db, conversation.id, body.after) });
    }
    throw new HttpError(404, 'Not found.');
  }

  // serveAsset(pathname, request) returns a Response for a file in public/.
  // ip is the client address, used only for the limits above.
  async function handle(request, serveAsset, ip = '') {
    const url = new URL(request.url);
    const path = url.pathname;
    const isChat = path.startsWith('/api/chat/');
    let res;
    try {
      if (isChat && request.method === 'OPTIONS') res = new Response(null, { status: 204 });
      else if (path === '/health' && request.method === 'GET') { const ok = health().ok; res = json(ok ? 200 : 503, { ok }); }
      else if (path === '/api/health' && request.method === 'GET') { const h = health(); res = json(h.ok ? 200 : 503, h); }
      else if (isChat) {
        if (request.method !== 'POST') throw new HttpError(405, 'Use POST.');
        res = await chatRoute(request, path.slice('/api/chat/'.length), String(ip || 'unknown'));
      } else if (path.startsWith('/api/twilio/')) {
        if (request.method !== 'POST') throw new HttpError(405, 'Use POST.');
        res = await twilioRoute(request, path.slice('/api/twilio/'.length));
      } else if (path.startsWith('/api/staff/')) res = await staff.handle(request, path.slice('/api/staff'.length), String(ip || 'unknown'));
      else if (path.startsWith('/api/')) throw new HttpError(404, 'Not found.');
      else if (serveAsset) res = await serveAsset(path === '/' ? '/index.html' : path, request);
      else res = new Response('Not found', { status: 404 });
    } catch (e) {
      if (e instanceof HttpError) res = json(e.status, { error: e.message });
      else {
        // Unexpected errors are not described to the caller.
        res = json(500, { error: 'Something went wrong. Please try again.' });
      }
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
    if (isChat) for (const [k, v] of Object.entries(CORS_HEADERS)) out.headers.set(k, v);
    if (path.startsWith('/api/') || path === '/health') out.headers.set('Cache-Control', 'no-store');
    return out;
  }

  // The daily clean up: deletes conversations older than the shop's
  // retention_days setting (see src/privacy.js) and staff test chats older than
  // a day (src/testchat.js). src/worker.mjs runs it from the Durable Object
  // alarm; more is true when another pass is needed soon.
  function housekeeping(nowMs) {
    const at = nowMs == null ? clock() : nowMs;
    const out = privacy.prune(db, at);
    out.test_chats = testchat.prune(db, at);
    return out;
  }

  return Object.freeze({ handle, health, auth, housekeeping });
}

module.exports = Object.freeze({ LIMITS, SECURITY_HEADERS, CORS_HEADERS, NO_PROVIDER, STREAM_STEPS, createApp });
