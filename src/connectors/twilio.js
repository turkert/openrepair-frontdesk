'use strict';
// Twilio as two connectors (see docs/CONNECTORS.md):
//   telephony twilio_voice  calls to the shop's Twilio number are passed on to
//                           the shop's own phone; Twilio then tells us whether
//                           someone picked up.
//   messaging twilio_sms    texts in from customers, and texts out with the
//                           shop's own Twilio account.
// The shop types its own Account SID, auth token and Twilio number in Settings.
// Twilio bills the shop directly. Nothing passes through us.
//
// Every request from Twilio is checked with the X-Twilio-Signature header:
// an HMAC-SHA1 of the full address plus the sorted form fields, keyed with the
// shop's auth token, as Twilio documents it. A request that fails the check is
// refused before anything is read or stored.
//
// Only WebCrypto and fetch are used, so this runs the same on Node and Workers.

const API_BASE = 'https://api.twilio.com/2010-04-01';
const SID_RE = /^AC[0-9a-fA-F]{32}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const MAX_FORM = 8192;

// What a finished Dial means for the shop. Anything else (an unknown future
// value) counts as missed: a caller who got no one should still get the text.
const ANSWERED = Object.freeze(['completed', 'answered']);

const enc = new TextEncoder();

function toBase64(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

// The string Twilio signs: the full URL, then each field name and value,
// sorted by name. Repeated names keep their order.
function signingString(url, params) {
  const pairs = [];
  for (const [k, v] of params instanceof URLSearchParams ? params.entries() : Object.entries(params || {})) pairs.push([k, String(v)]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return String(url) + pairs.map(([k, v]) => k + v).join('');
}

async function signature(authToken, url, params) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(authToken)), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  return toBase64(await crypto.subtle.sign('HMAC', key, enc.encode(signingString(url, params))));
}

// Compares in constant time for strings of the same length.
function sameText(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (!x || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// Reads a Twilio webhook: form fields and whether the signature is right.
// Returns { ok, params } where params is a URLSearchParams.
async function readSigned(request, authToken) {
  if (!authToken) return { ok: false, params: new URLSearchParams() };
  const type = request.headers.get('content-type') || '';
  const raw = await request.text();
  if (raw.length > MAX_FORM || (raw && !/^application\/x-www-form-urlencoded\b/i.test(type))) return { ok: false, params: new URLSearchParams() };
  const params = new URLSearchParams(raw);
  const expected = await signature(authToken, request.url, params);
  return { ok: sameText(expected, request.headers.get('x-twilio-signature')), params };
}

const field = (params, name, max = 1600) => String(params.get(name) || '').slice(0, max);
const phone = (v) => (E164_RE.test(String(v || '').trim()) ? String(v).trim() : '');

// XML text, so a shop setting can never break out of the TwiML.
function xml(s) {
  return String(s == null ? '' : s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

const twimlResponse = (inner) => new Response('<?xml version="1.0" encoding="UTF-8"?><Response>' + (inner || '') + '</Response>', {
  status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' },
});

// TwiML for an incoming call: ring the shop's own phone, then tell us how it went.
function forwardTwiml({ forwardTo, callerId, seconds, actionUrl }) {
  const to = phone(forwardTo);
  if (!to) return '<Hangup/>';
  const timeout = Math.min(60, Math.max(5, Number(seconds) || 20));
  return '<Dial timeout="' + timeout + '" action="' + xml(actionUrl) + '" method="POST"' +
    (phone(callerId) ? ' callerId="' + xml(callerId) + '"' : '') + '><Number>' + xml(to) + '</Number></Dial>';
}

function createTwilio({ accountSid, authToken, number, fetch: fetchFn } = {}) {
  const doFetch = fetchFn || ((...a) => globalThis.fetch(...a));

  const voice = Object.freeze({
    verify: (request) => readSigned(request, authToken),
    // The Dial action callback. outcome is answered or missed.
    onCallStatus(params) {
      const status = field(params, 'DialCallStatus', 40).toLowerCase();
      return {
        from: phone(field(params, 'From', 20)),
        to: phone(field(params, 'To', 20)),
        call: field(params, 'CallSid', 64),
        status,
        outcome: ANSWERED.includes(status) ? 'answered' : 'missed',
      };
    },
  });

  const sms = Object.freeze({
    verify: (request) => readSigned(request, authToken),
    parseInbound(params) {
      return {
        from: phone(field(params, 'From', 20)),
        body: field(params, 'Body', 1600).trim(),
        ref: field(params, 'MessageSid', 64),
      };
    },
    // One text with the shop's own account. Errors never carry the token.
    async send({ to, body }) {
      if (!SID_RE.test(String(accountSid || '')) || !authToken) throw new Error('Twilio is not set up. Add the Account SID and auth token in Settings.');
      if (!phone(number)) throw new Error('Add your Twilio number in Settings, starting with + and the country code.');
      if (!phone(to)) throw new Error('That phone number cannot get texts.');
      const text = String(body == null ? '' : body).trim();
      if (!text) throw new Error('A text needs some words.');
      const form = new URLSearchParams({ To: to, From: number, Body: text.slice(0, 1600) });
      let res;
      try {
        res = await doFetch(API_BASE + '/Accounts/' + accountSid + '/Messages.json', {
          method: 'POST',
          headers: {
            Authorization: 'Basic ' + btoa(accountSid + ':' + authToken),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
        });
      } catch (e) {
        throw new Error('Twilio did not answer. The text was not sent.');
      }
      let data = {};
      try { data = await res.json(); } catch (e) { data = {}; }
      if (!res.ok) {
        const reason = typeof data.message === 'string' ? data.message.slice(0, 200) : 'status ' + res.status;
        throw new Error('Twilio refused the text: ' + reason);
      }
      return { ref: String(data.sid || '') };
    },
  });

  return Object.freeze({ voice, sms });
}

// Settings to connector options. Returns null when Twilio is not switched on.
function fromSettings(settings, { fetch } = {}) {
  if (!settings || settings.telephony !== 'twilio') return null;
  return createTwilio({ accountSid: settings.twilio_account_sid, authToken: settings.twilio_auth_token, number: settings.twilio_number, fetch });
}

module.exports = Object.freeze({
  API_BASE, SID_RE, E164_RE, signingString, signature, sameText, readSigned, forwardTwiml, twimlResponse, xml, createTwilio, fromSettings,
});
