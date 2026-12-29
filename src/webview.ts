import {
  createElement, Check, CircleAlert, KeyRound, LoaderCircle, Pencil, Plus, PlugZap, Search, Server, Trash2,
} from 'lucide';
import { Action, EditorCommand, effortLabels, PanelMessage, protocols, ProviderView } from './config';
import { Edit, finishEditor, openEditor, showEfforts, showModels } from './editor';

declare function acquireVsCodeApi(): {
  postMessage(message: EditorCommand | { action: 'ready' }): void;
  getState(): { query: string } | undefined;
  setState(state: { query: string }): void;
};

const vscode = acquireVsCodeApi();
const search = document.querySelector('input')!;
const list = document.getElementById('providers')!;
const tests = new Map<string, 'running' | 'success' | 'error'>();
let providers: ProviderView[] = [];
const status = document.getElementById('status')!;
let pending: Action['action'] | undefined;
let testing = '';

function send(command: EditorCommand) {
  if (!('requestId' in command) && command.action !== 'cancelLookup') pending = command.action;
  status.textContent = '';
  vscode.postMessage(command);
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function button(label: string, icon: typeof Plus, command: Edit | { action: 'test'; providerId: string; modelId: string }, caption = '') {
  const node = element('button');
  node.title = label;
  node.setAttribute('aria-label', label);
  node.append(createElement(icon));
  if (caption) node.append(caption);
  node.className = command.action;
  node.onclick = () => {
    if (pending) return;
    if (command.action !== 'test') return openEditor(command, providers, send);
    testing = command.providerId + ':' + command.modelId;
    tests.set(testing, 'running');
    send(command);
    render();
  };
  return node;
}

function modelRow(providerId: string, model: ProviderView['models'][number]) {
  const modelId = model.id;
  const target = { providerId, modelId };
  const row = element('tr');
  const actions = element('td');
  const state = tests.get(providerId + ':' + modelId);
  const icon = state === 'running' ? LoaderCircle : state === 'success' ? Check : state === 'error' ? CircleAlert : PlugZap;
  const test = button('Test connection', icon, { action: 'test', ...target });
  test.dataset.state = state;
  if (state) test.title = state === 'running' ? 'Testing...' : state === 'success' ? 'Test passed. Test again' : 'Test failed. Retry';
  actions.append(
    test,
    button('Edit model', Pencil, { action: 'editModel', ...target }),
    button('Remove model', Trash2, { action: 'removeModel', ...target }),
  );
  row.append(element('td', modelId), element('td', model.contextWindow.toLocaleString()),
    element('td', model.maxOutput.toLocaleString()), element('td', model.tools ? 'Enabled' : 'Off'),
    element('td', model.imageInput ? 'Enabled' : 'Off'),
    element('td', model.thinkingEffort ? effortLabels[model.thinkingEffort] : 'Default'), actions);
  return row;
}

function section(provider: ProviderView, models: ProviderView['models']) {
  const providerId = provider.id;
  const group = element('section');
  const top = element('div', '', 'top');
  const title = element('h2', provider.name);
  title.prepend(createElement(Server));
  const actions = element('div', '', 'actions');
  actions.append(
    button('Add model', Plus, { action: 'addModel', providerId }, 'Add Model'),
    button('Edit provider', Pencil, { action: 'editProvider', providerId }),
    button('Remove provider', Trash2, { action: 'removeProvider', providerId }),
  );
  top.append(title, actions);
  const details = element('div', '', 'details');
  details.append(element('span', protocols[provider.protocol].label), element('code', provider.baseUrl),
    button('Change API key', KeyRound, { action: 'changeKey', providerId }, provider.hasKey ? 'Key configured' : 'No key'));
  const table = element('table');
  table.setAttribute('aria-label', provider.name + ' models');
  const heading = table.createTHead().insertRow();
  for (const label of ['Model', 'Context', 'Max output', 'Tools', 'Images', 'Effort', '']) heading.append(element('th', label));
  const body = table.createTBody();
  for (const model of models) body.append(modelRow(providerId, model));
  group.append(top, details, table);
  return group;
}

function render() {
  const query = search.value.trim().toLowerCase();
  list.replaceChildren();
  for (const provider of providers) {
    const matches = [provider.name, provider.baseUrl, protocols[provider.protocol].label].some(v => v.toLowerCase().includes(query));
    const models = matches ? provider.models : provider.models.filter(m => m.id.toLowerCase().includes(query));
    if (models.length) list.append(section(provider, models));
  }
  if (!list.childElementCount) {
    list.append(element('p', providers.length ? 'No matching providers or models.' : 'No providers configured.'));
  }
  const count = providers.reduce((total, p) => total + p.models.length, 0);
  document.getElementById('count')!.textContent =
    `${providers.length} provider${providers.length === 1 ? '' : 's'} / ${count} model${count === 1 ? '' : 's'}`;
}

document.getElementById('add')!.append(button('Add provider', Plus, { action: 'addProvider' }, 'Add Provider'));
document.getElementById('search')!.prepend(createElement(Search));
search.value = vscode.getState()?.query ?? '';
search.oninput = () => {
  vscode.setState({ query: search.value });
  render();
};

window.addEventListener('message', ({ data }: MessageEvent<PanelMessage>) => {
  if (data.type === 'models') return showModels(data);
  if (data.type === 'efforts') return showEfforts(data);
  if (data.type === 'providers') {
    providers = data.providers;
    tests.clear();
  } else if (data.type === 'addProvider') {
    if (!pending) openEditor({ action: 'addProvider' }, providers, send);
    return;
  } else if (data.type === 'finished') {
    if (pending === 'test') {
      if (data.cancelled) tests.delete(testing);
      else tests.set(testing, data.error ? 'error' : 'success');
      status.textContent = data.error ?? '';
    } else {
      finishEditor(data.error);
      if (!data.error && (pending === 'saveProvider' || pending === 'saveModel')) {
        search.value = '';
        vscode.setState({ query: '' });
      }
    }
    pending = undefined;
  }
  render();
});
vscode.postMessage({ action: 'ready' });
