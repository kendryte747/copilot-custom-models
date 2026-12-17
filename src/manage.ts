import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { Action, Connection, FetchModels, Model, normalizeBase, protocols, Provider } from './config';
import { discoverModels } from './discovery';
import { Registry } from './registry';
import { send } from './stream';

function validateModel(input?: Model, existing: Model[] = [], previousId?: string): Model {
  if (!input || typeof input.id !== 'string' || !input.id.trim()) throw new Error('Enter a model ID.');
  const id = input.id.trim();
  if (existing.some(model => model.id !== previousId && model.id === id)) {
    throw new Error('That model ID is already registered for this provider.');
  }
  const { contextWindow, maxOutput, tools, imageInput = false } = input;
  if (!Number.isInteger(contextWindow) || contextWindow < 2 || contextWindow > 2147483647) {
    throw new Error('Context window must be a whole number between 2 and 2,147,483,647.');
  }
  if (!Number.isInteger(maxOutput) || maxOutput < 1 || maxOutput >= contextWindow) {
    throw new Error('Maximum output must be positive and smaller than the context window.');
  }
  if (typeof tools !== 'boolean') throw new Error('Invalid tool setting.');
  if (typeof imageInput !== 'boolean') throw new Error('Invalid image input setting.');
  return { id, contextWindow, maxOutput, tools, imageInput };
}

function validateConnection(data: Connection, current?: Provider) {
  const protocol = data.protocol;
  if (typeof protocol !== 'string' || !Object.hasOwn(protocols, protocol)) throw new Error('Invalid protocol.');
  const baseUrl = normalizeBase(data.baseUrl, protocol);
  const endpointChanged = baseUrl !== current?.baseUrl || protocol !== current.protocol;
  if (endpointChanged && baseUrl.startsWith('http:') && data.allowHttp !== true) {
    throw new Error('Confirm unencrypted HTTP access first.');
  }
  // An omitted key preserves the existing secret. Only an explicit empty value removes it.
  let key = data.apiKey;
  if (key !== undefined && (typeof key !== 'string' || (key && !/^(?:Bearer +)?[!-~]+$/i.test(key)))) {
    throw new Error('Enter a key without spaces or control characters.');
  }
  if (endpointChanged && !current?.secret && key === undefined) key = '';
  return { protocol, baseUrl, key };
}

export async function fetchModels(registry: Registry, request: FetchModels, signal: AbortSignal) {
  // Never combine a saved credential with a URL supplied by the webview.
  if ('providerId' in request) {
    const provider = registry.providers.find(p => p.id === request.providerId);
    if (!provider) throw new Error('This provider no longer exists.');
    return discoverModels(provider, await registry.key(provider), signal);
  }
  const connection = validateConnection(request);
  return discoverModels(connection, connection.key, signal);
}

async function saveProvider(registry: Registry, data: Extract<Action, { action: 'saveProvider' }>, current?: Provider) {
  const name = data.name?.trim();
  if (!name) throw new Error('Enter a provider name.');
  if (registry.providers.some(p => p.id !== current?.id && p.name.toLowerCase() === name.toLowerCase())) {
    throw new Error('That provider name is already in use.');
  }
  const { protocol, baseUrl, key } = validateConnection(data, current);
  await registry.save({
    id: current?.id ?? randomUUID(), name, protocol, baseUrl,
    models: current?.models ?? [validateModel(data.model)],
  }, key);
}

async function testConnection(registry: Registry, provider: Provider, model: Model) {
  const key = await registry.key(provider);
  await vscode.window.withProgress({
    title: 'Testing ' + model.id,
    location: vscode.ProgressLocation.Notification,
    cancellable: true,
  }, async (_, token) => {
    await send(provider, key, { ...model, maxOutput: Math.min(256, model.maxOutput) },
      [vscode.LanguageModelChatMessage.User('Reply with OK.')],
      { toolMode: vscode.LanguageModelChatToolMode.Auto }, { report() {} }, token);
  });
}

export async function configure(registry: Registry, command: Action) {
  const provider = registry.providers.find(p => p.id === command.providerId);
  if (command.providerId !== undefined && !provider) throw new Error('This provider no longer exists.');
  if (command.action === 'saveProvider') return saveProvider(registry, command, provider);
  if (!provider) throw new Error('Select a provider.');
  if (command.action === 'removeProvider') return registry.remove(provider);

  const model = provider.models.find(m => m.id === command.modelId);
  if (command.modelId !== undefined && !model) throw new Error('This model no longer exists.');
  if (command.action === 'saveModel') {
    const next = validateModel(command.model, provider.models, command.modelId);
    const models = model ? provider.models.map(m => m === model ? next : m) : [...provider.models, next];
    return registry.save({ ...provider, models });
  }
  if (!model) throw new Error('Select a model.');
  if (command.action === 'test') return testConnection(registry, provider, model);
  if (command.action === 'removeModel') {
    if (provider.models.length === 1) throw new Error('Remove the provider to delete its last model.');
    return registry.save({ ...provider, models: provider.models.filter(m => m !== model) });
  }
  throw new Error('Unknown provider action.');
}
