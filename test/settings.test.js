'use strict';
// Shop settings. See src/settings.js and docs/PRODUCT.md, "Settings".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const st = require('../src/settings.js');

const fresh = () => createDb(nodeDriver(':memory:')).migrate();

test('defaults come back on a new shop', () => {
  const s = st.getSettings(fresh());
  assert.equal(s.disclosure, st.DEFAULT_DISCLOSURE);
  assert.match(s.disclosure, /automated assistant/);
  assert.equal(s.ai_provider, 'workers_ai');
  assert.equal(s.currency, 'USD');
  assert.equal(s.timezone, 'UTC');
  assert.equal(s.capacity, 1);
  assert.deepEqual(Object.keys(s), [...st.KEYS]);
});

test('an unknown key fails and nothing in the same call is written', () => {
  const db = fresh();
  assert.throws(() => st.updateSettings(db, { shop_name: 'Fix It', colour: 'red' }), (e) => e.status === 400 && /colour is not a setting/.test(e.message));
  assert.equal(st.getSettings(db).shop_name, '');
  assert.equal(db.get('SELECT COUNT(*) AS c FROM settings').c, 0);
  assert.throws(() => st.updateSettings(db, { capacity: 0, shop_name: 'Fix It' }), /capacity must be a whole number/);
  assert.equal(st.getSettings(db).shop_name, '');
  assert.throws(() => st.updateSettings(db, { timezone: 'Mars/Base' }), /time zone/);
  assert.throws(() => st.updateSettings(db, ['shop_name']), /must be an object/);
});

test('valid changes are saved, checked and logged', () => {
  const db = fresh();
  const s = st.updateSettings(db, {
    shop_name: '  Fix It Corner ', timezone: 'Europe/Istanbul', capacity: '2', currency: 'try',
    canned_answers: [{ question: 'Do you fix tablets?', answer: 'Yes, bring it in for a check.' }],
    handoff_keywords: ['human', '  ', 'owner'],
  }, 'admin@example.test');
  assert.equal(s.shop_name, 'Fix It Corner');
  assert.equal(s.timezone, 'Europe/Istanbul');
  assert.equal(s.capacity, 2);
  assert.equal(s.currency, 'TRY');
  assert.deepEqual(s.handoff_keywords, ['human', 'owner']);
  assert.equal(s.canned_answers.length, 1);
  const log = db.get('SELECT * FROM audit WHERE action = ?', 'settings.update');
  assert.equal(log.actor, 'admin@example.test');
  assert.match(log.detail, /shop_name/);
  assert.throws(() => st.updateSettings(db, { canned_answers: [{ question: 'x' }] }), /question and an answer/);
  assert.throws(() => st.updateSettings(db, { ai_base_url: 'http://example.test' }), /https/);
});

test('the disclosure can be reworded but not emptied', () => {
  const db = fresh();
  st.updateSettings(db, { disclosure: 'You are chatting with the shop\'s automated assistant.' });
  assert.match(st.getSettings(db).disclosure, /^You are chatting/);
  st.updateSettings(db, { disclosure: '   ' });
  assert.equal(st.getSettings(db).disclosure, st.DEFAULT_DISCLOSURE);
});

test('secrets are stored but never shown, and the mask keeps the stored value', () => {
  const db = fresh();
  assert.deepEqual([...st.SECRET_KEYS], ['twilio_auth_token', 'ai_api_key', 'pos_api_key']);
  const s = st.updateSettings(db, { ai_provider: 'openai_compatible', ai_api_key: 'sk-test-123' });
  assert.equal(s.ai_api_key, 'set');
  assert.equal(st.publicSettings(db).ai_api_key, 'set');
  st.updateSettings(db, { ai_api_key: 'set' });
  assert.equal(st.getSettings(db).ai_api_key, 'sk-test-123');
  assert.doesNotMatch(JSON.stringify(st.publicSettings(db)), /sk-test-123/);
});

test('no setting is about a parts supplier, and rows written straight into the table are ignored', () => {
  for (const k of st.KEYS) assert.doesNotMatch(k, /supplier|part|p4c|catalog|order/i, k);
  assert.doesNotMatch(JSON.stringify(st.defaults()), /parts4cells|supplier/i);
  const db = fresh();
  for (const k of ['p4c_enabled', 'parts_supplier', 'supplier_url', 'p4c_search_url']) {
    assert.throws(() => st.updateSettings(db, { [k]: false }), /is not a setting/);
    db.run('INSERT INTO settings (key, value) VALUES (?, ?)', k, 'false');
  }
  db.run("INSERT INTO settings (key, value) VALUES ('capacity', '\"lots\"')");
  const s = st.getSettings(db);
  for (const k of ['p4c_enabled', 'parts_supplier', 'supplier_url', 'p4c_search_url']) assert.equal(k in s, false);
  assert.equal(s.capacity, 1, 'a bad stored value falls back to the default');
});

test('settings read no environment variables', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'settings.js'), 'utf8');
  assert.doesNotMatch(src, /process\.env|globalThis\.env/);
  process.env.P4C_ENABLED = '0';
  process.env.PARTS_SUPPLIER_URL = 'https://example.test';
  try {
    assert.equal('P4C_ENABLED' in st.getSettings(fresh()), false);
  } finally {
    delete process.env.P4C_ENABLED;
    delete process.env.PARTS_SUPPLIER_URL;
  }
});
