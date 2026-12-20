import { localizedElement, onLocaleChange } from './i18n';
import { supportsLocalDevice } from './local-platform';
import { mountLocalDevice } from './local-setup';

// The anonymous form persists encryptedCred only when Remember is checked.
// Project display fields only: no decryption, account IDs or server-model objects.
export function rememberedAnonymous(raw: string | null): string[] {
  try {
    const rows = JSON.parse(raw ?? '[]');
    if (!Array.isArray(rows)) return [];
    const entries: string[] = [];
    for (const row of rows.slice(0, 5)) {
      if (typeof row?.encryptedCred !== 'string' || !row.encryptedCred ||
          !['password', 'publickey', 'none'].includes(row.authMethod) ||
          typeof row.username !== 'string' || !row.username || typeof row.host !== 'string' ||
          !row.host || !Number.isInteger(row.port) || row.port < 1 || row.port > 65535) continue;
      const host = row.host.includes(':') ? `[${row.host}]` : row.host;
      entries.push(`${row.username}@${host}:${row.port}`);
    }
    return entries;
  } catch { return []; }
}

/** A separate, read-only section. Keep browser entries out of ServerConfig[],
 * the cloud search/index, permissions, connection actions or management routes. */
export function mountBrowserDevices(signal: AbortSignal): void {
  const section = document.getElementById('browser-devices');
  if (!section) return;
  const header = localizedElement('h2', 'local.browser');
  header.className = 'text-sm font-bold';
  const hint = localizedElement('span', 'local.readOnly');
  hint.className = 'text-muted text-xs';
  const group = document.createElement('div');
  group.className = 'flex flex-wrap items-center gap-2';
  group.append(header, hint);
  const anonymous = document.createElement('ul');
  anonymous.id = 'browser-anonymous';
  section.replaceChildren(group, anonymous);
  const desktop = supportsLocalDevice();
  const render = () => {
    let rows: string[] = [];
    try { rows = rememberedAnonymous(localStorage.getItem('cloudssh_recent_connections')); }
    catch { /* Browser storage may be disabled. */ }
    section.hidden = !desktop && !rows.length;
    anonymous.replaceChildren(...rows.map(value => {
      const line = document.createElement('li');
      line.className = 'flex items-center gap-3 text-xs mt-2';
      const label = document.createElement('span');
      label.className = 'truncate';
      label.textContent = label.title = value;
      const tag = localizedElement('span', 'local.anonymous');
      tag.className = 'text-muted shrink-0';
      line.append(label, tag);
      return line;
    }));
  };
  render();
  window.addEventListener('storage', event => {
    if (!event.key || event.key === 'cloudssh_recent_connections') render();
  }, { signal });
  let close: (() => void) | undefined;
  if (desktop) {
    const details = document.createElement('details');
    details.id = 'browser-local';
    const toggle = localizedElement('summary', 'local.saved');
    toggle.className = 'text-primary text-xs mt-2 cursor-pointer py-1';
    const content = document.createElement('div');
    details.append(toggle, content);
    section.append(details);
    details.addEventListener('toggle', () => {
      close?.();
      close = details.open ? mountLocalDevice(content, details, true) : undefined;
    }, { signal });
    // A language change must not re-probe the service on its own.
    const unbind = onLocaleChange(() => { details.open = false; });
    signal.addEventListener('abort', unbind, { once: true });
  }
  signal.addEventListener('abort', () => {
    close?.();
    section.replaceChildren();
    section.hidden = true;
  }, { once: true });
}
