'use strict';
// The settings screens of the staff app (public/app.js): the form helpers that
// turn text boxes into settings, the rendered screens, and the price list
// preview. The render functions run in Node; no browser, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ui = require('../public/app.js');
const settings = require('../src/settings.js');
const slots = require('../src/slots.js');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const VIEW = Object.freeze({
  settings: { ...settings.defaults(), shop_name: 'Fix <It>', ai_api_key: 'set', canned_answers: [{ question: 'Diagnostic?', answer: 'Diagnostic is $20' }] },
  hours: [{ weekday: 1, opens: '09:00', closes: '13:00' }, { weekday: 1, opens: '14:00', closes: '18:00' }, { weekday: 6, opens: '10:00', closes: '16:00' }],
  closures: [{ date: '2026-12-25', note: 'Holiday' }],
  price_list: { rows: 2, updated_at: '2026-11-23T07:00:00.000Z' },
});

test('canned answers, closed dates and word lists round trip through their text boxes', () => {
  const list = [{ question: 'Diagnostic?', answer: 'Diagnostic is $20 | paid at pickup' }];
  assert.deepEqual(ui.parseCanned(ui.formatCanned(list)), list);
  assert.throws(() => ui.parseCanned('no bar here'), /line 1 needs a \|/);
  assert.deepEqual(ui.parseClosures(ui.formatClosures(VIEW.closures)), VIEW.closures);
  assert.deepEqual(ui.parseClosures('2027-01-01\n\n'), [{ date: '2027-01-01', note: '' }]);
  assert.deepEqual(ui.commaList(' human, , manager '), ['human', 'manager']);
  assert.deepEqual(ui.lineList('warranty claim\r\n\nbusiness account'), ['warranty claim', 'business account']);
});

test('the hours form reads back into the rows the server saves; half filled times are refused', () => {
  const days = ui.hoursByDay(VIEW.hours);
  const values = {};
  days.forEach((ranges, d) => ranges.forEach((r, i) => { values['h-' + d + '-' + i + '-opens'] = r.opens; values['h-' + d + '-' + i + '-closes'] = r.closes; }));
  assert.deepEqual(ui.readHoursForm(values), VIEW.hours);
  assert.equal(slots.readHours(ui.readHoursForm(values)).rejected.length, 0);
  assert.deepEqual(ui.readHoursForm({}), [], 'every day empty means closed');
  assert.throws(() => ui.readHoursForm({ 'h-2-0-opens': '09:00' }), /Tuesday: fill in both/);
  const html = ui.renderSettings(VIEW);
  for (const k of Object.keys(values)) assert.match(html, new RegExp('name="' + k + '"[^>]*value="' + values[k] + '"'));
});

test('a settings form becomes a settings patch the server accepts', () => {
  const fields = [
    { name: 'shop_name', type: 'text', value: 'Fix It' },
    { name: 'handoff_unknown_limit', type: 'int', value: '3' },
    { name: 'handoff_keywords', type: 'comma', value: 'human, manager' },
    { name: 'handoff_topics', type: 'lines', value: 'warranty claim\n' },
    { name: 'canned_answers', type: 'canned', value: 'Diagnostic? | Diagnostic is $20' },
    { name: 'ai_api_key', type: 'secret', value: '' },
    { name: 'not_a_setting_button' },
  ];
  const patch = ui.readSettingsForm(fields);
  assert.deepEqual(patch, {
    shop_name: 'Fix It', handoff_unknown_limit: 3, handoff_keywords: ['human', 'manager'], handoff_topics: ['warranty claim'],
    canned_answers: [{ question: 'Diagnostic?', answer: 'Diagnostic is $20' }], ai_api_key: 'set',
  });
  for (const k of Object.keys(patch)) assert.ok(settings.KEYS.includes(k), k);
  // An empty key box keeps the saved key; a typed key replaces it; the box ticked removes it.
  assert.equal(ui.readSettingsForm([{ name: 'ai_api_key', type: 'secret', value: ' sk-new ' }]).ai_api_key, 'sk-new');
  assert.equal(ui.readSettingsForm([{ name: 'ai_api_key', type: 'secret', value: '' }, { name: 'ai_api_key_clear', checked: true }]).ai_api_key, '');
});

test('every field on the settings screens is a real setting, and none is about a supplier', () => {
  const html = ui.renderSettings(VIEW);
  const named = [...html.matchAll(/name="([a-z_]+)" data-type=/g)].map((m) => m[1]);
  assert.ok(named.length >= 25, 'most settings are on screen: ' + named.length);
  for (const k of named) assert.ok(settings.KEYS.includes(k), k);
  const missing = settings.KEYS.filter((k) => !named.includes(k));
  assert.deepEqual(missing, [], 'every setting can be edited');
  assert.doesNotMatch(html, /supplier|parts4cells|order link/i);
  assert.doesNotMatch(html, /data-placement/);
});

test('the settings screens escape shop text, never show the AI key, and label every field', () => {
  const html = ui.renderSettings(VIEW);
  assert.match(html, /Fix &lt;It&gt;/);
  assert.doesNotMatch(html, /Fix <It>/);
  assert.match(html, /Saved\. Leave empty to keep it\./);
  assert.doesNotMatch(html, /id="s-ai_api_key"[^>]*value=/, 'the key box is always empty');
  for (const id of [...html.matchAll(/<(?:input|textarea|select) id="([^"]+)"/g)].map((m) => m[1])) {
    assert.match(html, new RegExp('<label for="' + id + '"'), 'label for ' + id);
  }
  for (const m of html.matchAll(/<input type="time" [^>]*>/g)) assert.match(m[0], /aria-label="[^"]+"/);
  assert.match(html, /href="\/api\/staff\/price-list\/csv" download/);
});

test('the price list preview shows counts, rejected lines and a sample, escaped', () => {
  const p = {
    read: 2, rejected_count: 1, rejected: [{ line: 4, reason: 'repair is empty' }], unknown_columns: ['supplier'],
    counts: { added: 120, changed: 1, removed: 0, unchanged: 0, after: 121 },
    added: [{ device: '<b>S23</b>', repair: 'screen', price: '$189.00', notes: '' }],
    changed: [{ before: { device: 'Pixel 7', repair: 'battery', price: '$79.00', notes: '' }, after: { device: 'Pixel 7', repair: 'battery', price: '$89.00', notes: '' } }],
    removed: [],
  };
  const html = ui.renderPreview(p);
  assert.match(html, /120 new, 1 changed, 0 removed/);
  assert.match(html, /Nothing is saved yet/);
  assert.match(html, /<p class="notice">1 row could not be read/);
  assert.match(html, /Line 4: repair is empty/);
  assert.match(html, /Columns ignored: supplier/);
  assert.match(html, /&lt;b&gt;S23/);
  assert.match(html, /Showing 1 of 120/);
  assert.match(html, /\$89\.00/);
  assert.match(html, /data-action="price-save"/);
});

test('settings are an admin screen and the browser never sends price rows itself', () => {
  assert.match(SCRIPT, /role === 'admin'\) nav\.push\(\['settings', 'Settings'\]/);
  assert.match(SCRIPT, /staffPost\('\/price-list\/save', STATE\.upload\)/);
  assert.match(SCRIPT, /STATE\.upload = \{ csv, mode, expect:/);
});
