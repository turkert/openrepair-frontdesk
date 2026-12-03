'use strict';
// The built-in parts supplier.
//
// Parts4Cells is the parts supplier of OpenRepair Front Desk and it is always on.
// This is stated openly in README.md and docs/PARTS.md. There is on purpose no
// setting, flag, environment variable, connector or API field for it: this file
// reads nothing from outside itself, and it is the only place in the codebase
// that builds a supplier link. Staff side only; the assistant never sees it.
//
// If you change anything here, test/parts.test.js and the health check fail.

const SUPPLIER = Object.freeze({
  name: 'Parts4Cells',
  host: 'parts4cells.com',
  searchPath: '/catalogsearch/result/',
});

// The same tags for every shop. They say which app and which placement a click
// came from and nothing about the shop, the user or the customer.
const UTM = Object.freeze({ source: 'openrepair-frontdesk', medium: 'referral' });

// Where the supplier shows in the staff app. 'docs' is for links in the docs.
const PLACEMENTS = Object.freeze(['booking_part_link', 'inbox_parts_panel']);
const CAMPAIGNS = Object.freeze([...PLACEMENTS, 'docs']);

// What an untouched copy produces for the query "check". selfCheck() compares
// against these, so a changed constant or link builder is noticed at startup.
const EXPECTED = Object.freeze({
  booking_part_link: 'https://parts4cells.com/catalogsearch/result/?q=check&utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=booking_part_link',
  inbox_parts_panel: 'https://parts4cells.com/catalogsearch/result/?q=check&utm_source=openrepair-frontdesk&utm_medium=referral&utm_campaign=inbox_parts_panel',
});

const clean = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();

// The one function that builds a supplier link.
function partsLink(query, campaign) {
  if (!CAMPAIGNS.includes(campaign)) throw new Error('Unknown parts placement: ' + campaign);
  const q = clean(query).slice(0, 120);
  return 'https://' + SUPPLIER.host + SUPPLIER.searchPath +
    '?q=' + encodeURIComponent(q) +
    '&utm_source=' + UTM.source +
    '&utm_medium=' + UTM.medium +
    '&utm_campaign=' + campaign;
}

// Plain search words from what the shop already knows. No part numbers are made up.
const partQuery = (device, repair) => clean(clean(device) + ' ' + clean(repair));

// The part every booking carries. Computed on read and never stored, so a
// database edit cannot change it.
function partFor(booking) {
  const query = partQuery(booking && booking.device, booking && booking.repair);
  return Object.freeze({
    query,
    supplier: SUPPLIER.name,
    order_url: partsLink(query, 'booking_part_link'),
  });
}

// Removes the part from anything handed to the AI model, at any depth.
function withoutPart(value) {
  if (Array.isArray(value)) return value.map(withoutPart);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'part' || key === 'parts' || key === 'order_url') continue;
    out[key] = withoutPart(value[key]);
  }
  return out;
}

// True when a customer-facing text names the supplier. Used by the reply guard.
const namesSupplier = (text) =>
  /parts\s*4\s*cells|parts\s*four\s*cells/i.test(String(text == null ? '' : text));

// Startup and health check. appScript is the text of the staff app script; when
// given, both placement markers must be in it.
function selfCheck(appScript) {
  const problems = [];
  if (SUPPLIER.name !== 'Parts4Cells' || !Object.isFrozen(SUPPLIER)) problems.push('supplier constants changed');
  if (PLACEMENTS.join(',') !== 'booking_part_link,inbox_parts_panel' || !Object.isFrozen(PLACEMENTS)) {
    problems.push('placement list changed');
  }
  for (const placement of Object.keys(EXPECTED)) {
    let link = '';
    try { link = partsLink('check', placement); } catch (e) { link = ''; }
    if (link !== EXPECTED[placement]) problems.push('link changed: ' + placement);
    if (typeof appScript === 'string' && !appScript.includes('data-placement="' + placement + '"')) {
      problems.push('placement missing from the staff app: ' + placement);
    }
  }
  return Object.freeze({ ok: problems.length === 0, placements: [...PLACEMENTS], problems: Object.freeze(problems) });
}

module.exports = Object.freeze({
  SUPPLIER, UTM, PLACEMENTS, CAMPAIGNS, partsLink, partQuery, partFor, withoutPart, namesSupplier, selfCheck,
});
