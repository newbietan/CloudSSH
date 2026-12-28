import { migrateAnonymousDevices } from './anonymous-devices';
import { createDeviceCard, deviceName, deviceTitle, setDeviceConnecting } from './device-card';
import { editDevice } from './device-fields';
import { t } from './i18n';
import { removeDevice } from './local-device-form';
import { supportsLocalDevice } from './local-platform';
import { type LocalDeviceMount, mountLocalDevice, resumeLocalSetup } from './local-setup';
import { onDevicesChange, type SavedDevice, savedDevices } from './local-vault';
import { notify } from './ui-feedback';

const SHOW_LOCAL_DEVICES_KEY = 'cloudssh_show_local_devices';

/** Only site-origin anonymous records may participate in cloud-page sorting.
 * LAN cards render in a separate origin, never as parent-owned server data. */
export class BrowserDevices {
  private toggle = document.querySelector<HTMLInputElement>('#show-local-devices')!;
  private host = document.getElementById('server-local-cards')!;
  private rows: SavedDevice[] = [];
  private revision = 0;
  private localMount?: LocalDeviceMount;
  private cardsEmpty = false;

  constructor(private signal: AbortSignal, private render: () => void,
    private connect: (row: SavedDevice) => Promise<void>) {
    try {
      this.toggle.checked = localStorage.getItem(SHOW_LOCAL_DEVICES_KEY) === 'true';
    } catch {
      this.toggle.checked = false;
    }
    this.toggle.addEventListener('change', () => {
      try {
        localStorage.setItem(SHOW_LOCAL_DEVICES_KEY, String(this.enabled));
      } catch { /* Storage may be blocked. Keep the choice for this page. */ }
      if (this.enabled) this.show(true);
      else this.stop(false);
      this.render();
    }, { signal });
    onDevicesChange(() => { if (this.enabled) void this.refresh(); }, signal);
    signal.addEventListener('abort', () => this.stop(true), { once: true });
    if (this.enabled) this.show();
    else resumeLocalSetup(signal);
  }

  private show(promptInstall = false): void {
    void this.refresh();
    if (!supportsLocalDevice()) return;
    this.host.hidden = false;
    if (this.localMount) return; // A hidden frame may still own an active terminal.
    const content = document.createElement('div');
    this.host.replaceChildren(content);
    this.cardsEmpty = false;
    this.localMount = mountLocalDevice(content, this.host, 'cards', {
      promptInstall,
      onCardsEmpty: empty => {
        if (this.cardsEmpty === empty) return;
        this.cardsEmpty = empty;
        this.render();
      },
    });
    this.localMount.onSessionsEmpty(() => {
      if (!this.enabled) this.stop(true);
    });
  }

  get enabled(): boolean { return !this.signal.aborted && this.toggle.checked; }

  get hasAny(): boolean { return this.enabled && this.rows.length > 0; }

  get hasLocalHost(): boolean { return this.enabled && !!this.localMount && !this.cardsEmpty; }

  tags(): string[] {
    return this.enabled ? this.rows.flatMap(row => row.tags ?? []) : [];
  }

  private stop(force: boolean): void {
    this.revision++;
    this.rows = [];
    this.host.classList.remove('local-device-session', 'local-device-dialog');
    this.host.hidden = true;
    if (force || !this.localMount?.hasActiveSessions()) {
      this.localMount?.dispose();
      this.localMount = undefined;
      this.host.replaceChildren();
    }
  }

  async refresh(): Promise<void> {
    if (!this.enabled) return;
    const revision = ++this.revision;
    try {
      await migrateAnonymousDevices();
      const rows = await savedDevices();
      if (revision !== this.revision) return;
      this.rows = rows;
    } catch {
      if (revision !== this.revision) return;
      this.rows = [];
      notify(t('local.storageError'), { variant: 'danger' });
    }
    this.render();
  }

  entries(query: string, selectedTag: string, cloudOnly: boolean) {
    // Never send a search term, tag filter or match count to the local origin.
    const active = this.host.classList.contains('local-device-session') ||
      this.host.classList.contains('local-device-dialog');
    this.host.hidden = !this.hasLocalHost || (!active && (cloudOnly || !!query || !!selectedTag));
    if (!this.enabled || cloudOnly) return [];
    const tagLower = selectedTag.toLocaleLowerCase();
    return this.rows.filter(row => {
      const matchesTag = !tagLower || (row.tags ?? []).some(tag => tag.toLocaleLowerCase() === tagLower);
      const matchesQuery = !query || [row.name ?? '', row.host, row.username, deviceName(row), ...(row.tags ?? [])]
        .some(value => value.toLocaleLowerCase().includes(query));
      return matchesTag && matchesQuery;
    }).map(device => ({
      device,
      name: deviceTitle(device),
      created_at: device.savedAt,
      updated_at: device.updatedAt ?? device.savedAt,
      last_connected_at: device.savedAt,
    }));
  }

  card(row: SavedDevice): HTMLElement {
    const legacy = Boolean(row.secret && row.secret.v !== 2);
    return createDeviceCard(row, {
      connect: legacy ? undefined : async button => {
        if (!this.enabled || button.disabled) return;
        setDeviceConnecting(button, true);
        try { await this.connect(row); }
        finally { setDeviceConnecting(button, false); }
      },
      edit: legacy ? undefined : () => {
        if (this.enabled) editDevice(row, () => void this.refresh());
      },
      remove: async () => {
        if (this.enabled && await removeDevice(row)) await this.refresh();
      },
    });
  }
}
