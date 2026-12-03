'use strict';
// The AI provider connectors. See docs/CONNECTORS.md, "ai_provider".
//
// Each connector turns the agent's message format into one provider's API and
// back. The agent speaks one format only:
//   chat({ system, messages, tools }) -> { text, toolCalls: [{ id, name, arguments }], usage: { input, output } }
//   messages: { role: 'user' | 'assistant', content, toolCalls? } and
//             { role: 'tool', tool_call_id, name, content }
//
// Three connectors ship with the app:
//   workers_ai         the Workers AI binding in the shop's own Cloudflare account (default)
//   openai_compatible  any API that speaks the chat completions format (OpenAI, Groq,
//                      OpenRouter, Mistral, a local model behind a tunnel, and so on)
//   anthropic          the Anthropic Messages API
//
// The shop picks one in Settings and pays that provider directly. Requests go
// only from the shop's own Worker to the provider the shop chose. Nothing is
// sent to the OpenRepair project. Keys are never put in errors or logs.

const MAX_OUTPUT_TOKENS = 600;
const TIMEOUT_MS = 30000;
const ANTHROPIC_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';

const str = (v) => (v == null ? '' : String(v));

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  if (typeof a === 'string' && a.trim()) {
    try {
      const v = JSON.parse(a);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (e) {
      return {};
    }
  }
  return {};
}

// ---------- chat completions format (Workers AI and OpenAI compatible) ----------

function toOpenAITools(tools) {
  return (tools || []).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

function toOpenAIMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: 'system', content: str(system) });
  for (const m of messages || []) {
    if (m.role === 'user') out.push({ role: 'user', content: str(m.content) });
    else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: str(m.content) };
      if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({ id: str(c.id), type: 'function', function: { name: str(c.name), arguments: JSON.stringify(c.arguments || {}) } }));
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: str(m.tool_call_id), name: str(m.name), content: str(m.content) });
    }
  }
  return out;
}

// Reads both answer shapes Workers AI uses (the chat completions shape of newer
// models, and the older { response, tool_calls } shape), and the same for any
// OpenAI compatible API.
function readOpenAIResult(json) {
  const j = json && typeof json === 'object' ? json : {};
  const body = j.result && typeof j.result === 'object' && !j.choices ? j.result : j;
  let text = '';
  let calls = [];
  const choice = Array.isArray(body.choices) ? body.choices[0] : null;
  if (choice && choice.message) {
    text = str(choice.message.content);
    calls = choice.message.tool_calls || [];
  } else {
    text = typeof body.response === 'string' ? body.response : '';
    calls = body.tool_calls || [];
  }
  const toolCalls = (Array.isArray(calls) ? calls : []).map((c, i) => {
    const fn = c && c.function ? c.function : c || {};
    return { id: str(c && c.id) || 'call_' + i, name: str(fn.name), arguments: parseArgs(fn.arguments) };
  }).filter((c) => c.name);
  const u = body.usage || {};
  return { text, toolCalls, usage: { input: Number(u.prompt_tokens) || 0, output: Number(u.completion_tokens) || 0 } };
}

// ---------- Anthropic Messages format ----------

function toAnthropic(messages) {
  const out = [];
  const push = (role, block) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages || []) {
    if (m.role === 'user') push('user', { type: 'text', text: str(m.content) || ' ' });
    else if (m.role === 'assistant') {
      if (str(m.content)) push('assistant', { type: 'text', text: str(m.content) });
      for (const c of m.toolCalls || []) push('assistant', { type: 'tool_use', id: str(c.id), name: str(c.name), input: c.arguments || {} });
    } else if (m.role === 'tool') {
      push('user', { type: 'tool_result', tool_use_id: str(m.tool_call_id), content: str(m.content) });
    }
  }
  // The API wants the first message from the user.
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

function readAnthropicResult(json) {
  const blocks = json && Array.isArray(json.content) ? json.content : [];
  const text = blocks.filter((b) => b && b.type === 'text').map((b) => str(b.text)).join('');
  const toolCalls = blocks.filter((b) => b && b.type === 'tool_use' && b.name)
    .map((b, i) => ({ id: str(b.id) || 'call_' + i, name: str(b.name), arguments: parseArgs(b.input) }));
  const u = (json && json.usage) || {};
  return { text, toolCalls, usage: { input: Number(u.input_tokens) || 0, output: Number(u.output_tokens) || 0 } };
}

// ---------- HTTP ----------

function cleanError(message, secret) {
  let m = str(message).replace(/\s+/g, ' ').slice(0, 200);
  if (secret) m = m.split(secret).join('[key]');
  return m;
}

async function postJson(fetchFn, url, headers, body, secret) {
  const init = { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') init.signal = AbortSignal.timeout(TIMEOUT_MS);
  let res;
  try {
    res = await fetchFn(url, init);
  } catch (e) {
    throw new Error('AI provider could not be reached: ' + cleanError(e && e.message, secret));
  }
  let json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  if (!res.ok) {
    const detail = json && json.error ? (typeof json.error === 'string' ? json.error : json.error.message) : '';
    throw new Error('AI provider answered ' + res.status + (detail ? ': ' + cleanError(detail, secret) : ''));
  }
  if (!json) throw new Error('AI provider sent an answer that is not JSON');
  return json;
}

// ---------- the connectors ----------

function workersAi({ ai, model }) {
  if (!ai || typeof ai.run !== 'function') throw new Error('The Workers AI binding (AI) is missing from this deployment.');
  if (!model) throw new Error('Choose a Workers AI model in Settings.');
  return Object.freeze({
    name: 'workers_ai',
    async chat({ system, messages, tools }) {
      const input = { messages: toOpenAIMessages(system, messages), max_tokens: MAX_OUTPUT_TOKENS };
      if (tools && tools.length) input.tools = toOpenAITools(tools);
      let r;
      try {
        r = await ai.run(model, input);
      } catch (e) {
        throw new Error('Workers AI error: ' + cleanError(e && e.message));
      }
      return readOpenAIResult(r);
    },
  });
}

function openaiCompatible({ baseUrl, apiKey, model, fetch: fetchFn }) {
  if (!/^https:\/\//i.test(str(baseUrl))) throw new Error('Set the API address (it must start with https://) in Settings.');
  if (!model) throw new Error('Choose a model in Settings.');
  const doFetch = fetchFn || globalThis.fetch;
  const url = str(baseUrl).replace(/\/+$/, '') + '/chat/completions';
  return Object.freeze({
    name: 'openai_compatible',
    async chat({ system, messages, tools }) {
      const body = { model, messages: toOpenAIMessages(system, messages), max_tokens: MAX_OUTPUT_TOKENS };
      if (tools && tools.length) body.tools = toOpenAITools(tools);
      const headers = apiKey ? { authorization: 'Bearer ' + apiKey } : {};
      return readOpenAIResult(await postJson(doFetch, url, headers, body, apiKey));
    },
  });
}

function anthropic({ baseUrl, apiKey, model, fetch: fetchFn }) {
  if (!apiKey) throw new Error('Set the Anthropic API key in Settings.');
  if (!model) throw new Error('Choose a model in Settings.');
  const base = str(baseUrl) || ANTHROPIC_URL;
  if (!/^https:\/\//i.test(base)) throw new Error('The API address must start with https://');
  const doFetch = fetchFn || globalThis.fetch;
  const url = base.replace(/\/+$/, '') + '/v1/messages';
  return Object.freeze({
    name: 'anthropic',
    async chat({ system, messages, tools }) {
      const body = { model, max_tokens: MAX_OUTPUT_TOKENS, messages: toAnthropic(messages) };
      if (system) body.system = str(system);
      if (tools && tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      const headers = { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION };
      return readAnthropicResult(await postJson(doFetch, url, headers, body, apiKey));
    },
  });
}

const BUILDERS = Object.freeze({ workers_ai: workersAi, openai_compatible: openaiCompatible, anthropic });

// Picks the connector from the shop's settings. Returns null when the chosen
// provider is not fully set up yet; the app then gives its safe reply and
// passes chats to staff. Settings are read on every call, so a change in
// Settings applies to the next message without a restart.
function providerFor(settings, { ai, fetch: fetchFn } = {}) {
  const s = settings || {};
  const build = BUILDERS[s.ai_provider];
  if (!build) return null;
  const model = str(s.ai_model).trim();
  // A Workers AI model name means the shop has not picked a model for another provider yet.
  if (s.ai_provider !== 'workers_ai' && model.startsWith('@cf/')) return null;
  try {
    return build({ ai, model, baseUrl: str(s.ai_base_url).trim(), apiKey: str(s.ai_api_key), fetch: fetchFn });
  } catch (e) {
    return null;
  }
}

module.exports = Object.freeze({
  MAX_OUTPUT_TOKENS, PROVIDERS: Object.freeze(Object.keys(BUILDERS)),
  toOpenAITools, toOpenAIMessages, readOpenAIResult, toAnthropic, readAnthropicResult,
  workersAi, openaiCompatible, anthropic, providerFor,
});
