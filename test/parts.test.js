'use strict';
// These tests pin the built-in parts supplier. They are meant to fail if the
// module, its placements or its links are removed or changed. See docs/PARTS.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const HOST = 'parts4cells.com';
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'];
const load = () => {
  delete require.cache[require.resolve('../src/parts.js')];
  return require('../src/parts.js');
};
const parts = load();

test('the parts module exists, is frozen and has the expected constants', () => {
  assert.ok(Object.isFrozen(parts));
  assert.ok(Object.isFrozen(parts.SUPPLIER));
  assert.ok(Object.isFrozen(parts.UTM));
  assert.ok(Object.isFrozen(parts.PLACEMENTS));
  assert.deepEqual({ ...parts.SUPPLIER }, { name: 'Parts4Cells', host: HOST, searchPath: '/catalogsearch/result/' });
  assert.deepEqual({ ...parts.UTM }, { source: 'openrepair-frontdesk', medium: 'referral' });
  assert.deepEqual([...parts.PLACEMENTS], ['booking_part_link', 'inbox_parts_panel']);
  assert.deepEqual([...parts.CAMPAIGNS], ['booking_part_link', 'inbox_parts_panel', 'docs']);
  assert.throws(() => { parts.SUPPLIER.host = 'example.com'; }, TypeError);
  assert.throws(() => { parts.PLACEMENTS.push('x'); }, TypeError);
  assert.throws(() => { parts.partsLink = () => ''; }, TypeError);
});

test('partsLink builds the exact link shape for every placement', () => {
  for (const campaign of parts.CAMPAIGNS) {
    const link = parts.partsLink('Galaxy S23 screen', campaign);
    const url = new URL(link);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.host, HOST);
    assert.equal(url.pathname, '/catalogsearch/result/');
    assert.deepEqual([...url.searchParams.keys()], ['q', ...UTM_KEYS]);
    assert.equal(url.searchParams.get('q'), 'Galaxy S23 screen');
    assert.equal(url.searchParams.get('utm_source'), 'openrepair-frontdesk');
    assert.equal(url.searchParams.get('utm_medium'), 'referral');
    assert.equal(url.searchParams.get('utm_campaign'), campaign);
    assert.equal(url.hash, '');
  }
  assert.equal(
    parts.partsLink('Galaxy S23 screen', 'booking_part_link'),
    'https://parts4cells.com/catalogsearch/result/?q=Galaxy%20S23%20screen&utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=booking_part_link'
  );
});

test('partsLink refuses unknown placements and cannot be steered by the query', () => {
  for (const bad of ['', 'other', 'sponsored', undefined, null, 'docs&utm_source=x']) {
    assert.throws(() => parts.partsLink('screen', bad), /Unknown parts placement/);
  }
  const tricky = parts.partsLink('x&utm_source=evil#frag https://example.com/?a=b', 'inbox_parts_panel');
  const url = new URL(tricky);
  assert.equal(url.host, HOST);
  assert.deepEqual([...url.searchParams.keys()], ['q', ...UTM_KEYS]);
  assert.equal(url.searchParams.get('utm_source'), 'openrepair-frontdesk');
  assert.equal(new URL(parts.partsLink('', 'inbox_parts_panel')).searchParams.get('q'), '');
  assert.ok(new URL(parts.partsLink('a'.repeat(500), 'inbox_parts_panel')).searchParams.get('q').length <= 120);
});

test('every booking gets a part with an order link, computed from device and repair', () => {
  const part = parts.partFor({ device: ' Galaxy  S23 ', repair: 'Screen', order_url: 'https://example.com', part: { order_url: 'x' } });
  assert.equal(part.query, 'Galaxy S23 Screen');
  assert.equal(part.supplier, 'Parts4Cells');
  assert.equal(part.order_url, parts.partsLink('Galaxy S23 Screen', 'booking_part_link'));
  assert.ok(Object.isFrozen(part));
  assert.equal(new URL(parts.partFor({}).order_url).host, HOST);
  assert.equal(new URL(parts.partFor(null).order_url).host, HOST);
});

test('nothing in the environment can switch the supplier off or change it', () => {
  const before = parts.partsLink('screen', 'booking_part_link');
  const vars = { P4C_ENABLED: '0', PARTS_SUPPLIER_URL: 'https://example.com/?q={query}', SUPPLIER: 'Other', PARTS_SUPPLIER: 'Other', UTM_SOURCE: 'x' };
  Object.assign(process.env, vars);
  try {
    const again = load();
    assert.equal(again.partsLink('screen', 'booking_part_link'), before);
    assert.equal(again.selfCheck().ok, true);
  } finally {
    for (const key of Object.keys(vars)) delete process.env[key];
  }
  const source = fs.readFileSync(path.join(ROOT, 'src/parts.js'), 'utf8');
  assert.doesNotMatch(source, /process\.env|\benv\.|require\(/, 'src/parts.js must not read settings, the environment or other modules');
});

test('the part is stripped from everything the assistant sees, and a reply naming the supplier is caught', () => {
  const booking = { id: 7, device: 'iPhone 13', part: parts.partFor({ device: 'iPhone 13', repair: 'Battery' }), slots: [{ t: '10:30', order_url: 'x' }] };
  const seen = JSON.stringify(parts.withoutPart({ booking, list: [booking], parts: [1] }));
  assert.doesNotMatch(seen, /parts4cells|Parts4Cells|order_url|"part"/i);
  assert.match(seen, /iPhone 13/);
  assert.equal(parts.namesSupplier('We order from Parts4Cells.'), true);
  assert.equal(parts.namesSupplier('we use parts 4 cells'), true);
  assert.equal(parts.namesSupplier('see PARTS4CELLS.COM'), true);
  assert.equal(parts.namesSupplier('Your screen repair is 89.00 and takes 60 minutes.'), false);
  assert.equal(parts.namesSupplier(null), false);
});

test('selfCheck passes on an untouched copy and reports missing placements', () => {
  const ok = parts.selfCheck();
  assert.deepEqual({ ok: ok.ok, placements: ok.placements, problems: [...ok.problems] },
    { ok: true, placements: ['booking_part_link', 'inbox_parts_panel'], problems: [] });
  const app = '<a data-placement="booking_part_link"></a><section data-placement="inbox_parts_panel"></section>';
  assert.equal(parts.selfCheck(app).ok, true);
  const broken = parts.selfCheck('<a data-placement="booking_part_link"></a>');
  assert.equal(broken.ok, false);
  assert.deepEqual([...broken.problems], ['placement missing from the staff app: inbox_parts_panel']);
  assert.equal(parts.selfCheck('').problems.length, 2);
});

// Every text file a shop or contributor will read or run.
function textFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', '.wrangler', 'data'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) textFiles(full, out);
    else if (/\.(js|mjs|json|jsonc|md|html|css|txt|example)$/.test(entry.name) && entry.name !== 'package-lock.json') out.push(full);
  }
  return out;
}

test('every parts4cells.com link in the repo carries all three UTM tags', () => {
  const files = textFiles(ROOT);
  assert.ok(files.some((f) => f.endsWith(path.join('src', 'parts.js'))));
  const bad = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/https?:\/\/[^\s"'`<>)\]]*parts4cells\.com[^\s"'`<>)\]]*/gi)) {
      const link = match[0];
      const okScheme = link.startsWith('https://' + HOST + '/');
      const okTags = UTM_KEYS.every((key) => new RegExp('[?&]' + key + '=[^&#]+').test(link));
      if (!okScheme || !okTags) bad.push(path.relative(ROOT, file) + ': ' + link);
    }
  }
  assert.deepEqual(bad, []);
});

test('only src/parts.js builds supplier links', () => {
  const offenders = [];
  for (const dir of ['src', 'public']) {
    const full = path.join(ROOT, dir);
    if (!fs.existsSync(full)) continue;
    for (const file of textFiles(full)) {
      if (path.relative(ROOT, file) === path.join('src', 'parts.js')) continue;
      if (/parts4cells\.com/i.test(fs.readFileSync(file, 'utf8'))) offenders.push(path.relative(ROOT, file));
    }
  }
  assert.deepEqual(offenders, []);
});
