import { deviceName } from './device-card';
import { localizedElement, t } from './i18n';
import {
  changeDevice, DeviceChangedError, deviceDetails, type DeviceDetails, type SavedDevice,
} from './local-vault';
import { createModalHeader } from './modal-ui';
import { notify } from './ui-feedback';

/** Shared by the opt-in form and metadata-only editor on either browser origin. */
export function deviceFields(prefix: string) {
  const fields = document.createElement('div');
  fields.className = 'device-fields';
  function field(kind: 'name' | 'tags', max: number) {
    const label = document.createElement('label');
    label.className = 'block text-xs text-muted min-w-0';
    const caption = document.createElement('span');
    caption.className = 'block mb-2';
    const title = localizedElement('span', kind === 'name' ? 'server.name' : 'server.tags');
    title.className = 'font-bold tracking-[0.1em]';
    const optional = localizedElement('span', 'common.optional');
    optional.className = 'text-[10px] opacity-70';
    caption.append(title, ' · ', optional);
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.maxLength = max;
    input.className = 'terminal-input block text-[13px] w-full';
    input.id = prefix + '-' + kind;
    const placeholder = kind === 'name' ? 'server.namePlaceholder' : 'server.tagsPlaceholder';
    input.dataset.i18nPlaceholder = placeholder;
    input.placeholder = t(placeholder);
    label.append(caption, input);
    fields.append(label);
    return input;
  }
  const name = field('name', 100);
  const tags = field('tags', 249);
  return {
    fields, name, tags,
    read: () => deviceDetails(name.value, tags.value),
    fill(data: DeviceDetails) {
      name.value = data.name ?? '';
      tags.value = data.tags?.join(', ') ?? '';
    },
  };
}

export function editDevice(row: SavedDevice, refresh: () => void): void {
  if (document.getElementById('device-edit-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'device-edit-dialog';
  dialog.className = 'app-modal';
  dialog.setAttribute('aria-labelledby', 'device-edit-title');
  dialog.style.setProperty('--app-modal-width', '29rem');
  const form = document.createElement('form');
  form.className = 'app-modal__panel app-modal__inset space-y-4';
  const { header } = createModalHeader('device-edit-title', 'local.editDevice', () => dialog.close());
  const endpoint = document.createElement('p');
  endpoint.className = 'text-xs text-muted font-mono truncate';
  endpoint.textContent = endpoint.title = deviceName(row);
  const controls = deviceFields('device-edit');
  controls.fill(row);
  const original = JSON.stringify(controls.read());
  const actions = document.createElement('div');
  actions.className = 'app-modal__actions';
  const cancel = localizedElement('button', 'common.cancel');
  cancel.className = 'app-modal__button';
  cancel.type = 'button';
  cancel.addEventListener('click', () => dialog.close());
  const save = localizedElement('button', 'common.save');
  save.className = 'app-modal__button app-modal__button--primary';
  save.type = 'submit';
  save.disabled = true;
  form.addEventListener('input', () => {
    save.disabled = JSON.stringify(controls.read()) === original;
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    try {
      await changeDevice(row, controls.read());
    } catch (error) {
      notify(t(error instanceof DeviceChangedError ? 'local.changed' : 'local.storageError'), {
        variant: error instanceof DeviceChangedError ? 'warning' : 'danger',
      });
    } finally {
      dialog.close();
      refresh();
    }
  });
  actions.append(cancel, save);
  form.append(header, endpoint, controls.fields, actions);
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  controls.name.focus();
}
