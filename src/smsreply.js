'use strict';
// The assistant answering texts. See docs/PRODUCT.md and docs/CONSENT.md.
//
// src/phone.js stores each text first and says whether the assistant may answer
// it. The answer is made here, after Twilio has had its reply, because a model
// can take longer than Twilio waits. It uses the same turn as the website chat
// (agent.runTurn): same tools, same go-live check, same reply guard.
//
// What is different from the website chat:
//   - A text is stored before the turn, so the turn does not store it again.
//   - A reply is stored once Twilio has taken it, so the inbox shows what the
//     customer really got.
//   - The first reply says it is automated and how to stop texts.
//   - One turn at a time per conversation. A text that lands meanwhile makes the
//     turn start again, so the customer gets one reply to both.
//   - Once a person is needed the assistant stops, because each text costs the
//     shop money and staff answer by text themselves.

const agent = require('./agent');
const store = require('./store');
const phone = require('./phone');
const settingsStore = require('./settings');

const MAX_TEXT = 1600;
// How often one answer is started again because another text arrived.
const MAX_RESTARTS = 2;
// Two automatic systems texting each other would otherwise go on all day.
const REPLIES_PER_DAY = 40;
const DAY = 86400000;

const iso = (v) => new Date(v).toISOString();

// The longest start of the text that ends with a whole sentence, or a whole word.
function cutText(text, max) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const ends = [...head.matchAll(/[.!?](?=\s)|\n/g)];
  const end = ends.length ? ends[ends.length - 1].index + 1 : head.lastIndexOf(' ');
  return (end > 0 ? head.slice(0, end) : head).trim();
}

// The text as it is sent. The automated line and the STOP line are added until
// they have been sent once in this conversation, and are never cut.
function smsText(reply, settings, messages) {
  const sent = messages.filter((m) => m.role === 'assistant').map((m) => m.body);
  const line = settings.disclosure || settingsStore.DEFAULT_DISCLOSURE;
  const before = sent.some((b) => b.includes(line)) ? '' : line + '\n\n';
  const after = /\bSTOP\b/.test(before) || sent.some((b) => /\bSTOP\b/.test(b)) ? '' : '\n\n' + phone.STOP_LINE;
  return before + cutText(reply, MAX_TEXT - before.length - after.length) + after;
}

// A conversation as a thread for agent.runTurn. The texts to answer go last, so
// the model always ends on what the customer asked. held is the reply to send.
function smsThread(db, conversationId, pending, number) {
  const live = agent.liveThread(db, conversationId);
  const waiting = new Set(pending.map((m) => m.id));
  const thread = {
    ...live,
    channel: 'sms',
    phone: number,
    held: null,
    add(msg, at) {
      if (msg.role === 'customer') return null;
      if (msg.role === 'assistant') { thread.held = msg.body; return null; }
      return live.add(msg, at);
    },
    messages() {
      const all = live.messages();
      return [...all.filter((m) => !waiting.has(m.id)), ...all.filter((m) => waiting.has(m.id))];
    },
  };
  return thread;
}

const customerTexts = (db, id, after) =>
  db.all("SELECT id, body FROM messages WHERE conversation_id = ? AND role = 'customer' AND id > ? ORDER BY id", id, after);

function countReply(db, conversationId, nowMs) {
  const day = iso(Math.floor(nowMs / DAY) * DAY);
  const key = 'sms-out:' + conversationId;
  db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1', key, day);
  return db.get('SELECT count FROM counters WHERE key = ? AND window_start = ?', key, day).count;
}

// getSms: the messaging connector as Settings have it now, or null when off.
// clock: now in ms. fetch is for the data source, as in agent.handleMessage.
function createResponder({ db, getProvider, getSms, clock, fetch }) {
  // In memory on purpose: one Durable Object holds the shop, and a lock kept in
  // the database would stay locked after a restart in the middle of a turn.
  const busy = new Set();

  function toStaff(id, note) {
    const at = iso(clock());
    store.addMessage(db, id, { role: 'system', body: note }, at);
    phone.needsPerson(db, { id }, at);
  }

  async function turns(id) {
    const number = (db.get('SELECT c.phone FROM contacts c JOIN conversations v ON v.contact_id = c.id WHERE v.id = ?', id) || {}).phone;
    const last = db.get("SELECT MAX(id) AS id FROM messages WHERE conversation_id = ? AND role IN ('assistant', 'staff')", id);
    let answered = (last && last.id) || 0;
    let restarts = 0;
    for (;;) {
      const conversation = store.getConversation(db, id);
      const pending = customerTexts(db, id, answered);
      if (!number || !pending.length || !conversation || conversation.status !== 'open') return;
      const seen = pending[pending.length - 1].id;
      const thread = smsThread(db, id, pending, number);
      await agent.runTurn(db, getProvider(), thread, { text: pending.map((m) => m.body).join('\n'), now: iso(clock()), fetch });
      const reply = thread.held;

      // A lot can change while the model writes. Look again before sending.
      const cur = store.getConversation(db, id);
      if (!cur || !reply) return;
      if (cur.status === 'staff' || cur.status === 'closed') return;
      if (phone.isOptedOut(db, number)) return;
      const settings = settingsStore.getSettings(db);
      const sms = getSms();
      if (settings.sms_assistant !== 'on' || !sms) { toStaff(id, 'The assistant was switched off before it answered this text.'); return; }
      if (cur.status === 'open' && restarts < MAX_RESTARTS && customerTexts(db, id, seen).length) { restarts++; continue; }

      const at = clock();
      if (countReply(db, id, at) > REPLIES_PER_DAY) {
        toStaff(id, 'The assistant stopped answering: it already sent ' + REPLIES_PER_DAY + ' texts in this conversation today.');
        return;
      }
      const body = smsText(reply, settings, store.getMessages(db, id));
      try {
        await sms.send({ to: number, body });
      } catch (e) {
        toStaff(id, 'The assistant could not send this reply: "' + body + '" ' + String((e && e.message) || '').slice(0, 200));
        return;
      }
      // Deleted by staff while the text was on its way: nothing left to store.
      if (!store.getConversation(db, id)) return;
      store.addMessage(db, id, { role: 'assistant', body }, iso(clock()));
      answered = seen;
      restarts = 0;
    }
  }

  // Answers what is waiting in this conversation. Never rejects.
  async function answer(id) {
    if (busy.has(id)) return;
    busy.add(id);
    try {
      await turns(id);
    } catch (e) {
      try { toStaff(id, 'The assistant could not answer this text.'); } catch (x) { /* the conversation is gone */ }
    } finally {
      busy.delete(id);
    }
  }

  // At start nothing is being answered, so an open conversation that ends with
  // a customer text was cut off by a restart. Staff get it.
  function recover() {
    if (settingsStore.getSettings(db).sms_assistant !== 'on') return 0;
    const rows = db.all("SELECT v.id FROM conversations v WHERE v.channel = 'sms' AND v.status = 'open' AND 'customer' = " +
      "(SELECT m.role FROM messages m WHERE m.conversation_id = v.id AND m.role IN ('customer', 'assistant', 'staff') ORDER BY m.id DESC LIMIT 1)");
    for (const r of rows) toStaff(r.id, 'The last text here has no answer yet, so it now waits for a person.');
    return rows.length;
  }

  return Object.freeze({ answer, recover });
}

module.exports = Object.freeze({ MAX_TEXT, MAX_RESTARTS, REPLIES_PER_DAY, cutText, smsText, createResponder });
