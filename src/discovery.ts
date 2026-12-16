import { Connection, DiscoveredModel } from './config';
import { apiHeaders } from './stream';

function positiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 2147483647) return n;
  }
  return undefined;
}

function parseModel(item: unknown): DiscoveredModel | undefined {
  if (!item || typeof item !== 'object') return;
  const raw = item as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return;
  const top = raw.top_provider as Record<string, unknown> | undefined;
  const model: DiscoveredModel = { id: raw.id.trim() };
  const context = positiveInt(raw.context_window, raw.context_length, raw.max_model_len,
    raw.max_context_length, top?.context_length, raw.max_input_tokens);
  const output = positiveInt(raw.max_output_tokens, raw.max_completion_tokens, top?.max_completion_tokens, raw.max_tokens);
  if (context && context > 1) model.contextWindow = context;
  if (output && (!model.contextWindow || output < model.contextWindow)) model.maxOutput = output;
  return model;
}

export async function discoverModels(
  { protocol, baseUrl }: Pick<Connection, 'protocol' | 'baseUrl'>,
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
      const model = parseModel(item);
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
