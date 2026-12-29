import * as vscode from 'vscode';
import type { Provider } from './config';
import type { Registry } from './registry';

export const vendor = 'copilot-custom-models';

// The host passes the group's configuration, but not its display name.
type GroupOptions = vscode.PrepareLanguageModelChatModelOptions & {
  readonly configuration?: { readonly providerName?: unknown };
};

export class ProviderGroups {
  private readonly known = new Set<string>();
  private readonly fallback = new Set<string>();
  private pending = Promise.resolve();

  constructor(private readonly registry: Registry) {}

  resolve({ configuration }: GroupOptions): Provider[] {
    const providers = this.registry.providers;
    if (!configuration) return providers.filter(p => this.fallback.has(p.name));
    const name = configuration.providerName;
    if (typeof name !== 'string') return [];
    this.known.add(name);
    this.fallback.delete(name);
    return providers.filter(p => p.name === name);
  }

  sync(): Promise<void> {
    // Profile writes must be serialized even when multiple providers change together.
    this.pending = this.pending.then(() => this.syncMissing());
    return this.pending;
  }

  private async syncMissing() {
    const names = this.registry.providers.map(p => p.name).filter(name => !this.known.has(name));
    if (!names.length) return;
    // selectChatModels invokes resolve for the groups in the active VS Code profile.
    await this.enumerate();
    if (names.every(name => this.known.has(name))) return;
    for (const name of names) {
      if (this.known.has(name)) continue;
      try {
        await vscode.commands.executeCommand('lm.addLanguageModelsProviderGroup', {
          vendor, name, providerName: name,
        });
      } catch {
        // A concurrent window may have created the same group.
      }
    }
    // A successful command alone does not guarantee this host passes group configuration.
    await this.enumerate();
    for (const name of names) {
      if (!this.known.has(name)) this.fallback.add(name);
    }
  }

  private async enumerate() {
    try {
      await vscode.lm.selectChatModels({ vendor });
    } catch {
      // Unresolved providers remain available under the extension's vendor heading.
    }
  }
}
