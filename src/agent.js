'use strict';
// The assistant: system prompt, the seven tools, the provider interface and the
// loop that turns one customer message into one checked reply.
// See docs/PRODUCT.md, "What the assistant may say", and docs/CONNECTORS.md.
//
// How a turn works:
//   1. The customer message is stored.
//   2. If staff have taken over, nothing is sent. If the shop has not finished
//      the go-live check (src/golive.js), a fixed take-a-message reply is sent
//      and the chat goes to staff without asking the model. If a handoff word
//      is in the message, the conversation goes to staff the same way.
//   3. The model gets the prompt, the stored conversation and the tools. Tool
//      calls are run here, in code, against the shop's own data, and their
//      results go back to the model. At most MAX_TOOL_ROUNDS rounds.
//   4. The final text goes through the reply guard (src/guard.js). A reply that
//      says anything no tool returned is retried once, then replaced by
//      SAFE_REPLY. Blocked texts are kept for staff, never shown to the model.
//
// The model never sees the part a booking needs or its order link: every tool
// result passes through parts.withoutPart before it is stored or sent. The part
// stays on the staff side (bookings list and inbox).
//
// A turn runs against a thread: a customer conversation (liveThread below) or
// a staff test chat (src/testchat.js). A test chat goes through the same
// prompt, tools and reply guard, but skips the go-live check, and its bookings,
// messages taken and handoffs are checked and answered without being saved, so
// nothing reaches the inbox, the bookings list or a customer.

const parts = require('./parts');
const pricelist = require('./pricelist');
const slots = require('./slots');
const store = require('./store');
const settingsStore = require('./settings');
const guard = require('./guard');
const golive = require('./golive');
const { CONTRACTS } = require('./connectors/registry');
const pos = require('./connectors/openrepairpos');

const MAX_TOOL_ROUNDS = 5;
const MAX_HISTORY = 40;
const HANDOFF_REPLY = 'I have asked a member of the team to take over. They will reply here as soon as they can.';
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const nowIso = (now) => new Date(now == null ? Date.now() : now).toISOString();

// ---------- tools ----------

// Short schemas on purpose: input tokens are most of the cost. None of them can
// look anything up by a customer's name or phone number.
const TOOLS = Object.freeze([
  { name: 'get_hours', description: 'Opening hours for this week, closed days, address and phone of the shop.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'quote_repair', description: 'Price for a repair from the shop price list. Use for any price or "can you fix" question.', parameters: { type: 'object', properties: { device: { type: 'string' }, repair: { type: 'string' } }, required: ['device', 'repair'], additionalProperties: false } },
  { name: 'list_slots', description: 'Free start times for a repair visit. Call before offering any time.', parameters: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, time: { type: 'string', description: 'HH:MM, a time the customer asked for' }, device: { type: 'string' }, repair: { type: 'string' } }, additionalProperties: false } },
  { name: 'book_repair', description: 'Book a visit. Only after the customer picked a time from list_slots and gave a name and phone number.', parameters: { type: 'object', properties: { starts_at: { type: 'string' }, device: { type: 'string' }, repair: { type: 'string' }, name: { type: 'string' }, phone: { type: 'string' } }, required: ['starts_at', 'device', 'repair', 'name', 'phone'], additionalProperties: false } },
  { name: 'check_status', description: 'Status of a repair by its tracking code.', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false } },
  { name: 'take_message', description: 'Leave a message for the staff when you cannot help or the customer wants a call back.', parameters: { type: 'object', properties: { name: { type: 'string' }, contact: { type: 'string' }, message: { type: 'string' } }, required: ['message'], additionalProperties: false } },
  { name: 'handoff', description: 'Pass the conversation to a person.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false } },
].map((t) => Object.freeze(t)));

const TOOL_NAMES = Object.freeze(TOOLS.map((t) => t.name));

// Repair minutes for a device and repair, from the price list, when exactly
// one listed option has them.
function listedMinutes(list, device, repair, settings) {
  if (!device || !repair) return undefined;
  const q = pricelist.quoteRepair(list, device, repair, { currency: settings.currency });
  if (q.outcome !== 'found') return undefined;
  const mins = [...new Set(q.options.map((o) => o.minutes).filter((m) => Number.isInteger(m)))];
  return mins.length === 1 ? mins[0] : undefined;
}

function hoursResult(db, settings, now) {
  const hours = store.getHours(db);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
  const week = WEEKDAY_NAMES.map((day, i) => {
    const open = hours.filter((h) => h.weekday === i).map((h) => h.opens + ' to ' + h.closes);
    return { day, open: open.length ? open.join(', ') : 'closed' };
  });
  const closures = store.getClosures(db).filter((c) => c.date >= today).slice(0, 10);
  const out = { today, today_weekday: WEEKDAY_NAMES[new Date(today + 'T12:00:00Z').getUTCDay()], week, closed_dates: closures };
  if (settings.shop_address) out.address = settings.shop_address;
  if (settings.shop_phone) out.phone = settings.shop_phone;
  return out;
}

// A test chat's book_repair: every check a real booking makes, and the same
// answer, but nothing is written and the booking id is TEST.
function testBooking(db, request, now) {
  const plan = slots.planBooking(store.bookingInput(db, now, request.busy), request);
  if (plan.outcome !== 'booked') return plan;
  const { conversation_id, ...booking } = plan.booking;
  return { outcome: 'booked', booking: { id: 'TEST', ...booking }, text: plan.booking.text };
}

// ---------- OpenRepairPOS as the data source ----------

const SOURCE_DOWN = 'The shop system did not answer. Say you cannot check this right now and offer to take a message.';
const DAY_MS = 24 * 60 * 60 * 1000;

const shopDate = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

// A UTC instant as the shop's wall clock, YYYY-MM-DDTHH:MM, as the POS stores it.
function localStamp(iso, tz) {
  const p = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(iso))) p[type] = value;
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
}

// A POS wall clock time as a UTC instant, or null.
function utcOf(local, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(local || ''));
  if (!m) return null;
  const ms = slots.wallToUtc({ y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) }, Number(m[4]) * 60 + Number(m[5]), tz);
  return ms == null ? null : new Date(ms).toISOString();
}

// POS appointments from today to the booking horizon, as busy places for the
// slot rules. Appointments this app booked itself are already in its own
// bookings, so they are not counted twice. Phone numbers are left out: they
// only fill a slot, they do not count toward a customer's booking limit.
async function posBusy(db, source, settings, now) {
  const nowMs = Date.parse(now);
  const from = shopDate(nowMs, settings.timezone);
  const to = shopDate(nowMs + (settings.horizon_days + 1) * DAY_MS, settings.timezone);
  const own = new Set(db.all("SELECT external_id FROM bookings WHERE source = 'pos' AND external_id IS NOT NULL").map((r) => String(r.external_id)));
  const out = [];
  for (const a of await source.listSlots(from, to)) {
    if (own.has(a.id)) continue;
    const startsAt = utcOf(a.starts_local, settings.timezone);
    if (!startsAt) continue;
    out.push({ id: 'pos-' + a.id, conversation_id: null, phone: '', device: '', starts_at: startsAt, minutes: a.minutes || settings.default_repair_minutes, status: 'booked' });
  }
  return out;
}

// quote_repair from the POS: the POS narrows the list, then the same matching
// and formatting as an uploaded price list picks the answer. If the device and
// repair together find nothing, the device alone is tried, so the customer can
// still be asked which model or told which repairs are listed.
async function posQuote(source, device, repair, settings) {
  let q = await source.quote(device, repair);
  let r = pricelist.quoteRepair(q.rows, device, repair, { currency: q.currency || settings.currency });
  if (r.outcome !== 'found') {
    q = await source.quote(device, '');
    const again = pricelist.quoteRepair(q.rows, device, repair, { currency: q.currency || settings.currency });
    if (again.outcome !== 'not_found' || r.outcome === 'not_found') r = again;
  }
  return { result: r, rows: q.rows };
}

function minutesFrom(quote) {
  if (!quote || quote.outcome !== 'found') return undefined;
  const mins = [...new Set(quote.options.map((o) => o.minutes).filter((m) => Number.isInteger(m)))];
  return mins.length === 1 ? mins[0] : undefined;
}

// book_repair with the POS: the place is taken here first (so two customers
// cannot get the last one), then the POS stores the appointment. If the POS
// refuses or does not answer, the booking here is removed and the customer is
// not told it is booked.
async function posBook(db, source, request, settings, now, test) {
  const busy = await posBusy(db, source, settings, now);
  if (test) return testBooking(db, { ...request, busy }, now);
  const r = store.createBooking(db, { ...request, busy, source: 'pos' }, now);
  if (r.outcome !== 'booked') return r;
  try {
    const appt = await source.book({
      starts_local: localStamp(r.booking.starts_at, settings.timezone), minutes: r.booking.minutes,
      name: r.booking.name, phone: r.booking.phone, device: r.booking.device, repair: r.booking.repair,
    });
    return { ...r, booking: store.setBookingExternalId(db, r.booking.id, appt.id) };
  } catch (e) {
    store.removeBooking(db, r.booking.id);
    return { outcome: 'error', error: 'The shop system did not take the booking. Do not say it is booked. Offer to take a message.' };
  }
}

// The data source for a turn: ctx.source when given (tests, staff test chat),
// otherwise the one chosen in Settings. null means the uploaded price list.
function sourceOf(ctx, settings) {
  if (ctx.source !== undefined) return ctx.source;
  return pos.sourceFor(settings, { fetch: ctx.fetch });
}

// Runs one tool. Never throws for bad input from the model: it returns an
// error result the model can read. ctx: { conversation_id, contact_id, now,
// test, phone, source, fetch }. phone is the number a customer texts from, used
// when they give no other. With test set, nothing is written: see testBooking and
// take_message below. A shop system that does not answer gives an error result
// that tells the model to offer a message, never a guess.
async function runTool(db, name, args, ctx = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const now = nowIso(ctx.now);
  const settings = settingsStore.getSettings(db);
  let result;
  try {
    const needsSource = ['quote_repair', 'list_slots', 'book_repair', 'check_status'].includes(name);
    let source = null;
    if (needsSource) {
      try { source = sourceOf(ctx, settings); } catch (e) { return { outcome: 'error', error: SOURCE_DOWN }; }
    }
    try {
      switch (name) {
        case 'get_hours':
          result = hoursResult(db, settings, now);
          break;
        case 'quote_repair':
          result = source
            ? (await posQuote(source, str(a.device, 80), str(a.repair, 80), settings)).result
            : pricelist.quoteRepair(store.getPriceList(db), str(a.device, 80), str(a.repair, 80), { currency: settings.currency });
          break;
        case 'list_slots': {
          const device = str(a.device, 80);
          const repair = str(a.repair, 80);
          const minutes = source
            ? (device && repair ? minutesFrom((await posQuote(source, device, repair, settings)).result) : undefined)
            : listedMinutes(store.getPriceList(db), device, repair, settings);
          const busy = source ? await posBusy(db, source, settings, now) : undefined;
          result = slots.listSlots({ ...store.bookingInput(db, now, busy), date: str(a.date, 10), time: str(a.time, 8), minutes });
          break;
        }
        case 'book_repair': {
          const device = str(a.device, 80);
          const repair = str(a.repair, 80);
          const request = {
            name: a.name, phone: slots.normalisePhone(a.phone) ? a.phone : ctx.phone, device, repair, starts_at: str(a.starts_at, 40),
            minutes: source ? minutesFrom((await posQuote(source, device, repair, settings)).result) : listedMinutes(store.getPriceList(db), device, repair, settings),
            conversation_id: ctx.test ? 'test-' + ctx.conversation_id : ctx.conversation_id, contact_id: ctx.contact_id,
          };
          if (source) result = await posBook(db, source, request, settings, now, ctx.test);
          else result = ctx.test ? testBooking(db, request, now) : store.createBooking(db, request, now);
          break;
        }
        case 'check_status': {
          // Status and ready date only (AGENTS.md rule 7), from either source.
          const code = str(a.code, 40);
          let t = null;
          if (source) t = code ? await source.status(code) : null;
          else {
            const row = code ? db.get('SELECT * FROM tickets WHERE code = ? COLLATE NOCASE', code) : null;
            t = row ? { status: row.status, ready_at: row.ready_at || '' } : null;
          }
          result = t ? { outcome: 'found', code, status: t.status, ready_at: t.ready_at || '' } : { outcome: 'not_found' };
          break;
        }
        case 'take_message': {
          if (ctx.test) {
            if (!str(a.message, 2000)) throw new Error('A message needs some text.');
            result = { outcome: 'taken', id: 'TEST' };
            break;
          }
          const m = store.takeMessage(db, { conversation_id: ctx.conversation_id, name: a.name, contact: str(a.contact, 120) || ctx.phone, body: a.message }, now);
          result = { outcome: 'taken', id: 'M' + m.id };
          break;
        }
        case 'handoff':
          if (typeof ctx.onHandoff === 'function') ctx.onHandoff();
          else if (ctx.conversation_id != null) store.setConversationStatus(db, ctx.conversation_id, 'needs_human', 'assistant', now);
          result = { outcome: 'ok' };
          break;
        default:
          result = { outcome: 'error', error: 'unknown_tool' };
      }
    } catch (e) {
      // Errors from the shop system are not passed on word for word: they can
      // carry text the model should not repeat.
      if (source && needsSource) return { outcome: 'error', error: SOURCE_DOWN };
      throw e;
    }
  } catch (e) {
    result = { outcome: 'error', error: str(e && e.message, 200) || 'failed' };
  }
  return parts.withoutPart(result);
}

// ---------- prompt ----------

const TONES = Object.freeze({
  friendly: 'Keep answers short and friendly.',
  brief: 'Keep answers very short.',
  formal: 'Keep answers short and polite.',
});

// Added for conversations by text message.
const SMS_RULE = 'This conversation is by text message. Write plain text with no links and no formatting, under 320 characters when you can. The customer\'s phone number is already known: do not ask for it, and leave phone empty in book_repair unless they give another number.';

function systemPrompt(settings, channel) {
  const shop = settings.shop_name || 'this shop';
  const lines = [
    'You are the automated assistant for ' + shop + ', a phone repair shop. You are not a person; say so if asked. ' + (TONES[settings.tone] || TONES.friendly),
    'Use the tools for every fact. Only give a price, opening time, repair time or stock answer that a tool returned in this conversation, and repeat it exactly as returned.',
    'If quote_repair asks which model, ask the customer. If the repair or device is not listed, say you do not have a price for it and offer to take a message or book a visit so staff can look at it. Never guess, estimate or calculate a price.',
    'Before offering a time, call list_slots. Say a repair is booked only after book_repair returns a booking. For repair status, ask for the tracking code.',
    'If you do not know something, including where parts come from, warranty details or anything not returned by a tool, say you do not know and offer to take a message. If the customer asks for a person, or is upset, use handoff.',
    'Do not give legal, medical or data recovery promises. Reply in the customer\'s language when you can.',
  ];
  if (channel === 'sms') lines.push(SMS_RULE);
  if (settings.canned_answers && settings.canned_answers.length) {
    lines.push('The shop wrote these answers. You may repeat them exactly:');
    for (const c of settings.canned_answers) lines.push('Q: ' + c.question + '\nA: ' + c.answer);
  }
  if (settings.prompt_extra) lines.push(settings.prompt_extra);
  return lines.join('\n');
}

// Sent by code, never by the model. The disclosure cannot be empty (src/settings.js).
function openingLine(settings) {
  return [settings.greeting, settings.disclosure || settingsStore.DEFAULT_DISCLOSURE].filter(Boolean).join(' ');
}

// ---------- provider ----------

// A provider is an ai_provider connector: chat({ system, messages, tools })
// resolves to { text, toolCalls: [{ id, name, arguments }], usage }.
// messages use roles user, assistant (with toolCalls) and tool (with
// tool_call_id and name); each connector maps them to its own API.
function assertProvider(provider) {
  const missing = CONTRACTS.ai_provider.filter((fn) => !provider || typeof provider[fn] !== 'function');
  if (missing.length) throw new Error('AI provider is missing: ' + missing.join(', '));
  return provider;
}

function readCall(c, i, round) {
  let args = c && c.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch (e) { args = {}; }
  }
  return { id: str(c && c.id, 80) || 'call_' + round + '_' + i, name: str(c && c.name, 40), arguments: args && typeof args === 'object' ? args : {} };
}

// The conversation as the model sees it. Staff and system messages are left
// out: staff replies are shown as the shop's own replies, and system messages
// (blocked drafts, errors) are for staff only.
function modelHistory(stored) {
  const out = [];
  for (const m of stored.slice(-MAX_HISTORY)) {
    if (m.role === 'customer') out.push({ role: 'user', content: m.body });
    else if (m.role === 'assistant' || m.role === 'staff') out.push({ role: 'assistant', content: m.body });
    else if (m.role === 'tool' && m.tool_result) {
      const id = 'h' + m.id;
      out.push({ role: 'assistant', content: '', toolCalls: [{ id, name: m.tool_name, arguments: m.tool_result.args || {} }] });
      out.push({ role: 'tool', tool_call_id: id, name: m.tool_name, content: JSON.stringify(m.tool_result.result) });
    }
  }
  // A history cut must not start with a tool result.
  while (out.length && out[0].role === 'tool') out.shift();
  return out;
}

function guardContext(db, settings, stored, thread, now) {
  return {
    toolResults: stored.filter((m) => m.role === 'tool' && m.tool_result)
      .map((m) => ({ tool: m.tool_name, args: m.tool_result.args || {}, result: m.tool_result.result || {} })),
    shopTexts: [settings.greeting, settings.disclosure, settings.shop_address, settings.missed_call_text,
      ...settings.canned_answers.map((c) => c.answer)].filter(Boolean),
    deviceNames: [...new Set(store.getPriceList(db).map((r) => r.device))],
    shopPhone: settings.shop_phone,
    customerPhone: thread.contactPhone(),
    timezone: settings.timezone,
    now,
  };
}

const wordIn = (text, word) => new RegExp('(^|[^\\p{L}\\p{N}])' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}\\p{N}])', 'iu').test(text);

// ---------- the turn ----------

// Starts a conversation and stores the opening line. Returns { conversation, opening }.
function startChat(db, { channel, channel_ref }, now) {
  const settings = settingsStore.getSettings(db);
  const contact = store.upsertContact(db, { channel, channel_ref }, now);
  const conversation = store.startConversation(db, { channel, contact_id: contact.id }, now);
  const opening = openingLine(settings);
  store.addMessage(db, conversation.id, { role: 'assistant', body: opening }, now);
  return { conversation, opening };
}

// What the visitor may be told the assistant is doing while it works, by tool.
// Only these fixed words leave the agent, never tool arguments or results, so a
// progress event cannot carry a price, a time or a part. Used for streaming.
const STEP_TOPICS = Object.freeze({
  get_hours: 'hours',
  quote_repair: 'prices',
  list_slots: 'times',
  book_repair: 'booking',
  check_status: 'status',
  take_message: 'message',
  handoff: 'staff',
});

// Calls onStep without letting a failing listener (a closed connection) stop
// the reply from being made and stored.
function stepper(onStep) {
  return (step, topic) => {
    if (typeof onStep !== 'function') return;
    try { onStep(topic ? { step, topic } : { step }); } catch (e) { /* the reply is still stored */ }
  };
}

// A customer conversation as a thread for runTurn.
function liveThread(db, id) {
  const conversation = store.getConversation(db, id);
  if (!conversation) throw new Error('No such conversation: ' + id);
  return {
    id: conversation.id,
    test: false,
    contact_id: conversation.contact_id,
    get: () => store.getConversation(db, conversation.id),
    add: (msg, at) => store.addMessage(db, conversation.id, msg, at),
    messages: () => store.getMessages(db, conversation.id),
    setStatus: (status, at) => store.setConversationStatus(db, conversation.id, status, 'assistant', at),
    bumpUnknown: () => db.run('UPDATE conversations SET unknown_count = unknown_count + 1 WHERE id = ?', conversation.id),
    takeMessage: (body, at) => store.takeMessage(db, { conversation_id: conversation.id, body }, at),
    contactPhone: () => {
      if (conversation.contact_id == null) return undefined;
      const c = db.get('SELECT phone FROM contacts WHERE id = ?', conversation.contact_id);
      return c ? c.phone : undefined;
    },
  };
}

// Handles one customer message. Returns { reply, ok, status, rounds, usage }.
// reply is null when staff have the conversation.
// onStep, if given, hears { step: 'thinking' } before each model call,
// { step: 'looking_up', topic } before each tool and { step: 'checking' } before
// the reply guard. The reply itself is only ever returned after the guard.
// source and fetch are for the data source (src/connectors/openrepairpos.js):
// source replaces the one chosen in Settings (null for the price list), fetch
// is what it calls the shop's POS with. Both are optional.
async function handleMessage(db, provider, { conversation_id, text, now, onStep, source, fetch }) {
  assertProvider(provider);
  return runTurn(db, provider, liveThread(db, conversation_id), { text, now, onStep, source, fetch });
}

// One message in, one checked reply out, on any thread.
async function runTurn(db, provider, thread, { text, now, onStep, source, fetch }) {
  assertProvider(provider);
  const step = stepper(onStep);
  const at = nowIso(now);
  const conversation = thread.get();
  if (!conversation) throw new Error('No such conversation: ' + thread.id);
  const body = String(text == null ? '' : text).trim().slice(0, 2000);
  thread.add({ role: 'customer', body }, at);
  const settings = settingsStore.getSettings(db);
  const usage = { input: 0, output: 0 };
  const done = (reply, ok, rounds) => {
    if (reply != null) thread.add({ role: 'assistant', body: reply }, at);
    return { reply, ok, status: thread.get().status, rounds, usage };
  };

  if (conversation.status === 'staff' || conversation.status === 'closed') return done(null, true, 0);
  // A staff test chat skips the go-live check, so staff can try the assistant
  // before customers ever reach it.
  const live = thread.test ? { ready: true } : golive.check(db, { providerSet: !provider.notSetUp });
  if (!live.ready) {
    if (conversation.status === 'needs_human') return done(golive.SETUP_FOLLOWUP, true, 0);
    thread.takeMessage(body, at);
    thread.setStatus('needs_human', at);
    return done(golive.SETUP_REPLY, true, 0);
  }
  if (conversation.status !== 'needs_human' && settings.handoff_keywords.some((w) => wordIn(body, w))) {
    thread.setStatus('needs_human', at);
    return done(HANDOFF_REPLY, true, 0);
  }

  const system = systemPrompt(settings, thread.channel);
  const messages = modelHistory(thread.messages());
  const toolCtx = { conversation_id: thread.id, contact_id: thread.contact_id, now: at, test: thread.test, phone: thread.phone, fetch };
  if (source !== undefined) toolCtx.source = source;
  if (thread.test) toolCtx.onHandoff = () => thread.setStatus('needs_human', at);
  const call = async (msgs, tools) => {
    step('thinking');
    const r = (await provider.chat({ system, messages: msgs, tools })) || {};
    if (r.usage) { usage.input += Number(r.usage.input) || 0; usage.output += Number(r.usage.output) || 0; }
    return r;
  };

  let draft = null;
  let rounds = 0;
  try {
    while (rounds < MAX_TOOL_ROUNDS) {
      rounds++;
      const r = await call(messages, TOOLS);
      const calls = Array.isArray(r.toolCalls) ? r.toolCalls.map((c, i) => readCall(c, i, rounds)) : [];
      if (!calls.length) { draft = String(r.text == null ? '' : r.text).trim(); break; }
      messages.push({ role: 'assistant', content: String(r.text || ''), toolCalls: calls });
      for (const c of calls) {
        if (STEP_TOPICS[c.name]) step('looking_up', STEP_TOPICS[c.name]);
        const result = TOOL_NAMES.includes(c.name) ? await runTool(db, c.name, c.arguments, toolCtx) : { outcome: 'error', error: 'unknown_tool' };
        thread.add({ role: 'tool', tool_name: c.name, tool_result: { args: c.arguments, result } }, at);
        messages.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: JSON.stringify(parts.withoutPart(result)) });
      }
    }
  } catch (e) {
    thread.add({ role: 'system', body: 'AI provider error: ' + str(e && e.message, 300) }, at);
    return finish(thread, settings, guard.SAFE_REPLY, false, rounds, done, at);
  }
  if (!draft) return finish(thread, settings, guard.SAFE_REPLY, false, rounds, done, at);

  const ctx = guardContext(db, settings, thread.messages(), thread, at);
  step('checking');
  let result;
  try {
    result = await guard.guardedReply(async (note) => {
      if (note == null) return draft;
      const r = await call([...messages, { role: 'assistant', content: draft }, { role: 'user', content: note }], []);
      return String(r.text == null ? '' : r.text).trim();
    }, ctx);
  } catch (e) {
    thread.add({ role: 'system', body: 'AI provider error: ' + str(e && e.message, 300) }, at);
    return finish(thread, settings, guard.SAFE_REPLY, false, rounds, done, at);
  }
  for (const b of result.blocked) {
    thread.add({ role: 'system', body: 'Blocked draft: ' + b.text + ' (' + b.findings.map((f) => f.kind + ' "' + f.text + '"').join(', ') + ')' }, at);
  }
  return finish(thread, settings, result.text, result.ok, rounds, done, at);
}

// A reply that could not be answered counts toward the handoff limit.
function finish(thread, settings, reply, ok, rounds, done, at) {
  if (!ok) {
    thread.bumpUnknown();
    const c = thread.get();
    if (c.status === 'open' && c.unknown_count >= settings.handoff_unknown_limit) thread.setStatus('needs_human', at);
  }
  return done(reply, ok, rounds);
}

module.exports = Object.freeze({
  MAX_TOOL_ROUNDS, HANDOFF_REPLY, TOOLS, TOOL_NAMES, STEP_TOPICS, runTool, systemPrompt, openingLine, assertProvider,
  modelHistory, startChat, liveThread, handleMessage, runTurn,
});
