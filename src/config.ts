export const protocols = {
  chat: { label: 'OpenAI Chat Completions', path: '/chat/completions', base: 'https://api.openai.com/v1' },
  responses: { label: 'OpenAI Responses', path: '/responses', base: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic Messages', path: '/messages', base: 'https://api.anthropic.com/v1' },
};
export type Protocol = keyof typeof protocols;

export const effortLabels = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max',
};
export type ThinkingEffort = keyof typeof effortLabels;

export const effortDescriptions: Record<ThinkingEffort | 'default', string> = {
  default: 'Use the provider default',
  none: 'No reasoning',
  minimal: 'Minimal reasoning for quick replies',
  low: 'Favor speed over depth',
  medium: 'Balance speed and depth',
  high: 'More reasoning for complex tasks',
  xhigh: 'Deeper reasoning for harder problems',
  max: 'Use the highest reasoning budget',
};

export function thinkingEfforts(protocol: Protocol): ThinkingEffort[] {
  const shared: ThinkingEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  return protocol === 'anthropic' ? shared : ['none', 'minimal', ...shared];
}

export interface Model {
  id: string;
  contextWindow: number;
  maxOutput: number;
  thinkingEffort?: ThinkingEffort;
  supportedEfforts?: ThinkingEffort[];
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
export type DiscoveredModel = Pick<Model, 'id'> & Partial<Pick<Model, 'contextWindow' | 'maxOutput'>> & {
  efforts?: ThinkingEffort[];
};
export type Connection = { protocol: Protocol; baseUrl: string; apiKey?: string; allowHttp: boolean };
export type LookupTarget = Connection | { providerId: string };
export type Lookup = { requestId: number } & LookupTarget & (
  | { action: 'fetchModels' }
  | { action: 'probeEfforts'; modelId: string }
);

export type Action =
  | (Connection & { action: 'saveProvider'; providerId?: string; name: string; model?: Model;
      efforts?: Pick<Model, 'id' | 'thinkingEffort' | 'supportedEfforts'>[] })
  | { action: 'saveModel'; providerId: string; modelId?: string; model: Model }
  | { action: 'removeProvider'; providerId: string }
  | { action: 'test' | 'removeModel'; providerId: string; modelId: string };

export type EditorCommand = Action | Lookup | { action: 'cancelLookup' };

export type PanelMessage =
  | { type: 'providers'; providers: ProviderView[] }
  | { type: 'models'; requestId: number; models: DiscoveredModel[]; error?: string }
  | { type: 'efforts'; requestId: number; levels: ThinkingEffort[]; error?: string }
  | { type: 'addProvider' }
  | { type: 'finished'; error?: string; cancelled?: boolean };
