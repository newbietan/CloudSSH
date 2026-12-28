import {
  type CredentialKind,
  type CredentialSummary,
  formatKeyTypeLabel,
  shortKeyFingerprint,
} from '../../src/credential-schema';
import {
  type RemindDaysBefore,
  type ServerExpiry,
  type ServerExpiryInput,
  evaluateExpiryStatus,
  isValidRemindDaysBefore,
} from '../../src/server-expiry-schema';
import { ExpiryFieldsControl, cycleLabelKey, localTodayIso } from './expiry-fields';
import { readApiJson } from './api-errors';
import { CredentialManager } from './credential-manager';
import { notifyServerRemoved, serverOwnerKey } from './server-removal';
import { agentSessionDraftKey } from './agent/session-draft';
import { type AppConfig, isInitialUser } from './app-bootstrap';
import { bindHostCopy } from './device-card';
import type { SavedDevice } from './local-vault';
import { isValidTunnelHostname, maskIPAddress } from './host-display';
import { getLocale, onLocaleChange, t } from './i18n';
import { confirmLocalClose, type LocalDeviceMount, mountLocalDevice } from './local-setup';
import { supportsLocalDevice } from './local-platform';
import { BrowserDevices } from './browser-devices';
import { serverOSIcon } from './os-icons';
import { parsePort } from './port';
import { bindPrivateKeyFile, preparePrivateKey } from './private-key-import';
import { requestCloudflareSshCertificate } from './cf-ssh-ca';
import { populateRegionSelect, regionLabel } from './regions';
import { ShareManager } from './share-manager';
import type { SSHHostInfo } from './terminal';
import type { SessionSocket } from './local-session';
import { SmartRouting } from './smart-routing';
import { requestRouteAccess } from './route-access';
import { confirmAction, notify } from './ui-feedback';
import {
  formatCompactTimestamp,
  formatTimestampWithRelative,
} from '../../src/server-memory-schema';
import { RDP_DEFAULT_PORT, isRdpId, type RdpCard, type RdpConnector, type RdpProfile } from '../../src/rdp-schema';
import { RdpManager } from './rdp-manager';
import { RdpConnectorSetup } from './rdp-connector-setup';

interface UserInfo {
  id: number;
  github_id: number;
  username: string;
  avatar_url: string | null;
}

export interface ServerConfig {
  id: number;
  user_id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'publickey' | 'none';
  route_fingerprint?: string | null;
  credential_id?: number | null;
  credential_name?: string | null;
  region?: string | null;
  inferred_hint?: string | null;
  tags: string[];
  /** 连接时检测到的远端操作系统（canonical key，如 ubuntu/debian/centos） */
  os?: string | null;
  jump_server_id?: number | null;
  transport_type?: 'direct' | 'cf_tunnel';
  cf_tunnel_host?: string | null;
  cf_access_client_id?: string | null;
  has_cf_access_client_secret?: boolean;
  /** Cloudflare Zero Trust SSH CA 团队标识（非空表示使用原生 SSH CA 短期证书认证） */
  cf_ssh_ca_team?: string | null;
  /** 最近连接成功的 Unix 毫秒时间戳 */
  last_connected_at?: number | null;
  /** 可选到期与自动续期配置 */
  expiry?: ServerExpiry | null;
  created_at: string;
  updated_at: string;
}

interface ServerSavePayload {
  name: string;
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'publickey' | 'none';
  tags: string[];
  credential?: string;
  credential_id?: number | null;
  region?: string;
  jump_server_id?: number | null;
  transport_type?: 'direct' | 'cf_tunnel';
  cf_tunnel_host?: string;
  cf_access_client_id?: string;
  cf_access_client_secret?: string;
  cf_ssh_ca_team?: string | null;
  expiry?: ServerExpiryInput | null;
}

interface ServerSaveResponse {
  inferred_hint?: string | null;
  _debug?: unknown;
}

export const SERVER_PAGE_SIZE = 6;
export const TABLET_SERVER_PAGE_SIZE = 6;
export const MOBILE_SERVER_PAGE_SIZE = 3;

export type ServerSortMode = 'recent' | 'updated' | 'created' | 'expiry' | 'name';
export const SERVER_SORT_STORAGE_KEY = 'cloudssh_server_sort';

export function resolveServerPageSize(viewportWidth: number, coarsePointer: boolean): number {
  if (viewportWidth < 768) return MOBILE_SERVER_PAGE_SIZE;
  if (viewportWidth <= 1180 && coarsePointer) return TABLET_SERVER_PAGE_SIZE;
  return SERVER_PAGE_SIZE;
}

function currentServerPageSize(): number {
  return resolveServerPageSize(window.innerWidth, window.matchMedia('(pointer: coarse)').matches);
}

export function normalizeTagsInput(value: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split(/[,，]/)) {
    const tag = part.trim().replace(/\s+/g, ' ').slice(0, 24);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 10) break;
  }
  return tags;
}

export function filterServers(
  servers: readonly ServerConfig[],
  query: string,
  selectedTag = ''
): ServerConfig[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();

  return servers.filter((server) => {
    const matchesQuery =
      !normalizedQuery ||
      [server.name, server.host, server.username, server.credential_name ?? ''].some((value) =>
        value.toLocaleLowerCase().includes(normalizedQuery)
      );
    const matchesTag =
      !selectedTag ||
      (server.tags || []).some(
        (tag) => tag.toLocaleLowerCase() === selectedTag.toLocaleLowerCase()
      );
    return matchesQuery && matchesTag;
  });
}

export function paginateServers<T>(
  servers: readonly T[],
  page: number,
  pageSize = SERVER_PAGE_SIZE
): { items: T[]; currentPage: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(servers.length / pageSize));
  const currentPage = Math.min(Math.max(1, Math.floor(page)), totalPages);
  const start = (currentPage - 1) * pageSize;
  return {
    items: servers.slice(start, start + pageSize),
    currentPage,
    totalPages,
  };
}

type SortableServer = {
  name: string;
  last_connected_at?: number | null;
  updated_at?: string | number | null;
  created_at?: string | number | null;
  expiry?: ServerExpiry | null;
};

function sortTimestamp(value: SortableServer['updated_at']): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (!value) return 0;
  // SSH uses SQLite datetime('now') (UTC); newer card metadata is Unix milliseconds.
  const normalizedDate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  return Date.parse(normalizedDate) || 0;
}

export function sortServers<T extends SortableServer>(
  servers: readonly T[],
  sortMode: ServerSortMode = 'recent',
  todayIso?: string
): T[] {
  const effectiveToday = sortMode === 'expiry' ? (todayIso ?? localTodayIso()) : '';
  return [...servers].sort((a, b) => {
    if (sortMode === 'name') return a.name.localeCompare(b.name);
    if (sortMode === 'expiry') {
      const evalA = evaluateExpiryStatus(a.expiry, effectiveToday);
      const evalB = evaluateExpiryStatus(b.expiry, effectiveToday);
      if (evalA && evalB) {
        const diff = evalA.daysLeft - evalB.daysLeft;
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      }
      if (evalA) return -1;
      if (evalB) return 1;
      return a.name.localeCompare(b.name);
    }
    if (sortMode === 'recent') {
      const byConnection = (b.last_connected_at ?? 0) - (a.last_connected_at ?? 0);
      if (byConnection) return byConnection;
    }
    const key = sortMode === 'created' ? 'created_at' : 'updated_at';
    return sortTimestamp(b[key]) - sortTimestamp(a[key]);
  });
}

/**
 * 用户空间 — 服务器列表管理组件
 */
export class ServerList {
  private user: UserInfo;
  private browserDevices: BrowserDevices;
  private servers: ServerConfig[] = [];
  private rdpProfiles: RdpCard[] = [];
  private listView: 'all' | 'ssh-picker' = 'all';
  private readonly rdp?: RdpManager;
  private readonly rdpConnector?: RdpConnectorSetup;
  private readonly modalEvents = new AbortController();
  private disposed = false;
  private modalKind: 'ssh' | 'rdp' = 'ssh';
  private localMount: LocalDeviceMount | null = null;
  private localModeActive = false;
  private rdpSaving = false;
  private sshSaving = false;
  private savedSshForm: string | null = null;
  private listState = {
    ssh: { generation: 0, loaded: false, failed: false, pending: false },
    rdp: { generation: 0, loaded: false, failed: false, pending: false },
  };
  private listAccessDenied = false;
  private resumeArmed = false;
  private lastResumeEventAt = 0;
  private pendingResumeCheck = false;
  private checkingOwner = false;
  private retryOwnerCheck = false;
  private onLogout: () => void;
  private routing?: SmartRouting;
  private readonly routingScope: string;
  private readonly routeDebug: boolean;
  private onConnect: (connection: string | SessionSocket, serverName: string, hostInfo?: SSHHostInfo) => void;
  private editingServerId: number | null = null;
  private editingOriginalAuthMethod: ServerConfig['auth_method'] | null = null;
  private editingOriginalCredentialId: number | null = null;
  private modalSelectedCredentialId: number | null = null;
  private modalFallbackCredentialName: string | null = null;
  private credentials: CredentialSummary[] = [];
  private readonly credentialManager: CredentialManager;
  /** 入口隐藏时保留已存团队标识，避免普通编辑把 cf_ssh_ca_team 清成 null。 */
  private editingOriginalCfTeam: string | null = null;
  private editingOriginalExpiry: ServerExpiry | null = null;
  private sshExpiryControl?: ExpiryFieldsControl;
  private remindDaysBefore: RemindDaysBefore = 1;
  private expiryFilterOnly = false;
  private modalAuthMode: 'password' | 'key' | 'none' | 'cf_ca' = 'password';
  private modalTransportMode: 'direct' | 'cf_tunnel' = 'direct';
  private modalGeneration = 0;
  private resetKeyPicker?: () => void;
  private clearCfAccessClientSecret = false;
  private searchQuery = '';
  private selectedTag = '';
  private sortMode: ServerSortMode = 'recent';
  private currentPage = 1;
  private pageSize = currentServerPageSize();
  private sharingEnabled = false;
  /** 与连接表单一致：只有 Cloudflare Access 登录才显示 SSH CA 入口。 */
  private cfSshCaEnabled = false;
  private readonly shareManager = new ShareManager();

  constructor(
    user: UserInfo,
    onLogout: () => void,
    onConnect: (connection: string | SessionSocket, serverName: string, hostInfo?: SSHHostInfo) => void,
    config: AppConfig,
    onBrowserConnect: (row: SavedDevice, signal: AbortSignal) => Promise<void>,
    private readonly openRdp?: (id: string) => void,
  ) {
    this.user = user;
    this.routingScope = `${config.authMode}:${serverOwnerKey(user)}:${user.id}`;
    this.routeDebug = config.routeDebug === true;
    this.initSmartRouting();
    window.addEventListener('cloudssh:smart-routing-enabled', () => this.initSmartRouting(), {
      signal: this.modalEvents.signal,
    });
    window.addEventListener('storage', (event) => {
      if (event.key === 'cloudssh_smart_routing_disabled' && event.newValue !== 'true') {
        this.initSmartRouting();
      }
    }, { signal: this.modalEvents.signal });
    this.browserDevices = new BrowserDevices(this.modalEvents.signal, () => {
      this.currentPage = 1;
      this.renderServerGrid();
    }, row => onBrowserConnect(row, this.modalEvents.signal));
    this.onLogout = onLogout;
    this.onConnect = onConnect;
    this.sharingEnabled = config.sshSharingEnabled === true;
    this.cfSshCaEnabled = config.authMode === 'cf_access';
    this.credentialManager = new CredentialManager({
      onChanged: (items, createdId) => this.handleCredentialsChanged(items, createdId),
      onFilterServers: (credentialName) => this.applySearchFilter(credentialName),
    });
    const fields = document.querySelector<HTMLFieldSetElement>('#server-rdp-fields');
    if (config.rdpEnabled === true && fields) {
      if (config.rdpConnectorEnabled === true) this.rdpConnector = new RdpConnectorSetup(
        id => { if (!this.disposed && this.allowWindows) this.openRdp?.(id); },
        () => { void this.fetchRdpProfiles(); }, config.rdpConnectorPreview === true);
      this.rdp = new RdpManager(fields, () => this.syncModalSubmit(), !!this.rdpConnector,
        row => { if (!this.disposed) this.rdpConnector?.open(row, false); });
    }
    const sshExpiryContainer = document.getElementById('server-ssh-expiry-section');
    if (sshExpiryContainer) {
      this.sshExpiryControl = new ExpiryFieldsControl(sshExpiryContainer, 'ssh', () => this.syncModalSubmit());
    }
    try {
      const savedSort = localStorage.getItem(SERVER_SORT_STORAGE_KEY) as ServerSortMode | null;
      if (savedSort && ['recent', 'updated', 'created', 'expiry', 'name'].includes(savedSort)) {
        this.sortMode = savedSort;
      }
    } catch {
      /* ignore */
    }
    const unbindLocale = onLocaleChange(() => this.renderServerGrid());
    this.modalEvents.signal.addEventListener('abort', unbindLocale, { once: true });
    this.init();
  }

  disposeRdp(): void {
    this.disposed = true;
    this.modalEvents.abort();
    this.servers = [];
    this.rdpProfiles = [];
    this.credentials = [];
    const grid = document.getElementById('server-grid');
    grid?.classList.remove('invisible');
    grid?.replaceChildren();
    document.getElementById('server-list-notice')?.classList.add('hidden');
    document.getElementById('server-expiry-banner')?.classList.add('hidden');
    this.expiryFilterOnly = false;
    this.setAccountControlsDisabled(false);
    this.credentialManager.dispose();
    this.shareManager.dispose();
    this.rdp?.dispose();
    this.rdpConnector?.dispose();
    this.closeLocalDevice(true);
    this.hideModal();
  }

  private async init(): Promise<void> {
    this.setAccountControlsDisabled(false);
    this.renderUserInfo();
    this.bindEvents();
    this.applyCfSshCaAvailability();
    this.renderSkeletonGrid();
    void this.fetchReminderLeadDays();
    await this.fetchServers();

    // 设置用户空间的版权年份
    const yearSpan = document.getElementById('user-copyright-year');
    if (yearSpan) yearSpan.textContent = new Date().getFullYear().toString();
  }

  setRemindDaysBefore(days: RemindDaysBefore): void {
    if (this.disposed || this.remindDaysBefore === days) return;
    this.remindDaysBefore = days;
    this.renderServerGrid();
  }

  private async fetchReminderLeadDays(): Promise<void> {
    try {
      const res = await fetch('/api/user/expiry-reminders', {
        cache: 'no-store',
        signal: AbortSignal.any([this.modalEvents.signal, AbortSignal.timeout(5000)]),
      });
      if (!res.ok || this.disposed) return;
      const data = (await res.json()) as { remind_days_before?: unknown };
      if (!this.disposed && isValidRemindDaysBefore(data?.remind_days_before)) {
        if (this.remindDaysBefore !== data.remind_days_before) {
          this.remindDaysBefore = data.remind_days_before;
          this.renderServerGrid();
        }
      }
    } catch {
      /* 默认提前 1 天，读取失败不阻塞服务器列表 */
    }
  }

  refreshPageSize(): void {
    const nextPageSize = currentServerPageSize();
    if (nextPageSize === this.pageSize) return;
    this.pageSize = nextPageSize;
    this.currentPage = 1;
    this.renderServerGrid();
  }

  /** 用户切回主页或重新展示时调用：先使用内存状态即时重排，再静默拉取后台最新数据同步 */
  async refresh(view: 'all' | 'ssh-picker' = 'all'): Promise<void> {
    this.listView = view;
    void this.browserDevices.refresh();
    this.renderServerGrid();
    await this.fetchServers();
  }

  /** 连接后由 os_detected 消息回调：更新某台服务器的操作系统并即时重渲染图标 */
  updateServerOS(serverId: number, os: string | null): void {
    const server = this.servers.find((s) => s.id === serverId);
    if (!server || server.os === os) return;
    server.os = os;
    this.renderServerGrid();
  }

  // ==================== 渲染用户信息 ====================

  private renderUserInfo(): void {
    const container = document.getElementById('user-info');
    if (!container) return;

    container.innerHTML = '';
    if (this.user.avatar_url) {
      const img = document.createElement('img');
      // GitHub's public avatar endpoint supports CORS. An isolated account page must not rely on no-cors embedding.
      if (window.crossOriginIsolated) img.crossOrigin = 'anonymous';
      img.src = this.user.avatar_url;
      img.alt = this.user.username;
      img.className = 'user-avatar w-8 h-8';
      container.appendChild(img);
    } else {
      // 本地管理员（密码模式）无头像：首字母回退块，复用同款描边样式
      const fallback = document.createElement('span');
      fallback.className =
        'user-avatar w-8 h-8 flex items-center justify-center text-[11px] font-bold text-muted select-none';
      fallback.textContent = (this.user.username || 'A').slice(0, 1).toUpperCase();
      fallback.setAttribute('aria-hidden', 'true');
      container.appendChild(fallback);
    }
    const span = document.createElement('span');
    span.className = 'text-xs font-bold tracking-[0.1em] text-muted';
    span.textContent = this.user.username;
    container.appendChild(span);
  }

  // ==================== 事件绑定 ====================

  private bindEvents(): void {
    const events = { signal: this.modalEvents.signal };
    if (window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(display-mode: standalone)').matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this.resumeArmed = true;
          return;
        }
        void this.refreshOnResume('visibility');
      }, events);
      window.addEventListener('pageshow', (event) => {
        if (event.persisted) void this.refreshOnResume('pageshow');
      }, events);
    }
    this.resetKeyPicker = bindPrivateKeyFile(document.getElementById('server-key-picker')!,
      document.querySelector<HTMLTextAreaElement>('#server-private-key')!, 'server-private-key-file', this.modalEvents.signal);
    // 退出登录
    document.getElementById('logout-btn')?.addEventListener('click', () => this.logout(), events);

    // 凭据库按钮
    document
      .getElementById('credentials-btn')
      ?.addEventListener('click', () => {
        if (this.listAccessDenied) return;
        void this.credentialManager.open();
      }, events);

    // 添加服务器按钮
    document
      .getElementById('add-server-btn')
      ?.addEventListener('click', () => this.showModal('add'), events);
    document
      .getElementById('empty-add-btn')
      ?.addEventListener('click', () => this.showModal('add'), events);

    const searchInput = document.getElementById('server-search') as HTMLInputElement | null;
    const clearSearchButton = document.getElementById('server-search-clear');
    searchInput?.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      this.currentPage = 1;
      this.renderServerGrid();
    }, events);
    clearSearchButton?.addEventListener('click', () => {
      this.searchQuery = '';
      this.currentPage = 1;
      if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
      }
      this.renderServerGrid();
    }, events);

    (document.getElementById('server-tag-filter') as HTMLSelectElement | null)?.addEventListener(
      'change',
      (event) => {
        this.selectedTag = (event.target as HTMLSelectElement).value;
        this.currentPage = 1;
        this.renderServerGrid();
      },
      events
    );
    const sortSelect = document.getElementById('server-sort') as HTMLSelectElement | null;
    if (sortSelect) {
      sortSelect.value = this.sortMode;
      sortSelect.addEventListener('change', () => {
        const mode = sortSelect.value as ServerSortMode;
        if (['recent', 'updated', 'created', 'expiry', 'name'].includes(mode)) {
          this.sortMode = mode;
          try {
            localStorage.setItem(SERVER_SORT_STORAGE_KEY, mode);
          } catch {
            /* ignore */
          }
          this.currentPage = 1;
          this.renderServerGrid();
        }
      }, events);
    }
    document.getElementById('server-expiry-banner-filter')?.addEventListener('click', () => {
      this.expiryFilterOnly = !this.expiryFilterOnly;
      this.currentPage = 1;
      this.renderServerGrid();
    }, events);
    document.getElementById('server-page-prev')?.addEventListener('click', () => {
      this.currentPage--;
      this.renderServerGrid();
    }, events);
    document.getElementById('server-page-next')?.addEventListener('click', () => {
      this.currentPage++;
      this.renderServerGrid();
    }, events);

    document.getElementById('server-list-retry')?.addEventListener('click', () => {
      if (this.listAccessDenied) { location.reload(); return; }
      if (this.retryOwnerCheck) { void this.refreshOnResume('retry'); return; }
      for (const kind of ['ssh', 'rdp'] as const) {
        if (this.listState[kind].failed && !this.listState[kind].pending) void this.fetchList(kind);
      }
    }, events);

    // Modal 关闭
    const dismiss = async () => {
      const generation = this.modalGeneration;
      if (document.getElementById('server-modal')?.classList.contains('local-device-session') &&
          !await confirmLocalClose()) return;
      if (this.modalGeneration === generation) this.hideModal();
    };
    document.getElementById('modal-close-btn')?.addEventListener('click', dismiss, events);
    document.getElementById('modal-backdrop')?.addEventListener('click', dismiss, events);
    document.getElementById('server-modal')?.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        void dismiss();
      }
    }, events);

    // Modal 提交与当前表单状态。RDP 字段由 RdpManager 同步。
    const form = document.getElementById('server-form');
    for (const event of ['input', 'change']) form?.addEventListener(event, () => {
      if (this.localModeActive) {
        const name = (document.getElementById('server-name') as HTMLInputElement | null)?.value ?? '';
        const tags = (document.getElementById('server-tags') as HTMLInputElement | null)?.value ?? '';
        this.localMount?.syncDetails(name, tags);
        return;
      }
      if (this.modalKind === 'ssh') this.syncModalSubmit();
    }, events);
    form?.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.disposed || this.localModeActive) return;
      if (this.modalKind === 'rdp') void this.saveRdp();
      else void this.handleSubmit();
    }, events);
    for (const [id, kind] of [['server-kind-linux', 'ssh'], ['server-kind-windows', 'rdp']] as const) {
      const button = document.getElementById(id);
      button?.addEventListener('click', () => {
        const submit = document.querySelector<HTMLButtonElement>('#server-submit-btn');
        if (this.allowWindows && (!submit?.disabled || this.localModeActive) && !this.disposed && this.modalKind !== kind) {
          this.setModalKind(kind);
        }
      }, events);
    }

    document.getElementById('server-empty-password')?.addEventListener('change', () => {
      this.setModalAuthMode(this.modalAuthMode);
    }, events);

    // Modal 凭据来源选择与快捷管理
    document.getElementById('server-credential-source')?.addEventListener(
      'change',
      (event) => {
        const raw = (event.target as HTMLSelectElement).value;
        const parsed = raw ? Number(raw) : null;
        this.modalSelectedCredentialId =
          parsed !== null && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
        this.syncCredentialSourceUI();
        this.syncModalSubmit();
      },
      events
    );
    document.getElementById('server-credential-manage-btn')?.addEventListener(
      'click',
      () => {
        const currentKind: CredentialKind = this.modalAuthMode === 'key' ? 'publickey' : 'password';
        const hasAnyOfKind = this.credentials.some((c) => c.kind === currentKind);
        void this.credentialManager.open(
          hasAnyOfKind ? undefined : { createKind: currentKind, closeAfterCreate: true }
        );
      },
      events
    );

    // Modal 认证方式切换
    document
      .getElementById('modal-auth-tab-password')
      ?.addEventListener('click', () => this.setModalAuthMode('password'), events);
    document
      .getElementById('modal-auth-tab-key')
      ?.addEventListener('click', () => this.setModalAuthMode('key'), events);
    document
      .getElementById('modal-auth-tab-cf-ca')
      ?.addEventListener('click', () => this.setModalAuthMode('cf_ca'), events);
    document
      .getElementById('modal-auth-tab-none')
      ?.addEventListener('click', () => this.setModalAuthMode('none'), events);
    document
      .getElementById('modal-transport-tab-direct')
      ?.addEventListener('click', () => this.setModalTransportMode('direct'), events);
    document
      .getElementById('modal-transport-tab-tunnel')
      ?.addEventListener('click', () => this.setModalTransportMode('cf_tunnel'), events);
    document.getElementById('modal-transport-tab-local')?.addEventListener('click', () => {
      this.openLocalDevice();
    }, events);
    document
      .getElementById('server-jump-host')
      ?.addEventListener('change', () => this.updateRegionControls(), events);
    document.getElementById('server-cf-access-toggle')?.addEventListener('click', () => {
      const fields = document.getElementById('server-cf-access-fields');
      this.setCfAccessFieldsOpen(fields?.classList.contains('hidden') ?? true);
    }, events);
    document
      .getElementById('server-cf-clear-secret-btn')
      ?.addEventListener('click', () => this.handleClearCfSecret(), events);
    document.getElementById('server-cf-client-secret')?.addEventListener('input', () => {
      this.clearCfAccessClientSecret = false;
      const statusEl = document.getElementById('server-cf-secret-status');
      if (statusEl) {
        statusEl.textContent = '';
        statusEl.classList.add('hidden');
      }
    }, events);
  }

  // ==================== 数据获取 ====================

  private async checkOwner(): Promise<'same' | 'changed' | 'unavailable'> {
    try {
      const response = await fetch('/api/auth/me', {
        cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([this.modalEvents.signal, AbortSignal.timeout(5000)]),
      });
      if (response.status === 401 || response.status === 403) return 'changed';
      if (!response.ok) return 'unavailable';
      const owner: unknown = await response.json();
      if (!isInitialUser(owner)) return 'unavailable';
      return owner.id === this.user.id && serverOwnerKey(owner) === serverOwnerKey(this.user) ? 'same' : 'changed';
    } catch { return 'unavailable'; }
  }

  private setAccountControlsDisabled(disabled: boolean): void {
    const selectors = [
      '#add-server-btn', '#empty-add-btn', '#credentials-btn',
      '#ai-config-btn', '#expiry-reminder-btn', '[data-mcp-open]', '#mobile-shortcuts-config-btn', '#admin-github-binding-btn',
    ];
    for (const selector of selectors) {
      const button = document.querySelector<HTMLButtonElement>(selector);
      if (button) button.disabled = disabled;
    }
  }

  private async refreshOnResume(source: 'visibility' | 'pageshow' | 'retry' = 'visibility'): Promise<void> {
    if (this.disposed || this.listAccessDenied) return;
    const now = Date.now();
    const { ssh, rdp } = this.listState;
    if (this.checkingOwner) {
      if (source !== 'retry' && this.resumeArmed) this.pendingResumeCheck = true;
      return;
    }
    if (source === 'visibility' && !this.resumeArmed) return;
    // BFCache restores may fire visibilitychange and pageshow back-to-back for one resume.
    if (source === 'pageshow' && !this.resumeArmed && now - this.lastResumeEventAt < 500) return;
    if (ssh.pending || rdp.pending) {
      if (source !== 'retry' && this.resumeArmed) this.pendingResumeCheck = true;
      return;
    }
    const edit = this.modalGeneration;
    const onList = () => !this.disposed && !this.listAccessDenied && document.visibilityState === 'visible' &&
      edit === this.modalGeneration && !this.sshSaving && !this.rdpSaving &&
      !!document.querySelector('#app:not([hidden]) #user-space-section:not(.hidden)') &&
      !document.querySelector('dialog[open], .responsive-modal:not(.hidden), #server-grid .removing, #server-grid button:disabled');
    if (!onList()) return;

    this.resumeArmed = false;
    this.pendingResumeCheck = false;
    this.lastResumeEventAt = now;
    const sshGeneration = ssh.generation;
    const rdpGeneration = rdp.generation;
    const grid = document.getElementById('server-grid');
    grid?.classList.add('invisible');
    this.checkingOwner = true;
    const owner = await this.checkOwner();
    this.checkingOwner = false;
    if (this.disposed) return;
    grid?.classList.remove('invisible');
    // Never drop a confirmed account change even if the page moved back to background or opened a dialog.
    if (owner === 'changed') {
      this.retryOwnerCheck = false;
      this.clearLists(true);
      this.renderServerGrid();
      return;
    }
    if (this.pendingResumeCheck && document.visibilityState === 'visible') {
      this.pendingResumeCheck = false;
      void this.refreshOnResume('visibility');
      return;
    }
    if (!onList() || ssh.generation !== sshGeneration || rdp.generation !== rdpGeneration) return;
    this.retryOwnerCheck = owner === 'unavailable';
    if (owner !== 'same') {
      // Temporary network errors hide unverified cards, but allow a retry without losing open SSH tabs.
      this.clearLists(false);
      this.renderServerGrid();
      return;
    }
    await this.fetchServers(onList);
    if (this.pendingResumeCheck && document.visibilityState === 'visible') {
      this.pendingResumeCheck = false;
      void this.refreshOnResume('visibility');
    }
  }

  private clearLists(accessDenied: boolean): void {
    this.listAccessDenied = accessDenied;
    if (accessDenied) {
      this.hideModal();
      this.credentialManager.close();
      this.shareManager.dispose();
      this.setAccountControlsDisabled(true);
      const userInfo = document.getElementById('user-info');
      if (userInfo) userInfo.replaceChildren();
    }
    this.servers = [];
    void this.routing?.refresh();
    this.rdpProfiles = [];
    for (const kind of ['ssh', 'rdp'] as const) {
      this.listState[kind].loaded = false;
      this.listState[kind].failed = kind === 'ssh' || !!this.rdp;
    }
  }

  // Only the terminal's + picker excludes desktops. Background tabs alone must
  // not change normal User Space. Apply the view before filtering and pagination.
  private get allowWindows(): boolean {
    return !!this.rdp && this.listView === 'all';
  }

  private async fetchServers(onList?: () => boolean): Promise<void> {
    await Promise.all([this.fetchList('ssh', onList), this.fetchList('rdp', onList)]);
  }

  fetchRdpProfiles(): Promise<void> { return this.fetchList('rdp'); }

  private async fetchList(kind: 'ssh' | 'rdp', onList?: () => boolean): Promise<void> {
    if (this.disposed || this.listAccessDenied || (kind === 'rdp' && !this.allowWindows)) return;
    if (this.retryOwnerCheck) return this.refreshOnResume('retry');
    const state = this.listState[kind];
    const generation = ++state.generation;
    const current = () => !this.disposed && !this.listAccessDenied && generation === state.generation && (!onList || onList());
    state.pending = true;
    if (state.failed) this.renderListNotice();
    try {
      const signal = AbortSignal.any([this.modalEvents.signal, AbortSignal.timeout(10000)]);
      if (kind === 'ssh') {
        const res = await fetch('/api/servers', { cache: 'no-store', signal });
        if (!res.ok) throw res;
        const rows = await res.json() as ServerConfig[];
        if (!current()) return;
        if (onList && rows.some(row => row.user_id !== this.user.id)) {
          this.clearLists(true);
          return;
        }
        this.servers = rows.map(server => ({ ...server, tags: Array.isArray(server.tags) ? server.tags : [] }));
        void this.routing?.refresh();
      } else {
        const rows = await this.rdp!.list(signal);
        if (!current()) return;
        this.rdpProfiles = rows;
      }
      state.loaded = true;
      state.failed = false;
    } catch (error) {
      if (!current()) return;
      state.failed = true;
      // Never keep the previous account's cards on an explicit authentication/permission failure.
      if (error instanceof Response && (error.status === 401 || error.status === 403)) {
        this.clearLists(true);
      }
    } finally {
      if (!this.disposed && generation === state.generation) {
        state.pending = false;
        if (!onList || onList() || this.listAccessDenied) this.renderServerGrid();
      }
    }
  }

  private renderListNotice(): void {
    const failed = (['ssh', 'rdp'] as const).filter(kind =>
      (kind === 'ssh' || this.allowWindows) && this.listState[kind].failed
    );
    const status = document.getElementById('server-list-status');
    if (!status) return;
    const message = this.listAccessDenied ? t('server.listSessionChanged') : failed.map(kind =>
      t(this.listState[kind].loaded ? 'server.listStale' : 'server.listUnavailable', { kind: kind === 'ssh' ? 'SSH' : 'Windows' })
    ).join(' ');
    if (status.textContent !== message) status.textContent = message;
    status.parentElement?.classList.toggle('hidden', !this.listAccessDenied && !failed.length);
    const retry = document.querySelector<HTMLButtonElement>('#server-list-retry');
    if (retry) retry.disabled = !this.listAccessDenied && failed.every(kind => this.listState[kind].pending);
  }

  private applyCfSshCaAvailability(): void {
    document
      .getElementById('modal-auth-tab-cf-ca')
      ?.classList.toggle('hidden', !this.cfSshCaEnabled);
  }

  // ==================== 渲染服务器卡片 ====================

  private renderServerGrid(): void {
    if (this.disposed) return;
    const grid = document.getElementById('server-grid');
    const emptyState = document.getElementById('empty-state');
    const searchWrapper = document.getElementById('server-search-wrapper');
    const searchEmptyState = document.getElementById('server-search-empty');
    const clearSearchButton = document.getElementById('server-search-clear');
    const tagFilterWrapper = document.getElementById('server-tag-filter-wrapper');
    const tagFilter = document.getElementById('server-tag-filter') as HTMLSelectElement | null;
    const pagination = document.getElementById('server-pagination');
    if (!grid || !emptyState || !searchWrapper || !searchEmptyState) return;
    this.renderListNotice();
    grid.removeAttribute('aria-busy');

    // The device switch must be reachable even with no cloud servers.
    searchWrapper.classList.toggle('hidden', this.listAccessDenied);
    const query = this.searchQuery.trim().toLocaleLowerCase();
    const profiles = this.allowWindows ? this.rdpProfiles : [];
    const allTags = [...new Set([
      ...this.servers.flatMap((server) => server.tags || []),
      ...profiles.flatMap((profile) => profile.tags || []),
      ...(this.listAccessDenied ? [] : this.browserDevices.tags()),
    ])].sort((a, b) => a.localeCompare(b));
    if (this.selectedTag && !allTags.includes(this.selectedTag)) this.selectedTag = '';
    const devices = this.browserDevices.entries(query, this.selectedTag, this.expiryFilterOnly || this.listAccessDenied);
    const hasAnyItem = this.servers.length > 0 || profiles.length > 0 || this.browserDevices.hasAny;
    if (!hasAnyItem && !query) {
      grid.innerHTML = '';
      document.getElementById('server-device-filter')?.classList.remove('hidden');
      clearSearchButton?.classList.add('hidden');
      tagFilterWrapper?.classList.add('hidden');
      document.getElementById('server-expiry-banner')?.classList.add('hidden');
      this.expiryFilterOnly = false;
      pagination?.classList.add('hidden');
      pagination?.classList.remove('flex');
      searchEmptyState.classList.add('hidden');
      searchEmptyState.classList.remove('flex');
      const listed = (s: typeof this.listState.ssh) => s.loaded && !s.failed;
      const confirmedEmpty = !this.listAccessDenied && !this.browserDevices.hasLocalHost && listed(this.listState.ssh) && (!this.allowWindows || listed(this.listState.rdp));
      emptyState.classList.toggle('hidden', !confirmedEmpty);
      emptyState.classList.toggle('flex', confirmedEmpty);
      return;
    }

    emptyState.classList.add('hidden');
    emptyState.classList.remove('flex');
    clearSearchButton?.classList.toggle('hidden', this.searchQuery.length === 0);

    tagFilterWrapper?.classList.toggle('hidden', allTags.length === 0);
    if (tagFilter) {
      tagFilter.replaceChildren(
        new Option(t('server.allTags'), ''),
        ...allTags.map((tag) => new Option(tag, tag))
      );
      tagFilter.value = this.selectedTag;
    }

    const sortSelect = document.getElementById('server-sort') as HTMLSelectElement | null;
    if (sortSelect && sortSelect.value !== this.sortMode) {
      sortSelect.value = this.sortMode;
    }

    const todayIso = localTodayIso();
    const attentionCount = [...this.servers, ...profiles].filter(
      (item) => evaluateExpiryStatus(item.expiry, todayIso, this.remindDaysBefore)?.needsAttention
    ).length;
    this.renderExpiryBanner(attentionCount);

    const filteredServers = filterServers(this.servers, this.searchQuery, this.selectedTag);
    const windows = profiles.filter((row) =>
      (!this.selectedTag || (row.tags ?? []).includes(this.selectedTag)) &&
      (!query || [row.name, row.host, row.username ?? '', 'Windows Server', 'RDP', ...(row.tags ?? [])].some((value) => value.toLocaleLowerCase().includes(query)))
    );
    const combined = [...filteredServers, ...windows].filter(
      (row) => !this.expiryFilterOnly || evaluateExpiryStatus(row.expiry, todayIso, this.remindDaysBefore)?.needsAttention
    );
    const entries = sortServers([...combined, ...devices], this.sortMode, todayIso)
      .map(row => 'device' in row ? { kind: 'browser' as const, row: row.device }
        : 'route' in row ? { kind: 'rdp' as const, row } : { kind: 'ssh' as const, row });
    if (entries.length === 0) {
      grid.innerHTML = '';
      pagination?.classList.add('hidden');
      pagination?.classList.remove('flex');
      searchEmptyState.classList.remove('hidden');
      searchEmptyState.classList.add('flex');
      return;
    }

    searchEmptyState.classList.add('hidden');
    searchEmptyState.classList.remove('flex');

    const page = paginateServers(entries, this.currentPage, this.pageSize);
    this.currentPage = page.currentPage;
    grid.replaceChildren();
    for (const [index, entry] of page.items.entries()) {
      if (entry.kind === 'browser') {
        grid.append(this.browserDevices.card(entry.row));
        continue;
      }
      grid.insertAdjacentHTML('beforeend', entry.kind === 'ssh'
        ? this.renderServerCard(entry.row, index, this.searchQuery === '', todayIso)
        : this.renderRdpCard(entry.row, todayIso));
      bindHostCopy(document.getElementById(`host-badge-${entry.row.id}`), entry.row.host);
      if (entry.kind === 'rdp') {
        const { row } = entry;
        const open = document.querySelector<HTMLButtonElement>(`#rdp-open-${row.id}`);
        open?.addEventListener('click', () => { void this.openWindowsCard(row, open); });
        document.getElementById(`rdp-edit-${row.id}`)?.addEventListener('click', () => this.editRdp(row));
        document.getElementById(`rdp-delete-${row.id}`)?.addEventListener('click', () => { void this.deleteRdp(row); });
        continue;
      }
      const server = entry.row;
      const connect = document.getElementById(`connect-${server.id}`);
      connect?.addEventListener('click', event => this.connectServer(server.id, event));
      const hint = () => this.routing?.prioritize(server.id);
      connect?.addEventListener('pointerenter', hint);
      connect?.addEventListener('focus', hint);
      document
        .getElementById(`clone-${server.id}`)
        ?.addEventListener('click', () => this.showModal('clone', server));
      document
        .getElementById(`edit-${server.id}`)
        ?.addEventListener('click', () => this.showModal('edit', server));
      document.getElementById(`share-${server.id}`)?.addEventListener('click', () => {
        void this.shareManager.open(server.id, server.name);
      });
      document
        .getElementById(`delete-${server.id}`)
        ?.addEventListener('click', () => this.deleteServer(server.id));
    }

    if (page.totalPages > 1) {
      pagination?.classList.remove('hidden');
      pagination?.classList.add('flex');
      const previous = document.getElementById('server-page-prev') as HTMLButtonElement | null;
      const next = document.getElementById('server-page-next') as HTMLButtonElement | null;
      if (previous) previous.disabled = page.currentPage === 1;
      if (next) next.disabled = page.currentPage === page.totalPages;
      const info = document.getElementById('server-page-info');
      if (info) {
        info.textContent = t('server.pageInfo', {
          current: page.currentPage,
          total: page.totalPages,
          count: entries.length,
        });
      }
    } else {
      pagination?.classList.add('hidden');
      pagination?.classList.remove('flex');
    }
  }

  /** 冷加载骨架屏：按当前分页尺寸渲染占位卡片，fetchServers 完成后由 renderServerGrid 整体替换 */
  private renderSkeletonGrid(): void {
    const grid = document.getElementById('server-grid');
    if (!grid) return;
    grid.setAttribute('aria-busy', 'true');
    const skeletonCard = `<div class="skeleton-card" aria-hidden="true">
      <div class="skeleton-line" style="width: 55%"></div>
      <div class="skeleton-line" style="width: 80%"></div>
      <div class="skeleton-line" style="width: 70%"></div>
      <div class="skeleton-line" style="width: 75%"></div>
      <div class="skeleton-line" style="width: 100%; height: 28px; margin-top: 8px"></div>
    </div>`;
    grid.innerHTML = Array.from({ length: this.pageSize }, () => skeletonCard).join('');
  }

  private renderHostRow(id: string | number, host: string, port: number | null): string {
    const masked = maskIPAddress(host);
    const display = Number.isInteger(port) && masked && host.includes(':') ? `[${masked}]` : masked ?? host;
    const copyLabel = this.escapeAttr(t(masked ? 'server.clickToCopyIP' : 'server.clickToCopyHost'));
    return `<div class="server-card-meta-row flex items-center gap-2 min-w-0">
      <span class="text-dim">${t('server.hostLabel')}</span>
      <button type="button" class="host-ip-badge server-host-badge min-w-0 truncate" id="host-badge-${this.escapeAttr(String(id))}" title="${copyLabel}" aria-label="${copyLabel}">${this.escapeHtml(display)}${Number.isInteger(port) ? `:${port}` : ''}</button>
    </div>`;
  }

  private async openWindowsCard(row: RdpCard, button: HTMLButtonElement): Promise<void> {
    if (this.disposed || !this.allowWindows || button.disabled) return;
    if (!row.hasLogin) return this.editRdp(row);
    if (row.route === 'connector' && this.rdpConnector && (!row.connector || ['unbound', 'waiting', 'other_origin'].includes(row.connector.state))) {
      // The user may have closed the installer guide before Windows came online. A stale card must not
      // send them back through setup when they explicitly ask to open the already installed desktop.
      button.disabled = true;
      const connector = await fetch(`/api/rdp/profiles/${row.id}/connector`, { cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([this.modalEvents.signal, AbortSignal.timeout(4000)]),
      }).then(res => res.ok ? res.json() as Promise<RdpConnector> : undefined).catch(() => undefined);
      button.disabled = false;
      if (this.disposed || !this.allowWindows || !button.isConnected) return;
      if (connector?.state !== 'online' && connector?.state !== 'offline') {
        this.rdpConnector.open({ ...row, connector: connector ?? row.connector });
        return;
      }
    }
    this.openRdp?.(row.id);
  }

  private renderExpiryBanner(attentionCount: number): void {
    const banner = document.getElementById('server-expiry-banner');
    if (!banner) return;
    if (attentionCount === 0) {
      this.expiryFilterOnly = false;
      banner.classList.add('hidden');
      return;
    }
    const text = document.getElementById('server-expiry-banner-text');
    const filterBtn = document.getElementById('server-expiry-banner-filter');
    if (text) text.textContent = t('expiry.bannerSummary', { count: attentionCount });
    if (filterBtn) {
      filterBtn.textContent = t(this.expiryFilterOnly ? 'expiry.bannerShowAll' : 'expiry.bannerFilter');
      filterBtn.setAttribute('aria-pressed', String(this.expiryFilterOnly));
      filterBtn.classList.toggle('server-expiry-filter-active', this.expiryFilterOnly);
    }
    banner.classList.remove('hidden');
  }

  private expiryCardModifier(expiry: ServerExpiry | null | undefined, todayIso: string): string {
    const evaluated = evaluateExpiryStatus(expiry, todayIso, this.remindDaysBefore);
    if (!evaluated || !evaluated.needsAttention) return '';
    if (evaluated.urgency === 'expired') return ' server-card--expiry-expired';
    if (evaluated.urgency === 'due_soon') return ' server-card--expiry-soon';
    if (evaluated.urgency === 'auto_renew_soon') return ' server-card--expiry-auto';
    return '';
  }

  private renderExpiryMetaRow(expiry: ServerExpiry | null | undefined, todayIso: string): string {
    const evaluated = evaluateExpiryStatus(expiry, todayIso, this.remindDaysBefore);
    if (!evaluated) return '';
    const { effective, daysLeft, urgency } = evaluated;
    const cycleSuffix =
      effective.auto_renew && effective.renew_cycle ? ` · ${t(cycleLabelKey(effective.renew_cycle))}` : '';

    if (urgency === 'expired') {
      const label = t('expiry.statusExpired', { days: Math.abs(daysLeft) });
      return `<div class="server-card-meta-row server-card-expiry-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('expiry.cardLabel')}</span>
        <span class="server-expiry-badge server-expiry-badge--expired" title="${this.escapeAttr(effective.expires_at)}">
          <span class="material-symbols-outlined" style="font-size: 12px" aria-hidden="true">error_outline</span>
          <span>${this.escapeHtml(label)}</span>
        </span>
        <span class="text-[10px] text-dim font-mono shrink-0">${this.escapeHtml(effective.expires_at)}</span>
      </div>`;
    }

    if (urgency === 'due_soon') {
      const label =
        daysLeft === 0
          ? t('expiry.statusDueToday')
          : daysLeft === 1
            ? t('expiry.statusDueTomorrow')
            : t('expiry.statusDueInDays', { days: daysLeft });
      return `<div class="server-card-meta-row server-card-expiry-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('expiry.cardLabel')}</span>
        <span class="server-expiry-badge server-expiry-badge--soon" title="${this.escapeAttr(effective.expires_at)}">
          <span class="material-symbols-outlined" style="font-size: 12px" aria-hidden="true">warning</span>
          <span>${this.escapeHtml(label)}</span>
        </span>
        <span class="text-[10px] text-dim font-mono shrink-0">${this.escapeHtml(effective.expires_at)}</span>
      </div>`;
    }

    if (urgency === 'auto_renew_soon') {
      const label =
        daysLeft === 0
          ? t('expiry.statusAutoToday')
          : daysLeft === 1
            ? t('expiry.statusAutoTomorrow')
            : t('expiry.statusAutoInDays', { days: daysLeft });
      return `<div class="server-card-meta-row server-card-expiry-row flex items-center gap-2 min-w-0">
        <span class="text-dim">${t('expiry.cardLabel')}</span>
        <span class="server-expiry-badge server-expiry-badge--auto" title="${this.escapeAttr(effective.expires_at + cycleSuffix)}">
          <span class="material-symbols-outlined" style="font-size: 12px" aria-hidden="true">sync</span>
          <span>${this.escapeHtml(label)}</span>
        </span>
        <span class="text-[10px] text-dim font-mono shrink-0">${this.escapeHtml(effective.expires_at)}</span>
      </div>`;
    }

    return `<div class="server-card-meta-row server-card-expiry-row flex items-center gap-2 min-w-0">
      <span class="text-dim">${t('expiry.cardLabel')}</span>
      <span class="text-on-surface font-mono text-[11px] shrink-0">${this.escapeHtml(effective.expires_at)}</span>
      ${effective.auto_renew ? `<span class="server-expiry-auto-pill" title="${this.escapeAttr(t('expiry.autoRenewTag') + cycleSuffix)}"><span class="material-symbols-outlined" style="font-size: 11px" aria-hidden="true">sync</span>${this.escapeHtml(effective.renew_cycle ? t(cycleLabelKey(effective.renew_cycle)) : t('expiry.autoRenewTag'))}</span>` : ''}
    </div>`;
  }

  private renderRdpCard(row: RdpCard, todayIso = localTodayIso()): string {
    if (!isRdpId(row.id)) return '';
    const now = Date.now();
    const locale = getLocale();
    const connected = row.last_connected_at
      ? formatCompactTimestamp(row.last_connected_at, now, locale)
      : t('rdp.noConnectionRecord');
    const connectedTitle = row.last_connected_at
      ? formatTimestampWithRelative(row.last_connected_at, now, locale)
      : connected;
    const expiryMod = this.expiryCardModifier(row.expiry, todayIso);
    const expiryMarkup = this.renderExpiryMetaRow(row.expiry, todayIso);
    return `<div class="server-card p-5 relative group${expiryMod}" id="rdp-card-${row.id}">
      <div class="flex items-center gap-2 mb-3 min-w-0">
        ${serverOSIcon('windows')}
        <h3 class="server-card-title text-sm font-bold text-primary truncate min-w-0 flex-1" title="${this.escapeAttr(row.name)}">${this.escapeHtml(row.name)}</h3>
        <span class="shrink-0 text-[10px] text-muted border border-dim px-2 py-0.5">RDP</span>
      </div>
      <div class="space-y-1.5 text-xs text-muted mb-4">
        ${row.route !== 'connector' ? this.renderHostRow(row.id, row.host, row.route === 'direct' ? (row.port ?? RDP_DEFAULT_PORT) : null) : ''}
        <div class="server-card-meta-row flex items-center gap-2 min-w-0"><span class="text-dim">${t('server.userLabel')}</span><span class="text-on-surface min-w-0 truncate" title="${this.escapeAttr(row.username ?? '—')}">${this.escapeHtml(row.username ?? '—')}</span></div>
        <div>${t(row.route === 'connector' ? 'rdp.connectorRoute' : row.route === 'tunnel' ? 'rdp.tunnel' : 'rdp.direct')}</div>
        <div class="server-card-meta-row flex items-center gap-2 min-w-0"><span class="text-dim">${t('server.lastConnected')}</span><span class="text-on-surface min-w-0 truncate" title="${this.escapeAttr(connectedTitle)}">${this.escapeHtml(connected)}</span></div>
        ${expiryMarkup}
        ${(row.tags ?? []).length ? `<div class="flex flex-wrap gap-1 mt-3">${row.tags.map(tag => `<span class="text-[9px] text-primary border border-[var(--border-strong)] px-1.5 py-0.5">#${this.escapeHtml(tag)}</span>`).join('')}</div>` : ''}
      </div>
      <div class="server-card-actions flex gap-2 pt-3 border-t border-[var(--border)]">
        <button type="button" id="rdp-open-${row.id}" class="server-connect-button cyber-button text-primary flex-1 min-w-0 py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] uppercase flex items-center justify-center gap-1">${t(row.hasLogin ? 'rdp.open' : 'rdp.complete')}</button>
        <button type="button" id="rdp-edit-${row.id}" class="cyber-button text-primary py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center" aria-label="${this.escapeAttr(t('rdp.edit'))}">
          <span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px">edit</span>
        </button>
        <button type="button" id="rdp-delete-${row.id}" class="cyber-button py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center text-error border-[var(--error)] hover:bg-[var(--error)] hover:text-[var(--bg)]" aria-label="${this.escapeAttr(t('rdp.remove'))}">
          <span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px">delete</span>
        </button>
      </div>
    </div>`;
  }

  private renderServerCard(server: ServerConfig, index = 0, animate = false, todayIso = localTodayIso()): string {
    const isCfCa = this.cfSshCaEnabled && Boolean(server.cf_ssh_ca_team);
    const authIcon = isCfCa
      ? 'verified_user'
      : server.auth_method === 'none'
        ? 'person'
        : server.auth_method === 'publickey'
          ? 'vpn_key'
          : 'password';
    const authLabel = isCfCa
      ? 'CF CA'
      : server.auth_method === 'none'
        ? 'NONE'
        : server.auth_method === 'publickey'
          ? 'KEY'
          : 'PWD';
    const isTunnel = server.transport_type === 'cf_tunnel';
    const tunnelBadge = isTunnel
      ? `<span class="shrink-0 text-[10px] font-bold tracking-[0.1em] text-[var(--accent-secondary)] border border-[var(--accent-secondary)] px-1.5 py-0.5">${t('server.tunnelBadge')}</span>`
      : '';

    // 下游节点自身的区域不参与调度；连接区域始终由跳板链入口决定。
    const usesJumpHost = !isTunnel && server.jump_server_id !== null && server.jump_server_id !== undefined;
    const effectiveHint = usesJumpHost ? '' : server.region || server.inferred_hint || '';
    const isManual = !!server.region;
    let regionLabelText = regionLabel('');
    if (usesJumpHost) {
      regionLabelText = t('server.regionViaJump');
    } else if (effectiveHint) {
      regionLabelText = regionLabel(effectiveHint);
    } else if (isTunnel) {
      regionLabelText = t('region.autoShort');
    }
    let regionTag = t('server.regionAuto');
    if (usesJumpHost) {
      regionTag = t('server.regionInherited');
    } else if (isManual && (isTunnel || effectiveHint)) {
      regionTag = t('server.regionManual');
    }
    let regionIcon = 'explore';
    if (isTunnel) {
      regionIcon = 'cloud';
    } else if (usesJumpHost) {
      regionIcon = 'route';
    } else if (effectiveHint) {
      regionIcon = 'my_location';
    }
    const tagMarkup =
      (server.tags || []).length > 0
        ? `<div class="flex flex-wrap gap-1 mt-3">${server.tags
            .map(
              (tag) =>
                `<span class="text-[9px] text-primary border border-[var(--border-strong)] px-1.5 py-0.5">#${this.escapeHtml(tag)}</span>`
            )
            .join('')}</div>`
        : '';
    const jumpNames = this.getJumpPath(server);
    const jumpMarkup =
      jumpNames.length > 0
        ? `<div class="server-card-meta-row flex items-center gap-2 min-w-0">
          <span class="text-dim">${t('server.jumpPath')}</span>
          <span class="text-on-surface min-w-0 truncate" title="${this.escapeAttr(jumpNames.join(' → '))}">${jumpNames.map((name) => this.escapeHtml(name)).join(' → ')}</span>
        </div>`
        : '';

    const now = Date.now();
    const locale = getLocale();
    const lastConnectedText = server.last_connected_at
      ? formatCompactTimestamp(server.last_connected_at, now, locale)
      : t('server.neverConnected');
    const lastConnectedTitle = server.last_connected_at
      ? formatTimestampWithRelative(server.last_connected_at, now, locale)
      : lastConnectedText;

    const shareButton = this.sharingEnabled
      ? `<button id="share-${server.id}" class="cyber-button text-primary py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center" title="${t('share.create')}">
          <span class="material-symbols-outlined" style="font-size:14px">share</span>
        </button>`
      : '';

    const hasSharedCredential = !isCfCa && server.credential_id != null;
    const authBadgeTitle = hasSharedCredential
      ? ` title="${this.escapeAttr(t('credentials.cardBadgeTitle', { name: server.credential_name || '' }))}"`
      : '';
    const authLinkIcon = hasSharedCredential
      ? '<span class="material-symbols-outlined text-[var(--accent)]" style="font-size: 11px;" aria-hidden="true">link</span>'
      : '';

    const expiryMod = this.expiryCardModifier(server.expiry, todayIso);
    const expiryMarkup = this.renderExpiryMetaRow(server.expiry, todayIso);

    return `
      <div class="server-card p-5 relative group${animate ? ' server-card--enter' : ''}${expiryMod}" id="card-${server.id}"${animate ? ` style="--stagger-index: ${index}"` : ''}>
        <div class="absolute top-0 left-0 w-full h-[2px] bg-gradient-to-r from-transparent via-[var(--border-strong)] to-transparent group-hover:via-[var(--accent)] transition-all duration-300"></div>

        <div class="flex items-start justify-between gap-2 mb-3">
          <div class="flex items-center gap-2 min-w-0 flex-1">
            ${serverOSIcon(server.os)}
            <h3 class="server-card-title text-sm font-bold text-primary tracking-[0.05em] truncate min-w-0" title="${this.escapeAttr(server.name)}">${this.escapeHtml(server.name)}</h3>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            ${tunnelBadge}
            <span class="shrink-0 text-[10px] font-bold tracking-[0.1em] text-muted border border-dim px-2 py-0.5 flex items-center gap-1"${authBadgeTitle}>
              <span class="material-symbols-outlined" style="font-size: 12px;">${authIcon}</span>
              ${authLabel}
              ${authLinkIcon}
            </span>
          </div>
        </div>

        <div class="space-y-1.5 text-xs text-muted mb-4">
          ${this.renderHostRow(server.id, server.host, isTunnel ? null : server.port)}
          <div class="server-card-meta-row flex items-center gap-2 min-w-0">
            <span class="text-dim">${t('server.userLabel')}</span>
            <span class="text-on-surface min-w-0 truncate">${this.escapeHtml(server.username)}</span>
          </div>
          ${jumpMarkup}
          <div class="server-card-region-row flex items-center gap-2 min-w-0">
            <span class="text-dim">${t('server.regionLabel')}</span>
            <span class="text-on-surface flex items-center gap-1">
              <span class="material-symbols-outlined" style="font-size: 11px; color: var(--accent-secondary);">${regionIcon}</span>
              ${this.escapeHtml(regionLabelText)}
            </span>
            <span class="text-[9px] text-dim border border-dim px-1 py-0.5 ml-0.5">${regionTag}</span>
          </div>
          <div class="server-card-meta-row flex items-center gap-2 min-w-0">
            <span class="text-dim">${t('server.lastConnected')}</span>
            <span class="text-on-surface min-w-0 truncate" title="${this.escapeAttr(lastConnectedTitle)}">${this.escapeHtml(lastConnectedText)}</span>
          </div>
          ${expiryMarkup}
          ${tagMarkup}
        </div>

        <div class="server-card-actions flex gap-2 pt-3 border-t border-[var(--border)]">
          <button id="connect-${server.id}" class="server-connect-button cyber-button text-primary flex-1 min-w-0 py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] uppercase flex items-center justify-center gap-1" title="${t('common.connect')}">
            <span class="material-symbols-outlined" style="font-size: 14px;">power_settings_new</span>
            ${t('common.connect')}
          </button>
          <button id="clone-${server.id}" class="cyber-button text-primary py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center" title="${t('server.clone')}">
            <span class="material-symbols-outlined" style="font-size: 14px;">content_copy</span>
          </button>
          <button id="edit-${server.id}" class="cyber-button text-primary py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center" title="${t('common.edit')}">
            <span class="material-symbols-outlined" style="font-size: 14px;">edit</span>
          </button>
          ${shareButton}
          <button id="delete-${server.id}" class="cyber-button py-1.5 px-3 text-[10px] font-bold tracking-[0.1em] flex items-center justify-center text-error border-[var(--error)] hover:bg-[var(--error)] hover:text-[var(--bg)]" title="${t('common.delete')}">
            <span class="material-symbols-outlined" style="font-size: 14px;">delete</span>
          </button>
        </div>
      </div>
    `;
  }

  // ==================== 服务器操作 ====================

  private initSmartRouting(): void {
    if (this.disposed || this.routing?.isActive()) return;
    this.routing = SmartRouting.create(
      this.routingScope,
      () => this.servers,
      this.modalEvents.signal,
      this.routeDebug
    );
    if (this.routing) {
      this.routing.onAccessNeeded = requestRouteAccess;
      if (this.servers.length) void this.routing.refresh();
    }
  }

  workerObserver(serverId: number) {
    return this.routing?.routeObserver(serverId, false);
  }

  async duplicateRoute(serverId: number, click: MouseEvent) {
    const server = this.servers.find(row => row.id === serverId);
    const socket = server && !this.disposed ? await this.routing?.connect(server, click) : null;
    return { socket, routeObserver: this.routing?.routeObserver(serverId, !!socket) };
  }

  private async connectServer(serverId: number, click: MouseEvent): Promise<void> {
    const server = this.servers.find((s) => s.id === serverId);
    if (!server) return;

    const connectBtn = document.getElementById(`connect-${serverId}`);
    if (connectBtn) {
      connectBtn.innerHTML = `
        <span class="material-symbols-outlined animate-spin" style="font-size: 14px;">progress_activity</span>
        ${t('server.connecting')}
      `;
      (connectBtn as HTMLButtonElement).disabled = true;
    }

    try {
      let ephemeralCredential: string | undefined;
      if (server.cf_ssh_ca_team) {
        if (connectBtn) {
          connectBtn.innerHTML = `
            <span class="material-symbols-outlined animate-spin" style="font-size: 14px;">progress_activity</span>
            ${t('auth.cfMinting')}
          `;
        }
        const creds = await requestCloudflareSshCertificate(server.cf_ssh_ca_team);
        ephemeralCredential = `${creds.privateKey}\n${creds.certificate}`;
      }

      const direct = await this.routing?.connect(server, click);
      if (this.disposed) { direct?.close(); return; }
      let connection: string | SessionSocket;
      if (direct) connection = direct;
      else {
        const res = await fetch(`/api/servers/${serverId}/connect`, {
          method: 'POST', redirect: 'manual', signal: this.modalEvents.signal,
          headers: ephemeralCredential ? { 'Content-Type': 'application/json' } : undefined,
          body: ephemeralCredential ? JSON.stringify({ ephemeralCredential }) : undefined,
        });
        connection = (await readApiJson<{ wsUrl: string }>(res, 'api.requestFailed')).wsUrl;
      }
      if (this.disposed) return;

      // 连接凭证获取成功：记录最新连接时间并在最近连接排序下就地重置至首屏
      server.last_connected_at = Date.now();
      if (this.sortMode === 'recent') {
        this.currentPage = 1;
      }

      // 在当前页面内创建新标签并连接
      this.onConnect(connection, server.name, {
        routeObserver: this.routing?.routeObserver(serverId, !!direct),
        host: server.host,
        port: server.port,
        username: server.username,
        serverId: server.id,
        cfSshCaTeam: server.cf_ssh_ca_team || undefined,
      });
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), {
        title: t('server.connectFailed'),
        variant: 'danger',
      });
    } finally {
      if (connectBtn) {
        connectBtn.innerHTML = `
          <span class="material-symbols-outlined" style="font-size: 14px;">power_settings_new</span>
          ${t('common.connect')}
        `;
        (connectBtn as HTMLButtonElement).disabled = false;
      }
    }
  }

  private async deleteServer(serverId: number): Promise<void> {
    if (this.listAccessDenied) return;
    const server = this.servers.find((s) => s.id === serverId);
    if (!server) return;

    const confirmed = await confirmAction({
      title: t('server.deleteTitle'),
      message: t('server.deleteMessage', { name: server.name }),
      confirmText: t('common.delete'),
      cancelText: t('server.keep'),
      variant: 'danger',
    });
    if (!confirmed) return;

    try {
      const card = document.getElementById(`card-${serverId}`);
      if (card) card.classList.add('removing');

      const res = await fetch(`/api/servers/${serverId}`, {
        method: 'DELETE',
      });

      // A proxy/login HTML page with status 200 isn't a committed deletion.
      const result = await readApiJson<{ success?: boolean }>(res, 'api.requestFailed');
      if (result.success !== true) throw new Error(t('api.invalidResponse', { status: res.status }));
      notifyServerRemoved(serverOwnerKey(this.user), serverId);
      const draftKey = agentSessionDraftKey(this.user.github_id, serverId);
      if (draftKey) {
        try { localStorage.removeItem(draftKey); } catch { /* Storage may be unavailable. */ }
      }
      // 等待动画完成后移除
      await new Promise((r) => setTimeout(r, 300));
      this.servers = this.servers.filter((s) => s.id !== serverId);
      void this.routing?.refresh();
      this.renderServerGrid();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), {
        title: t('feedback.danger'),
        variant: 'danger',
      });
      await this.fetchServers();
    }
  }

  private async deleteRdp(row: RdpProfile): Promise<void> {
    if (!this.rdp || this.disposed || this.listAccessDenied || !(await confirmAction({
      title: t('rdp.remove'), message: t('rdp.removeConfirm'),
      confirmText: t('common.delete'), cancelText: t('server.keep'), variant: 'danger',
    })) || this.disposed) return;
    try {
      await this.rdp.remove(row.id);
      if (this.disposed) return;
      this.rdpProfiles = this.rdpProfiles.filter(profile => profile.id !== row.id);
      this.renderServerGrid();
      await this.fetchRdpProfiles();
    } catch {
      if (!this.disposed) notify(t('rdp.failed'), { variant: 'danger' });
    }
  }

  private editRdp(row: RdpProfile): void {
    if (!this.rdp || this.disposed || this.listAccessDenied) return;
    this.showModal('add');
    this.rdp.reset(row);
    document.getElementById('server-kind-switch')?.classList.add('hidden');
    const title = document.getElementById('modal-title');
    if (title) {
      title.dataset.i18n = 'server.edit';
      title.textContent = t('server.edit');
    }
    this.setModalKind('rdp');
  }

  private setModalKind(kind: 'ssh' | 'rdp', focus = true): void {
    this.resetKeyPicker?.();
    this.closeLocalDevice();
    this.modalKind = kind;
    const ssh = document.querySelector<HTMLFieldSetElement>('#server-ssh-fields');
    const rdp = document.querySelector<HTMLFieldSetElement>('#server-rdp-fields');
    for (const [panel, shown] of [[ssh, kind === 'ssh'], [rdp, kind === 'rdp']] as const) {
      if (!panel) continue;
      panel.disabled = !shown;
      panel.classList.toggle('hidden', !shown);
    }
    document.getElementById('server-kind-linux')?.setAttribute('aria-pressed', String(kind === 'ssh'));
    document.getElementById('server-kind-windows')?.setAttribute('aria-pressed', String(kind === 'rdp'));
    const fields = document.querySelector<HTMLElement>('#server-modal .server-modal-fields');
    if (fields) fields.scrollTop = 0;
    this.syncModalSubmit();
    if (!focus) return;
    if (kind === 'rdp') this.rdp?.focus();
    else document.getElementById('server-name')?.focus({ preventScroll: true });
  }

  private sshFormSnapshot(): string {
    const value = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
    const tunnel = this.modalTransportMode === 'cf_tunnel';
    const jump = tunnel ? '' : value('server-jump-host');
    const mode = this.modalAuthMode;
    const credentialId =
      mode === 'password' || mode === 'key' ? this.modalSelectedCredentialId : null;
    // Compare the effective draft, not hidden fields or the previous secret's placeholder.
    // Secret replacements count as a change without retaining their contents in the baseline.
    return JSON.stringify({
      name: value('server-name').trim(),
      host: value('server-host').trim(),
      port: tunnel ? null : parsePort(value('server-port')),
      username: value('server-username').trim(),
      tags: normalizeTagsInput(value('server-tags')),
      region: jump ? '' : value('server-region'),
      transport: this.modalTransportMode,
      jump,
      mode,
      credentialId,
      team: mode === 'cf_ca' ? value('server-cf-ca-team').trim().toLowerCase() : '',
      clientId: tunnel ? value('server-cf-client-id').trim() : '',
      replaceSecret: tunnel && (!!value('server-cf-client-secret').trim() || this.clearCfAccessClientSecret),
      replaceLogin:
        credentialId === null &&
        (mode === 'key'
          ? value('server-private-key') !== ''
          : mode === 'password' &&
            (value('server-password') !== '' ||
              document.querySelector<HTMLInputElement>('#server-empty-password')?.checked === true)),
      expiry: this.sshExpiryControl?.snapshot() ?? 'null',
    });
  }

  private hasSshChanges(): boolean {
    return this.savedSshForm === null || this.sshFormSnapshot() !== this.savedSshForm;
  }

  private syncModalSubmit(): void {
    if (this.disposed) return;
    const submit = document.querySelector<HTMLButtonElement>('#server-submit-btn');
    if (submit) submit.disabled = this.modalKind === 'rdp'
      ? this.rdpSaving || !this.rdp?.canSubmit
      : this.localModeActive || this.sshSaving || !this.hasSshChanges();
  }

  private async saveRdp(): Promise<void> {
    const submit = document.querySelector<HTMLButtonElement>('#server-submit-btn');
    if (!this.rdp?.canSubmit || !submit || this.rdpSaving) return;
    const generation = this.modalGeneration;
    this.rdpSaving = submit.disabled = true;
    try {
      const { profile, checkConnector } = await this.rdp.save();
      if (!this.disposed && generation === this.modalGeneration) {
        this.hideModal();
        if (checkConnector) this.rdpConnector?.open(profile);
      }
      await this.fetchRdpProfiles();
    } catch (error) {
      if (!this.disposed && generation === this.modalGeneration) {
        notify(error instanceof Error ? error.message : t('rdp.failed'), { variant: 'danger' });
      }
    } finally {
      if (generation === this.modalGeneration) {
        this.rdpSaving = false;
        this.syncModalSubmit();
      }
    }
  }

  // ==================== Modal 操作 ====================

  showModal(mode: 'add' | 'edit' | 'clone', server?: ServerConfig): void {
    if (this.listAccessDenied) return;
    if (this.disposed) return;
    this.modalGeneration++;
    this.rdpSaving = this.sshSaving = false;
    this.savedSshForm = null;
    this.rdp?.reset();
    this.setModalKind('ssh', false);
    document.getElementById('modal-transport-tab-local')?.toggleAttribute('hidden',
      mode !== 'add' || !supportsLocalDevice());
    document.getElementById('server-kind-switch')?.classList.toggle('hidden', !this.allowWindows || mode !== 'add');
    this.editingServerId = mode === 'edit' && server ? server.id : null;
    this.editingOriginalAuthMethod = mode === 'edit' && server ? server.auth_method : null;
    this.editingOriginalCredentialId =
      mode === 'edit' && server ? (server.credential_id ?? null) : null;
    this.modalSelectedCredentialId =
      (mode === 'edit' || mode === 'clone') && server ? (server.credential_id ?? null) : null;
    this.modalFallbackCredentialName =
      (mode === 'edit' || mode === 'clone') && server ? (server.credential_name ?? null) : null;
    this.editingOriginalCfTeam =
      mode === 'edit' && server?.cf_ssh_ca_team ? server.cf_ssh_ca_team : null;
    this.editingOriginalExpiry =
      mode === 'edit' && server?.expiry ? server.expiry : null;
    this.sshExpiryControl?.setValue(this.editingOriginalExpiry);

    const modal = document.getElementById('server-modal');
    const title = document.getElementById('modal-title');
    const submitBtn = document.getElementById('server-submit-btn');
    if (!modal || !title || !submitBtn) return;
    (document.getElementById('server-empty-password') as HTMLInputElement).checked = false;

    const titleKey = mode === 'add' ? 'server.add' : mode === 'clone' ? 'server.cloneTitle' : 'server.edit';
    title.dataset.i18n = titleKey;
    title.textContent = t(titleKey);
    submitBtn.innerHTML = `
      <span class="material-symbols-outlined" style="font-size: 18px;">save</span>
      ${mode === 'edit' ? t('server.update') : t('server.save')}
    `;
    this.populateJumpHostSelect(server?.jump_server_id ?? null);

    // 填充表单
    if ((mode === 'edit' || mode === 'clone') && server) {
      const nameSuffix = mode === 'clone' ? ` (${t('common.copy')})` : '';
      (document.getElementById('server-name') as HTMLInputElement).value = `${server.name}${nameSuffix}`;
      (document.getElementById('server-host') as HTMLInputElement).value = server.host;
      (document.getElementById('server-port') as HTMLInputElement).value = server.port.toString();
      (document.getElementById('server-username') as HTMLInputElement).value = server.username;
      (document.getElementById('server-password') as HTMLInputElement).value = '';
      (document.getElementById('server-private-key') as HTMLTextAreaElement).value = '';
      const cfCaInput = document.getElementById('server-cf-ca-team') as HTMLInputElement | null;
      if (cfCaInput) cfCaInput.value = server.cf_ssh_ca_team || '';
      (document.getElementById('server-tags') as HTMLInputElement).value = (server.tags || []).join(
        ', '
      );

      this.setModalAuthMode(
        this.cfSshCaEnabled && server.cf_ssh_ca_team
          ? 'cf_ca'
          : server.auth_method === 'publickey'
            ? 'key'
            : server.auth_method === 'none'
              ? 'none'
              : 'password'
      );

      const transport = server.transport_type === 'cf_tunnel' ? 'cf_tunnel' : 'direct';
      this.setModalTransportMode(transport);

      this.clearCfAccessClientSecret = false;
      const secretStatusEl = document.getElementById('server-cf-secret-status');
      if (secretStatusEl) {
        secretStatusEl.textContent = '';
        secretStatusEl.classList.add('hidden');
      }
      const clearBtn = document.getElementById('server-cf-clear-secret-btn');
      if (clearBtn) {
        // 克隆体没有已存密钥可清除，显示该按钮会与「重新输入」提示互相冲突
        clearBtn.classList.toggle(
          'hidden',
          mode === 'clone' || !server.has_cf_access_client_secret
        );
      }

      const clientIdInput = document.getElementById('server-cf-client-id') as HTMLInputElement | null;
      const clientSecretInput = document.getElementById(
        'server-cf-client-secret'
      ) as HTMLInputElement | null;
      if (clientIdInput) clientIdInput.value = server.cf_access_client_id || '';
      if (clientSecretInput) {
        clientSecretInput.value = '';
        if (mode === 'clone' && server.has_cf_access_client_secret) {
          clientSecretInput.placeholder = t('server.reenterSecretOnClone');
        } else {
          clientSecretInput.placeholder = server.has_cf_access_client_secret ? '••••••••' : '';
        }
      }
      if (mode === 'clone' && server.has_cf_access_client_secret && secretStatusEl) {
        secretStatusEl.textContent = t('server.cloneSecretHint');
        secretStatusEl.classList.remove('hidden');
      }

      // 区域下拉：回显用户保存的 region（"" = Auto）
      const regionSelect = document.getElementById('server-region') as HTMLSelectElement | null;
      const inferredInfo = document.getElementById('server-region-inferred');
      if (regionSelect) {
        populateRegionSelect(regionSelect, server.region || '');
      }
      if (inferredInfo) {
        // 旧版本可能为下游节点保存过提示；该值不代表实际连接入口，不能回显。
        inferredInfo.dataset.inferredHint = server.jump_server_id ? '' : server.inferred_hint || '';
      }
    } else {
      // 清空表单
      (document.getElementById('server-name') as HTMLInputElement).value = '';
      (document.getElementById('server-host') as HTMLInputElement).value = '';
      (document.getElementById('server-port') as HTMLInputElement).value = '22';
      (document.getElementById('server-username') as HTMLInputElement).value = '';
      (document.getElementById('server-password') as HTMLInputElement).value = '';
      (document.getElementById('server-private-key') as HTMLTextAreaElement).value = '';
      const cfCaInput = document.getElementById('server-cf-ca-team') as HTMLInputElement | null;
      if (cfCaInput) cfCaInput.value = '';
      (document.getElementById('server-tags') as HTMLInputElement).value = '';
      this.setModalAuthMode('password');
      this.setModalTransportMode('direct');

      this.clearCfAccessClientSecret = false;
      const secretStatusEl = document.getElementById('server-cf-secret-status');
      if (secretStatusEl) {
        secretStatusEl.textContent = '';
        secretStatusEl.classList.add('hidden');
      }
      document.getElementById('server-cf-clear-secret-btn')?.classList.add('hidden');

      const clientIdInput = document.getElementById('server-cf-client-id') as HTMLInputElement | null;
      const clientSecretInput = document.getElementById(
        'server-cf-client-secret'
      ) as HTMLInputElement | null;
      if (clientIdInput) clientIdInput.value = '';
      if (clientSecretInput) {
        clientSecretInput.value = '';
        clientSecretInput.placeholder = '';
      }

      // 新增时：region 默认 Auto，无系统推断可显示
      const regionSelect = document.getElementById('server-region') as HTMLSelectElement | null;
      const inferredInfo = document.getElementById('server-region-inferred');
      if (regionSelect) populateRegionSelect(regionSelect, '');
      if (inferredInfo) inferredInfo.dataset.inferredHint = '';
    }

    this.updateRegionControls();
    if (this.editingServerId !== null) this.savedSshForm = this.sshFormSnapshot();
    this.syncModalSubmit();

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    const fields = modal.querySelector<HTMLElement>('.server-modal-fields');
    if (fields) fields.scrollTop = 0;

    // Focus synchronously once visible: a delayed callback can steal focus from a
    // field the user has already started editing, or from a newer dialog.
    (document.getElementById('server-name') as HTMLInputElement)?.focus({ preventScroll: true });

    void this.loadCredentialsForModal(this.modalGeneration);
  }

  hideModal(): void {
    this.closeLocalDevice();
    this.modalGeneration++;
    this.resetKeyPicker?.();
    for (const input of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      '#server-private-key, #server-password, #server-cf-client-secret'
    )) {
      input.value = '';
    }
    this.rdpSaving = this.sshSaving = false;
    this.savedSshForm = null;
    this.rdp?.reset();
    const modal = document.getElementById('server-modal');
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
    this.editingServerId = null;
    this.editingOriginalAuthMethod = null;
    this.editingOriginalCredentialId = null;
    this.editingOriginalExpiry = null;
    this.sshExpiryControl?.setValue(null);
    this.modalSelectedCredentialId = null;
    this.modalFallbackCredentialName = null;
  }

  private selectTransportTab(mode: 'direct' | 'cf_tunnel' | 'local'): void {
    for (const [id, transport] of [['direct', 'direct'], ['tunnel', 'cf_tunnel'], ['local', 'local']]) {
      const button = document.getElementById('modal-transport-tab-' + id);
      button?.classList.toggle('auth-tab-active', transport === mode);
      button?.setAttribute('aria-pressed', String(transport === mode));
    }
  }

  private openLocalDevice(): void {
    const tab = document.getElementById('modal-transport-tab-local');
    if (!tab || tab.hidden || !supportsLocalDevice() || this.localModeActive || this.disposed || this.sshSaving ||
        this.modalKind !== 'ssh' || this.editingServerId !== null) return;
    const modal = document.getElementById('server-modal')!;
    const ssh = document.querySelector<HTMLFieldSetElement>('#server-ssh-fields')!;
    const local = document.getElementById('server-local-device')!;
    // Keep Name & Tags and the transport tab strip in the exact same top position
    // across Direct, Cloudflare Tunnel and Local Devices.
    this.resetKeyPicker?.();
    const identity = ssh.querySelector<HTMLElement>('.server-identity-fields')!;
    const selector = document.getElementById('server-transport-selector')!;
    const fields = modal.querySelector<HTMLElement>('.server-modal-fields')!;
    const panel = modal.querySelector<HTMLElement>('.server-modal-panel')!;
    const strip = selector.getBoundingClientRect();
    const reuse = Boolean(this.localMount?.isOnline());
    modal.style.setProperty('--local-tab-width', `${strip.width}px`);
    modal.style.setProperty('--local-start-height', `${panel.getBoundingClientRect().height}px`);
    local.prepend(identity, selector);
    local.hidden = false;
    ssh.disabled = true;
    ssh.classList.add('hidden');
    modal.classList.add('local-device-mode');
    if (!reuse) modal.classList.add('local-device-pending');
    fields.scrollTop = 0;
    this.localModeActive = true;
    this.selectTransportTab('local');
    const name = (document.getElementById('server-name') as HTMLInputElement | null)?.value ?? '';
    const tags = (document.getElementById('server-tags') as HTMLInputElement | null)?.value ?? '';
    if (reuse && this.localMount) {
      this.localMount.resetForm();
      this.localMount.syncDetails(name, tags);
    } else {
      this.localMount?.dispose();
      this.localMount = mountLocalDevice(document.getElementById('server-local-content')!, modal, 'add', {
        initialDetails: { name, tags },
      });
      this.localMount.onSessionsEmpty(() => {
        if (!this.localModeActive && !this.localMount?.hasActiveSessions()) {
          this.localMount?.dispose();
          this.localMount = null;
        }
      });
    }
    this.syncModalSubmit();
    tab.focus({ preventScroll: true });
  }

  private closeLocalDevice(force = false): void {
    if (this.localModeActive) {
      this.localModeActive = false;
      const ssh = document.querySelector<HTMLFieldSetElement>('#server-ssh-fields')!;
      const local = document.getElementById('server-local-device')!;
      const identity = local.querySelector<HTMLElement>('.server-identity-fields');
      const selector = document.getElementById('server-transport-selector');
      if (identity) ssh.prepend(identity);
      if (selector) ssh.querySelector('[aria-labelledby="server-transport-label"]')!.prepend(selector);
      local.hidden = true;
      const modal = document.getElementById('server-modal')!;
      modal.classList.remove('local-device-mode', 'local-device-pending', 'local-device-session', 'local-device-dialog');
      modal.style.removeProperty('--local-start-height');
      modal.style.removeProperty('--local-tab-width');
      ssh.classList.remove('hidden');
      ssh.disabled = false;
      this.selectTransportTab(this.modalTransportMode);
    }
    if (force || !this.localMount?.hasActiveSessions()) {
      this.localMount?.dispose();
      this.localMount = null;
    }
  }

  private setModalTransportMode(mode: 'direct' | 'cf_tunnel'): void {
    this.closeLocalDevice();
    this.modalTransportMode = mode;
    this.selectTransportTab(mode);
    const jumpSection = document.getElementById('server-jump-host-section');
    const regionSection = document.getElementById('server-region-section');
    const cfAccessSection = document.getElementById('server-cf-access-section');
    const hostLabel = document.getElementById('server-host-label');
    const hostInput = document.getElementById('server-host') as HTMLInputElement | null;
    const hostField = document.getElementById('server-host-field');
    const portField = document.getElementById('server-port-field');
    const portInput = document.getElementById('server-port') as HTMLInputElement | null;

    const isTunnel = mode === 'cf_tunnel';
    if (isTunnel) {
      if (jumpSection) jumpSection.style.display = 'none';
      if (regionSection) regionSection.style.display = '';
      if (cfAccessSection) cfAccessSection.classList.remove('hidden');
      this.setCfAccessFieldsOpen(false);
      if (hostLabel) hostLabel.textContent = t('server.tunnelHost');
      if (hostInput) hostInput.placeholder = t('server.tunnelHostPlaceholder');
    } else {
      if (jumpSection) jumpSection.style.display = '';
      if (regionSection) regionSection.style.display = '';
      if (cfAccessSection) cfAccessSection.classList.add('hidden');
      if (hostLabel) hostLabel.textContent = t('auth.host');
      if (hostInput) hostInput.placeholder = '192.168.1.1';
    }

    // 隧道连接只看域名（实际端口由内网 cloudflared 配置决定）：隐藏端口字段，域名输入占满整行；
    // 隐藏时同步移除 required，避免空值阻断表单校验（保存时端口回落 22，仅作存储记录）
    if (portField) portField.style.display = isTunnel ? 'none' : '';
    if (portInput) portInput.required = !isTunnel;
    hostField?.classList.toggle('ssh-host-field-wide', isTunnel);

    this.updateRegionControls();
    this.syncModalSubmit();
  }

  private setCfAccessFieldsOpen(open: boolean): void {
    const fields = document.getElementById('server-cf-access-fields');
    const toggle = document.getElementById('server-cf-access-toggle');
    const chevron = document.getElementById('server-cf-access-chevron');
    fields?.classList.toggle('hidden', !open);
    toggle?.setAttribute('aria-expanded', String(open));
    if (chevron) chevron.textContent = open ? 'expand_less' : 'expand_more';
  }

  private handleClearCfSecret(): void {
    this.clearCfAccessClientSecret = true;
    const secretInput = document.getElementById(
      'server-cf-client-secret'
    ) as HTMLInputElement | null;
    const statusEl = document.getElementById('server-cf-secret-status');
    const clearBtn = document.getElementById('server-cf-clear-secret-btn');
    if (secretInput) {
      secretInput.value = '';
      secretInput.placeholder = '';
    }
    if (statusEl) {
      statusEl.textContent = t('server.secretCleared');
      statusEl.classList.remove('hidden');
    }
    if (clearBtn) {
      clearBtn.classList.add('hidden');
    }
    this.syncModalSubmit();
  }

  private setModalAuthMode(mode: 'password' | 'key' | 'none' | 'cf_ca'): void {
    if (mode === 'cf_ca' && !this.cfSshCaEnabled) return;
    this.resetKeyPicker?.();
    const prevMode = this.modalAuthMode;
    this.modalAuthMode = mode;
    if (mode !== 'password' && mode !== 'key') {
      this.modalSelectedCredentialId = null;
    } else if (prevMode !== mode && this.modalSelectedCredentialId !== null) {
      const targetKind: CredentialKind = mode === 'key' ? 'publickey' : 'password';
      const selected = this.credentials.find((c) => c.id === this.modalSelectedCredentialId);
      if (selected && selected.kind !== targetKind) {
        this.modalSelectedCredentialId = null;
      } else if (!selected && this.editingOriginalAuthMethod && this.editingOriginalAuthMethod !== targetKind) {
        this.modalSelectedCredentialId = null;
      }
    }

    for (const value of ['password', 'key', 'none', 'cf_ca'] as const) {
      const tabId = value === 'cf_ca' ? 'modal-auth-tab-cf-ca' : `modal-auth-tab-${value}`;
      const sectionId = value === 'cf_ca' ? 'modal-cf-ca-section' : `modal-${value}-section`;
      const tab = document.getElementById(tabId);
      const section = document.getElementById(sectionId);
      tab?.classList.toggle('auth-tab-active', mode === value);
      tab?.setAttribute('aria-pressed', String(mode === value));
      if (section) section.style.display = mode === value ? '' : 'none';
    }
    this.populateCredentialSourceSelect();
    this.syncCredentialSourceUI();
    this.syncModalSubmit();
  }

  private populateCredentialSourceSelect(): void {
    const wrapper = document.getElementById('server-credential-source-section');
    const select = document.getElementById('server-credential-source') as HTMLSelectElement | null;
    if (!wrapper || !select) return;

    const supportsLibrary = this.modalAuthMode === 'password' || this.modalAuthMode === 'key';
    wrapper.classList.toggle('hidden', !supportsLibrary);
    if (!supportsLibrary) return;

    const targetKind: CredentialKind = this.modalAuthMode === 'key' ? 'publickey' : 'password';
    const matching = this.credentials.filter((item) => item.kind === targetKind);

    select.innerHTML = '';
    const inlineOpt = document.createElement('option');
    inlineOpt.value = '';
    inlineOpt.textContent = t('credentials.sourceInline');
    select.appendChild(inlineOpt);

    let hasSelected = false;
    for (const item of matching) {
      const opt = document.createElement('option');
      opt.value = String(item.id);
      const meta =
        item.kind === 'publickey' && item.key_type
          ? ` (${formatKeyTypeLabel(item.key_type)}${item.key_fingerprint ? ` · ${shortKeyFingerprint(item.key_fingerprint)}` : ''})`
          : '';
      opt.textContent = `${item.name}${meta}`;
      select.appendChild(opt);
      if (item.id === this.modalSelectedCredentialId) hasSelected = true;
    }

    if (this.modalSelectedCredentialId !== null && !hasSelected) {
      const fallback = document.createElement('option');
      fallback.value = String(this.modalSelectedCredentialId);
      fallback.textContent =
        this.modalFallbackCredentialName || `#${this.modalSelectedCredentialId}`;
      select.appendChild(fallback);
    }

    select.value = this.modalSelectedCredentialId !== null ? String(this.modalSelectedCredentialId) : '';
  }

  private syncCredentialSourceUI(): void {
    const mode = this.modalAuthMode;
    const supportsLibrary = mode === 'password' || mode === 'key';
    const usingLibrary = supportsLibrary && this.modalSelectedCredentialId !== null;

    const refCard = document.getElementById('server-credential-ref-card');
    const pwdSection = document.getElementById('modal-password-section');
    const keySection = document.getElementById('modal-key-section');

    if (refCard) refCard.classList.toggle('hidden', !usingLibrary);
    if (pwdSection) pwdSection.style.display = mode === 'password' && !usingLibrary ? '' : 'none';
    if (keySection) keySection.style.display = mode === 'key' && !usingLibrary ? '' : 'none';

    if (usingLibrary) {
      const selected = this.credentials.find((item) => item.id === this.modalSelectedCredentialId);
      const nameEl = document.getElementById('server-credential-ref-name');
      const metaEl = document.getElementById('server-credential-ref-meta');
      if (nameEl) {
        nameEl.textContent =
          selected?.name ??
          this.modalFallbackCredentialName ??
          `#${this.modalSelectedCredentialId}`;
      }
      if (metaEl) {
        if (selected?.kind === 'publickey') {
          const parts = [
            formatKeyTypeLabel(selected.key_type),
            shortKeyFingerprint(selected.key_fingerprint),
          ].filter(Boolean);
          metaEl.textContent = parts.join(' · ');
        } else {
          metaEl.textContent = mode === 'key' ? 'KEY' : 'PWD';
        }
      }
    }

    const editingInlinePassword =
      mode === 'password' &&
      !usingLibrary &&
      this.editingServerId !== null &&
      this.editingOriginalAuthMethod === 'password' &&
      this.editingOriginalCredentialId === null;
    const emptyPassword = document.getElementById('server-empty-password') as HTMLInputElement;
    document.getElementById('server-empty-password-option')!
      .classList.toggle('hidden', !editingInlinePassword);
    const password = document.getElementById('server-password') as HTMLInputElement;
    password.disabled = editingInlinePassword && emptyPassword.checked;
    document.getElementById('server-password-hint')!.classList.toggle('hidden', !editingInlinePassword);
    if (editingInlinePassword) password.setAttribute('aria-describedby', 'server-password-hint');
    else password.removeAttribute('aria-describedby');
  }

  private async loadCredentialsForModal(generation: number): Promise<void> {
    try {
      const items = await this.credentialManager.fetchCredentials(this.modalEvents.signal);
      if (this.disposed || generation !== this.modalGeneration) return;
      this.credentials = items;
      this.populateCredentialSourceSelect();
      this.syncCredentialSourceUI();
    } catch {
      /* 凭据库拉取失败不阻断服务器表单独立凭据编辑 */
    }
  }

  private handleCredentialsChanged(items: CredentialSummary[], createdId?: number): void {
    if (this.disposed) return;
    this.credentials = items;
    const modal = document.getElementById('server-modal');
    const modalOpen = Boolean(modal && !modal.classList.contains('hidden') && this.modalKind === 'ssh');
    if (modalOpen) {
      if (createdId !== undefined && (this.modalAuthMode === 'password' || this.modalAuthMode === 'key')) {
        const created = items.find((item) => item.id === createdId);
        const expectedKind: CredentialKind = this.modalAuthMode === 'key' ? 'publickey' : 'password';
        if (created && created.kind === expectedKind) {
          this.modalSelectedCredentialId = created.id;
        }
      } else if (
        this.modalSelectedCredentialId !== null &&
        !items.some((item) => item.id === this.modalSelectedCredentialId)
      ) {
        this.modalSelectedCredentialId = null;
      }
      this.populateCredentialSourceSelect();
      this.syncCredentialSourceUI();
      this.syncModalSubmit();
    }
    void this.fetchList('ssh');
  }

  private applySearchFilter(query: string): void {
    if (this.disposed) return;
    this.searchQuery = query;
    this.currentPage = 1;
    const searchInput = document.getElementById('server-search') as HTMLInputElement | null;
    if (searchInput) {
      searchInput.value = query;
      searchInput.focus();
    }
    this.renderServerGrid();
  }

  private getJumpPath(server: ServerConfig): string[] {
    const byId = new Map(this.servers.map((item) => [item.id, item]));
    const names: string[] = [];
    const seen = new Set<number>([server.id]);
    let currentId = server.jump_server_id ?? null;
    while (currentId !== null && names.length < 3 && !seen.has(currentId)) {
      seen.add(currentId);
      const current = byId.get(currentId);
      if (!current) break;
      names.unshift(current.name);
      currentId = current.jump_server_id ?? null;
    }
    return names;
  }

  private populateJumpHostSelect(selectedId: number | null): void {
    const select = document.getElementById('server-jump-host') as HTMLSelectElement | null;
    if (!select) return;
    select.innerHTML = '';
    const direct = document.createElement('option');
    direct.value = '';
    direct.textContent = t('server.jumpHostNone');
    select.appendChild(direct);

    const byId = new Map(this.servers.map((item) => [item.id, item]));
    for (const candidate of this.servers) {
      if (candidate.id === this.editingServerId) continue;
      if (candidate.transport_type === 'cf_tunnel') continue;
      if (candidate.cf_ssh_ca_team) continue;
      const seen = new Set<number>();
      let current: ServerConfig | undefined = candidate;
      let depth = 0;
      let invalid = false;
      while (current) {
        if (
          seen.has(current.id) ||
          current.id === this.editingServerId ||
          current.cf_ssh_ca_team
        ) {
          invalid = true;
          break;
        }
        seen.add(current.id);
        depth++;
        if (depth > 3) {
          invalid = true;
          break;
        }
        current = current.jump_server_id ? byId.get(current.jump_server_id) : undefined;
      }
      if (invalid) continue;
      const option = document.createElement('option');
      option.value = String(candidate.id);
      option.textContent = candidate.name;
      select.appendChild(option);
    }
    select.value = selectedId ? String(selectedId) : '';
  }

  private updateRegionControls(): void {
    const jumpSelect = document.getElementById('server-jump-host') as HTMLSelectElement | null;
    const regionSelect = document.getElementById('server-region') as HTMLSelectElement | null;
    const inferredInfo = document.getElementById('server-region-inferred');
    if (!jumpSelect || !regionSelect || !inferredInfo) return;

    const isTunnel = this.modalTransportMode === 'cf_tunnel';
    if (isTunnel) {
      regionSelect.disabled = false;
      regionSelect.classList.remove('cursor-not-allowed', 'opacity-60');
      inferredInfo.textContent = '';
      inferredInfo.classList.add('hidden');
      return;
    }

    inferredInfo.classList.remove('hidden');

    const usesJumpHost = jumpSelect.value !== '';
    regionSelect.disabled = usesJumpHost;
    regionSelect.classList.toggle('cursor-not-allowed', usesJumpHost);
    regionSelect.classList.toggle('opacity-60', usesJumpHost);
    if (usesJumpHost) {
      // 下游节点没有独立的连接区域；切回直连时从 Auto 重新开始。
      regionSelect.value = '';
      inferredInfo.textContent = t('server.regionViaJumpHint');
      return;
    }

    const inferredHint = inferredInfo.dataset.inferredHint || '';
    inferredInfo.textContent = inferredHint
      ? t('server.regionInferred', { region: regionLabel(inferredHint) })
      : '';
  }

  private async handleSubmit(): Promise<void> {
    if (this.localModeActive) return;
    if (this.listAccessDenied) return;
    const generation = this.modalGeneration;
    const editingServerId = this.editingServerId;
    if (this.sshSaving || !this.hasSshChanges()) return;
    const name = (document.getElementById('server-name') as HTMLInputElement).value.trim();
    const host = (document.getElementById('server-host') as HTMLInputElement).value.trim();
    const portInput = document.getElementById('server-port') as HTMLInputElement;
    const isTunnel = this.modalTransportMode === 'cf_tunnel';
    // 隧道连接只看域名：端口仅为存储记录，隐藏字段缺省（如先在直连模式清空再切隧道）时回落 22
    let port = parsePort(portInput.value);
    if (isTunnel && port === null) port = 22;
    const username = (document.getElementById('server-username') as HTMLInputElement).value.trim();
    const password = (document.getElementById('server-password') as HTMLInputElement).value;
    const privateKey = (document.getElementById('server-private-key') as HTMLTextAreaElement).value;
    const tags = normalizeTagsInput(
      (document.getElementById('server-tags') as HTMLInputElement).value
    );
    const jumpValue =
      (document.getElementById('server-jump-host') as HTMLSelectElement | null)?.value || '';
    const jumpServerId = jumpValue ? Number(jumpValue) : null;

    if (!name || !host || !username) {
      notify(t('server.detailsRequired'), {
        title: t('server.detailsTitle'),
        variant: 'warning',
      });
      let missingId = 'server-name';
      if (name) {
        if (host) {
          missingId = 'server-username';
        } else {
          missingId = 'server-host';
        }
      }
      (document.getElementById(missingId) as HTMLInputElement)?.focus();
      return;
    }

    if (port === null) {
      notify(t('auth.validationPort'), {
        title: t('server.detailsTitle'),
        variant: 'warning',
      });
      portInput.focus();
      return;
    }

    const isCfCa = this.modalAuthMode === 'cf_ca';
    let cfSshCaTeam: string | null = null;
    if (isCfCa) {
      const teamInput = document.getElementById('server-cf-ca-team') as HTMLInputElement | null;
      cfSshCaTeam = teamInput?.value.trim() || '';
      if (!cfSshCaTeam) {
        notify(t('auth.cfTeamRequired'), {
          title: t('server.detailsTitle'),
          variant: 'warning',
        });
        teamInput?.focus();
        return;
      }
    }

    const authMethod =
      this.modalAuthMode === 'key' || this.modalAuthMode === 'cf_ca'
        ? 'publickey'
        : this.modalAuthMode;
    const selectedCredentialId =
      (this.modalAuthMode === 'password' || this.modalAuthMode === 'key') && !isCfCa
        ? this.modalSelectedCredentialId
        : null;
    const detachedFromLibrary =
      this.editingServerId !== null &&
      this.editingOriginalCredentialId !== null &&
      selectedCredentialId === null;
    const useEmptyPassword =
      selectedCredentialId === null &&
      authMethod === 'password' &&
      (document.getElementById('server-empty-password') as HTMLInputElement).checked;
    let credential =
      selectedCredentialId !== null || authMethod === 'none' || useEmptyPassword || isCfCa
        ? ''
        : authMethod === 'publickey'
          ? privateKey
          : password;
    const authMethodChanged =
      this.editingServerId !== null &&
      this.editingOriginalAuthMethod !== null &&
      authMethod !== this.editingOriginalAuthMethod;

    // 只有非 CF CA、未引用凭据库的常规私钥模式必须非空；编辑已有独立密码时留空仍保留原值。
    if (
      selectedCredentialId === null &&
      authMethod === 'publickey' &&
      !isCfCa &&
      (!this.editingServerId || authMethodChanged || detachedFromLibrary) &&
      !credential
    ) {
      notify(
        authMethodChanged
          ? t('server.credentialRequiredAfterAuthChange')
          : t('auth.validationPrivateKey'),
        {
          title: t('auth.incompleteCredentials'),
          variant: 'warning',
        }
      );
      (document.getElementById('server-private-key') as HTMLTextAreaElement)?.focus();
      return;
    }

    let cleanTunnelHost: string | null = null;
    if (isTunnel) {
      cleanTunnelHost = host
        .replace(/^(https?|wss?):\/\//i, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '');
      if (!isValidTunnelHostname(cleanTunnelHost)) {
        notify(t('server.invalidTunnelHost'), {
          title: t('server.detailsTitle'),
          variant: 'warning',
        });
        document.getElementById('server-host')?.focus();
        return;
      }
    }

    const submitBtn = document.getElementById('server-submit-btn') as HTMLButtonElement;
    this.sshSaving = submitBtn.disabled = true;
    submitBtn.innerHTML = `
      <span class="material-symbols-outlined animate-spin" style="font-size: 18px;">progress_activity</span>
      ${t('server.saving')}
    `;

    try {
      if (selectedCredentialId === null && authMethod === 'publickey' && credential) {
        const prepared = await preparePrivateKey(credential, true);
        if (!prepared || generation !== this.modalGeneration || this.modalAuthMode !== 'key' ||
            (document.getElementById('server-host') as HTMLInputElement).value.trim() !== host ||
            (document.getElementById('server-username') as HTMLInputElement).value.trim() !== username ||
            (document.getElementById('server-private-key') as HTMLTextAreaElement).value !== privateKey ||
            (this.modalTransportMode === 'cf_tunnel') !== isTunnel) return;
        credential = prepared.key;
      }
      const body: ServerSavePayload = {
        name,
        host,
        port,
        username,
        auth_method: authMethod,
        tags,
        transport_type: this.modalTransportMode,
        jump_server_id: isTunnel ? null : jumpServerId,
      };
      const preserveHiddenCfCa =
        !this.cfSshCaEnabled &&
        Boolean(this.editingOriginalCfTeam) &&
        authMethod === 'publickey' &&
        !authMethodChanged &&
        selectedCredentialId === null;
      if (!preserveHiddenCfCa) {
        body.cf_ssh_ca_team = isCfCa ? cfSshCaTeam : null;
      }
      if (selectedCredentialId !== null) {
        body.credential_id = selectedCredentialId;
      } else {
        if (detachedFromLibrary) {
          body.credential_id = null;
        }
        if (
          credential ||
          (authMethod === 'password' &&
            (!this.editingServerId || authMethodChanged || useEmptyPassword || detachedFromLibrary))
        ) {
          body.credential = credential;
        }
      }

      if (isTunnel && cleanTunnelHost) {
        body.cf_tunnel_host = cleanTunnelHost;
        const clientId = (
          document.getElementById('server-cf-client-id') as HTMLInputElement | null
        )?.value.trim();
        const clientSecret = (
          document.getElementById('server-cf-client-secret') as HTMLInputElement | null
        )?.value.trim();
        if (clientId !== undefined) body.cf_access_client_id = clientId;
        if (clientSecret) {
          body.cf_access_client_secret = clientSecret;
        } else if (this.clearCfAccessClientSecret) {
          body.cf_access_client_secret = '';
        }
      }

      // 直连入口或 Cloudflare 隧道入口均可提交手动区域偏好以优化调度
      const regionSelect = document.getElementById('server-region') as HTMLSelectElement | null;
      if (regionSelect && (isTunnel || jumpServerId === null)) {
        body.region = regionSelect.value || '';
      }

      if (this.sshExpiryControl) {
        const expiryPayload = this.sshExpiryControl.getPayload();
        if (editingServerId) {
          if (!this.sshExpiryControl.isEqualTo(this.editingOriginalExpiry)) {
            body.expiry = expiryPayload;
          }
        } else if (expiryPayload !== null) {
          body.expiry = expiryPayload;
        }
      }

      // 保存请求（后端在保存时会同步推断 locationHint，故时间可能略长）
      let res: Response;
      if (editingServerId) {
        res = await fetch(`/api/servers/${editingServerId}`, {
          method: 'PUT',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      } else {
        res = await fetch('/api/servers', {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      }

      const responseData = await readApiJson<ServerSaveResponse>(res, 'api.requestFailed');
      if (generation !== this.modalGeneration || this.disposed) {
        if (!this.disposed) await this.fetchServers();
        return;
      }
      const debugLines = Array.isArray(responseData._debug)
        ? responseData._debug.filter((line): line is string => typeof line === 'string')
        : null;

      // DEBUG_MODE 时，响应中包含 _debug 字段：显示完整调试日志
      if (debugLines) {
        console.log('[locationHint 调试信息]');
        for (const msg of debugLines) console.log(msg);
        this.showDebugNotification(debugLines);
      }

      // 非调试模式：用简短 toast 提示推断结果，让用户知道区域调度已生效
      // POST 与 PUT 路径后端均会返回最新记录（含 inferred_hint 字段）
      if (!debugLines) {
        if (isTunnel) {
          const userRegion = body.region || null;
          if (userRegion) {
            notify(t('server.savedRegion', { region: regionLabel(userRegion) }), {
              variant: 'success',
            });
          } else {
            notify(t('server.savedTunnel'), { variant: 'success' });
          }
        } else if (jumpServerId === null) {
          const inferred = responseData.inferred_hint || null;
          const userRegion = body.region || null;
          if (userRegion || inferred) {
            // 用户手动指定优先显示手动值，否则显示系统推断值
            const hint = userRegion || inferred;
            notify(t('server.savedRegion', { region: regionLabel(hint) }), { variant: 'success' });
          } else {
            // 推断失败（私网 IP / 限流 / 未命中映射表）
            notify(t('server.savedAuto'), {
              title: t('feedback.success'),
              variant: 'warning',
            });
          }
        } else {
          notify(t('server.savedViaJump'), { variant: 'success' });
        }
      }

      this.hideModal();
      await this.fetchServers();
    } catch (e) {
      if (generation === this.modalGeneration && !this.disposed) {
        notify(e instanceof Error ? e.message : String(e), {
          title: t('feedback.danger'),
          variant: 'danger',
        });
      }
    } finally {
      // An old unlock/save must never mutate a subsequently opened editor's controls.
      if (generation === this.modalGeneration) {
        this.sshSaving = false;
        this.syncModalSubmit();
        submitBtn.innerHTML = `
          <span class="material-symbols-outlined" style="font-size: 18px;">save</span>
          ${this.editingServerId ? t('server.update') : t('server.save')}
        `;
      }
    }
  }

  // ==================== DEBUG 通知 ====================

  private showDebugNotification(debugLines: string[]): void {
    // 创建通知元素
    const notification = document.createElement('div');
    notification.className =
      'fixed bottom-4 right-4 z-[200] max-w-md p-4 rounded-lg shadow-2xl border border-[var(--accent)] bg-[var(--bg-surface)] text-[var(--text)] font-mono text-[11px] leading-relaxed custom-scrollbar';
    notification.style.maxHeight = '300px';
    notification.style.overflowY = 'auto';

    const title = document.createElement('div');
    title.className = 'text-[var(--accent)] font-bold mb-2 text-xs';
    title.textContent = '[locationHint 调试信息]';
    notification.appendChild(title);

    const content = document.createElement('div');
    content.className = 'text-muted whitespace-pre-wrap';
    content.textContent = debugLines.join('\n');
    notification.appendChild(content);

    const closeBtn = document.createElement('button');
    closeBtn.className =
      'absolute top-2 right-2 text-muted hover:text-[var(--accent)] cursor-pointer';
    closeBtn.innerHTML =
      '<span class="material-symbols-outlined" style="font-size: 16px;">close</span>';
    closeBtn.onclick = () => notification.remove();
    notification.appendChild(closeBtn);

    document.body.appendChild(notification);

    // 8 秒后自动消失
    setTimeout(() => {
      if (notification.parentNode) {
        notification.style.transition = 'opacity 0.3s';
        notification.style.opacity = '0';
        setTimeout(() => notification.remove(), 300);
      }
    }, 8000);
  }

  // ==================== 退出登录 ====================

  private async logout(): Promise<void> {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { logoutUrl?: string };
      if (data?.logoutUrl === '/cdn-cgi/access/logout') {
        window.location.href = '/cdn-cgi/access/logout';
        return;
      }
    } catch {
      // 即使请求失败也清除本地状态
    }
    this.onLogout();
  }

  // ==================== 工具函数 ====================

  private escapeHtml(text: string): string {
    return this.escapeAttr(text);
  }

  private escapeAttr(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}
