'use strict';
// Missed-call text back and texts from customers. See docs/PRODUCT.md and
// docs/CONSENT.md.
//
// A call to the shop's Twilio number rings the shop's own phone. When nobody
// picks up (no answer, busy, failed), the caller gets one text with the shop's
// own wording, at most once per caller in the period set in Settings. Replies
// to that text, and any other text to the Twilio number, land in the staff
// inbox as an SMS conversation. Staff answer from there, or the assistant does when
// the shop has switched that on (sms_assistant, see src/smsreply.js).
//
// Opt out: a text that is only STOP (or one of the other usual opt out words)
// marks the number, and no text is sent to it again, missed call or staff
// reply, until the customer texts START. The record is kept when conversations
// are cleaned up, so the opt out keeps working.
//
// sms is a messaging connector with send({ to, body }) (src/connectors/twilio.js).
// Nothing here calls the network itself.

const slots = require('./slots');
const store = require('./store');
const settingsStore = require('./settings');

const HOUR = 3600000;
const OPT_OUT = Object.freeze(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE']);
const OPT_IN = Object.freeze(['START', 'UNSTOP', 'YES']);
const STOP_LINE = 'Reply STOP to stop texts.';
// Texts in from one number in an hour before more are ignored, so a loop or a
// flood cannot fill the inbox.
const INBOUND_PER_HOUR = 30;

const iso = (v) => new Date(v).toISOString();

// The text a caller gets. The shop's own wording when set. A STOP line is added
// when the wording has none, so every text says how to stop them.
function missedCallText(settings) {
  const own = String(settings.missed_call_text || '').trim();
  const name = String(settings.shop_name || '').trim();
  const text = own || 'Sorry we missed your call. This is an automated text from ' + (name || 'the shop') +
    (settings.sms_assistant === 'on' ? '. Reply here and our automated assistant will answer.' : '. Reply here and the team will text you back.');
  return /\bSTOP\b/.test(text) ? text : text + ' ' + STOP_LINE;
}

function keyword(body) {
  return String(body || '').trim().replace(/[.!\s]+$/, '').toUpperCase();
}

function smsContact(db, number, now) {
  return store.upsertContact(db, { channel: 'sms', channel_ref: number, phone: number }, now);
}

// The open SMS conversation with this contact, or a new one.
function smsConversation(db, contactId, now) {
  const open = db.get("SELECT * FROM conversations WHERE contact_id = ? AND channel = 'sms' AND status != 'closed' ORDER BY id DESC LIMIT 1", contactId);
  return open || store.startConversation(db, { channel: 'sms', contact_id: contactId }, now);
}

// Waiting for a person, unless staff already have it.
function needsPerson(db, conversation, now) {
  const cur = store.getConversation(db, conversation.id);
  if (cur.status !== 'staff' && cur.status !== 'needs_human') store.setConversationStatus(db, cur.id, 'needs_human', 'phone', now);
}

function isOptedOut(db, number) {
  const c = db.get("SELECT sms_opt_out FROM contacts WHERE channel = 'sms' AND channel_ref = ?", number);
  return !!(c && c.sms_opt_out);
}

// A finished call nobody answered. Returns { texted, reason, conversation_id }.
// reason: sent, no_number, opted_out, recently_texted, not_set_up, send_failed.
async function missedCall(db, { from, now, sms }) {
  const at = iso(now);
  const settings = settingsStore.getSettings(db);
  if (!from) {
    db.run('INSERT INTO missed_calls (from_number, at) VALUES (?, ?)', '', at);
    return { texted: false, reason: 'no_number' };
  }
  // Decide and record in one step, so two quick calls cannot both send.
  const plan = db.tx(() => {
    const call = db.run('INSERT INTO missed_calls (from_number, at) VALUES (?, ?)', from, at).lastInsertRowid;
    const contact = smsContact(db, from, at);
    const conversation = smsConversation(db, contact.id, at);
    store.addMessage(db, conversation.id, { role: 'system', body: 'Missed call from ' + from + '.' }, at);
    // With the assistant answering texts, a caller who gets one is looked after
    // there. Anyone who gets no text at all waits for a person.
    if (contact.sms_opt_out || !sms || settings.sms_assistant !== 'on') needsPerson(db, conversation, at);
    if (contact.sms_opt_out) return { call, conversation, reason: 'opted_out' };
    if (!sms) return { call, conversation, reason: 'not_set_up' };
    const since = iso(new Date(now).getTime() - settings.missed_call_period_hours * HOUR);
    const recent = db.get('SELECT id FROM missed_calls WHERE from_number = ? AND texted_at IS NOT NULL AND texted_at > ? AND id != ? LIMIT 1', from, since, call);
    if (recent) return { call, conversation, reason: 'recently_texted' };
    // Claimed now; cleared again below if the send fails.
    db.run('UPDATE missed_calls SET texted_at = ? WHERE id = ?', at, call);
    return { call, conversation, reason: 'send' };
  });
  const out = { conversation_id: plan.conversation.id };
  if (plan.reason !== 'send') {
    const note = { opted_out: 'No text sent: this number replied STOP.', not_set_up: 'No text sent: Twilio is not set up.',
      recently_texted: 'No text sent: this caller already got one within ' + settings.missed_call_period_hours + ' hours.' }[plan.reason];
    store.addMessage(db, plan.conversation.id, { role: 'system', body: note }, at);
    return { ...out, texted: false, reason: plan.reason };
  }
  const body = missedCallText(settings);
  try {
    await sms.send({ to: from, body });
  } catch (e) {
    db.run('UPDATE missed_calls SET texted_at = NULL WHERE id = ?', plan.call);
    store.addMessage(db, plan.conversation.id, { role: 'system', body: 'The missed call text was not sent. ' + String(e && e.message || '').slice(0, 200) }, at);
    needsPerson(db, plan.conversation, at);
    return { ...out, texted: false, reason: 'send_failed' };
  }
  store.addMessage(db, plan.conversation.id, { role: 'assistant', body }, at);
  return { ...out, texted: true, reason: 'sent' };
}

// Whether the shop lets the assistant answer texts at this moment.
function assistantOn(db, settings, nowMs) {
  if (settings.sms_assistant !== 'on') return false;
  if (settings.sms_reply_hours !== 'open_hours') return true;
  return slots.isOpenAt({ hours: store.getHours(db), closures: store.getClosures(db), timezone: settings.timezone }, nowMs);
}

// A text from a customer. Returns { stored, conversation_id, opt, answer } or
// { stored: false, reason }. answer: the assistant should answer it; otherwise
// it waits for a person.
function inboundText(db, { from, body, ref, now }) {
  const at = iso(now);
  const text = String(body || '').trim();
  if (!from) return { stored: false, reason: 'no_number' };
  if (!text) return { stored: false, reason: 'empty' };
  const nowMs = new Date(now).getTime();
  return db.tx(() => {
    // Twilio may send the same text twice; its id is remembered for a day.
    if (ref) {
      const day = iso(Math.floor(nowMs / (24 * HOUR)) * 24 * HOUR);
      db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1', 'sms-ref:' + ref, day);
      if (db.get('SELECT count FROM counters WHERE key = ? AND window_start = ?', 'sms-ref:' + ref, day).count > 1) return { stored: false, reason: 'repeat' };
    }
    const hour = iso(Math.floor(nowMs / HOUR) * HOUR);
    db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1', 'sms-in:' + from, hour);
    if (db.get('SELECT count FROM counters WHERE key = ? AND window_start = ?', 'sms-in:' + from, hour).count > INBOUND_PER_HOUR) return { stored: false, reason: 'too_many' };

    const contact = smsContact(db, from, at);
    const conversation = smsConversation(db, contact.id, at);
    store.addMessage(db, conversation.id, { role: 'customer', body: text.slice(0, 1600) }, at);
    const word = keyword(text);
    let opt = null;
    if (OPT_OUT.includes(word)) {
      db.run('UPDATE contacts SET sms_opt_out = 1 WHERE id = ?', contact.id);
      store.addMessage(db, conversation.id, { role: 'system', body: 'This customer replied ' + word + '. No more texts will be sent to this number until they text START.' }, at);
      db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', at, 'phone', 'sms.opt_out', 'contact ' + contact.id);
      opt = 'out';
    } else if (OPT_IN.includes(word) && contact.sms_opt_out) {
      db.run('UPDATE contacts SET sms_opt_out = 0 WHERE id = ?', contact.id);
      store.addMessage(db, conversation.id, { role: 'system', body: 'This customer texted ' + word + '. Texts to this number are allowed again.' }, at);
      db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', at, 'phone', 'sms.opt_in', 'contact ' + contact.id);
      opt = 'in';
    }
    // Twilio answers STOP and START itself. YES is also a normal answer to a
    // question, so it only counts as a keyword when it lifted an opt out.
    const answer = !opt && !contact.sms_opt_out && word !== 'START' && word !== 'UNSTOP' &&
      conversation.status === 'open' && assistantOn(db, settingsStore.getSettings(db), nowMs);
    if (!answer) needsPerson(db, conversation, at);
    return { stored: true, conversation_id: conversation.id, opt, answer };
  });
}

// What Settings still needs before calls and texts work. Empty when ready.
function phoneMissing(settings) {
  if (settings.telephony !== 'twilio') return ['Choose Twilio'];
  const out = [];
  if (!settings.twilio_account_sid) out.push('Twilio Account SID');
  if (!settings.twilio_auth_token) out.push('Twilio auth token');
  if (!settings.twilio_number) out.push('Your Twilio number');
  if (!settings.forward_to) out.push('The phone that rings first');
  return out;
}

module.exports = Object.freeze({ OPT_OUT, OPT_IN, STOP_LINE, INBOUND_PER_HOUR, missedCallText, missedCall, inboundText, isOptedOut, needsPerson, phoneMissing, keyword });
