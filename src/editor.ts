import { createElement, RefreshCw, X } from 'lucide';
import { Action, FetchModels, Model, normalizeBase, PanelMessage, Protocol, protocols, ProviderView } from './config';

export type Edit =
  | { action: 'addProvider' }
  | { action: 'editProvider' | 'changeKey' | 'addModel' | 'removeProvider'; providerId: string }
  | { action: 'editModel' | 'removeModel'; providerId: string; modelId: string };

const dialog = document.querySelector('dialog')!;
const form = dialog.querySelector('form')!;
const field = (id: string) => form.querySelector<HTMLInputElement>('#' + id)!;
const connection = form.querySelector<HTMLFieldSetElement>('#connection')!;
const model = form.querySelector<HTMLFieldSetElement>('#model')!;
const protocol = form.querySelector<HTMLSelectElement>('#protocol')!;
const selected = () => protocol.value as Protocol;
const url = field('baseUrl');
const key = field('apiKey');
const removeKey = field('removeKey');
const http = field('allowHttp');
const submit = form.querySelector<HTMLButtonElement>('#submit')!;
const error = document.getElementById('error')!;
const fetchButton = form.querySelector<HTMLButtonElement>('#fetchModels')!;
const modelList = form.querySelector<HTMLSelectElement>('#modelList')!;
const modelId = field('modelId');
const lookupStatus = document.getElementById('lookupStatus')!;
let requestId = 0;

fetchButton.prepend(createElement(RefreshCw));
function manualEntry() {
  // A late response must not replace edits made after a request started.
  requestId++;
  fetchButton.disabled = false;
  modelList.disabled = modelList.hidden = true;
  modelList.replaceChildren();
  modelList.onchange = null;
  modelId.disabled = modelId.hidden = false;
  document.getElementById('modelLabel')!.setAttribute('for', 'modelId');
  lookupStatus.textContent = '';
}

export function showModels(result: Extract<PanelMessage, { type: 'models' }>) {
  if (!dialog.open || result.requestId !== requestId || submit.disabled) return;
  fetchButton.disabled = false;
  const { models, error } = result;
  if (error || !models.length) {
    lookupStatus.textContent = (error ?? 'No models found.') + ' Manual entry available.';
    return;
  }
  const original = readModel();
  const prompt = new Option(`Select a model (${models.length})`, '');
  prompt.disabled = true;
  modelList.replaceChildren(prompt, new Option('Enter manually...', ''));
  for (const item of models) modelList.add(new Option(item.id, item.id));
  function selectModel() {
    const item = models.find(m => m.id === modelList.value);
    if (!item) {
      if (modelList.value) {
        modelId.value = original.id;
        field('contextWindow').valueAsNumber = original.contextWindow;
        field('maxOutput').valueAsNumber = original.maxOutput;
      }
      manualEntry();
      modelId.focus();
      return;
    }
    modelId.value = item.id;
    const context = item.contextWindow ?? original.contextWindow;
    const output = item.maxOutput ?? (original.maxOutput < context ? original.maxOutput : Math.max(1, Math.floor(context / 4)));
    field('contextWindow').valueAsNumber = context;
    field('maxOutput').valueAsNumber = output;
    lookupStatus.textContent = item.contextWindow && item.maxOutput ? 'Token limits from provider.'
      : item.contextWindow ? 'Max output not reported.' : item.maxOutput ? 'Context window not reported.'
      : 'Token limits not reported.';
  }
  modelList.onchange = selectModel;
  const known = models.some(m => m.id === original.id);
  if (original.id && !known) modelList.add(new Option(original.id, original.id));
  modelList.value = original.id || (models.length === 1 ? models[0].id : '');
  if (known || (!original.id && models.length === 1)) selectModel();
  modelList.disabled = modelList.hidden = false;
  modelId.disabled = modelId.hidden = true;
  document.getElementById('modelLabel')!.setAttribute('for', 'modelList');
  if (document.activeElement === document.body) modelList.focus();
}

for (const [value, { label }] of Object.entries(protocols)) protocol.add(new Option(label, value));
document.getElementById('close')!.append(createElement(X));
function close() {
  if (!submit.disabled) dialog.close();
}
document.getElementById('cancel')!.onclick = close;
document.getElementById('close')!.onclick = close;
dialog.oncancel = e => { if (submit.disabled) e.preventDefault(); };
dialog.onclose = () => { manualEntry(); form.reset(); };
form.oninput = e => {
  error.textContent = '';
  const target = e.target as HTMLElement;
  if ((connection.contains(target) && target.id !== 'name') || (fetchButton.disabled && model.contains(target))) manualEntry();
};

export function finishEditor(message?: string) {
  submit.disabled = false;
  form.inert = false;
  if (message) {
    error.textContent = message;
    error.scrollIntoView({ block: 'nearest' });
  } else {
    dialog.close();
  }
}

function setupConnection(provider?: ProviderView) {
  field('name').value = provider?.name ?? '';
  let previous = provider?.protocol ?? 'chat';
  protocol.value = previous;
  url.value = provider?.baseUrl ?? protocols[previous].base;
  removeKey.parentElement!.hidden = !provider?.hasKey;
  key.value = '';
  function update() {
    let base = url.value.trim();
    try {
      base = normalizeBase(base, selected());
    } catch {
      // Validate the complete URL on submit, not on every keystroke.
    }
    const changed = provider?.baseUrl !== base || provider.protocol !== selected();
    const warn = changed && /^http:/i.test(base);
    http.parentElement!.hidden = http.disabled = !warn;
    key.disabled = removeKey.checked;
    key.required = Boolean(provider?.hasKey && changed && !removeKey.checked);
    key.placeholder = removeKey.checked ? 'No key' : key.required ? 'New key required for this endpoint'
      : provider?.hasKey ? 'Leave blank to keep saved key' : 'Optional';
  }
  protocol.onchange = () => {
    if (!url.value || url.value === protocols[previous].base) url.value = protocols[selected()].base;
    previous = selected();
    http.checked = false;
    update();
  };
  url.oninput = () => { http.checked = false; update(); };
  removeKey.onchange = () => { key.value = ''; update(); };
  update();
}

function readModel(): Model {
  return {
    id: field('modelId').value.trim(),
    contextWindow: field('contextWindow').valueAsNumber,
    maxOutput: field('maxOutput').valueAsNumber,
    tools: field('tools').checked,
    imageInput: field('imageInput').checked,
  };
}

export function openEditor(edit: Edit, providers: ProviderView[], send: (command: Action | FetchModels) => void) {
  if (dialog.open) return;
  const provider = 'providerId' in edit ? providers.find(p => p.id === edit.providerId) : undefined;
  const current = 'modelId' in edit ? provider?.models.find(m => m.id === edit.modelId) : undefined;
  const adding = edit.action === 'addProvider';
  const removing = edit.action === 'removeProvider' || edit.action === 'removeModel';
  const removeAll = removing && (!current || provider?.models.length === 1);
  form.reset();
  manualEntry();
  error.textContent = '';
  connection.hidden = connection.disabled = !(adding || edit.action === 'editProvider' || edit.action === 'changeKey');
  model.hidden = model.disabled = !(adding || edit.action === 'addModel' || edit.action === 'editModel');
  model.querySelector('h3')!.hidden = !adding;
  if (!connection.hidden) setupConnection(provider);
  if (current) {
    field('modelId').value = current.id;
    field('contextWindow').value = String(current.contextWindow);
    field('maxOutput').value = String(current.maxOutput);
    field('tools').checked = current.tools;
    field('imageInput').checked = current.imageInput === true;
  }

  const title = removing ? (removeAll ? 'Remove provider' : 'Remove model') :
    adding ? 'Add provider' : !connection.hidden ? 'Edit provider' : current ? 'Edit model' : 'Add model';
  document.getElementById('title')!.textContent =
    !removing && connection.hidden ? title + ': ' + provider!.name : title;
  document.getElementById('confirmation')!.textContent = removeAll
    ? `Remove ${provider!.name}, all its models and its API key?`
    : removing ? `Remove ${current!.id} from ${provider!.name}?` : '';
  submit.textContent = removing || adding || edit.action === 'addModel' ? title : 'Save changes';
  submit.classList.toggle('danger', removing);

  fetchButton.onclick = () => {
    if (adding && (!url.reportValidity() || !http.reportValidity())) return;
    manualEntry();
    fetchButton.disabled = true;
    const target = provider ? { providerId: provider.id } : {
      protocol: selected(), baseUrl: url.value, apiKey: key.value.trim(), allowHttp: http.checked,
    };
    send({ action: 'fetchModels', requestId, ...target });
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (fetchButton.disabled) manualEntry();
    let command: Action;
    if (removing) {
      command = removeAll ? { action: 'removeProvider', providerId: provider!.id }
        : { action: 'removeModel', providerId: provider!.id, modelId: current!.id };
    } else if (!connection.hidden) {
      command = {
        action: 'saveProvider', providerId: provider?.id, name: field('name').value.trim(),
        protocol: selected(), baseUrl: url.value, allowHttp: http.checked,
        apiKey: removeKey.checked ? '' : key.value.trim() || undefined,
        model: adding ? readModel() : undefined,
      };
    } else {
      command = { action: 'saveModel', providerId: provider!.id, modelId: current?.id, model: readModel() };
    }
    submit.disabled = true;
    form.inert = true;
    send(command);
  };
  dialog.showModal();
  form.querySelector('.fields')!.scrollTop = 0;
  if (removing) document.getElementById('cancel')!.focus();
  else if (edit.action === 'changeKey') key.focus();
  else field(connection.hidden ? 'modelId' : 'name').focus();
}
