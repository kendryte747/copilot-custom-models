import { createElement, RefreshCw, X } from 'lucide';
import {
  Action, EditorCommand, effortLabels, LookupTarget, Model, normalizeBase, PanelMessage, Protocol, protocols,
  ProviderView, ThinkingEffort, thinkingEfforts,
} from './config';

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
const effort = form.querySelector<HTMLSelectElement>('#thinkingEffort')!;
const effortSettings = form.querySelector<HTMLFieldSetElement>('#effortSettings')!;
const effortModel = form.querySelector<HTMLSelectElement>('#effortModel')!;
const probeButton = form.querySelector<HTMLButtonElement>('#probeEfforts')!;
const effortStatus = document.getElementById('effortStatus')!;
const verified = new Map<string, ThinkingEffort[]>();
const lookupStatus = document.getElementById('lookupStatus')!;
let requestId = 0;
let checkLevels: (advertised?: ThinkingEffort[]) => void;

fetchButton.prepend(createElement(RefreshCw));
probeButton.append(createElement(RefreshCw));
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
  fetchButton.disabled = probeButton.disabled = false;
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
      checkLevels();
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
    checkLevels(item.efforts);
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

function setupEffort(levels: ThinkingEffort[], value = '') {
  effort.disabled = probeButton.disabled = false;
  effortStatus.textContent = '';
  effort.replaceChildren(new Option('Provider default', ''));
  for (const level of levels) {
    effort.add(new Option(effortLabels[level], level, false, level === value));
  }
}

export function showEfforts(result: Extract<PanelMessage, { type: 'efforts' }>) {
  if (!dialog.open || result.requestId !== requestId || submit.disabled) return;
  effort.disabled = probeButton.disabled = false;
  if (result.error) {
    effortStatus.textContent = result.error + ' Levels unverified.';
    return;
  }
  const previous = effort.value as ThinkingEffort;
  verified.set(effortModel.value || modelId.value.trim(), result.levels);
  setupEffort(result.levels, previous);
  if (previous && !effort.value) {
    effortStatus.textContent = effortLabels[previous] + ' unavailable. Provider default selected.';
    effort.dispatchEvent(new Event('change'));
  } else {
    effortStatus.textContent = result.levels.length
      ? 'Available: ' + result.levels.map(level => effortLabels[level]).join(', ') : 'Provider default only.';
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
    thinkingEffort: (effort.value || undefined) as Model['thinkingEffort'],
    supportedEfforts: verified.get(modelId.value.trim()),
    tools: field('tools').checked,
    imageInput: field('imageInput').checked,
  };
}

export function openEditor(edit: Edit, providers: ProviderView[], send: (command: EditorCommand) => void) {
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

  const editingProvider = edit.action === 'editProvider';
  const edits = new Map<string, Model['thinkingEffort']>();
  verified.clear();
  effortSettings.hidden = effortSettings.disabled = model.hidden && !editingProvider;
  effortModel.parentElement!.hidden = !editingProvider;
  effortModel.replaceChildren();
  if (editingProvider) {
    for (const item of provider!.models) effortModel.add(new Option(item.id, item.id));
  }
  const levels = () => thinkingEfforts(connection.hidden ? provider!.protocol : selected());
  function restoreEffort() {
    const saved = editingProvider ? provider!.models.find(m => m.id === effortModel.value) : current;
    const value = edits.has(effortModel.value) ? edits.get(effortModel.value) : saved?.thinkingEffort;
    setupEffort(levels(), value);
    if (editingProvider && value && !effort.value) edits.set(effortModel.value, undefined);
  }
  function target(): LookupTarget {
    if (connection.hidden) return { providerId: provider!.id };
    const savedEndpoint = provider && provider.protocol === selected()
      && provider.baseUrl === normalizeBase(url.value, selected());
    if (savedEndpoint && !key.value && !removeKey.checked) return { providerId: provider.id };
    return { protocol: selected(), baseUrl: url.value, apiKey: key.value.trim(), allowHttp: savedEndpoint || http.checked };
  }
  function invalidate() {
    if (effort.disabled || fetchButton.disabled) send({ action: 'cancelLookup' });
    requestId++;
    setupEffort(levels(), effort.value);
  }
  checkLevels = advertised => {
    if (effortSettings.hidden || submit.disabled) return;
    const id = editingProvider ? effortModel.value : modelId.value.trim();
    invalidate();
    if (!id || (!connection.hidden && (!url.checkValidity() || !http.checkValidity() || !key.checkValidity()))) return;
    if (advertised) return showEfforts({ type: 'efforts', requestId, levels: advertised });
    try {
      const endpoint = target();
      effort.disabled = probeButton.disabled = true;
      effortStatus.textContent = 'Checking levels... Requests may incur charges.';
      send({ action: 'probeEfforts', requestId, modelId: id, ...endpoint });
    } catch (e) {
      effortStatus.textContent = (e as Error).message;
    }
  };
  effort.onchange = () => {
    if (editingProvider) edits.set(effortModel.value, (effort.value || undefined) as Model['thinkingEffort']);
  };
  effortModel.onchange = () => { restoreEffort(); checkLevels(); };
  modelId.onchange = () => checkLevels();
  probeButton.onclick = () => checkLevels();
  dialog.onclose = () => { invalidate(); manualEntry(); form.reset(); };
  form.oninput = e => {
    error.textContent = '';
    const input = e.target as HTMLElement;
    if (connection.contains(input) && input.id !== 'name') verified.clear();
    if ((connection.contains(input) && input.id !== 'name') || (fetchButton.disabled && model.contains(input))) {
      invalidate();
      manualEntry();
    } else if (input === modelId) invalidate();
  };
  connection.onchange = e => {
    if (e.target === field('name')) return;
    if (editingProvider && e.target === protocol) restoreEffort();
    if ((e.target === protocol || e.target === url) && key.value) {
      if (!effortSettings.hidden) effortStatus.textContent = 'Endpoint changed. Levels unverified.';
      return;
    }
    checkLevels();
  };
  fetchButton.onclick = () => {
    if (adding && (!url.reportValidity() || !http.reportValidity())) return;
    invalidate();
    manualEntry();
    fetchButton.disabled = probeButton.disabled = true;
    send({ action: 'fetchModels', requestId, ...target() });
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
        efforts: editingProvider ? provider!.models.filter(m => edits.has(m.id) || verified.has(m.id)).map(m => ({
          id: m.id,
          thinkingEffort: edits.has(m.id) ? edits.get(m.id) : m.thinkingEffort,
          supportedEfforts: verified.get(m.id),
        })) : undefined,
      };
    } else {
      command = { action: 'saveModel', providerId: provider!.id, modelId: current?.id, model: readModel() };
    }
    invalidate();
    submit.disabled = true;
    form.inert = true;
    send(command);
  };
  dialog.showModal();
  if (!effortSettings.hidden) {
    restoreEffort();
    checkLevels();
  }
  form.querySelector('.fields')!.scrollTop = 0;
  if (removing) document.getElementById('cancel')!.focus();
  else if (edit.action === 'changeKey') key.focus();
  else field(connection.hidden ? 'modelId' : 'name').focus();
}
