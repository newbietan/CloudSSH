import { AgentPanel, type AgentReconnectCarryover } from './agent/agent-panel';
import { LocalAgentClient } from './agent/local-agent-client';
import { copyTextToClipboard } from './clipboard';
import { maskIPAddress } from './host-display';
import { t } from './i18n';
import { getNetworkQuality } from './network-quality';
import { LOCAL_APP } from './local-session';
import { SFTPPanel } from './sftp-panel';
import { SSHTerminal, type SSHHostInfo, type TerminalSelectionAnchor } from './terminal';
import { notify } from './ui-feedback';

export type TabState = 'connecting' | 'connected' | 'disconnected';

export interface TabInfo {
  id: string;
  label: string;
  terminal: SSHTerminal;
  sftpPanel: SFTPPanel | null;
  agentPanel: AgentPanel | null;
  localAgentClient: LocalAgentClient | null;
  containerEl: HTMLElement;
  hostInfo?: SSHHostInfo;
  state: TabState;
  cfLatency?: number;
  cfColo?: string;
  wsLatency?: number;
  selectedText: string;
  selectionAnchor: TerminalSelectionAnchor | null;
}

/**
 * TabManager — 管理多个 SSH 会话标签页
 *
 * 每个标签页拥有独立的 SSHTerminal 实例和 SFTPPanel 实例。
 * 切换标签通过隐藏/显示对应的终端容器来实现，WebSocket 连接始终保持。
 */
export class TabManager {
  private tabs: Map<string, TabInfo> = new Map();
  private activeTabId: string | null = null;
  private terminalViewActive = true;
  private tabBarEl: HTMLElement;
  private terminalAreaEl: HTMLElement;
  private tabCounter = 0;
  private githubId: number | null = null;

  /** 标签右键菜单的 document click 监听器（关闭菜单时统一移除，防止累积） */
  private tabCtxCloseHandler: ((e: MouseEvent) => void) | null = null;

  /** 上次渲染的标签 id 集合与活跃 id：入场/激活动画只挂给"新出现"的标签，
      避免 renderTabBar 全量重建导致状态刷新反复重放动画 */
  private lastRenderedTabIds: Set<string> = new Set();
  private lastRenderedActiveId: string | null = null;

  /** 关闭动画进行期间抑制重排：动画结束后由 finish 回调统一补一次渲染 */
  private renderSuppressed = false;

  /** 当所有标签都被关闭时触发，外部可以用它来回到连接页面 */
  private onAllTabsClosed?: () => void;

  /** 连接后检测到远端操作系统时触发（用于更新服务器列表图标） */
  private onOSDetected?: (serverId: number, os: string) => void;

  /** 标签数量变化时触发（用于同步返回终端按钮显隐等） */
  private onTabsChanged?: () => void;

  /** 克隆会话请求回调 */
  private onDuplicateTab?: (tab: TabInfo, click: MouseEvent) => void;

  constructor(tabBarId: string, terminalAreaId: string) {
    this.tabBarEl = document.getElementById(tabBarId)!;
    this.terminalAreaEl = document.getElementById(terminalAreaId)!;
  }

  setUser(githubId: number | null): void {
    if (this.githubId !== githubId) {
      this.githubId = githubId;
      // A delayed shell_ready from an old account must not acquire the new identity.
      if (this.tabs.size > 0) this.closeAllTabs();
    }
    this.updateSelectionAction();
  }

  setAllTabsClosedHandler(handler: () => void): void {
    this.onAllTabsClosed = handler;
  }

  setOSDetectedHandler(handler: (serverId: number, os: string) => void): void {
    this.onOSDetected = handler;
  }

  setTabsChangedHandler(handler: () => void): void {
    this.onTabsChanged = handler;
  }

  setDuplicateTabHandler(handler: (tab: TabInfo, click: MouseEvent) => void): void {
    this.onDuplicateTab = handler;
  }

  // ==================== 创建标签 ====================

  createTab(
    label: string,
    hostInfo?: SSHHostInfo
  ): TabInfo {
    const id = `tab-${++this.tabCounter}-${Date.now()}`;

    // 创建终端容器（flex 布局，支持 AgentPanel 右侧分栏）
    const containerEl = document.createElement('div');
    containerEl.id = `terminal-container-${id}`;
    containerEl.className = 'absolute inset-0 overflow-hidden flex flex-row';
    containerEl.style.display = 'none';
    this.terminalAreaEl.appendChild(containerEl);

    // 内部终端包装器（flex-1 占满剩余空间）
    const terminalInner = document.createElement('div');
    terminalInner.id = `terminal-inner-${id}`;
    terminalInner.className = 'flex-1 min-w-0 relative overflow-hidden';
    containerEl.appendChild(terminalInner);

    // 创建 SSHTerminal 实例（挂在内部包装器上）
    const terminal = new SSHTerminal(terminalInner.id);

    terminal.setSessionConnectingHandler(() => {
      const tab = this.tabs.get(id);
      if (!tab) return;
      tab.state = 'connecting';
      tab.cfLatency = tab.cfColo = tab.wsLatency = undefined;
      this.renderTabBar();
      if (this.activeTabId === id) this.updateStatusBar(tab);
    });

    // 设置会话关闭回调
    terminal.setSessionClosedHandler((_event, willReconnect) => {
      const tab = this.tabs.get(id);
      if (tab) {
        tab.state = willReconnect ? 'connecting' : 'disconnected';
        this.renderTabBar();
        if (this.activeTabId === id) {
          this.updateStatusBar(tab);
        }

        // 清理该标签的 SFTP 面板
        if (tab.sftpPanel) {
          tab.sftpPanel.dispose();
          tab.sftpPanel = null;
        }
        // A transport interruption must not destroy the surviving Agent task UI.
        if (tab.localAgentClient) {
          tab.localAgentClient.dispose();
          tab.localAgentClient = null;
        }
        if (tab.agentPanel) {
          if (willReconnect) tab.agentPanel.suspendConnection();
          else {
            tab.agentPanel.dispose();
            tab.agentPanel = null;
          }
        }
        tab.selectedText = '';
        tab.selectionAnchor = null;
        this.updateSelectionAction(tab);
      }
    });

    // 设置 SSH 就绪回调：初始化 SFTP 面板 + Agent 面板
    terminal.setSessionReadyHandler((resumed = false) => {
      const tab = this.tabs.get(id);
      if (tab) {
        const localSocket = tab.terminal.getLocalSocket();
        // Only the Worker SSH transport can resume an existing Agent session.
        const resumeAgent = resumed && !localSocket;
        let carryover: AgentReconnectCarryover | null = null;
        if (!resumeAgent && tab.agentPanel) {
          tab.localAgentClient?.dispose();
          tab.localAgentClient = null;
          carryover = tab.agentPanel.exportReconnectCarryover();
          if (tab.agentPanel.hasActiveTask()) {
            notify(t('agent.previousSessionEnded'), { variant: 'warning' });
          }
          tab.agentPanel.dispose();
          tab.agentPanel = null;
        }
        tab.state = 'connected';
        this.renderTabBar();
        if (this.activeTabId === id) {
          this.updateStatusBar(tab);
        }

        // 初始化 SFTP 面板
        if (!tab.sftpPanel) {
          tab.sftpPanel = new SFTPPanel(
            () => tab.terminal.getSFTPWebSocketUrl(), tab.hostInfo?.routeObserver?.transfer
          );
          tab.sftpPanel.bindEvents();
        }
        tab.sftpPanel.handleSSHReady();

        // 本地执行不改变云端服务器身份；仅局域网设备禁用服务器记忆与草稿。
        if (this.githubId !== null && !tab.agentPanel) {
          const isLocalDevice = Boolean(tab.hostInfo?.isLocal);
          const panel = new AgentPanel(
            document.body, true, isLocalDevice ? undefined : tab.hostInfo?.serverId,
            this.githubId, carryover, isLocalDevice
          );
          tab.agentPanel = panel;
          this.syncAgentPresentation(tab);
          panel.render();
          if (localSocket) {
            const client = new LocalAgentClient(
              localSocket,
              (lines, chars) => tab.terminal.getRecentOutput(lines, chars),
              msg => panel.handleAgentFrame(msg),
              unexpected => panel.onLocalAgentDisconnect(unexpected)
            );
            tab.localAgentClient = client;
            panel.setWebSocketSend(data => client.send(data));
          } else {
            panel.setWebSocketSend(data => tab.terminal.sendWebSocketMessage(data));
            tab.terminal.setAgentFrameHandler(msg => panel.handleAgentFrame(msg));
          }
          panel.setTerminalFillHandler(
            () => ({
              label: this.getTerminalTargetLabel(tab),
              available: this.activeTabId === tab.id && tab.state === 'connected',
            }),
            (command: string) => {
              const activeTab = this.getActiveTab();
              if (activeTab?.id !== tab.id || tab.state !== 'connected') return false;
              return tab.terminal.fillInput(command);
            }
          );
          // 互斥联动：Agent 打开前自动收起 SFTP 面板
          panel.setBeforeShowHandler(() => {
            tab.sftpPanel?.hide();
          });
          // AgentPanel 展开/收起时触发终端重新适配尺寸
          panel.setLayoutChangeHandler(() => tab.terminal.fit());
          this.updateSelectionAction(tab);
          if (carryover?.wasVisible) panel.show();
        }
        if (resumeAgent) tab.agentPanel?.resumeConnection();
      }
    });

    // 连接后检测到远端操作系统 → 通知外部更新服务器列表图标
    terminal.setOSDetectedHandler((serverId, os) => {
      this.onOSDetected?.(serverId, os);
    });

    // 设置延迟监测更新回调
    terminal.setLatencyUpdatedHandler((cfLatency, cfColo, wsLatency) => {
      const t = this.tabs.get(id);
      if (t) {
        t.cfLatency = cfLatency ?? undefined;
        t.cfColo = cfColo ?? undefined;
        t.wsLatency = wsLatency ?? undefined;
        if (this.activeTabId === id) {
          this.updateStatusBar(t);
        }
      }
    });

    const tab: TabInfo = {
      id,
      label,
      terminal,
      sftpPanel: null,
      agentPanel: null,
      localAgentClient: null,
      containerEl,
      hostInfo,
      state: 'connecting',
      selectedText: '',
      selectionAnchor: null,
    };

    this.tabs.set(id, tab);
    terminal.setSelectionChangeHandler((selection, anchor) => {
      const currentTab = this.tabs.get(id);
      if (!currentTab) return;
      currentTab.selectedText = selection;
      currentTab.selectionAnchor = anchor;
      if (this.activeTabId === id) {
        this.updateSelectionAction(currentTab);
      }
    });
    this.switchTab(id);
    this.renderTabBar();
    this.tabsChanged();

    return tab;
  }

  /** Guard user navigation, never transport teardown. Revalidate identity/tab/panel after a dialog. */
  runAfterTransferConfirmation(action: () => void, affected: TabInfo[] = [...this.tabs.values()], cancelled: () => void = () => {}): void {
    const activeId = this.activeTabId;
    const identity = this.githubId;
    const snapshots = affected.map(tab => ({ tab, panel: tab.sftpPanel }));
    const current = () => this.activeTabId === activeId && this.githubId === identity &&
      snapshots.every(({ tab, panel }) => this.tabs.get(tab.id) === tab && tab.sftpPanel === panel);
    const next = (index: number): void => {
      if (!current()) { cancelled(); return; }
      const snapshot = snapshots[index];
      if (!snapshot) { action(); return; }
      if (snapshot.panel) snapshot.panel.runAfterTransferConfirmation(() => next(index + 1), current, cancelled);
      else next(index + 1);
    };
    next(0);
  }

  // ==================== 切换标签 ====================

  private syncAgentPresentation(tab: TabInfo): void {
    const mode = this.activeTabId === tab.id ? 'active' : 'background';
    tab.agentPanel?.setPresentation(this.terminalViewActive ? mode : 'suspended');
  }

  /** The server picker covers all terminals, but does not close their SSH sessions or AI drawers. */
  setTerminalViewActive(active: boolean): void {
    if (this.terminalViewActive === active) return;
    this.terminalViewActive = active;
    for (const tab of this.tabs.values()) {
      if (!active) tab.sftpPanel?.hide();
      this.syncAgentPresentation(tab);
    }
  }

  switchTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    if (this.activeTabId === tabId) return;

    const prevTab = this.getActiveTab();
    if (prevTab) {
      prevTab.terminal.cancelPendingPaste();
      prevTab.terminal.setRemoteCopyVisible(false);
      prevTab.terminal.setMobileSelectionMode(false);
      prevTab.containerEl.style.display = 'none';
      prevTab.sftpPanel?.hide();
    }

    this.activeTabId = tabId;
    if (prevTab) this.syncAgentPresentation(prevTab);
    tab.containerEl.style.display = 'flex';
    this.syncAgentPresentation(tab);
    document.dispatchEvent(new Event('cloudssh:active-terminal-change'));

    // Hidden tabs can retain their buffers with the built-in renderer.
    if (this.tabs.size > 4) {
      for (const otherTab of this.tabs.values()) {
        if (otherTab !== tab) otherTab.terminal.releaseWebglRenderer();
      }
    }
    tab.terminal.mount();
    tab.terminal.setRemoteCopyVisible(true);

    // 更新状态栏
    this.updateStatusBar(tab);
    this.updateSelectionAction(tab);
    this.renderTabBar();
  }

  // ==================== 关闭标签 ====================

  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    // 退出动画：挂类并抑制重排，动画结束（或兜底超时）后统一补一次渲染。
    // 状态清理照旧同步执行，动画只是标签栏视觉层的延迟移除。
    const tabEl = this.tabBarEl.querySelector(`[data-tab-id="${tabId}"]`);
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    if (tabEl && !reduceMotion) {
      tabEl.classList.add('tab-item--exit');
      this.renderSuppressed = true;
      const finish = () => {
        if (!this.renderSuppressed) return;
        this.renderSuppressed = false;
        this.renderTabBar();
      };
      tabEl.addEventListener('animationend', finish, { once: true });
      // 兜底：motion=none 动画时长归零或动画被禁用时 animationend 可能不触发
      setTimeout(finish, 260);
    }

    // 清理资源
    if (tab.sftpPanel) {
      tab.sftpPanel.dispose();
      tab.sftpPanel = null;
    }
    if (tab.localAgentClient) {
      tab.localAgentClient.dispose();
      tab.localAgentClient = null;
    }
    if (tab.agentPanel) {
      tab.agentPanel.dispose();
      tab.agentPanel = null;
    }
    tab.terminal.dispose();
    tab.containerEl.remove();
    this.tabs.delete(tabId);

    // 如果关闭的是当前活跃标签，切换到其他标签
    if (this.activeTabId === tabId) {
      this.activeTabId = null;
      const remaining = Array.from(this.tabs.keys());
      if (remaining.length > 0) {
        this.switchTab(remaining[remaining.length - 1]);
      } else {
        document.body.classList.remove('agent-panel-open');
        this.onAllTabsClosed?.();
      }
    }

    this.renderTabBar();
    this.updateSelectionAction();
    this.tabsChanged();
  }

  closeAllTabs(): void {
    const tabIds = Array.from(this.tabs.keys());
    for (const tabId of tabIds) {
      const tab = this.tabs.get(tabId);
      if (!tab) continue;

      if (tab.sftpPanel) {
        tab.sftpPanel.dispose();
        tab.sftpPanel = null;
      }
      if (tab.localAgentClient) {
        tab.localAgentClient.dispose();
        tab.localAgentClient = null;
      }
      if (tab.agentPanel) {
        tab.agentPanel.dispose();
        tab.agentPanel = null;
      }
      tab.terminal.dispose();
      tab.containerEl.remove();
    }

    this.tabs.clear();
    this.activeTabId = null;
    document.body.classList.remove('agent-panel-open');
    this.renderTabBar();
    this.updateSelectionAction();
    this.onAllTabsClosed?.();
    this.tabsChanged();
  }

  // ==================== 获取当前活跃标签 ====================

  getActiveTab(): TabInfo | null {
    if (!this.activeTabId) return null;
    return this.tabs.get(this.activeTabId) || null;
  }

  getTabCount(): number {
    return this.tabs.size;
  }

  hasAnyTab(): boolean {
    return this.tabs.size > 0;
  }

  /** 收起所有标签页的侧边抽屉（SFTP 面板与 AI Agent 面板） */
  closeAllDrawers(): void {
    for (const tab of this.tabs.values()) {
      tab.agentPanel?.hide();
      tab.sftpPanel?.hide();
    }
    document.body.classList.remove('agent-panel-open');
  }

  private getTerminalTargetLabel(tab: TabInfo): string {
    if (!tab.hostInfo) return tab.label;
    const userPrefix = tab.hostInfo.username ? `${tab.hostInfo.username}@` : '';
    return `${tab.label} · ${userPrefix}${tab.hostInfo.host}:${tab.hostInfo.port}`;
  }

  refreshTranslations(): void {
    this.renderTabBar();
    const activeTab = this.getActiveTab();
    if (activeTab) this.updateStatusBar(activeTab);
  }

  // ==================== 关闭当前活跃标签 ====================

  closeActiveTab(): void {
    if (this.activeTabId) {
      this.closeTab(this.activeTabId);
    }
  }

  // ==================== 断开当前标签的连接 ====================

  disconnectActiveTab(): void {
    const tab = this.getActiveTab();
    if (!tab) return;

    if (tab.sftpPanel) {
      tab.sftpPanel.hide();
    }
    tab.localAgentClient?.dispose();
    tab.localAgentClient = null;
    tab.agentPanel?.rejectPendingConfirmation(false);
    tab.agentPanel?.clearTerminalSelectionContext();
    tab.terminal.disconnect();
    tab.state = 'disconnected';
    tab.selectedText = '';
    tab.selectionAnchor = null;
    this.updateSelectionAction(tab);
    this.renderTabBar();
  }

  /** 将当前终端选区附加到 Agent 输入区，等待用户补充问题后发送。 */
  askAIAboutActiveSelection(): boolean {
    const tab = this.getActiveTab();
    const selection = tab?.selectedText || '';
    if (!tab?.agentPanel || !selection.trim()) return false;

    let attached = false;
    this.runAfterTransferConfirmation(() => {
      tab.sftpPanel?.hide();
      attached = tab.agentPanel?.attachTerminalSelection(selection, this.getTerminalTargetLabel(tab)) ?? false;
      if (attached) {
        tab.terminal.setMobileSelectionMode(false);
        tab.terminal.clearSelection();
      }
    }, [tab]);
    return attached;
  }

  // ==================== 渲染标签栏 ====================

  renderTabBar(): void {
    if (this.renderSuppressed) return;
    // 保留 new-tab-btn，清除其他标签按钮
    const newTabBtn = this.tabBarEl.querySelector('#new-tab-btn');
    this.tabBarEl.replaceChildren();

    const renderedIds = new Set<string>();
    for (const tab of this.tabs.values()) {
      renderedIds.add(tab.id);
      const tabEl = document.createElement('div');
      const isNew = !this.lastRenderedTabIds.has(tab.id);
      const isNewlyActive = tab.id === this.activeTabId && this.activeTabId !== this.lastRenderedActiveId;
      tabEl.className = `tab-item${tab.id === this.activeTabId ? ' active' : ''}${tab.state === 'disconnected' ? ' disconnected' : ''}${isNew ? ' tab-item--enter' : ''}${isNewlyActive ? ' tab-item--activate' : ''}`;
      tabEl.dataset.tabId = tab.id;
      if (tab.hostInfo?.isLocal) tabEl.dataset.local = 'true';

      // 状态指示点
      const dot = document.createElement('span');
      dot.className = `tab-dot ${this.tabDotClass(tab.state)}`;

      const label = document.createElement('span');
      label.className = 'tab-label';
      label.textContent = tab.label;
      label.title = `${t('terminal.doubleClickToRename')}: ${tab.label}`;

      label.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.startRenameTab(tab, label);
      });

      const closeBtn = document.createElement('button');
      closeBtn.className = 'tab-close';
      closeBtn.title = t('terminal.closeTab');
      closeBtn.appendChild(this.createIcon('close', '14px'));

      tabEl.append(dot, label, closeBtn);

      tabEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.showTabContextMenu(tab, e.clientX, e.clientY);
      });

      // 点击标签切换
      tabEl.addEventListener('click', (e) => {
        // 如果点击的是关闭按钮，不触发切换
        if ((e.target as HTMLElement).closest('.tab-close')) return;
        if (this.activeTabId !== tab.id) this.runAfterTransferConfirmation(() => this.switchTab(tab.id));
      });

      // 关闭按钮
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.runAfterTransferConfirmation(() => this.closeTab(tab.id), [tab]);
      });

      this.tabBarEl.appendChild(tabEl);
    }

    // 追加 new-tab-btn
    if (newTabBtn) {
      this.tabBarEl.appendChild(newTabBtn);
    } else {
      const btn = document.createElement('button');
      btn.id = 'new-tab-btn';
      btn.className = 'tab-new-btn';
      btn.title = t('terminal.newConnection');
      btn.appendChild(this.createIcon('add', '16px'));
      this.tabBarEl.appendChild(btn);
    }

    this.lastRenderedTabIds = renderedIds;
    this.lastRenderedActiveId = this.activeTabId;
  }

  private tabDotClass(state: TabState): string {
    if (state === 'connected') return 'tab-dot-connected';
    if (state === 'connecting') return 'tab-dot-connecting';
    return 'tab-dot-disconnected';
  }

  // ==================== 标签重命名与右键菜单 ====================

  renameTab(tabId: string, newLabel: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    const trimmed = newLabel.trim();
    if (trimmed) tab.label = trimmed;
    // 空值/未变更时同样重新渲染，恢复原标签显示（避免重命名输入框卡在标签栏）
    this.renderTabBar();
    if (this.activeTabId === tabId) {
      this.updateStatusBar(tab);
    }
  }

  private startRenameTab(tab: TabInfo, labelEl: HTMLElement): void {
    const currentName = tab.label;
    const input = document.createElement('input');
    input.type = 'text';
    input.className =
      'tab-rename-input terminal-input px-1 py-0 text-xs w-28 bg-surface border border-outline-variant';
    input.value = currentName;
    input.maxLength = 40;

    let committed = false;
    const commit = () => {
      if (committed) return;
      committed = true;
      this.renameTab(tab.id, input.value);
    };

    let isComposing = false;
    input.addEventListener('compositionstart', () => {
      isComposing = true;
    });
    input.addEventListener('compositionend', () => {
      isComposing = false;
    });

    input.addEventListener('keydown', (e) => {
      if (e.isComposing || isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        committed = true;
        this.renderTabBar();
      }
    });
    input.addEventListener('blur', () => commit());
    input.addEventListener('click', (e) => e.stopPropagation());

    labelEl.replaceWith(input);
    input.focus();
    input.select();
  }

  closeOtherTabs(keepTabId: string): void {
    for (const tab of Array.from(this.tabs.values())) {
      if (tab.id !== keepTabId) {
        this.closeTab(tab.id);
      }
    }
  }

  showActiveTabMenu(anchor: HTMLElement): void {
    const tab = this.getActiveTab();
    if (!tab) return;
    const rect = anchor.getBoundingClientRect();
    this.showTabContextMenu(tab, rect.right, rect.bottom, anchor);
  }

  private showTabContextMenu(tab: TabInfo, x: number, y: number, returnFocus?: HTMLElement): void {
    this.hideTabContextMenu();

    const menu = document.createElement('div');
    menu.id = 'tab-context-menu';
    menu.className =
      'fixed z-[100] cyber-box py-1 shadow-2xl text-xs bg-surface border border-outline-variant text-on-surface';
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    const items = [
      {
        label: t('terminal.renameTab'),
        icon: 'edit',
        action: () => {
          const tabEl = this.tabBarEl.querySelector(`[data-tab-id="${tab.id}"]`);
          const labelEl = tabEl?.querySelector('.tab-label') as HTMLElement | null;
          if (labelEl) this.startRenameTab(tab, labelEl);
        },
      },
      {
        label: t('terminal.duplicateTab'),
        icon: 'content_copy',
        disabled: !tab.hostInfo?.serverId || this.githubId === null,
        action: (click: MouseEvent) => {
          this.runAfterTransferConfirmation(() => this.onDuplicateTab?.(tab, click));
        },
      },
      {
        label: t('terminal.closeOtherTabs'),
        icon: 'close_fullscreen',
        disabled: this.tabs.size <= 1,
        action: () => {
          this.runAfterTransferConfirmation(() => this.closeOtherTabs(tab.id));
        },
      },
      {
        label: t('terminal.closeTab'),
        icon: 'close',
        action: () => {
          this.runAfterTransferConfirmation(() => this.closeTab(tab.id), [tab]);
        },
        className: 'text-error',
      },
    ];

    for (const item of items) {
      const itemEl = document.createElement('button');
      itemEl.type = 'button';
      itemEl.disabled = item.disabled ?? false;
      itemEl.className = `flex w-full text-left items-center gap-2 px-3 py-1.5 hover:bg-surface-variant cursor-pointer ${item.className || ''}`;
      itemEl.appendChild(this.createIcon(item.icon, '14px'));
      itemEl.appendChild(document.createTextNode(item.label));
      itemEl.addEventListener('click', (e) => {
        e.stopPropagation();
        this.hideTabContextMenu();
        item.action(e);
      });
      menu.appendChild(itemEl);
    }

    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', t('terminal.tabActions'));
    document.body.appendChild(menu);
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    menu.style.maxHeight = `${Math.max(44, (viewport?.height ?? window.innerHeight) - 16)}px`;
    menu.style.overflowY = 'auto';
    menu.style.left = `${Math.max(left + 8, Math.min(x, left + (viewport?.width ?? window.innerWidth) - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(top + 8, Math.min(y, top + (viewport?.height ?? window.innerHeight) - menu.offsetHeight - 8))}px`;
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); this.hideTabContextMenu(); returnFocus?.focus(); }
    });

    if (returnFocus) menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();

    const closeHandler = (e: MouseEvent) => {
      if (!menu.contains(e.target as Node)) {
        this.hideTabContextMenu();
      }
    };
    // capture 阶段挂载，确保菜单项等内部 stopPropagation 不影响包含性判断；
    // setTimeout(0) 避开部分平台 contextmenu 后紧跟的合成 click
    this.tabCtxCloseHandler = closeHandler;
    setTimeout(() => {
      if (this.tabCtxCloseHandler === closeHandler && menu.isConnected) {
        document.addEventListener('click', closeHandler, true);
      }
    }, 0);
  }

  private hideTabContextMenu(): void {
    // 统一移除 document 监听器：菜单项点击（stopPropagation）与外部点击均不残留
    if (this.tabCtxCloseHandler) {
      document.removeEventListener('click', this.tabCtxCloseHandler, true);
      this.tabCtxCloseHandler = null;
    }
    const existing = document.getElementById('tab-context-menu');
    existing?.remove();
  }

  private createIcon(name: string, size: string): HTMLSpanElement {
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined';
    icon.style.fontSize = size;
    icon.textContent = name;
    return icon;
  }

  private setStatusIndicator(el: HTMLElement | null, dotClass: string, text: string): void {
    if (!el) return;
    const dot = document.createElement('span');
    dot.className = `${dotClass} inline-block`;
    el.replaceChildren(dot, document.createTextNode(text));
  }

  // ==================== 状态栏同步 ====================

  private updateStatusBar(tab: TabInfo): void {
    const termHost = document.getElementById('term-host');
    const termUser = document.getElementById('term-user');
    const termPort = document.getElementById('term-port');
    const termStatus = document.getElementById('term-status');
    const statusText = document.getElementById('status-text');

    if (tab.hostInfo) {
      if (termHost) {
        const masked = maskIPAddress(tab.hostInfo.host);
        if (masked) {
          const copyIPLabel = t('terminal.clickToCopyIP');
          const badge = document.createElement('button');
          badge.type = 'button';
          badge.className = 'host-ip-badge';
          badge.title = copyIPLabel;
          badge.setAttribute('aria-label', copyIPLabel);
          badge.textContent = masked;
          termHost.replaceChildren(document.createTextNode(t('terminal.hostLabel')), badge);
          badge.addEventListener('click', async () => {
            const ok = await copyTextToClipboard(tab.hostInfo!.host);
            if (ok) {
              badge.classList.add('host-ip-copied');
              setTimeout(() => badge.classList.remove('host-ip-copied'), 800);
              notify(t('terminal.ipCopied'), { variant: 'success', duration: 1500 });
            } else {
              notify(t('terminal.ipCopyFailed'), { variant: 'danger' });
            }
          });
        } else {
          termHost.textContent = t('terminal.host', { value: tab.hostInfo.host });
        }
      }
      if (termUser)
        termUser.textContent = tab.hostInfo.username
          ? t('terminal.user', { value: tab.hostInfo.username })
          : '';
      if (termPort) termPort.textContent = t('terminal.port', { value: tab.hostInfo.port });
    } else {
      if (termHost) termHost.textContent = t('terminal.server', { value: tab.label });
      if (termUser) termUser.textContent = '';
      if (termPort) termPort.textContent = '';
    }

    if (tab.state === 'connected') {
      this.setStatusIndicator(termStatus, 'w-2 h-2 bg-primary-container', t('terminal.connected'));
      this.setStatusIndicator(
        statusText,
        'w-2 h-2 bg-[var(--accent)] animate-pulse',
        t('auth.statusOnline')
      );
    } else if (tab.state === 'connecting') {
      this.setStatusIndicator(
        termStatus,
        'w-2 h-2 bg-primary-container animate-pulse',
        t('terminal.connecting')
      );
      this.setStatusIndicator(statusText, 'w-2 h-2 bg-surface-dot', t('auth.statusOffline'));
    } else {
      this.setStatusIndicator(termStatus, 'w-2 h-2 bg-[var(--error)]', t('terminal.disconnected'));
      this.setStatusIndicator(statusText, 'w-2 h-2 bg-surface-dot', t('auth.statusOffline'));
    }

    // 更新状态栏显示延迟信息
    const termInfo = document.getElementById('term-info');
    if (termInfo) {
      if (tab.state === 'connected') {
        const local = LOCAL_APP || tab.hostInfo?.isLocal;
        const direct = tab.terminal.getLocalSocket()?.smartRoute;
        const latencyItems: { label: string; quality: string }[] = [];
        if (direct) {
          // A MessagePort ping alone does not measure SSH roundtrip time.
          if (tab.cfLatency === undefined) {
            termInfo.textContent = t('routing.direct');
            return;
          }
          const rtt = tab.cfLatency + (tab.wsLatency ?? 0);
          latencyItems.push({
            label: `${t('routing.direct')}: ${rtt}ms`,
            quality: getNetworkQuality(rtt, 'ws'),
          });
        } else if (tab.cfLatency !== undefined) {
          latencyItems.push({
            label: local ? `${t('local.title')}: ${tab.cfLatency}ms` :
              `${tab.hostInfo?.routeObserver ? t('routing.relay') + ' · ' : ''}CF-${tab.cfColo || 'UNK'}: ${tab.cfLatency}ms`,
            quality: getNetworkQuality(tab.cfLatency, 'cf'),
          });
        }
        if (!local && !direct && tab.wsLatency !== undefined) {
          latencyItems.push({
            label: `RTT: ${tab.wsLatency}ms`,
            quality: getNetworkQuality(tab.wsLatency, 'ws'),
          });
        }
        if (!local && !direct && tab.hostInfo?.routeObserver && tab.cfLatency === undefined) {
          latencyItems.unshift({ label: t('routing.relay'), quality: 'unknown' });
        }
        if (latencyItems.length > 0) {
          const fragment = document.createDocumentFragment();
          fragment.appendChild(document.createTextNode('⚡ '));
          for (const [index, item] of latencyItems.entries()) {
            if (index > 0) {
              const separator = document.createElement('span');
              separator.className = 'network-latency-separator';
              separator.setAttribute('aria-hidden', 'true');
              separator.textContent = '|';
              fragment.appendChild(separator);
            }
            const itemEl = document.createElement('span');
            itemEl.className = 'network-latency-item';
            const dot = document.createElement('span');
            dot.className = `network-quality-dot network-quality-${item.quality}`;
            dot.setAttribute('aria-hidden', 'true');
            itemEl.append(dot, document.createTextNode(item.label));
            fragment.appendChild(itemEl);
          }
          termInfo.replaceChildren(fragment);
        } else {
          termInfo.textContent = '';
        }
      } else {
        termInfo.textContent = '';
      }
    }
  }

  private updateSelectionAction(tab: TabInfo | null = this.getActiveTab()): void {
    const button = document.getElementById('ask-ai-selection-btn');
    if (!button) return;
    const visible = !!(
      this.githubId !== null &&
      tab &&
      tab.id === this.activeTabId &&
      tab.state === 'connected' &&
      tab.agentPanel &&
      tab.selectedText.trim() &&
      tab.selectionAnchor
    );
    const mobileSelection = !!tab?.terminal.isMobileSelectionMode();
    button.classList.toggle('hidden', !visible || mobileSelection);
    document.getElementById('mobile-selection-ai-btn')?.classList.toggle('hidden', !visible || !mobileSelection);
    if (!visible || mobileSelection || !tab?.selectionAnchor) return;

    const gap = 12;
    const viewportPadding = 8;
    const { clientX, clientY } = tab.selectionAnchor;
    const terminalBounds = tab.containerEl.getBoundingClientRect();
    let left = clientX + gap;
    let top = clientY + gap;

    if (left + button.offsetWidth > terminalBounds.right - viewportPadding) {
      left = clientX - button.offsetWidth - gap;
    }
    if (top + button.offsetHeight > terminalBounds.bottom - viewportPadding) {
      top = clientY - button.offsetHeight - gap;
    }

    button.style.left = `${Math.max(terminalBounds.left + viewportPadding, left)}px`;
    button.style.top = `${Math.max(terminalBounds.top + viewportPadding, top)}px`;
  }

  private tabsChanged(): void {
    this.onTabsChanged?.();
  }
}
