import { localAddress } from '../../src/local-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';
import { deviceName } from './device-card';
import { localizedElement, t } from './i18n';
import { LOCAL_APP } from './local-platform';
import {
  DeviceChangedError, deviceDetails, type DeviceDetails, DeviceExistsError, type DeviceUpdate,
  type LocalTarget, type SavedDevice, updateDevice,
} from './local-vault';
import { createModalHeader } from './modal-ui';
import { parsePort } from './port';
import { bindPrivateKeyFile } from './private-key-import';
import { populateRegionSelect } from './regions';
import { confirmAction, notify } from './ui-feedback';

/** Shared by the connection form and device editor on either browser origin. */
export function deviceFields(prefix: string) {
  const fields = document.createElement('div');
  fields.className = 'device-fields';
  function field(kind: 'name' | 'tags', max: number) {
    const label = document.createElement('label');
    label.className = 'block text-xs text-muted min-w-0';
    const title = localizedElement('span', kind === 'name' ? 'server.name' : 'server.tags');
    title.className = 'block mb-2 font-bold tracking-[0.1em]';
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.maxLength = max;
    input.className = 'terminal-input block text-[13px] w-full';
    input.id = prefix + '-' + kind;
    const placeholder = kind === 'name' ? 'server.namePlaceholder' : 'server.tagsPlaceholder';
    input.dataset.i18nPlaceholder = placeholder;
    input.placeholder = t(placeholder);
    if (kind === 'name') {
      const row = document.createElement('div');
      row.className = 'flex items-center';
      const icon = document.createElement('span');
      icon.className = 'material-symbols-outlined text-muted mr-2';
      icon.style.fontSize = '16px';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = 'label';
      row.append(icon, input);
      label.append(title, row);
    } else {
      label.append(title, input);
    }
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

function editLabel(next: LocalTarget & DeviceDetails): string {
  const method = next.authMethod === 'publickey' ? 'common.privateKey' :
    next.authMethod === 'password' ? 'common.password' : 'auth.none';
  const base = next.name ? `${next.name} (${deviceName(next)})` : deviceName(next);
  return `${base} · ${t(method)}`;
}

export function editDevice(row: SavedDevice, refresh: () => void): void {
  if (document.getElementById('device-edit-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'device-edit-dialog';
  dialog.className = 'app-modal';
  dialog.setAttribute('aria-labelledby', 'device-edit-title');
  dialog.style.setProperty('--app-modal-width', '34rem');
  const form = document.createElement('form');
  form.className = 'app-modal__panel app-modal__inset space-y-4';
  form.noValidate = true;
  const { header } = createModalHeader('device-edit-title', 'local.editDevice', () => dialog.close());

  const controls = deviceFields('device-edit');
  controls.fill(row);

  // Host + Port row
  const endpointRow = document.createElement('div');
  endpointRow.className = 'ssh-endpoint-fields';
  const hostWrap = document.createElement('div');
  hostWrap.className = 'ssh-host-field';
  const hostLabel = localizedElement('label', 'auth.host');
  hostLabel.htmlFor = 'device-edit-host';
  hostLabel.className = 'block text-xs font-bold tracking-[0.1em] text-muted mb-2';
  const hostInput = document.createElement('input');
  hostInput.id = 'device-edit-host';
  hostInput.type = 'text';
  hostInput.autocomplete = 'off';
  hostInput.maxLength = 1024;
  hostInput.required = true;
  hostInput.className = 'terminal-input text-[13px] w-full';
  hostInput.placeholder = LOCAL_APP ? '192.168.1.10 / fd00::10' : '192.168.1.1 or 2001:db8::1';
  hostInput.value = row.host;
  hostWrap.append(hostLabel, hostInput);

  const portWrap = document.createElement('div');
  portWrap.className = 'ssh-port-field';
  const portLabel = localizedElement('label', 'auth.port');
  portLabel.htmlFor = 'device-edit-port';
  portLabel.className = 'block text-xs font-bold tracking-[0.1em] text-muted mb-2';
  const portInput = document.createElement('input');
  portInput.id = 'device-edit-port';
  portInput.type = 'number';
  portInput.inputMode = 'numeric';
  portInput.min = '1';
  portInput.max = '65535';
  portInput.step = '1';
  portInput.required = true;
  portInput.className = 'terminal-input text-[13px] w-full';
  portInput.value = String(row.port);
  portWrap.append(portLabel, portInput);
  endpointRow.append(hostWrap, portWrap);

  // Username (+ Region for anonymous site-origin devices)
  const identityRow = document.createElement('div');
  identityRow.className = LOCAL_APP ? '' : 'device-fields';
  const userWrap = document.createElement('div');
  const userLabel = localizedElement('label', 'auth.user');
  userLabel.htmlFor = 'device-edit-username';
  userLabel.className = 'block text-xs font-bold tracking-[0.1em] text-muted mb-2';
  const userInput = document.createElement('input');
  userInput.id = 'device-edit-username';
  userInput.type = 'text';
  userInput.autocomplete = 'off';
  userInput.maxLength = 1024;
  userInput.required = true;
  userInput.className = 'terminal-input text-[13px] w-full';
  userInput.value = row.username;
  userWrap.append(userLabel, userInput);
  identityRow.append(userWrap);

  let regionSelect: HTMLSelectElement | undefined;
  if (!LOCAL_APP) {
    const regionWrap = document.createElement('div');
    const regionLabel = localizedElement('label', 'auth.regionHint');
    regionLabel.htmlFor = 'device-edit-region';
    regionLabel.className = 'block text-xs font-bold tracking-[0.1em] text-muted mb-2';
    regionSelect = document.createElement('select');
    regionSelect.id = 'device-edit-region';
    regionSelect.className = 'terminal-input text-[13px] w-full cursor-pointer';
    populateRegionSelect(regionSelect, row.region ?? '');
    regionWrap.append(regionLabel, regionSelect);
    identityRow.append(regionWrap);
  }

  // Auth method tabs + credential section (never prefill saved secret!)
  const authWrap = document.createElement('div');
  const authLabel = localizedElement('label', 'auth.method');
  authLabel.className = 'block text-xs font-bold tracking-[0.1em] text-muted mb-2';
  const authTabs = document.createElement('div');
  authTabs.className = 'flex gap-2 mb-3';
  const methods: Array<[SavedDevice['authMethod'], 'common.password' | 'common.privateKey' | 'auth.none']> = [
    ['password', 'common.password'],
    ['publickey', 'common.privateKey'],
    ['none', 'auth.none'],
  ];
  const tabButtons = new Map<SavedDevice['authMethod'], HTMLButtonElement>();
  for (const [method, key] of methods) {
    const btn = localizedElement('button', key);
    btn.type = 'button';
    btn.id = `device-edit-auth-${method}`;
    btn.className = 'auth-tab px-3 py-1 text-[11px] font-bold tracking-[0.1em] cursor-pointer transition-all';
    tabButtons.set(method, btn);
    authTabs.append(btn);
  }

  const passwordSection = document.createElement('div');
  passwordSection.className = 'space-y-2';
  const passwordInput = document.createElement('input');
  passwordInput.id = 'device-edit-password';
  passwordInput.type = 'password';
  passwordInput.autocomplete = 'new-password';
  passwordInput.className = 'terminal-input text-[13px] w-full';
  passwordInput.setAttribute('aria-label', t('common.password'));
  const emptyPasswordRow = document.createElement('label');
  emptyPasswordRow.className = 'flex items-center gap-2 text-xs text-muted cursor-pointer select-none';
  const emptyPasswordCheck = document.createElement('input');
  emptyPasswordCheck.id = 'device-edit-empty-password';
  emptyPasswordCheck.type = 'checkbox';
  emptyPasswordCheck.className = 'accent-[var(--accent)] w-4 h-4 cursor-pointer';
  emptyPasswordRow.append(emptyPasswordCheck, localizedElement('span', 'server.useEmptyPassword'));
  const passwordHint = localizedElement('p', 'server.passwordEditHint');
  passwordHint.className = 'text-[11px] text-muted';
  passwordSection.append(passwordInput, emptyPasswordRow, passwordHint);

  const keySection = document.createElement('div');
  keySection.className = 'space-y-2';
  const keyInput = document.createElement('textarea');
  keyInput.id = 'device-edit-key';
  keyInput.rows = 4;
  keyInput.className = 'terminal-input text-[11px] w-full';
  keyInput.style.cssText = 'resize:vertical;border:1px solid var(--border-strong);padding:8px;';
  keyInput.setAttribute('aria-label', t('common.privateKey'));
  const dialogEvents = new AbortController();
  const keyPicker = document.createElement('div');
  keyPicker.className = 'flex items-center gap-2';
  const resetKeyPicker = bindPrivateKeyFile(keyPicker, keyInput, 'device-edit-key-file', dialogEvents.signal);
  keySection.append(keyInput, keyPicker);

  const noneSection = localizedElement('p', 'auth.noneHint');
  noneSection.className = 'text-xs text-muted';

  authWrap.append(authLabel, authTabs, passwordSection, keySection, noneSection);

  let authMethod: SavedDevice['authMethod'] = row.authMethod;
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

  const snapshot = () => JSON.stringify({
    details: controls.read(),
    host: hostInput.value.replace(/^\[|\]$/g, '').trim(),
    port: portInput.value.trim(),
    username: userInput.value,
    region: regionSelect?.value ?? '',
    authMethod,
    replaceSecret: authMethod === 'password'
      ? (passwordInput.value.length > 0 || emptyPasswordCheck.checked)
      : authMethod === 'publickey'
        ? keyInput.value.trim().length > 0
        : false,
  });

  let baseline = '';
  const syncAuthUI = () => {
    for (const [method, btn] of tabButtons) {
      btn.classList.toggle('auth-tab-active', method === authMethod);
      btn.setAttribute('aria-pressed', String(method === authMethod));
    }
    passwordSection.hidden = authMethod !== 'password';
    keySection.hidden = authMethod !== 'publickey';
    noneSection.hidden = authMethod !== 'none';
    const keepingPassword = authMethod === 'password' && row.authMethod === 'password';
    emptyPasswordRow.hidden = !keepingPassword;
    passwordHint.hidden = !keepingPassword;
    if (!keepingPassword) emptyPasswordCheck.checked = false;
    passwordInput.disabled = keepingPassword && emptyPasswordCheck.checked;
    if (passwordInput.disabled) passwordInput.value = '';
    passwordInput.placeholder = keepingPassword ? t('rdp.keepLogin') : '••••••••';
    keyInput.placeholder = authMethod === 'publickey' && row.authMethod === 'publickey'
      ? t('local.keepKey') : t('auth.keyPlaceholder');
    if (baseline) save.disabled = snapshot() === baseline;
  };

  for (const [method, btn] of tabButtons) {
    btn.addEventListener('click', () => {
      if (authMethod === method) return;
      resetKeyPicker();
      passwordInput.value = '';
      keyInput.value = '';
      emptyPasswordCheck.checked = false;
      authMethod = method;
      syncAuthUI();
    });
  }
  emptyPasswordCheck.addEventListener('change', syncAuthUI);
  syncAuthUI();
  baseline = snapshot();

  for (const eventName of ['input', 'change']) {
    form.addEventListener(eventName, () => {
      save.disabled = snapshot() === baseline;
    });
  }

  let saving = false;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || save.disabled) return;
    const rawHost = hostInput.value.replace(/^\[|\]$/g, '').trim();
    const host = LOCAL_APP ? localAddress(rawHost) ?? '' : rawHost;
    const port = parsePort(portInput.value);
    const username = userInput.value;

    if (LOCAL_APP && (!host || (port !== null && isRestrictedTcpPort(port)))) {
      notify(t('local.target'), { variant: 'warning' });
      hostInput.focus();
      return;
    }
    if (!host || /[\s/?#@]/.test(host) || !username) {
      notify(t('auth.validationHostUser'), { variant: 'warning' });
      (host ? userInput : hostInput).focus();
      return;
    }
    if (port === null || isRestrictedTcpPort(port)) {
      notify(t('auth.validationPort'), { variant: 'warning' });
      portInput.focus();
      return;
    }

    let secret: string | undefined;
    if (authMethod === 'password') {
      if (row.authMethod === 'password') {
        if (emptyPasswordCheck.checked) secret = '';
        else if (passwordInput.value.length > 0) secret = passwordInput.value;
      } else {
        secret = passwordInput.value;
      }
    } else if (authMethod === 'publickey') {
      if (!keyInput.validity.valid) {
        notify(keyInput.validationMessage, { variant: 'warning' });
        keyInput.focus();
        return;
      }
      if (keyInput.value.trim()) secret = keyInput.value;
      else if (row.authMethod !== 'publickey') {
        notify(t('auth.validationPrivateKey'), { variant: 'warning' });
        keyInput.focus();
        return;
      }
    }

    const next: DeviceUpdate = {
      ...controls.read(),
      host,
      port,
      username,
      authMethod,
      ...(regionSelect?.value ? { region: regionSelect.value } : {}),
      ...(secret !== undefined ? { secret } : {}),
    };

    saving = true;
    save.disabled = true;
    try {
      try {
        await updateDevice(row, next, false);
      } catch (error) {
        if (error instanceof DeviceExistsError) {
          const confirmed = await confirmAction({
            title: t('local.replace'),
            message: editLabel(next),
            variant: 'warning',
          });
          if (!confirmed) {
            save.disabled = snapshot() === baseline;
            return;
          }
          await updateDevice(row, next, true);
        } else {
          throw error;
        }
      }
      dialog.close();
      refresh();
    } catch (error) {
      if (error instanceof DeviceChangedError) {
        notify(t('local.changed'), { variant: 'warning' });
        dialog.close();
        refresh();
      } else if (error instanceof Error && (error.message === 'Re-save required' || error.message === 'Invalid saved device')) {
        notify(t('local.reenter'), { variant: 'warning' });
        save.disabled = snapshot() === baseline;
      } else {
        notify(t('local.storageError'), { variant: 'danger' });
        save.disabled = snapshot() === baseline;
      }
    } finally {
      saving = false;
    }
  });

  actions.append(cancel, save);
  form.append(header, controls.fields, endpointRow, identityRow, authWrap, actions);
  dialog.append(form);
  dialog.addEventListener('close', () => {
    dialogEvents.abort();
    passwordInput.value = '';
    keyInput.value = '';
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  controls.name.focus();
}
