import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { EditorCommand, PanelMessage } from './config';
import { discoverModels, probeEfforts } from './discovery';
import { configure, lookupConnection } from './manage';
import { Registry } from './registry';

export class ProvidersPanel {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private addRequested = false;

  constructor(private readonly root: vscode.Uri, private readonly registry: Registry) {}

  show(add = false) {
    this.addRequested ||= add;
    if (this.panel) {
      this.panel.reveal();
      this.openForm();
      return;
    }
    const assets = vscode.Uri.joinPath(this.root, 'dist');
    const panel = this.panel = vscode.window.createWebviewPanel(
      'copilotCustomModels.providers', 'Custom Models: Providers', vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [assets], retainContextWhenHidden: true },
    );
    const webview = panel.webview;
    const post = (message: PanelMessage) => {
      if (this.panel === panel) void webview.postMessage(message);
    };
    const refresh = () => {
      const providers = this.registry.providers.map(({ id, name, protocol, baseUrl, secret, models }) => ({
        id, name, baseUrl, models, protocol, hasKey: Boolean(secret),
      }));
      post({ type: 'providers', providers });
    };
    const subscription = this.registry.onChange(refresh);
    let busy = false;
    let lookup: AbortController | undefined;
    const listener = webview.onDidReceiveMessage(async (command: EditorCommand | { action: 'ready' }) => {
      if (command?.action === 'ready') {
        this.ready = true;
        refresh();
        this.openForm();
        return;
      }
      if (busy || !command?.action) return;
      lookup?.abort();
      if (command.action === 'cancelLookup') return;
      if (command.action === 'fetchModels' || command.action === 'probeEfforts') {
        const { requestId } = command;
        const controller = lookup = new AbortController();
        const { signal } = controller;
        try {
          const endpoint = await lookupConnection(this.registry, command);
          if (command.action === 'fetchModels') {
            const models = await discoverModels(endpoint, endpoint.key, signal);
            if (!signal.aborted) post({ type: 'models', requestId, models });
          } else {
            const levels = await probeEfforts(endpoint, endpoint.key, command.modelId, signal);
            if (!signal.aborted) post({ type: 'efforts', requestId, levels });
          }
        } catch (e) {
          const error = e instanceof Error ? e.message : 'Lookup failed.';
          if (!signal.aborted) post(command.action === 'fetchModels'
            ? { type: 'models', requestId, models: [], error }
            : { type: 'efforts', requestId, levels: [], error });
        }
        return;
      }
      busy = true;
      // Never echo the submitted form: it can contain a new API key.
      try {
        await configure(this.registry, command);
        post({ type: 'finished' });
      } catch (error) {
        if (error instanceof vscode.CancellationError) post({ type: 'finished', cancelled: true });
        else post({ type: 'finished', error: error instanceof Error ? error.message : 'Operation failed.' });
      } finally {
        busy = false;
      }
    });
    panel.onDidDispose(() => {
      lookup?.abort();
      this.panel = undefined;
      this.ready = this.addRequested = false;
      listener.dispose();
      subscription.dispose();
    });

    const nonce = randomUUID();
    const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, file));
    webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; form-action 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${asset('webview.css')}">
  <title>Custom Models: Providers</title>
</head>
<body>
  <main>
    <header>
      <div><h1>Providers</h1><span id="count"></span></div>
      <div id="add"></div>
    </header>
    <label id="search"><input type="search" placeholder="Search providers and models" aria-label="Search providers and models"></label>
    <div id="status" role="status"></div>
    <div id="providers"></div>
  </main>
  <dialog aria-labelledby="title">
    <form autocomplete="off" method="dialog">
      <header><h2 id="title"></h2><button type="button" id="close" title="Close" aria-label="Close"></button></header>
      <div class="fields">
        <fieldset id="connection">
          <div class="pair">
            <label>Provider name<input id="name" required placeholder="My provider"></label>
            <label>Protocol<select id="protocol"></select></label>
          </div>
          <label>API base URL<input id="baseUrl" type="url" required spellcheck="false"></label>
          <label class="check warning" hidden><input type="checkbox" id="allowHttp" required>
            Allow unencrypted HTTP for prompts, images, tool results and API keys</label>
          <label>API key<input id="apiKey" type="password" autocomplete="new-password" spellcheck="false"></label>
          <label class="check" hidden><input type="checkbox" id="removeKey">Remove saved key</label>
        </fieldset>
        <fieldset id="model">
          <h3>First model</h3>
          <div class="model-picker">
            <label for="modelId" id="modelLabel">Model ID</label>
            <button type="button" id="fetchModels">Fetch Models</button>
            <input id="modelId" required placeholder="Model ID from your provider" spellcheck="false">
            <select id="modelList" hidden disabled required></select>
            <div id="lookupStatus" role="status"></div>
          </div>
          <div class="pair">
            <label>Context window (tokens)<input type="number" id="contextWindow" value="131072" min="2" max="2147483647" required></label>
            <label>Max output (tokens)<input type="number" id="maxOutput" value="8192" min="1" required></label>
          </div>
          <div class="pair">
            <label class="check"><input type="checkbox" id="tools" checked>Enable tool calling</label>
            <label class="check"><input type="checkbox" id="imageInput">Enable image input</label>
          </div>
        </fieldset>
        <fieldset id="effortSettings">
          <label>Model<select id="effortModel"></select></label>
          <div class="model-picker">
            <label for="thinkingEffort">Thinking effort</label>
            <select id="thinkingEffort" aria-describedby="effortStatus"></select>
            <button type="button" id="probeEfforts" title="Check levels (may incur charges)" aria-label="Check thinking effort levels"></button>
            <div id="effortStatus" role="status"></div>
          </div>
        </fieldset>
        <div id="confirmation"></div>
        <div id="error" role="alert"></div>
      </div>
      <footer>
        <button type="button" id="cancel">Cancel</button>
        <button type="submit" id="submit"></button>
      </footer>
    </form>
  </dialog>
  <script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }

  private openForm() {
    if (this.ready && this.addRequested) {
      this.addRequested = false;
      void this.panel?.webview.postMessage({ type: 'addProvider' });
    }
  }

  dispose() {
    this.panel?.dispose();
  }
}
