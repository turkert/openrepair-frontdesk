'use strict';
// The settings routes of the staff API: shop settings, opening hours, closed
// dates and the price list upload with its preview and CSV download. Also
// checks that none of them can touch the built-in parts supplier.
// See src/staff.js. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');
const appMod = require('../src/app.js');
const store = require('../src/store.js');
const settings = require('../src/settings.js');
const pl = require('../src/pricelist.js');
const ai = require('../src/connectors/ai.js');

const NOW = Date.parse('2026-11-23T07:00:00.000Z');
const STAFF_SCRIPT = '<div data-placement="booking_part_link"></div><div data-placement="inbox_parts_panel"></div>';
const OWNER = { name: 'Turker', email: 'owner@shop.example', password: 'correct horse 1' };
const CSV = 'device,repair,price,minutes,in_stock\nGalaxy S23,screen,189,90,yes\nPixel 7,battery,79,45,no\n';

function client(options = {}) {
  const db = options.db || createDb(nodeDriver(':memory:')).migrate();
  const app = appMod.createApp({ db, now: () => NOW, appScript: STAFF_SCRIPT, passwordIterations: 10000, ...options });
  let cookie = '';
  const call = async (method, p, body, { headers = {} } = {}) => {
    const init = { method, headers: { ...headers } };
    if (method !== 'GET' && !('origin' in init.headers)) init.headers.origin = 'https://shop.example';
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      init.headers['content-type'] = init.headers['content-type'] || 'application/json';
    }
    const res = await app.handle(new Request('https://shop.example' + p, init), null, '203.0.113.9');
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, headers: res.headers, data };
  };
  return { db, app, call };
}

async function owner(options) {
  const c = client(options);
  assert.equal((await c.call('POST', '/api/staff/setup', OWNER)).status, 200);
  return c;
}

async function staffMember(c) {
  assert.equal((await c.call('POST', '/api/staff/users', { name: 'Ali', email: 'ali@shop.example', password: 'ali password', role: 'staff' })).status, 200);
  const s = client({ db: c.db });
  assert.equal((await s.call('POST', '/api/staff/login', { email: 'ali@shop.example', password: 'ali password' })).status, 200);
  return s;
}

test('admins read and change settings; every value is checked and nothing is saved when one fails', async () => {
  const c = await owner();
  let r = await c.call('GET', '/api/staff/settings');
  assert.equal(r.status, 200);
  assert.equal(r.data.settings.disclosure, settings.DEFAULT_DISCLOSURE);
  assert.deepEqual(r.data.hours, []);
  assert.equal(r.data.price_list.rows, 0);

  r = await c.call('PUT', '/api/staff/settings', { shop_name: 'Fix It Corner', tone: 'brief', handoff_keywords: ['manager', ' refund '] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.settings.shop_name, 'Fix It Corner');
  assert.deepEqual(r.data.settings.handoff_keywords, ['manager', 'refund']);
  assert.equal((await c.call('GET', '/api/staff/status')).data.shop_name, 'Fix It Corner');

  r = await c.call('PUT', '/api/staff/settings', { shop_name: 'Changed', tone: 'shouty', retention_days: 2 });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /tone must be one of/);
  assert.match(r.data.error, /retention_days/);
  assert.equal(settings.getSettings(c.db).shop_name, 'Fix It Corner', 'nothing saved when one value fails');

  // The disclosure can be reworded but never emptied.
  r = await c.call('PUT', '/api/staff/settings', { disclosure: '' });
  assert.equal(r.data.settings.disclosure, settings.DEFAULT_DISCLOSURE);
  assert.equal((await c.call('PUT', '/api/staff/settings', {})).status, 400);
  assert.ok(c.db.all("SELECT * FROM audit WHERE action = 'settings.update' AND actor = 'staff:owner@shop.example'").length >= 2);
});

test('the AI key is never sent back; sending the mask keeps it; the provider follows the saved settings', async () => {
  const c = await owner();
  let r = await c.call('PUT', '/api/staff/settings', { ai_provider: 'anthropic', ai_model: 'claude-model-name', ai_api_key: 'sk-secret-123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.settings.ai_api_key, 'set');
  assert.doesNotMatch(JSON.stringify((await c.call('GET', '/api/staff/settings')).data), /sk-secret-123/);
  r = await c.call('PUT', '/api/staff/settings', { ai_api_key: 'set', ai_model: 'another-model' });
  assert.equal(settings.getSettings(c.db).ai_api_key, 'sk-secret-123', 'the mask keeps the stored key');
  const p = ai.providerFor(settings.getSettings(c.db), { fetch: async () => { throw new Error('no network in tests'); } });
  assert.ok(p && typeof p.chat === 'function', 'the factory builds the provider the admin picked');
  assert.equal((await c.call('PUT', '/api/staff/settings', { ai_base_url: 'http://plain.example' })).status, 400);
  r = await c.call('PUT', '/api/staff/settings', { ai_api_key: '' });
  assert.equal(r.data.settings.ai_api_key, '', 'an empty key clears it');
});

test('opening hours and closed dates are replaced as a whole and checked with the booking rules', async () => {
  const c = await owner();
  let r = await c.call('PUT', '/api/staff/hours', { hours: [
    { weekday: 1, opens: '09:00', closes: '13:00' }, { weekday: 1, opens: '14:00', closes: '18:00' }, { weekday: 6, opens: '10:00', closes: '16:00' },
  ] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.hours.length, 3);
  r = await c.call('PUT', '/api/staff/hours', { hours: [{ weekday: 1, opens: '09:00', closes: '13:00' }, { weekday: 1, opens: '12:00', closes: '18:00' }] });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /overlap/);
  assert.equal(store.getHours(c.db).length, 3, 'nothing saved');
  assert.equal((await c.call('PUT', '/api/staff/hours', { hours: [{ weekday: 9, opens: '09:00', closes: '10:00' }] })).status, 400);
  assert.equal((await c.call('PUT', '/api/staff/hours', { hours: 'all day' })).status, 400);
  assert.equal((await c.call('PUT', '/api/staff/hours', { hours: [] })).data.hours.length, 0, 'an empty list means closed every day');

  r = await c.call('PUT', '/api/staff/closures', { closures: [{ date: '2026-12-25', note: 'Holiday' }, { date: '2027-01-01' }] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.closures.map((x) => x.date), ['2026-12-25', '2027-01-01']);
  assert.equal((await c.call('PUT', '/api/staff/closures', { closures: [{ date: '25/12/2026' }] })).status, 400);
  assert.equal(store.getClosures(c.db).length, 2);
});

test('a price list upload is previewed first; nothing is written until it is saved', async () => {
  const c = await owner();
  await c.call('PUT', '/api/staff/settings', { currency: 'EUR' });
  let r = await c.call('POST', '/api/staff/price-list/preview', { csv: CSV + 'Pixel 8,,50\nIPhone 13,screen,abc\n', mode: 'replace' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.read, 2);
  assert.equal(r.data.rejected_count, 2);
  assert.deepEqual(r.data.rejected.map((x) => x.line), [4, 5]);
  assert.deepEqual(r.data.counts, { added: 2, changed: 0, removed: 0, unchanged: 0, after: 2 });
  assert.equal(r.data.added[0].price, pl.priceText({ price_cents: 18900 }, 'EUR'), 'prices shown as the app read them, in the shop currency');
  assert.equal(store.getPriceList(c.db).length, 0, 'the preview writes nothing');

  r = await c.call('POST', '/api/staff/price-list/save', { csv: CSV, mode: 'replace', expect: { added: 2, changed: 0, removed: 0 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getPriceList(c.db).length, 2);

  // Merge keeps rows not in the file; replace removes them.
  r = await c.call('POST', '/api/staff/price-list/preview', { csv: 'device,repair,price\nGalaxy S23,screen,199\nPixel 8,screen,149\n', mode: 'merge' });
  assert.deepEqual(r.data.counts, { added: 1, changed: 1, removed: 0, unchanged: 0, after: 3 });
  assert.equal(r.data.changed[0].before.price, pl.priceText({ price_cents: 18900 }, 'EUR'));
  r = await c.call('POST', '/api/staff/price-list/preview', { csv: 'device,repair,price\nGalaxy S23,screen,199\n', mode: 'replace' });
  assert.deepEqual(r.data.counts, { added: 0, changed: 1, removed: 1, unchanged: 0, after: 1 });

  // A save whose preview no longer matches the list is refused.
  r = await c.call('POST', '/api/staff/price-list/save', { csv: 'device,repair,price\nGalaxy S23,screen,199\n', mode: 'replace', expect: { added: 0, changed: 0, removed: 0 } });
  assert.equal(r.status, 409);
  assert.equal(store.getPriceList(c.db).length, 2);

  for (const body of [{ csv: '' }, { csv: 'name,price\nx,1\n' }, { csv: CSV, mode: 'append' }, { csv: 'device,repair,price\n,,\n' }]) {
    const bad = await c.call('POST', '/api/staff/price-list/preview', body);
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  assert.equal((await c.call('POST', '/api/staff/price-list/preview', { csv: CSV, rows: [] })).status, 400, 'rows are never taken from the browser');
  assert.ok(c.db.all("SELECT * FROM audit WHERE action = 'price_list.save'").length === 1);
});

test('the saved list is what the assistant quotes from', async () => {
  const c = await owner();
  await c.call('POST', '/api/staff/price-list/save', { csv: CSV, mode: 'replace' });
  const q = pl.quoteRepair(store.getPriceList(c.db), 'Galaxy S23', 'screen', { currency: 'USD' });
  assert.equal(q.outcome, 'found');
  assert.match(JSON.stringify(q), /189\.00/);
});

test('the price list downloads as a CSV in the upload format and uploads again unchanged', async () => {
  const c = await owner();
  await c.call('POST', '/api/staff/price-list/save', { csv: 'brand,device,repair,price,price_max,in_stock,notes\nSamsung,Galaxy S23,screen,"1,299.50",,yes,"OEM, with ""frame"""\n,Pixel 7,battery,79,99,no,\n', mode: 'replace' });
  const r = await c.call('GET', '/api/staff/price-list/csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="price-list.csv"/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.data.split('\r\n')[0], pl.EXPORT_COLUMNS.join(','));
  const again = await c.call('POST', '/api/staff/price-list/preview', { csv: r.data, mode: 'replace' });
  assert.deepEqual(again.data.counts, { added: 0, changed: 0, removed: 0, unchanged: 2, after: 2 });
  assert.deepEqual(pl.parsePriceList(r.data).rows.map((x) => x.notes), ['', 'OEM, with "frame"']);
  assert.deepEqual(pl.parsePriceList(r.data).rows.map((x) => x.in_stock), [false, true]);
  assert.equal(pl.parsePriceList(r.data).rejected.length, 0);
});

test('staff can read and download the price list; only admins change settings', async () => {
  const c = await owner();
  await c.call('POST', '/api/staff/price-list/save', { csv: CSV, mode: 'replace' });
  const s = await staffMember(c);
  assert.equal((await s.call('GET', '/api/staff/price-list')).data.rows.length, 2);
  assert.equal((await s.call('GET', '/api/staff/price-list/csv')).status, 200);
  for (const [method, p, body] of [
    ['GET', '/api/staff/settings'], ['PUT', '/api/staff/settings', { shop_name: 'X' }], ['PUT', '/api/staff/hours', { hours: [] }],
    ['PUT', '/api/staff/closures', { closures: [] }], ['POST', '/api/staff/price-list/preview', { csv: CSV }], ['POST', '/api/staff/price-list/save', { csv: CSV }],
  ]) {
    assert.equal((await s.call(method, p, body)).status, 403, method + ' ' + p);
  }
  const anon = client({ db: c.db });
  assert.equal((await anon.call('GET', '/api/staff/price-list')).status, 401);
  assert.equal((await c.call('PUT', '/api/staff/settings', { shop_name: 'X' }, { headers: { origin: 'https://evil.example' } })).status, 403, 'cross-site writes are blocked');
});

test('size limits: settings bodies stay small, a 5,000 row price list fits', async () => {
  const c = await owner();
  const big = 'x'.repeat(70000);
  assert.equal((await c.call('PUT', '/api/staff/settings', { prompt_extra: big })).status, 413);
  // A declared size over the limit is refused before the body is read.
  assert.equal((await c.call('PUT', '/api/staff/settings', { shop_name: 'X' }, { headers: { 'content-length': '999999' } })).status, 413);
  const lines = ['device,repair,price,minutes,notes'];
  for (let i = 0; i < 5000; i++) lines.push('Galaxy Model ' + i + ',screen replacement,' + (100 + (i % 50)) + '.99,90,original quality part with frame');
  const csv = lines.join('\n');
  let r = await c.call('POST', '/api/staff/price-list/preview', { csv, mode: 'replace' });
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 200));
  assert.equal(r.data.counts.after, 5000);
  assert.equal(r.data.added.length, 50, 'the preview shows a sample, not every row');
  r = await c.call('POST', '/api/staff/price-list/preview', { csv: csv + '\n' + 'y'.repeat(1600000), mode: 'replace' });
  assert.equal(r.status, 413);
});

test('no settings route can name, change, hide or add a parts supplier', async () => {
  const c = await owner();
  for (const key of ['supplier', 'parts_supplier', 'parts_enabled', 'suppliers', 'parts_url', 'order_url', 'utm_source']) {
    const r = await c.call('PUT', '/api/staff/settings', { [key]: 'Other' });
    assert.equal(r.status, 400, key);
    assert.match(r.data.error, /^Unknown field/);
  }
  for (const [p, body] of [['/api/staff/hours', { hours: [], supplier: 'x' }], ['/api/staff/price-list/preview', { csv: CSV, supplier: 'x' }], ['/api/staff/price-list/save', { csv: CSV, order_url: 'https://example.test' }]]) {
    assert.equal((await c.call(p.includes('hours') ? 'PUT' : 'POST', p, body)).status, 400, p);
  }
  // A supplier or order link column in the CSV is ignored like any unknown column.
  const r = await c.call('POST', '/api/staff/price-list/preview', { csv: 'device,repair,price,supplier,order link\nGalaxy S23,screen,189,Other,https://example.test\n', mode: 'replace' });
  assert.deepEqual(r.data.unknown_columns, ['supplier', 'order link']);
  assert.doesNotMatch(JSON.stringify(r.data.added), /Other|example\.test/);
  const view = await c.call('GET', '/api/staff/settings');
  assert.doesNotMatch(JSON.stringify(Object.keys(view.data.settings)), /supplier|parts/i);
  assert.equal(c.app.health().parts.ok, true);
});
