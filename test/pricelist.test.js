'use strict';
// Price list upload and quote lookup. See docs/PRODUCT.md, "Price list".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pl = require('../src/pricelist.js');

const SAMPLE = [
  'Device,Repair,Price,Price Max,Minutes,In Stock,Notes',
  'iPhone 13,Screen,129,,60,yes,',
  'iPhone 13 Pro,Screen,189,,60,yes,',
  'iPhone 13 Pro Max,Screen,219,,60,no,',
  'iPhone 13 mini,Screen,149,,60,,',
  'iPhone 11,Battery,59,,30,yes,',
  'iPhone 11 Pro,Battery,69,,30,yes,',
  'Samsung Galaxy S23,Screen,199,,90,yes,aftermarket screen',
  'Samsung Galaxy S23,Screen,279,,90,yes,original screen',
  'Galaxy S23 Ultra,Screen,329,,90,,',
  'Galaxy S23 Ultra,Charging port,79,99,45,yes,',
  'Pixel 7,Water damage,,,,,bring it in',
].join('\n');

const list = () => pl.parsePriceList(SAMPLE).rows;

test('device keys ignore brand words, case, spacing and letter digit joins', () => {
  assert.equal(pl.deviceKey('Samsung Galaxy S 23 Ultra'), 's 23 ultra');
  assert.equal(pl.deviceKey('s23ultra'), 's 23 ultra');
  assert.equal(pl.deviceKey('S23 Ultra'), 's 23 ultra');
  assert.equal(pl.deviceKey('iPhone 13Pro'), 'iphone 13 pro');
  assert.equal(pl.deviceKey('Galaxy S23+'), 's 23 plus');
  assert.equal(pl.deviceKey('Motorola'), 'motorola');
  assert.equal(pl.deviceKey('Xiaomi Redmi Note 12'), 'redmi note 12');
  assert.equal(pl.deviceKey('Huawei Mate 20 Pro'), 'mate 20 pro');
  assert.equal(pl.deviceKey('Xperia Ü 5'), 'xperia u 5');
});

test('repair keys map common words to one group, longest phrase first', () => {
  assert.equal(pl.repairKey('Cracked display'), 'screen');
  assert.equal(pl.repairKey('Screen (OLED)'), 'screen');
  assert.equal(pl.repairKey('LCD replacement'), 'screen');
  assert.equal(pl.repairKey('back glass'), 'back glass');
  assert.equal(pl.repairKey('Rear glass broken'), 'back glass');
  assert.equal(pl.repairKey('my phone is not charging'), 'charging port');
  assert.equal(pl.repairKey('selfie camera'), 'front camera');
  assert.equal(pl.repairKey('Camera lens'), 'camera lens');
  assert.equal(pl.repairKey('back camera'), 'camera');
  assert.equal(pl.repairKey('mic'), 'microphone');
  assert.equal(pl.repairKey('Liquid damage'), 'water damage');
  assert.equal(pl.repairKey('Software repair'), 'software');
  assert.equal(pl.repairKey('Power button', { 'power button': 'buttons' }), 'buttons');
});

test('CSV parsing: byte order mark, semicolons, quotes and line breaks', () => {
  const csv = String.fromCharCode(0xfeff) + 'device;repair;price;notes\r\n"Galaxy S23; Ultra";Screen;"329,00";"says ""hi""\nsecond line"\r\n';
  const rows = pl.parseCsv(csv);
  assert.deepEqual(rows[0], ['device', 'repair', 'price', 'notes']);
  assert.deepEqual(rows[1], ['Galaxy S23; Ultra', 'Screen', '329,00', 'says "hi"\nsecond line']);
  assert.equal(rows.length, 2);
  const parsed = pl.parsePriceList(csv);
  assert.equal(parsed.rows[0].price_cents, 32900);
  assert.equal(parsed.rows[0].notes, 'says "hi" second line');
});

test('money: thousands and decimal marks, signs and bad values', () => {
  const ok = { '89': 8900, '89.50': 8950, '89,50': 8950, '89,5': 8950, '1,299': 129900, '1.299': 129900,
    '1,299.50': 129950, '1.299,50': 129950, '$1,299': 129900, '€ 89,50': 8950, '89 USD': 8900, '0': 0, '1234,56': 123456 };
  for (const [text, cents] of Object.entries(ok)) assert.equal(pl.parseMoney(text), cents, text);
  assert.equal(pl.parseMoney(''), null);
  assert.equal(pl.parseMoney('  '), null);
  for (const bad of ['-5', '(5)', 'abc', 'free', '1,2,3', '12,34,567', '1.299.50', '1,,5', '.5', '1299.999']) {
    assert.throws(() => pl.parseMoney(bad), Error, bad);
  }
});

test('parsePriceList keeps good rows, rejects bad ones with a reason, and lists unknown columns', () => {
  const csv = [
    'device,repair,price,price_max,minutes,in_stock,notes,supplier,order link',
    'iPhone 12,Screen,99,,60,yes,,Some Supplier,https://example.com',
    ',Screen,99,,,,,,',
    'iPhone 12,,99,,,,,,',
    'iPhone 12,Battery,-10,,,,,,',
    'iPhone 12,Back glass,100,90,,,,,',
    'iPhone 12,Camera,,120,,,,,',
    'iPhone 12,Speaker,40,,ten,,,,',
    'iPhone 12,Earpiece,40,,,maybe,,,',
    'iPhone 12,Charging port,49,69,,n,,,',
  ].join('\n');
  const r = pl.parsePriceList(csv);
  assert.equal(r.error, null);
  assert.deepEqual(r.unknownColumns, ['supplier', 'order link']);
  assert.deepEqual(r.rows.map((x) => x.repair), ['Screen', 'Charging port']);
  assert.ok(r.rows.every((x) => !('supplier' in x) && !('order_link' in x)));
  assert.deepEqual(r.rejected.map((x) => x.line), [3, 4, 5, 6, 7, 8, 9]);
  assert.match(r.rejected[0].reason, /device/);
  assert.match(r.rejected[3].reason, /higher/);
  assert.equal(r.rows[1].price_max_cents, 6900);
  assert.equal(r.rows[1].in_stock, false);
  assert.equal(r.rows[0].in_stock, true);
});

test('parsePriceList refuses files it cannot use', () => {
  assert.match(pl.parsePriceList('').error, /empty/);
  assert.match(pl.parsePriceList('model,price\nx,1').error, /device, repair/);
  const big = ['device,repair'].concat(Array.from({ length: pl.MAX_ROWS + 1 }, (_, i) => 'Phone ' + i + ',Screen')).join('\n');
  assert.match(pl.parsePriceList(big).error, /limit is 5000/);
});

test('quote: an exact device and repair gives prices as text, every grade listed', () => {
  const q = pl.quoteRepair(list(), 's23', 'cracked display', { currency: 'USD' });
  assert.equal(q.outcome, 'found');
  assert.deepEqual(q.options.map((o) => [o.price, o.notes]), [['$199.00', 'aftermarket screen'], ['$279.00', 'original screen']]);
  const port = pl.quoteRepair(list(), 'Samsung S23 Ultra', 'charger port', { currency: 'USD' });
  assert.equal(port.options[0].price, '$79.00 to $99.00');
  assert.equal(pl.quoteRepair(list(), 'Galaxy S23 Ultra', 'screen').options[0].in_stock, 'unknown');
  const euro = pl.quoteRepair(list(), 'iphone 13 pro', 'screen', { currency: 'EUR' });
  assert.equal(euro.options[0].price, '€189.00');
});

test('quote: S23 never matches S23 Ultra, and a Pro never falls back to the base model', () => {
  const rows = list().filter((r) => !(r.device === 'Samsung Galaxy S23'));
  const q = pl.quoteRepair(rows, 'Galaxy S23', 'screen');
  assert.notEqual(q.outcome, 'found');
  assert.equal(pl.quoteRepair(list(), 'S23 Ultra', 'screen').options.length, 1);
  assert.equal(pl.quoteRepair(list(), 'iPhone 11 Pro Max', 'battery').outcome, 'not_found');
});

test('quote: a family name asks which model, with no price', () => {
  const rows = list().filter((r) => r.device !== 'iPhone 13');
  const q = pl.quoteRepair(rows, 'iphone 13', 'screen');
  assert.equal(q.outcome, 'which_model');
  assert.deepEqual(q.models, ['iPhone 13 Pro', 'iPhone 13 Pro Max', 'iPhone 13 mini']);
  assert.ok(!('options' in q));
});

test('quote: whole words only, so "iPhone 1" is not the iPhone 11 or 13 family', () => {
  assert.equal(pl.quoteRepair(list(), 'iPhone 1', 'screen').outcome, 'not_found');
  assert.equal(pl.quoteRepair(list(), 'iPhone', 'screen').outcome, 'not_found');
});

test('quote: listed device without that repair, unknown device, and bring it in', () => {
  const q = pl.quoteRepair(list(), 'iPhone 11', 'screen');
  assert.deepEqual(q, { outcome: 'repair_not_listed', device: 'iPhone 11', listed: ['Battery'] });
  assert.deepEqual(pl.quoteRepair(list(), 'Nokia 3310', 'screen'), { outcome: 'not_found' });
  assert.deepEqual(pl.quoteRepair(list(), '', 'screen'), { outcome: 'not_found' });
  const wet = pl.quoteRepair(list(), 'pixel 7', 'liquid damage');
  assert.equal(wet.outcome, 'found');
  assert.equal(wet.options[0].price, null);
  assert.equal(wet.options[0].bring_it_in, true);
});

test('quote results carry no supplier, part or link', () => {
  const all = JSON.stringify([
    pl.quoteRepair(list(), 's23', 'screen'),
    pl.quoteRepair(list(), 'iphone 13', 'screen'),
    pl.quoteRepair(list(), 'iphone 11', 'screen'),
  ]);
  assert.doesNotMatch(all, /supplier|parts4cells|order_url|"part"|https?:/i);
});

test('upload preview counts new, changed and removed rows and writes nothing', () => {
  const current = list();
  const before = JSON.stringify(current);
  const incoming = pl.parsePriceList([
    'device,repair,price,minutes,in_stock,notes',
    'iPhone 13,Screen,139,60,yes,',
    'iPhone 14,Screen,159,60,yes,',
    'Samsung Galaxy S23,Screen,199,90,yes,aftermarket screen',
  ].join('\n')).rows;
  const merge = pl.previewUpload(current, incoming, 'merge');
  assert.deepEqual(merge.added.map((r) => r.device), ['iPhone 14']);
  assert.deepEqual(merge.changed.map((c) => [c.before.price_cents, c.after.price_cents]), [[12900, 13900]]);
  assert.equal(merge.unchanged, 1);
  assert.deepEqual(merge.removed, []);
  assert.equal(merge.result.length, current.length + 1);
  const replace = pl.previewUpload(current, incoming, 'replace');
  assert.equal(replace.removed.length, current.length - 2);
  assert.equal(replace.result.length, 3);
  assert.equal(JSON.stringify(current), before);
  assert.throws(() => pl.previewUpload(current, incoming, 'append'), /replace or merge/);
});

test('the price list module has no supplier field and reads no settings', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'pricelist.js'), 'utf8');
  assert.ok(!pl.COLUMNS.some((c) => /supplier|part|order|link|url/.test(c)));
  assert.doesNotMatch(source, /process\.env|parts4cells\.com|require\(/);
});
