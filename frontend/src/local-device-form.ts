import { localizedElement, onLocaleChange, t } from './i18n';
import { initLocalFrame } from './local-session';
import {
  currentDevice, deviceId, forgetDevice, localSite, type LocalTarget, openDevice,
  saveDevice, type SavedDevice, savedDevices, savedTargets, sealDevice,
} from './local-vault';
import { preparePrivateKey } from './private-key-import';
import { isEncryptedPrivateKey } from './private-key-unlock';
import { confirmAction, notify, requestText } from './ui-feedback';

function label(row: LocalTarget) {
  const host = row.host.includes(':') ? `[${row.host}]` : row.host;
  return `${row.username}@${host}:${row.port}`;
}

export function deviceLabel(row: LocalTarget) {
  const method = row.authMethod === 'publickey' ? 'common.privateKey' :
    row.authMethod === 'password' ? 'common.password' : 'auth.none';
  return `${label(row)} · ${t(method)}`;
}

/** The /saved frame is a separate, presentation-only document. No connection
 * form, terminal, cloud bootstrap, secret prompts or parent-facing data API. */
export async function showLocalInventory(): Promise<void> {
  const list = document.createElement('ul');
  list.id = 'local-saved-list';
  document.body.replaceChildren(list);
  initLocalFrame(list);
  let rows: LocalTarget[];
  try {
    rows = await savedTargets();
  } catch {
    list.append(localizedElement('li', 'local.storageError'));
    return;
  }
  const render = () => {
    list.replaceChildren(...rows.map(row => {
      const line = document.createElement('li');
      line.textContent = deviceLabel(row);
      return line;
    }));
    if (!rows.length) list.append(localizedElement('li', 'local.noDevices'));
  };
  onLocaleChange(render);
  render();
}

interface LocalLogin {
  password?: string;
  privateKey?: string;
  pending?: SavedDevice;
}

// This controller belongs to the loopback build. The parent cannot supply a
// target, select a saved entry or prompt for a credential via postMessage.
export class LocalDeviceForm {
  private remember = document.querySelector<HTMLInputElement>('#remember-me')!;
  private saved = document.createElement('section');
  private useNew = localizedElement('button', 'local.useNew');
  private selected?: Pick<SavedDevice, 'id' | 'savedAt'>;
  private revision = 0;

  constructor(private fill: (item: LocalTarget) => void) {
    this.saved.id = 'local-saved';
    this.saved.hidden = true;
    this.saved.className = 'text-xs border-t border-dim pt-3';
    document.getElementById('recent-connections-section')!.before(this.saved);
    this.remember.autocomplete = 'off';
    this.useNew.type = 'button';
    this.useNew.className = 'text-xs text-primary underline';
    this.remember.parentElement!.after(this.useNew);
    this.useNew.addEventListener('click', () => this.clear());
    for (const id of ['host', 'port', 'username']) {
      document.getElementById(id)!.addEventListener('input', () => this.clear());
    }
    this.reset('password');
    void this.refresh();
  }

  get usingSaved(): boolean { return !!this.selected; }

  private clear(): void {
    this.selected = undefined;
    this.remember.parentElement!.style.display = '';
    this.useNew.hidden = true;
    for (const id of ['auth-password-section', 'auth-key-section']) {
      document.getElementById(id)!.hidden = false;
    }
  }

  reset(mode: string): void {
    this.clear();
    this.remember.checked = false;
    const key = mode === 'password' ? 'local.rememberPassword' :
      mode === 'key' ? 'local.rememberKey' : 'local.rememberDevice';
    const text = this.remember.nextElementSibling as HTMLElement;
    text.dataset.i18n = key;
    text.textContent = t(key);
  }

  async refresh(): Promise<void> {
    const revision = ++this.revision;
    let rows: SavedDevice[];
    try {
      rows = await savedDevices();
    } catch {
      // Private browsing may disable IndexedDB. Ordinary unsaved connections still work.
      if (revision === this.revision) this.saved.hidden = true;
      return;
    }
    if (revision !== this.revision) return;
    this.saved.hidden = rows.length === 0;
    this.saved.replaceChildren(localizedElement('h3', 'local.saved'));
    for (const row of rows) {
      const line = document.createElement('div');
      line.className = 'flex items-center gap-3 mt-2';
      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'local-saved-use flex-1 text-left truncate text-primary py-1';
      select.textContent = select.title = deviceLabel(row);
      select.addEventListener('click', () => {
        this.fill(row);
        if (!row.secret) return;
        this.selected = { id: row.id, savedAt: row.savedAt };
        this.remember.parentElement!.style.display = 'none';
        this.useNew.hidden = false;
        document.getElementById('auth-password-section')!.hidden = true;
        document.getElementById('auth-key-section')!.hidden = true;
        document.getElementById('connect-btn')!.focus();
      });
      const remove = localizedElement('button', 'common.delete');
      remove.type = 'button';
      remove.className = 'local-saved-remove text-muted hover:text-error py-1';
      remove.addEventListener('click', async () => {
        if (!await confirmAction({ title: t('common.delete'), variant: 'warning',
          message: t('local.forget', { device: deviceLabel(row) }), confirmText: t('common.delete') })) return;
        try {
          await forgetDevice(row);
          if (this.selected?.id === row.id) this.clear();
          await this.refresh();
        } catch { notify(t('local.storageError'), { variant: 'danger' }); }
      });
      line.append(select, remove);
      this.saved.append(line);
    }
  }

  // Only hand ciphertext to the socket lifecycle. Failed/aborted SSH logins
  // never create a new record or overwrite an existing one.
  async commit(row: SavedDevice): Promise<void> {
    try {
      await saveDevice(row);
      await this.refresh();
      notify(t('local.savedOk'), { variant: 'success' });
    } catch { notify(t('local.storageError'), { variant: 'danger' }); }
  }

  async prepare(target: LocalTarget, entered: string): Promise<LocalLogin | null> {
    const selected = this.selected;
    const save = !selected && this.remember.checked;
    const key = target.authMethod === 'publickey';
    const site = localSite();
    let phrase: string | null = null;
    try {
      const stored = selected || save ? await currentDevice(target) : undefined;
      if (selected && (!stored || selected.id !== deviceId(site, target) ||
          selected.savedAt !== stored.savedAt || !stored.secret)) {
        this.clear();
        void this.refresh();
        notify(t('local.changed'), { variant: 'warning' });
        return null;
      }
      if (save && stored && !await confirmAction({
        title: t('local.replace'), message: deviceLabel(target), variant: 'warning',
      })) return null;
      if (target.authMethod === 'none') {
        return { pending: save ? await sealDevice(site, target, '', '', false) : undefined };
      }
      let originalEncryptedKey = false;
      if (selected || save) {
        try {
          originalEncryptedKey = selected ? stored!.secret!.originalEncryptedKey :
            key && isEncryptedPrivateKey(entered);
        } catch {
          notify(t('auth.keyUnlockError'), { variant: 'warning' });
          return null;
        }
        const create = !selected && !originalEncryptedKey;
        phrase = await requestText({
          title: t(create ? 'local.setPhrase' : originalEncryptedKey ? 'auth.keyUnlockTitle' : 'local.unlock'),
          message: t(create ? 'local.setHint' : originalEncryptedKey ? 'local.keyHint' : 'local.unlockHint',
            { device: label(target) }),
          label: t(originalEncryptedKey ? 'auth.keyPassphrase' : 'local.phrase'),
          inputType: 'password', maxLength: 1024,
          validate: value => create && (value.trim().length < 12 || value === entered) ? t('local.strength') : null,
        });
        if (phrase === null) return null;
        if (create && await requestText({
          title: t('local.confirmPhrase'), message: label(target), label: t('local.phrase'),
          inputType: 'password', maxLength: 1024,
          validate: value => value !== phrase ? t('local.mismatch') : null,
        }) === null) return null;
      }
      let value = entered;
      if (selected) {
        try {
          value = await openDevice(site, target, stored!, phrase!);
        } catch {
          notify(t('local.unlockFailed'), { variant: 'danger' });
          return null;
        }
      }
      const result: LocalLogin = {};
      if (key) {
        const prepared = await preparePrivateKey(value, false, {
          passphrase: originalEncryptedKey ? phrase! : undefined,
        });
        if (!prepared) return null;
        result.privateKey = prepared.key;
      } else result.password = value;
      // For passphrase-protected files persist only the original encrypted file,
      // not the temporary unlocked signing key returned by preparePrivateKey.
      if (save) result.pending = await sealDevice(site, target, entered, phrase!, originalEncryptedKey);
      if (selected !== this.selected || save !== (!selected && this.remember.checked)) return null;
      return result;
    } catch {
      notify(t('local.storageError'), { variant: 'danger' });
      return null;
    } finally {
      phrase = null;
    }
  }
}
