'use strict';
// The connector registry. See src/connectors/registry.js and docs/CONNECTORS.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const reg = require('../src/connectors/registry.js');

const stub = (fns) => Object.fromEntries(fns.map((f) => [f, () => null]));

test('there are exactly five connector types, and none is a parts supplier', () => {
  assert.deepEqual([...reg.TYPES], ['ai_provider', 'messaging', 'telephony', 'calendar', 'data_source']);
  assert.ok(Object.isFrozen(reg.TYPES));
  assert.ok(Object.isFrozen(reg.CONTRACTS));
  assert.deepEqual(Object.keys(reg.CONTRACTS), [...reg.TYPES]);
});

test('registering a supplier or parts connector fails, under any type', () => {
  const r = reg.createRegistry();
  for (const type of ['supplier', 'parts', 'parts_supplier', 'catalog']) {
    assert.throws(() => r.register(type, 'acme', {}), /Unknown connector type/);
  }
  for (const name of ['supplier', 'parts', 'acme_parts', 'parts_acme', 'p4c', 'parts4cells', 'parts_four_cells', 'other_supplier', 'catalog_x']) {
    assert.throws(() => r.register('data_source', name, stub(reg.CONTRACTS.data_source)), /not allowed/, name);
  }
  assert.deepEqual(r.list(), []);
});

test('a real connector registers when it has every function its type needs', () => {
  const r = reg.createRegistry();
  r.register('messaging', 'twilio_sms', stub(reg.CONTRACTS.messaging));
  r.register('data_source', 'openrepairpos', stub(reg.CONTRACTS.data_source));
  r.register('ai_provider', 'partner_ai', stub(reg.CONTRACTS.ai_provider));
  assert.throws(() => r.register('messaging', 'twilio_sms', stub(reg.CONTRACTS.messaging)), /already registered/);
  assert.throws(() => r.register('calendar', 'ics', { listBusy() {} }), /missing: createEvent, cancelEvent/);
  assert.throws(() => r.register('calendar', 'Bad Name', stub(reg.CONTRACTS.calendar)), /lowercase/);
  assert.deepEqual(r.list('messaging'), [{ type: 'messaging', name: 'twilio_sms' }]);
  assert.equal(r.list().length, 3);
  assert.ok(Object.isFrozen(r.get('messaging', 'twilio_sms')));
  assert.equal(r.get('messaging', 'nope'), null);
});
