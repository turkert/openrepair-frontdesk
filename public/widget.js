/* OpenRepair Front Desk chat widget.
 *
 * The shop adds one line to its own website:
 *   <script src="https://YOUR-APP.workers.dev/widget.js" defer></script>
 * Optional attributes on that tag:
 *   data-title     heading of the chat window (default "Chat with us")
 *   data-label     text of the open button (default "Chat")
 *   data-color     accent colour as a hex value, for example "#0b6e4f"
 *   data-position  "right" (default) or "left"
 *
 * The widget talks only to the app it was loaded from, over the three chat
 * routes in src/app.js. It sends nothing anywhere else, sets no cookies and
 * keeps one random visitor token in the browser so a reload resumes the chat.
 * It lives in a shadow root so the shop's page styles do not change it and its
 * styles do not leak out. All text is added as text, never as HTML.
 *
 * Plain JavaScript with no build step. In Node (the tests) it exports the chat
 * client without touching any page.
 */
(function (root) {
  'use strict';

  var PATHS = Object.freeze({
    start: '/api/chat/start',
    send: '/api/chat/send',
    history: '/api/chat/history',
  });
  var TOKEN_KEY = 'openrepair-frontdesk:chat-token';
  var TOKEN_RE = /^[a-f0-9]{32}$/;
  var POLL_MS = 8000;
  var WAITING_STATUSES = Object.freeze(['needs_human', 'staff']);
  var DISCLOSURE = 'Automated assistant. A person from the shop can take over.';
  // What the status line says while the assistant works, from the app's
  // progress events. Fixed words only: events never carry prices or times.
  var STEP_TEXT = Object.freeze({
    thinking: 'The assistant is replying...',
    checking: 'Checking the answer...',
    hours: 'Checking opening hours...',
    prices: 'Checking the price list...',
    times: 'Checking free times...',
    booking: 'Booking your visit...',
    status: 'Checking your repair...',
    message: 'Leaving a message for the shop...',
    staff: 'Passing you to the shop staff...',
  });

  function stepText(step) {
    if (!step || typeof step !== 'object') return STEP_TEXT.thinking;
    if (step.step === 'looking_up' && Object.prototype.hasOwnProperty.call(STEP_TEXT, step.topic)) return STEP_TEXT[step.topic];
    if (step.step === 'checking') return STEP_TEXT.checking;
    return STEP_TEXT.thinking;
  }

  function safeStorage(storage) {
    return {
      get: function () {
        try { var v = storage && storage.getItem(TOKEN_KEY); return TOKEN_RE.test(v || '') ? v : null; } catch (e) { return null; }
      },
      set: function (v) { try { if (storage) storage.setItem(TOKEN_KEY, v); } catch (e) { /* private window: chat still works */ } },
      clear: function () { try { if (storage) storage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ } },
    };
  }

  // The chat client: state and the three calls, no page access.
  // base is the origin of the shop's app. fetchFn is window.fetch or a mock.
  function createClient(opts) {
    var base = String(opts.base || '').replace(/\/+$/, '');
    var fetchFn = opts.fetch;
    var tokens = safeStorage(opts.storage);
    var state = { token: tokens.get(), status: null, messages: [], lastId: 0 };

    function merge(list) {
      var seen = {};
      state.messages.forEach(function (m) { seen[m.id] = true; });
      (list || []).forEach(function (m) {
        if (!m || typeof m.id !== 'number' || seen[m.id]) return;
        if (m.role !== 'customer' && m.role !== 'assistant' && m.role !== 'staff') return;
        seen[m.id] = true;
        state.messages.push({ id: m.id, role: m.role, text: String(m.text == null ? '' : m.text), at: m.at || '' });
        if (m.id > state.lastId) state.lastId = m.id;
      });
      state.messages.sort(function (a, b) { return a.id - b.id; });
    }

    function failed() {
      return { status: 0, ok: false, data: { error: 'Could not reach the shop. Check your connection and try again.' } };
    }

    // onStep, when given, asks the app for progress events (server-sent events)
    // and hears each one. Any answer that is not a stream is read as JSON, so an
    // older app or a refused message works the same way.
    function call(name, body, onStep) {
      var headers = { 'Content-Type': 'application/json' };
      if (onStep) headers.Accept = 'text/event-stream, application/json';
      return fetchFn(base + PATHS[name], {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
      }).then(function (res) {
        var type = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
        if (onStep && res.ok && /text\/event-stream/i.test(type)) return readStream(res, onStep);
        return res.json().catch(function () { return {}; }).then(function (data) {
          return { status: res.status, ok: res.ok, data: data || {} };
        });
      }, failed);
    }

    // Reads "event:" and "data:" lines. Steps go to onStep as they arrive; the
    // done event carries the same result as the JSON answer.
    function readStream(res, onStep) {
      var result = null;
      var buffer = '';
      var cr = false;
      function handle(block) {
        var event = 'message'; var data = '';
        block.split('\n').forEach(function (line) {
          if (line.indexOf('event:') === 0) event = line.slice(6).trim();
          else if (line.indexOf('data:') === 0) data += line.slice(5).trim();
        });
        if (!data) return;
        var value;
        try { value = JSON.parse(data); } catch (e) { return; }
        if (event === 'step') { try { onStep(value); } catch (e) { /* display only */ } }
        else if (event === 'done') result = { status: 200, ok: true, data: value || {} };
        else if (event === 'error') result = { status: 500, ok: false, data: value || {} };
      }
      // A line break may be split between two pieces as CR and LF, so a CR at
      // the very end waits for the next piece before it is read.
      function feed(text, last) {
        var raw = (cr ? '\r' : '') + text;
        cr = !last && raw.charAt(raw.length - 1) === '\r';
        if (cr) raw = raw.slice(0, -1);
        buffer += raw.replace(/\r\n?/g, '\n');
        var at;
        while ((at = buffer.indexOf('\n\n')) !== -1) { handle(buffer.slice(0, at)); buffer = buffer.slice(at + 2); }
      }
      function end() {
        if (buffer.trim()) handle(buffer);
        buffer = '';
        return result || { status: 0, ok: false, data: { error: 'The reply was cut off. Please try again.', cut: true } };
      }
      if (!res.body || typeof res.body.getReader !== 'function' || typeof TextDecoder === 'undefined') {
        return res.text().then(function (t) { feed(t, true); return end(); }, failed);
      }
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) { feed(decoder.decode(), true); return end(); }
          feed(decoder.decode(chunk.value, { stream: true }));
          return pump();
        });
      }
      return pump().catch(function () { return end(); });
    }

    function reset() {
      tokens.clear();
      state.token = null; state.status = null; state.messages = []; state.lastId = 0;
    }

    function start() {
      var body = state.token ? { token: state.token } : {};
      return call('start', body).then(function (r) {
        if (!r.ok) return { error: r.data.error || 'The chat could not start. Please try again later.' };
        state.token = r.data.token; tokens.set(r.data.token);
        state.status = r.data.status || 'open';
        merge(r.data.messages);
        return {};
      });
    }

    // Sends one message. A chat that ended or was removed starts again once.
    // onStep (optional) hears progress while the assistant works.
    // A stream that was cut off is followed by a history call, since the reply
    // may well have been made and stored.
    function send(text, onStep, retried) {
      var t = String(text == null ? '' : text).trim();
      if (!t) return Promise.resolve({ error: 'Type a message first.' });
      var go = state.token ? Promise.resolve({}) : start();
      return go.then(function (s) {
        if (s.error) return s;
        return call('send', { token: state.token, text: t }, onStep).then(function (r) {
          if ((r.status === 404 || r.status === 409) && !retried) {
            reset();
            return send(t, onStep, true);
          }
          if (r.data && r.data.cut) {
            var before = state.lastId;
            return poll().then(function () {
              var mine = null; var answered = false;
              state.messages.forEach(function (m) {
                if (m.id <= before) return;
                if (m.role === 'customer' && mine === null) mine = m.id;
                else if (mine !== null && m.id > mine && m.role !== 'customer') answered = true;
              });
              if (mine === null) return { error: r.data.error };
              return answered ? {} : { later: true };
            });
          }
          if (!r.ok) return { error: r.data.error || 'Your message was not sent. Please try again.' };
          state.status = r.data.status || state.status;
          merge(r.data.messages);
          return {};
        });
      });
    }

    // New messages since the last one we have (staff replies after a handoff).
    function poll() {
      if (!state.token) return Promise.resolve({});
      return call('history', { token: state.token, after: state.lastId }).then(function (r) {
        if (!r.ok) return { error: r.data.error || '' };
        state.status = r.data.status || state.status;
        merge(r.data.messages);
        return {};
      });
    }

    function waiting() { return WAITING_STATUSES.indexOf(state.status) !== -1; }

    return { state: state, start: start, send: send, poll: poll, waiting: waiting, reset: reset };
  }

  function validColor(v) { return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(v || '')) ? v : '#1f5fae'; }

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
    '.wrap{position:fixed;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:10px}',
    '.wrap.right{right:16px;align-items:flex-end}.wrap.left{left:16px;align-items:flex-start}',
    '.launch{background:var(--accent);color:#fff;border:0;border-radius:999px;padding:12px 20px;font-size:16px;font-weight:600;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.25)}',
    'button:focus-visible,textarea:focus-visible{outline:3px solid var(--focus);outline-offset:2px}',
    '.panel{--bg:#fff;--fg:#1b1b1b;--muted:#555;--line:#d6d6d6;--them:#f1f1f1;background:var(--bg);color:var(--fg);width:min(380px,calc(100vw - 32px));height:min(560px,calc(100vh - 100px));border:1px solid var(--line);border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.2);display:flex;flex-direction:column;overflow:hidden}',
    '.panel[hidden]{display:none}',
    '@media (prefers-color-scheme:dark){.panel{--bg:#1c1c1e;--fg:#f2f2f2;--muted:#b8b8b8;--line:#3a3a3c;--them:#2c2c2e}}',
    'header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:12px 14px;border-bottom:1px solid var(--line)}',
    'h2{margin:0;font-size:16px;line-height:1.3}',
    '.note{margin:2px 0 0;font-size:13px;color:var(--muted)}',
    '.close{background:transparent;border:0;color:var(--fg);font-size:22px;line-height:1;padding:4px 8px;cursor:pointer;border-radius:6px}',
    '.log{flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:8px;margin:0;list-style:none}',
    '.msg{max-width:85%;padding:8px 11px;border-radius:12px;font-size:15px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.msg.customer{align-self:flex-end;background:var(--accent);color:#fff}',
    '.msg.assistant,.msg.staff{align-self:flex-start;background:var(--them)}',
    '.msg.pending{opacity:.7}',
    '.who{display:block;font-size:12px;color:var(--muted);margin-bottom:2px}',
    '.msg.customer .who{color:rgba(255,255,255,.85)}',
    '.status{min-height:0;padding:0 14px;font-size:13px;color:var(--muted)}',
    '.status:not(:empty){padding:6px 14px}',
    'form{display:flex;gap:8px;padding:10px;border-top:1px solid var(--line)}',
    'textarea{flex:1;resize:none;min-height:44px;max-height:120px;padding:10px;border:1px solid var(--line);border-radius:8px;font-size:15px;background:var(--bg);color:var(--fg)}',
    '.send{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:0 16px;font-size:15px;font-weight:600;cursor:pointer;min-height:44px}',
    '.send:disabled{opacity:.6;cursor:default}',
    '.sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
    '@media (prefers-reduced-motion:no-preference){.panel{transition:opacity .15s}}',
  ].join('\n');

  function el(doc, tag, attrs, text) {
    var n = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (text != null) n.textContent = text;
    return n;
  }

  // Builds the widget on the page. script is the <script> tag that loaded it.
  function mount(win, script) {
    var doc = win.document;
    if (win.__openrepairFrontDesk) return win.__openrepairFrontDesk;
    var data = (script && script.dataset) || {};
    var base = new URL(script && script.src ? script.src : win.location.href).origin;
    var title = (data.title || 'Chat with us').slice(0, 60);
    var label = (data.label || 'Chat').slice(0, 30);
    var side = data.position === 'left' ? 'left' : 'right';
    var storage = null;
    try { storage = win.localStorage; } catch (e) { storage = null; }
    var client = createClient({ base: base, fetch: win.fetch.bind(win), storage: storage });

    var host = el(doc, 'div', { 'data-openrepair-frontdesk': '' });
    var shadow = host.attachShadow({ mode: 'open' });
    var style = el(doc, 'style', {}, CSS);
    var wrap = el(doc, 'div', { class: 'wrap ' + side });
    wrap.style.setProperty('--accent', validColor(data.color));
    wrap.style.setProperty('--focus', validColor(data.color));

    var panel = el(doc, 'section', { class: 'panel', id: 'orfd-panel', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'orfd-title', 'aria-describedby': 'orfd-note', hidden: '' });
    var header = el(doc, 'header');
    var headText = el(doc, 'div');
    headText.appendChild(el(doc, 'h2', { id: 'orfd-title' }, title));
    headText.appendChild(el(doc, 'p', { class: 'note', id: 'orfd-note' }, DISCLOSURE));
    var closeBtn = el(doc, 'button', { type: 'button', class: 'close', 'aria-label': 'Close chat' }, String.fromCharCode(215));
    header.appendChild(headText); header.appendChild(closeBtn);

    var log = el(doc, 'ol', { class: 'log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Chat messages', tabindex: '0' });
    var status = el(doc, 'p', { class: 'status', role: 'status' });
    var form = el(doc, 'form', { novalidate: '' });
    var inputLabel = el(doc, 'label', { for: 'orfd-input', class: 'sr' }, 'Your message');
    var input = el(doc, 'textarea', { id: 'orfd-input', rows: '1', maxlength: '2000', autocomplete: 'off', placeholder: 'Type your message' });
    var sendBtn = el(doc, 'button', { type: 'submit', class: 'send' }, 'Send');
    form.appendChild(inputLabel); form.appendChild(input); form.appendChild(sendBtn);
    panel.appendChild(header); panel.appendChild(log); panel.appendChild(status); panel.appendChild(form);

    var launch = el(doc, 'button', { type: 'button', class: 'launch', 'aria-expanded': 'false', 'aria-controls': 'orfd-panel' }, label);
    wrap.appendChild(panel); wrap.appendChild(launch);
    shadow.appendChild(style); shadow.appendChild(wrap);
    doc.body.appendChild(host);

    var started = false;
    var busy = false;
    var timer = null;
    var pending = null;

    function who(role) { return role === 'customer' ? 'You' : role === 'staff' ? 'Shop staff' : 'Assistant'; }

    function render() {
      while (log.firstChild) log.removeChild(log.firstChild);
      client.state.messages.forEach(function (m) {
        var li = el(doc, 'li', { class: 'msg ' + m.role });
        li.appendChild(el(doc, 'span', { class: 'who' }, who(m.role)));
        li.appendChild(doc.createTextNode(m.text));
        log.appendChild(li);
      });
      if (pending) {
        var p = el(doc, 'li', { class: 'msg customer pending' });
        p.appendChild(el(doc, 'span', { class: 'who' }, 'You'));
        p.appendChild(doc.createTextNode(pending));
        log.appendChild(p);
      }
      log.scrollTop = log.scrollHeight;
    }

    function say(text) { status.textContent = text || ''; }

    function schedule() {
      if (timer) { win.clearTimeout(timer); timer = null; }
      if (panel.hidden || !client.waiting()) return;
      timer = win.setTimeout(function () {
        timer = null;
        if (doc.visibilityState === 'hidden') { schedule(); return; }
        client.poll().then(function () { render(); schedule(); });
      }, POLL_MS);
    }

    function open() {
      panel.hidden = false;
      launch.setAttribute('aria-expanded', 'true');
      input.focus();
      if (!started) {
        started = true;
        say('Connecting...');
        client.start().then(function (r) {
          if (r.error) { started = false; say(r.error); return; }
          say(''); render(); schedule();
        });
      } else {
        client.poll().then(function () { render(); schedule(); });
      }
    }

    function close() {
      panel.hidden = true;
      launch.setAttribute('aria-expanded', 'false');
      if (timer) { win.clearTimeout(timer); timer = null; }
      launch.focus();
    }

    function submit() {
      var text = input.value.trim();
      if (!text || busy) return;
      busy = true; sendBtn.disabled = true;
      pending = text; input.value = ''; render();
      say(STEP_TEXT.thinking);
      var last = STEP_TEXT.thinking;
      // Once the assistant is looking something up, that line stays until the
      // next look up or the final check, so it is on screen long enough to read.
      client.send(text, function (step) {
        var t = stepText(step);
        if (t === STEP_TEXT.thinking && last !== STEP_TEXT.thinking) return;
        if (t !== last) { last = t; say(t); }
      }).then(function (r) {
        pending = null;
        busy = false; sendBtn.disabled = false;
        if (r.error) { input.value = text; say(r.error); }
        else if (r.later) {
          say('Your message reached the shop. The reply will show here in a moment.');
          win.setTimeout(function () { client.poll().then(function () { say(''); render(); schedule(); }); }, 4000);
        } else say(client.waiting() ? 'A person from the shop will reply here.' : '');
        render(); schedule(); input.focus();
      });
    }

    launch.addEventListener('click', function () { if (panel.hidden) open(); else close(); });
    closeBtn.addEventListener('click', close);
    panel.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    form.addEventListener('submit', function (e) { e.preventDefault(); submit(); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    });

    var api = { open: open, close: close, client: client };
    win.__openrepairFrontDesk = api;
    return api;
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { PATHS: PATHS, TOKEN_KEY: TOKEN_KEY, DISCLOSURE: DISCLOSURE, STEP_TEXT: STEP_TEXT, stepText: stepText, createClient: createClient, validColor: validColor, mount: mount };
  } else if (root && root.document) {
    var script = root.document.currentScript;
    var go = function () { mount(root, script); };
    if (root.document.body) go(); else root.document.addEventListener('DOMContentLoaded', go);
  }
})(typeof window !== 'undefined' ? window : this);
