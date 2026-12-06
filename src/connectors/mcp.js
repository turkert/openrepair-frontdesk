'use strict';
// A small MCP client for the Streamable HTTP transport: enough to call the
// tools of one MCP server the shop set up itself (today its OpenRepairPOS).
// No dependency: one JSON-RPC request per POST, answered as JSON or as a short
// event stream. Works the same on Node.js and Cloudflare Workers.
//
// Only the address the shop typed in Settings is ever called. Nothing here
// reads environment variables, and nothing about the shop's customers is sent
// except what a tool call needs.

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT = Object.freeze({ name: 'openrepair-frontdesk', version: '0.1.0' });
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_BODY = 1024 * 1024;

class McpError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = 'McpError';
    this.kind = kind || 'error';
  }
}

// The JSON-RPC answer with this id, from a JSON body or an event stream.
function readAnswer(text, contentType, id) {
  const found = [];
  if (/text\/event-stream/i.test(contentType || '')) {
    for (const block of String(text).split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { found.push(JSON.parse(data)); } catch (e) { /* not JSON, skip */ }
    }
  } else {
    let body;
    try { body = JSON.parse(text); } catch (e) { throw new McpError('The server did not answer with JSON.', 'protocol'); }
    found.push(...(Array.isArray(body) ? body : [body]));
  }
  const answer = found.find((m) => m && m.id === id);
  if (!answer) throw new McpError('The server sent no answer to the request.', 'protocol');
  if (answer.error) {
    const err = new McpError(String(answer.error.message || 'The server refused the request.').slice(0, 300), 'rpc');
    err.code = answer.error.code;
    throw err;
  }
  return answer.result;
}

// url: the full MCP endpoint (https://shop.example.com/mcp). apiKey goes in
// the Authorization header, never in the address, so it stays out of logs.
function createMcpClient({ url, apiKey, fetch: fetchFn, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!/^https?:\/\/[^\s]+$/i.test(String(url || ''))) throw new McpError('The MCP address must start with https://.', 'config');
  const doFetch = fetchFn || globalThis.fetch;
  let nextId = 1;
  let version = null;

  async function post(message) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
    if (version) headers['MCP-Protocol-Version'] = version;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    let res;
    let text;
    try {
      res = await doFetch(url, { method: 'POST', headers, body: JSON.stringify(message), signal: ctrl ? ctrl.signal : undefined });
      text = await res.text();
    } catch (e) {
      throw new McpError(ctrl && ctrl.signal.aborted ? 'The server did not answer in time.' : 'The server could not be reached.', 'network');
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.status === 401 || res.status === 403) throw new McpError('The server did not accept the API key.', 'auth');
    if (text.length > MAX_BODY) throw new McpError('The server answer was too large.', 'protocol');
    return { res, text };
  }

  async function request(method, params) {
    const id = nextId++;
    const { res, text } = await post({ jsonrpc: '2.0', id, method, params: params || {} });
    if (!res.ok && !text) throw new McpError('The server answered with status ' + res.status + '.', 'http');
    return readAnswer(text, res.headers.get('content-type'), id);
  }

  async function initialize() {
    if (version) return;
    const r = await request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT });
    version = (r && typeof r.protocolVersion === 'string' && r.protocolVersion) || PROTOCOL_VERSION;
    // A notification has no answer; a stateless server may reply 202 or 200.
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  // Calls one tool and returns its data: structuredContent when the server
  // sends it (arrays arrive as { results }), else the first text part as JSON.
  async function callTool(name, args) {
    await initialize();
    const r = await request('tools/call', { name, arguments: args || {} });
    const firstText = r && Array.isArray(r.content) ? (r.content.find((c) => c && c.type === 'text') || {}).text : undefined;
    if (r && r.isError) throw new McpError(String(firstText || 'The tool failed.').slice(0, 300), 'tool');
    if (r && r.structuredContent !== undefined) {
      const sc = r.structuredContent;
      return sc && typeof sc === 'object' && !Array.isArray(sc) && Object.keys(sc).length === 1 && Array.isArray(sc.results) ? sc.results : sc;
    }
    if (firstText == null) return null;
    try { return JSON.parse(firstText); } catch (e) { return firstText; }
  }

  return Object.freeze({ initialize, callTool });
}

module.exports = Object.freeze({ PROTOCOL_VERSION, McpError, createMcpClient, readAnswer });
