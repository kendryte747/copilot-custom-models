import * as vscode from 'vscode';
import { protocols } from './config';
import { ProvidersPanel } from './panel';
import { Registry } from './registry';
import { estimateTokens } from './request';
import { send } from './stream';

export function activate(context: vscode.ExtensionContext) {
  const registry = new Registry(context);
  const panel = new ProvidersPanel(context.extensionUri, registry);
  const provider: vscode.LanguageModelChatProvider = {
    onDidChangeLanguageModelChatInformation: registry.onChange,

    async provideLanguageModelChatInformation(options) {
      if (!options.silent) panel.show(true);
      return registry.providers.flatMap(p => p.models.map(model => ({
        id: p.id + ':' + model.id,
        name: model.id,
        family: model.id,
        version: '1',
        detail: p.name,
        tooltip: p.name + ' / ' + protocols[p.protocol].label,
        maxInputTokens: model.contextWindow - model.maxOutput,
        maxOutputTokens: model.maxOutput,
        capabilities: { toolCalling: model.tools, imageInput: model.imageInput === true },
      })));
    },

    async provideLanguageModelChatResponse(info, messages, options, progress, token) {
      const provider = registry.providers.find(p => info.id.startsWith(p.id + ':'));
      const model = provider?.models.find(m => info.id === provider.id + ':' + m.id);
      if (!provider || !model) throw new Error('Model removed. Select another model in Chat.');
      await send(provider, await registry.key(provider), model, messages, options, progress, token);
    },

    async provideTokenCount(_info, input) {
      return estimateTokens(input);
    },
  };
  context.subscriptions.push(
    panel,
    vscode.commands.registerCommand('copilotCustomModels.addProvider', () => panel.show(true)),
    vscode.commands.registerCommand('copilotCustomModels.manageProviders', () => panel.show()),
    vscode.lm.registerLanguageModelChatProvider('copilot-custom-models', provider),
  );
}
