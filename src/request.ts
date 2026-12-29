import * as vscode from 'vscode';
import type { Model, Provider } from './config';

type Image = { mimeType: string; base64: string };
type Content = string | (string | Image)[];
type ReadImage = (part: vscode.LanguageModelDataPart) => Image | string;

function encodeImage(part: vscode.LanguageModelDataPart): Image {
  const mimeType = part.mimeType.toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
    throw new Error('Unsupported image format. Use PNG, JPEG, WebP or GIF.');
  }
  if (!part.data.byteLength) throw new Error('Cannot send an empty image.');
  return { mimeType, base64: Buffer.from(part.data).toString('base64') };
}

function contentOf(parts: readonly unknown[], readImage: ReadImage): Content {
  const content: (string | Image)[] = [];
  for (const part of parts) {
    let value;
    if (part instanceof vscode.LanguageModelTextPart) value = part.value;
    else if (part instanceof vscode.LanguageModelPromptTsxPart) value = JSON.stringify(part.value);
    else if (part instanceof vscode.LanguageModelDataPart) {
      const mime = part.mimeType.toLowerCase();
      if (mime.startsWith('image/')) value = readImage(part);
      else if (mime.startsWith('text/') || mime === 'application/json') value = new TextDecoder().decode(part.data);
    }
    if (value) content.push(value);
  }
  return content.every(part => typeof part === 'string') ? content.join('') : content;
}

function turn(message: vscode.LanguageModelChatRequestMessage, readImage: ReadImage) {
  // Copilot may send system messages even though the stable API declares only User and Assistant.
  const role = Number(message.role) === 3 ? 'system' :
    message.role === vscode.LanguageModelChatMessageRole.Assistant ? 'assistant' : 'user';
  const calls = [];
  const results = [];
  for (const part of message.content) {
    if (part instanceof vscode.LanguageModelToolCallPart) {
      calls.push({ id: part.callId, name: part.name, input: part.input });
    } else if (part instanceof vscode.LanguageModelToolResultPart) {
      results.push({ id: part.callId, output: contentOf(part.content, readImage) });
    }
  }
  const content = contentOf(message.content, readImage);
  if (typeof content !== 'string' && role !== 'user') {
    throw new Error('Only user messages and tool results can contain input images.');
  }
  return { role, content, calls, results };
}

type Turn = ReturnType<typeof turn>;

export function estimateTokens(input: string | vscode.LanguageModelChatRequestMessage): number {
  // Image token costs vary by provider. Reserve a fixed budget without encoding the bytes as text.
  let images = 0;
  const text = typeof input === 'string' ? input : JSON.stringify(turn(input, () => { images++; return ''; }));
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3) + images * 1024;
}

function dataUrl(image: Image) {
  return 'data:' + image.mimeType + ';base64,' + image.base64;
}

function chatPart(part: string | Image) {
  return typeof part === 'string' ? { type: 'text', text: part }
    : { type: 'image_url', image_url: { url: dataUrl(part) } };
}

function chatHistory(turns: Turn[]) {
  const messages = [];
  // Chat tool messages only accept text. Send their images after all parallel tool replies.
  const toolImages: Image[] = [];
  for (const { role, content, calls, results } of turns) {
    for (const result of results) {
      const output = typeof result.output === 'string' ? result.output : result.output.map(part => {
        if (typeof part === 'string') return part;
        return '[Image ' + toolImages.push(part) + ' follows]';
      }).join('');
      messages.push({ role: 'tool', tool_call_id: result.id, content: output });
    }
    if (!content && !calls.length) continue;
    if (toolImages.length) {
      messages.push({ role: 'user', content: toolImages.map(chatPart) });
      toolImages.length = 0;
    }
    if (calls.length) {
      const tool_calls = calls.map(call => ({
        type: 'function',
        id: call.id,
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      }));
      messages.push({ role: 'assistant', content: content || null, tool_calls });
    } else {
      messages.push({ role, content: typeof content === 'string' ? content : content.map(chatPart) });
    }
  }
  if (toolImages.length) messages.push({ role: 'user', content: toolImages.map(chatPart) });
  return messages;
}

function responsesContent(content: Content) {
  return typeof content === 'string' ? content : content.map(part => typeof part === 'string'
    ? { type: 'input_text', text: part }
    : { type: 'input_image', image_url: dataUrl(part), detail: 'auto' });
}

function responsesHistory(turns: Turn[]) {
  const input = [];
  for (const { role, content, calls, results } of turns) {
    for (const result of results) {
      input.push({ type: 'function_call_output', call_id: result.id, output: responsesContent(result.output) });
    }
    if (content) input.push({ role, content: responsesContent(content) });
    for (const call of calls) {
      input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) });
    }
  }
  return input;
}

function anthropicPart(part: string | Image) {
  return typeof part === 'string' ? { type: 'text', text: part }
    : { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.base64 } };
}

function anthropicHistory(turns: Turn[]) {
  const instructions = [];
  const messages: { role: string; content: object[] }[] = [];
  for (const { role, content: parts, calls, results } of turns) {
    if (role === 'system') {
      if (parts) instructions.push(parts);
      continue;
    }
    const content: object[] = [];
    for (const result of results) {
      const output = typeof result.output === 'string' ? result.output : result.output.map(anthropicPart);
      content.push({ type: 'tool_result', tool_use_id: result.id, content: output });
    }
    if (typeof parts === 'string') {
      if (parts) content.push(anthropicPart(parts));
    } else content.push(...parts.map(anthropicPart));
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
  provider: Pick<Provider, 'protocol' | 'baseUrl'>, model: Omit<Model, 'contextWindow'>,
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions,
) {
  const turns = messages.map(message => turn(message, part => {
    if (model.imageInput !== true) {
      throw new Error('Image input is disabled. Edit this model in Custom Models: Manage Providers to enable it.');
    }
    return encodeImage(part);
  }));
  const tools = model.tools && options.tools?.length ? options.tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema ?? { type: 'object', properties: {} },
  })) : undefined;
  const required = options.toolMode === vscode.LanguageModelChatToolMode.Required;
  if (required && !tools) throw new Error('This request requires a model with tools enabled.');

  const common = { model: model.id, stream: true };
  const effort = model.thinkingEffort;
  switch (provider.protocol) {
    case 'anthropic':
      return {
        ...common,
        ...anthropicHistory(turns),
        max_tokens: model.maxOutput,
        output_config: effort ? { effort } : undefined,
        tools: tools?.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
        tool_choice: required ? { type: 'any' } : undefined,
      };
    case 'responses':
      return {
        ...common,
        store: false,
        input: responsesHistory(turns),
        max_output_tokens: model.maxOutput,
        reasoning: effort ? { effort } : undefined,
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
        reasoning_effort: effort,
        tools: tools?.map(t => ({ type: 'function', function: t })),
        tool_choice: required ? 'required' : undefined,
      };
    }
  }
}
