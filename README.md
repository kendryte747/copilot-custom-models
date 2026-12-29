# Custom Models for Copilot Chat

Add models from your own endpoints to the native VS Code Chat model picker. The extension uses the [VS Code Language Model Chat Provider API](https://code.visualstudio.com/api/extension-guides/ai/language-model-chat-provider). It does not replace the Chat interface or configure inline completions.

## Install and register a model

1. In VS Code Desktop 1.110 or later, run **Extensions: Install from VSIX...** and select the packaged `.vsix` file. For Remote SSH, WSL or Dev Containers, install the extension in the remote workspace.
2. Run **Custom Models: Add Provider**. The Providers tab opens with a single form for the provider and its first model.
3. Enter a provider name, select a protocol, and enter the base URL. Enter your API key in the masked field unless the endpoint supports anonymous access.
4. Select **Fetch Models** and choose a model, or enter its ID manually. Review the context window and maximum output in tokens. Select **Enable tool calling** and **Enable image input** as supported by your model, then select **Add provider**.
5. Open Copilot Chat and select the model. If hidden, check **Manage Language Models**. An organization policy can restrict use of third-party models.

Each provider gets its own group in the Copilot Chat model picker. For example, a provider named **Kendryte** lists all its models under **Kendryte**. Existing providers are grouped automatically on upgrade. If VS Code cannot create a group, its models remain under **Custom Models**. Reselect your model after upgrading or renaming a provider.

## Change effort in Copilot Chat

Select your custom model in Copilot Chat, then use **Effort Level** in the model picker. The level saved in **Manage Providers** is the initial choice. Changing it in Chat overrides that choice without editing the provider. **Auto** uses the provider default and sends no effort parameter.

The picker uses the levels saved by the last successful check. For models added before version 0.1.4, choose **Edit model**, wait for the check, then **Save changes** once to restrict the picker to verified levels. Without a saved check, the picker offers the protocol's levels. No control is shown for a model verified to accept only its default. On VS Code versions without model configuration controls, the saved setting still applies.

## Provider endpoints

| Protocol | Example base URL | Appended path | Authentication |
| --- | --- | --- | --- |
| OpenAI Chat Completions | `https://api.openai.com/v1` | `/chat/completions` | Bearer token |
| OpenAI Responses | `https://api.openai.com/v1` | `/responses` | Bearer token |
| Anthropic Messages | `https://api.anthropic.com/v1` | `/messages` | `x-api-key` |

For Anthropic-compatible gateways that require bearer authentication, enter `Bearer <token>` instead of a raw key. Include any gateway prefix and API version in the base URL. A host alone defaults to `/v1`. You can also enter the full endpoint for the selected protocol.

**Fetch Models** requests `GET /models` under your API base URL. It uses the entered key for a new provider or the saved key when adding or editing a model. Reported context and output limits are filled in automatically and remain editable. Some servers return only model IDs. Check any unreported limits against your server configuration. If discovery fails, your entries remain intact. To use an unlisted ID after a successful lookup, choose **Enter manually...**.

For example, for a Kendryte gateway exposing `Qwen4-35B-A3B-FP8` via Responses, select **OpenAI Responses**, use the gateway base URL ending in `/llm/v1`, and set the context window to `131072`. With an output budget of `8192`, the extension advertises `122880` input tokens. Use limits supported by your server.

## Manage providers

Run **Custom Models: Manage Providers** to open the providers tab. Search by provider, protocol, base URL or model ID. Each provider shows its authentication status, models, token limits, thinking effort, tool calling and image input settings. The tab refreshes as you make changes.

**Thinking effort** is set per model. When adding a provider or model, select a model or finish entering its ID to check the available levels. **Edit model** checks that model, and **Edit provider** checks the model selected in the form. Use the refresh button beside **Thinking effort** to check again. **Provider default** omits the effort setting. **None** explicitly requests no reasoning on compatible OpenAI endpoints.

The editor uses advertised levels when available, including [Anthropic model capabilities](https://platform.claude.com/docs/en/api/models/list). Otherwise, it sends a short test prompt for each level, with a limit of 16 output tokens per request. These checks may incur charges: up to seven requests for OpenAI or five for Anthropic, plus one control request if every level is rejected. No chat history is sent. Acceptance does not guarantee the model uses the setting. If the check fails, the editor leaves the protocol's levels available for manual selection.

The extension sends `reasoning_effort` for [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create), `reasoning.effort` for [OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/create), and `output_config.effort` for [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/effort). Available levels depend on the protocol, and individual models may accept only a subset. If the endpoint rejects a level, select **Provider default** or a supported level.

**Image input** is off by default, including for previously saved models. To use images with an existing model such as `Qwen4-35B-A3B-FP8`, choose **Edit model** (pencil), check **Enable image input**, then **Save changes**. Reselect the model in Chat and attach an image. Both the model and the endpoint must support image input.

Use the provider actions to add models, edit the endpoint, change the API key or remove the provider. Each model has actions to test the connection, edit its settings or remove it. **Test connection** sends a short prompt, which may incur charges. Opening the panel makes no requests to providers.

The extension stores provider metadata in VS Code's extension global state and API keys in Secret Storage. Editing a provider never displays its saved key. Leave the key blank to keep it, enter a replacement or select **Remove saved key**. Changing the protocol or base URL requires replacing or removing an existing key. Removing the last model also removes the provider and its key after confirmation. Existing providers configured outside this extension are not imported or modified.

The extension registers a name reference in the active VS Code profile's `chatLanguageModels.json`, without copying endpoints or keys. Rename or remove providers in **Custom Models: Manage Providers**. The old name stops listing models in Chat. VS Code can retain the empty group and its settings in the profile; adding a provider with that name reuses the group.

## Remote workspaces

If a model appears in the picker but Chat reports "The selected model ... is not available", check that **Custom Models for Copilot Chat** is installed on the remote host alongside Copilot Chat. When upgrading from the desktop-only version 0.1.0, update the local copy as well. Run **Developer: Reload Window** and select the model again.

## Scope and privacy

- The extension runs where the workspace is open. In a remote window, the remote host handles requests and API keys and must be able to reach the endpoint. Only use trusted hosts. `localhost` refers to that host, not your desktop.
- Chat history, code supplied by Chat and tool results go to the selected endpoint. With image input enabled this includes image attachments and images returned by tools (PNG, JPEG, WebP or GIF). Only use providers you trust. Prefer HTTPS; HTTP sends data and keys without encryption. Request redirects are rejected.
- Text, streaming, cancellation and tool calls are supported. Copilot controls tool execution. Token counting uses a local UTF-8 size estimate plus 1,024 tokens per image, not the server's tokenizer.

## Development

With Bash, Node.js 22 or 24 and npm, run `./build.sh` to install missing build tools, type-check, bundle, test and package the extension. The script writes a versioned VSIX to the project root using the package name and version from `package.json`.

After dependency changes, run `npm ci` to refresh the installed packages. Run `npm test` to build and test without packaging, or press F5 to launch the extension development host.
