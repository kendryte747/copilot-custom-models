const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');

const bundle = readFileSync(require.resolve('../dist/extension.js'), 'utf8');

class Text { constructor(value) { this.value = value; } }
class Data { constructor(data, mimeType) { Object.assign(this, { data, mimeType }); } }
class ToolCall { constructor(callId, name, input) { Object.assign(this, { callId, name, input }); } }
class ToolResult { constructor(callId, content) { Object.assign(this, { callId, content }); } }
class CancellationError extends Error {}
const token = { onCancellationRequested: () => ({ dispose() {} }) };

function host() {
  const commands = {};
  const state = new Map();
  const secrets = new Map();
  const messages = [];
  let receive, dispose;
  const panel = {
    revealed: 0,
    reveal() { this.revealed++; },
    onDidDispose(fn) { dispose = fn; },
    dispose() { dispose(); },
    webview: {
      asWebviewUri: path => path,
      cspSource: 'https://webview.test',
      postMessage: message => messages.push(message),
      onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
    },
  };
  let provider;
  let changes = 0;
  const vscode = {
    Uri: { joinPath: (...parts) => parts.join('/') },
    ViewColumn: { Active: -1 },
    EventEmitter: class {
      listeners = new Set();
      event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
      fire() { changes++; this.listeners.forEach(fn => fn()); }
    },
    CancellationError,
    LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
    LanguageModelTextPart: Text,
    LanguageModelToolCallPart: ToolCall,
    LanguageModelToolResultPart: ToolResult,
    LanguageModelPromptTsxPart: class {},
    LanguageModelDataPart: Data,
    commands: { registerCommand: (name, run) => commands[name] = run },
    lm: { registerLanguageModelChatProvider: (vendor, p) => {
      assert.equal(vendor, require('../package.json').contributes.languageModelChatProviders[0].vendor);
      provider = p;
    } },
    window: {
      createWebviewPanel: () => panel,
    },
  };
  const mod = {};
  compileFunction(bundle, ['module', 'require'])(mod, name => name === 'vscode' ? vscode : require(name));
  mod.exports.activate({
    globalState: { get: (name, def) => state.get(name) ?? def, update: (name, data) => state.set(name, data) },
    secrets: { get: k => secrets.get(k), store: (k, v) => secrets.set(k, v), delete: k => secrets.delete(k) },
    subscriptions: [],
  });
  const models = () => provider.provideLanguageModelChatInformation({ silent: true }, token);
  return {
    provider, models, state, secrets, changes: () => changes, panel, messages,
    action: command => receive(command),
    command: id => commands['copilotCustomModels.' + id](),
    async add(protocol, url, key = 'test-key', model = sample) {
      await provider.provideLanguageModelChatInformation({ silent: false }, token);
      await receive({ action: 'ready' });
      await receive({
        action: 'saveProvider', name: 'Sample', protocol, baseUrl: url,
        apiKey: key, allowHttp: true, model,
      });
      assert.equal(messages.at(-1).error, undefined);
      return (await models())[0];
    },
  };
}

const sample = { id: 'sample-id', contextWindow: 131072, maxOutput: 8192, tools: true };

test('the model provider runs alongside Copilot Chat in remote workspaces', () => {
  // A UI-only provider appears in the picker but misses the remote host's model cache.
  assert.deepEqual(require('../package.json').extensionKind, ['workspace']);
});

test('add command opens the in-panel form and saves only on submit', async () => {
  const h = host();
  await h.command('addProvider');
  await h.action({ action: 'ready' });
  assert.deepEqual(h.messages, [{ type: 'providers', providers: [] }, { type: 'addProvider' }]);
  assert.deepEqual(await h.models(), []);
  await h.command('manageProviders');
  assert.equal(h.panel.revealed, 1);
  await h.action({
    action: 'saveProvider', name: 'Local', protocol: 'anthropic',
    baseUrl: 'https://example.test', apiKey: 'test-key', model: sample,
  });
  const [p] = h.messages.at(-2).providers;
  assert.equal(p.name, 'Local');
  assert.equal(p.hasKey, true);
  assert.equal(p.models[0].maxOutput, 8192);
  assert.ok(!('secret' in p));
  assert.deepEqual(h.messages.at(-1), { type: 'finished' });
  h.panel.dispose();
  const before = h.messages.length;
  await h.action({ action: 'saveModel', providerId: p.id, model: { ...sample, id: 'second' } });
  assert.equal(h.messages.length, before);
});

test('edits preserve or rotate credentials without sending them back to the panel', async () => {
  const h = host();
  const model = await h.add('responses', 'https://example.test/gateway/v1/responses/');
  assert.equal(model.maxInputTokens, 122880);
  const [p] = h.messages.at(-2).providers;
  assert.equal(p.baseUrl, 'https://example.test/gateway/v1');
  const edit = { action: 'saveProvider', providerId: p.id, name: 'Renamed', protocol: p.protocol, baseUrl: p.baseUrl };
  await h.action(edit);
  assert.equal((await h.models())[0].id, model.id);
  assert.deepEqual([...h.secrets.values()], ['test-key']);
  const moved = { ...edit, baseUrl: 'https://elsewhere.test', protocol: 'anthropic' };
  await h.action(moved);
  assert.match(h.messages.at(-1).error, /new API key/);
  assert.equal(h.state.get('providers')[0].baseUrl, p.baseUrl);
  await h.action({ ...moved, apiKey: 'new-key' });
  assert.deepEqual([...h.secrets.values()], ['new-key']);
  await h.action({ ...moved, apiKey: '' });
  assert.equal(h.secrets.size, 0);
  assert.doesNotMatch(JSON.stringify(h.messages), /test-key|new-key|apiKey\./);
  assert.doesNotMatch(JSON.stringify(h.state.get('providers')), /test-key|new-key/);
});

test('invalid submissions do not persist partial data or a key', async () => {
  const h = host();
  await h.command('manageProviders');
  const input = {
    action: 'saveProvider', name: 'Sample', protocol: 'chat', baseUrl: 'https://example.test',
    apiKey: 'test-key', model: sample,
  };
  for (const bad of [
    { name: '  ' }, { protocol: 'other' }, { baseUrl: 'https://example.test/messages' },
    { baseUrl: 'http://example.test' }, { apiKey: 'bad key' }, { model: undefined },
    { model: { ...sample, maxOutput: 131072 } }, { model: { ...sample, contextWindow: -1 } },
    { model: { ...sample, imageInput: 'false' } },
  ]) {
    await h.action({ ...input, ...bad });
    assert.ok(h.messages.at(-1).error);
  }
  assert.equal(h.secrets.size, 0);
  assert.equal(h.changes(), 0);
  assert.doesNotMatch(JSON.stringify(h.messages), /test-key|bad key/);
});

test('add, edit and remove models and reject duplicate names or IDs', async () => {
  const h = host();
  await h.add('responses', 'https://example.test');
  const providerId = h.messages.at(-2).providers[0].id;
  await h.action({ action: 'saveProvider', name: 'sample', protocol: 'chat', baseUrl: 'https://example.test', model: sample });
  assert.match(h.messages.at(-1).error, /already in use/);
  const add = { action: 'saveModel', providerId, model: { ...sample, id: 'another' } };
  await h.action(add);
  await h.action(add);
  assert.match(h.messages.at(-1).error, /already registered/);
  await h.action({ ...add, modelId: 'another', model: { ...sample, id: 'edited', tools: false, imageInput: true } });
  const models = await h.models();
  assert.equal(models.length, 2);
  assert.equal(models[0].capabilities.imageInput, false);
  assert.equal(models[1].capabilities.imageInput, true);
  assert.equal(h.messages.at(-2).providers[0].models[1].imageInput, true);
  assert.equal(models[1].capabilities.toolCalling, false);
  await h.action({ action: 'removeModel', providerId, modelId: 'edited' });
  assert.equal((await h.models()).length, 1);
  await h.action({ action: 'removeProvider', providerId });
  assert.equal(h.secrets.size, 0);
  assert.deepEqual(await h.models(), []);
});

async function endpoint(t, handler) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    handler(req, res, body ? JSON.parse(body) : undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port + '/proxy/v1';
}

test('discovery works before saving and returns only model IDs and usable limits', async t => {
  const url = await endpoint(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/proxy/v1/models');
    assert.equal(req.headers.authorization, 'Bearer draft-key');
    res.end(JSON.stringify({ data: [
      { id: 'vllm', max_model_len: '32768', owner: 'private' },
      { id: 'router', context_length: 128000, top_provider: { max_completion_tokens: 4096 } },
      { id: 'basic' }, { id: 'basic' }, null, { id: '' },
      { id: 'invalid', context_window: -10, max_output_tokens: 1.5 },
    ] }));
  });
  const h = host();
  await h.command('addProvider');
  await h.action({
    action: 'fetchModels', requestId: 1, baseUrl: url + '/responses',
    protocol: 'responses', apiKey: 'draft-key', allowHttp: true,
  });
  assert.deepEqual(h.messages.at(-1), { type: 'models', requestId: 1, models: [
    { id: 'basic' }, { id: 'invalid' }, { id: 'router', contextWindow: 128000, maxOutput: 4096 },
    { id: 'vllm', contextWindow: 32768 },
  ] });
  assert.equal(h.secrets.size, 0);
  assert.equal(h.changes(), 0);
});

test('discovery uses the stored endpoint and key, and paginates Anthropic models', async t => {
  const url = await endpoint(t, (req, res) => {
    assert.equal(req.headers['x-api-key'], 'test-key');
    assert.equal(req.headers['anthropic-version'], '2023-06-01');
    if (req.url === '/proxy/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'a', max_input_tokens: 200000, max_tokens: 32000 }],
        last_id: 'a', has_more: true }));
    } else {
      assert.equal(req.url, '/proxy/v1/models?after_id=a');
      res.end(JSON.stringify({ data: [{ id: 'b', max_tokens: null }] }));
    }
  });
  const h = host();
  await h.add('anthropic', url);
  const providerId = h.messages.at(-2).providers[0].id;
  await h.action({ action: 'fetchModels', requestId: 2, providerId, baseUrl: 'https://other.invalid' });
  assert.deepEqual(h.messages.at(-1).models, [
    { id: 'a', contextWindow: 200000, maxOutput: 32000 }, { id: 'b' },
  ]);
  assert.doesNotMatch(JSON.stringify(h.messages), /test-key|apiKey\./);
  assert.equal(h.changes(), 1);
});

test('discovery failures do not block manual setup or expose server responses', async t => {
  let count = 0;
  const url = await endpoint(t, (_, res) => {
    if (++count === 1) res.writeHead(401).end('private response');
    else if (count === 2) res.end('not json');
    else res.end('{"data":[]}');
  });
  const h = host();
  await h.command('addProvider');
  const request = { action: 'fetchModels', requestId: 3, protocol: 'chat', baseUrl: url, apiKey: 'private' };
  await h.action(request);
  assert.match(h.messages.at(-1).error, /HTTP access/);
  assert.equal(count, 0);
  for (const expected of [/401/, /format/, /no models/]) {
    await h.action({ ...request, allowHttp: true });
    assert.match(h.messages.at(-1).error, expected);
    assert.deepEqual(h.messages.at(-1).models, []);
  }
  assert.doesNotMatch(JSON.stringify(h.messages), /private/);
  await h.add('chat', url);
  assert.equal((await h.models()).length, 1);
});

function stream(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const data = Buffer.from(chunks.map(c => 'data: ' + JSON.stringify(c) + '\r\n\r\n').join(''));
  const split = data.indexOf(Buffer.from('\u4f60')) + 1;
  res.write(data.subarray(0, split));
  setImmediate(() => res.end(data.subarray(split)));
}

const schema = { type: 'object', properties: { x: { type: 'number' } } };
const tools = [{ name: 'lookup', description: 'Find x', inputSchema: schema }];
const history = [
  { role: 3, content: [new Text('Instructions')] },
  { role: 1, content: [new Text('Question')] },
  { role: 2, content: [new ToolCall('old', 'lookup', { x: 0 })] },
  { role: 1, content: [new ToolResult('old', [new Text('result')])] },
];
const item = { type: 'function_call', call_id: 'call', name: 'lookup', arguments: '{"x":1}' };

const cases = [
  {
    protocol: 'chat', path: '/chat/completions',
    chunks: [
      { choices: [{ delta: { content: '\u4f60' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call', function: { name: 'lookup', arguments: '{"x":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] },
    ],
    check(headers, body) {
      assert.equal(headers.authorization, 'Bearer test-key');
      assert.equal(body.messages[0].role, 'system');
      assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"x":0}');
      assert.deepEqual(body.messages[3], { role: 'tool', tool_call_id: 'old', content: 'result' });
      assert.deepEqual(body.tools[0].function.parameters, schema);
      assert.equal(body.tool_choice, 'required');
      assert.equal(body.max_tokens, 8192);
    },
  },
  {
    protocol: 'responses', path: '/responses',
    chunks: [
      { type: 'response.output_text.delta', delta: '\u4f60' },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"x":1}' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { output: [item] } },
    ],
    check(headers, body) {
      assert.equal(headers.authorization, 'Bearer test-key');
      assert.equal(body.store, false);
      assert.equal(body.input[2].call_id, 'old');
      assert.deepEqual(body.input[3], { type: 'function_call_output', call_id: 'old', output: 'result' });
      assert.deepEqual(body.tools[0].parameters, schema);
      assert.equal(body.tool_choice, 'required');
      assert.equal(body.max_output_tokens, 8192);
    },
  },
  {
    protocol: 'anthropic', path: '/messages',
    chunks: [
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '\u4f60' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'lookup', id: 'call', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"x":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } },
      { type: 'message_stop' },
    ],
    check(headers, body) {
      assert.equal(headers['x-api-key'], 'test-key');
      assert.equal(headers['anthropic-version'], '2023-06-01');
      assert.equal(headers.authorization, undefined);
      assert.equal(body.system, 'Instructions');
      assert.deepEqual(body.messages[1].content[0], { type: 'tool_use', id: 'old', name: 'lookup', input: { x: 0 } });
      assert.deepEqual(body.messages[2].content[0], { type: 'tool_result', tool_use_id: 'old', content: 'result' });
      assert.deepEqual(body.tools[0].input_schema, schema);
      assert.deepEqual(body.tool_choice, { type: 'any' });
      assert.equal(body.max_tokens, 8192);
    },
  },
];

for (const { protocol, path, chunks, check } of cases) {
  test(protocol + ': sends tool history and streams text and one complete call', async t => {
    const url = await endpoint(t, (req, res, body) => {
      assert.equal(req.url, '/proxy/v1' + path);
      assert.equal(body.model, 'sample-id');
      assert.equal(body.stream, true);
      check(req.headers, body);
      stream(res, chunks);
    });
    const h = host();
    const model = await h.add(protocol, url + path);
    const parts = [];
    await h.provider.provideLanguageModelChatResponse(model, history, { toolMode: 2, tools },
      { report: part => parts.push(part) }, token);
    assert.deepEqual(parts, [new Text('\u4f60'), new ToolCall('call', 'lookup', { x: 1 })]);
  });
}

const png = new Data(new Uint8Array(readFileSync(require.resolve('../icon.png'))), 'image/png');
const pngData = Buffer.from(png.data).toString('base64');
const pngUrl = 'data:image/png;base64,' + pngData;
const jpeg = new Data(Uint8Array.of(255, 216, 255, 217), 'image/jpeg');
const jpegUrl = 'data:image/jpeg;base64,/9j/2Q==';

for (const { protocol, chunks } of cases) {
  test(protocol + ': preserves mixed attachments, image-only prompts and tool images', async t => {
    let body;
    const url = await endpoint(t, (_, res, request) => {
      body = request;
      stream(res, chunks);
    });
    const h = host();
    const model = await h.add(protocol, url, '', { ...sample, imageInput: true });
    assert.equal(model.capabilities.imageInput, true);
    const messages = [
      { role: 1, content: [new Text('Compare'), png, new Data(Buffer.from('with'), 'text/plain'), jpeg] },
      { role: 2, content: [new Text('OK')] },
      { role: 1, content: [png] },
      { role: 2, content: [new ToolCall('a', 'lookup', {}), new ToolCall('b', 'lookup', {})] },
      { role: 1, content: [new ToolResult('a', [new Text('Result: '), jpeg])] },
      { role: 1, content: [new ToolResult('b', [png])] },
    ];
    await h.provider.provideLanguageModelChatResponse(model, messages, { tools }, { report() {} }, token);
    const text = value => ({ type: protocol === 'responses' ? 'input_text' : 'text', text: value });
    const image = url => {
      if (protocol === 'responses') return { type: 'input_image', image_url: url, detail: 'auto' };
      if (protocol === 'chat') return { type: 'image_url', image_url: { url } };
      return { type: 'image', source: { type: 'base64', media_type: url === pngUrl ? 'image/png' : 'image/jpeg',
        data: url === pngUrl ? pngData : '/9j/2Q==' } };
    };
    const sent = body.input ?? body.messages;
    assert.deepEqual(sent[0].content, [text('Compare'), image(pngUrl), text('with'), image(jpegUrl)]);
    assert.deepEqual(sent[2], { role: 'user', content: [image(pngUrl)] });
    if (protocol === 'responses') {
      assert.deepEqual(sent.slice(5), [
        { type: 'function_call_output', call_id: 'a', output: [text('Result: '), image(jpegUrl)] },
        { type: 'function_call_output', call_id: 'b', output: [image(pngUrl)] },
      ]);
    } else if (protocol === 'chat') {
      assert.deepEqual(sent.slice(4), [
        { role: 'tool', tool_call_id: 'a', content: 'Result: [Image 1 follows]' },
        { role: 'tool', tool_call_id: 'b', content: '[Image 2 follows]' },
        { role: 'user', content: [image(jpegUrl), image(pngUrl)] },
      ]);
    } else {
      assert.deepEqual(sent[4], { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'a', content: [text('Result: '), image(jpegUrl)] },
        { type: 'tool_result', tool_use_id: 'b', content: [image(pngUrl)] },
      ] });
    }
  });
}

test('image input is opt-in and invalid images fail before sending a request', async t => {
  const url = await endpoint(t, () => assert.fail('Unexpected request'));
  const h = host();
  const model = await h.add('responses', url);
  const [provider] = h.state.get('providers');
  delete provider.models[0].imageInput; // Existing settings from before image support.
  assert.equal((await h.models())[0].capabilities.imageInput, false);
  const send = part => h.provider.provideLanguageModelChatResponse(model,
    [{ role: 1, content: [part] }], {}, { report: assert.fail }, token);
  await assert.rejects(send(png), /Image input is disabled/);
  await assert.rejects(send(new ToolResult('a', [png])), /Image input is disabled/);
  await h.action({ action: 'saveModel', providerId: provider.id, modelId: sample.id,
    model: { ...sample, imageInput: true } });
  await assert.rejects(send(new Data(png.data, 'image/svg+xml')), /Unsupported image format/);
  await assert.rejects(send(new Data(new Uint8Array(), 'image/png')), /empty image/);
});

test('image token estimates include tool images without counting the base64 payload', async () => {
  const h = host();
  const model = await h.add('responses', 'https://example.test', '', { ...sample, imageInput: true });
  const count = content => h.provider.provideTokenCount(model, { role: 1, content }, token);
  const baseline = await count([new ToolResult('id', [])]);
  assert.equal(await count([png, new ToolResult('id', [jpeg])]), baseline + 2048);
});

test('truncated streams never publish tool calls', async t => {
  const url = await endpoint(t, (_, res) => stream(res, cases[1].chunks.slice(1, -1)));
  const h = host();
  const model = await h.add('responses', url);
  await assert.rejects(h.provider.provideLanguageModelChatResponse(model, history, { tools },
    { report: assert.fail }, token), /ended unexpectedly/);
});

test('cancellation after the first streamed chunk stops an open request', { timeout: 5000 }, async t => {
  const url = await endpoint(t, (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"first"}\n\n');
  });
  const h = host();
  const model = await h.add('responses', url, '');
  let cancel;
  await assert.rejects(h.provider.provideLanguageModelChatResponse(model, history, {},
    { report: () => cancel() }, { onCancellationRequested: fn => { cancel = fn; return { dispose() {} }; } }),
  CancellationError);
});

test('authentication errors do not expose server content', async t => {
  const url = await endpoint(t, (_, res) => res.writeHead(401).end('test-key'));
  const h = host();
  const model = await h.add('responses', url);
  await assert.rejects(h.provider.provideLanguageModelChatResponse(model, history, {}, { report: assert.fail }, token),
    error => error.message.includes('401') && !error.message.includes('test-key'));
});
