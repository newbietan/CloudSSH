import { FitAddon } from '@xterm/addon-fit';
import { type FirstShellReady, LOCAL_APP, localSocket, type SessionSocket } from './local-session';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { TrzszFilter } from 'trzsz';
import '@xterm/xterm/css/xterm.css';
import type { LegacyRsaRetry } from '../../src/known-hosts-schema';
import { rawHostKeyType } from '../../src/ssh/algorithms';
import { AuthChallengeDialog, type AuthChallengeSubmission } from './auth-challenge-dialog';
import { copyTextToClipboard } from './clipboard';
import { createResumeChallengeParams, hasDeviceBindingSupport } from './device-identity';
import { SHARE_RESUME_RETRY_WINDOW_MS } from '../../src/share-resume-schema';
import { type TranslationKey, t } from './i18n';
import {
  type ChangedHostKeyMessage,
  normalizeChangedHostKeyMessage,
  normalizeVerifiedHostKeyMessage,
  saveKnownHost,
} from './known-hosts';
import {
  applyMobileModifier,
  diffTextareaInput,
  isIOSLike,
  isTerminalFocusReport,
  type MobileModifier,
  type MobileTerminalKey,
  mobileTerminalKeySequence,
} from './mobile-input';
import { currentTerminalFontSize, TERMINAL_FONT_CHANGE_EVENT } from './terminal-layout';
import { TerminalTouchSelection } from './terminal-selection';
import { requestManualPaste } from './manual-paste-dialog';
import {
  isSafeTerminalText,
  normalizeTerminalCommand,
  TerminalRemoteCopy,
} from './terminal-remote-copy';
import { localizedSSHMessage } from './terminal-status';
import { TerminalOutputAck } from './terminal-output-ack';
import { centerTerminalText } from './terminal-text';
import { getActiveTerminalTheme, onTerminalThemeChange } from './theme';
import { chooseConfirmAction, notify } from './ui-feedback';

const TRZSZ_MAX_DATA_CHUNK_SIZE = 2 * 1024 * 1024;
const NON_RETRIABLE_AUTH_EVENTS = new Set([
  'auth_failed',
  'auth_none_rejected',
  'auth_interactive_protocol_error',
  'auth_interactive_limit',
  'auth_interactive_client_unavailable',
  'auth_interactive_timeout',
  'auth_interactive_invalid_response',
  'auth_interactive_failed',
  'auth_password_change_required',
  'auth_protocol_error',
  'session_idle_timeout',
  'output_backlog_closed',
  'packet_error',
  'algorithm_error',
  'host_key_invalid',
  'host_key_changed',
]);
const RTT_HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_RESPONSE_TIMEOUT_MS = 10_000;

export interface SSHHostInfo {
  host: string;
  port: number;
  username?: string;
  /** 登录用户保存的服务器 ID，用于断线后重新申请一次性连接令牌。 */
  serverId?: number;
  /** Cloudflare Zero Trust SSH CA 团队标识（用于断线重连或克隆时重新签发短期证书） */
  cfSshCaTeam?: string | null;
  routeObserver?: {
    rtt(ms: number): void;
    failure(): void;
  };
  /** 是否为通过本地组件桥接的局域网 SSH 会话 */
  isLocal?: boolean;
}

export type ReconnectWebSocketFactory = (legacyRsaRetry?: LegacyRsaRetry) => Promise<WebSocket>;

export interface SSHConnectionConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  authMethod?: 'password' | 'publickey' | 'none';
  privateKey?: string;
  certificate?: string;
  expectedFingerprint?: string;
  expectedHostKeyType?: string;
  /** 匿名路径手动覆盖的区域偏好（保存服务器路径不使用此字段） */
  locationHint?: string;
}

export interface TerminalSelectionAnchor {
  clientX: number;
  clientY: number;
}

export type TerminalShortcutAction = 'search' | 'clear';

/**
 * 匹配终端快捷键：
 * - 搜索：Ctrl+Shift+F（通用）或 Cmd+F（macOS）
 * - 清屏/清除滚动缓冲区：Cmd+K（macOS）或 Ctrl+Shift+K（Win/Linux）
 */
export function matchTerminalShortcut(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>
): TerminalShortcutAction | null {
  const key = e.key.toLowerCase();
  const isSearchShortcut =
    (e.ctrlKey && e.shiftKey && key === 'f') ||
    (e.metaKey && !e.ctrlKey && !e.altKey && key === 'f');
  if (isSearchShortcut) return 'search';

  const isClearShortcut =
    (e.metaKey && !e.ctrlKey && !e.altKey && key === 'k') ||
    (e.ctrlKey && e.shiftKey && key === 'k');
  if (isClearShortcut) return 'clear';

  return null;
}

/** 末次恢复尝试所需的最小窗口余量：预留一次握手往返，避免注定失败的冲刺。 */
const RESUME_FINAL_ATTEMPT_MARGIN_MS = 3000;

interface ConnectOptions {
  /** Commit a prepared browser-only record once, after a real SSH shell opens. */
  onFirstShellReady?: FirstShellReady;
  resetDisplay?: boolean;
  verifyLegacyRsa?: boolean;
}

interface WebSocketConnectOptions extends ConnectOptions {
  reconnectFactory?: ReconnectWebSocketFactory;
  allowRemoteCopy?: boolean;
  /** resume-only：仅允许秒级恢复，不回退完整重连（分享会话 ticket 已一次性消费）。 */
  resumeOnly?: boolean;
}

interface MobileScrollGesture {
  mode: 'local' | 'remote';
  pointerId: number;
  startX: number;
  startY: number;
  lastY: number;
  remainder: number;
  active: boolean;
}

const MOBILE_SCROLL_START_THRESHOLD_PX = 10;
const MAX_MOBILE_WHEEL_EVENTS_PER_MOVE = 16;
const MOBILE_VIEWPORT_QUERY = '(max-width: 767px), (max-width: 1180px) and (pointer: coarse)';
const MOBILE_CONNECTION_RECOVERY_QUERY = '(pointer: coarse)';

function supportsMobileConnectionRecovery(): boolean {
  return (
    navigator.maxTouchPoints > 0 &&
    (window.matchMedia?.(MOBILE_CONNECTION_RECOVERY_QUERY).matches ?? false)
  );
}

export class SSHTerminal {
  private terminal: Terminal;
  private fitAddon: FitAddon;
  private webglAddon: WebglAddon | null = null;
  private webglUnavailable = false;
  private searchAddon: SearchAddon;
  private ws: SessionSocket | null = null;
  private authChallengeDialog: AuthChallengeDialog | null = null;
  private container: HTMLElement;
  private disposables: { dispose(): void }[] = [];
  private terminalDisposables: { dispose(): void }[] = [];
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private trzszFilter: TrzszFilter | null = null;
  private terminalOutputAck: TerminalOutputAck | null = null;
  private mounted: boolean = false;
  private disposed = false;
  private resumePending = false;
  private connectionGeneration = 0;
  private reconnectAttempts: number = 0;
  private maxReconnectAttempts: number = 5;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private lastConfig: SSHConnectionConfig | null = null;
  private lastHostInfo: SSHHostInfo | null = null;
  private reconnectWebSocketFactory: ReconnectWebSocketFactory | null = null;
  private canReconnect: boolean = true;
  private sessionReady: boolean = false;
  private restoreCursorBlinkAfterReturnPrompt: boolean = false;
  private onSessionConnecting?: () => void;
  private onSessionClosed?: (event: CloseEvent, willReconnect: boolean) => void;
  private onSessionReady?: (resumed?: boolean) => void;
  private onAgentFrameHandler?: (msg: any) => void;
  private onOSDetectedHandler?: (serverId: number, os: string) => void;
  private sftpAttachUrl: string | null = null;
  private searchBox: HTMLElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private searchVisible: boolean = false;
  private cfLatency: number | null = null;
  private cfColo: string | null = null;
  private lastPingTime: number | null = null;
  private pendingHeartbeatId: string | null = null;
  private heartbeatResponseTimeout: ReturnType<typeof setTimeout> | null = null;
  private pageHiddenAt: number | null = null;
  private wsLatency: number | null = null;
  private onLatencyUpdated?: (
    cfLatency: number | null,
    cfColo: string | null,
    wsLatency: number | null
  ) => void;
  private onSelectionChanged?: (selection: string, anchor: TerminalSelectionAnchor | null) => void;
  private selectionAnchor: TerminalSelectionAnchor | null = null;
  private selectionPointerActive = false;
  private readonly touchSelection: TerminalTouchSelection;
  private readonly fontChangeListener = () => this.fit();
  private fontFitFrame: number | null = null;
  private pasteController: AbortController | null = null;
  private remoteCopy: TerminalRemoteCopy | null = null;
  private allowRemoteCopy = true;
  private mobileScrollGesture: MobileScrollGesture | null = null;
  private dispatchingMobileWheel = false;
  private mobileModifier: MobileModifier | null = null;
  private imeTextarea: HTMLTextAreaElement | null = null;
  private imePendingBaseline: string | null = null;
  private imePendingHandled = false;
  private imeKeyupTimer: ReturnType<typeof setTimeout> | null = null;
  private imeIsComposing = false;
  private imeConfirmEnter = false;
  private viewportRestoreFrame: number | null = null;
  private readonly mobileConnectionRecoveryEnabled: boolean;
  private pendingHostKeyChangeSocket: SessionSocket | null = null;
  private activeSessionId: string | null = null;
  private activeResumeToken: string | null = null;
  /** 分享会话专用：断线后只走秒级恢复路径，失败则宣告分享结束。 */
  private resumeOnlyMode: boolean = false;
  /** 当前断线周期的分享恢复截止时刻（对齐服务端宽限窗口）；null 表示尚未开始计时。 */
  private shareResumeDeadline: number | null = null;
  /** 恢复时无法生成设备验证材料（隐私模式/站点数据清理）；用于一次性提示。 */
  private shareResumeChallengeMissing = false;
  /** 服务端在 session_created 中声明的设备绑定状态：绑定会话的恢复需挑战签名。 */
  private sessionRequiresDeviceSig = false;
  /** 服务端已因到期等原因终结分享会话：停止无效重试并给出终态提示。 */
  private shareSessionEndedByServer = false;
  /** 分享会话是否具备断线恢复资格（未绑定设备身份的环境为 false）。 */
  private shareResumeSupported = true;
  private readonly nativePasteListener = (event: ClipboardEvent): void => {
    // Intercept before xterm's textarea and element handlers can frame unvalidated input.
    event.preventDefault();
    event.stopImmediatePropagation();
    const text = event.clipboardData?.getData('text/plain');
    if (text) this.pasteText(text);
  };
  private readonly contextMenuPasteListener = async (event: MouseEvent): Promise<void> => {
    if (window.matchMedia?.('(pointer: coarse)').matches) return;
    event.preventDefault();
    await this.pasteFromClipboard();
  };
  private themeCleanup: () => void;
  private resizeListener: () => void;
  private readonly selectionPointerDownListener = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.selectionPointerActive = true;
    this.selectionAnchor = { clientX: event.clientX, clientY: event.clientY };
    this.beginMobileScroll(event);
  };
  private readonly selectionPointerMoveListener = (event: PointerEvent): void => {
    if (!this.selectionPointerActive) return;
    this.selectionAnchor = { clientX: event.clientX, clientY: event.clientY };
    if (this.updateMobileScroll(event)) return;
    if (this.terminal.hasSelection()) {
      this.notifySelectionChanged();
    }
  };
  private readonly selectionPointerUpListener = (event: PointerEvent): void => {
    if (!this.selectionPointerActive) return;
    const handledMobileScroll = this.finishMobileScroll(event.pointerId);
    if (handledMobileScroll) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.selectionPointerActive = false;
    this.selectionAnchor = { clientX: event.clientX, clientY: event.clientY };
    this.notifySelectionChanged();
    const selection = this.terminal.getSelection();
    if (selection && event.pointerType !== 'touch') {
      void this.copySelectionToClipboard(selection);
    } else if (!handledMobileScroll && !selection && event.target instanceof Node &&
               this.container.contains(event.target)) {
      this.remoteCopy?.noteInteraction(event);
    }
  };
  private readonly selectionPointerCancelListener = (event: PointerEvent): void => {
    this.finishMobileScroll(event.pointerId);
    this.selectionPointerActive = false;
  };
  private readonly visibilityChangeListener = (): void => {
    if (document.visibilityState === 'hidden') {
      this.pageHiddenAt = Date.now();
      // 后台页面可能冻结所有定时器。清除旧探测，回到前台后重新验证，
      // 避免一个在后台过期的计时器把仍健康的连接误判为断线。
      this.stopHeartbeat();
      return;
    }
    this.verifyConnectionAfterResume();
  };
  private readonly pageShowListener = (): void => {
    if (document.visibilityState !== 'hidden') this.verifyConnectionAfterResume();
  };
  private readonly onlineListener = (): void => {
    if (document.visibilityState !== 'hidden') this.verifyConnectionAfterResume();
  };

  constructor(containerId: string) {
    this.container = document.getElementById(containerId)!;
    // 桌面浏览器切换标签页也会触发 visibilitychange，但通常不会挂起网络栈。
    // 仅在手机/平板这类以触摸为主的环境监听后台恢复，避免无意义的探测和日志。
    this.mobileConnectionRecoveryEnabled = supportsMobileConnectionRecovery();
    this.resizeListener = () => {
      // visualViewport 的连续变化由 MobileTerminalController 稳定后统一处理，
      // 桌面端和不支持 visualViewport 的浏览器仍保留直接适配。
      const mobileViewportManaged =
        Boolean(window.visualViewport) &&
        (window.matchMedia?.(MOBILE_VIEWPORT_QUERY).matches ?? false);
      if (!mobileViewportManaged) this.fit();
    };

    this.terminal = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontSize: currentTerminalFontSize(),
      fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", monospace',
      theme: getActiveTerminalTheme(),
      allowProposedApi: true,
      scrollback: 10000,
    });

    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(new WebLinksAddon());
    this.searchAddon = new SearchAddon();
    this.terminal.loadAddon(this.searchAddon);
    this.themeCleanup = onTerminalThemeChange((theme) => {
      this.terminal.options.theme = theme;
    });
    this.registerCursorRestoreHandlers();
    this.terminalDisposables.push(
      this.terminal.onSelectionChange(() => {
        this.notifySelectionChanged();
      })
    );
    this.touchSelection = new TerminalTouchSelection(this.terminal, this.container, (anchor) => {
      if (anchor) this.selectionAnchor = anchor;
      this.notifySelectionChanged();
      this.container.dispatchEvent(new Event('cloudssh:mobile-selection-change', { bubbles: true }));
    }, () => notify(t('terminal.selectionResized')));
    this.container.addEventListener('pointerdown', this.selectionPointerDownListener, true);
    this.container.addEventListener('pointermove', this.selectionPointerMoveListener, true);
    window.addEventListener('pointerup', this.selectionPointerUpListener, true);
    window.addEventListener('pointercancel', this.selectionPointerCancelListener, true);

    // Terminal shortcuts: Search (Ctrl+Shift+F / Cmd+F) & Clear Buffer (Cmd+K / Ctrl+Shift+K)
    this.terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      if (e.type === 'keydown' && !this.imeIsComposing && !e.isComposing && e.keyCode !== 229 &&
          e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyC' &&
          this.remoteCopy?.focusAction()) {
        e.preventDefault();
        return false;
      }
      if (e.key === 'Enter') {
        // Bind suppression to this Enter cycle, not a time window: Safari may end
        // composition before keypress/keyup. The next keydown is evaluated afresh.
        if (e.type === 'keydown') {
          this.imeConfirmEnter = this.imeIsComposing || e.isComposing || e.keyCode === 229;
        }
        const confirming = this.imeConfirmEnter || this.imeIsComposing || e.isComposing;
        if (e.type === 'keyup') this.imeConfirmEnter = false;
        // Leave browser default handling intact so the IME can commit the candidate.
        if (confirming) return false;
      }
      const action = matchTerminalShortcut(e);
      if (action === 'search') {
        if (e.type === 'keydown') {
          e.preventDefault();
          this.toggleSearch();
        }
        return false;
      }
      if (action === 'clear') {
        if (e.type === 'keydown') {
          e.preventDefault();
          this.clearBuffer();
        }
        return false;
      }
      if (e.key === 'Escape' && this.searchVisible) {
        if (e.type === 'keydown') {
          this.hideSearch();
        }
        return false;
      }
      if (e.type === 'keydown' && !e.repeat && !this.imeIsComposing && !e.isComposing &&
          e.keyCode !== 229 && !['Alt', 'Control', 'Meta', 'Shift'].includes(e.key)) {
        this.remoteCopy?.noteInteraction(e);
      }
      return true;
    });

    window.addEventListener('resize', this.resizeListener);
    window.addEventListener(TERMINAL_FONT_CHANGE_EVENT, this.fontChangeListener);
    if (this.mobileConnectionRecoveryEnabled) {
      document.addEventListener('visibilitychange', this.visibilityChangeListener);
      window.addEventListener('pageshow', this.pageShowListener);
    }
    window.addEventListener('online', this.onlineListener);

    // 右键粘贴（选区已通过鼠标松手自动复制到剪贴板）
    this.container.addEventListener('contextmenu', this.contextMenuPasteListener);

    // Drag-and-drop file upload support (trzsz)
    this.container.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    this.container.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.trzszFilter && e.dataTransfer?.items) {
        this.trzszFilter
          .uploadFiles(e.dataTransfer.items)
          .then(() => console.log('[trzsz] Drag-drop upload success'))
          .catch((err: any) => console.error('[trzsz] Drag-drop upload error:', err));
      }
    });
  }

  setSessionConnectingHandler(handler: () => void): void {
    this.onSessionConnecting = handler;
  }

  setSessionClosedHandler(handler: (event: CloseEvent, willReconnect: boolean) => void): void {
    this.onSessionClosed = handler;
  }

  setSessionReadyHandler(handler: (resumed?: boolean) => void): void {
    this.onSessionReady = handler;
  }

  setAgentFrameHandler(handler: (msg: any) => void): void {
    this.onAgentFrameHandler = handler;
  }

  setOSDetectedHandler(handler: (serverId: number, os: string) => void): void {
    this.onOSDetectedHandler = handler;
  }

  sendWebSocketMessage(data: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    }
  }

  /** 通过与物理键盘相同的 trzsz 输入管线发送移动端快捷键。 */
  sendInput(data: string): boolean {
    if (!data || !this.sessionReady || this.ws?.readyState !== WebSocket.OPEN || !this.trzszFilter)
      return false;
    this.processTerminalInput(data);
    this.terminal.focus();
    return true;
  }

  /** 按 xterm 当前 application cursor mode 发送移动端功能键。 */
  sendMobileKey(key: MobileTerminalKey): boolean {
    const data = mobileTerminalKeySequence(
      key,
      this.terminal.modes.applicationCursorKeysMode,
      this.mobileModifier
    );
    this.setMobileModifier(null);
    return this.sendInput(data);
  }

  setMobileModifier(modifier: MobileModifier | null): void {
    this.mobileModifier = modifier;
    this.container.dispatchEvent(
      new CustomEvent('cloudssh:mobile-modifier-change', { bubbles: true })
    );
  }

  getMobileModifier(): MobileModifier | null {
    return this.mobileModifier;
  }

  focus(): void {
    this.terminal.focus();
  }

  blur(): void {
    this.imeTextarea?.blur();
  }

  hasSelection(): boolean {
    return this.terminal.hasSelection();
  }

  isMobileSelectionMode(): boolean {
    return this.touchSelection.enabled;
  }

  setMobileSelectionMode(enabled: boolean): void {
    this.selectionPointerActive = false;
    if (enabled) this.finishMobileScroll();
    this.touchSelection.setEnabled(enabled);
  }

  async copyCurrentSelection(): Promise<boolean> {
    const selection = this.terminal.getSelection();
    if (!selection) {
      notify(t('terminal.noSelection'), { variant: 'info' });
      return false;
    }
    return this.copySelectionToClipboard(selection);
  }

  cancelPendingPaste(): void {
    this.pasteController?.abort();
    this.pasteController = null;
  }

  private pasteText(text: string): boolean {
    if (!this.sessionReady || this.ws?.readyState !== WebSocket.OPEN) return false;
    if (!isSafeTerminalText(text, 'paste')) {
      notify(t('terminal.unsafePaste'), { variant: 'danger' });
      return false;
    }
    // Keep xterm's newline/bracketed-paste handling and the trzsz pipeline.
    this.setMobileModifier(null);
    this.terminal.paste(text);
    return true;
  }

  async pasteFromClipboard(): Promise<boolean> {
    const socket = this.ws;
    if (this.pasteController || !this.sessionReady || socket?.readyState !== WebSocket.OPEN) return false;
    const controller = new AbortController();
    this.pasteController = controller;
    const current = () => !controller.signal.aborted && this.pasteController === controller &&
      this.ws === socket && this.sessionReady && socket.readyState === WebSocket.OPEN;
    try {
      let text: string | null;
      try {
        text = await navigator.clipboard.readText();
      } catch {
        if (!current()) return false;
        text = await requestManualPaste(controller.signal);
      }
      return current() && !!text && this.pasteText(text);
    } catch {
      if (current()) notify(t('terminal.pasteFailed'), { variant: 'danger' });
      return false;
    } finally {
      if (this.pasteController === controller) this.pasteController = null;
    }
  }

  /** 将文本填入当前远端终端输入行，不附加回车。 */
  fillInput(text: string): boolean {
    if (!text || !isSafeTerminalText(text, 'single-line')) return false;
    if (!this.sessionReady || this.ws?.readyState !== WebSocket.OPEN || !this.trzszFilter)
      return false;

    this.trzszFilter.processTerminalInput(text);
    this.terminal.focus();
    return true;
  }

  /**
   * 将命令片段插入远端终端。单行复用 fillInput，多行走 xterm paste 管线；run 为 true 时追加回车。
   */
  insertSnippet(command: string, run: boolean): boolean {
    const trimmed = normalizeTerminalCommand(command, 'snippet');
    if (!trimmed) return false;
    const multiline = trimmed.includes('\n');
    if (!(multiline ? this.pasteText(trimmed) : this.fillInput(trimmed))) return false;
    if (run) return this.sendInput('\r');
    this.terminal.focus();
    return true;
  }

  setLatencyUpdatedHandler(
    handler: (cfLatency: number | null, cfColo: string | null, wsLatency: number | null) => void
  ): void {
    this.onLatencyUpdated = handler;
    if (this.cfLatency !== null || this.cfColo !== null || this.wsLatency !== null) {
      handler(this.cfLatency, this.cfColo, this.wsLatency);
    }
  }

  setSelectionChangeHandler(
    handler: (selection: string, anchor: TerminalSelectionAnchor | null) => void
  ): void {
    this.onSelectionChanged = handler;
    this.notifySelectionChanged();
  }

  clearSelection(): void {
    this.terminal.clearSelection();
    this.selectionAnchor = null;
    this.notifySelectionChanged();
  }

  getMcpSession(): { session: string; serverId: number } | null {
    if (this.ws?.isLocal || this.lastHostInfo?.isLocal) return null;
    if (this.resumeOnlyMode || !this.sessionReady || !this.activeSessionId || !this.lastHostInfo?.serverId ||
      this.ws?.readyState !== WebSocket.OPEN) return null;
    return { session: this.activeSessionId, serverId: this.lastHostInfo.serverId };
  }

  getSFTPWebSocketUrl(): string | (() => SessionSocket) | null {
    if (LOCAL_APP || this.ws?.openSftp) return this.sessionReady ? this.ws?.openSftp ?? null : null;
    return this.sftpAttachUrl;
  }

  getLocalSocket(): SessionSocket | null {
    return this.ws?.isLocal ? this.ws : null;
  }

  /** 读取终端缓冲区的最近若干行纯文本（用于本地设备按需向云端 Agent 提供终端上下文）。 */
  getRecentOutput(maxLines = 200, maxChars = 4000): string {
    const buffer = this.terminal.buffer.active;
    const clampedLines = Math.max(1, Math.min(maxLines, 500));
    const clampedChars = Math.max(256, Math.min(maxChars, 16000));
    const lines: string[] = [];
    for (let i = Math.max(0, buffer.length - clampedLines); i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const joined = lines.join('\n');
    return joined.length <= clampedChars ? joined : joined.slice(-clampedChars);
  }

  private notifySelectionChanged(): void {
    const selection = this.terminal.getSelection();
    if (!selection) {
      this.selectionAnchor = null;
    }
    this.onSelectionChanged?.(selection, this.selectionAnchor);
  }

  private getMobileScrollMode(): MobileScrollGesture['mode'] | null {
    const mouseMode = this.terminal.modes.mouseTrackingMode;
    // X10 only reports button presses, not wheels. Never fall back to cursor keys here.
    if (mouseMode === 'x10') return null;
    if (mouseMode !== 'none') {
      return this.sessionReady && this.ws?.readyState === WebSocket.OPEN && this.trzszFilter
        ? 'remote'
        : null;
    }
    return this.terminal.buffer.active.type === 'normal' ? 'local' : null;
  }

  private beginMobileScroll(event: PointerEvent): void {
    if (event.pointerType === 'mouse' || this.touchSelection.enabled) return;
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('.xterm-screen')) return;
    const mode = this.getMobileScrollMode();
    if (!mode) return;

    this.mobileScrollGesture = {
      mode,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastY: event.clientY,
      remainder: 0,
      active: false,
    };
  }

  private updateMobileScroll(event: PointerEvent): boolean {
    const gesture = this.mobileScrollGesture;
    if (!gesture || gesture.pointerId !== event.pointerId) return false;
    // A mode/connection change must not turn an in-flight remote swipe into local scrolling.
    if (gesture.mode !== this.getMobileScrollMode()) {
      this.finishMobileScroll(event.pointerId);
      return false;
    }

    if (!gesture.active) {
      const distanceX = Math.abs(event.clientX - gesture.startX);
      const distanceY = Math.abs(event.clientY - gesture.startY);
      if (distanceY < MOBILE_SCROLL_START_THRESHOLD_PX) return false;
      if (distanceX > distanceY) {
        this.finishMobileScroll(event.pointerId);
        return false;
      }
      gesture.active = true;
      try {
        this.container.setPointerCapture?.(event.pointerId);
      } catch {
        /* synthetic events and older browsers may not support capture */
      }
    }

    event.preventDefault();
    event.stopPropagation();
    const cellHeight = this.getTerminalCellHeight();
    if (cellHeight <= 0) return true;

    gesture.remainder += gesture.lastY - event.clientY;
    gesture.lastY = event.clientY;
    const lines = Math.trunc(gesture.remainder / cellHeight);
    if (lines !== 0) {
      if (gesture.mode === 'remote') {
        this.dispatchMobileScrollWheel(gesture, lines);
      } else {
        this.terminal.scrollLines(lines);
      }
      gesture.remainder -= lines * cellHeight;
    }
    return true;
  }

  private dispatchMobileScrollWheel(gesture: MobileScrollGesture, lines: number): void {
    const screen = this.container.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return;
    const rect = screen.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    // Anchor to the original tmux pane even when pointer capture drags outside the screen.
    const clientX = Math.min(Math.max(gesture.startX, rect.left), rect.right - 0.01);
    const clientY = Math.min(Math.max(gesture.startY, rect.top), rect.bottom - 0.01);
    const count = Math.min(Math.abs(lines), MAX_MOBILE_WHEEL_EVENTS_PER_MOVE);
    this.dispatchingMobileWheel = true;
    try {
      for (let index = 0; index < count; index++) {
        // xterm negotiates SGR/legacy/pixel encoding and emits through onData/onBinary -> trzsz.
        screen.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            deltaMode: WheelEvent.DOM_DELTA_LINE,
            deltaY: Math.sign(lines),
          })
        );
      }
    } finally {
      this.dispatchingMobileWheel = false;
    }
  }

  private finishMobileScroll(pointerId?: number): boolean {
    const gesture = this.mobileScrollGesture;
    if (!gesture || (pointerId !== undefined && gesture.pointerId !== pointerId)) return false;
    if (this.container.hasPointerCapture?.(gesture.pointerId)) {
      this.container.releasePointerCapture?.(gesture.pointerId);
    }
    this.mobileScrollGesture = null;
    return gesture.active;
  }

  private getTerminalCellHeight(): number {
    const screen = this.container.querySelector<HTMLElement>('.xterm-screen');
    if (!screen || this.terminal.rows < 1) return 0;
    return screen.getBoundingClientRect().height / this.terminal.rows;
  }

  setRemoteCopyVisible(visible: boolean): void {
    if (visible) this.remoteCopy?.resume();
    else this.remoteCopy?.suspend();
  }

  private enableRemoteCopy(socket: SessionSocket): void {
    if (!this.allowRemoteCopy || this.resumeOnlyMode || this.remoteCopy) return;
    // Sibling of xterm: clicking the action doesn't trigger terminal selection/input.
    this.remoteCopy = new TerminalRemoteCopy(
      this.terminal,
      this.container.parentElement ?? this.container,
      () => this.ws === socket && socket.readyState === WebSocket.OPEN && this.sessionReady
    );
  }

  /** 将选中文字写入剪贴板，并按实际复制结果提供反馈。 */
  private async copySelectionToClipboard(text: string): Promise<boolean> {
    const copied = await copyTextToClipboard(text);
    if (!copied) {
      notify(t('terminal.copyFailed'), { variant: 'danger' });
      return false;
    }
    notify(t('terminal.copySuccess'), { variant: 'success', duration: 1500 });
    return true;
  }

  mount(): void {
    if (!this.mounted) {
      this.terminal.open(this.container);
      this.terminal.element?.addEventListener('paste', this.nativePasteListener, true);
      this.mounted = true;
      this.installIMEHandlers();
    }
    if (!this.webglAddon && !this.webglUnavailable) {
      try {
        const renderer = new WebglAddon();
        this.webglAddon = renderer;
        renderer.onContextLoss(() => {
          if (this.webglAddon !== renderer) return;
          this.webglUnavailable = true;
          this.releaseWebglRenderer();
        });
        this.terminal.loadAddon(renderer);
      } catch {
        this.webglUnavailable = true;
        this.releaseWebglRenderer();
      }
    }
    this.fit();
  }

  releaseWebglRenderer(): void {
    const renderer = this.webglAddon;
    this.webglAddon = null;
    renderer?.dispose();
  }

  private createSearchBox(): void {
    if (this.searchBox) return;

    const box = document.createElement('div');
    box.className = 'cloudssh-search-box';
    box.style.display = 'none';

    const searchInputEl = document.createElement('input');
    searchInputEl.type = 'text';
    searchInputEl.className = 'cloudssh-search-input';
    searchInputEl.placeholder = t('terminal.searchPlaceholder');
    box.appendChild(searchInputEl);
    box.appendChild(
      this.createSearchButton('cloudssh-search-prev', 'terminal.searchPrevious', 'arrow_upward')
    );
    box.appendChild(
      this.createSearchButton('cloudssh-search-next', 'terminal.searchNext', 'arrow_downward')
    );
    box.appendChild(
      this.createSearchButton('cloudssh-search-close', 'terminal.searchClose', 'close')
    );

    this.container.style.position = 'relative';
    this.container.appendChild(box);
    this.searchBox = box;
    this.searchInput = box.querySelector('.cloudssh-search-input') as HTMLInputElement;

    // Search on input
    this.searchInput.addEventListener('input', () => {
      const term = this.searchInput!.value;
      if (term) {
        this.searchAddon.findNext(term, { incremental: true });
      }
    });

    // Enter = next, Shift+Enter = previous
    this.searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
      const term = this.searchInput!.value;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) {
          this.searchAddon.findPrevious(term);
        } else {
          this.searchAddon.findNext(term);
        }
      }
    });

    // Button handlers
    box.querySelector('.cloudssh-search-prev')!.addEventListener('click', () => {
      const term = this.searchInput!.value;
      if (term) this.searchAddon.findPrevious(term);
    });
    box.querySelector('.cloudssh-search-next')!.addEventListener('click', () => {
      const term = this.searchInput!.value;
      if (term) this.searchAddon.findNext(term);
    });
    box.querySelector('.cloudssh-search-close')!.addEventListener('click', () => {
      this.hideSearch();
    });
  }

  private createSearchButton(
    extraClass: string,
    titleKey: TranslationKey,
    icon: string
  ): HTMLButtonElement {
    const button = document.createElement('button');
    button.className = `cloudssh-search-btn ${extraClass}`;
    button.title = t(titleKey);
    const iconSpan = document.createElement('span');
    iconSpan.className = 'material-symbols-outlined';
    iconSpan.style.fontSize = '16px';
    iconSpan.textContent = icon;
    button.appendChild(iconSpan);
    return button;
  }

  toggleSearch(): void {
    if (this.searchVisible) {
      this.hideSearch();
    } else {
      this.showSearch();
    }
  }

  showSearch(): void {
    this.createSearchBox();
    if (!this.searchBox) return;
    this.searchBox.style.display = 'flex';
    this.searchVisible = true;
    this.searchInput?.focus();
    this.searchInput?.select();
  }

  hideSearch(): void {
    if (!this.searchBox) return;
    this.searchBox.style.display = 'none';
    this.searchVisible = false;
    this.terminal.focus();
  }

  /**
   * 清除滚动历史缓冲区（Scrollback Buffer），使当前行为首行。
   */
  clearBuffer(): void {
    this.terminal.clear();
  }

  // ==================== known_hosts (TOFU) ====================

  private async handleVerifiedHostKey(message: unknown): Promise<void> {
    const hostKey = normalizeVerifiedHostKeyMessage(message);
    if (!hostKey || this.resumeOnlyMode) return;
    const previous = hostKey.firstSeen ? null : hostKey.fingerprint;
    const config = this.lastConfig;
    if (config) {
      if (config.host !== hostKey.host || config.port !== hostKey.port ||
          (config.expectedFingerprint ?? null) !== previous) return;
      // Reconnecting this tab must keep the verified fingerprint even if storage is unavailable.
      this.lastConfig = { ...config, expectedFingerprint: hostKey.fingerprint, expectedHostKeyType: hostKey.keyType };
    }
    if (LOCAL_APP && hostKey.firstSeen) return; // Already pinned by the local pre-auth check.
    try {
      await saveKnownHost(hostKey, previous, Boolean(this.lastHostInfo?.serverId));
    } catch {
      notify(t('terminal.hostKeySaveFailed'), {
        title: t('terminal.hostKeySaveTitle'),
        variant: 'danger',
      });
    }
  }

  private async handleChangedHostKey(socket: SessionSocket, message: unknown): Promise<void> {
    const hostKey = normalizeChangedHostKeyMessage(message);
    if (!hostKey || this.resumeOnlyMode || socket !== this.ws || this.pendingHostKeyChangeSocket === socket) return;

    this.canReconnect = false;
    this.clearReconnectTimeout();
    this.pendingHostKeyChangeSocket = socket;
    try {
      const config = this.lastConfig;
      const canRetry = hostKey.canRetryWithRsa && (this.reconnectWebSocketFactory ||
        (config?.host === hostKey.host && config.port === hostKey.port &&
          config.expectedFingerprint === hostKey.expectedFingerprint && !config.expectedHostKeyType));
      const knownType = hostKey.expectedKeyType;
      const keyTypeDiffers = knownType && rawHostKeyType(knownType) !== rawHostKeyType(hostKey.keyType);
      const message = t('terminal.hostKeyChangeMessage', {
        host: hostKey.displayHost,
        port: hostKey.port,
        known: hostKey.expectedFingerprint,
        actual: hostKey.fingerprint,
        keyType: hostKey.keyType,
      });
      const choice = await chooseConfirmAction({
        title: t('terminal.hostKeyChangeTitle'),
        message: keyTypeDiffers
          ? `${message}\n\n${t('terminal.hostKeyTypeDiffers', { keyType: knownType })}`
          : message,
        confirmText: t('terminal.hostKeyTrustAndReconnect'),
        cancelText: t('terminal.hostKeyCancel'),
        alternativeText: canRetry ? t('terminal.hostKeyRetryWithRsa') : undefined,
        variant: 'danger',
      });
      if (!choice || socket !== this.ws) return;
      if (choice === 'alternative') {
        try {
          await this.reconnectAfterHostKeyDecision(socket, hostKey, true);
        } catch {
          if (this.pendingHostKeyChangeSocket === socket) {
            notify(t('terminal.hostKeyRsaRetryFailed'), { variant: 'danger' });
          }
        }
        return;
      }

      try {
        await saveKnownHost(hostKey, hostKey.expectedFingerprint, Boolean(this.lastHostInfo?.serverId));
      } catch {
        notify(t('terminal.hostKeyTrustFailed'), {
          title: t('terminal.hostKeyChangeTitle'),
          variant: 'danger',
        });
        return;
      }

      try {
        await this.reconnectAfterHostKeyDecision(socket, hostKey);
      } catch {
        notify(t('terminal.hostKeyReconnectFailed'), {
          title: t('terminal.hostKeyChangeTitle'),
          variant: 'danger',
        });
      }
    } finally {
      if (this.pendingHostKeyChangeSocket === socket) {
        this.pendingHostKeyChangeSocket = null;
        if (this.ws === socket) this.lastConfig = null;
      }
    }
  }

  private async reconnectAfterHostKeyDecision(
    previousSocket: SessionSocket, hostKey: ChangedHostKeyMessage, verifyLegacyRsa = false
  ): Promise<void> {
    if (this.ws !== previousSocket) return;
    this.reconnectAttempts = 0;
    const options = { resetDisplay: false, verifyLegacyRsa };
    if (this.lastConfig) {
      if (verifyLegacyRsa && this.lastConfig.expectedFingerprint !== hostKey.expectedFingerprint) return;
      const config = verifyLegacyRsa ? this.lastConfig : { ...this.lastConfig,
        expectedFingerprint: hostKey.fingerprint, expectedHostKeyType: hostKey.keyType };
      this.terminal.writeln(`\x1b[32m[+] ${t('terminal.reconnecting')}\x1b[0m`);
      await this.connect(config, options);
      return;
    }

    const reconnectFactory = this.reconnectWebSocketFactory;
    if (reconnectFactory) {
      this.terminal.writeln(`\x1b[32m[+] ${t('terminal.reconnecting')}\x1b[0m`);
      const socket = await reconnectFactory(verifyLegacyRsa ? {
        host: hostKey.host, port: hostKey.port, fingerprint: hostKey.expectedFingerprint,
      } : undefined);
      if (this.reconnectWebSocketFactory !== reconnectFactory || this.ws !== previousSocket) {
        socket.close(1000);
        return;
      }
      this.connectWithWebSocket(socket, this.lastHostInfo ?? undefined, { ...options, reconnectFactory });
      return;
    }

    notify(t('terminal.hostKeyTrustedReconnectManually'), {
      title: t('terminal.hostKeyChangeTitle'),
      variant: 'warning',
    });
  }

  async connect(config: SSHConnectionConfig, options: ConnectOptions = {}): Promise<void> {
    this.resetActiveConnection();
    this.allowRemoteCopy = true;
    this.lastConfig = config;
    this.lastHostInfo = { host: config.host, port: config.port };
    this.reconnectWebSocketFactory = null;
    this.canReconnect = !options.verifyLegacyRsa;
    this.sessionReady = false;
    if (options.resetDisplay !== false) {
      this.showConnectingBanner();
    }

    this.onSessionConnecting?.();

    let wsUrl: URL;
    try {
      wsUrl = new URL(window.location.href);
    } catch {
      throw new Error('Invalid window location');
    }
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.pathname = '/api/ssh';
    // 匿名路径：用户在前端选定 region 后作为 URL query 传给 Worker；
    // Worker 在 get() 前读取并传入 locationHint（仅手动覆盖路径）
    if (config.locationHint) {
      wsUrl.searchParams.set('region', config.locationHint);
    }

    return new Promise((resolve, reject) => {
      const socket: SessionSocket = LOCAL_APP
        ? localSocket(config.host, config.port)
        : new WebSocket(wsUrl.toString());
      this.ws = socket;
      socket.binaryType = 'arraybuffer';

      socket.onopen = () => {
        socket.onopen = null;
        if (socket !== this.ws) return;
        this.terminal.writeln(`\x1b[32m[+] ${t(LOCAL_APP ? 'local.title' : 'terminal.wsSendingCredentials')}\x1b[0m`);
        socket.send(
          JSON.stringify({
            host: config.host,
            port: config.port,
            username: config.username,
            password: config.password,
            authMethod: config.authMethod,
            privateKey: config.privateKey,
            certificate: config.certificate,
            expectedFingerprint: config.expectedFingerprint,
            expectedHostKeyType: config.expectedHostKeyType,
            verifyLegacyRsa: options.verifyLegacyRsa || undefined,
            ...this.getTerminalSize(),
          })
        );

        this.startHeartbeat();
        resolve();
      };

      this.ws.onerror = () => {
        reject(new Error(t('terminal.wsFailed')));
      };

      this.setupWebSocketHandlers(reject, options.verifyLegacyRsa, options.onFirstShellReady);
    });
  }

  connectWithWebSocket(
    ws: SessionSocket,
    hostInfo?: SSHHostInfo,
    options: WebSocketConnectOptions = {}
  ): void {
    this.resetActiveConnection();
    this.lastConfig = null;
    this.lastHostInfo = hostInfo ?? null;
    this.reconnectWebSocketFactory = options.reconnectFactory ?? null;
    this.resumeOnlyMode = options.resumeOnly === true;
    this.allowRemoteCopy = options.allowRemoteCopy !== false;
    this.shareResumeDeadline = null;
    this.shareResumeChallengeMissing = false;
    this.sessionRequiresDeviceSig = false;
    // A direct socket is handed off before SSH userauth. No automatic second
    // login is allowed unless this exact transport reached shell_ready.
    this.canReconnect = Boolean(this.reconnectWebSocketFactory) && !options.verifyLegacyRsa && !ws.smartRoute;
    this.sessionReady = false;
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    if (options.resetDisplay !== false) {
      this.showConnectingBanner();
    }

    this.onSessionConnecting?.();

    const handleOpen = () => {
      if (ws !== this.ws) return;
      this.terminal.writeln(`\x1b[32m[+] ${t(ws.isLocal && !ws.smartRoute ? 'local.title' : 'terminal.wsAuthenticating')}\x1b[0m`);
      this.sendResize();
      this.startHeartbeat();
    };
    ws.onopen = handleOpen;
    this.setupWebSocketHandlers(undefined, options.verifyLegacyRsa);

    if (ws.readyState === WebSocket.OPEN) {
      handleOpen();
    }
  }

  private setupWebSocketHandlers(rejectFn?: (reason?: any) => void, verifyLegacyRsa = false,
    onFirstShellReady?: FirstShellReady): void {
    if (!this.ws) return;
    const socket = this.ws;
    this.terminalOutputAck?.dispose();
    const outputAck = new TerminalOutputAck((frame) => {
      if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) return;
      try { socket.send(frame); } catch { /* Socket closed between state check and send. */ }
    });
    this.terminalOutputAck = outputAck;

    // Trzsz file transfer support
    this.trzszFilter = new TrzszFilter({
      writeToTerminal: (data: string | ArrayBuffer | Uint8Array | Blob) => {
        if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) return;
        if (typeof data === 'string') {
          this.terminal.write(data);
        } else if (data instanceof Uint8Array) {
          this.terminal.write(data);
        } else if (data instanceof ArrayBuffer) {
          this.terminal.write(new Uint8Array(data));
        } else if (data instanceof Blob) {
          void data.arrayBuffer().then(buf => {
            if (socket === this.ws && socket.readyState === WebSocket.OPEN) {
              this.terminal.write(new Uint8Array(buf));
            }
          });
        }
      },
      sendToServer: (data: string | Uint8Array) => {
        if (this.sessionReady && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(data);
        }
      },
      terminalColumns: this.terminal.cols,
      maxDataChunkSize: TRZSZ_MAX_DATA_CHUNK_SIZE,
    });

    this.ws.onmessage = (event) => {
      if (socket !== this.ws) return;
      if (typeof event.data === 'string') {
        let msg: any;
        try {
          msg = JSON.parse(event.data);
        } catch {
          // Only parsing failures are terminal output. Exceptions raised by
          // control-message handlers must never be swallowed as text.
          this.trzszFilter!.processServerOutput(event.data);
          return;
        }

        try {
          if (msg.type === 'terminal_output_flow') {
            outputAck.start(msg.id);
            return;
          }
          if (msg.type === 'auth_challenge') {
            this.handleAuthChallenge(socket, msg);
            return;
          }

          if (msg.type === 'sftp_attach') {
            this.sftpAttachUrl = msg.url || null;
            return;
          }

          if (msg.type === 'session_created') {
            this.activeSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : null;
            this.activeResumeToken = typeof msg.resumeToken === 'string' ? msg.resumeToken : null;
            // 绑定状态由服务端判定；未绑定环境（resumeEnabled=false）不支持断线自动恢复
            this.sessionRequiresDeviceSig = msg.deviceBound === true;
            this.shareResumeSupported = msg.resumeEnabled !== false;
          }

          if (msg.type === 'session_resumed') {
            // 服务端每次成功恢复都会轮换 resume token，旧 token 即刻失效
            if (typeof msg.resumeToken === 'string' && msg.resumeToken) {
              this.activeResumeToken = msg.resumeToken;
            }
            // 断线期间保留的 SFTP attach URL，用于恢复后重建 SFTP 数据通道
            if (typeof msg.sftpAttachUrl === 'string' && msg.sftpAttachUrl) {
              this.sftpAttachUrl = msg.sftpAttachUrl;
            }
            this.sessionReady = true;
            this.reconnectAttempts = 0;
            // 恢复成功：重置恢复窗口倒计时，下次断线获得完整预算
            this.shareResumeDeadline = null;
            this.shareResumeChallengeMissing = false;
            this.terminal.writeln(`\x1b[32m[*] ${t('terminal.sessionResumed')}\x1b[0m`);
            this.enableRemoteCopy(socket);
            this.onSessionReady?.(true);
            this.startHeartbeat();
            return;
          }

          if (msg.type === 'agent_frame') {
            this.onAgentFrameHandler?.(msg);
            return;
          }

          switch (msg.type) {
            case 'status':
              this.terminal.writeln(
                `\x1b[32m[*] ${localizedSSHMessage(msg.message, msg.event, msg.params)}\x1b[0m`
              );
              if (msg.event === 'auth_success' || msg.message === '认证成功') {
                this.authChallengeDialog?.dismiss();
              }
              if (msg.event === 'shell_ready' || msg.message === 'Shell 已就绪') {
                const wasReady = this.sessionReady;
                this.sessionReady = true;
                this.reconnectAttempts = 0;
                if (!wasReady) {
                  if (verifyLegacyRsa || socket.smartRoute) {
                    this.canReconnect = Boolean(this.lastConfig || this.reconnectWebSocketFactory);
                  }
                  this.enableRemoteCopy(socket);
                  this.onSessionReady?.(false);
                  if (msg.event === 'shell_ready' && onFirstShellReady) {
                    onFirstShellReady(socket.detectOS);
                    onFirstShellReady = undefined;
                  }
                }
              }
              break;
            case 'error':
              if (NON_RETRIABLE_AUTH_EVENTS.has(msg.event)) {
                this.canReconnect = false;
                this.clearReconnectTimeout();
                this.authChallengeDialog?.dismiss();
              }
              if (socket.isLocal && ['auth_failed', 'auth_interactive_failed', 'auth_none_rejected'].includes(msg.event)) {
                notify(localizedSSHMessage('', msg.event), { variant: 'danger' });
              }
              if (msg.event === 'share_session_expired') {
                // 服务端已按最长会话时长终结：后续恢复请求必然失败，直接进入终态
                this.shareSessionEndedByServer = true;
              }
              this.terminal.writeln(
                `\x1b[31m[!] ${localizedSSHMessage(msg.message, msg.event, msg.params)}\x1b[0m`
              );
              break;
            case 'debug':
              this.terminal.writeln(`\x1b[90m[DEBUG] ${msg.message}\x1b[0m`);
              break;
            case 'host_key_verified':
            case 'host_key_type_learned':
              if (msg.firstSeen === (msg.type === 'host_key_verified')) void this.handleVerifiedHostKey(msg);
              break;
            case 'host_key_changed':
              void this.handleChangedHostKey(socket, msg).catch(() => {
                notify(t('terminal.hostKeyTrustFailed'), {
                  title: t('terminal.hostKeyChangeTitle'),
                  variant: 'danger',
                });
              });
              break;
            case 'pong':
              this.handleHeartbeatResponse(msg);
              break;
            case 'rtt':
              this.cfLatency = msg.latency;
              this.cfColo = msg.colo;
              if (this.sessionReady && this.wsLatency !== null && !document.hidden) {
                this.lastHostInfo?.routeObserver?.rtt(msg.latency + this.wsLatency);
              }
              this.onLatencyUpdated?.(this.cfLatency, this.cfColo, this.wsLatency);
              break;
            case 'os_detected':
              this.onOSDetectedHandler?.(msg.serverId, msg.os);
              return;
          }
        } catch (error) {
          console.error('WebSocket control message handling failed', error);
          if (msg?.type === 'auth_challenge') {
            this.rejectAuthChallenge(socket, msg);
          }
        }
      } else {
        this.trzszFilter!.processServerOutput(event.data);
        // Receipt ACK only: preserves the trzsz pipeline and does not claim that
        // xterm rendering/file writes have completed. Server bounds WS in-flight bytes.
        const bytes = event.data instanceof Blob ? event.data.size : event.data.byteLength;
        outputAck.receive(bytes);
      }
    };

    this.ws.onclose = (event) => {
      if (socket !== this.ws) return;
      socket.onopen = null;
      outputAck.dispose();

      this.authChallengeDialog?.dismiss();
      this.cancelPendingPaste();
      this.remoteCopy?.dispose();
      this.remoteCopy = null;
      this.setMobileSelectionMode(false);
      this.stopHeartbeat();
      if (event.code !== 1000 && this.sessionReady) this.lastHostInfo?.routeObserver?.failure();
      this.sessionReady = false;
      this.terminal.writeln(
        `\x1b[33m[*] ${t('terminal.connectionClosed', { code: event.code })}\x1b[0m`
      );
      const willReconnect = event.code !== 1000 && this.hasReconnectStrategy();
      if (!willReconnect && this.pendingHostKeyChangeSocket !== socket) this.lastConfig = null;
      this.onSessionClosed?.(event, willReconnect);
      if (willReconnect) {
        this.scheduleReconnect();
      } else if (this.resumeOnlyMode && event.code !== 1000 && !this.shareResumeSupported) {
        // 无恢复资格（认领环境无法绑定设备身份）：明确告知而非静默掉线
        this.terminal.writeln(`\x1b[31m[!] ${t('terminal.shareResumeUnsupported')}\x1b[0m`);
      } else if (this.resumeOnlyMode && this.shareSessionEndedByServer) {
        // 服务端已终结（到期/撤销）：给出终态而非静默掉线
        this.terminal.writeln(`\x1b[31m[!] ${t('terminal.shareResumeEnded')}\x1b[0m`);
      }
    };

    this.ws.onerror = () => {
      if (socket === this.ws) this.authChallengeDialog?.dismiss();
      this.terminal.writeln(`\x1b[31m[!] ${t('terminal.connectionError')}\x1b[0m`);
      if (rejectFn) rejectFn(new Error(t('terminal.wsFailed')));
    };

    // User input goes through trzsz filter
    this.disposables.push(
      this.terminal.onData((data) => {
        const focusReport = isTerminalFocusReport(data);
        // DECSET 1004 / focus changes emit onData too, but are not observed IME text input.
        if (this.imePendingBaseline !== null && data && !focusReport) {
          this.imePendingHandled = true;
        }
        this.processTerminalInput(data, focusReport ? 'focus-report' : 'keyboard');
      })
    );

    // Binary input support
    this.disposables.push(
      this.terminal.onBinary((data) => {
        if (this.sessionReady) this.trzszFilter!.processBinaryInput(data);
      })
    );

    // Terminal resize: send to server + update trzsz column count
    this.disposables.push(
      this.terminal.onResize(({ cols, rows }) => {
        this.sendResize({ cols, rows });
        this.trzszFilter?.setTerminalColumns(cols);
      })
    );
  }

  private handleAuthChallenge(socket: SessionSocket, payload: unknown): void {
    if (socket !== this.ws) return;

    const challengeTarget =
      typeof payload === 'object' && payload !== null
        ? (payload as { host?: unknown; port?: unknown })
        : {};
    const challengeHost =
      typeof challengeTarget.host === 'string'
        ? challengeTarget.host
        : (this.lastConfig?.host ?? '');
    const challengePort =
      typeof challengeTarget.port === 'number' && Number.isInteger(challengeTarget.port)
        ? challengeTarget.port
        : (this.lastConfig?.port ?? 22);

    this.authChallengeDialog ??= new AuthChallengeDialog();
    const shown = this.authChallengeDialog.show(payload, {
      host: challengeHost,
      port: challengePort,
      onShown: (id: string) => {
        if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify({ type: 'auth_challenge_ack', id }));
      },
      onSubmit: (submission: AuthChallengeSubmission) => {
        // The callback belongs to the socket that produced this challenge. A
        // reconnect must never receive a stale password or one-time code.
        if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify(submission));
      },
      onCancel: (id: string) => {
        if (socket !== this.ws) return;
        this.canReconnect = false;
        this.clearReconnectTimeout();
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'auth_cancel', id }));
        }
      },
    });

    if (!shown) {
      this.rejectAuthChallenge(socket, payload);
    }
  }

  private rejectAuthChallenge(socket: SessionSocket, payload: unknown): void {
    if (socket !== this.ws) return;
    this.canReconnect = false;
    this.clearReconnectTimeout();
    this.authChallengeDialog?.dismiss();
    this.terminal.writeln(`\x1b[31m[!] ${t('authChallenge.invalid')}\x1b[0m`);
    if (socket.readyState !== WebSocket.OPEN) return;

    const id =
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as { id?: unknown }).id === 'string'
        ? (payload as { id: string }).id
        : null;
    if (id) {
      socket.send(JSON.stringify({ type: 'auth_cancel', id }));
    } else {
      socket.close(1000, 'Invalid authentication challenge');
    }
  }

  fit(): boolean {
    const fontSize = currentTerminalFontSize();
    if (this.terminal.options.fontSize !== fontSize) {
      if (this.isMobileSelectionMode()) {
        this.setMobileSelectionMode(false);
        this.clearSelection();
        notify(t('terminal.selectionResized'));
      }
      this.terminal.options.fontSize = fontSize;
      // Font metrics may settle on the next frame (notably Chromium's canvas renderer).
      if (this.fontFitFrame !== null) cancelAnimationFrame(this.fontFitFrame);
      this.fontFitFrame = requestAnimationFrame(() => { this.fontFitFrame = null; this.fit(); });
    }
    if (!this.mounted || this.container.clientWidth === 0 || this.container.clientHeight === 0)
      return false;
    const dimensions = this.fitAddon.proposeDimensions();
    if (
      !dimensions ||
      (dimensions.cols === this.terminal.cols && dimensions.rows === this.terminal.rows)
    )
      return false;

    const buffer = this.terminal.buffer.active;
    const bufferType = buffer.type;
    const wasAtBottom = buffer.viewportY >= buffer.baseY;
    const distanceFromBottom = Math.max(0, buffer.baseY - buffer.viewportY);
    const selection = this.isMobileSelectionMode() && dimensions.cols === this.terminal.cols
      ? this.terminal.getSelectionPosition() : undefined;
    const startLine = selection && buffer.getLine(selection.start.y)?.translateToString();
    const endLine = selection && buffer.getLine(selection.end.y)?.translateToString();
    this.fitAddon.fit();
    // xterm clears selection even on row-only resize. Restore only if its buffer coordinates
    // still refer to the same lines; a keyboard height animation must not discard a valid range.
    if (selection && this.terminal.buffer.active.type === bufferType) {
      const current = this.terminal.buffer.active;
      if (current.getLine(selection.start.y)?.translateToString() === startLine &&
          current.getLine(selection.end.y)?.translateToString() === endLine) {
        this.terminal.select(selection.start.x, selection.start.y,
          (selection.end.y - selection.start.y) * this.terminal.cols + selection.end.x - selection.start.x);
      } else {
        this.setMobileSelectionMode(false);
        notify(t('terminal.selectionResized'));
      }
    }
    const restoreViewport = () => {
      const resizedBuffer = this.terminal.buffer.active;
      if (resizedBuffer.type !== bufferType) return;
      if (wasAtBottom) {
        this.terminal.scrollToBottom();
      } else {
        this.terminal.scrollToLine(Math.max(0, resizedBuffer.baseY - distanceFromBottom));
      }
    };
    restoreViewport();
    if (this.viewportRestoreFrame !== null) cancelAnimationFrame(this.viewportRestoreFrame);
    this.viewportRestoreFrame = requestAnimationFrame(() => {
      this.viewportRestoreFrame = null;
      // xterm 的自定义滚动视口会在 resize 后下一帧同步 scrollHeight，
      // 再恢复一次可避免初次恢复被旧的滚动范围截断。
      restoreViewport();
    });
    return true;
  }

  private processTerminalInput(
    data: string,
    source: 'keyboard' | 'focus-report' = 'keyboard'
  ): void {
    if (!this.sessionReady || !this.trzszFilter) return;
    // Focus/mouse reports must keep their encoding and not consume one-shot keyboard modifiers.
    const transformed = applyMobileModifier(
      data,
      source === 'focus-report' || this.dispatchingMobileWheel ? null : this.mobileModifier
    );
    if (transformed.consumed) this.setMobileModifier(null);
    this.trzszFilter.processTerminalInput(transformed.data);
  }

  /**
   * Track composition on all platforms for Enter handling. Only iOS-like devices
   * need the xterm.js 6.0 keyCode=229 keyup fallback; onData stays authoritative.
   */
  private installIMEHandlers(): void {
    if (this.imeTextarea) return;
    const textarea = this.container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    if (!textarea) return;
    this.imeTextarea = textarea;
    textarea.setAttribute('enterkeyhint', 'enter');
    textarea.setAttribute('autocapitalize', 'off');
    textarea.setAttribute('autocomplete', 'off');
    textarea.setAttribute('autocorrect', 'off');
    textarea.spellcheck = false;
    textarea.addEventListener('compositionstart', this.imeCompositionStartListener, true);
    textarea.addEventListener('compositionend', this.imeCompositionEndListener, true);
    textarea.addEventListener('blur', this.imeBlurListener, true);
    if (!isIOSLike(navigator)) return;
    textarea.addEventListener('keydown', this.imeKeydownListener, true);
    textarea.addEventListener('keyup', this.imeKeyupListener, true);
  }

  private readonly imeKeydownListener = (event: KeyboardEvent): void => {
    if (this.imeIsComposing || event.isComposing) {
      this.clearIMEPendingInput();
      return;
    }
    if (event.keyCode !== 229 || !this.imeTextarea) return;
    if (this.imePendingBaseline === null) {
      this.imePendingBaseline = this.imeTextarea.value;
      this.imePendingHandled = false;
    }
  };

  private readonly imeKeyupListener = (event: KeyboardEvent): void => {
    // iOS 中文输入法只保证 keydown 使用 229；对应 keyup 可能是空格的 32、
    // 标点的 0，或其他实际键码。只要存在待处理的 229 周期就应检查差异。
    // 在拼音输入法组词（composition）过程中，不得将中间拼音补发为按键输入。
    if (this.imeIsComposing || event.isComposing) {
      this.clearIMEPendingInput();
      return;
    }
    if (this.imePendingBaseline === null) return;
    if (this.imeKeyupTimer !== null) clearTimeout(this.imeKeyupTimer);
    // 让 xterm 自己在 keyup 或先前的 0ms fallback 中优先消费输入。
    this.imeKeyupTimer = setTimeout(() => {
      this.imeKeyupTimer = null;
      if (
        !this.imeIsComposing &&
        !this.imePendingHandled &&
        this.imeTextarea &&
        this.imePendingBaseline !== null
      ) {
        const diff = diffTextareaInput(this.imePendingBaseline, this.imeTextarea.value);
        if (diff) this.sendInput(diff);
      }
      this.clearIMEPendingInput();
    }, 0);
  };

  private readonly imeCompositionStartListener = (): void => {
    this.imeIsComposing = true;
    this.clearIMEPendingInput();
  };

  private readonly imeCompositionEndListener = (): void => {
    this.imeIsComposing = false;
    this.clearIMEPendingInput();
  };

  private readonly imeBlurListener = (): void => {
    this.imeIsComposing = false;
    this.imeConfirmEnter = false;
    this.clearIMEPendingInput();
  };

  private clearIMEPendingInput(): void {
    if (this.imeKeyupTimer !== null) {
      clearTimeout(this.imeKeyupTimer);
      this.imeKeyupTimer = null;
    }
    this.imePendingBaseline = null;
    this.imePendingHandled = false;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (document.visibilityState === 'hidden') return;
    this.sendHeartbeatProbe();
    this.heartbeatInterval = setInterval(
      () => this.sendHeartbeatProbe(),
      RTT_HEARTBEAT_INTERVAL_MS
    );
  }

  private sendHeartbeatProbe(): void {
    const socket = this.ws;
    if (
      document.visibilityState === 'hidden' ||
      socket?.readyState !== WebSocket.OPEN ||
      this.pendingHeartbeatId !== null
    )
      return;

    const id = crypto.randomUUID();
    this.pendingHeartbeatId = id;
    this.lastPingTime = performance.now();
    socket.send(JSON.stringify({ type: 'ping', id }));
    this.heartbeatResponseTimeout = setTimeout(() => {
      if (socket !== this.ws || this.pendingHeartbeatId !== id) return;
      this.pendingHeartbeatId = null;
      this.heartbeatResponseTimeout = null;
      this.lastPingTime = null;
      if (document.visibilityState === 'hidden') return;
      this.recoverUnresponsiveConnection(socket);
    }, HEARTBEAT_RESPONSE_TIMEOUT_MS);
  }

  private handleHeartbeatResponse(message: { id?: unknown }): void {
    if (this.pendingHeartbeatId === null || this.lastPingTime === null) return;
    // 新后端会回传探测 ID；保留对尚未升级后端无 ID pong 的兼容。
    if (typeof message.id === 'string' && message.id !== this.pendingHeartbeatId) return;
    if (this.heartbeatResponseTimeout) {
      clearTimeout(this.heartbeatResponseTimeout);
      this.heartbeatResponseTimeout = null;
    }
    this.pendingHeartbeatId = null;
    this.wsLatency = Math.round(performance.now() - this.lastPingTime);
    this.lastPingTime = null;
    this.onLatencyUpdated?.(this.cfLatency, this.cfColo, this.wsLatency);
  }

  private verifyConnectionAfterResume(): void {
    const returnedFromBackground = this.pageHiddenAt !== null;
    this.pageHiddenAt = null;
    const socket = this.ws;
    if (!socket) return;

    if (socket.readyState === WebSocket.OPEN) {
      if (returnedFromBackground) {
        this.terminal.writeln(`\x1b[33m[*] ${t('terminal.resumeChecking')}\x1b[0m`);
      }
      this.startHeartbeat();
      return;
    }

    if (
      socket.readyState === WebSocket.CLOSED &&
      this.hasReconnectStrategy() &&
      this.reconnectTimeout === null
    ) {
      this.scheduleReconnect();
    }
  }

  private recoverUnresponsiveConnection(socket: SessionSocket): void {
    if (socket !== this.ws) return;
    this.terminal.writeln(`\x1b[31m[!] ${t('terminal.resumeStale')}\x1b[0m`);
    const event = new CloseEvent('close', {
      code: 4000,
      reason: 'Heartbeat timeout',
      wasClean: false,
    });
    if (this.sessionReady) this.lastHostInfo?.routeObserver?.failure();
    const willReconnect = this.hasReconnectStrategy();
    this.onSessionClosed?.(event, willReconnect);
    this.resetActiveConnection();
    if (willReconnect) this.scheduleReconnect();
  }

  private getTerminalSize(): { cols: number; rows: number } {
    return {
      cols: this.terminal.cols,
      rows: this.terminal.rows,
    };
  }

  private sendResize(size = this.getTerminalSize()): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'resize',
          ...size,
        })
      );
    }
  }

  private registerCursorRestoreHandlers(): void {
    this.terminalDisposables.push(
      this.terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
        if (params[0] === 2004 && this.terminal.buffer.active.type === 'normal') {
          this.restoreCursorBlinkAfterReturnPrompt = true;
        }
        return false;
      })
    );

    this.terminalDisposables.push(
      this.terminal.onWriteParsed(() => {
        if (!this.restoreCursorBlinkAfterReturnPrompt) return;
        this.restoreCursorBlinkAfterReturnPrompt = false;
        this.terminal.options.cursorBlink = true;
      })
    );
  }

  private resetTerminalDisplay(): void {
    this.terminal.reset();
    this.terminal.options.cursorBlink = true;
    this.terminal.write('\x1b[2J\x1b[3J\x1b[H');
  }

  private showConnectingBanner(): void {
    this.resetTerminalDisplay();
    const bannerText = centerTerminalText(t('terminal.bannerConnecting'), 34);
    this.terminal.write(
      '\x1b[1;33m╔══════════════════════════════════╗\x1b[0m\r\n' +
        `\x1b[1;33m║${bannerText}║\x1b[0m\r\n` +
        '\x1b[1;33m╚══════════════════════════════════╝\x1b[0m\r\n\r\n'
    );
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.heartbeatResponseTimeout) {
      clearTimeout(this.heartbeatResponseTimeout);
      this.heartbeatResponseTimeout = null;
    }
    this.pendingHeartbeatId = null;
    this.lastPingTime = null;
  }

  private disposeConnectionDisposables(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }

  private clearReconnectTimeout(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  private resetActiveConnection(): void {
    this.authChallengeDialog?.dismiss();
    this.connectionGeneration++;
    this.resumePending = false;
    this.cancelPendingPaste();
    this.remoteCopy?.dispose();
    this.remoteCopy = null;
    this.setMobileSelectionMode(false);
    this.finishMobileScroll();
    this.stopHeartbeat();
    this.clearReconnectTimeout();
    this.disposeConnectionDisposables();
    this.terminalOutputAck?.dispose();
    this.terminalOutputAck = null;

    const socket = this.ws;
    this.ws = null;
    if (socket) socket.onopen = null;
    this.sftpAttachUrl = null;
    this.trzszFilter = null;
    this.sessionReady = false;

    this.cfLatency = null;
    this.cfColo = null;
    this.wsLatency = null;

    if (
      socket &&
      socket.readyState !== WebSocket.CLOSED &&
      socket.readyState !== WebSocket.CLOSING
    ) {
      socket.close(1000);
    }
  }

  private hasReconnectStrategy(): boolean {
    // 分享恢复模式：以凭据持有 + 宽限窗口预算为准，不受常规次数上限约束——
    // 指数退避需能铺满服务端完整的断线保持期，给用户留出切换网络的时间。
    if (this.resumeOnlyMode) {
      return (
        this.shareResumeSupported &&
        Boolean(this.activeSessionId && this.activeResumeToken) &&
        (this.shareResumeDeadline === null || Date.now() < this.shareResumeDeadline)
      );
    }
    return (
      this.canReconnect &&
      this.reconnectAttempts < this.maxReconnectAttempts &&
      Boolean(
        this.lastConfig ||
          this.reconnectWebSocketFactory ||
          (this.reconnectAttempts === 0 && this.activeSessionId && this.activeResumeToken)
      )
    );
  }

  private async tryResumeSession(): Promise<void> {
    if (this.disposed || this.resumePending) return;
    if (LOCAL_APP || !this.activeSessionId || !this.activeResumeToken) {
      this.resumeFailed();
      return;
    }
    this.resumePending = true;
    const generation = this.connectionGeneration;
    const current = () => !this.disposed && generation === this.connectionGeneration;
    let socket: WebSocket;
    try {
      const params = new URLSearchParams({
        session: this.activeSessionId,
        resume_token: this.activeResumeToken,
        cols: String(this.terminal.cols),
        rows: String(this.terminal.rows),
      });
      // 设备绑定挑战签名：浏览器不支持或密钥不可用时省略；
      // 服务端仅对认领时绑定了公钥的分享会话强制校验。
      const challenge = await createResumeChallengeParams(this.activeSessionId);
      if (!current()) return;
      this.shareResumeChallengeMissing = !challenge && hasDeviceBindingSupport();
      if (challenge) {
        params.set('did_nonce', challenge.nonce);
        params.set('did_ts', String(challenge.timestamp));
        params.set('did_sig', challenge.signature);
      }
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(`${protocol}//${window.location.host}/api/ssh?${params.toString()}`);
      socket.binaryType = 'arraybuffer';
    } catch {
      if (current()) this.resumeFailed();
      return;
    }
    this.resetActiveConnection();
    this.ws = socket;
    this.setupWebSocketHandlers();
  }

  private resumeFailed(): void {
    this.resumePending = false;
    this.activeSessionId = null;
    this.activeResumeToken = null;
    if (this.resumeOnlyMode) this.finishShareResume();
    else this.scheduleFallbackReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.resumePending) return;
    this.clearReconnectTimeout();

    this.reconnectAttempts++;

    // 分享会话（resume-only）：ticket 已一次性消费，完整重连不可能也不被允许，
    // 仅允许秒级恢复，有限重试后宣告分享结束。
    if (this.resumeOnlyMode) {
      this.scheduleShareResume();
      return;
    }

    // 首次重连时，如果持有断线保持凭据，优先进行 1-RTT 毫秒级无缝恢复；
    // 恢复失败（含服务端拒绝）回退到常规指数退避完整重连。
    if (this.reconnectAttempts === 1 && this.activeSessionId && this.activeResumeToken) {
      this.terminal.writeln(`\x1b[32m[+] ${t('terminal.reconnecting')}\x1b[0m`);
      void this.tryResumeSession();
      return;
    }

    this.scheduleFallbackReconnect();
  }

  /** 分享会话的短间隔秒级恢复循环；超出尝试上限后输出终态并停止。 */
  private scheduleShareResume(): void {
    // 服务端已终结会话（如达到最长会话时长）：不再空转重试
    if (this.shareSessionEndedByServer) {
      this.finishShareResume();
      return;
    }
    if (!this.hasReconnectStrategy()) {
      this.finishShareResume();
      return;
    }
    // 首次进入本断线周期时启动宽限窗口倒计时（对齐服务端 SESSION_GRACE_PERIOD_MS）
    if (this.shareResumeDeadline === null) {
      this.shareResumeDeadline = Date.now() + SHARE_RESUME_RETRY_WINDOW_MS;
    }
    const remainingMs = this.shareResumeDeadline - Date.now();
    if (remainingMs <= RESUME_FINAL_ATTEMPT_MARGIN_MS) {
      // 剩余不足以完成一次有意义的握手往返：直接进入终态，避免注定
      // 撞上服务端过期的末次冲刺（此前会在窗口边缘发出必败请求）
      this.finishShareResume();
      return;
    }
    // 首次重试时提示设备验证材料缺失（服务端将拒绝无签名的恢复请求）
    if (
      this.reconnectAttempts === 1 &&
      this.sessionRequiresDeviceSig &&
      this.shareResumeChallengeMissing
    ) {
      this.terminal.writeln(`\x1b[33m[!] ${t('terminal.shareResumeNoDeviceIdentity')}\x1b[0m`);
    }
    // 第二次重试仍失败且验证材料正常：大概率是浏览器环境与认领时不一致
    // （无痕模式重开、清除站点数据、更换浏览器/设备），给出友善原因提示
    if (
      this.reconnectAttempts === 2 &&
      this.sessionRequiresDeviceSig &&
      !this.shareResumeChallengeMissing
    ) {
      this.terminal.writeln(`\x1b[33m[!] ${t('terminal.shareResumeEnvironmentHint')}\x1b[0m`);
    }
    // 与常规重连一致的指数退避（首次 1s 起）；被窗口剩余时间截断时即为
    // 末次尝试：实际等待缩短、明确告知用户，保证最后一次请求在服务端
    // 保持期耗尽前发出
    const backoffDelay = Math.min(1000 * 2 ** Math.max(0, this.reconnectAttempts - 1), 30000);
    const isFinalAttempt = backoffDelay > remainingMs;
    const delay = Math.min(backoffDelay, remainingMs);
    const delaySeconds = Math.max(1, Math.round(delay / 1000));
    if (isFinalAttempt) {
      this.terminal.writeln(`\x1b[33m[*] ${t('terminal.shareResumeFinalAttempt')}\x1b[0m`);
    }
    this.terminal.writeln(
      `\x1b[33m[*] ${t('terminal.resumingSession', { seconds: delaySeconds, attempt: this.reconnectAttempts })}\x1b[0m`
    );

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      void this.tryResumeSession();
    }, delay);
  }

  /** 分享会话恢复彻底失败：清理凭据并输出终态提示。 */
  private finishShareResume(): void {
    this.resumeOnlyMode = false;
    this.shareResumeDeadline = null;
    this.shareResumeChallengeMissing = false;
    this.sessionRequiresDeviceSig = false;
    this.terminal.writeln(`\x1b[31m[!] ${t('terminal.shareResumeEnded')}\x1b[0m`);
    this.finishReconnect();
  }

  /** No socket remains to deliver the final close after an asynchronous reconnect failure. */
  private finishReconnect(): void {
    this.clearReconnectTimeout();
    this.resumePending = false;
    this.canReconnect = false;
    this.activeSessionId = null;
    this.activeResumeToken = null;
    this.onSessionClosed?.(new CloseEvent('close', { code: 1006 }), false);
  }

  /** 常规指数退避重连：完整重建连接（lastConfig 或 factory）。 */
  private scheduleFallbackReconnect(): void {
    this.clearReconnectTimeout();
    if (!this.lastConfig && !this.reconnectWebSocketFactory) {
      this.terminal.writeln(`\x1b[31m[!] ${t('terminal.reconnectFailed')}\x1b[0m`);
      this.finishReconnect();
      return;
    }

    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);

    this.terminal.writeln(
      `\x1b[33m[*] ${t('terminal.reconnectWait', { seconds: delay / 1000, attempt: this.reconnectAttempts, max: this.maxReconnectAttempts })}\x1b[0m`
    );

    this.reconnectTimeout = setTimeout(async () => {
      this.reconnectTimeout = null;
      if (this.lastConfig) {
        const generation = this.connectionGeneration;
        this.resumePending = true;
        this.terminal.writeln(`\x1b[32m[+] ${t('terminal.reconnecting')}\x1b[0m`);
        try {
          await this.connect(this.lastConfig, { resetDisplay: false });
        } catch {
          if (generation === this.connectionGeneration) this.resumePending = false;
          this.terminal.writeln(`\x1b[31m[!] ${t('terminal.reconnectFailed')}\x1b[0m`);
        }
      } else if (this.reconnectWebSocketFactory) {
        this.terminal.writeln(`\x1b[32m[+] ${t('terminal.reconnecting')}\x1b[0m`);
        const reconnectFactory = this.reconnectWebSocketFactory;
        const generation = this.connectionGeneration;
        this.resumePending = true;
        try {
          const socket = await reconnectFactory();
          // 用户可能在令牌请求期间主动关闭标签或发起另一条连接。
          // 这时丢弃迟到的 socket，避免页面被已经取消的重连重新拉起。
          if (
            generation !== this.connectionGeneration ||
            !this.canReconnect
          ) {
            socket.close(1000);
            return;
          }
          this.resumePending = false;
          this.connectWithWebSocket(socket, this.lastHostInfo ?? undefined, {
            resetDisplay: false,
            reconnectFactory,
          });
        } catch {
          if (generation !== this.connectionGeneration) return;
          this.resumePending = false;
          this.terminal.writeln(`\x1b[31m[!] ${t('terminal.reconnectFailed')}\x1b[0m`);
          if (this.hasReconnectStrategy()) this.scheduleReconnect();
          else this.finishReconnect();
        }
      }
    }, delay);
  }

  disconnect(): void {
    this.reconnectAttempts = this.maxReconnectAttempts;
    this.setMobileSelectionMode(false);
    this.resetActiveConnection();
    this.lastConfig = null;
    this.lastHostInfo = null;
    this.reconnectWebSocketFactory = null;
    this.resumeOnlyMode = false;
    this.shareResumeDeadline = null;
    this.shareResumeChallengeMissing = false;
    this.sessionRequiresDeviceSig = false;
    this.activeSessionId = null;
    this.activeResumeToken = null;
    this.resetTerminalDisplay();
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect();
    this.authChallengeDialog?.destroy();
    this.authChallengeDialog = null;
    window.removeEventListener('resize', this.resizeListener);
    window.removeEventListener(TERMINAL_FONT_CHANGE_EVENT, this.fontChangeListener);
    this.touchSelection.dispose();
    if (this.fontFitFrame !== null) cancelAnimationFrame(this.fontFitFrame);
    this.fontFitFrame = null;
    if (this.mobileConnectionRecoveryEnabled) {
      document.removeEventListener('visibilitychange', this.visibilityChangeListener);
      window.removeEventListener('pageshow', this.pageShowListener);
    }
    window.removeEventListener('online', this.onlineListener);
    this.container.removeEventListener('pointerdown', this.selectionPointerDownListener, true);
    this.container.removeEventListener('pointermove', this.selectionPointerMoveListener, true);
    window.removeEventListener('pointerup', this.selectionPointerUpListener, true);
    window.removeEventListener('pointercancel', this.selectionPointerCancelListener, true);
    this.container.removeEventListener('contextmenu', this.contextMenuPasteListener);
    this.terminal.element?.removeEventListener('paste', this.nativePasteListener, true);
    this.imeTextarea?.removeEventListener('keydown', this.imeKeydownListener, true);
    this.imeTextarea?.removeEventListener('keyup', this.imeKeyupListener, true);
    this.imeTextarea?.removeEventListener(
      'compositionstart',
      this.imeCompositionStartListener,
      true
    );
    this.imeTextarea?.removeEventListener(
      'compositionend',
      this.imeCompositionEndListener,
      true
    );
    this.imeTextarea?.removeEventListener('blur', this.imeBlurListener, true);
    this.clearIMEPendingInput();
    if (this.viewportRestoreFrame !== null) cancelAnimationFrame(this.viewportRestoreFrame);
    this.viewportRestoreFrame = null;
    this.imeTextarea = null;
    this.themeCleanup();
    for (const d of this.terminalDisposables) d.dispose();
    this.terminalDisposables = [];
    this.terminal.dispose();
  }

  exportToFile(filename?: string): void {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (line) {
        lines.push(line.translateToString(true));
      }
    }
    const text = lines.join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;

    let actualFilename = filename;
    if (!actualFilename) {
      const host = this.lastHostInfo?.host ?? 'terminal';
      const port = this.lastHostInfo?.port ?? '';
      const dateStr = new Date().toISOString().replace(/[:.]/g, '-');
      actualFilename = `${host}_${port}_${dateStr}.txt`;
    }

    a.download = actualFilename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
