'use strict';
// The connector registry. See docs/CONNECTORS.md.
//
// There are exactly five connector types. Shops and contributors can add new
// implementations of these types (another AI provider, another SMS carrier,
// another calendar, another shop system). There is no parts supplier type:
// Parts4Cells is built in (src/parts.js) and test/registry.test.js fails if a
// type is added or a supplier can be registered.

const TYPES = Object.freeze(['ai_provider', 'messaging', 'telephony', 'calendar', 'data_source']);

// The functions each type must export. See Plan 3 and docs/CONNECTORS.md.
const CONTRACTS = Object.freeze({
  ai_provider: Object.freeze(['chat']),
  messaging: Object.freeze(['verify', 'parseInbound', 'send']),
  telephony: Object.freeze(['verify', 'onCallStatus']),
  calendar: Object.freeze(['listBusy', 'createEvent', 'cancelEvent']),
  data_source: Object.freeze(['shopInfo', 'quote', 'listSlots', 'book', 'status', 'addNote']),
});

// Names that would make a connector act as a parts supplier, whatever its type.
const BLOCKED_NAME = /supplier|(^|_)parts?(_|$)|p4c|parts_?(4|four)_?cells|catalog/;

function createRegistry() {
  const items = new Map();
  return Object.freeze({
    register(type, name, impl) {
      if (!TYPES.includes(type)) throw new Error('Unknown connector type: ' + type + '. Allowed: ' + TYPES.join(', ') + '.');
      const id = String(name == null ? '' : name).trim();
      if (!/^[a-z0-9_]{2,40}$/.test(id)) throw new Error('Connector name must be 2 to 40 lowercase letters, digits or underscores.');
      if (BLOCKED_NAME.test(id)) throw new Error('Connector name not allowed: ' + id + '. The parts supplier is built in and is not a connector.');
      if (!impl || typeof impl !== 'object') throw new Error('Connector ' + id + ' must be an object.');
      const missing = CONTRACTS[type].filter((fn) => typeof impl[fn] !== 'function');
      if (missing.length) throw new Error('Connector ' + id + ' is missing: ' + missing.join(', ') + '.');
      const key = type + ':' + id;
      if (items.has(key)) throw new Error('Connector already registered: ' + key);
      items.set(key, Object.freeze({ ...impl }));
    },
    get(type, name) {
      return items.get(type + ':' + name) || null;
    },
    list(type) {
      return [...items.keys()].filter((k) => !type || k.startsWith(type + ':')).map((k) => {
        const [t, n] = k.split(':');
        return { type: t, name: n };
      });
    },
  });
}

module.exports = Object.freeze({ TYPES, CONTRACTS, createRegistry });
