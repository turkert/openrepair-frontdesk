'use strict';
// The staff API behind the staff inbox: sign in, conversations with takeover,
// staff replies and hand back, messages taken for staff, bookings with the part
// each one needs, the parts panel, and staff accounts.
//
// All routes live under /api/staff/. They use a signed session cookie (see
// src/auth.js), so unlike the chat routes they are same origin only: every
// write must come from the shop's own pages, and no CORS headers are sent.
//
//   GET  /api/staff/status                       public: is setup needed
//   POST /api/staff/setup                        public: first visitor makes the owner account
//   POST /api/staff/login                        public
//   POST /api/staff/logout
//   GET  /api/staff/me
//   GET  /api/staff/conversations?status=        active (default), open, needs_human, staff, closed, all
//   GET  /api/staff/conversations/:id            messages, contact, bookings, messages taken
//   POST /api/staff/conversations/:id/takeover   staff answer from now on, the assistant is quiet
//   POST /api/staff/conversations/:id/reply      a staff reply, seen by the customer
//                                                (sent as a text on SMS conversations)
//   POST /api/staff/conversations/:id/release    hand back to the assistant
//   POST /api/staff/conversations/:id/close
//   GET  /api/staff/conversations/:id/export     one conversation as a JSON file
//   POST /api/staff/conversations/:id/delete     admin: delete one conversation
//   GET  /api/staff/conversations/export?from=&to=&after_id=&format=json|csv
//                                                admin: all conversations, a page at a time
//   POST /api/staff/conversations/delete-all     admin: needs {"confirm":"DELETE ALL"}
//   GET  /api/staff/retention                    admin: how long conversations are kept, last clean up
//   POST /api/staff/retention/run                admin: run the clean up now
//   GET  /api/staff/inbox-messages?open=1
//   POST /api/staff/inbox-messages/:id/handled
//   GET  /api/staff/bookings?from=&to=&status=
//   POST /api/staff/bookings/:id/cancel
//   GET  /api/staff/tickets?open=1|0&q=          repair tickets (see src/tickets.js)
//   POST /api/staff/tickets                      add a ticket, optionally from a booking
//   PUT  /api/staff/tickets/:id                  change status, ready date and details
//   POST /api/staff/tickets/:id/close            picked up
//   POST /api/staff/tickets/:id/reopen
//   POST /api/staff/tickets/:id/delete           admin
//   GET  /api/staff/parts                        the parts panel
//   POST /api/staff/parts/search                 a search link for the panel's search box
//   GET  /api/staff/users                        admin
//   POST /api/staff/users                        admin
//   PUT  /api/staff/users/:id                    admin
//   GET  /api/staff/settings                     admin: settings (secrets masked), hours, closures
//   PUT  /api/staff/settings                     admin: change some settings, all checked first
//   PUT  /api/staff/hours                        admin: replace the opening hours
//   PUT  /api/staff/closures                     admin: replace the closed dates
//   POST /api/staff/pos/test                     admin: ask the shop's OpenRepairPOS for its name and hours
//   GET  /api/staff/golive                       what is still needed before the assistant answers customers
//   GET  /api/staff/test-chats                   your own test chats (see src/testchat.js)
//   POST /api/staff/test-chats                   start a test chat
//   GET  /api/staff/test-chats/:id               a test chat with its lookups and notes
//   POST /api/staff/test-chats/:id/send          ask the assistant something; nothing reaches customers
//   POST /api/staff/test-chats/:id/delete
//   GET  /api/staff/price-list                   the shop's price list
//   GET  /api/staff/price-list/csv               the same list as a CSV file in the upload format
//   POST /api/staff/price-list/preview           admin: what an upload would do; writes nothing
//   POST /api/staff/price-list/save              admin: save an upload after its preview
//
// Parts: the part and order link of a booking come from src/parts.js through
// src/store.js. The parts panel and its search box use parts.partsLink with the
// inbox_parts_panel placement. There is no route, field or setting that changes
// the supplier or its links, and request bodies refuse unknown fields. The
// settings routes accept only the keys in src/settings.js, which has no
// supplier key, and the price list has no supplier column.

const parts = require('./parts');
const store = require('./store');
const pos = require('./connectors/openrepairpos');
const settings = require('./settings');
const pricelist = require('./pricelist');
const golive = require('./golive');
const privacy = require('./privacy');
const testchat = require('./testchat');
const phone = require('./phone');
const twilio = require('./connectors/twilio');
const tickets = require('./tickets');
const { AuthError } = require('./auth');

const COOKIE = 'orfd_session';
const MAX_BODY = 8192;
const MAX_SETTINGS_BODY = 65536;
const MAX_UPLOAD_BODY = 1572864; // a price list CSV of up to 5,000 rows, sent as JSON
const PREVIEW_SAMPLE = 50;
const UPLOAD_MODES = Object.freeze(['replace', 'merge']);
const RANK = Object.freeze({ public: 0, staff: 1, admin: 2 });
const LIST_STATUSES = Object.freeze(['active', 'open', 'needs_human', 'staff', 'closed', 'all']);
const PANEL_DAYS = 14;
const DELETE_ALL_PHRASE = 'DELETE ALL';

const download = (body, type, name) => new Response(body, {
  status: 200,
  headers: { 'Content-Type': type + '; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + name + '"' },
});

class StaffError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (status, value, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
});

function cookieOf(request, name) {
  const raw = (request.headers.get('cookie') || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(name + '='));
  if (!raw) return '';
  try { return decodeURIComponent(raw.slice(name.length + 1)); } catch (e) { return ''; }
}

// Browsers send Origin on every POST, PUT and DELETE; Sec-Fetch-Site covers
// older ones. Host only, so it works behind HTTPS proxies (same as the POS).
function sameOrigin(request, url) {
  const origin = request.headers.get('origin');
  if (origin) { try { return new URL(origin).host === url.host; } catch (e) { return false; } }
  const site = request.headers.get('sec-fetch-site');
  return !site || site === 'same-origin' || site === 'none';
}

async function readBody(request, allowed, limit = MAX_BODY) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > limit) throw new StaffError(413, 'Request too large.');
  const raw = await request.text();
  if (!raw) return {};
  if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) throw new StaffError(415, 'Send JSON.');
  if (raw.length > limit) throw new StaffError(413, 'Request too large.');
  let body;
  try { body = JSON.parse(raw); } catch (e) { throw new StaffError(400, 'Invalid JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StaffError(400, 'Send a JSON object.');
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new StaffError(400, 'Unknown field: ' + unknown.join(', '));
  return body;
}

function contactOf(db, id) {
  if (id == null) return null;
  const c = db.get('SELECT id, name, phone, email, channel FROM contacts WHERE id = ?', id);
  return c || null;
}

function conversationRow(db, c) {
  const last = db.get("SELECT role, body, created_at FROM messages WHERE conversation_id = ? AND role IN ('customer', 'assistant', 'staff') ORDER BY id DESC LIMIT 1", c.id);
  const waiting = db.get('SELECT COUNT(*) AS n FROM inbox_messages WHERE conversation_id = ? AND handled_at IS NULL', c.id).n;
  return {
    id: c.id, channel: c.channel, status: c.status, started_at: c.started_at, last_at: c.last_at,
    unknown_count: c.unknown_count, contact: contactOf(db, c.contact_id),
    last_message: last ? { role: last.role, text: last.body.slice(0, 160), at: last.created_at } : null,
    open_messages: waiting,
  };
}

// The parts panel: what upcoming bookings need, one line per part, each with
// its order link from the one link builder.
function partsPanel(db, nowMs) {
  const from = new Date(nowMs).toISOString();
  const to = new Date(nowMs + PANEL_DAYS * 86400000).toISOString();
  const byQuery = new Map();
  for (const b of store.listBookings(db, { from, to, status: 'booked' })) {
    const q = b.part.query;
    if (!byQuery.has(q)) byQuery.set(q, { query: q, count: 0, first_at: b.starts_at, booking_ids: [] });
    const line = byQuery.get(q);
    line.count += 1;
    line.booking_ids.push(b.id);
  }
  return {
    placement: 'inbox_parts_panel',
    supplier: parts.SUPPLIER.name,
    from, to,
    parts: [...byQuery.values()].map((p) => ({ ...p, order_url: parts.partsLink(p.query, 'inbox_parts_panel') })),
  };
}

// Reads an uploaded CSV and works out what saving it would do. Writes nothing.
function uploadPlan(db, body) {
  if (typeof body.csv !== 'string' || !body.csv.trim()) throw new StaffError(400, 'Choose a CSV file first.');
  const mode = body.mode == null ? 'replace' : body.mode;
  if (!UPLOAD_MODES.includes(mode)) throw new StaffError(400, 'mode must be replace or merge.');
  const parsed = pricelist.parsePriceList(body.csv);
  if (parsed.error) throw new StaffError(400, parsed.error);
  if (!parsed.rows.length) throw new StaffError(400, 'No row in the file could be read. ' + (parsed.rejected[0] ? 'Line ' + parsed.rejected[0].line + ': ' + parsed.rejected[0].reason + '.' : ''));
  const current = store.getPriceList(db);
  const preview = pricelist.previewUpload(current, parsed.rows, mode);
  return { mode, parsed, preview };
}

function previewOut(db, plan) {
  const currency = settings.getSettings(db).currency;
  const row = (r) => ({ brand: r.brand || '', device: r.device, repair: r.repair, price: pricelist.priceText(r, currency), minutes: r.minutes ?? null, in_stock: r.in_stock ?? null, notes: r.notes || '' });
  const { parsed, preview } = plan;
  return {
    mode: plan.mode,
    currency,
    read: parsed.rows.length,
    rejected: parsed.rejected.slice(0, 200),
    rejected_count: parsed.rejected.length,
    unknown_columns: parsed.unknownColumns,
    counts: { added: preview.added.length, changed: preview.changed.length, removed: preview.removed.length, unchanged: preview.unchanged, after: preview.result.length },
    added: preview.added.slice(0, PREVIEW_SAMPLE).map(row),
    changed: preview.changed.slice(0, PREVIEW_SAMPLE).map((c) => ({ before: row(c.before), after: row(c.after) })),
    removed: preview.removed.slice(0, PREVIEW_SAMPLE).map(row),
  };
}

// fetch: what the OpenRepairPOS connection calls the shop's POS with (tests pass a mock).
function createStaffApi({ db, auth, clock, providerSet = () => false, getProvider = () => null, fetch: fetchFn }) {
  const routes = [];
  const add = (method, path, access, fn) => {
    const keys = [];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '(\\d+)'; }) + '$');
    routes.push({ method, re, keys, access, fn });
  };
  const at = () => new Date(clock()).toISOString();
  const actorOf = (c) => 'staff:' + c.user.email;

  function conversation(id) {
    const c = store.getConversation(db, id);
    if (!c) throw new StaffError(404, 'Conversation not found.');
    return c;
  }

  function setStatus(c, id, status) {
    const cur = conversation(id);
    if (cur.status === status) return cur;
    return db.tx(() => {
      if (status === 'open') db.run('UPDATE conversations SET unknown_count = 0 WHERE id = ?', id);
      return store.setConversationStatus(db, id, status, actorOf(c), at());
    });
  }

  // ---- public
  add('GET', '/status', 'public', () => ({ ...auth.status(), shop_name: settings.getSettings(db).shop_name }));
  add('POST', '/setup', 'public', async (c) => {
    const b = await readBody(c.request, ['name', 'email', 'password', 'setup_code']);
    const u = auth.setup(b);
    c.login(u.id);
    return u;
  });
  add('POST', '/login', 'public', async (c) => {
    const b = await readBody(c.request, ['email', 'password']);
    const u = auth.login(b.email, b.password, c.ip);
    c.login(u.id);
    return u;
  });

  // ---- signed in
  add('POST', '/logout', 'staff', (c) => { auth.endSessions(c.user.id); c.logout(); return { ok: true }; });
  add('GET', '/me', 'staff', (c) => c.user);

  add('GET', '/conversations', 'staff', (c) => {
    const status = c.query.get('status') || 'active';
    if (!LIST_STATUSES.includes(status)) throw new StaffError(400, 'status must be one of ' + LIST_STATUSES.join(', ') + '.');
    const where = status === 'all' ? '' : status === 'active' ? " WHERE status != 'closed'" : ' WHERE status = ?';
    const args = status === 'all' || status === 'active' ? [] : [status];
    // Chats waiting for a person come first, then the newest.
    const rows = db.all("SELECT * FROM conversations" + where + " ORDER BY CASE status WHEN 'needs_human' THEN 0 WHEN 'staff' THEN 1 ELSE 2 END, last_at DESC, id DESC LIMIT 200", ...args);
    return { conversations: rows.map((r) => conversationRow(db, r)) };
  });

  add('GET', '/conversations/:id', 'staff', (c) => {
    const conv = conversation(c.id);
    return {
      conversation: conversationRow(db, conv),
      // Staff see every message, including tool results and notes the
      // customer never sees (a blocked draft, a provider error).
      messages: store.getMessages(db, conv.id).map((m) => ({
        id: m.id, role: m.role, text: m.body, tool_name: m.tool_name, tool_result: m.tool_result, at: m.created_at,
      })),
      bookings: db.all('SELECT id FROM bookings WHERE conversation_id = ? ORDER BY starts_at', conv.id).map((r) => store.getBooking(db, r.id)),
      inbox_messages: db.all('SELECT * FROM inbox_messages WHERE conversation_id = ? ORDER BY id', conv.id),
    };
  });

  add('POST', '/conversations/:id/takeover', 'staff', async (c) => {
    await readBody(c.request, []);
    const conv = conversation(c.id);
    if (conv.status === 'closed') throw new StaffError(409, 'This conversation is closed.');
    return { conversation: conversationRow(db, setStatus(c, c.id, 'staff')) };
  });

  add('POST', '/conversations/:id/reply', 'staff', async (c) => {
    const b = await readBody(c.request, ['text']);
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) throw new StaffError(400, 'Type a reply first.');
    if (text.length > 2000) throw new StaffError(400, 'That reply is too long.');
    const conv = conversation(c.id);
    if (conv.status === 'closed') throw new StaffError(409, 'This conversation is closed.');
    // A text conversation is answered by text, from the shop's own Twilio
    // number. The reply is kept only once Twilio has taken it.
    if (conv.channel === 'sms') {
      const contact = contactOf(db, conv.contact_id);
      if (!contact || !contact.phone) throw new StaffError(409, 'This conversation has no phone number to text.');
      if (phone.isOptedOut(db, contact.phone)) throw new StaffError(409, 'This customer replied STOP, so no text can be sent. Call them instead.');
      const tw = twilio.fromSettings(settings.getSettings(db), { fetch: fetchFn });
      if (!tw) throw new StaffError(409, 'Texts need Twilio. Switch it on in Settings, Phone.');
      try {
        await tw.sms.send({ to: contact.phone, body: text });
      } catch (e) {
        throw new StaffError(502, 'Not sent. ' + e.message);
      }
    } else if (conv.channel !== 'chat') {
      throw new StaffError(409, 'Replies on this channel are not built yet.');
    }
    // Replying takes the conversation over, so the assistant does not answer
    // on top of a person.
    return db.tx(() => {
      const now = setStatus(c, c.id, 'staff');
      const id = store.addMessage(db, now.id, { role: 'staff', body: text }, at());
      return { message: { id, role: 'staff', text, at: at() }, conversation: conversationRow(db, store.getConversation(db, now.id)) };
    });
  });

  add('POST', '/conversations/:id/release', 'staff', async (c) => {
    await readBody(c.request, []);
    const conv = conversation(c.id);
    if (conv.status === 'closed') throw new StaffError(409, 'This conversation is closed.');
    return { conversation: conversationRow(db, setStatus(c, c.id, 'open')) };
  });

  add('POST', '/conversations/:id/close', 'staff', async (c) => {
    await readBody(c.request, []);
    conversation(c.id);
    return { conversation: conversationRow(db, setStatus(c, c.id, 'closed')) };
  });

  // ---- export and delete (see src/privacy.js and docs/PRIVACY.md)
  add('GET', '/conversations/:id/export', 'staff', (c) => {
    const out = privacy.exportConversation(db, c.id, at());
    if (!out) throw new StaffError(404, 'Conversation not found.');
    return download(JSON.stringify(out, null, 2), 'application/json', 'conversation-' + c.id + '.json');
  });
  add('POST', '/conversations/:id/delete', 'admin', async (c) => {
    await readBody(c.request, []);
    const out = privacy.deleteConversation(db, c.id, actorOf(c), at());
    if (!out) throw new StaffError(404, 'Conversation not found.');
    return { deleted: out };
  });
  add('GET', '/conversations/export', 'admin', (c) => {
    const format = c.query.get('format') || 'json';
    if (!['json', 'csv'].includes(format)) throw new StaffError(400, 'format must be json or csv.');
    const out = privacy.exportConversations(db, {
      from: c.query.get('from'), to: c.query.get('to'), after_id: c.query.get('after_id'),
    }, at());
    const day = at().slice(0, 10);
    const part = out.next_after_id || c.query.get('after_id') ? '-from-' + ((Number(c.query.get('after_id')) || 0) + 1) : '';
    const headers = { 'X-Export-More': out.more ? '1' : '0', 'X-Export-Next-After-Id': out.next_after_id == null ? '' : String(out.next_after_id) };
    const res = format === 'csv'
      ? download(privacy.toCsv(out), 'text/csv', 'conversations-' + day + part + '.csv')
      : download(JSON.stringify(out, null, 2), 'application/json', 'conversations-' + day + part + '.json');
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
    return res;
  });
  add('POST', '/conversations/delete-all', 'admin', async (c) => {
    const b = await readBody(c.request, ['confirm']);
    if (b.confirm !== DELETE_ALL_PHRASE) throw new StaffError(400, 'Type ' + DELETE_ALL_PHRASE + ' to confirm.');
    testchat.removeAll(db);
    return { deleted: privacy.deleteAllConversations(db, actorOf(c), at()) };
  });
  add('GET', '/retention', 'admin', () => privacy.retentionInfo(db));
  add('POST', '/retention/run', 'admin', async (c) => {
    await readBody(c.request, []);
    const out = privacy.prune(db, clock());
    return { cleanup: out, retention: privacy.retentionInfo(db) };
  });

  add('GET', '/inbox-messages', 'staff', (c) => ({
    inbox_messages: store.listInboxMessages(db, { open: c.query.get('open') === '1' }),
  }));
  add('POST', '/inbox-messages/:id/handled', 'staff', async (c) => {
    await readBody(c.request, []);
    const m = store.markHandled(db, c.id, at());
    if (!m) throw new StaffError(404, 'Message not found.');
    return { inbox_message: m };
  });

  add('GET', '/bookings', 'staff', (c) => {
    const q = (k) => c.query.get(k) || undefined;
    const status = q('status');
    if (status && !['booked', 'cancelled', 'done', 'no_show'].includes(status)) throw new StaffError(400, 'Unknown booking status.');
    for (const k of ['from', 'to']) if (q(k) && Number.isNaN(Date.parse(q(k)))) throw new StaffError(400, k + ' must be a date.');
    // The ticket started from each booking, so staff see which ones are checked in.
    const codes = new Map(db.all('SELECT booking_id, code FROM tickets WHERE booking_id IS NOT NULL').map((r) => [r.booking_id, r.code]));
    return {
      bookings: store.listBookings(db, { from: q('from'), to: q('to'), status }).map((b) => ({ ...b, ticket_code: codes.get(b.id) || null })),
      tickets_here: !tickets.usesPos(db),
    };
  });
  add('POST', '/bookings/:id/cancel', 'staff', async (c) => {
    await readBody(c.request, []);
    if (!store.getBooking(db, c.id)) throw new StaffError(404, 'Booking not found.');
    return { booking: store.cancelBooking(db, c.id, actorOf(c), at()) };
  });

  // ---- repair tickets
  add('GET', '/tickets', 'staff', (c) => {
    const open = c.query.get('open') !== '0';
    return {
      tickets: tickets.listTickets(db, { open, q: c.query.get('q') || '' }),
      open, uses_pos: tickets.usesPos(db), status_suggestions: tickets.STATUS_SUGGESTIONS,
    };
  });
  add('POST', '/tickets', 'staff', async (c) => {
    const b = await readBody(c.request, tickets.FIELDS);
    return { ticket: tickets.createTicket(db, b, actorOf(c), clock()) };
  });
  add('PUT', '/tickets/:id', 'staff', async (c) => {
    const b = await readBody(c.request, tickets.FIELDS.filter((k) => k !== 'booking_id'));
    return { ticket: tickets.updateTicket(db, c.id, b, actorOf(c), clock()) };
  });
  add('POST', '/tickets/:id/close', 'staff', async (c) => {
    await readBody(c.request, []);
    return { ticket: tickets.closeTicket(db, c.id, actorOf(c), clock()) };
  });
  add('POST', '/tickets/:id/reopen', 'staff', async (c) => {
    await readBody(c.request, []);
    return { ticket: tickets.reopenTicket(db, c.id, actorOf(c), clock()) };
  });
  add('POST', '/tickets/:id/delete', 'admin', async (c) => {
    await readBody(c.request, []);
    return tickets.deleteTicket(db, c.id, actorOf(c), clock());
  });

  add('GET', '/parts', 'staff', () => partsPanel(db, clock()));
  add('POST', '/parts/search', 'staff', async (c) => {
    const b = await readBody(c.request, ['q']);
    const q = typeof b.q === 'string' ? b.q.replace(/\s+/g, ' ').trim() : '';
    if (!q) throw new StaffError(400, 'Type what you are looking for.');
    return { query: q.slice(0, 120), order_url: parts.partsLink(q, 'inbox_parts_panel') };
  });

  add('GET', '/users', 'admin', () => ({ users: auth.listUsers() }));
  add('POST', '/users', 'admin', async (c) => {
    const b = await readBody(c.request, ['name', 'email', 'password', 'role']);
    return { user: auth.addUser(b, actorOf(c)) };
  });
  add('PUT', '/users/:id', 'admin', async (c) => {
    const b = await readBody(c.request, ['name', 'email', 'password', 'role', 'active']);
    return { user: auth.updateUser(c.id, b, actorOf(c)) };
  });

  // ---- settings (admin)
  const settingsView = () => ({
    settings: settings.publicSettings(db),
    hours: store.getHours(db),
    closures: store.getClosures(db),
    price_list: { rows: db.get('SELECT COUNT(*) AS n FROM price_list').n, updated_at: db.get('SELECT MAX(updated_at) AS at FROM price_list').at || null },
    retention: privacy.retentionInfo(db),
    // What is still needed for missed-call text back. The Twilio addresses are
    // shown by the staff app from its own address.
    phone: { missing: phone.phoneMissing(settings.getSettings(db)) },
  });
  add('GET', '/settings', 'admin', settingsView);
  add('PUT', '/settings', 'admin', async (c) => {
    const b = await readBody(c.request, settings.KEYS, MAX_SETTINGS_BODY);
    if (!Object.keys(b).length) throw new StaffError(400, 'Nothing to save.');
    settings.updateSettings(db, b, actorOf(c));
    return settingsView();
  });
  add('PUT', '/hours', 'admin', async (c) => {
    const b = await readBody(c.request, ['hours'], MAX_SETTINGS_BODY);
    if (!Array.isArray(b.hours)) throw new StaffError(400, 'hours must be a list.');
    store.saveHours(db, b.hours, actorOf(c), at());
    return settingsView();
  });
  add('PUT', '/closures', 'admin', async (c) => {
    const b = await readBody(c.request, ['closures'], MAX_SETTINGS_BODY);
    if (!Array.isArray(b.closures)) throw new StaffError(400, 'closures must be a list.');
    if (b.closures.length > 366) throw new StaffError(400, 'At most 366 closed dates.');
    store.saveClosures(db, b.closures, actorOf(c), at());
    return settingsView();
  });

  // Uses the saved address and key, so staff save first, then test. The answer
  // shows only what the POS calls the shop, so staff can see it is the right one.
  add('POST', '/pos/test', 'admin', async (c) => {
    await readBody(c.request, []);
    const s = settings.getSettings(db);
    if (!s.pos_url || !s.pos_api_key) throw new StaffError(400, 'Save the OpenRepairPOS address and API key first.');
    let info;
    try {
      info = await pos.createOpenRepairPos({ url: s.pos_url, apiKey: s.pos_api_key, fetch: fetchFn }).shopInfo();
    } catch (e) {
      return { ok: false, error: String((e && e.message) || 'OpenRepairPOS did not answer.').slice(0, 200) };
    }
    return { ok: true, shop: info };
  });

  // ---- go-live check: what is still needed before the assistant answers alone
  add('GET', '/golive', 'staff', () => golive.check(db, { providerSet: providerSet() === true }));

  // ---- test chats: each staff member sees only their own (src/testchat.js)
  const testChat = (c) => {
    const chat = testchat.getChat(db, c.id, c.user.id);
    if (!chat) throw new StaffError(404, 'Test chat not found.');
    return chat;
  };
  add('GET', '/test-chats', 'staff', (c) => ({ test_chats: testchat.list(db, c.user.id) }));
  add('POST', '/test-chats', 'staff', async (c) => {
    await readBody(c.request, []);
    return testchat.view(db, testchat.start(db, c.user.id, at()));
  });
  add('GET', '/test-chats/:id', 'staff', (c) => testchat.view(db, testChat(c)));
  add('POST', '/test-chats/:id/send', 'staff', async (c) => {
    const b = await readBody(c.request, ['text']);
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) throw new StaffError(400, 'Type a question first.');
    if (text.length > 2000) throw new StaffError(400, 'That message is too long.');
    const chat = testChat(c);
    if (providerSet() !== true) throw new StaffError(409, 'Choose an AI model in Settings first. Test chats use the same model as customers.');
    if (!testchat.withinLimit(db, c.user.id, clock())) throw new StaffError(429, 'That is ' + testchat.SENDS_PER_HOUR + ' test messages this hour. Please try again later.');
    return testchat.send(db, getProvider(), chat, { text, now: at(), fetch: fetchFn });
  });
  add('POST', '/test-chats/:id/delete', 'staff', async (c) => {
    await readBody(c.request, []);
    testChat(c);
    testchat.remove(db, c.id);
    return { deleted: true };
  });

  // ---- price list
  add('GET', '/price-list', 'staff', () => ({ currency: settings.getSettings(db).currency, rows: store.getPriceList(db) }));
  add('GET', '/price-list/csv', 'staff', () => new Response(pricelist.toCsv(store.getPriceList(db)), {
    status: 200,
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="price-list.csv"' },
  }));
  add('POST', '/price-list/preview', 'admin', async (c) => {
    const b = await readBody(c.request, ['csv', 'mode'], MAX_UPLOAD_BODY);
    return previewOut(db, uploadPlan(db, b));
  });
  // The upload is read again here, never taken from the browser as rows. When
  // expect is sent (the counts the preview showed) and the list changed since,
  // nothing is saved, so staff never save something they did not see.
  add('POST', '/price-list/save', 'admin', async (c) => {
    const b = await readBody(c.request, ['csv', 'mode', 'expect'], MAX_UPLOAD_BODY);
    const plan = uploadPlan(db, b);
    const out = previewOut(db, plan);
    if (b.expect != null) {
      const e = b.expect;
      if (!e || typeof e !== 'object' || ['added', 'changed', 'removed'].some((k) => e[k] !== out.counts[k])) {
        throw new StaffError(409, 'The price list changed since the preview. Preview the file again.');
      }
    }
    store.savePriceList(db, plan.preview.result, actorOf(c), at());
    return { saved: true, counts: out.counts, rejected_count: out.rejected_count, rows: out.counts.after };
  });

  async function handle(request, path, ip) {
    const url = new URL(request.url);
    const route = routes.find((r) => r.method === request.method && r.re.test(path));
    if (!route) {
      return json(routes.some((r) => r.re.test(path)) ? 405 : 404, { error: routes.some((r) => r.re.test(path)) ? 'Method not allowed.' : 'Not found.' });
    }
    const headers = {};
    const secure = url.protocol === 'https:' ? '; Secure' : '';
    const m = path.match(route.re);
    const c = {
      request, ip, query: url.searchParams,
      id: route.keys.length ? Number(m[1]) : null,
      login(id) { headers['Set-Cookie'] = COOKIE + '=' + encodeURIComponent(auth.makeSession(id)) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + (14 * 86400) + secure; },
      logout() { headers['Set-Cookie'] = COOKIE + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + secure; },
    };
    try {
      if (request.method !== 'GET' && !sameOrigin(request, url)) throw new StaffError(403, 'Cross-site request blocked.');
      if (route.access !== 'public') {
        c.user = auth.readSession(cookieOf(request, COOKIE));
        if (!c.user) throw new StaffError(401, 'Not signed in.');
        if (RANK[c.user.role] < RANK[route.access]) throw new StaffError(403, 'Only an admin can do that.');
      }
      const out = await route.fn(c);
      if (out instanceof Response) return out;
      return json(200, out, headers);
    } catch (e) {
      if (e instanceof StaffError || e instanceof AuthError || e instanceof tickets.TicketError) return json(e.status, { error: e.message });
      if (e && e.status === 400 && typeof e.message === 'string') return json(400, { error: e.message });
      return json(500, { error: 'Something went wrong. Please try again.' });
    }
  }

  return Object.freeze({ handle });
}

module.exports = Object.freeze({ COOKIE, DELETE_ALL_PHRASE, LIST_STATUSES, PANEL_DAYS, MAX_UPLOAD_BODY, UPLOAD_MODES, createStaffApi, partsPanel });
