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

function host({ groups = [], providers = [], readOnly = false } = {}) {
  const commands = {};
  const state = new Map([['providers', providers]]);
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
  const added = [];
  const list = configuration => provider.provideLanguageModelChatInformation({ silent: true, configuration }, token);
  async function enumerate() {
    const result = await list();
    for (const { name, vendor, settings, ...configuration } of groups) {
      if (vendor === 'copilot-custom-models') result.push(...await list(configuration));
    }
    return result;
  }
  const vscode = {
    Uri: { joinPath: (...parts) => parts.join('/') },
    ViewColumn: { Active: -1 },
    EventEmitter: class {
      listeners = new Set();
      event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
      fire() { this.listeners.forEach(fn => fn()); }
    },
    CancellationError,
    LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
    LanguageModelChatMessage: { User: text => ({ role: 1, content: [new Text(text)] }) },
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
    LanguageModelTextPart: Text,
    LanguageModelToolCallPart: ToolCall,
    LanguageModelToolResultPart: ToolResult,
    LanguageModelPromptTsxPart: class {},
    LanguageModelDataPart: Data,
    commands: {
      registerCommand: (name, run) => commands[name] = run,
      async executeCommand(command, group) {
        added.push({ command, group });
        if (readOnly || groups.some(g => g.name === group.name && g.vendor === group.vendor)) throw new Error('Cannot add group');
        groups.push(group);
      },
    },
    lm: {
      registerLanguageModelChatProvider: (vendor, p) => {
        assert.equal(vendor, require('../package.json').contributes.languageModelChatProviders[0].vendor);
        provider = p;
        p.onDidChangeLanguageModelChatInformation(() => changes++);
      },
      selectChatModels: enumerate,
    },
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
  const models = async () => {
    // Let the extension complete its queued profile updates before the picker refresh.
    await new Promise(resolve => setImmediate(resolve));
    return enumerate();
  };
  return {
    provider, models, list, added, state, secrets, changes: () => changes, panel, messages,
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

test('saved providers get one named group each, including on upgrade and reload', async () => {
  const vendor = 'copilot-custom-models';
  const providers = ['Kendryte', 'Second'].map((name, i) => ({
    id: 'p' + i, name, protocol: 'responses', baseUrl: 'https://example.test', models: [sample],
  }));
  const groups = [{ vendor, name: 'Custom Models', settings: {} }];
  const h = host({ groups, providers });
  const models = await h.models();
  assert.deepEqual(models.map(m => m.id), ['p0:sample-id', 'p1:sample-id']);
  assert.deepEqual(h.added, providers.map(({ name }) => ({
    command: 'lm.addLanguageModelsProviderGroup', group: { vendor, name, providerName: name },
  })));
  assert.deepEqual(await h.list(), []);
  assert.deepEqual(await h.list({}), []);
  assert.deepEqual(await h.list({ providerName: 'Kendryte' }), [models[0]]);
  assert.deepEqual(await h.list({ providerName: 'Second' }), [models[1]]);
  const reload = host({ groups, providers });
  assert.deepEqual(await reload.models(), models);
  assert.equal(reload.added.length, 0);
});

test('provider groups follow rename, removal and name reuse without exposing keys or endpoints', async () => {
  const h = host();
  const baseUrl = 'https://example.test';
  const model = await h.add('chat', baseUrl);
  const providerId = h.state.get('providers')[0].id;
  const edit = { action: 'saveProvider', providerId, protocol: 'chat', baseUrl };
  await h.action({ ...edit, name: 'New name' });
  assert.equal((await h.models())[0].id, model.id);
  assert.deepEqual(await h.list({ providerName: 'Sample' }), []);
  await h.action({ action: 'saveModel', providerId, model: { ...sample, id: 'another' } });
  assert.equal((await h.models()).length, 2);
  assert.equal((await h.list({ providerName: 'New name' })).length, 2);
  await h.action({ action: 'removeProvider', providerId });
  assert.deepEqual(await h.models(), []);
  assert.deepEqual(await h.list({ providerName: 'New name' }), []);
  await h.add('chat', baseUrl);
  assert.equal((await h.models()).length, 1);
  assert.equal(h.added.length, 2);
  assert.doesNotMatch(JSON.stringify(h.added), /example.test|test-key|apiKey\./);
});

test('a read-only profile falls back only for providers without a group', async () => {
  const providers = ['A', 'B'].map(name => ({ id: name, name, protocol: 'chat', models: [sample] }));
  const groups = [{ vendor: 'copilot-custom-models', name: 'A', providerName: 'A' }];
  const h = host({ groups, providers, readOnly: true });
  assert.equal((await h.models()).length, 2);
  assert.deepEqual((await h.list()).map(m => m.detail), ['B']);
  assert.deepEqual((await h.list({ providerName: 'A' })).map(m => m.detail), ['A']);
});

test('identical model IDs in different groups use their own endpoints and keys', async t => {
  const requests = [];
  const server = label => endpoint(t, (req, res, body) => {
    requests.push([label, req.headers.authorization, body.model]);
    stream(res, [{ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }]);
  });
  const h = host();
  await h.add('chat', await server('first'), 'first-key');
  await h.action({
    action: 'saveProvider', name: 'Second', protocol: 'chat', baseUrl: await server('second'),
    apiKey: 'second-key', allowHttp: true, model: sample,
  });
  assert.equal((await h.models()).length, 2);
  for (const providerName of ['Second', 'Sample']) {
    const [model] = await h.list({ providerName });
    await h.provider.provideLanguageModelChatResponse(model, [{ role: 1, content: [new Text('Test')] }],
      { toolMode: 1 }, { report() {} }, token);
  }
  assert.deepEqual(requests, [['second', 'Bearer second-key', sample.id], ['first', 'Bearer first-key', sample.id]]);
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
    { model: { ...sample, thinkingEffort: 'unknown' } }, { model: { ...sample, thinkingEffort: 1 } },
    { model: { ...sample, supportedEfforts: 'high' } },
    { model: { ...sample, supportedEfforts: ['low', 'low'] } },
    { model: { ...sample, supportedEfforts: ['low'], thinkingEffort: 'medium' } },
    { protocol: 'anthropic', model: { ...sample, supportedEfforts: ['none'] } },
    { protocol: 'anthropic', model: { ...sample, thinkingEffort: 'minimal' } },
  ]) {
    await h.action({ ...input, ...bad });
    assert.ok(h.messages.at(-1).error);
  }
  assert.equal(h.secrets.size, 0);
  assert.equal(h.changes(), 0);
  assert.doesNotMatch(JSON.stringify(h.messages), /test-key|bad key/);
});

test('the Chat picker reflects saved levels per model and forgets them after an endpoint change', async () => {
  const h = host();
  const baseUrl = 'https://example.test';
  const model = await h.add('responses', baseUrl, '', { ...sample, supportedEfforts: [] });
  assert.equal(model.configurationSchema, undefined);
  const providerId = h.messages.at(-2).providers[0].id;
  const edit = { action: 'saveProvider', name: 'Sample', providerId, baseUrl, protocol: 'responses' };
  await h.action({ ...edit, efforts: [{ id: sample.id, thinkingEffort: 'high', supportedEfforts: ['low', 'high', 'xhigh'] }] });
  await h.action({ action: 'saveModel', providerId, model: { ...sample, id: 'another', supportedEfforts: ['low'] } });
  const [first, second] = await h.models();
  assert.equal(first.id, model.id);
  assert.deepEqual(first.configurationSchema.properties.reasoningEffort, {
    type: 'string', title: 'Effort Level', group: 'navigation',
    enum: ['default', 'low', 'high', 'xhigh'],
    enumItemLabels: ['Auto', 'Low', 'High', 'X-High'], default: 'high',
    enumDescriptions: ['Use the provider default', 'Favor speed over depth',
      'More reasoning for complex tasks', 'Deeper reasoning for harder problems'],
  });
  assert.deepEqual(second.configurationSchema.properties.reasoningEffort.enum, ['default', 'low']);
  assert.equal(second.configurationSchema.properties.reasoningEffort.default, 'default');
  await h.action({ ...edit, protocol: 'anthropic', baseUrl: 'https://new.test' });
  assert.deepEqual((await h.models())[0].configurationSchema.properties.reasoningEffort.enum,
    ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('the Chat picker shortens crowded effort rows without changing their values or defaults', async () => {
  const h = host();
  const model = await h.add('responses', 'https://example.test', '', { ...sample, thinkingEffort: 'high' });
  const full = model.configurationSchema.properties.reasoningEffort;
  assert.deepEqual(full.enum, ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(full.enumItemLabels, ['Auto', 'Off', 'Min', 'L', 'M', 'H', 'XH', 'Max']);
  assert.equal(full.default, 'high');
  assert.match(full.enumDescriptions[1], /^None:/);
  assert.match(full.enumDescriptions[5], /^High:/);
  assert.match(full.enumDescriptions[6], /^Extra high:/);

  const supportedEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  await h.action({ action: 'saveModel', providerId: h.messages.at(-2).providers[0].id, modelId: sample.id,
    model: { ...sample, supportedEfforts } });
  const subset = (await h.models())[0].configurationSchema.properties.reasoningEffort;
  assert.deepEqual(subset.enum, ['default', ...supportedEfforts]);
  assert.deepEqual(subset.enumItemLabels, ['Auto', 'Min', 'Low', 'Med', 'High', 'XH']);
  assert.equal(subset.default, 'default');
  assert.match(subset.enumDescriptions[3], /^Medium:/);
});

test('changing protocols checks the thinking effort of every saved model', async () => {
  const h = host();
  const baseUrl = 'https://example.test';
  await h.add('responses', baseUrl, '', { ...sample, thinkingEffort: 'high' });
  const providerId = h.messages.at(-2).providers[0].id;
  const model = { ...sample, id: 'another', thinkingEffort: 'none' };
  await h.action({ action: 'saveModel', providerId, model });
  const edit = { action: 'saveProvider', name: 'Sample', providerId, protocol: 'anthropic', baseUrl };
  await h.action(edit);
  assert.match(h.messages.at(-1).error, /thinking effort.*another/);
  assert.equal(h.state.get('providers')[0].protocol, 'responses');
  await h.action({ action: 'saveModel', providerId, modelId: model.id, model: { ...model, thinkingEffort: 'low' } });
  await h.action(edit);
  assert.equal(h.messages.at(-1).error, undefined);
  const [provider] = h.messages.at(-2).providers;
  assert.equal(provider.protocol, 'anthropic');
  assert.deepEqual(provider.models.map(m => m.thinkingEffort), ['high', 'low']);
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

test('effort discovery uses Anthropic metadata without generating a completion', async t => {
  const info = { id: 'sample-id', capabilities: { effort: {
    supported: true, low: { supported: true }, high: { supported: true }, max: { supported: false },
  } } };
  const baseUrl = await endpoint(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.headers['x-api-key'], 'test-key');
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [info] } : info));
  });
  const h = host();
  await h.add('anthropic', baseUrl);
  const providerId = h.messages.at(-2).providers[0].id;
  await h.action({ action: 'fetchModels', requestId: 1, providerId });
  assert.deepEqual(h.messages.at(-1).models[0].efforts, ['low', 'high']);
  await h.action({ action: 'probeEfforts', requestId: 2, providerId, modelId: sample.id, baseUrl: 'https://other.invalid' });
  assert.deepEqual(h.messages.at(-1), { type: 'efforts', requestId: 2, levels: ['low', 'high'] });
  await h.action({ action: 'saveProvider', name: 'Sample', providerId, protocol: 'anthropic', baseUrl,
    efforts: [{ id: sample.id, thinkingEffort: 'high' }] });
  assert.equal(h.messages.at(-2).providers[0].models[0].thinkingEffort, 'high');
  assert.doesNotMatch(JSON.stringify(h.messages), /test-key|apiKey\./);
});

test('effort checks distinguish default-only models from bad requests and transient failures', async t => {
  let count = 0;
  const baseUrl = await endpoint(t, (_req, res, body) => {
    count++;
    if (body.model === 'limited') res.writeHead(429).end('private response');
    else if (body.model === 'invalid' || body.reasoning_effort) res.writeHead(400).end('private response');
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"choices":[{}]}');
  });
  const h = host();
  await h.command('addProvider');
  const command = { action: 'probeEfforts', requestId: 1, protocol: 'chat', baseUrl, apiKey: 'draft-key', modelId: 'limited' };
  await h.action(command);
  assert.match(h.messages.at(-1).error, /HTTP access/);
  assert.equal(count, 0);
  await h.action({ ...command, allowHttp: true });
  assert.match(h.messages.at(-1).error, /429/);
  assert.equal(count, 1);
  await h.action({ ...command, allowHttp: true, modelId: 'invalid' });
  assert.ok(h.messages.at(-1).error);
  await h.action({ ...command, allowHttp: true, modelId: 'default' });
  assert.deepEqual(h.messages.at(-1), { type: 'efforts', requestId: 1, levels: [] });
  assert.doesNotMatch(JSON.stringify(h.messages), /private response|draft-key/);
});

test('cancelling an effort check stops further requests and suppresses stale results', async t => {
  const started = Promise.withResolvers();
  const baseUrl = await endpoint(t, () => started.resolve());
  const h = host();
  await h.command('addProvider');
  const pending = h.action({ action: 'probeEfforts', requestId: 1, protocol: 'chat', baseUrl,
    modelId: sample.id, allowHttp: true });
  await started.promise;
  await h.action({ action: 'cancelLookup' });
  await pending;
  assert.deepEqual(h.messages, []);
});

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
    effort: 'none', effortFields: { reasoning_effort: 'none' },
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
    effort: 'xhigh', effortFields: { reasoning: { effort: 'xhigh' } },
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
    effort: 'max', effortFields: { output_config: { effort: 'max' } },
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

for (const { protocol, path, chunks, check, effort, effortFields } of cases) {
  test(protocol + ': Copilot effort overrides do not change the saved model', async t => {
    const bodies = [];
    const url = await endpoint(t, (_req, res, body) => {
      bodies.push(body);
      stream(res, chunks);
    });
    const h = host();
    const info = await h.add(protocol, url, 'test-key', {
      ...sample, thinkingEffort: 'low', supportedEfforts: ['low', effort],
    });
    const send = modelConfiguration => h.provider.provideLanguageModelChatResponse(info, history,
      { tools, toolMode: 2, modelConfiguration }, { report() {} }, token);
    await send({ reasoningEffort: effort });
    await send({ reasoningEffort: 'default' });
    await send({ reasoningEffort: 'medium' });
    await send();
    const [selected, reset, stale, saved] = bodies;
    assert.deepEqual(selected, { ...reset, ...effortFields });
    for (const key of ['reasoning_effort', 'reasoning', 'output_config']) assert.ok(!(key in reset));
    assert.deepEqual(stale, saved);
    assert.equal(saved.reasoning_effort ?? saved.reasoning?.effort ?? saved.output_config?.effort, 'low');
    assert.equal(h.changes(), 1);
  });

  test(protocol + ': checks the levels accepted for a draft model', async t => {
    const levels = ['low', 'high', 'xhigh'];
    const checked = [];
    const baseUrl = await endpoint(t, (req, res, body) => {
      if (req.method === 'GET') return res.writeHead(404).end();
      assert.equal(req.url, '/proxy/v1' + path);
      assert.equal(body.model, sample.id);
      assert.equal(body.stream, true);
      assert.equal(body.max_tokens ?? body.max_output_tokens, 16);
      assert.equal(req.headers[protocol === 'anthropic' ? 'x-api-key' : 'authorization'],
        protocol === 'anthropic' ? 'draft-key' : 'Bearer draft-key');
      const level = protocol === 'chat' ? body.reasoning_effort
        : protocol === 'responses' ? body.reasoning.effort : body.output_config.effort;
      checked.push(level);
      if (!levels.includes(level)) return res.writeHead(422).end('unsupported level');
      stream(res, [protocol === 'responses' ? { type: 'response.created' }
        : protocol === 'anthropic' ? { type: 'message_start' } : { choices: [{ delta: {} }] }]);
    });
    const h = host();
    await h.command('addProvider');
    await h.action({ action: 'probeEfforts', requestId: 4, protocol, baseUrl, apiKey: 'draft-key',
      modelId: sample.id, allowHttp: true });
    assert.deepEqual(h.messages.at(-1), { type: 'efforts', requestId: 4, levels });
    assert.equal(checked.length, protocol === 'anthropic' ? 5 : 7);
    assert.equal(h.changes(), 0);
    assert.equal(h.secrets.size, 0);
  });

  test(protocol + ': sends the selected thinking effort and omits it after reset', async t => {
    const bodies = [];
    const url = await endpoint(t, (_req, res, body) => {
      bodies.push(body);
      stream(res, chunks);
    });
    const h = host();
    const model = await h.add(protocol, url, 'test-key', { ...sample, thinkingEffort: effort });
    const [provider] = h.messages.at(-2).providers;
    assert.equal(provider.models[0].thinkingEffort, effort);
    const send = () => h.provider.provideLanguageModelChatResponse(model, history, { toolMode: 2, tools },
      { report() {} }, token);
    await send();
    await h.action({ action: 'saveModel', providerId: provider.id, modelId: sample.id, model: sample });
    assert.equal(h.messages.at(-1).error, undefined);
    await send();
    const [configured, reset] = bodies;
    for (const key of ['reasoning_effort', 'reasoning', 'output_config']) assert.ok(!(key in reset));
    assert.deepEqual(configured, { ...reset, ...effortFields });
  });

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
