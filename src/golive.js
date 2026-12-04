'use strict';
// The go-live check: what a shop must set up before the assistant answers
// customers on its own. Until every item is done, customer messages get a
// fixed take-a-message reply written here in code, the model is not called,
// and the chat goes to staff. The staff app lists what is missing.
//
// Why: an assistant that goes live with no price list or no opening hours can
// only say "I do not know" to almost everything, which makes a shop look bad
// on day one. A message taken is better than a string of non answers.
//
// There is no setting to skip this check. It reads shop data only.

const ITEMS = Object.freeze([
  Object.freeze({ key: 'ai_provider', text: 'Choose an AI model in Settings.' }),
  Object.freeze({ key: 'price_list', text: 'Upload your price list in Settings.' }),
  Object.freeze({ key: 'opening_hours', text: 'Add your opening hours in Settings.' }),
  Object.freeze({ key: 'disclosure', text: 'Read and save the automated assistant line in Settings.' }),
]);

// Sent by code, never by the model, so they carry no price, time or claim.
const SETUP_REPLY = 'Thanks for your message. I cannot answer questions here yet, so I have passed it to the team. Please add your name and a phone number or email so they can get back to you.';
const SETUP_FOLLOWUP = 'Thanks, I have added that for the team.';

function count(db, sql) {
  const row = db.get(sql);
  return row ? Number(row.n) || 0 : 0;
}

// providerSet: whether an AI provider is configured (the app knows this).
// The disclosure counts as done once the shop has saved it, even unchanged,
// so someone has read the line customers see first.
function check(db, { providerSet } = {}) {
  const done = {
    ai_provider: providerSet === true,
    price_list: count(db, 'SELECT COUNT(*) AS n FROM price_list') > 0,
    opening_hours: count(db, 'SELECT COUNT(*) AS n FROM hours') > 0,
    disclosure: count(db, "SELECT COUNT(*) AS n FROM settings WHERE key = 'disclosure'") > 0,
  };
  const missing = ITEMS.filter((i) => !done[i.key]).map((i) => ({ key: i.key, text: i.text }));
  return { ready: missing.length === 0, missing };
}

module.exports = Object.freeze({ ITEMS, SETUP_REPLY, SETUP_FOLLOWUP, check });
