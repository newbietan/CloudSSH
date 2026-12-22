import { formatCompactTimestamp, formatTimestampWithRelative } from '../../src/server-memory-schema';
import { copyTextToClipboard } from './clipboard';
import { maskIPAddress } from './host-display';
import { getLocale, t } from './i18n';
import { LOCAL_APP } from './local-platform';
import type { LocalTarget, SavedDevice } from './local-vault';
import { serverOSIcon } from './os-icons';
import { regionLabel } from './regions';
import { notify } from './ui-feedback';

export function bindHostCopy(badge: HTMLElement | null, host: string): void {
  badge?.addEventListener('click', async () => {
    const ok = await copyTextToClipboard(host);
    if (!badge.isConnected) return;
    const ip = maskIPAddress(host) !== null;
    if (ok) {
      badge.classList.add('host-ip-copied');
      setTimeout(() => badge.classList.remove('host-ip-copied'), 800);
      notify(t(ip ? 'server.ipCopied' : 'server.hostCopied'), { variant: 'success', duration: 1500 });
    } else notify(t(ip ? 'server.ipCopyFailed' : 'server.hostCopyFailed'), { variant: 'danger' });
  });
}

function deviceAddress(row: LocalTarget): string {
  const host = row.host.includes(':') ? `[${row.host}]` : row.host;
  return `${row.username}@${host}`;
}

export function deviceName(row: LocalTarget): string {
  return `${deviceAddress(row)}:${row.port}`;
}

export function deviceTitle(row: Pick<SavedDevice, 'name' | 'host' | 'port' | 'username' | 'authMethod'>): string {
  // Unnamed site-origin connections use the same label as their terminal tab.
  return row.name || (LOCAL_APP ? deviceName(row) : `${row.username}@${row.host}`);
}

interface Actions {
  select?: () => void;
  connect?: (button: HTMLButtonElement) => void;
  edit?: () => void;
  remove: () => void;
}

export function setDeviceConnecting(button: HTMLButtonElement, busy: boolean): void {
  button.disabled = busy;
  button.setAttribute('aria-busy', String(busy));
  const icon = document.createElement('span');
  icon.setAttribute('aria-hidden', 'true');
  icon.className = busy ? 'app-loading-spinner' : 'material-symbols-outlined';
  if (!busy) icon.textContent = 'power_settings_new';
  const label = t(busy ? 'server.connecting' : 'common.connect');
  if (button.classList.contains('recent-connect')) {
    button.title = label;
    button.setAttribute('aria-label', label);
    button.replaceChildren(icon);
  } else button.replaceChildren(icon, label);
}

function bindConnect(button: HTMLButtonElement, connect: NonNullable<Actions['connect']>): void {
  button.addEventListener('click', event => {
    if (event.isTrusted && !document.hidden) connect(button);
  });
}

function authBadge(row: SavedDevice): string {
  return row.authMethod === 'none' ? 'NONE' : row.authMethod === 'publickey' ? 'KEY' : 'PWD';
}

/** Compact anonymous history; credentials and actions still use the shared vault. */
export function createRecentConnection(row: SavedDevice, actions: Actions): HTMLElement {
  const item = document.createElement('div');
  item.className = 'flex items-center text-xs px-2 py-1 border border-dim bg-surface/50 hover:bg-surface hover:border-[var(--accent)] transition-all';
  item.innerHTML = `
    <button type="button" class="local-saved-use flex items-center gap-1 sm:gap-2 min-w-0 mr-2 flex-1 py-1">
      <span class="material-symbols-outlined text-muted" aria-hidden="true">history</span>
      <span class="recent-connection-label text-on-surface flex min-w-0"></span>
      <span class="text-[9px] font-bold tracking-[0.05em] text-muted border border-dim px-1.5 shrink-0">${authBadge(row)}</span>
    </button>`;
  const label = item.querySelector<HTMLElement>('.recent-connection-label')!;
  // Keep the port visible even when two long, otherwise identical endpoints truncate.
  const address = document.createElement('span');
  address.className = 'truncate';
  address.textContent = deviceAddress(row);
  label.append(address, `:${row.port}`);
  label.title = deviceName(row);
  if (actions.select) item.querySelector('button')!.addEventListener('click', actions.select);

  const action = (className: string, title: string, icon: string) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `flex items-center justify-center w-7 h-7 shrink-0 text-muted ${className}`;
    button.title = title;
    button.setAttribute('aria-label', title);
    const symbol = document.createElement('span');
    symbol.className = 'material-symbols-outlined';
    symbol.setAttribute('aria-hidden', 'true');
    symbol.textContent = icon;
    button.append(symbol);
    item.append(button);
    return button;
  };
  if (actions.connect) {
    const connect = action('local-saved-connect recent-connect hover:text-primary', t('common.connect'), 'power_settings_new');
    bindConnect(connect, actions.connect);
  }
  if (actions.edit) {
    action('local-saved-edit hover:text-primary', t('common.edit'), 'edit').addEventListener('click', actions.edit);
  }
  action('local-saved-remove delete-history-btn hover:text-error', t('auth.removeHistory'), 'close')
    .addEventListener('click', actions.remove);
  return item;
}

// Present browser devices like server cards without giving them a cloud ID or
// any cloud management actions. Only fixed icons and trusted translations go into HTML.
export function createDeviceCard(row: SavedDevice, actions: Actions): HTMLElement {
  const card = document.createElement('div');
  card.className = 'server-card device-card p-5 relative group min-w-0';
  const auth = authBadge(row);
  const authIcon = row.authMethod === 'none' ? 'person' : row.authMethod === 'publickey' ? 'vpn_key' : 'password';
  const masked = maskIPAddress(row.host);
  const copyLabel = t(masked ? 'server.clickToCopyIP' : 'server.clickToCopyHost');
  const titleTag = actions.select ? 'button' : 'h3';
  card.innerHTML = `
    <div class="absolute top-0 left-0 w-full h-[2px] bg-gradient-to-r from-transparent via-[var(--border-strong)] to-transparent group-hover:via-[var(--accent)] transition-all duration-300"></div>
    <div class="flex items-start justify-between gap-2 mb-3">
      <div class="flex items-center gap-2 min-w-0 flex-1">
        ${serverOSIcon(LOCAL_APP ? row.os : null)}
        <${titleTag} class="server-card-title text-left text-sm font-bold text-primary tracking-[0.05em] truncate min-w-0"></${titleTag}>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <span class="device-badge shrink-0 text-[10px] font-bold tracking-[0.1em] border px-1.5 py-0.5">${t('local.title')}</span>
        <span class="shrink-0 text-[10px] font-bold tracking-[0.1em] text-muted border border-dim px-2 py-0.5 flex items-center gap-1">
          <span class="material-symbols-outlined" style="font-size:12px">${authIcon}</span>
          ${auth}
        </span>
      </div>
    </div>
    <div class="device-meta space-y-1.5 text-xs text-muted mb-4">
      <div class="server-card-meta-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('server.hostLabel')}</span>
        <button type="button" class="host-ip-badge server-host-badge min-w-0 truncate"></button>
      </div>
      <div class="server-card-meta-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('server.userLabel')}</span>
        <span class="device-user text-on-surface min-w-0 truncate"></span>
      </div>
      <div class="server-card-meta-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('server.transportMode')}</span>
        <span class="device-route text-on-surface min-w-0 truncate"></span>
      </div>
      <div class="server-card-meta-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('local.savedAt')}</span>
        <time class="text-on-surface min-w-0 truncate"></time>
      </div>
    </div>
    <div class="server-card-actions flex gap-2 pt-3 border-t border-[var(--border)]">
      <button type="button" class="local-saved-remove cyber-button py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center text-error border-[var(--error)] hover:bg-[var(--error)] hover:text-[var(--bg)]">
        <span class="material-symbols-outlined" style="font-size:14px">delete</span>
      </button>
    </div>`;
  const heading = card.querySelector<HTMLElement>('.server-card-title')!;
  heading.title = heading.textContent = deviceTitle(row);
  if (actions.select && heading instanceof HTMLButtonElement) {
    heading.type = 'button';
    heading.classList.add('local-saved-use');
    heading.addEventListener('click', actions.select);
  }
  const badge = card.querySelector<HTMLButtonElement>('.server-host-badge')!;
  badge.title = copyLabel;
  badge.setAttribute('aria-label', copyLabel);
  const display = masked ?? row.host;
  badge.textContent = (row.host.includes(':') ? '[' + display + ']' : display) + ':' + row.port;
  bindHostCopy(badge, row.host);
  card.querySelector('.device-user')!.textContent = row.username;
  card.querySelector('.device-route')!.textContent = LOCAL_APP ? t('local.lan') :
    t('local.anonymous') + ' · ' + regionLabel(row.region);
  const now = Date.now();
  const locale = getLocale();
  const time = card.querySelector('time')!;
  time.textContent = formatCompactTimestamp(row.savedAt, now, locale);
  time.title = formatTimestampWithRelative(row.savedAt, now, locale);
  if (row.tags?.length) {
    const tags = document.createElement('div');
    tags.className = 'device-tags flex flex-wrap gap-1 mt-3';
    for (const tag of row.tags) {
      const chip = document.createElement('span');
      chip.className = 'text-[9px] text-primary border border-[var(--border-strong)] px-1.5 py-0.5';
      chip.textContent = '#' + tag;
      tags.append(chip);
    }
    card.querySelector('.device-meta')!.append(tags);
  }
  const remove = card.querySelector<HTMLButtonElement>('.local-saved-remove')!;
  remove.title = t('common.delete');
  remove.setAttribute('aria-label', remove.title);
  remove.addEventListener('click', actions.remove);
  if (actions.edit) {
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'local-saved-edit cyber-button text-primary py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center';
    edit.title = t('common.edit');
    edit.setAttribute('aria-label', edit.title);
    edit.innerHTML = '<span class="material-symbols-outlined" style="font-size:14px">edit</span>';
    edit.addEventListener('click', actions.edit);
    remove.before(edit);
  }
  const connect = document.createElement('button');
  connect.type = 'button';
  connect.className = 'server-connect-button cyber-button text-primary flex-1 min-w-0 py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] uppercase flex items-center justify-center gap-1';
  if (actions.connect) {
    connect.classList.add('local-saved-connect');
    setDeviceConnecting(connect, false);
    bindConnect(connect, actions.connect);
  } else {
    connect.dataset.i18n = 'local.needsSave';
    connect.textContent = t('local.needsSave');
    if (actions.select) connect.addEventListener('click', actions.select);
    else connect.disabled = true;
  }
  card.querySelector('.server-card-actions')!.prepend(connect);
  return card;
}
