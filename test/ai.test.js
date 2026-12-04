'use strict';
// The AI provider connectors with a mocked fetch and a mocked Workers AI
// binding. See src/connectors/ai.js. No network, no real model, no real key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ai = require('../src/connectors/ai.js');
const reg = require('../src/connectors/registry.js');
const agent = require('../src/agent.js');
const settings = require('../src/settings.js');
const store = require('../src/store.js');
const pl = require('../src/pricelist.js');
const { createDb } = require('../src/db.js');
const { nodeDriver } = require('../src/drivers/node.js');

const NOW = '2026-11-23T07:00:00.000Z';
const KEY = 'sk-test-not-a-real-key-123';

// A conversation in the agent's own format, with one tool round.
const MESSAGES = [
  { role: 'user', content: 'How much for a Galaxy S23 screen?' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'quote_repair', arguments: { device: 'Galaxy S23', repair: 'screen' } }] },
  { role: 'tool', tool_call_id: 'c1', name: 'quote_repair', content: '{"outcome":"found"}' },
];
const TOOLS = agent.TOOLS.slice(0, 2);

// A fetch that records requests and answers from a script.
function mockFetch(answers) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => { if (a.json === undefined) throw new Error('bad json'); return a.json; } };
  };
  fn.calls = calls;
  return fn;
}

test('every connector meets the ai_provider contract and none is a supplier', () => {
  const r = reg.createRegistry();
  r.register('ai_provider', 'workers_ai', ai.workersAi({ ai: { run() {} }, model: '@cf/x' }));
  r.register('ai_provider', 'openai_compatible', ai.openaiCompatible({ baseUrl: 'https://api.example.com/v1', model: 'm', fetch: mockFetch([]) }));
  r.register('ai_provider', 'anthropic', ai.anthropic({ apiKey: KEY, model: 'm', fetch: mockFetch([]) }));
  assert.equal(r.list('ai_provider').length, 3);
  const src = fs.readFileSync(path.join(__dirname, '../src/connectors/ai.js'), 'utf8');
  assert.doesNotMatch(src, /parts4cells|supplier|order_url|process\.env/i);
});

test('the providers offered in Settings are exactly the connectors that exist', () => {
  for (const p of ai.PROVIDERS) assert.doesNotThrow(() => settings.updateSettings(createDb(nodeDriver(':memory:')).migrate(), { ai_provider: p }));
  assert.throws(() => settings.updateSettings(createDb(nodeDriver(':memory:')).migrate(), { ai_provider: 'other' }));
  assert.deepEqual([...ai.PROVIDERS].sort(), ['anthropic', 'openai_compatible', 'workers_ai']);
});

test('chat completions messages: system first, tool calls with JSON arguments, tool results by id', () => {
  const m = ai.toOpenAIMessages('Be brief.', MESSAGES);
  assert.deepEqual(m[0], { role: 'system', content: 'Be brief.' });
  assert.deepEqual(m[1], { role: 'user', content: 'How much for a Galaxy S23 screen?' });
  assert.equal(m[2].tool_calls[0].id, 'c1');
  assert.equal(m[2].tool_calls[0].type, 'function');
  assert.equal(typeof m[2].tool_calls[0].function.arguments, 'string');
  assert.deepEqual(JSON.parse(m[2].tool_calls[0].function.arguments), { device: 'Galaxy S23', repair: 'screen' });
  assert.deepEqual(m[3], { role: 'tool', tool_call_id: 'c1', name: 'quote_repair', content: '{"outcome":"found"}' });
  // A plain assistant reply carries no empty tool_calls list.
  assert.equal('tool_calls' in ai.toOpenAIMessages('', [{ role: 'assistant', content: 'Hi' }])[0], false);
  const t = ai.toOpenAITools(TOOLS);
  assert.equal(t[0].type, 'function');
  assert.equal(t[1].function.name, 'quote_repair');
  assert.deepEqual(t[1].function.parameters, TOOLS[1].parameters);
});

test('both Workers AI answer shapes and the chat completions shape are read', () => {
  const a = ai.readOpenAIResult({ choices: [{ message: { content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'get_hours', arguments: '{}' } }] } }], usage: { prompt_tokens: 120, completion_tokens: 9 } });
  assert.deepEqual(a, { text: '', toolCalls: [{ id: 'x', name: 'get_hours', arguments: {} }], usage: { input: 120, output: 9 } });
  const b = ai.readOpenAIResult({ response: 'We open at 9.', tool_calls: [{ name: 'quote_repair', arguments: { device: 'S23', repair: 'screen' } }] });
  assert.equal(b.text, 'We open at 9.');
  assert.deepEqual(b.toolCalls, [{ id: 'call_0', name: 'quote_repair', arguments: { device: 'S23', repair: 'screen' } }]);
  // Bad arguments become an empty object; a call without a name is dropped.
  const c = ai.readOpenAIResult({ choices: [{ message: { content: 'ok', tool_calls: [{ function: { name: 'x', arguments: 'not json' } }, { function: { arguments: '{}' } }] } }] });
  assert.deepEqual(c.toolCalls, [{ id: 'call_0', name: 'x', arguments: {} }]);
  assert.deepEqual(ai.readOpenAIResult(null), { text: '', toolCalls: [], usage: { input: 0, output: 0 } });
});

test('Workers AI: the binding is called with the model, messages, tools and an output cap', async () => {
  const seen = [];
  const binding = { async run(model, input) { seen.push({ model, input }); return { response: 'Hello.', usage: { prompt_tokens: 5, completion_tokens: 2 } }; } };
  const p = ai.workersAi({ ai: binding, model: '@cf/zai-org/glm-4.7-flash' });
  const r = await p.chat({ system: 'S', messages: MESSAGES, tools: TOOLS });
  assert.equal(seen[0].model, '@cf/zai-org/glm-4.7-flash');
  assert.equal(seen[0].input.max_tokens, ai.MAX_OUTPUT_TOKENS);
  assert.equal(seen[0].input.messages.length, 4);
  assert.equal(seen[0].input.tools.length, 2);
  assert.deepEqual(r, { text: 'Hello.', toolCalls: [], usage: { input: 5, output: 2 } });
  const failing = ai.workersAi({ ai: { async run() { throw new Error('quota'); } }, model: '@cf/x' });
  await assert.rejects(failing.chat({ system: '', messages: [], tools: [] }), /Workers AI error: quota/);
  assert.throws(() => ai.workersAi({ ai: null, model: '@cf/x' }), /binding/);
});

test('OpenAI compatible: one POST to the chosen address with the key, never anywhere else', async () => {
  const f = mockFetch([{ status: 200, json: { choices: [{ message: { content: 'Done.' } }], usage: { prompt_tokens: 50, completion_tokens: 3 } } }]);
  const p = ai.openaiCompatible({ baseUrl: 'https://api.example.com/v1/', apiKey: KEY, model: 'small-model', fetch: f });
  const r = await p.chat({ system: 'S', messages: MESSAGES, tools: TOOLS });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer ' + KEY);
  assert.equal(f.calls[0].body.model, 'small-model');
  assert.equal(f.calls[0].body.tools.length, 2);
  assert.equal(f.calls[0].body.max_tokens, ai.MAX_OUTPUT_TOKENS);
  assert.deepEqual(r, { text: 'Done.', toolCalls: [], usage: { input: 50, output: 3 } });
  // No key is fine for a local model; then no authorization header is sent.
  const g = mockFetch([{ status: 200, json: { choices: [{ message: { content: 'x' } }] } }]);
  await ai.openaiCompatible({ baseUrl: 'https://local.example', model: 'm', fetch: g }).chat({ system: '', messages: [], tools: [] });
  assert.equal('authorization' in g.calls[0].init.headers, false);
  assert.throws(() => ai.openaiCompatible({ baseUrl: 'http://plain.example', model: 'm' }), /https/);
});

test('errors say what went wrong without the key', async () => {
  const f = mockFetch([{ status: 401, json: { error: { message: 'Incorrect API key provided: ' + KEY } } }]);
  const p = ai.openaiCompatible({ baseUrl: 'https://api.example.com/v1', apiKey: KEY, model: 'm', fetch: f });
  await assert.rejects(p.chat({ system: '', messages: [], tools: [] }), (e) => {
    assert.match(e.message, /answered 401: Incorrect API key provided: \[key\]/);
    assert.equal(e.message.includes(KEY), false);
    return true;
  });
  const down = ai.openaiCompatible({ baseUrl: 'https://api.example.com', apiKey: KEY, model: 'm', fetch: mockFetch([new Error('getaddrinfo failed for ' + KEY)]) });
  await assert.rejects(down.chat({ system: '', messages: [], tools: [] }), (e) => !e.message.includes(KEY) && /could not be reached/.test(e.message));
  const notJson = ai.openaiCompatible({ baseUrl: 'https://api.example.com', model: 'm', fetch: mockFetch([{ status: 200 }]) });
  await assert.rejects(notJson.chat({ system: '', messages: [], tools: [] }), /not JSON/);
});

test('Anthropic: system apart, tool calls as tool_use, tool results as one user turn', async () => {
  const two = [
    { role: 'assistant', content: 'Hi, I am an automated assistant.' },
    { role: 'user', content: 'Price and hours?' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'quote_repair', arguments: { device: 'S23', repair: 'screen' } }, { id: 'b', name: 'get_hours', arguments: {} }] },
    { role: 'tool', tool_call_id: 'a', name: 'quote_repair', content: '{}' },
    { role: 'tool', tool_call_id: 'b', name: 'get_hours', content: '{}' },
  ];
  const m = ai.toAnthropic(two);
  assert.equal(m[0].role, 'user'); // the opening assistant line is dropped, the API wants a user first
  assert.deepEqual(m[1].content.map((c) => c.type), ['tool_use', 'tool_use']);
  assert.deepEqual(m[2].content.map((c) => [c.type, c.tool_use_id]), [['tool_result', 'a'], ['tool_result', 'b']]);
  const f = mockFetch([{ status: 200, json: { content: [{ type: 'text', text: 'Let me check. ' }, { type: 'tool_use', id: 't1', name: 'get_hours', input: {} }], usage: { input_tokens: 300, output_tokens: 20 } } }]);
  const p = ai.anthropic({ apiKey: KEY, model: 'a-model', fetch: f });
  const r = await p.chat({ system: 'S', messages: MESSAGES, tools: TOOLS });
  assert.equal(f.calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(f.calls[0].init.headers['x-api-key'], KEY);
  assert.equal(f.calls[0].init.headers['anthropic-version'], '2023-06-01');
  assert.equal(f.calls[0].body.system, 'S');
  assert.equal(f.calls[0].body.max_tokens, ai.MAX_OUTPUT_TOKENS);
  assert.equal(f.calls[0].body.model, 'a-model');
  assert.deepEqual(f.calls[0].body.tools[1].input_schema, TOOLS[1].parameters);
  assert.deepEqual(r, { text: 'Let me check. ', toolCalls: [{ id: 't1', name: 'get_hours', arguments: {} }], usage: { input: 300, output: 20 } });
  assert.throws(() => ai.anthropic({ model: 'm' }), /key/);
});

test('providerFor picks the connector from Settings, or none when it is not set up', () => {
  const binding = { run() {} };
  const d = settings.defaults();
  assert.equal(d.ai_provider, 'workers_ai');
  assert.equal(ai.providerFor(d, { ai: binding }).name, 'workers_ai');
  assert.equal(ai.providerFor(d, {}), null); // no binding
  assert.equal(ai.providerFor({ ...d, ai_provider: 'openai_compatible' }, {}), null); // no address, and a Workers AI model name
  assert.equal(ai.providerFor({ ...d, ai_provider: 'openai_compatible', ai_base_url: 'https://api.example.com/v1' }, {}), null);
  assert.equal(ai.providerFor({ ...d, ai_provider: 'openai_compatible', ai_base_url: 'https://api.example.com/v1', ai_model: 'm' }, {}).name, 'openai_compatible');
  assert.equal(ai.providerFor({ ...d, ai_provider: 'anthropic', ai_model: 'm' }, {}), null); // no key
  assert.equal(ai.providerFor({ ...d, ai_provider: 'anthropic', ai_model: 'm', ai_api_key: KEY }, {}).name, 'anthropic');
  assert.equal(ai.providerFor({ ...d, ai_provider: 'parts' }, { ai: binding }), null);
  assert.equal(ai.providerFor(null, { ai: binding }), null);
});

test('end to end: a quote through the OpenAI compatible connector passes the guard', async () => {
  const db = createDb(nodeDriver(':memory:')).migrate();
  settings.updateSettings(db, { shop_name: 'Fix It Corner', disclosure: settings.DEFAULT_DISCLOSURE, timezone: 'Europe/Istanbul', ai_provider: 'openai_compatible', ai_base_url: 'https://api.example.com/v1', ai_model: 'm', ai_api_key: KEY });
  store.saveHours(db, [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' })));
  const rows = pl.parsePriceList('device,repair,price,minutes\nGalaxy S23,screen,189,90\n').rows;
  store.savePriceList(db, pl.previewUpload([], rows, 'replace').result, 'owner', NOW);
  const f = mockFetch([
    { status: 200, json: { choices: [{ message: { content: '', tool_calls: [{ id: 'q1', type: 'function', function: { name: 'quote_repair', arguments: '{"device":"galaxy s23","repair":"screen"}' } }] } }] } },
    { status: 200, json: { choices: [{ message: { content: 'A Galaxy S23 screen is $189.00 and takes 90 minutes.' } }] } },
  ]);
  const provider = ai.providerFor(settings.getSettings(db), { fetch: f });
  const id = agent.startChat(db, { channel: 'chat', channel_ref: 'v1' }, NOW).conversation.id;
  const r = await agent.handleMessage(db, provider, { conversation_id: id, text: 'How much is a Galaxy S23 screen?', now: NOW });
  assert.equal(r.reply, 'A Galaxy S23 screen is $189.00 and takes 90 minutes.');
  assert.equal(f.calls.length, 2);
  // The second request carries the tool call and its result, and no supplier or part.
  const second = f.calls[1].body.messages;
  const toolMsg = second.find((m) => m.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'q1');
  assert.match(toolMsg.content, /189/);
  assert.doesNotMatch(JSON.stringify(f.calls.map((c) => c.body)), /parts4cells|supplier|order_url/i);
  // A made-up price from the model is still stopped by the guard.
  const g = mockFetch([{ status: 200, json: { choices: [{ message: { content: 'That is $99.' } }] } }]);
  const r2 = await agent.handleMessage(db, ai.providerFor(settings.getSettings(db), { fetch: g }), { conversation_id: id, text: 'And the back glass?', now: NOW });
  assert.doesNotMatch(r2.reply, /99/);
});
