import * as vscode from 'vscode';
import { effortDescriptions, effortLabels, Model, Protocol, protocols, thinkingEfforts } from './config';
import { ProviderGroups, vendor } from './groups';
import { ProvidersPanel } from './panel';
import { Registry } from './registry';
import { estimateTokens } from './request';
import { send } from './stream';

// VS Code exposes these optional picker fields at runtime, but not in the 1.110 typings.
type ChatOptions = vscode.ProvideLanguageModelChatResponseOptions & {
  readonly modelConfiguration?: { readonly reasoningEffort?: unknown };
};

function effortSchema(protocol: Protocol, model: Model) {
  const levels = model.supportedEfforts ?? thinkingEfforts(protocol);
  if (!levels.length) return undefined;
  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        title: 'Effort Level',
        group: 'navigation',
        enum: ['default', ...levels],
        enumItemLabels: ['Auto', ...levels.map(level => level === 'xhigh' ? 'X-High' : effortLabels[level])],
        enumDescriptions: [effortDescriptions.default, ...levels.map(level => effortDescriptions[level])],
        default: model.thinkingEffort ?? 'default',
      },
    },
  };
}

function requestModel(protocol: Protocol, model: Model, options: ChatOptions): Model {
  const choice = options.modelConfiguration?.reasoningEffort;
  if (choice === 'default') return { ...model, thinkingEffort: undefined };
  const levels = model.supportedEfforts ?? thinkingEfforts(protocol);
  const thinkingEffort = levels.find(level => level === choice);
  return thinkingEffort ? { ...model, thinkingEffort } : model;
}

export function activate(context: vscode.ExtensionContext) {
  const registry = new Registry(context);
  const panel = new ProvidersPanel(context.extensionUri, registry);
  const groups = new ProviderGroups(registry);
  const modelsChanged = new vscode.EventEmitter<void>();
  const provider: vscode.LanguageModelChatProvider = {
    onDidChangeLanguageModelChatInformation: modelsChanged.event,

    async provideLanguageModelChatInformation(options) {
      if (!options.silent) panel.show(true);
      return groups.resolve(options).flatMap(p => p.models.map(model => ({
        id: p.id + ':' + model.id,
        name: model.id,
        family: model.id,
        version: '1',
        detail: p.name,
        tooltip: p.name + ' / ' + protocols[p.protocol].label,
        maxInputTokens: model.contextWindow - model.maxOutput,
        maxOutputTokens: model.maxOutput,
        configurationSchema: effortSchema(p.protocol, model),
        capabilities: { toolCalling: model.tools, imageInput: model.imageInput === true },
      })));
    },

    async provideLanguageModelChatResponse(info, messages, options, progress, token) {
      const provider = registry.providers.find(p => info.id.startsWith(p.id + ':'));
      const model = provider?.models.find(m => info.id === provider.id + ':' + m.id);
      if (!provider || !model) throw new Error('Model removed. Select another model in Chat.');
      const selected = requestModel(provider.protocol, model, options);
      await send(provider, await registry.key(provider), selected, messages, options, progress, token);
    },

    async provideTokenCount(_info, input) {
      return estimateTokens(input);
    },
  };
  const refresh = () => groups.sync().then(() => modelsChanged.fire());
  context.subscriptions.push(
    panel,
    modelsChanged,
    registry.onChange(refresh),
    vscode.commands.registerCommand('copilotCustomModels.addProvider', () => panel.show(true)),
    vscode.commands.registerCommand('copilotCustomModels.manageProviders', () => panel.show()),
    vscode.lm.registerLanguageModelChatProvider(vendor, provider),
  );
  if (registry.providers.length) void refresh();
}
