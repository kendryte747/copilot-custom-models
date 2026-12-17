export const protocols = {
  chat: { label: 'OpenAI Chat Completions', path: '/chat/completions', base: 'https://api.openai.com/v1' },
  responses: { label: 'OpenAI Responses', path: '/responses', base: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic Messages', path: '/messages', base: 'https://api.anthropic.com/v1' },
};
export type Protocol = keyof typeof protocols;

export interface Model {
  id: string;
  contextWindow: number;
  maxOutput: number;
  tools: boolean;
  imageInput?: boolean;
}

export interface Provider {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  secret?: string;
  models: Model[];
}

export function normalizeBase(input: string, protocol: Protocol): string {
  const url = URL.parse(input.trim());
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || /[?#]/.test(input)) {
    throw new Error('Enter an HTTP(S) URL without credentials, query parameters or fragments.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const suffix = Object.values(protocols).find(p => path.endsWith(p.path))?.path;
  if (suffix && suffix !== protocols[protocol].path) {
    throw new Error('This endpoint does not match the selected protocol.');
  }
  const base = suffix ? path.slice(0, -suffix.length) : path || '/v1';
  return url.origin + base;
}

export type ProviderView = Omit<Provider, 'secret'> & { hasKey: boolean };
export type DiscoveredModel = Pick<Model, 'id'> & Partial<Pick<Model, 'contextWindow' | 'maxOutput'>>;
export type Connection = { protocol: Protocol; baseUrl: string; apiKey?: string; allowHttp: boolean };
export type FetchModels = { action: 'fetchModels'; requestId: number } & (Connection | { providerId: string });

export type Action =
  | (Connection & { action: 'saveProvider'; providerId?: string; name: string; model?: Model })
  | { action: 'saveModel'; providerId: string; modelId?: string; model: Model }
  | { action: 'removeProvider'; providerId: string }
  | { action: 'test' | 'removeModel'; providerId: string; modelId: string };

export type PanelMessage =
  | { type: 'providers'; providers: ProviderView[] }
  | { type: 'models'; requestId: number; models: DiscoveredModel[]; error?: string }
  | { type: 'addProvider' }
  | { type: 'finished'; error?: string; cancelled?: boolean };
