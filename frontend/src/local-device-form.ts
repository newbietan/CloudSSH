import { localizedElement, onLocaleChange, t } from './i18n';
import { initLocalFrame } from './local-session';
import {
  currentDevice, deviceId, forgetDevice, localSite, type LocalTarget, type PendingDevice, readCredential,
  saveDevice, type SavedDevice, savedDevices, savedTargets, sealDevice,
} from './local-vault';
import { preparePrivateKey } from './private-key-import';
import { confirmAction, notify } from './ui-feedback';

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
  pending?: PendingDevice;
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
    const hint = localizedElement('span', 'local.sharedDevice');
    hint.id = 'local-remember-hint';
    hint.className = 'text-muted text-xs';
    this.remember.setAttribute('aria-describedby', hint.id);
    this.remember.parentElement!.classList.add('flex-wrap');
    this.remember.parentElement!.append(hint);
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
      const choose = () => {
        this.fill(row);
        if (!row.secret) return;
        if (row.secret.v !== 2) {
          // Only restore the endpoint. New authorization to save is opt-in.
          notify(t('local.reenter'), { variant: 'info' });
          document.getElementById(row.authMethod === 'password' ? 'password' : 'private-key')?.focus();
          return;
        }
        this.selected = { id: row.id, savedAt: row.savedAt };
        this.remember.parentElement!.style.display = 'none';
        this.useNew.hidden = false;
        document.getElementById('auth-password-section')!.hidden = true;
        document.getElementById('auth-key-section')!.hidden = true;
        document.getElementById('connect-btn')!.focus();
      };
      select.addEventListener('click', choose);
      line.append(select);
      if (row.secret && row.secret.v !== 2) {
        line.append(localizedElement('span', 'local.needsSave'));
      } else {
        const connect = localizedElement('button', 'common.connect');
        connect.type = 'button';
        connect.className = 'local-saved-connect text-primary py-1';
        connect.addEventListener('click', event => {
          if (!event.isTrusted || document.hidden ||
              document.querySelector<HTMLButtonElement>('#connect-btn')!.disabled) return;
          choose();
          // Reuse the trusted form path, including target validation and SSH host trust.
          this.remember.form?.requestSubmit();
        });
        line.append(connect);
      }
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
      line.append(remove);
      this.saved.append(line);
    }
  }

  // The pending save contains only ciphertext and a browser key handle. Failed logins
  // never create a new record or overwrite an existing one.
  async commit(pending: PendingDevice): Promise<void> {
    try {
      await saveDevice(pending);
      await this.refresh();
      notify(t('local.savedOk'), { variant: 'success' });
    } catch { notify(t('local.storageError'), { variant: 'danger' }); }
  }

  async prepare(target: LocalTarget, entered: string): Promise<LocalLogin | null> {
    const selected = this.selected;
    const save = !selected && this.remember.checked;
    const site = localSite();
    try {
      let value = entered;
      if (selected) {
        const row = await currentDevice(target);
        if (!row || selected.id !== deviceId(site, target) || row.savedAt !== selected.savedAt ||
            row.secret?.v !== 2) {
          this.clear();
          void this.refresh();
          notify(t('local.changed'), { variant: 'warning' });
          return null;
        }
        try {
          value = await readCredential(target, row);
        } catch {
          this.clear();
          notify(t('local.reenter'), { variant: 'warning' });
          return null;
        }
      } else if (save && await currentDevice(target)) {
        if (!await confirmAction({
          title: t('local.replace'), message: deviceLabel(target), variant: 'warning',
        })) return null;
      }

      const result: LocalLogin = {};
      if (target.authMethod === 'publickey') {
        // An encrypted SSH file retains its original passphrase. Do not persist
        // the temporary unlocked signing key or the passphrase.
        const prepared = await preparePrivateKey(value, false, 'local');
        if (!prepared) return null;
        result.privateKey = prepared.key;
      } else if (target.authMethod === 'password') {
        result.password = value;
      }
      if (save) result.pending = await sealDevice(site, target, entered);
      if (selected !== this.selected || save !== (!selected && this.remember.checked)) return null;
      return result;
    } catch {
      notify(t('local.storageError'), { variant: 'danger' });
      return null;
    }
  }
}
