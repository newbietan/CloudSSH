import { migrateAnonymousDevices } from './anonymous-devices';
import { createDeviceCard, deviceName, deviceTitle } from './device-card';
import { editDevice } from './device-fields';
import { t } from './i18n';
import { removeDevice } from './local-device-form';
import { supportsLocalDevice } from './local-platform';
import { mountLocalDevice } from './local-setup';
import { onDevicesChange, type SavedDevice, savedDevices } from './local-vault';
import { notify } from './ui-feedback';

/** Only site-origin anonymous records may participate in cloud-page sorting.
 * LAN cards render in a separate origin, never as parent-owned server data. */
export class BrowserDevices {
  private toggle = document.querySelector<HTMLInputElement>('#show-local-devices')!;
  private host = document.getElementById('server-local-cards')!;
  private rows: SavedDevice[] = [];
  private revision = 0;
  private unmount?: () => void;

  constructor(private signal: AbortSignal, private render: () => void,
    private connect: (row: SavedDevice) => Promise<void>) {
    this.toggle.checked = false;
    this.toggle.addEventListener('change', () => {
      this.stop();
      if (this.enabled) {
        void this.refresh();
        if (supportsLocalDevice()) {
          const content = document.createElement('div');
          this.host.replaceChildren(content);
          this.host.hidden = false;
          this.unmount = mountLocalDevice(content, this.host, 'cards');
        }
      }
      this.render();
    }, { signal });
    onDevicesChange(() => { if (this.enabled) void this.refresh(); }, signal);
    signal.addEventListener('abort', () => this.stop(), { once: true });
  }

  get enabled(): boolean { return !this.signal.aborted && this.toggle.checked; }

  get hasAny(): boolean { return this.enabled && this.rows.length > 0; }

  get hasLocalHost(): boolean { return Boolean(this.unmount); }

  tags(): string[] {
    return this.enabled ? this.rows.flatMap(row => row.tags ?? []) : [];
  }

  private stop(): void {
    this.revision++;
    this.unmount?.();
    this.unmount = undefined;
    this.host.classList.remove('local-device-session', 'local-device-dialog');
    this.host.hidden = true;
    this.host.replaceChildren();
    this.rows = [];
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
    this.host.hidden = !this.unmount || (!active && (cloudOnly || !!query || !!selectedTag));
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
        button.disabled = true;
        try { await this.connect(row); }
        finally { button.disabled = false; }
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
