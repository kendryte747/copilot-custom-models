import * as vscode from 'vscode';
import { Connection, DiscoveredModel, Protocol, protocols, ThinkingEffort, thinkingEfforts } from './config';
import { requestBody } from './request';
import { apiHeaders, events } from './stream';

type Endpoint = Pick<Connection, 'protocol' | 'baseUrl'>;

function advertisedEfforts(protocol: Protocol, raw: Record<string, unknown>) {
  const levels = thinkingEfforts(protocol);
  if (protocol !== 'anthropic') {
    const reported = raw.supported_reasoning_efforts;
    if (Array.isArray(reported) && reported.every(item => typeof item === 'string')) {
      return levels.filter(level => reported.includes(level));
    }
    return;
  }
  const capabilities = raw.capabilities as { effort?: Record<string, unknown> } | undefined;
  const effort = capabilities?.effort;
  if (effort?.supported === false) return [];
  if (!effort) return;
  const supported = (level: ThinkingEffort) => (effort[level] as { supported?: boolean } | undefined)?.supported;
  if (levels.some(level => typeof supported(level) === 'boolean')) {
    return levels.filter(level => supported(level) === true);
  }
  return undefined;
}

function positiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 2147483647) return n;
  }
  return undefined;
}

function parseModel(item: unknown, protocol: Protocol): DiscoveredModel | undefined {
  if (!item || typeof item !== 'object') return;
  const raw = item as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return;
  const top = raw.top_provider as Record<string, unknown> | undefined;
  const model: DiscoveredModel = { id: raw.id.trim() };
  const efforts = advertisedEfforts(protocol, raw);
  if (efforts) model.efforts = efforts;
  const context = positiveInt(raw.context_window, raw.context_length, raw.max_model_len,
    raw.max_context_length, top?.context_length, raw.max_input_tokens);
  const output = positiveInt(raw.max_output_tokens, raw.max_completion_tokens, top?.max_completion_tokens, raw.max_tokens);
  if (context && context > 1) model.contextWindow = context;
  if (output && (!model.contextWindow || output < model.contextWindow)) model.maxOutput = output;
  return model;
}

export async function discoverModels(
  { protocol, baseUrl }: Endpoint,
  key: string | undefined, cancellation: AbortSignal,
): Promise<DiscoveredModel[]> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(10000)]);
  const headers = apiHeaders(protocol, key);
  const url = new URL(baseUrl + '/models');
  const models = new Map<string, DiscoveredModel>();
  const cursors = new Set<string>();

  while (true) {
    const response = await fetch(url, { headers, redirect: 'error', signal }).catch(() => {
      throw new Error(signal.aborted ? 'Model lookup timed out.' : 'Cannot reach the models endpoint.');
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Model lookup failed (HTTP ${response.status}).`);
    }
    const page = await response.json().catch(() => undefined);
    const items: unknown = Array.isArray(page) ? page : page?.data;
    if (!Array.isArray(items)) throw new Error('Unsupported model list format.');
    for (const item of items) {
      const model = parseModel(item, protocol);
      if (model && !models.has(model.id)) models.set(model.id, model);
    }
    // Anthropic paginates by ID. Never follow server-supplied URLs with credentials.
    const next = page.last_id;
    if (protocol !== 'anthropic' || !page.has_more || !next || typeof next !== 'string' || cursors.has(next)) break;
    cursors.add(next);
    url.searchParams.set('after_id', next);
  }
  if (!models.size) throw new Error('The provider returned no models.');
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function probeEfforts(
  endpoint: Endpoint, key: string | undefined, modelId: string, cancellation: AbortSignal,
): Promise<ThinkingEffort[]> {
  if (typeof modelId !== 'string' || !modelId.trim()) throw new Error('Enter a model ID.');
  const id = modelId.trim();
  const { protocol, baseUrl } = endpoint;
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(15000)]);
  const headers = apiHeaders(protocol, key);
  const url = baseUrl + protocols[protocol].path;

  async function accepts(thinkingEffort?: ThinkingEffort) {
    const body = requestBody(endpoint, { id, maxOutput: 16, tools: false, thinkingEffort },
      [vscode.LanguageModelChatMessage.User('Reply with OK.')], { toolMode: vscode.LanguageModelChatToolMode.Auto });
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 400 || response.status === 422) return false;
      throw new Error(`Effort check failed (HTTP ${response.status}).`);
    }
    // A tiny output budget can end during reasoning. Only require a valid response start.
    for await (const { data, event } of events(response)) {
      const chunk = JSON.parse(data);
      const type = chunk.type ?? event;
      if (chunk.error || type === 'error' || type === 'response.failed') break;
      if (Array.isArray(chunk.choices) || Array.isArray(chunk.output) || Array.isArray(chunk.content)
          || type === 'response.created' || type === 'message_start') return true;
      break;
    }
    throw new Error('Unexpected effort check response.');
  }

  try {
    if (protocol === 'anthropic' && id !== '.' && id !== '..') {
      const response = await fetch(baseUrl + '/models/' + encodeURIComponent(id), { headers, redirect: 'error', signal });
      if (response.ok) {
        const details = await response.json().catch(() => undefined);
        const levels = parseModel(details, protocol)?.efforts;
        if (levels) return levels;
      } else {
        await response.body?.cancel();
        if (![400, 404, 405, 501].includes(response.status)) {
          throw new Error(`Effort check failed (HTTP ${response.status}).`);
        }
      }
    }
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'text/event-stream, application/json');
    const accepted: ThinkingEffort[] = [];
    for (const level of thinkingEfforts(protocol)) {
      if (await accepts(level)) accepted.push(level);
    }
    // A bad model ID or invalid request must not be mistaken for a default-only model.
    if (!accepted.length && !await accepts()) throw new Error('The model rejected the test prompt.');
    return accepted;
  } catch (error) {
    if (signal.aborted) throw new Error('Effort check timed out.');
    if (error instanceof TypeError || error instanceof SyntaxError) throw new Error('Cannot verify thinking effort.');
    throw error;
  }
}
