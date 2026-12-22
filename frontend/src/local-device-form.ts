import { isDetectedOS } from '../../src/os-key';
import { localizedElement, onLocaleChange, t } from './i18n';
import { createDeviceCard, createRecentConnection, deviceName, setDeviceConnecting } from './device-card';
import { deviceFields, editDevice } from './device-fields';
import { migrateAnonymousDevices } from './anonymous-devices';
import {
  type FirstShellReady, getParentDeviceDetails, initLocalFrame, isParentDetailsHidden, LOCAL_APP, LOCAL_CARDS,
  setParentDetailsHandler, setParentResetHandler,
} from './local-session';
import {
  changeDevice, currentDevice, DeviceChangedError, type DeviceDetails, deviceId, localSite,
  type LocalTarget, onDevicesChange, type PendingDevice, readCredential, saveDevice,
  rememberDeviceOS, type SavedDevice, savedDevices, savedTargets, sealDevice,
} from './local-vault';
import { preparePrivateKey } from './private-key-import';
import { confirmAction, notify } from './ui-feedback';

export async function removeDevice(row: SavedDevice): Promise<boolean> {
  if (!await confirmAction({
    title: t('common.delete'), variant: 'warning',
    message: t('local.forget', { device: deviceLabel(row) }), confirmText: t('common.delete'),
  })) return false;
  try {
    await changeDevice(row, null);
    return true;
  } catch (error) {
    if (error instanceof DeviceChangedError) {
      notify(t('local.changed'), { variant: 'warning' });
      return true;
    }
    notify(t('local.storageError'), { variant: 'danger' });
    return false;
  }
}

export function deviceLabel(row: LocalTarget & DeviceDetails) {
  const method = row.authMethod === 'publickey' ? 'common.privateKey' :
    row.authMethod === 'password' ? 'common.password' : 'auth.none';
  const base = row.name ? `${row.name} (${deviceName(row)})` : deviceName(row);
  return `${base} · ${t(method)}`;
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
  onFirstShellReady?: FirstShellReady;
  label?: string;
}

async function prepareLogin(target: LocalTarget, value: string): Promise<LocalLogin | null> {
  if (target.authMethod === 'none') return {};
  if (target.authMethod === 'password') return { password: value };
  // The browser stores the original file, never its passphrase or temporary signing key.
  const prepared = await preparePrivateKey(value, false, LOCAL_APP ? 'local' : 'worker');
  return prepared ? { privateKey: prepared.key } : null;
}

export async function savedLogin(row: SavedDevice): Promise<LocalLogin | null> {
  try {
    const current = await currentDevice(row);
    if (!current || current.id !== row.id || current.savedAt !== row.savedAt) {
      notify(t('local.changed'), { variant: 'warning' });
      return null;
    }
    return await prepareLogin(row, row.authMethod === 'none' ? '' : await readCredential(row, current));
  } catch {
    notify(t('local.reenter'), { variant: 'warning' });
    return null;
  }
}

// Both forms use the same opt-in lifecycle, each on its own origin. Neither
// targets nor credential actions can be supplied through postMessage.
export class BrowserDeviceForm {
  private remember = document.querySelector<HTMLInputElement>('#remember-me')!;
  private details = LOCAL_APP ? deviceFields('device-remember') : undefined;
  private saved = document.createElement('section');
  private list: HTMLElement = this.saved;
  private useNew = localizedElement('button', 'local.useNew');
  private selected?: Pick<SavedDevice, 'id' | 'savedAt' | 'name'>;
  private chosen?: Pick<SavedDevice, 'id' | 'savedAt' | 'name' | 'os'>;
  private submittingCard?: { id: string; button: HTMLButtonElement };
  private connectingCard?: { id: string; button: HTMLButtonElement };
  private revision = 0;

  constructor(private fill: (item: LocalTarget) => void) {
    this.saved.hidden = true;
    const form = this.remember.form!;
    if (this.details) {
      form.prepend(this.details.fields);
      this.saved.id = 'local-saved';
      this.saved.className = 'device-grid';
      this.saved.setAttribute('aria-label', t('local.saved'));
      form.after(this.saved);
    } else {
      this.saved.id = 'recent-connections-section';
      this.saved.className = 'mt-6 pt-4 border-t border-dim';
      const title = localizedElement('h3', 'auth.recent');
      title.className = 'text-xs font-bold tracking-[0.1em] text-[var(--accent-secondary)] mb-3';
      this.list = document.createElement('div');
      this.list.id = 'recent-connections-list';
      this.list.className = 'space-y-2 max-h-[160px] overflow-y-auto custom-scrollbar pr-1';
      this.saved.append(title, this.list);
      form.append(this.saved);
    }
    this.remember.autocomplete = 'off';
    this.remember.classList.add('shrink-0');
    const label = document.querySelector<HTMLLabelElement>('label[for="remember-me"]')!;
    label.removeAttribute('data-i18n');
    const hint = localizedElement('span', 'local.sharedDevice');
    hint.id = 'local-remember-hint';
    label.replaceChildren(localizedElement('span', LOCAL_APP ? 'local.rememberDevice' : 'auth.remember'), hint);
    this.useNew.type = 'button';
    this.useNew.className = 'local-use-new text-xs text-primary underline';
    this.remember.parentElement!.after(this.useNew);
    this.useNew.addEventListener('click', () => this.clear());
    this.remember.addEventListener('change', () => this.syncSaveState());
    for (const id of ['host', 'port', 'username']) {
      document.getElementById(id)!.addEventListener('input', () => {
        if (this.selected || this.chosen) this.details?.fill({});
        this.clear();
      });
    }
    onDevicesChange(() => void this.refresh());
    if (LOCAL_APP) {
      setParentDetailsHandler(details => {
        if (!this.selected) this.details?.fill(details);
      });
      setParentResetHandler(() => {
        form.reset();
        this.details?.fill({});
        this.reset();
      });
    }
    this.reset();
    void this.refresh();
  }

  // Only the trusted, validated form submit starts progress. requestSubmit can also
  // be rejected by the browser or the activation guard without firing this path.
  async submit(connect: () => Promise<void>): Promise<void> {
    if (this.connectingCard) return;
    const card = this.submittingCard;
    if (!card) return connect();
    this.connectingCard = card;
    setDeviceConnecting(card.button, true);
    try {
      await connect();
    } finally {
      this.connectingCard = undefined;
      setDeviceConnecting(card.button, false);
    }
  }

  private readDetails(): DeviceDetails {
    if (!this.details) return {};
    return isParentDetailsHidden() ? getParentDeviceDetails() : this.details.read();
  }

  get usingSaved(): boolean { return !!this.selected; }

  private syncSaveState(): void {
    const rememberHidden = this.remember.parentElement!.hidden;
    if (this.details) this.details.fields.hidden = rememberHidden;
    const willSave = !this.selected && this.remember.checked && !rememberHidden;
    const connectLabel = document.querySelector<HTMLElement>('#connect-btn [data-i18n]');
    if (connectLabel) {
      const key = willSave ? (LOCAL_APP ? 'local.saveAndConnect' : 'auth.saveAndConnect') : 'auth.execute';
      connectLabel.dataset.i18n = key;
      connectLabel.textContent = t(key);
    }
  }

  private clear(): void {
    this.selected = undefined;
    this.chosen = undefined;
    this.remember.parentElement!.style.display = '';
    this.useNew.hidden = true;
    for (const id of ['auth-password-section', 'auth-key-section']) {
      document.getElementById(id)!.hidden = false;
    }
    this.syncSaveState();
  }

  reset(): void {
    this.clear();
    this.remember.checked = false;
    this.syncSaveState();
  }

  async refresh(): Promise<void> {
    const revision = ++this.revision;
    let rows: SavedDevice[];
    try {
      await migrateAnonymousDevices();
      rows = await savedDevices();
    } catch {
      // Private browsing may disable IndexedDB. Ordinary unsaved connections still work.
      if (revision !== this.revision) return;
      this.saved.hidden = !LOCAL_CARDS;
      this.list.replaceChildren(localizedElement('span', 'local.storageError'));
      return;
    }
    if (revision !== this.revision) return;
    this.saved.hidden = !LOCAL_CARDS && rows.length === 0;
    this.list.replaceChildren();
    if (LOCAL_CARDS && !rows.length) {
      const empty = localizedElement('span', 'local.noLan');
      empty.className = 'text-xs text-muted';
      this.list.append(empty);
    }
    const render = LOCAL_APP ? createDeviceCard : createRecentConnection;
    for (const row of rows) {
      const legacy = Boolean(row.secret && row.secret.v !== 2);
      const choose = () => {
        this.fill(row);
        this.details?.fill(row);
        this.chosen = { id: row.id, savedAt: row.savedAt, name: row.name, os: row.os };
        if (!row.secret) {
          this.syncSaveState();
          return;
        }
        if (legacy) {
          this.syncSaveState();
          // Only restore the endpoint. New authorization to save is opt-in.
          notify(t('local.reenter'), { variant: 'info' });
          document.getElementById(row.authMethod === 'password' ? 'password' : 'private-key')?.focus();
          return;
        }
        this.selected = { id: row.id, savedAt: row.savedAt, name: row.name };
        this.remember.parentElement!.style.display = 'none';
        this.useNew.hidden = false;
        this.syncSaveState();
        document.getElementById('auth-password-section')!.hidden = true;
        document.getElementById('auth-key-section')!.hidden = true;
        document.getElementById('connect-btn')!.focus();
      };
      const card = render(row, {
        select: LOCAL_CARDS ? undefined : choose,
        connect: legacy ? undefined : button => {
          if (this.connectingCard || document.querySelector<HTMLButtonElement>('#connect-btn')!.disabled) return;
          choose();
          this.submittingCard = { id: row.id, button };
          try {
            // Keep target validation, Turnstile, key unlock and SSH trust on the ordinary form path.
            this.remember.form?.requestSubmit();
          } finally {
            this.submittingCard = undefined;
          }
        },
        edit: legacy ? undefined : () => editDevice(row, () => {
          if (this.selected?.id === row.id) this.clear();
          void this.refresh();
        }, LOCAL_APP ? 'devices' : 'anonymous'),
        remove: async () => {
          if (!await removeDevice(row)) return;
          if (this.selected?.id === row.id) this.clear();
          await this.refresh();
        },
      });
      // Locale or vault updates can replace the button during a dial.
      if (!legacy && this.connectingCard?.id === row.id) {
        this.connectingCard.button = card.querySelector<HTMLButtonElement>('.local-saved-connect')!;
        setDeviceConnecting(this.connectingCard.button, true);
      }
      this.list.append(card);
    }
  }

  // Wait for a successful save before probing. A temporary login never triggers an exec.
  private afterLogin(pending?: PendingDevice, device?: Pick<SavedDevice, 'id' | 'savedAt'>): FirstShellReady {
    return async (detectOS, onSave) => {
      if (pending) {
        try {
          await saveDevice(pending);
          await this.refresh();
          if (onSave) onSave('local.savedOk');
          else notify(t('local.savedOk'), { variant: 'success' });
        } catch {
          if (onSave) onSave('local.storageError');
          else notify(t('local.storageError'), { variant: 'danger' });
          return;
        }
      }
      if (device) detectOS?.(os => {
        void rememberDeviceOS(device, os).catch(() => { /* Metadata is optional. */ });
      });
    };
  }

  async prepare(target: LocalTarget, entered: string): Promise<LocalLogin | null> {
    const selected = this.selected;
    const save = !selected && this.remember.checked;
    const details = this.readDetails();
    const detailsKey = save ? JSON.stringify(details) : '';
    const chosen = this.chosen;
    const label = LOCAL_APP ? selected?.name || details.name || chosen?.name : undefined;
    const site = localSite();
    try {
      let value = entered;
      let saveDetails = details;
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
      } else if (save) {
        await migrateAnonymousDevices();
        const existing = await currentDevice(target);
        if (existing && !await confirmAction({
          title: t('local.replace'), message: deviceLabel(existing), variant: 'warning',
        })) return null;
        // Replacing an anonymous credential must not clear metadata edited in User Space.
        if (!LOCAL_APP && existing) saveDetails = { name: existing.name, tags: existing.tags };
      }

      const result = await prepareLogin(target, value);
      if (!result) return null;
      const pending = save ? await sealDevice(site, target, entered, saveDetails) : undefined;
      if (chosen !== this.chosen || selected !== this.selected || save !== (!selected && this.remember.checked) ||
          (save && JSON.stringify(this.readDetails()) !== detailsKey)) return null;
      const source = pending?.row ?? (selected || target.authMethod === 'none' ? chosen : undefined);
      const identify = LOCAL_APP && source && !isDetectedOS(source.os) && source.id === deviceId(site, target)
        ? { id: source.id, savedAt: source.savedAt } : undefined;
      if (pending || identify) result.onFirstShellReady = this.afterLogin(pending, identify);
      if (label) result.label = label;
      return result;
    } catch {
      notify(t('local.storageError'), { variant: 'danger' });
      return null;
    }
  }
}
