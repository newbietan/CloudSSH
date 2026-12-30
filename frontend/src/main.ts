import type { LegacyRsaRetry } from '../../src/known-hosts-schema';
import { AIConfigPanel } from './ai-config';
import { ExpiryReminderPanel } from './expiry-reminders';
import { openAdminHashGeneratorDialog } from './admin-hash-generator';
import { closeAdminGitHubBinding, consumeAdminGitHubReturn, openAdminGitHubBinding } from './admin-github-binding';
import { ConnectionForm } from './auth-form';
import { loadKnownHost } from './known-hosts';
import { type AppConfig, type InitialUser, isInitialUser, loadInitialAppState } from './app-bootstrap';
import { clearLegacyAgentSessionDrafts, clearUserAgentSessionDrafts } from './agent/session-draft';
import { initI18n, onLocaleChange, t } from './i18n';
import { initLocalFrame, LOCAL_APP, type SessionSocket } from './local-session';
import { savedLogin, showLocalInventory } from './local-device-form';
import { registerLocalSessionHandler } from './local-setup';
import { initRouteFrame } from './route-frame';
import { showSiteTrust } from './site-trust';
import { MobileTerminalController } from './mobile-terminal';
import { MobileShortcutsManager } from './mobile-shortcuts-manager';
import { ServerList } from './server-list';
import {
  type ClaimedShare,
  renderShareEnded,
  renderShareLanding,
  takeShareTokenFromLocation,
} from './share-session';
import { SnippetManager } from './snippet-manager';
import { TabManager } from './tab-manager';
import type { ReconnectWebSocketFactory, SSHHostInfo, SSHTerminal } from './terminal';
import {
  applyBuiltInTheme,
  applyImportedTheme,
  type BuiltInThemeName,
  isBuiltInTheme,
  normalizeImportedTheme,
} from './theme';
import { LiquidSegmentedThemeControl } from './theme-segmented';
import { LiquidSegmentedDrawerControl } from './drawer-segmented';
import { customThemeModal, customThemeStore } from './custom-theme-manager';
import { requestCloudflareSshCertificate } from './cf-ssh-ca';
import { notify } from './ui-feedback';
import { initVersionNotice } from './version-notice';
import { initPwa } from './pwa';
import { McpManager } from './mcp-manager';
import { rdpEntryId, RdpWorkspace } from './rdp-workspace';
import { serverOwnerKey } from './server-removal';
import { mountAssistantIcons } from './assistant-icons';

// ==================== 全局状态 ====================

let tabManager: TabManager | null = null;
let rdpWorkspace: RdpWorkspace | undefined;
let connectionForm: ConnectionForm | null = null;
let appConfig: AppConfig | null = null;
let serverList: ServerList | null = null;
let isLoggedIn = false;
let currentGithubId: number | null = null;
let sharedSessionMode = false;
const mobileShortcutsManager = new MobileShortcutsManager();
const mobileTerminalController = new MobileTerminalController(
  () => tabManager?.getActiveTab()?.terminal ?? null,
  mobileShortcutsManager
);
const snippetManager = new SnippetManager({
  getTerminal: () => tabManager?.getActiveTab()?.terminal ?? null,
  isAuthenticated: () => isLoggedIn && !sharedSessionMode,
  onStateChange: () => syncDrawerSegmentedControl(),
});

const mcpManager = new McpManager(() => {
  if (!isLoggedIn || sharedSessionMode) return null;
  const tab = tabManager?.getActiveTab();
  const session = tab?.terminal.getMcpSession();
  return tab && session ? { ...session, label: tab.label } : null;
});

function setUserSpaceMenuOpen(open: boolean): void {
  document.getElementById('user-space-header-actions')?.classList.toggle('is-open', open);
  document.getElementById('user-space-more-btn')?.setAttribute('aria-expanded', String(open));
}

function initUserSpaceMobileMenu(): void {
  const button = document.getElementById('user-space-more-btn');
  const menu = document.getElementById('user-space-header-actions');
  if (!button || !menu) return;

  button.addEventListener('click', () => {
    setUserSpaceMenuOpen(!menu.classList.contains('is-open'));
  });
  menu.addEventListener('click', (event) => {
    if ((event.target as HTMLElement).closest('button')) setUserSpaceMenuOpen(false);
  });
  menu.addEventListener('change', () => setUserSpaceMenuOpen(false));
  document.addEventListener(
    'pointerdown',
    (event) => {
      const target = event.target as Node | null;
      if (target && (button.contains(target) || menu.contains(target))) return;
      setUserSpaceMenuOpen(false);
    },
    true
  );
}

function initServerPaginationBreakpoints(): void {
  const queries = [
    window.matchMedia('(max-width: 767px)'),
    window.matchMedia('(max-width: 1180px) and (pointer: coarse)'),
  ];
  for (const query of queries) {
    query.addEventListener('change', () => serverList?.refreshPageSize());
  }
}

/** 获取或初始化 TabManager 单例 */
function getTabManager(): TabManager {
  if (!tabManager) {
    tabManager = new TabManager('tab-bar', 'terminal-area');
    tabManager.setAllTabsClosedHandler(() => {
      showOfflineUI();
    });
    tabManager.setUser(currentGithubId);
    // 连接后检测到操作系统 → 即时更新服务器列表卡片图标
    tabManager.setOSDetectedHandler((serverId, os) => {
      serverList?.updateServerOS(serverId, os);
    });
    // 标签数量变化 → 同步“返回终端”按钮显隐
    tabManager.setTabsChangedHandler(() => {
      syncConnectionBackButtons();
    });
    // 右键标签页克隆会话
    tabManager.setDuplicateTabHandler(async (tab, click) => {
      const serverId = tab.hostInfo?.serverId;
      if (!serverId) {
        notify(t('terminal.duplicateAnonymousUnsupported'), { variant: 'warning' });
        return;
      }
      try {
        const route = await serverList?.duplicateRoute(serverId, click);
        const ws = route?.socket ?? await requestSavedServerWebSocket(serverId, tab.hostInfo?.cfSshCaTeam);
        const hostInfo = { ...tab.hostInfo!, routeObserver: route?.routeObserver };
        // A new transfer or account/tab teardown may have happened during token acquisition.
        if (!tab.containerEl.isConnected) { ws.close(1000); return; }
        showTerminalFromServer(ws, tab.label, hostInfo);
      } catch (e) {
        notify(e instanceof Error ? e.message : String(e), { variant: 'danger' });
      }
    });

    // 绑定 new-tab-btn
    bindNewTabButton();
  }
  return tabManager;
}

function bindNewTabButton(): void {
  // 使用事件委托，因为 TabManager.renderTabBar() 会重建按钮
  document.getElementById('tab-bar')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('#new-tab-btn');
    if (!btn) return;
    // 点击 + 按钮：回到连接页面以创建新连接
    showConnectionPage();
  });
}

function syncConnectionBackButtons(): void {
  const hasTabs = tabManager?.hasAnyTab() ?? false;
  document.getElementById('back-to-terminal-btn')?.classList.toggle('hidden', !hasTabs);
  document.getElementById('back-to-terminal-from-auth-btn')?.classList.toggle('hidden', !hasTabs);
}

function activateTerminalView(): void {
  document.getElementById('auth-section')!.classList.add('hidden');
  document.getElementById('user-space-section')!.classList.add('hidden');
  document.getElementById('user-space-section')!.classList.remove('flex');
  serverList?.hideModal();
  document.getElementById('terminal-section')!.classList.remove('hidden');
  document.getElementById('terminal-section')!.classList.add('flex');
  document.body.classList.add('terminal-active');
  requestAnimationFrame(() => {
    terminalDrawerControl?.refresh();
  });
}

function showTerminalSection(): void {
  if (!tabManager || !tabManager.hasAnyTab()) return;
  activateTerminalView();
  tabManager.setTerminalViewActive(true);
  syncDrawerSegmentedControl();
  const terminal = tabManager.getActiveTab()?.terminal;
  terminal?.setRemoteCopyVisible(true);
  terminal?.fit();
}

function bindBackToTerminalButtons(): void {
  document.getElementById('back-to-terminal-btn')?.addEventListener('click', () => {
    showTerminalSection();
  });
  document.getElementById('back-to-terminal-from-auth-btn')?.addEventListener('click', () => {
    showTerminalSection();
  });
  // 支持 Esc 快速返回已有的终端会话
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const terminalHidden =
      document.getElementById('terminal-section')?.classList.contains('hidden') ?? true;
    if (!terminalHidden) return;
    if (!tabManager?.hasAnyTab()) return;
    if (document.querySelector('dialog[open], [aria-modal="true"]:not(dialog, .hidden, [hidden])')) return;
    event.preventDefault();
    showTerminalSection();
  });
}

// ==================== 独立终端标签页模式 ====================

function isTerminalTab(): boolean {
  const params = new URLSearchParams(window.location.search);
  return params.has('wsUrl');
}

function validateWsUrl(wsUrl: string): boolean {
  try {
    const url = new URL(wsUrl);
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return false;
    if (url.pathname !== '/api/ssh') return false;
    return (
      url.origin === window.location.origin ||
      url.origin === window.location.origin.replace(/^http/, 'ws')
    );
  } catch {
    return false;
  }
}

function initTerminalTab(): void {
  const params = new URLSearchParams(window.location.search);
  const wsUrl = params.get('wsUrl')!;
  const serverName = params.get('name') || 'Server';
  const host = params.get('host') || '';
  const port = parseInt(params.get('port') || '0', 10) || 0;

  if (!validateWsUrl(wsUrl)) {
    const errorDiv = document.createElement('div');
    errorDiv.style.color = 'var(--error)';
    errorDiv.style.padding = '2em';
    errorDiv.style.fontFamily = 'monospace';
    errorDiv.textContent = t('terminal.invalidUrl');
    document.getElementById('app')!.replaceChildren(errorDiv);
    return;
  }

  // 隐藏所有非终端元素
  document.getElementById('auth-section')!.classList.add('hidden');
  document.getElementById('user-space-section')!.classList.add('hidden');
  document.getElementById('user-space-section')!.classList.remove('flex');
  document.getElementById('terminal-section')!.classList.remove('hidden');
  document.getElementById('terminal-section')!.classList.add('flex');
  document.body.classList.add('terminal-active');

  // 匿名模式直连：确保 AI Agent 入口隐藏
  document.getElementById('agent-toggle-btn')?.classList.add('hidden');
  document.getElementById('mobile-agent-btn')?.classList.add('hidden');
  document.getElementById('mobile-shortcuts-terminal-btn')?.classList.add('hidden');

  // 隐藏标签栏（URL 直连模式只有一个标签，不需要标签栏）
  const tabBar = document.getElementById('tab-bar');
  if (tabBar) tabBar.style.display = 'none';

  const tm = getTabManager();
  const tab = tm.createTab(serverName, host && port ? { host, port } : undefined);

  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  const hostInfo = host && port ? { host, port } : undefined;
  // A standalone URL may point at a share or a resume of unknown origin. Never grant
  // clipboard access for those; the normal in-app resume inherits the original policy.
  const endpoint = new URL(wsUrl);
  const allowRemoteCopy = endpoint.pathname === '/api/ssh' &&
    !['share_ref', 'share_ticket', 'session', 'resume_token'].some(key => endpoint.searchParams.has(key));
  tab.terminal.connectWithWebSocket(ws, hostInfo, { allowRemoteCopy });
}

// ==================== 页面切换 ====================

function deactivateTerminalView(reason: 'leave' | 'server-picker' = 'leave'): void {
  const terminal = tabManager?.getActiveTab()?.terminal;
  terminal?.cancelPendingPaste();
  terminal?.setRemoteCopyVisible(false);
  if (reason === 'server-picker') {
    tabManager?.setTerminalViewActive(false);
    snippetManager.close();
    terminalDrawerControl?.setActive(null);
  } else {
    closeAllDrawers();
  }
  mobileTerminalController.leaveTerminal();
  document.getElementById('terminal-section')!.classList.add('hidden');
  document.getElementById('terminal-section')!.classList.remove('flex');
  document.body.classList.remove('terminal-active');
}

function showAuthSection(): boolean {
  registerLocalSessionHandler(null);
  closeAdminGitHubBinding();
  expiryReminderPanel.close();
  const bindingButton = document.getElementById('admin-github-binding-btn') as HTMLButtonElement | null;
  if (bindingButton) {
    bindingButton.hidden = true;
    bindingButton.onclick = null;
  }
  mcpManager.setIdentity(null);
  if (!appConfig) return false;
  if (window.crossOriginIsolated && appConfig.rdpEnabled && location.search !== '?signin') {
    // A signed-out page needs the ordinary non-isolated document for OAuth/Turnstile.
    document.getElementById('app')!.hidden = true;
    location.replace('/?signin');
    return false;
  }
  deactivateTerminalView();
  document.getElementById('auth-section')!.classList.remove('hidden');
  document.getElementById('user-space-section')!.classList.add('hidden');
  document.getElementById('user-space-section')!.classList.remove('flex');
  document.getElementById('server-modal')!.classList.add('hidden');
  document.getElementById('server-modal')!.classList.remove('flex');

  // 匿名模式/退出登录：隐藏 AI Agent 按钮（桌面分段条与移动端菜单）
  document.getElementById('agent-toggle-btn')?.classList.add('hidden');
  document.getElementById('mobile-agent-btn')?.classList.add('hidden');
  document.getElementById('mobile-shortcuts-terminal-btn')?.classList.add('hidden');
  mobileShortcutsManager.setLoggedIn(false);

  if (!connectionForm) {
    connectionForm = new ConnectionForm({
      config: appConfig,
      openTerminal: (label, hostInfo) => showTerminalWithNewTab(label, hostInfo).tab,
      closeTerminal: (id) => getTabManager().closeTab(id),
    });
  }
  syncConnectionBackButtons();
  return true;
}

function showUserSpace(user: InitialUser, config: AppConfig): void {
  deactivateTerminalView();
  const bindingButton = document.getElementById('admin-github-binding-btn') as HTMLButtonElement;
  const canManageAdminBinding =
    user.login_method === 'password' &&
    (config.adminGitHubBindingEnabled === true || config.authMode === 'password');
  bindingButton.hidden = !canManageAdminBinding;
  bindingButton.onclick = canManageAdminBinding ? () => void openAdminGitHubBinding(config) : null;
  mcpManager.setIdentity(serverOwnerKey(user), config.authMode);
  const previousGithubId = currentGithubId;
  isLoggedIn = true;
  registerLocalSessionHandler(session => {
    const hostInfo: SSHHostInfo = {
      host: session.host,
      port: session.port,
      username: session.username,
      isLocal: true,
    };
    const { terminal } = showTerminalWithNewTab(session.label, hostInfo);
    terminal.mount();
    terminal.connectWithWebSocket(session.socket, hostInfo);
  });
  currentGithubId = user.github_id;
  tabManager?.setUser(currentGithubId);
  if (previousGithubId !== null && previousGithubId !== currentGithubId) {
    clearUserAgentSessionDrafts(previousGithubId);
  }
  customThemeStore.setLoggedIn(true);
  document.getElementById('auth-section')!.classList.add('hidden');
  document.getElementById('user-space-section')!.classList.remove('hidden');
  document.getElementById('user-space-section')!.classList.add('flex');
  requestAnimationFrame(() => {
    userThemeSegmentedControl?.refresh();
  });

  // Show agent toggle button for logged-in users
  document.getElementById('agent-toggle-btn')?.classList.remove('hidden');
  document.getElementById('mobile-agent-btn')?.classList.remove('hidden');
  document.getElementById('mobile-shortcuts-terminal-btn')?.classList.remove('hidden');
  mobileShortcutsManager.setLoggedIn(true);

  serverList?.disposeRdp();
  rdpWorkspace?.dispose();
  rdpWorkspace = config.rdpEnabled ? new RdpWorkspace(
    () => tabManager?.hasAnyTab() === true, () => { void serverList?.fetchRdpProfiles(); }, false,
    async () => {
      const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (!response.ok) return false;
      const fresh: unknown = await response.json();
      return isInitialUser(fresh) && fresh.id === user.id && serverOwnerKey(fresh) === serverOwnerKey(user);
    },
  ) : undefined;
  serverList = new ServerList(
    user,
    // onLogout 回调
    () => {
      isLoggedIn = false;
      currentGithubId = null;
      customThemeStore.setLoggedIn(false);
      serverList?.disposeRdp();
      rdpWorkspace?.dispose();
      rdpWorkspace = undefined;
      serverList = null;
      tabManager?.setUser(null);
      // Dispose panels before clearing storage so late frames cannot recreate drafts.
      clearUserAgentSessionDrafts(user.github_id);
      clearLegacyAgentSessionDrafts();
      showAuthSection();
    },
    // onConnect 回调 — 在当前页面创建新标签
    showTerminalFromServer,
    config, async (row, signal) => {
      const login = await savedLogin(row);
      if (!login || signal.aborted || !isLoggedIn) return;
      const { host, port, username, authMethod } = row;
      let known;
      try { known = await loadKnownHost(host, port, true); }
      catch { notify(t('local.storageError'), { variant: 'danger' }); return; }
      if (signal.aborted || !isLoggedIn) return;
      const { terminal, tab } = showTerminalWithNewTab(row.name || `${username}@${host}`, { host, port, username });
      try {
        await terminal.connect({
          host, port, username, authMethod, password: login.password, privateKey: login.privateKey,
          expectedFingerprint: known?.fingerprint, expectedHostKeyType: known?.keyType,
          locationHint: row.region,
        });
      } catch { getTabManager().closeTab(tab.id); }
    }, id => { void rdpWorkspace?.open(id); }
  );
}

/** 显示连接页面（匿名 → auth-form，登录 → 服务器列表） */
function showConnectionPage(): void {
  if (tabManager) tabManager.runAfterTransferConfirmation(showConnectionPageConfirmed);
  else showConnectionPageConfirmed();
}

function showConnectionPageConfirmed(): void {
  if (isLoggedIn) {
    deactivateTerminalView('server-picker');
    document.getElementById('user-space-section')!.classList.remove('hidden');
    document.getElementById('user-space-section')!.classList.add('flex');
    requestAnimationFrame(() => {
      userThemeSegmentedControl?.refresh();
    });
    void serverList?.refresh(tabManager?.hasAnyTab() ? 'ssh-picker' : 'all');
  } else {
    showAuthSection();
  }
  syncConnectionBackButtons();
}

function showOfflineUI(): void {
  if (sharedSessionMode) {
    deactivateTerminalView();
    renderShareEnded();
    return;
  }
  if (isTerminalTab()) {
    mobileTerminalController.leaveTerminal();
    window.close();
    return;
  }

  // 如果还有其他标签，不回到连接页
  if (tabManager && tabManager.hasAnyTab()) {
    return;
  }

  deactivateTerminalView();

  if (isLoggedIn) {
    document.getElementById('user-space-section')?.classList.remove('hidden');
    document.getElementById('user-space-section')?.classList.add('flex');
    void serverList?.refresh();
  } else {
    showAuthSection();
  }

  const statusText = document.getElementById('status-text');
  if (statusText) {
    const dot = document.createElement('span');
    dot.className = 'w-2 h-2 bg-surface-dot inline-block';
    statusText.replaceChildren(dot, document.createTextNode(t('auth.statusOffline')));
  }
}

/** 在终端页面创建新标签并显示终端视图 */
function showTerminalWithNewTab(
  displayLabel: string,
  hostInfo?: SSHHostInfo
): { tab: ReturnType<TabManager['createTab']>; terminal: SSHTerminal } {
  activateTerminalView();

  const tm = getTabManager();
  const tab = tm.createTab(displayLabel, hostInfo);
  tm.setTerminalViewActive(true);
  document.getElementById('mobile-shortcuts-terminal-btn')?.classList.toggle('hidden', !isLoggedIn || sharedSessionMode);

  return { tab, terminal: tab.terminal };
}

function showTerminalFromServer(connection: string | SessionSocket, serverName: string, hostInfo?: SSHHostInfo): void {
  if (typeof connection === 'string' && !validateWsUrl(connection)) {
    notify(t('server.invalidWs'), {
      title: t('server.connectFailed'),
      variant: 'danger',
    });
    return;
  }

  // The picker may no longer be visible by the time a route/ticket is ready.
  // Never hide an active transfer without checking again at tab activation.
  getTabManager().runAfterTransferConfirmation(() => {
    const ws = typeof connection === 'string' ? new WebSocket(connection) : connection;
    const { terminal } = showTerminalWithNewTab(serverName, hostInfo);
    terminal.mount();
    const serverId = hostInfo?.serverId;
    // After a dropped direct shell its path is cooling down. A fresh Worker
    // ticket is required; never attempt to resume a local transport in a DO.
    const reconnectFactory: ReconnectWebSocketFactory | undefined = serverId && hostInfo
      ? async retry => {
          const socket = await requestSavedServerWebSocket(serverId, hostInfo.cfSshCaTeam, retry);
          hostInfo.routeObserver = serverList?.workerObserver(serverId);
          return socket;
        }
      : undefined;
    terminal.connectWithWebSocket(ws, hostInfo, { reconnectFactory });
  }, undefined, () => { if (typeof connection !== 'string') connection.close(1000); });
}

function showSharedTerminal(claim: ClaimedShare): void {
  if (!validateWsUrl(claim.wsUrl)) {
    renderShareEnded();
    return;
  }
  sharedSessionMode = true;
  isLoggedIn = false;
  document.getElementById('agent-toggle-btn')?.classList.add('hidden');
  document.getElementById('mobile-agent-btn')?.classList.add('hidden');
  document.getElementById('mobile-shortcuts-terminal-btn')?.classList.add('hidden');
  document.getElementById('snippet-toggle-btn')?.classList.add('hidden');
  document.getElementById('mobile-snippets-btn')?.classList.add('hidden');
  const tabBar = document.getElementById('tab-bar');
  if (tabBar) tabBar.style.display = 'none';
  const { terminal } = showTerminalWithNewTab(claim.serverName);
  terminal.mount();
  const socket = new WebSocket(claim.wsUrl);
  socket.binaryType = 'arraybuffer';
  // 分享会话：仅允许秒级恢复（ticket 已一次性消费，完整重连不可能），
  // 恢复彻底失败时在终端内宣告分享结束。
  terminal.connectWithWebSocket(socket, undefined, { resumeOnly: true });
}

async function requestSavedServerWebSocket(
  serverId: number,
  cfSshCaTeam?: string | null,
  legacyRsaRetry?: LegacyRsaRetry
): Promise<WebSocket> {
  let ephemeralCredential: string | undefined;
  if (cfSshCaTeam) {
    const creds = await requestCloudflareSshCertificate(cfSshCaTeam);
    ephemeralCredential = `${creds.privateKey}\n${creds.certificate}`;
  }

  const body = ephemeralCredential || legacyRsaRetry
    ? JSON.stringify({ ephemeralCredential, legacyRsaRetry }) : undefined;
  const response = await fetch(`/api/servers/${serverId}/connect`, {
    method: 'POST',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body,
  });
  if (!response.ok) {
    const contentType = response.headers.get('content-type') || '';
    const message = contentType.includes('application/json')
      ? ((await response.json()) as { error?: string }).error
      : null;
    throw new Error(message || `Connection failed (${response.status})`);
  }

  const { wsUrl, verifyLegacyRsa } = (await response.json()) as { wsUrl?: unknown; verifyLegacyRsa?: unknown };
  if (legacyRsaRetry && verifyLegacyRsa !== true) throw new Error(t('terminal.hostKeyRsaRetryFailed'));
  if (typeof wsUrl !== 'string' || !validateWsUrl(wsUrl)) {
    throw new Error(t('server.invalidWs'));
  }
  const socket = new WebSocket(wsUrl);
  socket.binaryType = 'arraybuffer';
  return socket;
}

// ==================== 断开连接处理 ====================

document.getElementById('disconnect-btn')?.addEventListener('click', () => {
  const tm = tabManager;
  if (!tm) return;

  const tab = tm.getActiveTab();
  if (!tab) return;

  tm.runAfterTransferConfirmation(() => {
    tab.sftpPanel?.hide();
    tab.terminal.disconnect();
    tm.closeActiveTab();
  }, [tab]);
});

// ==================== 抽屉分段控制条与互斥联动 ====================

let terminalDrawerControl: LiquidSegmentedDrawerControl | null = null;

/** 收起所有标签页与全局抽屉（SFTP、Agent、命令片段）并重置顶栏抽屉分段条状态 */
function closeAllDrawers(): void {
  tabManager?.closeAllDrawers();
  snippetManager.close();
  syncDrawerSegmentedControl();
}

function syncDrawerSegmentedControl(): void {
  const tab = tabManager?.getActiveTab();
  if (snippetManager.isOpen()) {
    terminalDrawerControl?.setActive('snippet');
  } else if (tab?.sftpPanel?.isVisible()) {
    terminalDrawerControl?.setActive('sftp');
  } else if (tab?.agentPanel?.isOpen) {
    terminalDrawerControl?.setActive('agent');
  } else {
    terminalDrawerControl?.setActive(null);
  }
}

/**
 * 抽屉互斥开关的唯一入口（桌面分段条与移动端菜单按钮共用）。
 * 返回是否真的发生了状态变化（SFTP 未就绪 / Agent 不可用时为 false）。
 */
function applyDrawerToggle(drawer: 'sftp' | 'snippet' | 'agent', open: boolean): boolean {
  const tab = tabManager?.getActiveTab();
  if (drawer === 'sftp') {
    if (open) {
      // SFTP 面板由 TabManager 的 sessionReady 回调初始化，未就绪时不可打开
      if (!tab?.sftpPanel) return false;
      snippetManager.close();
      tab.agentPanel?.hide();
      tab.sftpPanel.show();
    } else {
      tab?.sftpPanel?.hide();
    }
  } else if (drawer === 'snippet') {
    if (open) {
      tab?.sftpPanel?.hide();
      tab?.agentPanel?.hide();
      void snippetManager.open();
    } else {
      snippetManager.close();
    }
  } else {
    if (open) {
      if (!tab?.agentPanel) return false;
      tab.sftpPanel?.hide();
      snippetManager.close();
      tab.agentPanel.show();
    } else {
      tab?.agentPanel?.hide();
    }
  }
  syncDrawerSegmentedControl();
  return true;
}

function requestDrawerToggle(drawer: 'sftp' | 'snippet' | 'agent', open: boolean): void {
  const apply = () => {
    applyDrawerToggle(drawer, open);
    syncDrawerSegmentedControl();
  };
  const closesSftp = drawer === 'sftp' ? !open : open;
  if (closesSftp && tabManager) tabManager.runAfterTransferConfirmation(apply);
  else apply();
  // While a confirmation is open (or after cancellation), keep the slider on the actual panel.
  syncDrawerSegmentedControl();
}

function initTerminalDrawerControl(): void {
  const drawerBar = document.getElementById('terminal-drawer-segmented-bar');
  if (!drawerBar) return;

  terminalDrawerControl = new LiquidSegmentedDrawerControl(drawerBar, (drawer, open) => {
    requestDrawerToggle(drawer as 'sftp' | 'snippet' | 'agent', open);
  });
}

/**
 * 移动端抽屉入口（#mobile-more-menu 内的 SFTP / AI Agent）。
 * 分段切换器在移动端整体隐藏（.desktop-terminal-action），因此这两个抽屉
 * 必须在移动端菜单里保留平行入口，否则移动端用户将无法使用 SFTP 与 AI 助手。
 */
function initMobileDrawerButtons(): void {
  const closeMenu = () => mobileTerminalController.hideMoreMenu();
  document.getElementById('mobile-tab-actions-btn')?.addEventListener('click', () => {
    closeMenu();
    const anchor = document.getElementById('mobile-more-btn');
    if (anchor) tabManager?.showActiveTabMenu(anchor);
  });

  document.getElementById('mobile-sftp-btn')?.addEventListener('click', () => {
    const tab = tabManager?.getActiveTab();
    requestDrawerToggle('sftp', !(tab?.sftpPanel?.isVisible() ?? false));
    closeMenu();
  });

  document.getElementById('mobile-agent-btn')?.addEventListener('click', () => {
    const tab = tabManager?.getActiveTab();
    requestDrawerToggle('agent', !(tab?.agentPanel?.isOpen ?? false));
    closeMenu();
  });
}

// 移动端命令片段按钮
function toggleSnippetManager(): void {
  requestDrawerToggle('snippet', !snippetManager.isOpen());
}

document.getElementById('mobile-snippets-btn')?.addEventListener('click', toggleSnippetManager);

// ==================== AI Agent 面板设置 ====================

const aiConfigPanel = new AIConfigPanel();
const expiryReminderPanel = new ExpiryReminderPanel((summary) => {
  serverList?.setRemindDaysBefore(summary.remind_days_before);
});

document.getElementById('ai-config-btn')?.addEventListener('click', () => {
  aiConfigPanel.show();
});

document.getElementById('expiry-reminder-btn')?.addEventListener('click', () => {
  expiryReminderPanel.open();
});

document.getElementById('mobile-shortcuts-config-btn')?.addEventListener('click', () => {
  mobileShortcutsManager.showModal();
});

const askAISelectionButton = document.getElementById('ask-ai-selection-btn');
askAISelectionButton?.addEventListener('pointerdown', (event) => {
  // 阻止浮动入口的指针事件干扰终端拖拽状态。
  event.stopPropagation();
});
askAISelectionButton?.addEventListener('click', () => {
  tabManager?.askAIAboutActiveSelection();
});
document.getElementById('mobile-selection-ai-btn')?.addEventListener('click', () => {
  tabManager?.askAIAboutActiveSelection();
});

// ==================== 终端搜索 ====================

document.getElementById('search-btn')?.addEventListener('click', () => {
  tabManager?.getActiveTab()?.terminal.toggleSearch();
});

// ==================== 导出终端日志 ====================

document.getElementById('export-btn')?.addEventListener('click', () => {
  tabManager?.getActiveTab()?.terminal.exportToFile();
});

// ==================== 主题切换 ====================

const CUSTOM_THEME_VALUE = '__custom__';
let themeSelectionRevision = 0;
let userThemeSegmentedControl: LiquidSegmentedThemeControl | null = null;
const themeSelectors = Array.from(
  document.querySelectorAll<HTMLSelectElement>('[data-theme-selector]')
);

function handleThemeSelection(value: string): void {
  if (value === CUSTOM_THEME_VALUE) {
    if (!customThemeStore.hasThemes()) {
      // 未上传过自定义主题 -> 弹窗要求上传
      const fallback = localStorage.getItem('cloudssh_theme_selection') || 'cyberpunk';
      syncThemeSelectors(fallback);
      customThemeModal.show({
        onApplied: () => {
          themeSelectionRevision++;
          syncThemeSelectors(CUSTOM_THEME_VALUE);
          localStorage.setItem('cloudssh_theme_selection', CUSTOM_THEME_VALUE);
        },
        onClosed: () => {
          if (!customThemeStore.hasThemes()) {
            const cur = localStorage.getItem('cloudssh_theme_selection') || 'cyberpunk';
            syncThemeSelectors(cur);
          }
        },
      });
      return;
    }

    const active = customThemeStore.getActiveTheme();
    if (active) {
      applyImportedTheme(active.data);
      localStorage.setItem('cloudssh_imported_theme', JSON.stringify(active.data));
    }
  } else if (isBuiltInTheme(value)) {
    applyBuiltInTheme(value);
  }

  themeSelectionRevision++;
  syncThemeSelectors(value);
  localStorage.setItem('cloudssh_theme_selection', value);
}

for (const selector of themeSelectors) {
  selector.addEventListener('change', (e) => {
    const value = (e.target as HTMLSelectElement).value;
    handleThemeSelection(value);
  });
}

function ensureCustomOption(): void {
  for (const selector of themeSelectors) {
    let option = selector.querySelector<HTMLOptionElement>(`option[value="${CUSTOM_THEME_VALUE}"]`);
    if (!option) {
      option = document.createElement('option');
      option.value = CUSTOM_THEME_VALUE;
      selector.insertBefore(option, selector.firstChild);
    }
    option.textContent = t('theme.custom');
  }
  userThemeSegmentedControl?.ensureCustomButton();
}

function syncThemeSelectors(value: string): void {
  for (const selector of themeSelectors) {
    selector.value = value;
  }
  userThemeSegmentedControl?.syncFromSelect(value, true);
}

// 监听自定义主题仓库变动：若全部主题被删除且当前处于自定义主题，自动回退到内置主题
customThemeStore.subscribe(() => {
  const current = localStorage.getItem('cloudssh_theme_selection');
  if (current === CUSTOM_THEME_VALUE && !customThemeStore.hasThemes()) {
    handleThemeSelection('cyberpunk');
  }
});

// ==================== 主题恢复 ====================

const LEGACY_THEME_MIGRATION: Record<string, BuiltInThemeName> = {
  glacier: 'standard-dark',
  apple: 'liquid-glass',
  gruvbox: 'standard-dark',
  crt: 'cyberpunk',
  glass: 'liquid-glass',
};

/** 恢复主题（在 init 时调用，此时还没有终端实例，只设置 UI 变量） */
function restoreTheme(): void {
  const selection = localStorage.getItem('cloudssh_theme_selection');
  localStorage.removeItem('cloudssh_theme');

  // 旧版内置主题平滑迁移到当前最契合的内置主题
  if (selection && selection in LEGACY_THEME_MIGRATION) {
    const migrated = LEGACY_THEME_MIGRATION[selection];
    localStorage.setItem('cloudssh_theme_selection', migrated);
    applyBuiltInTheme(migrated);
    syncThemeSelectors(migrated);
    return;
  }

  if (isBuiltInTheme(selection)) {
    applyBuiltInTheme(selection);
    syncThemeSelectors(selection);
    return;
  }

  if (selection === CUSTOM_THEME_VALUE && customThemeStore.hasThemes()) {
    const active = customThemeStore.getActiveTheme();
    if (active) {
      applyImportedTheme(active.data);
      localStorage.setItem('cloudssh_imported_theme', JSON.stringify(active.data));
      ensureCustomOption();
      syncThemeSelectors(CUSTOM_THEME_VALUE);
      return;
    }
  }

  const raw = localStorage.getItem('cloudssh_imported_theme');
  if (raw) {
    try {
      const theme = normalizeImportedTheme(JSON.parse(raw));
      if (!theme) throw new Error('Invalid theme');
      localStorage.setItem('cloudssh_imported_theme', JSON.stringify(theme));
      ensureCustomOption();
      if (selection === CUSTOM_THEME_VALUE) {
        applyImportedTheme(theme);
        syncThemeSelectors(CUSTOM_THEME_VALUE);
        return;
      }
    } catch {
      localStorage.removeItem('cloudssh_imported_theme');
    }
  }

  localStorage.setItem('cloudssh_theme_selection', 'cyberpunk');
  applyBuiltInTheme('cyberpunk');
  syncThemeSelectors('cyberpunk');
}

async function saveThemeToCloud(
  theme: ReturnType<typeof normalizeImportedTheme>
): Promise<boolean> {
  if (!theme) return false;
  try {
    const response = await fetch('/api/user/theme', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme_data: theme }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 登录后恢复账号主题。新浏览器没有本地选择时自动启用云端主题；
 * 已明确选择内置主题的当前浏览器只缓存云端主题，不强制覆盖本地选择。
 */
async function restoreCloudTheme(
  initialSelection: string | null,
  expectedSelectionRevision: number
): Promise<void> {
  try {
    const result = await customThemeStore.fetchFromCloud();
    if (result === 'unavailable' || themeSelectionRevision !== expectedSelectionRevision) return;
    if (result === 'restored') {
      const active = customThemeStore.getActiveTheme();
      if (active) {
        localStorage.setItem('cloudssh_imported_theme', JSON.stringify(active.data));
      }
      ensureCustomOption();
      if (initialSelection === null || initialSelection === CUSTOM_THEME_VALUE) {
        localStorage.setItem('cloudssh_theme_selection', CUSTOM_THEME_VALUE);
        if (active) {
          applyImportedTheme(active.data);
        }
        syncThemeSelectors(CUSTOM_THEME_VALUE);
      }
      return;
    }

    // 匿名状态下已导入且当前正在使用的本地主题，在首次登录后补充同步到账号。
    // 仅当本地选择停留在自定义主题时回填：排除「残留但未使用」的陈旧导入被上传到
    // 全新账号的云端主题槽（如密码模式新建管理员搭配既有浏览器状态）。
    const selection = localStorage.getItem('cloudssh_theme_selection');
    if (selection !== CUSTOM_THEME_VALUE) return;
    if (customThemeStore.hasThemes()) {
      await customThemeStore.syncToCloud();
      return;
    }
    const localRaw = localStorage.getItem('cloudssh_imported_theme');
    if (!localRaw) return;
    const localTheme = normalizeImportedTheme(JSON.parse(localRaw));
    if (localTheme) await saveThemeToCloud(localTheme);
  } catch {
    // 云端不可用时继续使用本地主题，不影响 SSH 主流程。
  }
}

// ==================== 初始化 ====================

/**
 * 卡片指针聚光追踪（全主题通用）：
 * 监听 pointermove 并通过 requestAnimationFrame 节流更新 --mx 和 --my，
 * 纯变量传导，零 DOM 重排，GPU 仅更新 radial-gradient 聚光位置。
 * 触屏设备无悬停语义（CSS 侧同步隐藏聚光层），直接不注册以省电。
 */
function initPointerSpecularTracking(): void {
  if (window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) return;

  let rafId: number | null = null;
  let targetCard: HTMLElement | null = null;
  let pointerX = 0;
  let pointerY = 0;

  document.addEventListener(
    'pointermove',
    (e: PointerEvent) => {
      const card = (e.target as HTMLElement | null)?.closest?.(
        '.server-card, .sftp-entry'
      ) as HTMLElement | null;
      if (!card) {
        targetCard = null;
        return;
      }
      targetCard = card;
      pointerX = e.clientX;
      pointerY = e.clientY;

      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          if (targetCard) {
            const rect = targetCard.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              const px = Math.round(((pointerX - rect.left) / rect.width) * 100);
              const py = Math.round(((pointerY - rect.top) / rect.height) * 100);
              targetCard.style.setProperty('--mx', `${px}%`);
              targetCard.style.setProperty('--my', `${py}%`);
            }
          }
          rafId = null;
        });
      }
    },
    { passive: true }
  );

  document.addEventListener(
    'pointerleave',
    () => {
      if (targetCard) {
        targetCard.style.setProperty('--mx', '50%');
        targetCard.style.setProperty('--my', '0%');
        targetCard = null;
      }
    },
    { passive: true }
  );
}

/** #password-setup 路由消费：命中则打开生成器并清地址栏（init 与 hashchange 共用） */
function consumeAdminSetupRoute(): void {
  if (window.location.hash !== '#password-setup') return;
  history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  openAdminHashGeneratorDialog();
}

function finishAppLoading(): void {
  const app = document.getElementById('app')!;
  app.hidden = false;
  app.removeAttribute('inert');
  app.removeAttribute('aria-hidden');
  document.getElementById('app-loading')?.remove();
}

async function init(): Promise<void> {
  if (LOCAL_APP && location.pathname === '/site-trust') {
    initI18n();
    restoreTheme();
    showSiteTrust();
    finishAppLoading();
    return;
  }
  if (LOCAL_APP && location.pathname === '/route') {
    initRouteFrame();
    return;
  }
  if (LOCAL_APP && location.pathname === '/saved') {
    initI18n();
    restoreTheme();
    await showLocalInventory();
    return;
  }
  if (!window.crossOriginIsolated && location.search === '?signin') history.replaceState(null, '', '/' + location.hash);
  if (rdpEntryId()) {
    // The Worker already authenticated this page and checked profile ownership. The iframe,
    // profile, ticket and WS still perform their own checks. Do not mount a second server list.
    initI18n();
    restoreTheme();
    document.getElementById('app-loading')?.remove(); // Keep #app hidden and inert on this route.
    rdpWorkspace = new RdpWorkspace(() => false, () => {}, true);
    return;
  }
  mountAssistantIcons();
  clearLegacyAgentSessionDrafts();
  initI18n();
  initUserSpaceMobileMenu();
  initServerPaginationBreakpoints();
  bindBackToTerminalButtons();
  initPointerSpecularTracking();
  const userSegmentedContainer = document.getElementById('user-theme-segmented-container');
  const userSelect = document.getElementById('user-theme-selector') as HTMLSelectElement | null;
  if (userSegmentedContainer && userSelect) {
    userThemeSegmentedControl = new LiquidSegmentedThemeControl(userSegmentedContainer, userSelect);
    userThemeSegmentedControl.setOnCustomThemeClick((isCurrentlyActive) => {
      if (!customThemeStore.hasThemes()) {
        customThemeModal.show({
          onApplied: () => {
            themeSelectionRevision++;
            userThemeSegmentedControl?.selectTheme(CUSTOM_THEME_VALUE);
          },
        });
        return;
      }

      if (!isCurrentlyActive) {
        userThemeSegmentedControl?.selectTheme(CUSTOM_THEME_VALUE);
        return;
      }

      customThemeModal.show({
        onApplied: () => {
          themeSelectionRevision++;
          userThemeSegmentedControl?.selectTheme(CUSTOM_THEME_VALUE);
        },
      });
    });
  }

  initTerminalDrawerControl();
  mcpManager.init();
  initMobileDrawerButtons();

  document.addEventListener('cloudssh:active-terminal-change', () => {
    const host = tabManager?.getActiveTab()?.hostInfo;
    // Browser-only cards have no cloud server ID. An unbound terminal still
    // uses the ordinary account menu until it has a concrete connection target.
    mcpManager.setTerminalAvailable(!host || (!!host.serverId && !host.isLocal));
    snippetManager.close();
    syncDrawerSegmentedControl();
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('#agent-close-btn, [data-sftp-close-btn], #snippet-close-btn')) {
      setTimeout(() => syncDrawerSegmentedControl(), 50);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      setTimeout(() => syncDrawerSegmentedControl(), 50);
    }
  });
  mobileTerminalController.start();
  onLocaleChange(() => {
    if (localStorage.getItem('cloudssh_imported_theme')) ensureCustomOption();
    tabManager?.refreshTranslations();
  });
  const initialThemeSelection = localStorage.getItem('cloudssh_theme_selection');
  restoreTheme();
  // 设置版权年份
  const copyrightYearSpan = document.getElementById('copyright-year');
  if (copyrightYearSpan) {
    copyrightYearSpan.textContent = new Date().getFullYear().toString();
  }

  if (LOCAL_APP) {
    // No cloud auth, route parsing, service worker, deep links or credential import on loopback.
    initLocalFrame();
    appConfig = { authMode: 'anonymous', githubAuthEnabled: false,
      githubAuthRequired: false, turnstileEnabled: false };
    showAuthSection();
    const title = document.querySelector<HTMLElement>('.auth-connection-title')!;
    title.dataset.i18n = 'local.title';
    title.textContent = t('local.title');
    if (window === window.top) {
      const manage = document.createElement('a');
      manage.href = '/site-trust';
      manage.target = '_blank';
      manage.rel = 'noopener noreferrer';
      manage.dataset.i18n = 'local.trustedSites';
      manage.textContent = t('local.trustedSites');
      manage.className = 'local-site-trust text-xs text-primary mt-4';
      document.querySelector('#auth-section main > .cyber-box')?.append(manage);
    }
    document.title = 'CloudSSH Local';
    finishAppLoading();
    return;
  }

  const shareToken = takeShareTokenFromLocation();
  if (shareToken) {
    renderShareLanding(shareToken, showSharedTerminal);
    finishAppLoading();
    return;
  }

  // Optional metadata check is never awaited; share recipients do not need deployment hints.
  initVersionNotice();

  // 独立终端标签页模式：URL 包含 wsUrl 参数
  if (isTerminalTab()) {
    initTerminalTab();
    finishAppLoading();
    return;
  }

  initPwa();

  // #password-setup：单管理员密码登录生成器直路由（全模式可用）。GitHub 模式
  // 页脚不展示生成器入口（升级零感知），切换密码模式/轮换密码均经此 URL
  // 进入（README 引导）。同时监听 hashchange：同页 hash 导航不触发重载，
  // 用户在地址栏粘贴带 hash 的同页 URL 也能打开。
  consumeAdminSetupRoute();
  window.addEventListener('hashchange', consumeAdminSetupRoute);

  const loadingStatus = document.getElementById('app-loading-status')!;
  const loadingError = document.getElementById('app-loading-error')!;
  const retryButton = document.getElementById('app-loading-retry') as HTMLButtonElement;
  let loading = false;
  const loadPage = async (): Promise<void> => {
    if (loading) return;
    loading = true;
    retryButton.disabled = true;
    loadingStatus.classList.remove('hidden');
    loadingStatus.setAttribute('aria-busy', 'true');
    loadingError.classList.add('hidden');
    try {
      const state = await loadInitialAppState();
      appConfig = state.config;
      if (state.user) {
        showUserSpace(state.user, state.config);
        void restoreCloudTheme(initialThemeSelection, themeSelectionRevision);
      } else if (!showAuthSection()) return;
      finishAppLoading();
      consumeAdminGitHubReturn(state.config, state.user?.login_method === 'password');
    } catch {
      // Unknown configuration/authentication is not permission to show an anonymous form.
      loadingStatus.classList.add('hidden');
      loadingError.classList.remove('hidden');
      retryButton.disabled = false;
    } finally {
      loadingStatus.setAttribute('aria-busy', 'false');
      loading = false;
    }
  };
  retryButton.addEventListener('click', () => void loadPage());
  await loadPage();
}

// 导出供 auth-form、server-list 和测试套件使用
export { getTabManager, showTerminalWithNewTab, validateWsUrl, closeAllDrawers, showConnectionPage };

init();
