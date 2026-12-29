import { EventSourceParserStream } from 'eventsource-parser/stream';
import * as vscode from 'vscode';
import { Model, Provider, protocols } from './config';
import { requestBody } from './request';

interface Call {
  id: string;
  name: string;
  args: string;
}

interface ChatDelta {
  content?: string;
  refusal?: string;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

interface ResponseItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: { text?: string; refusal?: string }[];
}

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: object;
  partial_json?: string;
  stop_reason?: string;
}

type Progress = vscode.Progress<vscode.LanguageModelResponsePart>;

class Reply {
  private readonly calls = new Map<number, Call>();
  private hasText = false;
  complete = false;

  constructor(private readonly progress: Progress) {}

  private text(value?: string) {
    if (value) {
      this.hasText = true;
      this.progress.report(new vscode.LanguageModelTextPart(value));
    }
  }

  chat(event: { choices?: { delta?: ChatDelta; message?: ChatDelta; finish_reason?: string }[] }) {
    const choice = event.choices?.[0];
    if (!choice) return;
    const part = choice.delta ?? choice.message;
    this.text(part?.content ?? part?.refusal);
    part?.tool_calls?.forEach((item, i) => {
      const index = item.index ?? i;
      const call = this.calls.get(index) ?? { id: '', name: '', args: '' };
      call.id ||= item.id ?? '';
      call.name += item.function?.name ?? '';
      call.args += item.function?.arguments ?? '';
      this.calls.set(index, call);
    });
    if (choice.finish_reason === 'length') throw new Error('Output token limit reached.');
    if (choice.finish_reason === 'content_filter') throw new Error('The provider filtered the response.');
    if (choice.finish_reason || choice.message) this.complete = true;
  }

  private responseItem(item: ResponseItem, index: number) {
    if (item.type === 'function_call') {
      const old = this.calls.get(index);
      this.calls.set(index, {
        id: item.call_id ?? old?.id ?? '',
        name: item.name ?? old?.name ?? '',
        args: item.arguments || old?.args || '',
      });
    } else if (item.type === 'message' && !this.hasText) {
      item.content?.forEach(part => this.text(part.text ?? part.refusal));
    }
  }

  responses(event: {
    type: string; output_index: number; item?: ResponseItem; delta?: string; arguments?: string;
    response?: { output?: ResponseItem[] }; output?: ResponseItem[]; status?: string;
  }) {
    if (event.type === 'response.failed' || event.type === 'response.incomplete' ||
        event.status === 'failed' || event.status === 'incomplete') {
      throw new Error('The Responses API did not complete the request. Check the model and token limits.');
    }
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      this.text(event.delta);
    } else if (event.item) {
      this.responseItem(event.item, event.output_index);
    } else if (event.type.startsWith('response.function_call_arguments.')) {
      const call = this.calls.get(event.output_index);
      if (call) call.args = event.arguments ?? (call.args + (event.delta ?? ''));
    } else if (event.type === 'response.completed' || event.output) {
      const output = event.response?.output ?? event.output;
      output?.forEach((item, index) => this.responseItem(item, index));
      this.complete = true;
    }
  }

  anthropic(event: {
    type: string; index: number; content_block?: AnthropicBlock; delta?: AnthropicBlock;
    content?: AnthropicBlock[]; stop_reason?: string;
  }) {
    if ((event.delta?.stop_reason ?? event.stop_reason) === 'max_tokens') {
      throw new Error('Output token limit reached.');
    }
    if (event.content) {
      event.content.forEach((content_block, index) => this.anthropic({ type: 'content_block_start', index, content_block }));
      this.complete = true;
    }
    const block = event.content_block ?? event.delta;
    if (block?.type === 'text' || block?.type === 'text_delta') {
      this.text(block.text);
    } else if (block?.type === 'tool_use') {
      const args = block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : '';
      this.calls.set(event.index, { id: block.id ?? '', name: block.name ?? '', args });
    } else if (block?.type === 'input_json_delta') {
      const call = this.calls.get(event.index);
      if (call) call.args += block.partial_json ?? '';
    }
    if (event.type === 'message_stop') this.complete = true;
  }

  finish(tools: readonly vscode.LanguageModelChatTool[]) {
    if (!this.complete) throw new Error('The provider stream ended unexpectedly. Check the selected protocol.');
    if (!this.hasText && !this.calls.size) throw new Error('The provider returned no text or tool calls.');

    // Validate the entire batch before reporting any tool call to Copilot.
    const parts = Array.from(this.calls.values(), call => {
      if (!call.id || !tools.some(t => t.name === call.name)) throw new Error('Unexpected tool call from provider.');
      let input;
      try {
        input = JSON.parse(call.args || '{}');
      } catch {
        throw new Error('The provider sent invalid tool arguments.');
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected tool arguments to be an object.');
      return new vscode.LanguageModelToolCallPart(call.id, call.name, input);
    });
    for (const part of parts) this.progress.report(part);
  }
}

export function apiHeaders(protocol: Provider['protocol'], key?: string) {
  const headers = new Headers({ Accept: 'application/json' });
  if (protocol === 'anthropic') headers.set('anthropic-version', '2023-06-01');
  if (key) {
    if (protocol === 'anthropic' && !/^Bearer\s/i.test(key)) headers.set('x-api-key', key);
    else headers.set('Authorization', 'Bearer ' + key.replace(/^Bearer\s+/i, ''));
  }
  return headers;
}

export async function* events(response: Response) {
  if (!response.body) throw new Error('Missing provider response body.');
  if (response.headers.get('content-type')?.includes('application/json')) {
    yield { data: await response.text(), event: undefined };
    return;
  }
  yield* response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
    new EventSourceParserStream({ maxBufferSize: 16 * 1024 * 1024 }),
  );
}

export async function send(
  provider: Provider, key: string | undefined, model: Model,
  messages: readonly vscode.LanguageModelChatRequestMessage[], options: vscode.ProvideLanguageModelChatResponseOptions,
  progress: Progress, token: vscode.CancellationToken,
) {
  if (token.isCancellationRequested) throw new vscode.CancellationError();
  const controller = new AbortController();
  const sub = token.onCancellationRequested(() => controller.abort());
  try {
    const url = provider.baseUrl + protocols[provider.protocol].path;
    const headers = apiHeaders(provider.protocol, key);
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'text/event-stream, application/json');
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody(provider, model, messages, options)),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      const hint = [401, 403].includes(response.status) ? 'Check your API key and model access.'
        : response.status === 429 ? 'Check your quota or try again later.'
        : 'Check your endpoint, protocol, model ID and token limits.';
      throw new Error(`${provider.name}: HTTP ${response.status}. ${hint}`);
    }

    const reply = new Reply(progress);
    for await (const { data, event } of events(response)) {
      if (data.trim() === '[DONE]') {
        if (provider.protocol === 'chat') reply.complete = true;
        break;
      }
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        throw new Error('Invalid provider response. Check the endpoint and protocol.');
      }
      if (chunk.error || chunk.type === 'error' || event === 'error') throw new Error('The provider reported an API error.');
      chunk.type ??= event ?? '';
      reply[provider.protocol](chunk);
      if (reply.complete) break;
    }
    controller.signal.throwIfAborted();
    reply.finish(model.tools ? options.tools ?? [] : []);
  } catch (error) {
    if (controller.signal.aborted) throw new vscode.CancellationError();
    if (error instanceof TypeError) throw new Error(`Cannot use ${provider.name}. Check the URL, connection and protocol.`);
    throw error;
  } finally {
    sub.dispose();
  }
}
