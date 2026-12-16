import * as vscode from 'vscode';
import type { Model, Provider } from './config';

function textOf(parts: readonly unknown[]): string {
  return parts.map(part => {
    if (part instanceof vscode.LanguageModelTextPart) return part.value;
    if (part instanceof vscode.LanguageModelPromptTsxPart) return JSON.stringify(part.value);
    if (part instanceof vscode.LanguageModelDataPart &&
        (part.mimeType.startsWith('text/') || part.mimeType === 'application/json')) {
      return new TextDecoder().decode(part.data);
    }
    return '';
  }).join('');
}

function turn(message: vscode.LanguageModelChatRequestMessage) {
  // Copilot may send system messages even though the stable API declares only User and Assistant.
  const role = Number(message.role) === 3 ? 'system' :
    message.role === vscode.LanguageModelChatMessageRole.Assistant ? 'assistant' : 'user';
  const calls = [];
  const results = [];
  for (const part of message.content) {
    if (part instanceof vscode.LanguageModelToolCallPart) {
      calls.push({ id: part.callId, name: part.name, input: part.input });
    } else if (part instanceof vscode.LanguageModelToolResultPart) {
      results.push({ id: part.callId, output: textOf(part.content) });
    }
  }
  return { role, text: textOf(message.content), calls, results };
}

type Turn = ReturnType<typeof turn>;

export function estimateTokens(input: string | vscode.LanguageModelChatRequestMessage): number {
  const text = typeof input === 'string' ? input : JSON.stringify(turn(input));
  // Count bytes so non-ASCII prompts aren't treated as mostly free.
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

function chatHistory(turns: Turn[]) {
  const messages = [];
  for (const { role, text, calls, results } of turns) {
    for (const result of results) {
      messages.push({ role: 'tool', tool_call_id: result.id, content: result.output });
    }
    if (calls.length) {
      const tool_calls = calls.map(call => ({
        type: 'function',
        id: call.id,
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      }));
      messages.push({ role: 'assistant', content: text || null, tool_calls });
    } else if (text) {
      messages.push({ role, content: text });
    }
  }
  return messages;
}

function responsesHistory(turns: Turn[]) {
  const input = [];
  for (const { role, text, calls, results } of turns) {
    for (const result of results) {
      input.push({ type: 'function_call_output', call_id: result.id, output: result.output });
    }
    if (text) input.push({ role, content: text });
    for (const call of calls) {
      input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) });
    }
  }
  return input;
}

function anthropicHistory(turns: Turn[]) {
  const instructions = [];
  const messages: { role: string; content: object[] }[] = [];
  for (const { role, text, calls, results } of turns) {
    if (role === 'system') {
      if (text) instructions.push(text);
      continue;
    }
    const content: object[] = [];
    for (const result of results) {
      content.push({ type: 'tool_result', tool_use_id: result.id, content: result.output });
    }
    if (text) content.push({ type: 'text', text });
    for (const call of calls) content.push({ type: 'tool_use', ...call });
    if (!content.length) continue;

    // Parallel tool results must belong to the same user message.
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  }
  return { system: instructions.join('\n\n') || undefined, messages };
}

export function requestBody(
  provider: Provider, model: Model, messages: readonly vscode.LanguageModelChatRequestMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions,
) {
  const turns = messages.map(turn);
  const tools = model.tools && options.tools?.length ? options.tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema ?? { type: 'object', properties: {} },
  })) : undefined;
  const required = options.toolMode === vscode.LanguageModelChatToolMode.Required;
  if (required && !tools) throw new Error('This request requires a model with tools enabled.');

  const common = { model: model.id, stream: true };
  switch (provider.protocol) {
    case 'anthropic':
      return {
        ...common,
        ...anthropicHistory(turns),
        max_tokens: model.maxOutput,
        tools: tools?.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
        tool_choice: required ? { type: 'any' } : undefined,
      };
    case 'responses':
      return {
        ...common,
        store: false,
        input: responsesHistory(turns),
        max_output_tokens: model.maxOutput,
        tools: tools?.map(t => ({ type: 'function', ...t, strict: false })),
        tool_choice: required ? 'required' : undefined,
      };
    case 'chat': {
      const maxTokensField = new URL(provider.baseUrl).hostname === 'api.openai.com'
        ? 'max_completion_tokens' : 'max_tokens';
      return {
        ...common,
        messages: chatHistory(turns),
        [maxTokensField]: model.maxOutput,
        tools: tools?.map(t => ({ type: 'function', function: t })),
        tool_choice: required ? 'required' : undefined,
      };
    }
  }
}
