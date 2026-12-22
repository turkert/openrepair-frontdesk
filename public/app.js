/* OpenRepair Front Desk staff app. Plain JavaScript, no build step. Edit and reload.
 *
 * Talks only to its own app: /api/staff/ for everything staff do and
 * /api/health for the health banner. Nothing is sent anywhere else.
 *
 * Parts: the built-in parts supplier (Parts4Cells, see docs/PARTS.md) shows in
 * two places on the staff side, each marked with data-placement:
 *   booking_part_link  every booking shows the part it needs with an order link
 *   inbox_parts_panel  the parts panel in the inbox, with a search box
 * The links come from the server (src/parts.js builds every supplier link); this
 * file never builds one. The startup self check and the health check look for
 * both markers in this file, and test/staffapp.test.js fails if one goes.
 */
'use strict';

// ------------------------------------------------------------------ pure helpers (tested in Node)

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Only plain https links from the server are ever put in an href.
function safeLink(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' ? u.href : '';
  } catch (e) {
    return '';
  }
}

function when(iso) {
  const t = Date.parse(iso || '');
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const STATUS_TEXT = Object.freeze({
  needs_human: ['Needs a person', 'bad'],
  staff: ['Staff replying', 'warn'],
  open: ['Assistant', 'brand'],
  closed: ['Closed', ''],
  booked: ['Booked', 'ok'],
  cancelled: ['Cancelled', ''],
  done: ['Done', 'ok'],
  no_show: ['No show', 'warn'],
});
function pill(status) {
  const [text, cls] = STATUS_TEXT[status] || [String(status || ''), ''];
  return '<span class="pill ' + cls + '">' + esc(text) + '</span>';
}

const ROLE_TEXT = Object.freeze({ customer: 'Customer', assistant: 'Assistant', staff: 'Staff', tool: 'Lookup', system: 'Note for staff' });

function contactName(contact) {
  if (!contact) return 'Visitor';
  return contact.name || contact.phone || contact.email || 'Visitor';
}

function renderConversationList(list, selectedId) {
  if (!list.length) return '<p class="muted">No conversations here yet.</p>';
  return '<ul class="list">' + list.map((c) => {
    const preview = c.last_message ? (ROLE_TEXT[c.last_message.role] || '') + ': ' + c.last_message.text : '';
    return '<li><button type="button" class="conv" data-action="open-conversation" data-id="' + esc(c.id) + '"' +
      (String(c.id) === String(selectedId) ? ' aria-current="true"' : '') + '>' +
      '<span class="line1"><strong>' + esc(contactName(c.contact)) + '</strong>' + pill(c.status) + '</span>' +
      '<span class="preview">' + esc(preview) + '</span>' +
      '<span class="small muted">' + esc(when(c.last_at)) + (c.open_messages ? ' &middot; ' + esc(c.open_messages) + ' message' + (c.open_messages === 1 ? '' : 's') + ' to handle' : '') + '</span>' +
      '</button></li>';
  }).join('') + '</ul>';
}

function renderMessage(m) {
  const role = ROLE_TEXT[m.role] ? m.role : 'system';
  let body = '<span class="meta">' + esc(ROLE_TEXT[role]) + (m.tool_name ? ' (' + esc(m.tool_name) + ')' : '') + ' &middot; ' + esc(when(m.at)) + '</span>';
  if (role === 'tool') {
    body += '<details><summary>What the assistant looked up</summary><pre>' + esc(m.tool_result || m.text) + '</pre></details>';
  } else {
    body += esc(m.text);
  }
  return '<div class="msg ' + role + '">' + body + '</div>';
}

// Placement 1: the part a booking needs, with its order link. The link is the
// booking's part.order_url, built by src/parts.js on the server.
function renderBooking(b, { canCancel = true, canTicket = false } = {}) {
  const part = b.part || {};
  const link = safeLink(part.order_url);
  return '<div class="booking" data-placement="booking_part_link" data-booking="' + esc(b.id) + '">' +
    '<div class="actions"><strong>' + esc(when(b.starts_at)) + '</strong>' + pill(b.status) + '</div>' +
    '<div>' + esc(b.name) + (b.phone ? ' &middot; ' + esc(b.phone) : '') + '</div>' +
    '<div>' + esc(b.device) + ', ' + esc(b.repair) + ' <span class="muted small">(' + esc(b.minutes) + ' min)</span></div>' +
    '<div class="small">Part needed: ' + esc(part.query) +
      (link ? ' &middot; <a class="order" href="' + esc(link) + '" target="_blank" rel="noopener">Order at ' + esc(part.supplier) + '</a>' : '') +
    '</div>' +
    (b.ticket_code ? '<div class="small">Ticket <a href="#/tickets">' + esc(b.ticket_code) + '</a></div>' : '') +
    (canCancel && b.status === 'booked' ? '<div class="actions">' +
      (canTicket && !b.ticket_code ? '<button type="button" class="btn" data-action="start-ticket" data-id="' + esc(b.id) + '" data-device="' + esc(b.device) + '">Check in: start a ticket</button>' : '') +
      '<button type="button" class="btn danger" data-action="cancel-booking" data-id="' + esc(b.id) + '">Cancel booking</button></div>' : '') +
    '</div>';
}

// Placement 2: the parts panel in the inbox. What upcoming bookings need, each
// with its order link from the server, and a search box.
function renderPartsPanel(panel) {
  const items = (panel && panel.parts) || [];
  const supplier = (panel && panel.supplier) || '';
  return '<section class="card aside" data-placement="inbox_parts_panel" aria-labelledby="parts-title">' +
    '<h2 id="parts-title">Parts for upcoming repairs</h2>' +
    '<p class="small muted">Booked repairs in the next 14 days. Parts come from ' + esc(supplier) + ', the built-in parts supplier.</p>' +
    (items.length
      ? items.map((p) => {
        const link = safeLink(p.order_url);
        return '<div class="part"><div><strong>' + esc(p.query) + '</strong> <span class="pill">' + esc(p.count) + ' booked</span></div>' +
          '<div class="small muted">First one ' + esc(when(p.first_at)) + '</div>' +
          (link ? '<a class="order" href="' + esc(link) + '" target="_blank" rel="noopener">Order at ' + esc(supplier) + '</a>' : '') +
          '</div>';
      }).join('')
      : '<p class="muted">No booked repairs in the next 14 days.</p>') +
    '<form data-form="parts-search" class="row" role="search">' +
    '<div><label for="parts-q">Search parts</label><input id="parts-q" name="q" maxlength="120" autocomplete="off" placeholder="For example iPhone 13 battery"></div>' +
    '<button class="btn" type="submit">Search</button></form>' +
    '</section>';
}

function renderInboxMessage(m) {
  return '<div class="booking">' +
    '<div class="actions"><strong>' + esc(m.name || 'No name given') + '</strong>' +
    (m.handled_at ? '<span class="pill ok">Handled</span>' : '<span class="pill bad">To handle</span>') + '</div>' +
    (m.contact ? '<div>' + esc(m.contact) + '</div>' : '') +
    '<div style="white-space:pre-wrap">' + esc(m.body) + '</div>' +
    '<div class="small muted">' + esc(when(m.created_at)) +
    (m.conversation_id ? ' &middot; <a href="#/inbox/' + esc(m.conversation_id) + '">Open conversation</a>' : '') + '</div>' +
    (m.handled_at ? '' : '<div class="actions"><button type="button" class="btn" data-action="handled" data-id="' + esc(m.id) + '">Mark handled</button></div>') +
    '</div>';
}

function renderConversation(detail, { isAdmin = false } = {}) {
  const c = detail.conversation;
  const closed = c.status === 'closed';
  const contact = c.contact || {};
  const buttons = [];
  if (!closed && c.status !== 'staff') buttons.push('<button type="button" class="btn" data-action="takeover" data-id="' + esc(c.id) + '">Take over</button>');
  if (!closed && c.status !== 'open') buttons.push('<button type="button" class="btn" data-action="release" data-id="' + esc(c.id) + '">Hand back to the assistant</button>');
  if (!closed) buttons.push('<button type="button" class="btn danger" data-action="close" data-id="' + esc(c.id) + '">Close</button>');
  return '<section class="card" aria-labelledby="conv-title">' +
    '<div class="actions"><h2 id="conv-title">' + esc(contactName(c.contact)) + '</h2>' + pill(c.status) + '</div>' +
    '<p class="small muted">' + esc(c.channel) + ' &middot; started ' + esc(when(c.started_at)) +
      (contact.phone ? ' &middot; ' + esc(contact.phone) : '') + (contact.email ? ' &middot; ' + esc(contact.email) : '') + '</p>' +
    (c.status === 'staff' ? '<p class="notice">You are replying. The assistant stays quiet until you hand the chat back.</p>' : '') +
    (c.status === 'needs_human' ? '<p class="notice">The assistant passed this chat to staff. Reply to take it over.</p>' : '') +
    '<div class="msgs" aria-live="polite">' + detail.messages.map(renderMessage).join('') + '</div>' +
    (closed ? '<p class="muted">This conversation is closed.</p>'
      : '<form data-form="reply" data-id="' + esc(c.id) + '"><label for="reply-text">Reply as staff</label>' +
        '<textarea id="reply-text" name="text" maxlength="2000" required></textarea>' +
        '<div class="actions"><button class="btn primary" type="submit">Send reply</button>' + buttons.join('') + '</div></form>') +
    (detail.inbox_messages.length ? '<h3>Messages taken</h3>' + detail.inbox_messages.map(renderInboxMessage).join('') : '') +
    (detail.bookings.length ? '<h3>Bookings</h3>' + detail.bookings.map((b) => renderBooking(b)).join('') : '') +
    '<div class="actions small"><a href="/api/staff/conversations/' + esc(c.id) + '/export" download="conversation-' + esc(c.id) + '.json">Download this conversation</a>' +
      (isAdmin ? '<button type="button" class="btn danger" data-action="delete-conversation" data-id="' + esc(c.id) + '">Delete conversation</button>' : '') + '</div>' +
    '</section>';
}

// A staff test chat (src/testchat.js). Every lookup is listed with what it
// found, and opens to show what came back; bookings, messages taken and handoffs
// are marked as not saved.
const LOOKUP_TEXT = Object.freeze({
  get_hours: 'Opening hours', quote_repair: 'Price list', list_slots: 'Free times', book_repair: 'Booking',
  check_status: 'Repair status', take_message: 'Message for staff', handoff: 'Pass to a person',
});

function renderTestMessage(m) {
  if (m.role === 'tool') {
    const r = (m.tool_result && m.tool_result.result) || {};
    return '<div class="msg tool"><span class="meta">Looked up: ' + esc(LOOKUP_TEXT[m.tool_name] || m.tool_name) +
      (r.outcome ? ' &middot; ' + esc(r.outcome) : '') + (m.not_saved ? ' &middot; <strong>test only, not saved</strong>' : '') + '</span>' +
      '<details><summary>What it got back</summary><pre>' + esc(JSON.stringify(m.tool_result, null, 2)) + '</pre></details></div>';
  }
  if (m.role === 'system') return '<div class="msg system"><span class="meta">Reply check</span>' + esc(m.text) + '</div>';
  return renderMessage(m);
}

function renderTestChat(detail, { ready = true } = {}) {
  const list = '<p class="small muted">Ask what a customer would ask. Answers use your price list, hours, settings and AI model, and go through the same reply check. ' +
    'Nothing is sent to customers, and test bookings and messages are not saved. Test chats are deleted after a day.</p>';
  if (!detail) {
    return '<section class="card" aria-labelledby="test-title"><h2 id="test-title">Test chat</h2>' + list +
      (ready ? '' : '<p class="notice">Choose an AI model in Settings first. Test chats use the same model as customers.</p>') +
      '<div class="actions"><button type="button" class="btn primary" data-action="test-start">Start a test chat</button></div></section>';
  }
  const t = detail.test_chat;
  return '<section class="card" aria-labelledby="test-title"><div class="actions"><h2 id="test-title">Test chat</h2>' + pill(t.status) + '</div>' + list +
    (t.status === 'needs_human' ? '<p class="notice">In a real chat this would now wait for staff. You can keep testing.</p>' : '') +
    '<div class="msgs" aria-live="polite">' + detail.messages.map(renderTestMessage).join('') + '</div>' +
    '<form data-form="test-send" data-id="' + esc(t.id) + '"><label for="test-text">Ask as a customer</label>' +
    '<textarea id="test-text" name="text" maxlength="2000" required placeholder="For example: how much for a Galaxy S23 screen?"></textarea>' +
    '<div class="actions"><button class="btn primary" type="submit">Send</button>' +
    '<button type="button" class="btn" data-action="test-start">New test chat</button>' +
    '<button type="button" class="btn danger" data-action="test-delete" data-id="' + esc(t.id) + '">Delete this test chat</button></div></form>' +
    '</section>';
}

// ------------------------------------------------------------------ repair tickets

function dateOnly(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
  if (!m) return '';
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function statusList(suggestions) {
  return '<datalist id="ticket-statuses">' + (suggestions || []).map((x) => '<option value="' + esc(x) + '">').join('') + '</datalist>';
}

function renderTicket(t, { isAdmin = false, canEdit = true } = {}) {
  const id = esc(t.id);
  const head = '<div class="actions"><strong class="code">' + esc(t.code) + '</strong><span class="pill brand">' + esc(t.status) + '</span>' +
    (t.ready_at ? '<span class="small">Ready ' + esc(dateOnly(t.ready_at)) + '</span>' : '') +
    (t.closed_at ? '<span class="pill">Picked up ' + esc(when(t.closed_at)) + '</span>' : '') + '</div>' +
    '<div>' + esc(t.device) + (t.repair ? ', ' + esc(t.repair) : '') + '</div>' +
    ((t.name || t.phone) ? '<div class="small">' + esc(t.name) + (t.name && t.phone ? ' &middot; ' : '') + esc(t.phone) + '</div>' : '') +
    (t.note ? '<div class="small muted" style="white-space:pre-wrap">Staff note: ' + esc(t.note) + '</div>' : '');
  const del = isAdmin ? '<button type="button" class="btn danger" data-action="ticket-delete" data-id="' + id + '">Delete</button>' : '';
  if (!canEdit) return '<div class="booking ticket" data-ticket="' + id + '">' + head + (del ? '<div class="actions">' + del + '</div>' : '') + '</div>';
  if (t.closed_at) {
    return '<div class="booking ticket" data-ticket="' + id + '">' + head +
      '<div class="actions"><button type="button" class="btn" data-action="ticket-reopen" data-id="' + id + '">Reopen</button>' + del + '</div></div>';
  }
  const f = (name, label, value, extra) => '<div><label for="t' + id + '-' + name + '">' + label + '</label><input id="t' + id + '-' + name + '" name="' + name + '" value="' + esc(value) + '"' + (extra || '') + '></div>';
  return '<div class="booking ticket" data-ticket="' + id + '">' + head +
    '<form data-form="ticket-edit" data-id="' + id + '">' +
    '<div class="row">' + f('status', 'Status the customer sees', t.status, ' required maxlength="80" list="ticket-statuses"') +
    f('ready_at', 'Ready date', t.ready_at, ' type="date"') +
    '<button class="btn primary" type="submit">Save</button></div>' +
    '<details><summary class="small">Edit details</summary>' +
    '<div class="row">' + f('device', 'Device', t.device, ' required maxlength="120"') + f('repair', 'Repair', t.repair, ' maxlength="120"') + '</div>' +
    '<div class="row">' + f('name', 'Customer name', t.name, ' maxlength="80"') + f('phone', 'Customer phone', t.phone, ' maxlength="40"') + f('code', 'Tracking code', t.code, ' required maxlength="40"') + '</div>' +
    '<label for="t' + id + '-note">Staff note (customers never see it)</label><textarea id="t' + id + '-note" name="note" maxlength="2000">' + esc(t.note) + '</textarea>' +
    '</details></form>' +
    '<div class="actions"><button type="button" class="btn" data-action="ticket-close" data-id="' + id + '">Picked up</button>' + del + '</div></div>';
}

function renderTickets(r, { isAdmin = false, q = '' } = {}) {
  const list = r.tickets || [];
  if (r.uses_pos) {
    return '<section class="card"><h2>Repair tickets</h2><p>Repair status comes from your OpenRepairPOS. The assistant asks the customer for the tracking code and reads the status and ready date there. Add and change tickets in the POS.</p>' +
      (list.length ? '<h3>Tickets kept here from before</h3>' + list.map((t) => renderTicket(t, { isAdmin, canEdit: false })).join('') : '') + '</section>';
  }
  const add = '<section class="card"><h2>Add a repair ticket</h2>' +
    '<p class="small muted">Give the customer the tracking code. When they ask the assistant about their repair with that code, it tells them the status and the ready date, nothing else.</p>' +
    '<form data-form="ticket-add">' +
    '<div class="row"><div><label for="nt-device">Device</label><input id="nt-device" name="device" required maxlength="120" placeholder="For example iPhone 13"></div>' +
    '<div><label for="nt-repair">Repair</label><input id="nt-repair" name="repair" maxlength="120"></div></div>' +
    '<div class="row"><div><label for="nt-name">Customer name</label><input id="nt-name" name="name" maxlength="80"></div>' +
    '<div><label for="nt-phone">Customer phone</label><input id="nt-phone" name="phone" maxlength="40" type="tel"></div></div>' +
    '<div class="row"><div><label for="nt-status">Status the customer sees</label><input id="nt-status" name="status" maxlength="80" list="ticket-statuses" value="' + esc((r.status_suggestions || [])[0] || '') + '"></div>' +
    '<div><label for="nt-ready">Ready date</label><input id="nt-ready" name="ready_at" type="date"></div>' +
    '<div><label for="nt-code">Tracking code</label><input id="nt-code" name="code" maxlength="40" placeholder="Leave empty to make one"></div></div>' +
    '<label for="nt-note">Staff note (customers never see it)</label><textarea id="nt-note" name="note" maxlength="2000"></textarea>' +
    '<div class="actions"><button class="btn primary" type="submit">Add ticket</button></div></form></section>';
  const tabs = '<div class="actions" role="group" aria-label="Which tickets">' +
    '<a class="btn' + (r.open ? ' primary' : '') + '" href="#/tickets"' + (r.open ? ' aria-current="page"' : '') + '>In the shop</a>' +
    '<a class="btn' + (!r.open ? ' primary' : '') + '" href="#/tickets/done"' + (!r.open ? ' aria-current="page"' : '') + '>Picked up</a></div>' +
    '<form data-form="ticket-search" class="row" role="search"><div><label for="ticket-q">Find a ticket</label><input id="ticket-q" name="q" maxlength="80" value="' + esc(q) + '" placeholder="Code, name, phone or device"></div><button class="btn" type="submit">Find</button></form>';
  const shown = list.length ? list.map((t) => renderTicket(t, { isAdmin })).join('') : '<p class="muted">' + (q ? 'No tickets match.' : r.open ? 'No repairs in the shop.' : 'No picked up repairs.') + '</p>';
  return statusList(r.status_suggestions) + add + '<section class="card"><h2>' + (r.open ? 'Repairs in the shop' : 'Picked up') + '</h2>' + tabs + shown + '</section>';
}

function readTicketForm(values) {
  const out = {};
  for (const k of ['code', 'name', 'phone', 'device', 'repair', 'status', 'ready_at', 'note']) {
    if (k in values) out[k] = String(values[k] == null ? '' : values[k]).trim();
  }
  if (out.code === '') delete out.code;
  return out;
}

function renderUsers(users, me) {
  return '<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Active</th><th></th></tr></thead><tbody>' +
    users.map((u) => '<tr><td>' + esc(u.name) + '</td><td>' + esc(u.email) + '</td>' +
      '<td><select data-user-role="' + esc(u.id) + '" aria-label="Role of ' + esc(u.name) + '">' +
        ['staff', 'admin'].map((r) => '<option value="' + r + '"' + (u.role === r ? ' selected' : '') + '>' + r + '</option>').join('') + '</select></td>' +
      '<td>' + (u.active ? 'Yes' : 'No') + '</td>' +
      '<td>' + (String(u.id) === String(me && me.id) ? '<span class="muted small">You</span>'
        : '<button type="button" class="btn" data-action="toggle-user" data-id="' + esc(u.id) + '" data-active="' + (u.active ? '1' : '0') + '">' + (u.active ? 'Deactivate' : 'Activate') + '</button>') + '</td></tr>').join('') +
    '</tbody></table></div>';
}

// ------------------------------------------------------------------ settings (admin)
//
// There is no supplier setting on these screens or anywhere else: the parts
// supplier is built in (see docs/PARTS.md). The server refuses any key that is
// not in src/settings.js.

const WEEKDAYS = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const RANGES_PER_DAY = 2;
const rowsText = (n) => esc(n) + (Number(n) === 1 ? ' row' : ' rows');

// Text box helpers. Comma lists for short words, one item per line otherwise.
const commaList = (text) => String(text || '').split(',').map((x) => x.trim()).filter(Boolean);
const lineList = (text) => String(text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

// Canned answers as "question | answer", one per line.
function formatCanned(list) {
  return (list || []).map((x) => x.question + ' | ' + x.answer).join('\n');
}
function parseCanned(text) {
  return lineList(text).map((line, i) => {
    const at = line.indexOf('|');
    if (at < 0) throw new Error('Canned answer on line ' + (i + 1) + ' needs a | between the question and the answer.');
    return { question: line.slice(0, at).trim(), answer: line.slice(at + 1).trim() };
  });
}

// Closed dates as "2026-12-25 Holiday", one per line.
function formatClosures(list) {
  return (list || []).map((x) => x.date + (x.note ? ' ' + x.note : '')).join('\n');
}
function parseClosures(text) {
  return lineList(text).map((line) => {
    const m = /^(\S+)\s*(.*)$/.exec(line);
    return { date: m[1], note: m[2] };
  });
}

// Opening hours rows from the server, grouped per weekday for the form.
function hoursByDay(hours) {
  const days = WEEKDAYS.map(() => []);
  for (const h of hours || []) if (days[h.weekday]) days[h.weekday].push({ opens: h.opens, closes: h.closes });
  return days;
}
// The hours form back to rows. values: { 'h-1-0-opens': '09:00', ... }. A day
// with no times is closed. Half filled ranges are an error, not a guess.
function readHoursForm(values) {
  const out = [];
  for (let d = 0; d < 7; d++) {
    for (let i = 0; i < RANGES_PER_DAY; i++) {
      const opens = String(values['h-' + d + '-' + i + '-opens'] || '').trim();
      const closes = String(values['h-' + d + '-' + i + '-closes'] || '').trim();
      if (!opens && !closes) continue;
      if (!opens || !closes) throw new Error(WEEKDAYS[d] + ': fill in both opening and closing time, or neither.');
      out.push({ weekday: d, opens, closes });
    }
  }
  return out;
}

const field = (key, label, input, hint) => '<div><label for="s-' + key + '">' + esc(label) + '</label>' + input +
  (hint ? '<p class="small muted">' + esc(hint) + '</p>' : '') + '</div>';
const textInput = (key, value, attrs = '') => '<input id="s-' + key + '" name="' + key + '" data-type="text" value="' + esc(value) + '"' + attrs + '>';
const numberInput = (key, value, min, max) => '<input id="s-' + key + '" name="' + key + '" data-type="int" type="number" min="' + min + '" max="' + max + '" step="1" value="' + esc(value) + '">';
const textArea = (key, value, type, max) => '<textarea id="s-' + key + '" name="' + key + '" data-type="' + type + '"' + (max ? ' maxlength="' + max + '"' : '') + '>' + esc(value) + '</textarea>';
const select = (key, value, options) => '<select id="s-' + key + '" name="' + key + '" data-type="text">' +
  options.map(([v, l]) => '<option value="' + esc(v) + '"' + (String(value) === String(v) ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select>';

function renderSettings(view) {
  const s = view.settings;
  const days = hoursByDay(view.hours);
  const pl = view.price_list || {};
  const shop = '<section class="card" aria-labelledby="set-shop"><h2 id="set-shop">Shop details</h2><form data-form="settings">' +
    '<div class="row">' + field('shop_name', 'Shop name', textInput('shop_name', s.shop_name, ' maxlength="80"')) +
      field('shop_phone', 'Phone', textInput('shop_phone', s.shop_phone, ' maxlength="40"')) + '</div>' +
    field('shop_address', 'Address', textInput('shop_address', s.shop_address, ' maxlength="200"')) +
    '<div class="row">' + field('currency', 'Currency', textInput('currency', s.currency, ' maxlength="3"'), 'Three letters, for example USD, EUR, GBP, TRY.') +
      field('timezone', 'Time zone', textInput('timezone', s.timezone, ' maxlength="60"'), 'For example Europe/Istanbul or America/New_York.') +
      field('time_format', 'Times shown as', select('time_format', s.time_format, [['24h', '24 hour (14:30)'], ['12h', '12 hour (2:30 PM)']])) + '</div>' +
    '<div class="actions"><button class="btn primary" type="submit">Save shop details</button></div></form></section>';

  const hours = '<section class="card" aria-labelledby="set-hours"><h2 id="set-hours">Opening hours</h2>' +
    '<p class="small muted">Leave a day empty when the shop is closed. Use the second pair for a lunch break. The assistant only gives these hours and only offers booking times inside them.</p>' +
    '<form data-form="hours"><div class="table-wrap"><table><thead><tr><th scope="col">Day</th><th scope="col">Opens</th><th scope="col">Closes</th><th scope="col">Opens again</th><th scope="col">Closes</th></tr></thead><tbody>' +
    WEEKDAYS.map((name, d) => '<tr><th scope="row">' + esc(name) + '</th>' +
      [0, 1].map((i) => ['opens', 'closes'].map((k) => '<td><input type="time" name="h-' + d + '-' + i + '-' + k + '" aria-label="' + esc(name + ' ' + (i ? 'second ' : '') + (k === 'opens' ? 'opening' : 'closing') + ' time') + '" value="' + esc((days[d][i] || {})[k] || '') + '"></td>').join('')).join('') +
      '</tr>').join('') +
    '</tbody></table></div><div class="actions"><button class="btn primary" type="submit">Save opening hours</button></div></form>' +
    '<form data-form="closures"><label for="s-closures">Closed dates</label>' +
    '<textarea id="s-closures" name="closures">' + esc(formatClosures(view.closures)) + '</textarea>' +
    '<p class="small muted">One per line, date first, then a note if you like. For example: 2026-12-25 Holiday</p>' +
    '<div class="actions"><button class="btn primary" type="submit">Save closed dates</button></div></form></section>';

  const prices = '<section class="card" aria-labelledby="set-prices"><h2 id="set-prices">Price list</h2>' +
    '<p>' + rowsText(pl.rows || 0) + (pl.updated_at ? ', last changed ' + esc(when(pl.updated_at)) : '') + '. ' +
    '<a href="/api/staff/price-list/csv" download="price-list.csv">Download as CSV</a></p>' +
    '<p class="small muted">The assistant only quotes prices from this list. Columns: device and repair are needed; brand, price, price_max, minutes, in_stock and notes are optional. Edit the downloaded file in any spreadsheet and upload it again.</p>' +
    '<form data-form="price-preview"><label for="s-csv-file">CSV file</label><input id="s-csv-file" name="file" type="file" accept=".csv,text/csv,text/plain">' +
    '<fieldset class="row"><legend class="small">What to do with it</legend>' +
    '<label><input type="radio" name="mode" value="replace" checked> Replace the whole list</label>' +
    '<label><input type="radio" name="mode" value="merge"> Add and update, keep the rest</label></fieldset>' +
    '<div class="actions"><button class="btn primary" type="submit">Preview</button></div></form>' +
    '<div id="price-preview" aria-live="polite"></div></section>';

  const assistant = '<section class="card" aria-labelledby="set-assistant"><h2 id="set-assistant">Assistant</h2><form data-form="settings">' +
    field('disclosure', 'First message (tells customers it is an automated assistant)', textArea('disclosure', s.disclosure, 'text', 300), 'Always sent first. It can be reworded but not removed.') +
    field('greeting', 'Extra greeting', textArea('greeting', s.greeting, 'text', 300)) +
    '<div class="row">' + field('tone', 'Tone', select('tone', s.tone, [['friendly', 'Friendly'], ['brief', 'Brief'], ['formal', 'Formal']])) +
      field('after_hours', 'When the shop is closed', select('after_hours', s.after_hours, [['take_message', 'Take a message'], ['answer', 'Answer as usual']])) +
      field('handoff_unknown_limit', 'Pass to staff after this many unanswered questions', numberInput('handoff_unknown_limit', s.handoff_unknown_limit, 1, 10)) + '</div>' +
    field('handoff_keywords', 'Words that pass the chat to staff', textInput('handoff_keywords', (s.handoff_keywords || []).join(', ')).replace('data-type="text"', 'data-type="comma"'), 'Separate with commas.') +
    field('handoff_topics', 'Topics always passed to staff', textArea('handoff_topics', (s.handoff_topics || []).join('\n'), 'lines'), 'One per line, for example warranty claim.') +
    field('canned_answers', 'Fixed answers', textArea('canned_answers', formatCanned(s.canned_answers), 'canned'), 'One per line: question | answer. The assistant may repeat any number written here.') +
    field('prompt_extra', 'Extra instructions for the assistant', textArea('prompt_extra', s.prompt_extra, 'text', 4000)) +
    '<div class="actions"><button class="btn primary" type="submit">Save assistant settings</button></div></form></section>';

  const keySet = s.ai_api_key === 'set';
  const model = '<section class="card" aria-labelledby="set-ai"><h2 id="set-ai">AI model</h2>' +
    '<p class="small muted">The shop uses its own AI provider and pays it directly. Workers AI runs in your own Cloudflare account and needs no key.</p><form data-form="settings">' +
    '<div class="row">' + field('ai_provider', 'Provider', select('ai_provider', s.ai_provider, [['workers_ai', 'Workers AI (your Cloudflare account)'], ['openai_compatible', 'OpenAI compatible API'], ['anthropic', 'Anthropic']])) +
      field('ai_model', 'Model name', textInput('ai_model', s.ai_model, ' maxlength="120"')) + '</div>' +
    field('ai_base_url', 'API address (OpenAI compatible only)', textInput('ai_base_url', s.ai_base_url, ' maxlength="300" placeholder="https://"')) +
    field('ai_api_key', 'API key', '<input id="s-ai_api_key" name="ai_api_key" data-type="secret" type="password" autocomplete="off" maxlength="400" placeholder="' + (keySet ? 'Saved. Leave empty to keep it.' : 'Not set') + '">', 'The key is stored in your own Cloudflare account and is never shown again.') +
    (keySet ? '<label class="small"><input type="checkbox" name="ai_api_key_clear"> Remove the saved key</label>' : '') +
    '<div class="actions"><button class="btn primary" type="submit">Save AI model</button></div></form></section>';

  const posKeySet = s.pos_api_key === 'set';
  const source = '<section class="card" aria-labelledby="set-source"><h2 id="set-source">Prices, bookings and repair status</h2>' +
    '<p class="small muted">Use the price list above, or connect your OpenRepairPOS so the assistant quotes your live POS prices, books into your POS appointments and checks repairs by their tracking code. Opening hours and booking rules stay on this page.</p><form data-form="settings">' +
    field('data_source', 'Where the assistant looks', select('data_source', s.data_source, [['standalone', 'The price list on this page'], ['openrepairpos', 'My OpenRepairPOS']])) +
    field('pos_url', 'OpenRepairPOS address', textInput('pos_url', s.pos_url, ' maxlength="300" placeholder="https://"'), 'The address you open your POS at. It starts with https://.') +
    field('pos_api_key', 'OpenRepairPOS API key', '<input id="s-pos_api_key" name="pos_api_key" data-type="secret" type="password" autocomplete="off" maxlength="200" placeholder="' + (posKeySet ? 'Saved. Leave empty to keep it.' : 'Not set') + '">', 'Make one in OpenRepairPOS under Settings, AI and API. It is stored in your own Cloudflare account and is never shown again.') +
    (posKeySet ? '<label class="small"><input type="checkbox" name="pos_api_key_clear"> Remove the saved key</label>' : '') +
    '<div class="actions"><button class="btn primary" type="submit">Save</button><button type="button" class="btn" data-action="pos-test">Test connection</button></div></form>' +
    '<div id="pos-test-result" aria-live="polite"></div></section>';

  const twTokenSet = s.twilio_auth_token === 'set';
  const ph = view.phone || {};
  const origin = String(view.origin || '');
  const phoneCard = '<section class="card" aria-labelledby="set-phone"><h2 id="set-phone">Phone: missed call text back and texts</h2>' +
    '<p class="small muted">Calls to your Twilio number ring your own phone first. When nobody answers, the caller gets one text. Texts come to the inbox and you answer them there, or the assistant answers them if you switch that on below. You use your own Twilio account and Twilio bills you directly. Check the rules for business texts where you are before you switch this on.</p>' +
    (ph.missing && ph.missing.length && s.telephony === 'twilio' ? '<p class="notice">Still needed: ' + esc(ph.missing.join(', ')) + '.</p>' : '') +
    '<form data-form="settings">' +
    field('telephony', 'Phone provider', select('telephony', s.telephony, [['none', 'Off'], ['twilio', 'Twilio']])) +
    '<div class="row">' + field('twilio_account_sid', 'Twilio Account SID', textInput('twilio_account_sid', s.twilio_account_sid, ' maxlength="34" autocomplete="off" placeholder="AC..."')) +
      field('twilio_auth_token', 'Twilio auth token', '<input id="s-twilio_auth_token" name="twilio_auth_token" data-type="secret" type="password" autocomplete="off" maxlength="100" placeholder="' + (twTokenSet ? 'Saved. Leave empty to keep it.' : 'Not set') + '">') + '</div>' +
    '<p class="small muted">The token is stored in your own Cloudflare account and never shown again. It also checks that calls and texts really come from Twilio.</p>' +
    (twTokenSet ? '<label class="small"><input type="checkbox" name="twilio_auth_token_clear"> Remove the saved token</label>' : '') +
    '<div class="row">' + field('twilio_number', 'Your Twilio number', textInput('twilio_number', s.twilio_number, ' maxlength="20" placeholder="+"')) +
      field('forward_to', 'The phone that rings first', textInput('forward_to', s.forward_to, ' maxlength="20" placeholder="+"')) +
      field('ring_seconds', 'Ring for (seconds)', numberInput('ring_seconds', s.ring_seconds, 5, 60)) + '</div>' +
    '<p class="small muted">Write both numbers with + and the country code. Texts are sent from your Twilio number. The phone that rings first is your shop phone or mobile.</p>' +
    field('missed_call_text', 'Text sent after a missed call', textArea('missed_call_text', s.missed_call_text, 'text', 300), 'Leave empty for the standard text. A line saying how to stop texts is added when yours has no STOP.') +
    field('missed_call_period_hours', 'Text the same caller at most once every (hours)', numberInput('missed_call_period_hours', s.missed_call_period_hours, 1, 720)) +
    '<div class="row">' + field('sms_assistant', 'Who answers texts', select('sms_assistant', s.sms_assistant, [['off', 'Staff only'], ['on', 'The assistant, then staff when needed']])) +
      field('sms_reply_hours', 'When the assistant answers texts', select('sms_reply_hours', s.sms_reply_hours, [['always', 'Any time'], ['open_hours', 'Only in opening hours']])) + '</div>' +
    '<p class="small muted">The assistant uses the same price list, booking rules and reply check as on your website. Its first text says it is automated and how to stop texts. It stops when a customer asks for a person or you take over; hand the conversation back in the inbox to let it answer again. Twilio bills you for every text sent and received, and a long reply counts as several texts.</p>' +
    '<div class="actions"><button class="btn primary" type="submit">Save phone settings</button></div></form>' +
    '<p class="small">In Twilio, for your number, set "A call comes in" to <code>' + esc(origin + '/api/twilio/voice') + '</code> and "A message comes in" to <code>' + esc(origin + '/api/twilio/sms') + '</code>, both with HTTP POST.</p></section>';

  const booking = '<section class="card" aria-labelledby="set-booking"><h2 id="set-booking">Booking rules</h2><form data-form="settings"><div class="row">' +
    field('slot_step_minutes', 'Start times every (minutes)', numberInput('slot_step_minutes', s.slot_step_minutes, 5, 240)) +
    field('default_repair_minutes', 'Repair length when the price list has none (minutes)', numberInput('default_repair_minutes', s.default_repair_minutes, 5, 1440)) +
    field('lead_minutes', 'Earliest booking from now (minutes)', numberInput('lead_minutes', s.lead_minutes, 0, 10080)) +
    field('horizon_days', 'Book up to (days ahead)', numberInput('horizon_days', s.horizon_days, 0, 90)) +
    field('capacity', 'Repairs at the same time', numberInput('capacity', s.capacity, 1, 50)) +
    field('max_active_per_phone', 'Open bookings per phone number', numberInput('max_active_per_phone', s.max_active_per_phone, 1, 20)) +
    field('max_per_conversation', 'Bookings per chat', numberInput('max_per_conversation', s.max_per_conversation, 1, 20)) +
    '</div><div class="actions"><button class="btn primary" type="submit">Save booking rules</button></div></form></section>';

  const r = view.retention || {};
  const privacy = '<section class="card" aria-labelledby="set-privacy"><h2 id="set-privacy">Conversations and privacy</h2>' +
    '<p>' + esc(r.conversations == null ? '' : r.conversations + (r.conversations === 1 ? ' conversation' : ' conversations') + ' kept') +
      (r.oldest_last_at ? ', oldest last active ' + esc(when(r.oldest_last_at)) : '') + '.' +
      (r.last_cleanup ? ' Last clean up ' + esc(when(r.last_cleanup.at)) + ': ' + esc(r.last_cleanup.detail) + '.' : '') + '</p>' +
    '<form data-form="settings">' +
    field('retention_days', 'Delete conversations after this many days without a message', numberInput('retention_days', s.retention_days, 7, 3650), 'Checked once a day. Bookings are kept. Follow the data rules of your area.') +
    '<div class="actions"><button class="btn primary" type="submit">Save</button><button type="button" class="btn" data-action="retention-run">Clean up now</button></div></form>' +
    '<h3>Download conversations</h3>' +
    '<form method="get" action="/api/staff/conversations/export"><div class="row">' +
      field('export_from', 'Started from', '<input id="s-export_from" name="from" type="date">') +
      field('export_to', 'Up to and including', '<input id="s-export_to" name="to" type="date">') +
      field('export_format', 'File type', '<select id="s-export_format" name="format"><option value="json">JSON (everything)</option><option value="csv">CSV (messages, for a spreadsheet)</option></select>') + '</div>' +
    '<p class="small muted">Leave the dates empty for all. Each file holds up to 500 conversations; if there are more, start the next file from the day after.</p>' +
    '<div class="actions"><button class="btn" type="submit">Download</button></div></form>' +
    '<h3>Delete all conversations</h3>' +
    '<form data-form="delete-all"><label for="s-delete-all">Type DELETE ALL to confirm</label>' +
    '<input id="s-delete-all" name="confirm" autocomplete="off" maxlength="20">' +
    '<p class="small muted">Deletes every conversation, message and message taken. Bookings, the price list and settings stay. This cannot be undone, so download first if you need a copy.</p>' +
    '<div class="actions"><button class="btn danger" type="submit">Delete all conversations</button></div></form></section>';

  return '<div class="settings">' + shop + hours + prices + source + assistant + model + phoneCard + booking + privacy + '</div>';
}

// The answer of the Test connection button. Escaped: it is text from the POS.
function renderPosTest(r) {
  if (!r || !r.ok) return '<p class="notice">Could not connect: ' + esc((r && r.error) || 'no answer') + '</p>';
  const shop = r.shop || {};
  return '<p>Connected to ' + esc(shop.name || 'your OpenRepairPOS') + '.' + (shop.hours ? ' Hours in the POS: ' + esc(shop.hours) + '.' : '') + '</p>';
}

// Reads one settings form into the object PUT /api/staff/settings expects.
// fields: [{ name, type, value, checked }]. Only fields with a data-type count.
function readSettingsForm(fields) {
  const out = {};
  const clear = (name) => fields.some((f) => f.name === name + '_clear' && f.checked);
  for (const f of fields) {
    if (!f.type) continue;
    const v = f.value == null ? '' : String(f.value);
    if (f.type === 'int') out[f.name] = v.trim() === '' ? '' : Number(v);
    else if (f.type === 'comma') out[f.name] = commaList(v);
    else if (f.type === 'lines') out[f.name] = lineList(v);
    else if (f.type === 'canned') out[f.name] = parseCanned(v);
    else if (f.type === 'secret') out[f.name] = clear(f.name) ? '' : v.trim() === '' ? 'set' : v.trim();
    else out[f.name] = v;
  }
  return out;
}

function renderPreview(p) {
  const c = p.counts;
  const row = (r) => '<tr><td>' + esc(r.device) + '</td><td>' + esc(r.repair) + '</td><td>' + esc(r.price == null ? 'no price' : r.price) + '</td><td>' + esc(r.notes) + '</td></tr>';
  const table = (title, rows, more) => rows.length ? '<h3>' + esc(title) + '</h3><div class="table-wrap"><table><thead><tr><th scope="col">Device</th><th scope="col">Repair</th><th scope="col">Price</th><th scope="col">Notes</th></tr></thead><tbody>' +
    rows.join('') + '</tbody></table></div>' + (more > rows.length ? '<p class="small muted">Showing ' + esc(rows.length) + ' of ' + esc(more) + '.</p>' : '') : '';
  return '<div class="preview-box"><h3>Preview</h3>' +
    '<p>Read ' + rowsText(p.read) + '. ' + esc(c.added) + ' new, ' + esc(c.changed) + ' changed, ' + esc(c.removed) + ' removed, ' + esc(c.unchanged) + ' unchanged. ' +
    'After saving the list has ' + rowsText(c.after) + '. Nothing is saved yet.</p>' +
    (p.rejected_count ? '<p class="notice">' + rowsText(p.rejected_count) + ' could not be read and will be left out:</p><ul class="small">' +
      p.rejected.map((r) => '<li>Line ' + esc(r.line) + ': ' + esc(r.reason) + '</li>').join('') + '</ul>' : '') +
    (p.unknown_columns.length ? '<p class="small muted">Columns ignored: ' + esc(p.unknown_columns.join(', ')) + '</p>' : '') +
    table('New', p.added.map(row), c.added) +
    table('Changed (new values)', p.changed.map((x) => row(x.after)), c.changed) +
    table('Removed', p.removed.map(row), c.removed) +
    '<div class="actions"><button type="button" class="btn primary" data-action="price-save">Save this price list</button>' +
    '<button type="button" class="btn" data-action="price-cancel">Cancel</button></div></div>';
}

// ------------------------------------------------------------------ browser app

const STATE = { me: null, shop: '', view: 'inbox', selected: null, list: [], filter: 'active', health: null, golive: null, timer: null, upload: null, testChat: null, ticketsOpen: true, ticketQ: '' };

async function api(method, url, body) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const r = await fetch(url, init);
  let data = {};
  try { data = await r.json(); } catch (e) { data = {}; }
  if (r.status === 401 && url.startsWith('/api/staff/') && !/\/(login|setup|status)$/.test(url)) {
    STATE.me = null;
    showAuth();
    throw new Error('Signed out');
  }
  if (!r.ok) throw new Error(data.error || 'Request failed (' + r.status + ')');
  return data;
}
const staffGet = (path) => api('GET', '/api/staff' + path);
const staffPost = (path, body = {}) => api('POST', '/api/staff' + path, body);
const staffPut = (path, body = {}) => api('PUT', '/api/staff' + path, body);

function $(sel, root) { return (root || document).querySelector(sel); }

function toast(text, isError) {
  const t = $('#toast');
  t.textContent = text;
  t.className = 'toast' + (isError ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 2500);
}

async function run(fn, button) {
  if (button) button.disabled = true;
  try { await fn(); } catch (e) { if (e.message !== 'Signed out') toast(e.message, true); } finally { if (button) button.disabled = false; }
}

async function checkHealth() {
  try {
    const r = await fetch('/api/health', { credentials: 'same-origin' });
    STATE.health = await r.json();
  } catch (e) {
    STATE.health = null;
  }
  const banner = $('#banner');
  const h = STATE.health;
  if (h && h.parts && h.parts.ok === false) {
    banner.textContent = 'This copy has been modified: the built-in parts module failed its check. Customer chat keeps working. See docs/PARTS.md.';
    banner.hidden = false;
  } else if (h && h.database && h.database.ok === false) {
    banner.textContent = 'The database is not up to date. Customer chat may not work until the app is deployed again.';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function showAuth(status) {
  stopPolling();
  const setup = status && status.setup_required;
  const code = status && status.setup_code_required;
  $('#app').innerHTML = '<main id="main" class="auth"><section class="card">' +
    '<h1>' + esc(STATE.shop || 'Front Desk') + '</h1>' +
    (setup ? '<p>Create the first staff account. It becomes the owner (admin) account.</p>' : '<p>Staff sign in</p>') +
    '<form data-form="' + (setup ? 'setup' : 'login') + '">' +
    (setup ? '<label for="f-name">Your name</label><input id="f-name" name="name" required maxlength="80" autocomplete="name">' : '') +
    '<label for="f-email">Email</label><input id="f-email" name="email" type="email" required autocomplete="username">' +
    '<label for="f-password">Password</label><input id="f-password" name="password" type="password" required autocomplete="' + (setup ? 'new-password' : 'current-password') + '">' +
    (code ? '<label for="f-code">Setup code</label><input id="f-code" name="setup_code" required autocomplete="off">' : '') +
    '<div class="actions" style="margin-top:12px"><button class="btn primary" type="submit">' + (setup ? 'Create account' : 'Sign in') + '</button></div>' +
    '</form></section></main>';
  const first = $('#app input');
  if (first) first.focus();
}

function shell() {
  const nav = [['inbox', 'Inbox'], ['messages', 'Messages taken'], ['bookings', 'Bookings'], ['tickets', 'Repair tickets'], ['test', 'Test chat']];
  if (STATE.me && STATE.me.role === 'admin') nav.push(['settings', 'Settings'], ['team', 'Staff accounts']);
  return '<header class="bar"><h1>' + esc(STATE.shop || 'Front Desk') + '</h1><nav aria-label="Main">' +
    nav.map(([k, label]) => '<a href="#/' + k + '"' + (STATE.view === k ? ' aria-current="page"' : '') + '>' + esc(label) + '</a>').join('') +
    '</nav><div class="who"><span class="small muted">' + esc(STATE.me.name) + '</span>' +
    '<button type="button" class="btn" data-action="logout">Sign out</button></div></header>' +
    '<main id="main" tabindex="-1"></main>';
}

// The go-live check from /api/staff/golive. Until it is done the assistant
// only takes messages, so this sits at the top of the inbox and settings.
function renderGoLive(g, { isAdmin = false } = {}) {
  if (!g || g.ready || !Array.isArray(g.missing) || !g.missing.length) return '';
  const items = g.missing.map((m) => '<li data-missing="' + esc(m.key) + '">' + esc(m.text) + '</li>').join('');
  return '<section class="notice golive" aria-labelledby="golive-title"><h2 id="golive-title">Before the assistant answers customers</h2>' +
    '<p>Until these are done, the assistant does not answer questions. It takes a message and passes every chat to staff.</p>' +
    '<ul>' + items + '</ul>' +
    (isAdmin ? '<p><a href="#/settings">Open Settings</a></p>' : '<p class="small">Ask an admin to finish these in Settings.</p>') +
    '</section>';
}

function notices() {
  return renderGoLive(STATE.golive, { isAdmin: STATE.me && STATE.me.role === 'admin' });
}

async function viewInbox() {
  const [list, panel] = await Promise.all([staffGet('/conversations?status=' + encodeURIComponent(STATE.filter)), staffGet('/parts')]);
  STATE.list = list.conversations;
  let detail = '';
  if (STATE.selected) {
    try { detail = renderConversation(await staffGet('/conversations/' + STATE.selected), { isAdmin: STATE.me && STATE.me.role === 'admin' }); } catch (e) { detail = '<section class="card"><p class="muted">' + esc(e.message) + '</p></section>'; }
  } else {
    detail = '<section class="card"><p class="muted">Pick a conversation to read it and reply.</p></section>';
  }
  const filters = [['active', 'Active'], ['needs_human', 'Needs a person'], ['staff', 'Staff replying'], ['open', 'Assistant'], ['closed', 'Closed'], ['all', 'All']];
  return notices() + '<div class="grid">' +
    '<section class="card" aria-labelledby="list-title"><h2 id="list-title">Conversations</h2>' +
    '<label for="conv-filter" class="small">Show</label><select id="conv-filter" data-change="filter">' +
    filters.map(([v, l]) => '<option value="' + v + '"' + (STATE.filter === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>' +
    '<div id="conv-list">' + renderConversationList(STATE.list, STATE.selected) + '</div></section>' +
    '<div id="conv-detail">' + detail + '</div>' +
    renderPartsPanel(panel) +
    '</div>';
}

async function viewMessages() {
  const r = await staffGet('/inbox-messages');
  const open = r.inbox_messages.filter((m) => !m.handled_at);
  const done = r.inbox_messages.filter((m) => m.handled_at);
  return '<section class="card"><h2>Messages to handle</h2>' + (open.length ? open.map(renderInboxMessage).join('') : '<p class="muted">Nothing to handle.</p>') + '</section>' +
    (done.length ? '<section class="card"><h2>Handled</h2>' + done.slice(0, 50).map(renderInboxMessage).join('') + '</section>' : '');
}

async function viewBookings() {
  const from = new Date(Date.now() - 86400000).toISOString();
  const r = await staffGet('/bookings?from=' + encodeURIComponent(from));
  return '<section class="card"><h2>Upcoming bookings</h2>' +
    (r.bookings.length ? r.bookings.map((b) => renderBooking(b, { canTicket: r.tickets_here })).join('') : '<p class="muted">No bookings yet.</p>') + '</section>';
}

async function viewTickets() {
  const r = await staffGet('/tickets?open=' + (STATE.ticketsOpen ? '1' : '0') + '&q=' + encodeURIComponent(STATE.ticketQ || ''));
  return renderTickets(r, { isAdmin: STATE.me && STATE.me.role === 'admin', q: STATE.ticketQ || '' });
}

async function viewTeam() {
  const r = await staffGet('/users');
  return '<section class="card"><h2>Staff accounts</h2>' + renderUsers(r.users, STATE.me) + '</section>' +
    '<section class="card"><h2>Add a staff account</h2><form data-form="add-user">' +
    '<div class="row"><div><label for="u-name">Name</label><input id="u-name" name="name" required maxlength="80"></div>' +
    '<div><label for="u-email">Email</label><input id="u-email" name="email" type="email" required></div></div>' +
    '<div class="row"><div><label for="u-password">Password</label><input id="u-password" name="password" type="password" required autocomplete="new-password"></div>' +
    '<div><label for="u-role">Role</label><select id="u-role" name="role"><option value="staff">staff</option><option value="admin">admin</option></select></div>' +
    '<button class="btn primary" type="submit">Add</button></div></form></section>';
}

async function viewTest() {
  let detail = null;
  if (!STATE.testChat) {
    const r = await staffGet('/test-chats');
    if (r.test_chats.length) STATE.testChat = r.test_chats[0].id;
  }
  if (STATE.testChat) {
    try { detail = await staffGet('/test-chats/' + STATE.testChat); } catch (e) { STATE.testChat = null; }
  }
  const ready = !(STATE.golive && (STATE.golive.missing || []).some((m) => m.key === 'ai_provider'));
  return renderTestChat(detail, { ready });
}

async function viewSettings() {
  STATE.upload = null;
  return notices() + renderSettings({ ...(await staffGet('/settings')), origin: location.origin });
}

const VIEWS = { inbox: viewInbox, messages: viewMessages, bookings: viewBookings, tickets: viewTickets, test: viewTest, settings: viewSettings, team: viewTeam };

function readRoute() {
  const m = /^#\/(inbox|messages|bookings|tickets|test|settings|team)(?:\/(\d+|done))?$/.exec(location.hash);
  if (!m) return false;
  if (m[2] === 'done' && m[1] !== 'tickets') return false;
  STATE.view = m[1];
  if (m[1] === 'inbox') STATE.selected = m[2] || null;
  if (m[1] === 'tickets') { STATE.ticketsOpen = m[2] !== 'done'; STATE.ticketQ = ''; }
  return true;
}

async function render() {
  if (!STATE.me) return;
  if (!$('header.bar')) $('#app').innerHTML = shell();
  else {
    for (const a of document.querySelectorAll('header.bar nav a')) {
      if (a.getAttribute('href') === '#/' + STATE.view) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }
  const main = $('#main');
  try { STATE.golive = await staffGet('/golive'); } catch (e) { STATE.golive = null; }
  const html = await (VIEWS[STATE.view] || viewInbox)();
  main.innerHTML = html;
  const msgs = $('.msgs', main);
  if (msgs) msgs.scrollTop = msgs.scrollHeight;
}

// Keeps the inbox fresh without disturbing someone who is typing a reply.
async function refreshInbox() {
  if (!STATE.me || STATE.view !== 'inbox' || document.hidden) return;
  const typing = document.activeElement && /^(TEXTAREA|INPUT|SELECT)$/.test(document.activeElement.tagName);
  try {
    const list = await staffGet('/conversations?status=' + encodeURIComponent(STATE.filter));
    STATE.list = list.conversations;
    const box = $('#conv-list');
    if (box && !(typing && box.contains(document.activeElement))) box.innerHTML = renderConversationList(STATE.list, STATE.selected);
    if (STATE.selected && !typing) {
      const detail = await staffGet('/conversations/' + STATE.selected);
      const holder = $('#conv-detail');
      if (holder) {
        const msgs = $('.msgs', holder);
        const atBottom = !msgs || msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 40;
        holder.innerHTML = renderConversation(detail, { isAdmin: STATE.me && STATE.me.role === 'admin' });
        const fresh = $('.msgs', holder);
        if (fresh && atBottom) fresh.scrollTop = fresh.scrollHeight;
      }
    }
  } catch (e) { /* the next tick tries again */ }
}
function startPolling() { stopPolling(); STATE.timer = setInterval(refreshInbox, 8000); }
function stopPolling() { if (STATE.timer) clearInterval(STATE.timer); STATE.timer = null; }

async function signedIn(user) {
  STATE.me = user;
  if (!readRoute()) location.hash = '#/inbox';
  await render();
  startPolling();
}

async function boot() {
  await checkHealth();
  let status;
  try { status = await staffGet('/status'); } catch (e) { $('#app').innerHTML = '<p class="boot">' + esc(e.message) + '</p>'; return; }
  STATE.shop = status.shop_name || '';
  if (STATE.shop) document.title = STATE.shop + ' staff';
  if (status.setup_required) return showAuth(status);
  try {
    const me = await staffGet('/me');
    await signedIn(me);
  } catch (e) {
    if (!STATE.me) showAuth(status);
  }
}

function formData(form) {
  const out = {};
  for (const el of form.elements) if (el.name) out[el.name] = el.value;
  return out;
}

const FORMS = {
  async login(form) { await signedIn(await staffPost('/login', formData(form))); },
  async setup(form) { await signedIn(await staffPost('/setup', formData(form))); },
  async reply(form) {
    const text = form.elements.text.value.trim();
    if (!text) return;
    await staffPost('/conversations/' + form.dataset.id + '/reply', { text });
    form.elements.text.value = '';
    await render();
    const box = $('#reply-text');
    if (box) box.focus();
  },
  async 'test-send'(form) {
    const text = form.elements.text.value.trim();
    if (!text) return;
    await staffPost('/test-chats/' + form.dataset.id + '/send', { text });
    form.elements.text.value = '';
    await render();
    const box = $('#test-text');
    if (box) box.focus();
  },
  async 'parts-search'(form) {
    const r = await staffPost('/parts/search', { q: form.elements.q.value });
    const link = safeLink(r.order_url);
    if (link) window.open(link, '_blank', 'noopener');
  },
  async settings(form) {
    const fields = [...form.elements].filter((el) => el.name).map((el) => ({ name: el.name, type: el.dataset.type, value: el.value, checked: el.checked }));
    await staffPut('/settings', readSettingsForm(fields));
    toast('Saved.');
    await render();
  },
  async hours(form) {
    await staffPut('/hours', { hours: readHoursForm(formData(form)) });
    toast('Opening hours saved.');
    await render();
  },
  async closures(form) {
    await staffPut('/closures', { closures: parseClosures(form.elements.closures.value) });
    toast('Closed dates saved.');
    await render();
  },
  async 'price-preview'(form) {
    const file = form.elements.file.files && form.elements.file.files[0];
    if (!file) throw new Error('Choose a CSV file first.');
    if (file.size > 1500000) throw new Error('That file is too large. The limit is 5,000 rows.');
    const csv = await file.text();
    const mode = form.querySelector('input[name=mode]:checked').value;
    const preview = await staffPost('/price-list/preview', { csv, mode });
    STATE.upload = { csv, mode, expect: { added: preview.counts.added, changed: preview.counts.changed, removed: preview.counts.removed } };
    const box = $('#price-preview');
    box.innerHTML = renderPreview(preview);
    box.querySelector('h3').setAttribute('tabindex', '-1');
    box.querySelector('h3').focus();
  },
  async 'delete-all'(form) {
    const confirmText = form.elements.confirm.value.trim();
    if (confirmText !== 'DELETE ALL') throw new Error('Type DELETE ALL to confirm.');
    const r = await staffPost('/conversations/delete-all', { confirm: confirmText });
    STATE.selected = null;
    toast('Deleted ' + r.deleted.conversations + ' conversations.');
    await render();
  },
  async 'ticket-add'(form) {
    const r = await staffPost('/tickets', readTicketForm(formData(form)));
    toast('Ticket ' + r.ticket.code + ' added. Give the customer this code.');
    await render();
  },
  async 'ticket-edit'(form) {
    await staffPut('/tickets/' + form.dataset.id, readTicketForm(formData(form)));
    toast('Ticket saved.');
    await render();
  },
  async 'ticket-search'(form) {
    STATE.ticketQ = form.elements.q.value.trim();
    await render();
  },
  async 'add-user'(form) {
    await staffPost('/users', formData(form));
    toast('Account added.');
    await render();
  },
};

const ACTIONS = {
  'open-conversation': async (el) => { location.hash = '#/inbox/' + el.dataset.id; },
  takeover: async (el) => { await staffPost('/conversations/' + el.dataset.id + '/takeover'); await render(); },
  release: async (el) => { await staffPost('/conversations/' + el.dataset.id + '/release'); toast('Handed back to the assistant.'); await render(); },
  close: async (el) => {
    if (!window.confirm('Close this conversation? The customer can start a new chat at any time.')) return;
    await staffPost('/conversations/' + el.dataset.id + '/close');
    await render();
  },
  handled: async (el) => { await staffPost('/inbox-messages/' + el.dataset.id + '/handled'); await render(); },
  'cancel-booking': async (el) => {
    if (!window.confirm('Cancel this booking? The customer is not told automatically.')) return;
    await staffPost('/bookings/' + el.dataset.id + '/cancel');
    toast('Booking cancelled.');
    await render();
  },
  'start-ticket': async (el) => {
    const r = await staffPost('/tickets', { booking_id: Number(el.dataset.id), device: el.dataset.device });
    toast('Ticket ' + r.ticket.code + ' started. Give the customer this code.');
    location.hash = '#/tickets';
  },
  'ticket-close': async (el) => { await staffPost('/tickets/' + el.dataset.id + '/close'); toast('Marked as picked up.'); await render(); },
  'ticket-reopen': async (el) => { await staffPost('/tickets/' + el.dataset.id + '/reopen'); toast('Ticket reopened.'); await render(); },
  'ticket-delete': async (el) => {
    if (!window.confirm('Delete this ticket? The assistant can no longer find it by its code. This cannot be undone.')) return;
    await staffPost('/tickets/' + el.dataset.id + '/delete');
    toast('Ticket deleted.');
    await render();
  },
  'delete-conversation': async (el) => {
    if (!window.confirm('Delete this conversation and the messages taken in it? Bookings stay. This cannot be undone.')) return;
    await staffPost('/conversations/' + el.dataset.id + '/delete');
    STATE.selected = null;
    toast('Conversation deleted.');
    location.hash = '#/inbox';
    await render();
  },
  'test-start': async () => {
    const r = await staffPost('/test-chats');
    STATE.testChat = r.test_chat.id;
    await render();
    const box = $('#test-text');
    if (box) box.focus();
  },
  'test-delete': async (el) => {
    await staffPost('/test-chats/' + el.dataset.id + '/delete');
    STATE.testChat = null;
    toast('Test chat deleted.');
    await render();
  },
  'pos-test': async () => {
    const box = document.getElementById('pos-test-result');
    const r = await staffPost('/pos/test');
    if (box) box.innerHTML = renderPosTest(r);
  },
  'retention-run': async () => {
    const r = await staffPost('/retention/run');
    toast('Clean up done: ' + r.cleanup.conversations + ' old conversations deleted.');
    await render();
  },
  'toggle-user': async (el) => {
    await api('PUT', '/api/staff/users/' + el.dataset.id, { active: el.dataset.active !== '1' });
    await render();
  },
  'price-save': async () => {
    if (!STATE.upload) return;
    const r = await staffPost('/price-list/save', STATE.upload);
    STATE.upload = null;
    toast('Price list saved: ' + rowsText(r.rows) + '.');
    await render();
  },
  'price-cancel': async () => {
    STATE.upload = null;
    $('#price-preview').innerHTML = '';
  },
  logout: async () => {
    await staffPost('/logout');
    STATE.me = null;
    showAuth({ setup_required: false });
  },
};

function start() {
  document.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-form]');
    if (!form || !FORMS[form.dataset.form]) return;
    e.preventDefault();
    run(() => FORMS[form.dataset.form](form), form.querySelector('button[type=submit]'));
  });
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || !ACTIONS[el.dataset.action]) return;
    run(() => ACTIONS[el.dataset.action](el), el.tagName === 'BUTTON' ? el : null);
  });
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.change === 'filter') { STATE.filter = el.value; run(render); }
    if (el.dataset.userRole) {
      run(async () => { await api('PUT', '/api/staff/users/' + el.dataset.userRole, { role: el.value }); toast('Role changed.'); await render(); });
    }
  });
  window.addEventListener('hashchange', () => {
    if (!STATE.me || !readRoute()) return;
    run(async () => { await render(); const main = $('#main'); if (main) main.focus(); });
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshInbox(); });
  boot();
}

if (typeof document !== 'undefined') start();
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    esc, safeLink, pill, dateOnly, renderTicket, renderTickets, readTicketForm, renderGoLive, renderTestChat, renderTestMessage, renderBooking, renderPartsPanel, renderConversation, renderConversationList, renderMessage, renderInboxMessage, renderUsers,
    WEEKDAYS, commaList, lineList, formatCanned, parseCanned, formatClosures, parseClosures, hoursByDay, readHoursForm, readSettingsForm, renderSettings, renderPreview, renderPosTest,
  };
}
