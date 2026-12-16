import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { Provider } from './config';

export class Registry {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onChange = this.changed.event;

  constructor(private readonly context: vscode.ExtensionContext) {
    context.subscriptions.push(this.changed);
  }

  get providers(): Provider[] {
    return this.context.globalState.get<Provider[]>('providers', []);
  }

  async key(provider: Provider): Promise<string | undefined> {
    if (!provider.secret) return undefined;
    const key = await this.context.secrets.get(provider.secret);
    if (!key) throw new Error('API key missing. Update it in Custom Models: Manage Providers.');
    return key;
  }

  async save(provider: Provider, key?: string): Promise<void> {
    const previous = this.providers.find(p => p.id === provider.id);
    if (previous && (previous.baseUrl !== provider.baseUrl || previous.protocol !== provider.protocol)
        && key === undefined) {
      throw new Error('Changing the endpoint requires a new API key or explicit anonymous access.');
    }
    // Rotate the secret reference only once the new key is stored.
    const secret = key === undefined ? previous?.secret : key ? 'apiKey.' + randomUUID() : undefined;
    if (key && secret) await this.context.secrets.store(secret, key);
    const next = { ...provider, secret };
    const providers = previous
      ? this.providers.map(p => p.id === next.id ? next : p)
      : [...this.providers, next];
    try {
      await this.context.globalState.update('providers', providers);
    } catch (error) {
      if (secret && secret !== previous?.secret) await this.context.secrets.delete(secret);
      throw error;
    }
    this.changed.fire();
    if (previous?.secret && previous.secret !== secret) await this.context.secrets.delete(previous.secret);
  }

  async remove(provider: Provider): Promise<void> {
    await this.context.globalState.update('providers', this.providers.filter(p => p.id !== provider.id));
    this.changed.fire();
    if (provider.secret) await this.context.secrets.delete(provider.secret);
  }
}
