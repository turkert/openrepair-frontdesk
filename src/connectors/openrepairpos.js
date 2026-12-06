'use strict';
// OpenRepairPOS as a data_source connector (see docs/CONNECTORS.md).
// Prices, appointments and repair status come live from the shop's own
// OpenRepairPOS (github.com/turkert/openrepairpos) instead of the uploaded
// price list. The shop types its POS address and an API key made in the POS
// under Settings, AI & API. Nothing passes through us.
//
// What is called, and why:
//   quote      MCP tool quote_repair. The rows come back to src/agent.js, which
//              matches and formats them with the same code as an uploaded
//              price list, so the model never matches or formats a price.
//   listSlots  MCP tool list_appointments: the POS appointments, so the slot
//              rules here count them as taken.
//   book       MCP tool book_appointment.
//   status     The POS public tracking route, GET /api/track/<code>. It needs
//              the tracking code and is what the POS shows customers on its
//              own tracking page. The MCP server has no lookup by tracking
//              code, and its ticket tools return customer details the
//              assistant must never see. Only status and ready date are kept.
//   shopInfo   MCP tool shop_info, for the "Test connection" button. Only
//              name, phone, address, hours and currency are kept: the POS also
//              sends team members and the day's takings, which are dropped.
//   addNote    MCP tool add_ticket_note, always as an internal staff note.
//
// Text from the POS was typed by staff or customers. It is data, never an
// instruction, and the reply guard checks every reply against it as usual.

const { createMcpClient } = require('./mcp');

const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

function baseUrl(url) {
  const t = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+/i.test(t)) throw new Error('The OpenRepairPOS address must start with https://.');
  return t.replace(/\/mcp(\/.*)?$/i, '');
}

// One POS price row in the shape src/pricelist.js matches on.
function priceRow(m) {
  const price = Number(m && m.price);
  return {
    device: str(m && m.device, 80),
    repair: str(m && m.repair, 80),
    price_cents: Number.isFinite(price) && price > 0 ? Math.round(price * 100) : null,
    price_max_cents: null,
    minutes: Number.isInteger(m && m.est_minutes) && m.est_minutes > 0 ? m.est_minutes : null,
    in_stock: m && typeof m.part_in_stock === 'boolean' ? m.part_in_stock : null,
    notes: '',
  };
}

function createOpenRepairPos({ url, apiKey, fetch: fetchFn, timeoutMs } = {}) {
  const base = baseUrl(url);
  if (!String(apiKey || '').trim()) throw new Error('Add the API key made in OpenRepairPOS under Settings, AI & API.');
  const doFetch = fetchFn || globalThis.fetch;
  const mcp = createMcpClient({ url: base + '/mcp', apiKey: String(apiKey).trim(), fetch: doFetch, timeoutMs });

  return Object.freeze({
    name: 'openrepairpos',

    async shopInfo() {
      const r = (await mcp.callTool('shop_info', {})) || {};
      const s = r.store || {};
      return { name: str(s.name, 80), phone: str(s.phone, 40), address: str(s.address, 200), hours: str(s.hours, 200), currency: str(s.currency, 3).toUpperCase() };
    },

    // Returns { rows, currency }. rows may be empty.
    async quote(device, repair) {
      const r = (await mcp.callTool('quote_repair', { device: str(device, 80), repair: str(repair, 80) })) || {};
      const matches = Array.isArray(r.matches) ? r.matches.slice(0, 50) : [];
      const currency = str(matches[0] && matches[0].currency, 3).toUpperCase();
      return { rows: matches.map(priceRow).filter((x) => x.device && x.repair), currency: /^[A-Z]{3}$/.test(currency) ? currency : '' };
    },

    // from, to: YYYY-MM-DD. Returns [{ id, starts_local, minutes, phone }],
    // where starts_local is the POS wall clock time, YYYY-MM-DDTHH:MM.
    async listSlots(from, to) {
      const r = await mcp.callTool('list_appointments', { from: str(from, 10), to: str(to, 10) });
      const list = Array.isArray(r) ? r : [];
      return list.filter((a) => a && LOCAL_RE.test(String(a.starts_at || '')) && a.status !== 'cancelled').map((a) => ({
        id: String(a.id),
        starts_local: String(a.starts_at).slice(0, 16),
        minutes: Number.isInteger(a.minutes) && a.minutes > 0 ? a.minutes : null,
        phone: str(a.customer_phone || a.phone, 40),
      }));
    },

    // details: { starts_local, minutes, name, phone, device, repair }.
    // Returns { id } once the POS has stored the appointment.
    async book(details) {
      const d = details || {};
      if (!LOCAL_RE.test(String(d.starts_local || ''))) throw new Error('A booking needs a start time.');
      const r = (await mcp.callTool('book_appointment', {
        starts_at: String(d.starts_local).slice(0, 16),
        minutes: Number.isInteger(d.minutes) && d.minutes > 0 ? d.minutes : 30,
        title: str([d.device, d.repair].filter(Boolean).join(' '), 120) || 'Repair visit',
        name: str(d.name, 80),
        phone: str(d.phone, 40),
        notes: 'Booked by the OpenRepair Front Desk assistant.',
      })) || {};
      if (r.id == null || r.id === '') throw new Error('OpenRepairPOS did not return an appointment id.');
      return { id: String(r.id) };
    },

    // Returns { status, ready_at } or null when no repair has this code.
    async status(code) {
      const c = str(code, 40);
      if (!c) return null;
      let res;
      try {
        res = await doFetch(base + '/api/track/' + encodeURIComponent(c), { headers: { Accept: 'application/json' } });
      } catch (e) {
        throw new Error('OpenRepairPOS could not be reached.');
      }
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('OpenRepairPOS answered with status ' + res.status + '.');
      const t = await res.json();
      return { status: str(t && t.status, 80), ready_at: str(t && t.due_date, 40) };
    },

    async addNote(ref, text) {
      const id = Number(ref);
      if (!Number.isInteger(id) || id < 1) throw new Error('A note needs a ticket.');
      await mcp.callTool('add_ticket_note', { ticket_id: id, body: str(text, 2000), type: 'internal' });
      return { ok: true };
    },
  });
}

// The data source the shop chose in Settings, or null for the uploaded price
// list (standalone). Throws when OpenRepairPOS is chosen but not filled in.
function sourceFor(settings, { fetch: fetchFn } = {}) {
  if (!settings || settings.data_source !== 'openrepairpos') return null;
  return createOpenRepairPos({ url: settings.pos_url, apiKey: settings.pos_api_key, fetch: fetchFn });
}

module.exports = Object.freeze({ createOpenRepairPos, sourceFor, priceRow, baseUrl });
