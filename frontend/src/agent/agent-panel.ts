// Agent panel UI — right sidebar for AI Agent interaction

import {
  agentCacheCallCount,
  normalizeAgentCacheUsage,
  type AgentCacheUsage,
} from '../../../src/agent-cache-usage';
import {
  boundAgentUtf8,
  buildAgentResumeContext,
  isAgentSessionState,
  type AgentResumeContextMessage,
  type ReceivedAgentState,
} from '../../../src/agent-session-state';
import DOMPurify from 'dompurify';
import { marked, type Tokens } from 'marked';
import {
  formatTimestampWithRelative,
  isSensitiveKeyOrValue,
  KNOWLEDGE_VALUE_MAX_LENGTH,
  normalizeKnowledgeInput,
  type ServerKnowledgeItem,
  type UnifiedServerMemory,
} from '../../../src/server-memory-schema';
import { copyTextToClipboard } from '../clipboard';
import { assistantIconMarkup, createAssistantIcon } from '../assistant-icons';
import '../assistant-ui.css';
import { attachDrawerSwipeToClose } from '../drawer-swipe';
import { getLocale, onLocaleChange, t, translateDocument } from '../i18n';
import { confirmAction, notify } from '../ui-feedback';
import { getTerminalFillCommand, normalizeCodeLanguage } from './code-actions';
import { responseErrorMessage } from './response-errors';
import { agentSessionDraftKey } from './session-draft';
import {
  buildTerminalSelectionMessage,
  createTerminalSelectionContext,
  type TerminalSelectionContext,
} from './terminal-selection-context';

export type AgentExecutionMode = 'interactive' | 'auto';
type AgentPresentation = 'active' | 'background' | 'suspended';
const AUTO_CONFIRM_MS = 3000;
export const AGENT_MODE_STORAGE_KEY = 'cloudssh_agent_mode';

interface TerminalFillTarget {
  label: string;
  available: boolean;
}

// Configure marked once at module load: GFM enabled, custom renderer for theme-aware styling
let inlineLinkDepth = 0;

marked.use({
  gfm: true,
  renderer: {
    code({ text, lang }: Tokens.Code) {
      const language = normalizeCodeLanguage(lang);
      const safeLang = language
        ? `<span class="agent-md-lang">${escapeHtml(language)}</span>`
        : '<span class="agent-md-lang" aria-hidden="true"></span>';
      return `<div class="agent-md-code-block" data-code-language="${escapeHtml(language)}">
        <div class="agent-md-code-toolbar">
          ${safeLang}
          <div class="agent-md-code-meta"></div>
          <div class="agent-md-code-actions"></div>
        </div>
        <pre class="agent-md-pre"><code>${escapeHtml(text)}</code></pre>
      </div>`;
    },
    codespan({ text }: Tokens.Codespan) {
      return `<code class="agent-md-inline-code">${escapeHtml(text)}</code>`;
    },
    link({ href, title, tokens }: Tokens.Link) {
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      inlineLinkDepth++;
      try {
        return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer" class="agent-md-link">${this.parser.parseInline(tokens)}</a>`;
      } finally {
        inlineLinkDepth--;
      }
    },
    image({ href, title, text }: Tokens.Image) {
      const label = escapeHtml(text || title || href);
      if (inlineLinkDepth > 0) return label;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer" class="agent-md-link">${label}</a>`;
    },
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
  },
});

function escapeHtml(text: string): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface AgentReconnectCarryover {
  githubId?: number;
  serverId?: number;
  messages: AgentResumeContextMessage[];
  wasInterrupted: boolean;
  interruptedSteps: string[];
  partialResponse: string;
  wasVisible: boolean;
  unsentInput?: string;
  pendingTerminalSelection?: TerminalSelectionContext | null;
}

/** 30 分钟断点续接窗口（与服务端 CONSECUTIVE_TASK_WINDOW_MS 连续任务合并窗口严格对齐） */
const SESSION_DRAFT_TTL_MS = 30 * 60 * 1000;
const SECRET_MASK = '••••••••••••••••';

export class AgentPanel {
  private panelEl: HTMLElement | null = null;
  private messagesEl: HTMLElement | null = null;
  private contextEl: HTMLElement | null = null;
  private inputEl: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLElement | null = null;
  private cacheUsageBarEl: HTMLElement | null = null;
  private cacheUsageEl: HTMLElement | null = null;
  private cacheDetailsBtnEl: HTMLButtonElement | null = null;
  private cacheDetailsEl: HTMLElement | null = null;
  private cacheDetailsOpen = false;
  private cacheDetailsEvents: AbortController | null = null;
  private mainCacheUsage: AgentCacheUsage | null = null;
  private mainCacheRunId: number | null = null;
  // Opening belongs to the SSH tab. Only the foreground tab mounts its drawer in document.body.
  private opened = false;
  private presentation: AgentPresentation = 'active';
  private savedScrollTop = 0;
  private disposed = false;
  private beforeShowHandler: (() => void) | null = null;
  private isAgentRunning: boolean = false;
  private activeRequestId: string | null = null;
  private activeRunId: number | null = null;
  private earliestEditableTurn = 0;
  // Only beginTurn commits a history branch; run_start can still fail preflight.
  private pendingTurn: { accept: (index: number) => void; settle?: () => void; editing?: boolean } | null = null;
  private connection: 'online' | 'reconnecting' | 'syncing' | 'sync_failed' = 'online';
  private syncId: string | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private isStopping = false;
  private completedTextId = 0;
  private streamingTextId = 0;
  private endedRunId: number | null = null;
  private lastSubmittedText = '';
  private recoveredConfirmation: ReceivedAgentState['confirmation'] | null = null;
  private isWaitingConfirmation: boolean = false;
  private wsSend: ((data: string) => void) | null = null;
  private getTerminalFillTarget: (() => TerminalFillTarget) | null = null;
  private fillTerminalInput: ((command: string) => boolean) | null = null;
  private onLayoutChange?: () => void;
  private streamingEl: HTMLElement | null = null;
  private streamingNode: Text | null = null;
  private scrollFrame: number | null = null;
  private followMessages = true;
  private autoScrollTop: number | null = null;
  private thinkingProcessEl: HTMLElement | null = null;
  private thinkingStepsEl: HTMLElement | null = null;
  private thinkingCurrentEl: HTMLElement | null = null;
  private thinkingStatusEl: HTMLElement | null = null;
  private thinkingIsDone: boolean = false;
  private thinkingStepCount: number = 0;
  private thinkingLiveEl: HTMLElement | null = null;
  private thinkingAllSteps: Array<{ tool: string; label: string }> = [];
  private livePreviewCache: string[] = [];
  private localeCleanup: (() => void) | null = null;
  private pendingTerminalSelection: TerminalSelectionContext | null = null;
  private agentMode: AgentExecutionMode = 'interactive';
  private isInputComposing: boolean = false;
  private autoConfirmTimer: number | null = null;
  private autoConfirmInterval: number | null = null;
  private pendingConfirmation: {
    confirmationId: string;
    command: string;
    reason: string;
    element: HTMLElement;
    previousFocus: HTMLElement | null;
    auto: boolean;
    deadline: number;
  } | null = null;

  // Unified Server Memory state (Work Logs & Knowledge)
  private isMemoryDrawerOpen: boolean = false;
  private activeMemoryTab: 'workLog' | 'knowledge' = 'workLog';
  private unifiedMemory: UnifiedServerMemory = { workLogs: [], knowledge: [] };
  private memoryRequestId = 0;
  private isBatchMode: boolean = false;
  private selectedKnowledgeIds: Set<number> = new Set();
  private collapsedDateGroups: Set<string> = new Set(['older']);
  private memoryDrawerEl: HTMLElement | null = null;
  private memoryTabWorkLogBtn: HTMLElement | null = null;
  private memoryTabKnowledgeBtn: HTMLElement | null = null;
  private memoryContentEl: HTMLElement | null = null;
  private memoryCountEl: HTMLElement | null = null;
  private memoryAddBtn: HTMLElement | null = null;
  private memoryAddFormContainerEl: HTMLElement | null = null;
  private memoryBatchBtn: HTMLElement | null = null;
  private memoryBatchBarEl: HTMLElement | null = null;
  private memorySelectedCountEl: HTMLElement | null = null;
  private memoryBatchCancelBtn: HTMLButtonElement | null = null;
  private memoryBatchDeleteBtn: HTMLButtonElement | null = null;
  private revealedSecretIds: Set<number> = new Set();
  private hasConfirmedSession: boolean = false;
  private needsResumeContext: boolean = false;
  private pendingResumeInterrupted: boolean = false;
  private pendingResumeSteps: string[] = [];
  private pendingPartialResponse: string = '';
  private lastRunInterrupted: boolean = false;
  private sessionMessages: AgentResumeContextMessage[] = [];

  constructor(
    private parentEl: HTMLElement = document.body,
    private isLoggedIn: boolean = false,
    private serverId?: number,
    private readonly githubId?: number,
    private initialCarryover: AgentReconnectCarryover | null = null,
    private readonly localDevice: boolean = false
  ) {
    try {
      const savedMode = localStorage.getItem(AGENT_MODE_STORAGE_KEY);
      if (savedMode === 'auto' || savedMode === 'interactive') {
        this.agentMode = savedMode;
      }
    } catch {
      /* ignore storage access error */
    }
  }

  getAgentMode(): AgentExecutionMode {
    return this.agentMode;
  }

  setAgentMode(mode: AgentExecutionMode): void {
    if (this.agentMode === mode) return;
    this.agentMode = mode;
    try {
      localStorage.setItem(AGENT_MODE_STORAGE_KEY, mode);
    } catch {
      /* ignore */
    }
    this.updateModeUI();
    // Switching to manual during the grace period must also disarm the current approval.
    const pending = this.pendingConfirmation;
    if (mode === 'interactive' && pending?.auto) {
      this.resolvePendingConfirmation(false, false, pending.confirmationId, false);
      this.showConfirmDialog(pending.command, pending.reason, pending.confirmationId);
    }
  }

  private updateModeUI(): void {
    const control = this.panelEl?.querySelector<HTMLElement>('#agent-mode-control');
    if (!control) return;
    control.dataset.activeMode = this.agentMode;
    control.querySelectorAll<HTMLButtonElement>('.agent-mode-btn').forEach((btn) => {
      const isActive = btn.dataset.mode === this.agentMode;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
    });
  }

  private refreshModeTooltips(): void {
    const control = this.panelEl?.querySelector<HTMLElement>('#agent-mode-control');
    if (!control) return;
    const interactiveBtn = control.querySelector<HTMLButtonElement>('[data-mode="interactive"]');
    const autoBtn = control.querySelector<HTMLButtonElement>('[data-mode="auto"]');
    if (interactiveBtn) {
      interactiveBtn.title = t('agent.modeInteractiveTooltip');
      interactiveBtn.setAttribute('data-i18n-title', 'agent.modeInteractiveTooltip');
    }
    if (autoBtn) {
      autoBtn.title = t('agent.modeAutoTooltip');
      autoBtn.setAttribute('data-i18n-title', 'agent.modeAutoTooltip');
    }
  }

  setServerId(serverId?: number): void {
    const prevServerId = this.serverId;
    this.serverId = serverId;
    if (prevServerId !== serverId) {
      this.memoryRequestId++;
      this.revealedSecretIds.clear();
      this.unifiedMemory = { workLogs: [], knowledge: [] };
      this.closeAddKnowledgeForm();
      this.needsResumeContext = false;
      this.pendingResumeInterrupted = false;
      this.pendingResumeSteps = [];
      this.pendingPartialResponse = '';
      this.lastRunInterrupted = false;
      this.setConfirmedSession(false);
      this.loadSessionDraft();
    }
    this.exitBatchMode();
    if (prevServerId !== serverId) this.renderMemoryContent();
    if (this.isMemoryDrawerOpen) {
      void this.fetchServerMemory();
    } else if (this.isVisible && this.serverId) {
      void this.fetchServerMemory();
    }
  }

  setBeforeShowHandler(handler: () => void): void {
    this.beforeShowHandler = handler;
  }

  setLayoutChangeHandler(handler: () => void): void {
    this.onLayoutChange = handler;
  }

  setWebSocketSend(fn: (data: string) => void): void {
    this.wsSend = fn;
  }

  hasActiveTask(): boolean { return this.isAgentRunning || this.isWaitingConfirmation; }

  private collectInterruptedSnapshot(): { steps: string[]; partial: string } {
    const liveSteps = this.thinkingAllSteps
      .map((step) => step.label)
      .filter((label) => typeof label === 'string' && label.trim().length > 0)
      .slice(-12);
    const steps = liveSteps.length > 0 ? liveSteps : this.pendingResumeSteps.slice(-12);
    const partial = boundAgentUtf8((this.streamingNode?.data ?? '').trim() || this.pendingPartialResponse, 2048);
    return { steps, partial };
  }

  exportReconnectCarryover(): AgentReconnectCarryover {
    const wasInterrupted = this.hasActiveTask() || this.lastRunInterrupted || this.pendingResumeInterrupted;
    const snapshot = wasInterrupted ? this.collectInterruptedSnapshot() : { steps: [], partial: '' };
    return {
      githubId: this.githubId,
      serverId: this.serverId,
      messages: this.sessionMessages.slice(-20).map((m) => ({ ...m })),
      wasInterrupted,
      interruptedSteps: snapshot.steps,
      partialResponse: snapshot.partial,
      wasVisible: this.opened,
      unsentInput: this.inputEl?.value ?? '',
      pendingTerminalSelection: this.pendingTerminalSelection ? { ...this.pendingTerminalSelection } : null,
    };
  }

  private clearPendingTurn(): void {
    const turn = this.pendingTurn;
    this.pendingTurn = null;
    turn?.settle?.();
  }

  private setConfirmedSession(confirmed: boolean): void {
    this.hasConfirmedSession = confirmed;
    if (!confirmed) {
      this.clearPendingTurn();
      this.earliestEditableTurn = 0;
    }
    if (confirmed) {
      this.needsResumeContext = false;
      this.pendingResumeInterrupted = false;
      this.pendingResumeSteps = [];
      this.pendingPartialResponse = '';
      this.messagesEl
        ?.querySelectorAll<HTMLElement>('[data-restored-user="true"] .agent-user-edit-btn')
        .forEach((btn) => btn.remove());
    }
  }

  // Both LAN and direct cloud SSH tabs outlive their separate Agent socket.
  onLocalAgentDisconnect(unexpected: boolean): void {
    if (this.disposed) return;
    const interrupted = this.hasActiveTask();
    const history = this.exportReconnectCarryover();
    this.suspendConnection();
    this.connection = 'online';
    this.isAgentRunning = this.isStopping = this.isWaitingConfirmation = false;
    this.activeRequestId = this.activeRunId = null;
    this.setMainCacheUsage(null);
    this.setConfirmedSession(false);
    this.prepareResumeContext(history);
    // Preserve the rendered transcript and input; old turn indices do not exist on the new DO.
    this.messagesEl?.querySelectorAll<HTMLElement>('.agent-message.agent-user').forEach(el => {
      el.dataset.restoredUser = 'true';
    });
    if (interrupted) this.markLastActiveMessageAborted();
    if (unexpected || interrupted) this.showError(t('agent.localConnectionLost'));
    this.updateInputState();
  }

  suspendConnection(): void {
    if (this.disposed) return;
    this.clearStateSync();
    this.connection = 'reconnecting';
    this.resolvePendingConfirmation(false, false, undefined, false);
    this.recoveredConfirmation = null;
    this.clearAutoConfirmTimers();
    this.updateInputState();
  }

  resumeConnection(): void {
    if (this.disposed) return;
    this.clearAutoConfirmTimers();
    this.clearStateSync();
    this.connection = 'syncing';
    const syncId = crypto.randomUUID();
    this.syncId = syncId;
    this.syncTimer = setTimeout(() => {
      if (this.syncId !== syncId || this.disposed) return;
      this.clearStateSync();
      this.connection = 'sync_failed';
      this.updateInputState();
    }, 5000);
    this.updateInputState();
    this.wsSend?.(JSON.stringify({ type: 'agent_sync', syncId }));
  }

  private clearStateSync(): void {
    if (this.syncTimer !== null) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    this.syncId = null;
  }

  private applyAgentState(state: ReceivedAgentState): void {
    this.clearStateSync();
    this.connection = 'online';
    if (state.requestId !== this.activeRequestId) {
      this.clearPendingTurn();
      this.markLastActiveMessageAborted();
      this.streamingEl = null;
      this.streamingNode = null;
      this.removeThinkingProcess();
      this.completedTextId = 0;
      this.streamingTextId = 0;
      this.endedRunId = null;
    }
    this.activeRunId = state.runId;
    this.activeRequestId = state.requestId;
    const syncedCache = normalizeAgentCacheUsage(state.mainCache);
    if (syncedCache) {
      this.setMainCacheUsage(syncedCache, state.runId);
    } else if (state.mainCache !== undefined || state.runId === 0) {
      this.setMainCacheUsage(null);
    }
    this.isAgentRunning = state.phase !== 'idle';
    this.isStopping = state.phase === 'stopping';
    this.updateTurnBoundary(state);
    const rejectedEdit = state.phase === 'idle' && Boolean(this.pendingTurn?.editing);
    this.resolvePendingConfirmation(false, false, undefined, false);
    this.recoveredConfirmation = null;
    this.isWaitingConfirmation = false;

    const text = state.messageKey ? t(state.messageKey) : state.text;
    if (text && state.textId > this.completedTextId) {
      if (this.streamingEl && this.streamingTextId !== state.textId) this.convertStreamToThoughtStep();
      if (state.textComplete) {
        this.handleStreamEnd(text);
        this.completedTextId = state.textId;
      } else {
        if (this.streamingNode) this.streamingNode.data = '';
        this.handleStreamChunk(text);
        this.streamingTextId = state.textId;
      }
      if (state.textTruncated) notify(t('agent.recoveryTruncated'), { variant: 'warning' });
    }
    if (state.phase === 'executing') this.showExecuting(state.tool || 'execute_command', {});
    else if (state.phase === 'thinking' && state.textComplete) this.showThinking(state.iteration);
    else if (state.phase === 'idle') {
      if (this.endedRunId !== state.runId && state.errorCode) {
        this.showError(responseErrorMessage(state.errorCode, state.errorStatus));
      }
      this.clearPendingTurn();
      this.endedRunId = state.runId;
      if (this.streamingEl && state.outcome !== 'completed') this.markLastActiveMessageAborted();
      this.collapseThinkingProcess();
      if (!rejectedEdit) {
        this.lastRunInterrupted = state.outcome !== 'completed';
        if (state.runId > 0) this.saveSessionDraft(this.lastRunInterrupted);
      }
    }
    if (state.phase !== 'idle') {
      this.lastRunInterrupted = true;
    }
    if (state.phase === 'waiting_confirmation' && state.confirmation) {
      this.recoveredConfirmation = state.confirmation;
      this.isWaitingConfirmation = true;
      this.showRecoveredConfirmation();
    }
    this.updateInputState();
  }

  private showRecoveredConfirmation(): void {
    if (!this.recoveredConfirmation || !this.isVisible || this.connection !== 'online' ||
      document.getElementById('terminal-section')?.classList.contains('hidden')) return;
    const pending = this.recoveredConfirmation;
    this.recoveredConfirmation = null;
    this.showConfirmDialog(pending.command, pending.reason, pending.confirmationId, true);
  }

  setTerminalFillHandler(
    getTarget: () => TerminalFillTarget,
    fillInput: (command: string) => boolean
  ): void {
    this.getTerminalFillTarget = getTarget;
    this.fillTerminalInput = fillInput;
  }

  render(): void {
    if (this.panelEl || this.disposed) return;

    this.panelEl = document.createElement('div');
    this.panelEl.id = 'agent-panel';
    this.panelEl.className =
      'assistant-shell fixed top-0 right-0 h-full z-[85] flex flex-col transition-transform duration-300 ease-in-out shadow-2xl';
    this.panelEl.style.transform = 'translateX(100%)';
    this.panelEl.style.display = 'none';

    this.panelEl.innerHTML = `
      <div class="assistant-panel-surface flex flex-col w-full h-full border-l border-[var(--border)] text-on-surface overflow-hidden relative">
        <div class="app-modal__header app-modal__header--bar assistant-panel-header agent-panel-header">
          <div class="flex items-center gap-2 min-w-0">
            <span class="assistant-panel-icon">${assistantIconMarkup('agent')}</span>
            <span class="app-modal__title assistant-panel-title agent-panel-title truncate" data-i18n="agent.title">AI Agent 助手</span>
          </div>
          <div class="flex items-center gap-1.5">
            <div id="agent-mode-control" class="agent-mode-segmented" role="radiogroup" aria-label="Agent execution mode" data-active-mode="${this.agentMode}">
              <button type="button" class="agent-mode-btn ${this.agentMode === 'interactive' ? 'is-active' : ''}" data-mode="interactive" data-i18n-title="agent.modeInteractiveTooltip" title="${t('agent.modeInteractiveTooltip')}" role="radio" aria-checked="${this.agentMode === 'interactive'}">
                <span class="material-symbols-outlined">shield</span>
                <span class="agent-mode-btn-text" data-i18n="agent.modeInteractiveShort">${t('agent.modeInteractiveShort')}</span>
              </button>
              <button type="button" class="agent-mode-btn ${this.agentMode === 'auto' ? 'is-active' : ''}" data-mode="auto" data-i18n-title="agent.modeAutoTooltip" title="${t('agent.modeAutoTooltip')}" role="radio" aria-checked="${this.agentMode === 'auto'}">
                <span class="material-symbols-outlined">bolt</span>
                <span class="agent-mode-btn-text" data-i18n="agent.modeAutoShort">${t('agent.modeAutoShort')}</span>
              </button>
            </div>
            <button id="agent-new-chat-btn" class="agent-header-btn assistant-icon-action" data-i18n-title="agent.newChat" title="${t('agent.newChat')}" aria-label="${t('agent.newChat')}">
              <span class="material-symbols-outlined" aria-hidden="true">add</span>
            </button>
            <button id="agent-memory-btn" class="agent-header-btn assistant-icon-action${this.localDevice ? ' hidden' : ''}"${this.localDevice ? ' hidden' : ''} data-i18n-title="agent.memoryTitle" title="工作备忘与记忆" aria-label="工作备忘与记忆">
              <span class="material-symbols-outlined" aria-hidden="true">history_edu</span>
            </button>
            <button id="agent-close-btn" class="agent-header-btn assistant-icon-action agent-close-button" data-i18n-title="agent.backToTerminal" data-i18n-aria-label="agent.backToTerminal" title="返回终端" aria-label="返回终端">
              <span class="agent-mobile-back material-symbols-outlined" aria-hidden="true">arrow_back</span>
              <span class="agent-mobile-back agent-back-label" data-i18n="agent.backToTerminal">返回终端</span>
              <span class="agent-desktop-close material-symbols-outlined" aria-hidden="true">close</span>
            </button>
          </div>
        </div>
        <div id="agent-connection-status" class="hidden px-3 py-2 text-xs border-b border-[var(--border)] shrink-0" role="status" aria-live="polite">
          <span data-agent-connection-message></span>
          <div class="flex gap-2 mt-2">
            <button type="button" data-agent-retry class="cyber-button px-2 py-1" data-i18n="agent.retrySync"></button>
            <button type="button" data-agent-force-stop class="cyber-button px-2 py-1" data-i18n="agent.stopCurrentTask"></button>
          </div>
        </div>
        <div id="agent-memory-drawer" class="agent-memory-drawer hidden flex flex-col bg-[var(--bg)] absolute inset-x-0 top-12 bottom-0 z-20 overflow-hidden">
          <div class="flex items-center justify-between px-3 py-2 border-b border-[var(--border)] bg-[var(--bg-elevated)] shrink-0">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="material-symbols-outlined text-[var(--accent-secondary)]" style="font-size: 16px;">history_edu</span>
              <span class="text-xs font-bold text-primary truncate" data-i18n="agent.memoryHeader">工作备忘与记忆</span>
              <span id="agent-memory-count" class="text-[11px] text-muted font-code shrink-0"></span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button id="agent-memory-batch-btn" type="button" class="hidden text-[11px] px-2 py-0.5 rounded border border-outline-variant/60 text-muted hover:text-primary hover:bg-[var(--bg-hover)] transition-colors flex items-center gap-1 cursor-pointer">
                <span class="material-symbols-outlined text-[13px]">checklist</span>
                <span id="agent-memory-batch-btn-text" data-i18n="agent.batchManage">批量管理</span>
              </button>
              <button id="agent-memory-add-btn" type="button" class="hidden text-[11px] px-2 py-0.5 rounded border border-[var(--accent)] text-[var(--accent)] hover:bg-[var(--accent)]/10 transition-colors flex items-center gap-1 cursor-pointer">
                <span class="material-symbols-outlined text-[13px]">add</span>
                <span data-i18n="agent.addKnowledge">添加备忘</span>
              </button>
              <button id="agent-memory-close-btn" type="button" class="panel-close-btn" data-i18n-title="agent.close" title="关闭">
                <span class="material-symbols-outlined">close</span>
              </button>
            </div>
          </div>
          <div class="flex border-b border-[var(--border)] bg-[var(--bg-elevated)]/50 shrink-0 text-xs">
            <button id="agent-tab-work-log" type="button" class="flex-1 py-1.5 text-center font-medium border-b-2 border-[var(--accent)] text-[var(--accent)] transition-colors cursor-pointer" data-i18n="agent.tabWorkLog">工作历程</button>
            <button id="agent-tab-knowledge" type="button" class="flex-1 py-1.5 text-center font-medium border-b-2 border-transparent text-muted hover:text-primary transition-colors cursor-pointer" data-i18n="agent.tabKnowledge">知识与凭据</button>
          </div>
          <div id="agent-memory-add-form" class="hidden p-3 border-b border-[var(--border)] bg-[var(--bg-elevated)] shrink-0"></div>
          <div id="agent-memory-content" class="flex-1 overflow-y-auto p-3 space-y-2 custom-scrollbar text-[12px]"></div>
          <div id="agent-memory-batch-bar" class="hidden flex items-center justify-between px-3 py-1.5 bg-[var(--bg-elevated)] border-t border-[var(--border)] text-xs shrink-0">
            <div class="flex items-center gap-2">
              <span id="agent-memory-selected-count" class="text-primary font-medium text-[11px]">已选择 0 项</span>
            </div>
            <div class="flex items-center gap-1.5">
              <button id="agent-memory-batch-cancel" type="button" class="px-2 py-0.5 rounded text-muted hover:text-primary hover:bg-[var(--bg-hover)] cursor-pointer text-[11px]" data-i18n="agent.batchCancel">退出管理</button>
              <button id="agent-memory-batch-delete" type="button" class="px-2.5 py-0.5 rounded bg-error/15 text-error hover:bg-error/25 disabled:opacity-40 disabled:cursor-not-allowed transition-colors font-medium flex items-center gap-1 cursor-pointer text-[11px]" disabled>
                <span class="material-symbols-outlined text-[13px]">delete</span>
                <span data-i18n="agent.batchDelete">批量删除</span>
              </button>
            </div>
          </div>
        </div>
        <div id="agent-messages" class="flex-1 overflow-y-auto px-4 py-3 space-y-3 custom-scrollbar text-[13px]"></div>
        <div class="assistant-panel-footer agent-panel-composer">
          <div id="agent-quick-chips" class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-2 select-none">
            <button type="button" class="agent-quick-chip shrink-0 text-[11px] px-2 py-0.5 rounded border border-outline-variant/60 hover:border-[var(--accent)] text-muted hover:text-primary transition-colors cursor-pointer flex items-center gap-1 bg-[var(--bg)]" data-prompt-key="promptError">
              <span class="material-symbols-outlined text-[13px] text-error">error_outline</span>
              <span data-i18n="agent.chipError">分析报错</span>
            </button>
            <button type="button" class="agent-quick-chip shrink-0 text-[11px] px-2 py-0.5 rounded border border-outline-variant/60 hover:border-[var(--accent)] text-muted hover:text-primary transition-colors cursor-pointer flex items-center gap-1 bg-[var(--bg)]" data-prompt-key="promptSystem">
              <span class="material-symbols-outlined text-[13px] text-primary">monitoring</span>
              <span data-i18n="agent.chipSystem">系统负载</span>
            </button>
            <button type="button" class="agent-quick-chip shrink-0 text-[11px] px-2 py-0.5 rounded border border-outline-variant/60 hover:border-[var(--accent)] text-muted hover:text-primary transition-colors cursor-pointer flex items-center gap-1 bg-[var(--bg)]" data-prompt-key="promptNetwork">
              <span class="material-symbols-outlined text-[13px] text-secondary">lan</span>
              <span data-i18n="agent.chipNetwork">端口网络</span>
            </button>
            <button type="button" class="agent-quick-chip shrink-0 text-[11px] px-2 py-0.5 rounded border border-outline-variant/60 hover:border-[var(--accent)] text-muted hover:text-primary transition-colors cursor-pointer flex items-center gap-1 bg-[var(--bg)]" data-prompt-key="promptDocker">
              <span class="material-symbols-outlined text-[13px]">deployed_code</span>
              <span data-i18n="agent.chipDocker">Docker 状态</span>
            </button>
          </div>
          <div id="agent-context" class="agent-context-container hidden"></div>
          <div class="flex gap-2.5 items-end">
            <textarea id="agent-input" data-i18n-placeholder="agent.placeholder" placeholder="描述你希望 Agent 完成的任务…"
              rows="1"
              class="terminal-input assistant-field flex-1 resize-none overflow-y-auto"
              style="max-height: 140px;"
              autocomplete="off"></textarea>
            <button id="agent-send-btn" class="agent-send-btn assistant-accent-control shrink-0" data-i18n-title="agent.send" title="发送">
              <span class="material-symbols-outlined" style="font-size:20px;">arrow_upward</span>
            </button>
          </div>
          <div id="agent-cache-bar" class="agent-cache-bar">
            <div id="agent-cache-usage" class="agent-cache-usage agent-cache-usage--idle" role="status" aria-atomic="true"></div>
            <button id="agent-cache-details-btn" type="button" class="agent-cache-details-btn"
              aria-expanded="false" aria-controls="agent-cache-details"
              data-i18n-title="agent.cacheDetailsToggle" data-i18n-aria-label="agent.cacheDetailsToggle"
              title="查看缓存用量明细" aria-label="查看缓存用量明细" hidden>
              <span class="material-symbols-outlined" aria-hidden="true">info</span>
            </button>
            <div id="agent-cache-details" class="agent-cache-details" role="region" hidden></div>
          </div>
        </div>
      </div>
    `;
    translateDocument(this.panelEl);
    this.localeCleanup = onLocaleChange(() => {
      if (this.panelEl && !this.panelEl.isConnected) translateDocument(this.panelEl);
      this.updateInputState();
      this.renderMainCacheUsage();
      this.renderTerminalSelectionContext();
      this.refreshCodeBlockActions();
      this.refreshResponseActions();
      this.refreshModeTooltips();
      this.refreshSessionNotices();
      if (this.isMemoryDrawerOpen) {
        this.renderMemoryContent();
      }
    });

    if (this.presentation === 'active') this.parentEl.appendChild(this.panelEl);
    attachDrawerSwipeToClose(this.panelEl, {
      headerSelector: '.agent-panel-header',
      onClose: () => this.hide(),
    });
    this.messagesEl = this.panelEl.querySelector('#agent-messages');
    this.messagesEl?.addEventListener('scroll', () => {
      const messages = this.messagesEl;
      if (!messages?.clientHeight) return;
      if (this.autoScrollTop !== null && Math.abs(messages.scrollTop - this.autoScrollTop) <= 1) {
        return;
      }
      this.autoScrollTop = null;
      this.followMessages = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 48;
    }, { passive: true });
    this.contextEl = this.panelEl.querySelector('#agent-context');
    this.inputEl = this.panelEl.querySelector('#agent-input') as HTMLTextAreaElement;
    this.sendBtn = this.panelEl.querySelector('#agent-send-btn');
    this.cacheUsageBarEl = this.panelEl.querySelector('#agent-cache-bar');
    this.cacheUsageEl = this.panelEl.querySelector('#agent-cache-usage');
    this.cacheDetailsBtnEl = this.panelEl.querySelector('#agent-cache-details-btn');
    this.cacheDetailsEl = this.panelEl.querySelector('#agent-cache-details');
    this.cacheDetailsEvents = new AbortController();
    const cacheSignal = this.cacheDetailsEvents.signal;
    this.cacheDetailsBtnEl?.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!this.mainCacheUsage) return;
      this.setCacheDetailsOpen(!this.cacheDetailsOpen);
    }, { signal: cacheSignal });
    document.addEventListener('click', (event) => {
      if (!this.cacheDetailsOpen || !this.cacheUsageBarEl) return;
      if (!this.cacheUsageBarEl.contains(event.target as Node)) this.setCacheDetailsOpen(false);
    }, { signal: cacheSignal });
    document.addEventListener('keydown', (event) => {
      if (this.cacheDetailsOpen && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.setCacheDetailsOpen(false);
        this.cacheDetailsBtnEl?.focus();
      }
    }, { capture: true, signal: cacheSignal });
    this.renderMainCacheUsage();
    this.memoryDrawerEl = this.panelEl.querySelector('#agent-memory-drawer');
    this.memoryTabWorkLogBtn = this.panelEl.querySelector('#agent-tab-work-log');
    this.memoryTabKnowledgeBtn = this.panelEl.querySelector('#agent-tab-knowledge');
    this.memoryContentEl = this.panelEl.querySelector('#agent-memory-content');
    this.memoryCountEl = this.panelEl.querySelector('#agent-memory-count');
    this.memoryAddBtn = this.panelEl.querySelector('#agent-memory-add-btn');
    this.memoryAddFormContainerEl = this.panelEl.querySelector('#agent-memory-add-form');
    this.memoryBatchBtn = this.panelEl.querySelector('#agent-memory-batch-btn');
    this.memoryBatchBarEl = this.panelEl.querySelector('#agent-memory-batch-bar');
    this.memorySelectedCountEl = this.panelEl.querySelector('#agent-memory-selected-count');
    this.memoryBatchCancelBtn = this.panelEl.querySelector('#agent-memory-batch-cancel');
    this.memoryBatchDeleteBtn = this.panelEl.querySelector('#agent-memory-batch-delete');
    this.bindEvents();
    this.updateInputState();
    const carryover = this.consumeValidCarryover();
    if (carryover) {
      this.restoreFromCarryover(carryover);
    } else if (this.serverId) {
      this.loadSessionDraft();
    }
  }

  private bindEvents(): void {
    this.panelEl?.querySelectorAll<HTMLButtonElement>('.agent-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode as AgentExecutionMode;
        if (mode === 'interactive' || mode === 'auto') {
          this.setAgentMode(mode);
        }
      });
    });
    this.panelEl?.querySelector('[data-agent-retry]')?.addEventListener('click', () => this.resumeConnection());
    this.panelEl?.querySelector('[data-agent-force-stop]')?.addEventListener('click', () => this.handleStop());
    this.panelEl?.querySelector('#agent-close-btn')?.addEventListener('click', () => this.hide());
    this.panelEl?.querySelector('#agent-new-chat-btn')?.addEventListener('click', () => void this.handleNewChat());
    this.panelEl?.querySelector('#agent-memory-btn')?.addEventListener('click', () => this.toggleMemoryDrawer());
    this.panelEl?.querySelector('#agent-memory-close-btn')?.addEventListener('click', () => this.closeMemoryDrawer());
    this.memoryTabWorkLogBtn?.addEventListener('click', () => this.switchMemoryTab('workLog'));
    this.memoryTabKnowledgeBtn?.addEventListener('click', () => this.switchMemoryTab('knowledge'));
    this.memoryAddBtn?.addEventListener('click', () => this.toggleAddKnowledgeForm());
    this.memoryBatchBtn?.addEventListener('click', () => this.toggleBatchMode());
    this.memoryBatchCancelBtn?.addEventListener('click', () => this.exitBatchMode());
    this.memoryBatchDeleteBtn?.addEventListener('click', () => void this.handleBatchDelete());

    this.panelEl?.querySelectorAll('.agent-quick-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = (btn as HTMLElement).dataset.promptKey;
        if (!key || !this.inputEl) return;
        const promptText = t(`agent.${key}` as any);
        this.inputEl.value = promptText;
        this.inputEl.focus();
        this.inputEl.style.height = 'auto';
        this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 140)}px`;
        this.updateInputState();
      });
    });

    this.sendBtn?.addEventListener('click', () => {
      if (this.isAgentRunning) {
        this.handleStop();
      } else {
        this.handleSend();
      }
    });

    this.inputEl?.addEventListener('compositionstart', () => {
      this.isInputComposing = true;
    });
    this.inputEl?.addEventListener('compositionend', () => {
      this.isInputComposing = false;
    });
    this.inputEl?.addEventListener('blur', () => {
      this.isInputComposing = false;
    });

    this.inputEl?.addEventListener('keydown', (e) => {
      // Safari can report isComposing=false on the IME confirmation Enter.
      if (e.isComposing || this.isInputComposing || e.keyCode === 229) {
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.handleSend();
      }
    });

    this.panelEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (this.cacheDetailsOpen) {
          this.setCacheDetailsOpen(false);
          this.cacheDetailsBtnEl?.focus();
          return;
        }
        if (this.isMemoryDrawerOpen) {
          this.closeMemoryDrawer();
          return;
        }
        this.hide();
      }
    });

    this.inputEl?.addEventListener('input', () => {
      const el = this.inputEl!;
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 140) + 'px';
      this.updateInputState();
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  private get isVisible(): boolean {
    return this.opened && this.presentation === 'active';
  }

  /** A tab switch is not a dismissal. Keep the same messages, inputs and confirmation owner. */
  setPresentation(next: AgentPresentation): void {
    if (this.disposed || this.presentation === next) return;
    const previous = this.presentation;
    this.presentation = next;
    // Leaving the terminal for the server picker pauses Auto; switching SSH tabs never does.
    if (next === 'suspended') this.clearAutoConfirmTimers();
    else if (previous === 'suspended') this.startAutoConfirm();

    const panel = this.panelEl;
    if (!panel) return;
    if (previous === 'active') {
      this.setCacheDetailsOpen(false);
      if (this.opened && this.messagesEl) this.savedScrollTop = this.messagesEl.scrollTop;
      if (this.pendingConfirmation) this.pendingConfirmation.previousFocus = null;
      panel.remove();
      document.body.classList.remove('agent-panel-open');
    }
    if (next !== 'active') return;

    // Only one set of drawer IDs, focus targets and ARIA references may be live at a time.
    panel.style.display = this.opened ? 'flex' : 'none';
    panel.classList.toggle('agent-panel--resume', this.opened);
    this.messagesEl?.querySelectorAll('.agent-message--enter').forEach((message) => {
      message.classList.remove('agent-message--enter');
    });
    this.parentEl.appendChild(panel);
    document.body.classList.toggle('agent-panel-open', this.opened);
    if (!this.opened) return;
    if (this.messagesEl && !this.followMessages) this.messagesEl.scrollTop = this.savedScrollTop;
    this.scrollToBottom();
    if (this.pendingConfirmation) {
      this.focusConfirmation();
      this.updateAutoCountdown(true);
    } else {
      this.showRecoveredConfirmation();
    }
  }

  toggle(): void {
    this.opened ? this.hide() : this.show();
  }

  show(): void {
    if (!this.isLoggedIn) return;
    if (this.presentation === 'active') this.beforeShowHandler?.();
    this.render();
    if (!this.panelEl) return;
    this.opened = true;
    if (!this.isVisible) {
      this.panelEl.style.transform = 'translateX(0)';
      return;
    }
    this.panelEl.classList.remove('agent-panel--resume');
    this.panelEl.style.display = 'flex';
    this.showRecoveredConfirmation();
    // 强制触发 reflow 确保 CSS 平滑滑入过渡生效
    void this.panelEl.offsetWidth;
    this.panelEl.style.transform = 'translateX(0)';
    document.body.classList.add('agent-panel-open');
    this.inputEl?.focus();
    if (this.serverId) void this.fetchServerMemory();
    this.scrollToBottom();
    requestAnimationFrame(() => this.onLayoutChange?.());
  }

  hide(): void {
    this.rejectPendingConfirmation(false);
    this.opened = false;
    if (this.presentation !== 'active') return;
    if (this.panelEl) {
      this.panelEl.style.transform = 'translateX(100%)';
      const handleTransitionEnd = () => {
        if (!this.isVisible && this.panelEl) {
          this.panelEl.style.display = 'none';
        }
        this.panelEl?.removeEventListener('transitionend', handleTransitionEnd);
      };
      this.panelEl.addEventListener('transitionend', handleTransitionEnd, { once: true });
      setTimeout(() => {
        if (!this.isVisible && this.panelEl) {
          this.panelEl.style.display = 'none';
        }
      }, 320);
    }
    document.body.classList.remove('agent-panel-open');
    requestAnimationFrame(() => this.onLayoutChange?.());
  }

  /** 离开当前会话上下文时，安全地拒绝仍在等待的危险操作。 */
  rejectPendingConfirmation(restoreFocus = true): void {
    this.clearAutoConfirmTimers();
    this.resolvePendingConfirmation(false, restoreFocus);
  }

  /**
   * 将终端选区作为待发送上下文附加到输入区。每个面板只保留最新一条选区快照。
   */
  attachTerminalSelection(content: string, sourceLabel: string): boolean {
    const context = createTerminalSelectionContext(content, sourceLabel);
    if (!context) return false;

    this.pendingTerminalSelection = context;
    this.renderTerminalSelectionContext();
    this.show();
    this.inputEl?.focus();
    return true;
  }

  clearTerminalSelectionContext(): void {
    this.pendingTerminalSelection = null;
    this.renderTerminalSelectionContext();
  }

  private canEditTurn(el: HTMLElement): boolean {
    if (el.dataset.restoredUser === 'true') return !this.hasConfirmedSession;
    const index = Number(el.dataset.userIndex);
    return Number.isSafeInteger(index) && index >= this.earliestEditableTurn;
  }

  private updateTurnBoundary(frame: { userIndex?: number; earliestEditableTurn?: number }): void {
    const { userIndex, earliestEditableTurn } = frame;
    if (typeof userIndex === 'number' && Number.isSafeInteger(userIndex) && userIndex >= 0) {
      const turn = this.pendingTurn;
      this.pendingTurn = null;
      this.setConfirmedSession(true);
      turn?.accept(userIndex);
    }
    if (typeof earliestEditableTurn !== 'number' || !Number.isSafeInteger(earliestEditableTurn) ||
      earliestEditableTurn <= this.earliestEditableTurn) return;
    this.earliestEditableTurn = earliestEditableTurn;
    this.messagesEl?.querySelectorAll<HTMLElement>('.agent-message.agent-user').forEach(el => {
      if (this.canEditTurn(el)) return;
      el.querySelector('.agent-user-edit-btn')?.remove();
      const save = el.querySelector<HTMLButtonElement>('.agent-user-edit-save');
      if (save) save.disabled = true;
    });
  }

  handleAgentFrame(msg: any): void {
    if (this.disposed) return;
    if (msg.subType === 'state') {
      if (this.syncId && msg.syncId === this.syncId && isAgentSessionState(msg.state)) {
        this.applyAgentState(msg.state);
      }
      return;
    }
    if (this.connection === 'reconnecting') return;
    if (msg.subType === 'error' && msg.code === 'agent_busy') {
      if (this.inputEl && !this.inputEl.value) this.inputEl.value = this.lastSubmittedText;
      notify(t('agent.busySync'), { variant: 'warning' });
      this.resumeConnection();
      return;
    }
    // Correlation is local UI state, never an authentication credential.
    if (msg.requestId && msg.requestId !== this.activeRequestId) return;
    if (msg.requestId && !this.isAgentRunning &&
      ['run_start', 'thinking', 'executing', 'stream_chunk', 'stream_end', 'context_status'].includes(msg.subType)) return;
    switch (msg.subType) {
      case 'run_start':
        if (typeof msg.runId === 'number' && msg.runId !== this.activeRunId) {
          this.activeRunId = msg.runId;
        }
        this.isAgentRunning = true;
        this.updateInputState();
        break;
      case 'cache_usage': {
        if (this.connection !== 'online' || !this.isAgentRunning || !this.activeRequestId ||
          this.activeRunId === null || msg.requestId !== this.activeRequestId || msg.runId !== this.activeRunId) break;
        const usage = normalizeAgentCacheUsage(msg.mainCache);
        if (usage && (
          !this.mainCacheUsage ||
          this.mainCacheRunId !== msg.runId ||
          agentCacheCallCount(usage) > agentCacheCallCount(this.mainCacheUsage)
        )) {
          this.setMainCacheUsage(usage, msg.runId);
        }
        break;
      }
      case 'run_end': {
        this.updateTurnBoundary(msg);
        const rejectedEdit = this.pendingTurn?.editing;
        this.clearPendingTurn();
        this.endedRunId = typeof msg.runId === 'number' ? msg.runId : this.activeRunId;
        this.isStopping = false;
        this.isAgentRunning = false;
        this.resolvePendingConfirmation(false, false, undefined, false);
        this.recoveredConfirmation = null;
        this.isWaitingConfirmation = false;
        if (this.streamingEl) this.markLastActiveMessageAborted();
        this.collapseThinkingProcess();
        if (!rejectedEdit) {
          this.lastRunInterrupted = msg.outcome !== 'completed';
          this.saveSessionDraft(this.lastRunInterrupted);
        }
        this.updateInputState();
        break;
      }
      case 'thinking':
        this.showThinking(msg.iteration);
        break;
      case 'executing':
        this.showExecuting(msg.tool, msg.args);
        break;
      case 'stream_chunk':
        if (typeof msg.textId === 'number') this.streamingTextId = msg.textId;
        this.handleStreamChunk(msg.content);
        break;
      case 'stream_end':
        this.handleStreamEnd(msg.content);
        if (typeof msg.textId === 'number') this.completedTextId = msg.textId;
        break;
      case 'response':
        this.addAgentResponse(msg.messageKey ? t(msg.messageKey) : msg.content);
        if (typeof msg.textId === 'number') this.completedTextId = msg.textId;
        break;
      case 'confirm_required':
        this.showConfirmDialog(msg.command, msg.reason, msg.confirmationId);
        break;
      case 'confirm_closed':
        if (this.recoveredConfirmation?.confirmationId === msg.confirmationId) {
          this.recoveredConfirmation = null;
          this.isWaitingConfirmation = false;
          this.updateInputState();
        }
        if (this.pendingConfirmation?.confirmationId === msg.confirmationId) {
          this.resolvePendingConfirmation(false, false, msg.confirmationId, false);
        }
        break;
      case 'error':
        this.showError(msg.code ? responseErrorMessage(msg.code, msg.status, msg.diagnostics) : msg.message);
        // Pre-run SSH/auth errors have no run_end; protocol errors do.
        if (msg.runId == null) {
          this.clearPendingTurn();
          this.isAgentRunning = false;
          this.updateInputState();
        }
        break;
      case 'reset_done':
        if (this.isAgentRunning) break;
        this.activeRequestId = null;
        this.setMainCacheUsage(null);
        this.isAgentRunning = false;
        this.updateInputState();
        break;
      case 'context_status':
        this.updateTurnBoundary(msg);
        if (msg.compacted && msg.checkpointSource === 'local') {
          notify(t('agent.contextLocalFallback'), { variant: 'warning' });
        } else if (msg.compacting === true) {
          notify(t('agent.contextCompacting'), { variant: 'info' });
        }
        break;
      case 'memory_status':
        notify(t('agent.memoryFailure'), { variant: 'warning' });
        break;
      case 'memory_updated':
        // Cache invalidation is not task completion: a late log write must preserve interrupted drafts.
        if (this.serverId) {
          void this.fetchServerMemory();
        }
        break;
    }
  }

  private handleSend(): void {
    if (this.isMemoryDrawerOpen) {
      this.closeMemoryDrawer();
    }
    const text = this.inputEl?.value || '';
    const selection = this.pendingTerminalSelection;
    if (!this.sendMessage(text, selection)) return;

    this.inputEl!.value = '';
    this.inputEl!.style.height = 'auto';
    if (selection) this.clearTerminalSelectionContext();
    this.updateInputState();
  }

  /** 提交用户消息；返回 false 表示 Agent 当前不可接收新请求。 */
  sendMessage(text: string, terminalSelection: TerminalSelectionContext | null = null): boolean {
    const message = text.trim();
    if (!message || this.disposed || this.connection !== 'online' || this.isStopping) return false;
    if (this.isWaitingConfirmation || this.pendingTurn?.editing) return false;

    this.lastSubmittedText = message;
    this.activeRequestId = crypto.randomUUID();
    this.activeRunId = null;
    this.completedTextId = 0;
    this.streamingTextId = 0;
    this.endedRunId = null;
    const isSupersede = this.isAgentRunning;
    if (isSupersede) {
      this.markLastActiveMessageAborted();
      this.wsSend?.(JSON.stringify({ type: 'agent_stop' }));
    }

    const outboundMessage = terminalSelection
      ? buildTerminalSelectionMessage(message, terminalSelection)
      : message;
    const resumeContext = this.buildResumeContextPayload();
    this.lastRunInterrupted = true;

    // Reset streaming + thinking process state
    this.streamingEl = null;
    this.streamingNode = null;
    this.removeThinkingProcess();
    this.thinkingStepCount = 0;
    this.livePreviewCache = [];

    this.addUserMessage(message, !!terminalSelection);
    this.isAgentRunning = true;
    this.updateInputState();

    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const payload = {
      type: 'agent_start',
      message: outboundMessage,
      requestId: this.activeRequestId,
      locale: getLocale(),
      timezone,
      supersede: isSupersede ? true : undefined,
      ...(resumeContext ? { resumeContext } : {}),
    };
    this.wsSend?.(JSON.stringify(payload));
    return true;
  }

  private setCacheDetailsOpen(open: boolean): void {
    this.cacheDetailsOpen = open && this.mainCacheUsage !== null;
    if (this.cacheDetailsEl) this.cacheDetailsEl.hidden = !this.cacheDetailsOpen;
    this.cacheDetailsBtnEl?.setAttribute('aria-expanded', String(this.cacheDetailsOpen));
  }

  private setMainCacheUsage(usage: AgentCacheUsage | null, runId: number | null = null): void {
    this.mainCacheUsage = usage;
    this.mainCacheRunId = usage ? runId : null;
    if (!usage) this.cacheDetailsOpen = false;
    this.renderMainCacheUsage();
  }

  private renderMainCacheUsage(): void {
    const el = this.cacheUsageEl;
    if (!el) return;
    const usage = this.mainCacheUsage;
    const hasUsage = usage !== null;
    if (this.cacheUsageBarEl) this.cacheUsageBarEl.hidden = false;
    el.hidden = false;
    el.classList.toggle('agent-cache-usage--idle', !hasUsage);
    if (this.cacheDetailsBtnEl) {
      this.cacheDetailsBtnEl.hidden = !hasUsage;
      this.cacheDetailsBtnEl.setAttribute('aria-expanded', String(hasUsage && this.cacheDetailsOpen));
    }
    let label = '';
    const locale = getLocale();
    const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
    const tokenFormatter = new Intl.NumberFormat(locale);
    const formatRatio = (cached: number, input: number): string => {
      const ratio = cached / input;
      return ratio > 0 && ratio < 0.001 ? `<${percent.format(0.001)}` : percent.format(ratio);
    };
    if (!usage) {
      label = t('agent.cacheIdle');
      el.removeAttribute('title');
      if (this.cacheDetailsEl) {
        this.cacheDetailsEl.hidden = true;
        this.cacheDetailsEl.replaceChildren();
      }
    } else if (usage.cachedTokens === null || usage.reportedInputTokens === 0) {
      label = t(usage.cachedTokens === null ? 'agent.cacheUnreported' : 'agent.cacheNoInput');
      el.removeAttribute('title');
    } else {
      const rate = formatRatio(usage.cachedTokens, usage.reportedInputTokens);
      const total = agentCacheCallCount(usage);
      const reported = total - usage.unreportedCalls;
      label = reported === total ? t('agent.cacheRate', { rate })
        : t('agent.cacheRatePartial', { rate, reported, total });
      el.title = t('agent.cacheDetails', {
        cached: tokenFormatter.format(usage.cachedTokens), input: tokenFormatter.format(usage.reportedInputTokens),
        reported, total,
      });
    }
    if (el.textContent !== label) el.textContent = label;
    if (usage && this.cacheDetailsEl) {
      this.renderCacheDetails(usage, tokenFormatter, formatRatio);
      this.cacheDetailsEl.hidden = !this.cacheDetailsOpen;
    }
  }

  private renderCacheDetails(
    usage: AgentCacheUsage,
    tokenFormatter: Intl.NumberFormat,
    formatRatio: (cached: number, input: number) => string,
  ): void {
    const details = this.cacheDetailsEl;
    if (!details) return;
    const total = agentCacheCallCount(usage);
    const reported = total - usage.unreportedCalls;
    const notReported = t('agent.cacheNotReportedShort');

    const row = (name: string, value: string, emphasize = false): HTMLDivElement => {
      const line = document.createElement('div');
      line.className = emphasize ? 'agent-cache-details-row agent-cache-details-row--strong' : 'agent-cache-details-row';
      const keyEl = document.createElement('span');
      keyEl.className = 'agent-cache-details-label';
      keyEl.textContent = name;
      const valEl = document.createElement('span');
      valEl.className = 'agent-cache-details-value';
      valEl.textContent = value;
      line.append(keyEl, valEl);
      return line;
    };
    const divider = (): HTMLDivElement => {
      const hr = document.createElement('div');
      hr.className = 'agent-cache-details-divider';
      return hr;
    };

    const fragment = document.createDocumentFragment();
    if (usage.lastInputTokens !== undefined && usage.lastCachedTokens !== undefined && usage.lastInputTokens > 0) {
      fragment.append(row(t('agent.cacheLastCall'), formatRatio(usage.lastCachedTokens, usage.lastInputTokens), true));
    }
    const cumulativeRate = usage.cachedTokens !== null && usage.reportedInputTokens > 0
      ? formatRatio(usage.cachedTokens, usage.reportedInputTokens)
      : notReported;
    fragment.append(row(t('agent.cacheTaskTotal'), cumulativeRate, true), divider());

    const inputText = usage.cachedTokens !== null ? tokenFormatter.format(usage.reportedInputTokens) : notReported;
    const readText = usage.cachedTokens !== null ? tokenFormatter.format(usage.cachedTokens) : notReported;
    const writeReported = usage.cacheWriteReportedCalls ?? 0;
    let writeText = notReported;
    if (usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens !== null && writeReported > 0) {
      const formattedWrite = tokenFormatter.format(usage.cacheWriteTokens);
      writeText = writeReported < total
        ? t('agent.cachePartialCount', { value: formattedWrite, reported: writeReported, total })
        : formattedWrite;
    }

    fragment.append(
      row(t('agent.cacheInputTokens'), inputText),
      row(t('agent.cacheReadTokens'), readText),
      row(t('agent.cacheWriteTokens'), writeText),
    );
    // Only derive uncached input when every reported call provided both read and write counts.
    if (usage.cachedTokens !== null && usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens !== null &&
      writeReported === reported && reported > 0 &&
      usage.cachedTokens + usage.cacheWriteTokens <= usage.reportedInputTokens) {
      const uncached = usage.reportedInputTokens - usage.cachedTokens - usage.cacheWriteTokens;
      fragment.append(row(t('agent.cacheUncachedTokens'), tokenFormatter.format(uncached)));
    }

    fragment.append(
      divider(),
      row(t('agent.cacheMainCalls'), t('agent.cacheCallsUnit', { count: total })),
      row(t('agent.cacheReportedCalls'), `${reported}/${total}`),
    );
    details.replaceChildren(fragment);
  }

  private updateInputState(): void {
    const isRunning = this.isAgentRunning;
    const isWaiting = this.isWaitingConfirmation;
    const blocked = this.connection !== 'online';
    const statusKey = this.connection === 'reconnecting' ? 'agent.connectionLost'
      : this.connection === 'sync_failed' ? 'agent.syncFailed' : 'agent.syncing';
    const status = this.panelEl?.querySelector<HTMLElement>('#agent-connection-status');
    if (status) {
      status.classList.toggle('hidden', !blocked && !this.isStopping);
      status.querySelector('[data-agent-connection-message]')!.textContent =
        t(this.isStopping ? 'agent.stopping' : statusKey);
      status.querySelector('[data-agent-retry]')!.classList.toggle('hidden', this.connection !== 'sync_failed');
      const stop = status.querySelector<HTMLButtonElement>('[data-agent-force-stop]')!;
      stop.classList.toggle('hidden', this.connection === 'reconnecting');
      stop.disabled = this.isStopping && this.connection === 'syncing';
    }
    const newChat = this.panelEl?.querySelector<HTMLButtonElement>('#agent-new-chat-btn');
    if (newChat) newChat.disabled = blocked || this.isStopping;

    if (this.inputEl) {
      this.inputEl.disabled = isWaiting || this.isStopping;
      this.inputEl.placeholder = blocked ? t(statusKey)
        : isRunning ? t('agent.stopAndResend') : t('agent.placeholder');
    }

    if (this.sendBtn) {
      const btn = this.sendBtn as HTMLButtonElement;
      if (isRunning) {
        btn.disabled = blocked || this.isStopping;
        btn.classList.add('is-stopping');
        btn.title = t('agent.stop');
        btn.setAttribute('data-i18n-title', 'agent.stop');
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">stop</span>';
      } else {
        btn.classList.remove('is-stopping');
        btn.title = t('agent.send');
        btn.setAttribute('data-i18n-title', 'agent.send');
        btn.disabled = blocked || isWaiting || this.isStopping || !this.inputEl?.value.trim();
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:20px;">arrow_upward</span>';
      }
    }
  }

  handleStop(): void {
    if (this.disposed || this.connection === 'reconnecting') return;
    this.clearAutoConfirmTimers();
    this.resolvePendingConfirmation(false, false, undefined, false);
    this.recoveredConfirmation = null;
    this.isWaitingConfirmation = false;
    this.isStopping = true;
    this.isAgentRunning = true;
    this.wsSend?.(JSON.stringify({ type: 'agent_stop' }));
    this.resumeConnection();
  }

  private markLastActiveMessageAborted(): void {
    if (this.thinkingProcessEl) {
      this.collapseThinkingProcess();
      if (this.thinkingStatusEl) {
        this.thinkingStatusEl.textContent = `${t('agent.abortedBadge')} (${this.thinkingStepCount})`;
      }
      this.setThinkingProcessIcon('cancel');
    }

    if (this.streamingEl) {
      this.streamingEl.remove();
      this.streamingEl = null;
      this.streamingNode = null;
    }
  }

  private async handleNewChat(): Promise<void> {
    if (this.disposed || this.connection !== 'online' || this.isStopping) return;
    if (this.sessionMessages.length > 0 || this.isAgentRunning) {
      const ok = await confirmAction({
        title: t('agent.newChat'),
        message: t('agent.newChatConfirm'),
        variant: 'danger',
      });
      if (!ok) return;
    }

    if (this.disposed || this.connection !== 'online') return;
    this.clearStateSync();
    this.wsSend?.(JSON.stringify({ type: 'agent_reset' }));
    this.resetPanelState();
  }

  private resetPanelState(): void {
    this.activeRequestId = null;
    this.activeRunId = null;
    this.setMainCacheUsage(null);
    this.completedTextId = 0;
    this.streamingTextId = 0;
    this.endedRunId = null;
    this.isStopping = false;
    this.recoveredConfirmation = null;
    this.isWaitingConfirmation = false;
    this.lastRunInterrupted = false;
    this.setConfirmedSession(false);
    this.needsResumeContext = false;
    this.pendingResumeInterrupted = false;
    this.pendingResumeSteps = [];
    this.pendingPartialResponse = '';
    this.sessionMessages = [];
    this.clearSessionDraft();
    if (this.messagesEl) {
      this.messagesEl.innerHTML = '';
    }
    this.streamingEl = null;
    this.streamingNode = null;
    this.removeThinkingProcess();
    this.removeResumeChip();
    this.thinkingStepCount = 0;
    this.livePreviewCache = [];
    if (this.pendingConfirmation) {
      this.rejectPendingConfirmation(false);
    }
    this.clearTerminalSelectionContext();
    this.isAgentRunning = false;
    this.updateInputState();
  }

  private addUserMessage(text: string, hasTerminalSelection = false, userIndex?: number): void {
    this.removeResumeChip();
    this.sessionMessages.push({ role: 'user', content: text, hasTerminalSelection });
    this.saveSessionDraft(true);
    const el = this.appendMessage('user', text, { hasTerminalSelection, userIndex });
    if (userIndex === undefined) {
      this.pendingTurn = {
        accept: index => {
          el.dataset.userIndex = String(index);
          this.renderUserMessageContent(el, text, { hasTerminalSelection, userIndex: index });
        },
      };
    }
  }

  private renderTerminalSelectionContext(): void {
    if (!this.contextEl) return;
    const context = this.pendingTerminalSelection;
    this.contextEl.classList.toggle('hidden', !context);
    this.contextEl.replaceChildren();
    if (!context) return;

    const source = context.sourceLabel || t('agent.selectionUnknownSource');
    this.contextEl.innerHTML = `
      <div class="agent-context-chip">
        <details class="agent-context-details">
          <summary class="agent-context-summary">
            <span class="material-symbols-outlined agent-context-icon" aria-hidden="true">terminal</span>
            <span class="agent-context-title">${t('agent.selectionAttachment')}</span>
            <span class="agent-context-meta">${escapeHtml(
              t('agent.selectionAttachmentMeta', {
                lines: context.lineCount,
                characters: context.characterCount,
              })
            )}</span>
            <span class="material-symbols-outlined agent-context-expand" aria-hidden="true">expand_more</span>
          </summary>
          <div class="agent-context-source">${escapeHtml(source)}</div>
          <pre class="agent-context-preview">${escapeHtml(context.content)}</pre>
        </details>
        <button type="button" class="agent-context-remove"
          aria-label="${escapeHtml(t('agent.removeSelection'))}"
          title="${escapeHtml(t('agent.removeSelection'))}">
          <span class="material-symbols-outlined" aria-hidden="true">close</span>
        </button>
      </div>
    `;
    this.contextEl
      .querySelector<HTMLButtonElement>('.agent-context-remove')
      ?.addEventListener('click', () => {
        this.clearTerminalSelectionContext();
        this.inputEl?.focus();
      });
  }

  private setThinkingProcessIcon(icon: 'agent' | 'done' | 'cancel'): void {
    const node = this.thinkingProcessEl?.querySelector<HTMLElement>('.tp-icon');
    if (!node) return;
    node.classList.toggle('material-symbols-outlined', icon !== 'agent');
    node.style.color = icon === 'cancel' ? 'var(--error)' : '';
    if (icon === 'agent') node.replaceChildren(createAssistantIcon('agent'));
    else node.textContent = icon === 'done' ? 'check_circle' : 'cancel';
  }

  private reactivateThinkingProcess(): void {
    if (!this.thinkingProcessEl || !this.thinkingIsDone) return;
    this.thinkingIsDone = false;
    this.thinkingProcessEl.classList.remove('tp-done', 'tp-expanded');

    this.setThinkingProcessIcon('agent');

    const dots = this.thinkingProcessEl.querySelector('.thinking-dots') as HTMLElement | null;
    if (dots) dots.style.display = '';

    if (this.thinkingStatusEl) {
      this.thinkingStatusEl.textContent = t('agent.processingSteps', {
        count: this.thinkingStepCount,
      });
    }
  }

  private showThinking(iteration: number): void {
    if (this.streamingEl) {
      this.convertStreamToThoughtStep();
    }
    this.ensureThinkingProcess();
    this.reactivateThinkingProcess();
    const firstIteration = iteration === 0;
    if (!firstIteration) {
      this.addThinkingStep('thinking', t('agent.thinkingStep', { step: iteration + 1 }));
    } else if (!this.thinkingCurrentEl) {
      this.addThinkingStep('thinking', t('agent.analyzing'));
    }
  }

  private showExecuting(tool: string, args: any): void {
    if (this.streamingEl) {
      this.convertStreamToThoughtStep();
    }
    this.ensureThinkingProcess();
    this.reactivateThinkingProcess();
    const cmd = args?.command || '';
    const previewArgs = tool === 'write_file' ? { path: typeof args?.path === 'string' ? args.path : undefined } : args;
    const label =
      tool === 'ask_user_confirmation'
        ? t('agent.requestConfirmation')
        : tool === 'execute_command' && cmd
          ? `$ ${cmd}`
          : `${tool}(${JSON.stringify(previewArgs || {})})`;
    this.addThinkingStep(tool, label);
    this.updateLivePreview(label);
    if (this.isAgentRunning) this.saveSessionDraft(true);
  }

  private ensureThinkingProcess(): void {
    if (this.thinkingProcessEl) return;

    const container = document.createElement('div');
    container.className = 'agent-thinking-process';

    container.innerHTML = `
      <button class="tp-accordion" type="button">
        <span class="tp-chevron material-symbols-outlined">expand_more</span>
        <span class="tp-icon">${assistantIconMarkup('agent')}</span>
        <span class="tp-status">${t('agent.thinking')}</span>
        <div class="thinking-dots">
          <span class="w-1 h-1 rounded-full bg-[var(--agent-agent-color)] animate-bounce" style="animation-delay:0ms;"></span>
          <span class="w-1 h-1 rounded-full bg-[var(--agent-agent-color)] animate-bounce" style="animation-delay:150ms;"></span>
          <span class="w-1 h-1 rounded-full bg-[var(--agent-agent-color)] animate-bounce" style="animation-delay:300ms;"></span>
        </div>
      </button>
      <div class="tp-live-preview"></div>
      <div class="tp-body">
        <div class="tp-steps"></div>
        <div class="tp-current"></div>
      </div>
    `;

    const accordion = container.querySelector('.tp-accordion') as HTMLElement;
    accordion?.addEventListener('click', () => {
      if (!this.thinkingIsDone) return;
      container.classList.toggle('tp-expanded');
    });

    this.thinkingProcessEl = container;
    this.thinkingStepsEl = container.querySelector('.tp-steps') as HTMLElement;
    this.thinkingStatusEl = container.querySelector('.tp-status') as HTMLElement;
    this.thinkingCurrentEl = container.querySelector('.tp-current') as HTMLElement;
    this.thinkingLiveEl = container.querySelector('.tp-live-preview') as HTMLElement;
    this.thinkingIsDone = false;
    this.messagesEl?.appendChild(container);
    this.scrollToBottom();
  }

  private updateLivePreview(label: string): void {
    if (!this.thinkingLiveEl) return;
    this.livePreviewCache.push(label);
    if (this.livePreviewCache.length > 2) this.livePreviewCache.shift();
    const icon =
      '<span class="material-symbols-outlined tp-live-icon" style="font-variation-settings:\'FILL\' 0;">terminal</span>';
    this.thinkingLiveEl.innerHTML = this.livePreviewCache
      .map((l) => `<div class="tp-live-item">${icon}<span>${escapeHtml(l)}</span></div>`)
      .join('');
  }

  private addThinkingStep(tool: string, label: string): void {
    if (!this.thinkingStepsEl || !this.thinkingCurrentEl) return;

    // 记录全部步骤，供完成时完整展示
    this.thinkingAllSteps.push({ tool, label });

    // Move the previous step into history BEFORE clearing current
    if (this.thinkingCurrentEl.childElementCount > 0) {
      this.thinkingStepsEl.appendChild(this.thinkingCurrentEl.firstElementChild!);
      // 保留历史中最新的 2 条记录，移除更早的
      while (this.thinkingStepsEl.children.length > 2) {
        this.thinkingStepsEl.removeChild(this.thinkingStepsEl.firstChild!);
      }
    }
    this.thinkingCurrentEl.replaceChildren();
    this.thinkingStepCount++;

    const stepEl = document.createElement('div');
    stepEl.className = 'tp-step tp-step-active';

    const icon =
      tool === 'execute_command' || tool === 'terminal'
        ? '<span class="material-symbols-outlined tp-step-icon" style="font-variation-settings:\'FILL\' 0;">terminal</span>'
        : `<span class="tp-step-icon">${assistantIconMarkup('agent')}</span>`;

    stepEl.innerHTML = `${icon}<span class="tp-step-label">${escapeHtml(label)}</span>`;

    this.thinkingCurrentEl.appendChild(stepEl);

    if (this.thinkingStatusEl) {
      this.thinkingStatusEl.textContent = t(
        this.thinkingIsDone ? 'agent.completedSteps' : 'agent.processingSteps',
        { count: this.thinkingStepCount }
      );
    }
    this.scrollToBottom();
  }

  private collapseThinkingProcess(): void {
    if (!this.thinkingProcessEl) return;
    const wasDone = this.thinkingIsDone;
    this.thinkingIsDone = true;

    // 终态下无条件清空外部实时预览容器与缓存，确保折叠时完全收纳
    if (this.thinkingLiveEl) this.thinkingLiveEl.replaceChildren();
    this.livePreviewCache = [];
    this.thinkingProcessEl.classList.add('tp-done');

    if (wasDone) return;

    if (this.thinkingCurrentEl?.firstElementChild) {
      this.thinkingStepsEl?.appendChild(this.thinkingCurrentEl.firstElementChild);
    }
    this.thinkingCurrentEl!.replaceChildren();

    // 完成时从完整记录重建，展示所有步骤
    if (this.thinkingStepsEl) {
      this.thinkingStepsEl.replaceChildren();
      for (const step of this.thinkingAllSteps) {
        const stepEl = document.createElement('div');
        stepEl.className = 'tp-step tp-step-done';
        const icon =
          step.tool === 'execute_command' || step.tool === 'terminal'
            ? '<span class="material-symbols-outlined tp-step-icon" style="font-variation-settings:\'FILL\' 0;">check_circle</span>'
            : '<span class="material-symbols-outlined tp-step-icon" style="font-variation-settings:\'FILL\' 1;">check_circle</span>';
        stepEl.innerHTML = `${icon}<span class="tp-step-label">${escapeHtml(step.label)}</span>`;
        this.thinkingStepsEl.appendChild(stepEl);
      }
    }

    this.thinkingProcessEl.querySelectorAll('.tp-step-active').forEach((el) => {
      el.classList.remove('tp-step-active');
      el.classList.add('tp-step-done');
      const icon = el.querySelector('.tp-step-icon') as HTMLElement | null;
      if (icon) icon.textContent = 'check_circle';
    });

    if (this.thinkingStatusEl) {
      this.thinkingStatusEl.textContent = t('agent.completedSteps', {
        count: this.thinkingStepCount,
      });
    }

    this.setThinkingProcessIcon('done');

    const dots = this.thinkingProcessEl.querySelector('.thinking-dots') as HTMLElement | null;
    if (dots) dots.style.display = 'none';

    // Enable expand affordance: show chevron + mark done
    this.thinkingProcessEl.classList.add('tp-done');

    // Hide live preview when collapsed — historical steps are accessible via expand
    if (this.thinkingLiveEl) this.thinkingLiveEl.replaceChildren();
  }

  private removeThinkingProcess(): void {
    if (this.thinkingProcessEl) {
      this.thinkingProcessEl.remove();
    }
    this.thinkingProcessEl = null;
    this.thinkingStepsEl = null;
    this.thinkingCurrentEl = null;
    this.thinkingStatusEl = null;
    this.thinkingLiveEl = null;
    this.thinkingIsDone = false;
    this.thinkingAllSteps = [];
    this.livePreviewCache = [];
  }

  private addAgentResponse(content: string): void {
    if (this.streamingEl) {
      this.streamingEl.remove();
      this.streamingEl = null;
      this.streamingNode = null;
    }
    this.collapseThinkingProcess();
    this.sessionMessages.push({ role: 'response', content: content || '' });
    this.saveSessionDraft(this.isAgentRunning);
    this.appendMessage('response', content || '');
  }

  private handleStreamChunk(content: string): void {
    if (!this.streamingEl) {
      this.collapseThinkingProcess();
      const el = document.createElement('div');
      el.className = 'agent-message agent-message--enter agent-response';

      const themeColor = 'var(--agent-agent-color)';
      const roleIcon = `<span class="text-[15px]" style="color:${themeColor};">${assistantIconMarkup('agent')}</span>`;

      el.innerHTML = `
        <div class="flex gap-2 items-start">
          <div class="agent-role-icon-wrapper">${roleIcon}</div>
          <div class="flex-1 min-w-0 text-[13px]">
            <div class="whitespace-pre-wrap agent-md-content"></div>
          </div>
        </div>
      `;

      const cursor = document.createElement('span');
      cursor.className = 'streaming-cursor';
      cursor.setAttribute('aria-hidden', 'true');
      this.streamingNode = document.createTextNode('');
      el.querySelector('.agent-md-content')!.append(this.streamingNode, cursor);
      this.streamingEl = el;
      this.messagesEl?.appendChild(el);
    }

    this.streamingNode?.appendData(content);
    this.scrollToBottom();
  }

  private handleStreamEnd(content: string): void {
    if (this.streamingEl) {
      const finalContent = content || this.streamingNode?.data || '';
      // Remove raw text + cursor, replace with fully parsed Markdown
      const contentEl = this.streamingEl.querySelector('.agent-md-content');
      if (contentEl) {
        contentEl.classList.remove('whitespace-pre-wrap');
        contentEl.innerHTML = this.renderMarkdown(finalContent);
        this.enhanceCodeBlocks(contentEl);
      }
      this.attachResponseActions(this.streamingEl, finalContent);
      this.sessionMessages.push({ role: 'response', content: finalContent });
      this.saveSessionDraft(this.isAgentRunning);
      this.streamingEl = null;
      this.streamingNode = null;
      this.scrollToBottom();
    } else {
      // Fallback: no streaming element (e.g., empty response)
      this.addAgentResponse(content || '');
    }
  }

  private showError(message: string): void {
    if (this.streamingEl) {
      this.streamingEl.remove();
      this.streamingEl = null;
      this.streamingNode = null;
    }
    this.collapseThinkingProcess();
    this.sessionMessages.push({ role: 'error', content: message || t('feedback.danger') });
    this.saveSessionDraft(this.isAgentRunning || this.lastRunInterrupted || this.pendingResumeInterrupted);
    this.appendMessage('error', message || t('feedback.danger'));
  }

  private showConfirmDialog(command: string, reason: string, confirmationId: unknown, recovered = false): void {
    if (typeof confirmationId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(confirmationId)) {
      // Fail closed for legacy/malformed requests; never send an unbound approval.
      this.wsSend?.(JSON.stringify({ type: 'agent_confirm', approved: false, command, confirmationId }));
      return;
    }
    this.clearAutoConfirmTimers();
    if (this.streamingEl) {
      this.convertStreamToThoughtStep();
    }
    const terminalSectionHidden =
      document.getElementById('terminal-section')?.classList.contains('hidden') ?? false;
    if (!this.opened || this.parentEl.style.display === 'none' ||
      (terminalSectionHidden && this.presentation !== 'suspended')) {
      this.wsSend?.(JSON.stringify({ type: 'agent_confirm', approved: false, command, confirmationId }));
      return;
    }
    this.rejectPendingConfirmation(false);
    this.isWaitingConfirmation = true;
    this.updateInputState();

    const isAuto = !recovered && this.connection === 'online' && this.agentMode === 'auto';
    const el = document.createElement('div');
    el.className = 'agent-confirm p-3 rounded border border-[var(--error)] bg-[var(--error-bg)]';
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'agent-confirm-title');
    el.setAttribute('aria-describedby', 'agent-confirm-description');

    const titleText = isAuto ? t('agent.confirmAutoTitle') : t('agent.confirmTitle');
    const autoBadgeHtml = isAuto
      ? `<span class="agent-confirm-badge text-[10px] font-bold text-warning flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-warning/15 shrink-0"><span class="material-symbols-outlined text-[12px]" style="font-variation-settings:'FILL' 1;">bolt</span>Auto</span>`
      : '';
    const progressBarHtml = isAuto
      ? `<div class="agent-confirm-progress-track"><div class="agent-confirm-progress-bar"></div></div>`
      : '';
    const confirmBtnLabel = isAuto
      ? t('agent.confirmAutoCountdown', { seconds: AUTO_CONFIRM_MS / 1000 })
      : t('agent.confirm');

    el.innerHTML = `
      <div class="flex items-center justify-between gap-1 mb-1">
        <div id="agent-confirm-title" class="text-[11px] font-bold text-[var(--error)] flex items-center gap-1 min-w-0">
          <span>⚠</span>
          <span class="whitespace-normal">${escapeHtml(titleText)}</span>
        </div>
        ${autoBadgeHtml}
      </div>
      <div class="text-[12px] mb-1 font-code bg-black/20 p-1 rounded break-all">$ ${escapeHtml(command)}</div>
      <div id="agent-confirm-description" class="text-[11px] text-[var(--on-surface-variant)] mb-2">${escapeHtml(reason)}</div>
      ${progressBarHtml}
      <div class="flex gap-2">
        <button type="button" class="agent-confirm-no cyber-button flex-1 py-1 text-[11px] font-bold">${t('agent.reject')}</button>
        <button type="button" class="agent-confirm-yes cyber-button flex-1 py-1 text-[11px] font-bold bg-[var(--error)] text-white">${escapeHtml(confirmBtnLabel)}</button>
      </div>
    `;

    const rejectButton = el.querySelector<HTMLButtonElement>('.agent-confirm-no')!;
    const confirmButton = el.querySelector<HTMLButtonElement>('.agent-confirm-yes')!;
    this.pendingConfirmation = {
      confirmationId,
      command,
      reason,
      element: el,
      previousFocus: this.isVisible && document.activeElement instanceof HTMLElement ? document.activeElement : null,
      auto: isAuto,
      deadline: 0,
    };

    const decide = (approved: boolean) => {
      if (!this.isVisible || this.pendingConfirmation?.element !== el) return;
      this.resolvePendingConfirmation(approved, true, confirmationId);
    };
    rejectButton.addEventListener('click', () => decide(false));
    confirmButton.addEventListener('click', () => decide(true));
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        decide(false);
        return;
      }
      if (event.key !== 'Tab') return;

      const first = rejectButton;
      const last = confirmButton;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });

    this.messagesEl?.appendChild(el);
    this.scrollToBottom();
    this.focusConfirmation();
    this.startAutoConfirm();
  }

  private focusConfirmation(): void {
    const pending = this.pendingConfirmation;
    if (!pending || !this.isVisible) return;
    requestAnimationFrame(() => {
      if (this.isVisible && pending === this.pendingConfirmation) {
        pending.element.querySelector<HTMLButtonElement>('.agent-confirm-no')?.focus();
      }
    });
  }

  private startAutoConfirm(): void {
    const pending = this.pendingConfirmation;
    if (!pending?.auto || this.connection !== 'online' || this.presentation === 'suspended') return;
    pending.deadline = performance.now() + AUTO_CONFIRM_MS;
    const timer = window.setTimeout(() => {
      // Also check the timer: a paused and restarted prompt still has the same ID.
      if (this.pendingConfirmation !== pending || this.autoConfirmTimer !== timer) return;
      this.resolvePendingConfirmation(true, true, pending.confirmationId);
    }, AUTO_CONFIRM_MS);
    this.autoConfirmTimer = timer;
    this.autoConfirmInterval = window.setInterval(() => this.updateAutoCountdown(), 1000);
    this.updateAutoCountdown(true);
  }

  private updateAutoCountdown(resetProgress = false): void {
    const pending = this.pendingConfirmation;
    if (!this.isVisible || !pending?.auto || this.autoConfirmTimer === null) return;
    const remaining = Math.max(0, pending.deadline - performance.now());
    const button = pending.element.querySelector<HTMLButtonElement>('.agent-confirm-yes')!;
    button.textContent = t('agent.confirmAutoCountdown', { seconds: Math.ceil(remaining / 1000) });
    if (resetProgress) {
      const bar = pending.element.querySelector<HTMLElement>('.agent-confirm-progress-bar')!;
      bar.style.animationDelay = `${remaining - AUTO_CONFIRM_MS}ms`;
    }
  }

  private resolvePendingConfirmation(
    approved: boolean, restoreFocus = true, expectedId?: string, notifyServer = true
  ): void {
    if (approved && this.connection !== 'online') return;
    const pending = this.pendingConfirmation;
    if (!pending || (expectedId !== undefined && pending.confirmationId !== expectedId)) return;
    this.clearAutoConfirmTimers();
    this.pendingConfirmation = null;
    if (notifyServer) this.wsSend?.(
      JSON.stringify({
        type: 'agent_confirm', confirmationId: pending.confirmationId,
        approved, command: pending.command,
      })
    );
    const hadFocus = pending.element.contains(document.activeElement);
    pending.element.remove();
    this.isWaitingConfirmation = false;
    this.updateInputState();

    if (restoreFocus && hadFocus && this.isVisible) {
      requestAnimationFrame(() => {
        if (!this.isVisible || this.pendingConfirmation || document.activeElement !== document.body) return;
        const target = pending.previousFocus?.isConnected ? pending.previousFocus : this.inputEl;
        target?.focus();
      });
    }
  }

  private clearAutoConfirmTimers(): void {
    if (this.autoConfirmTimer !== null) {
      window.clearTimeout(this.autoConfirmTimer);
      this.autoConfirmTimer = null;
    }
    if (this.autoConfirmInterval !== null) {
      window.clearInterval(this.autoConfirmInterval);
      this.autoConfirmInterval = null;
    }
  }

  private convertStreamToThoughtStep(): void {
    if (!this.streamingEl) return;

    const thoughts = (this.streamingNode?.data ?? '').trim();
    this.streamingEl.remove();
    this.streamingEl = null;
    this.streamingNode = null;

    if (thoughts && this.thinkingProcessEl) {
      // 重新激活思考面板
      this.thinkingIsDone = false;
      this.thinkingProcessEl.classList.remove('tp-done');

      this.setThinkingProcessIcon('agent');

      const dots = this.thinkingProcessEl.querySelector('.thinking-dots') as HTMLElement | null;
      if (dots) dots.style.display = '';

      // 将思考文本作为一个“规划与思考”步骤加入记录
      this.addThinkingStep('thought', thoughts);
    }
  }

  private appendMessage(
    role: string,
    content: string,
    options: { hasTerminalSelection?: boolean; userIndex?: number; restored?: boolean } = {}
  ): HTMLElement {
    const el = document.createElement('div');
    el.className = `agent-message agent-message--enter agent-${role}`;

    const isUser = role === 'user';
    const isAgent = role === 'response';
    const isExecuting = role === 'executing';
    const isError = role === 'error';

    const themeColor = isUser
      ? 'var(--agent-user-color)'
      : isAgent
        ? 'var(--agent-agent-color)'
        : isError
          ? 'var(--error)'
          : 'var(--on-surface-variant)';

    const roleIcon = isUser
      ? `<span class="material-symbols-outlined text-[15px]" style="color:${themeColor};font-variation-settings:'FILL' 1;">person</span>`
      : isAgent
        ? `<span class="text-[15px]" style="color:${themeColor};">${assistantIconMarkup('agent')}</span>`
        : isExecuting
          ? `<span class="material-symbols-outlined text-[15px]" style="color:${themeColor};font-variation-settings:'FILL' 0;">terminal</span>`
          : `<span class="material-symbols-outlined text-[15px]" style="color:${themeColor};font-variation-settings:'FILL' 1;">error</span>`;

    let renderedContent: string;
    if (isAgent) {
      renderedContent = `<div class="agent-md-content">${this.renderMarkdown(content || '')}</div>`;
    } else if (isExecuting) {
      renderedContent = `<div class="font-code text-[11px]" style="color:${themeColor};white-space:pre-wrap;word-break:break-all;">${escapeHtml(content)}</div>`;
    } else {
      renderedContent = `<div style="color:${themeColor};word-break:break-word;">${escapeHtml(content)}</div>`;
    }

    // User messages: bubble on right. Agent/others: full width on left.
    if (isUser) {
      if (options.restored) {
        el.dataset.restoredUser = 'true';
      }
      if (typeof options.userIndex === 'number') {
        el.dataset.userIndex = String(options.userIndex);
      }
      this.renderUserMessageContent(el, content, options);
    } else {
      el.innerHTML = `
        <div class="flex gap-2 items-start">
          <div class="agent-role-icon-wrapper">${roleIcon}</div>
          <div class="flex-1 min-w-0 text-[13px]">${renderedContent}</div>
        </div>
      `;
    }

    this.messagesEl?.appendChild(el);
    if (isAgent) {
      this.enhanceCodeBlocks(el);
      this.attachResponseActions(el, content);
    }
    this.scrollToBottom(isUser && !options.restored);
    return el;
  }

  private renderUserMessageContent(
    el: HTMLElement,
    content: string,
    options: { hasTerminalSelection?: boolean; userIndex?: number; restored?: boolean }
  ): void {
    const themeColor = 'var(--agent-user-color)';
    const roleIcon = `<span class="material-symbols-outlined text-[15px]" style="color:${themeColor};font-variation-settings:'FILL' 1;">person</span>`;
    const renderedContent = `<div style="color:${themeColor};white-space:pre-wrap;word-break:break-word;line-height:1.6;">${escapeHtml(content)}</div>`;
    const terminalSelectionBadge =
      options.hasTerminalSelection
        ? `<div class="agent-message-context">
          <span class="material-symbols-outlined" aria-hidden="true">terminal</span>
          <span>${t('agent.selectionAttachedMessage')}</span>
        </div>`
        : '';
    const canEdit = this.canEditTurn(el);
    const editBtnHtml = canEdit
      ? `<button type="button" class="agent-user-action-btn agent-user-edit-btn" data-i18n-title="agent.editPrompt" title="${t('agent.editPrompt')}">
              <span class="material-symbols-outlined text-[13px]">edit</span>
            </button>`
      : '';

    el.innerHTML = `
      <div class="flex justify-end agent-user-container group relative">
        <div class="max-w-[calc(100%-64px)] px-3 py-2 rounded-lg agent-user-bubble relative" style="background: color-mix(in srgb, ${themeColor} 12%, transparent); border: 1px solid color-mix(in srgb, ${themeColor} 30%, transparent);">
          ${terminalSelectionBadge}
          <div class="flex gap-2 items-start">
            <div class="flex-1 min-w-0 text-[13px] leading-relaxed">${renderedContent}</div>
            <div class="agent-role-icon-wrapper">${roleIcon}</div>
          </div>
          <div class="agent-user-actions">
            <button type="button" class="agent-user-action-btn agent-user-copy-btn" data-i18n-title="agent.copyPrompt" title="${t('agent.copyPrompt')}">
              <span class="material-symbols-outlined text-[13px]">content_copy</span>
            </button>
            ${editBtnHtml}
          </div>
        </div>
      </div>
    `;

    this.bindUserMessageActions(el, content, options);
  }

  private bindUserMessageActions(
    el: HTMLElement,
    content: string,
    options: { hasTerminalSelection?: boolean; userIndex?: number; restored?: boolean }
  ): void {
    const copyBtn = el.querySelector<HTMLButtonElement>('.agent-user-copy-btn');
    const editBtn = el.querySelector<HTMLButtonElement>('.agent-user-edit-btn');
    copyBtn?.addEventListener('click', async () => {
      const copied = await copyTextToClipboard(content);
      const icon = copyBtn.querySelector('.material-symbols-outlined');
      if (icon) {
        icon.textContent = copied ? 'check' : 'close';
        setTimeout(() => {
          if (icon) icon.textContent = 'content_copy';
        }, 1500);
      }
    });
    editBtn?.addEventListener('click', () => {
      this.enterInlineEditMode(el, content, options);
    });
  }

  private enterInlineEditMode(
    el: HTMLElement,
    originalContent: string,
    options: { hasTerminalSelection?: boolean; userIndex?: number; restored?: boolean }
  ): void {
    if (!this.canEditTurn(el) || this.pendingTurn?.editing) return;
    if (this.isAgentRunning) {
      this.handleStop();
    }

    const themeColor = 'var(--agent-user-color)';

    el.innerHTML = `
      <div class="flex flex-col items-end agent-user-edit-container w-full">
        <div class="agent-user-edit-bubble max-w-[85%] min-w-[160px] rounded-xl px-3 py-2 relative transition-all"
             style="background: color-mix(in srgb, ${themeColor} 14%, var(--bg-elevated)); border: 1.5px solid var(--accent);">
          <textarea class="agent-user-edit-textarea w-full bg-transparent border-none outline-none resize-none text-[13px] leading-relaxed custom-scrollbar"
                    style="color: var(--on-surface); min-height: 24px; max-height: 200px;">${escapeHtml(originalContent)}</textarea>
        </div>
        <div class="flex items-center justify-end gap-2 mt-1.5 mr-0.5 select-none">
          <button type="button" class="agent-user-edit-cancel text-xs text-muted hover:text-on-surface px-2 py-1 rounded cursor-pointer transition-colors">
            ${t('common.cancel')}
          </button>
          <button type="button" class="agent-user-edit-save text-xs px-3.5 py-1 rounded-md font-medium cursor-pointer transition-opacity bg-[var(--accent)] text-[var(--on-accent)] hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed">
            ${t('common.save')}
          </button>
        </div>
      </div>
    `;

    const textarea = el.querySelector<HTMLTextAreaElement>('.agent-user-edit-textarea')!;
    const cancelBtn = el.querySelector<HTMLButtonElement>('.agent-user-edit-cancel')!;
    const saveBtn = el.querySelector<HTMLButtonElement>('.agent-user-edit-save')!;
    const baseline = textarea.value.trim();

    const autoResize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 24), 200)}px`;
      const text = textarea.value.trim();
      saveBtn.disabled = !text || text === baseline || !this.canEditTurn(el);
    };

    autoResize();
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    // 抽屉动画/重排未立即接管焦点时，仅在仍未聚焦且用户未重新选区时补聚焦
    requestAnimationFrame(() => {
      if (!textarea.isConnected || document.activeElement === textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });

    textarea.addEventListener('input', autoResize);

    const cancel = () => {
      if (this.pendingTurn?.editing) return;
      this.renderUserMessageContent(el, originalContent, options);
    };

    cancelBtn.addEventListener('click', cancel);

    const saveAndSubmit = () => {
      const newText = textarea.value.trim();
      if (!newText || newText === baseline) return;
      this.submitInlineEdit(el, newText, options, () => {
        if (!textarea.isConnected) return;
        textarea.disabled = false;
        cancelBtn.disabled = false;
        autoResize();
      });
    };

    saveBtn.addEventListener('click', saveAndSubmit);

    let isInlineComposing = false;
    textarea.addEventListener('compositionstart', () => {
      isInlineComposing = true;
    });
    textarea.addEventListener('compositionend', () => {
      isInlineComposing = false;
    });
    textarea.addEventListener('blur', () => {
      isInlineComposing = false;
    });

    textarea.addEventListener('keydown', (e) => {
      if (e.isComposing || isInlineComposing || e.keyCode === 229) {
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        saveAndSubmit();
      }
    });
  }

  private submitInlineEdit(
    el: HTMLElement,
    newText: string,
    options: { hasTerminalSelection?: boolean; userIndex?: number; restored?: boolean },
    unlockEditor?: () => void
  ): void {
    if (!newText.trim() || this.disposed || this.connection !== 'online' || this.isStopping) return;
    if (!this.canEditTurn(el) || this.pendingTurn?.editing) return;

    const textarea = el.querySelector<HTMLTextAreaElement>('.agent-user-edit-textarea');
    const cancelBtn = el.querySelector<HTMLButtonElement>('.agent-user-edit-cancel');
    const saveBtn = el.querySelector<HTMLButtonElement>('.agent-user-edit-save');
    const wasRunning = this.isAgentRunning;
    if (wasRunning) {
      this.resolvePendingConfirmation(false, false, undefined, false);
      this.recoveredConfirmation = null;
      this.isWaitingConfirmation = false;
      this.wsSend?.(JSON.stringify({ type: 'agent_stop' }));
    }
    this.lastSubmittedText = newText;
    this.activeRunId = null;
    this.completedTextId = 0;
    this.streamingTextId = 0;
    this.endedRunId = null;

    const users = this.messagesEl?.querySelectorAll<HTMLElement>('.agent-message.agent-user');
    const ordinal = Array.from(users ?? []).indexOf(el);
    let seen = 0;
    const position = this.sessionMessages.findIndex(m => m.role === 'user' && seen++ === ordinal);
    if (position < 0) return;
    if (textarea) textarea.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    if (saveBtn) saveBtn.disabled = true;
    const prefix = this.sessionMessages.slice(0, position);
    const targetUserIndex = this.hasConfirmedSession ? Number(el.dataset.userIndex) : undefined;
    const resumeContext = targetUserIndex === undefined && prefix.length
      ? buildAgentResumeContext({ messages: prefix, wasInterrupted: false, interruptedSteps: [], partialResponse: '' })
      : undefined;
    this.pendingTurn = {
      editing: true,
      settle: unlockEditor,
      accept: index => {
        while (el.nextElementSibling) el.nextElementSibling.remove();
        el.remove();
        this.sessionMessages = prefix;
        this.streamingEl = null;
        this.streamingNode = null;
        this.removeThinkingProcess();
        this.thinkingStepCount = 0;
        this.livePreviewCache = [];
        this.lastRunInterrupted = true;
        this.addUserMessage(newText, !!options.hasTerminalSelection, index);
      },
    };
    this.isAgentRunning = true;
    this.updateInputState();

    // 分支编辑不会撤销服务器上已执行的操作。
    this.activeRequestId = crypto.randomUUID();
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const payload = {
      type: 'agent_start',
      message: newText,
      requestId: this.activeRequestId,
      locale: getLocale(),
      timezone,
      ...(typeof targetUserIndex === 'number' ? { userIndex: targetUserIndex } : {}),
      ...(resumeContext ? { resumeContext } : {}),
      supersede: wasRunning ? true : undefined,
    };
    this.wsSend?.(JSON.stringify(payload));
  }

  private renderMarkdown(text: string): string {
    let raw: string;
    inlineLinkDepth = 0;
    try {
      raw = marked.parse(text, { async: false }) as string;
    } catch {
      return escapeHtml(text);
    } finally {
      inlineLinkDepth = 0;
    }
    // Only GFM output is renderable. A navigable href never loads a resource by itself.
    return DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: ['a', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4',
        'h5', 'h6', 'hr', 'input', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'],
      ALLOWED_ATTR: ['align', 'aria-hidden', 'checked', 'class', 'data-code-language', 'disabled', 'href',
        'rel', 'start', 'target', 'title', 'type'],
      ALLOW_DATA_ATTR: false,
    });
  }

  private enhanceCodeBlocks(root: ParentNode): void {
    root.querySelectorAll<HTMLElement>('.agent-md-code-block').forEach((block) => {
      if (block.dataset.actionsReady === 'true') return;

      const codeEl = block.querySelector<HTMLElement>('code');
      const actionsEl = block.querySelector<HTMLElement>('.agent-md-code-actions');
      const metaEl = block.querySelector<HTMLElement>('.agent-md-code-meta');
      if (!codeEl || !actionsEl || !metaEl) return;

      const code = codeEl.textContent || '';
      const copyButton = this.createCodeActionButton('copy', 'content_copy', t('agent.codeCopy'));
      copyButton.addEventListener('click', async () => {
        const copied = await copyTextToClipboard(code);
        this.showCodeActionFeedback(
          copyButton,
          copied ? 'check' : 'error',
          copied ? t('agent.codeCopied') : t('agent.codeCopyFailed')
        );
      });
      actionsEl.appendChild(copyButton);

      const command = getTerminalFillCommand(block.dataset.codeLanguage, code);
      if (command && this.getTerminalFillTarget && this.fillTerminalInput) {
        const target = this.getTerminalFillTarget();
        metaEl.textContent = t('agent.codeTarget', { target: target.label });
        metaEl.title = target.label;

        const fillButton = this.createCodeActionButton('fill', 'input', t('agent.codeFill'));
        fillButton.disabled = !target.available;
        fillButton.addEventListener('click', () => {
          const currentTarget = this.getTerminalFillTarget?.();
          const filled = !!currentTarget?.available && !!this.fillTerminalInput?.(command);
          this.showCodeActionFeedback(
            fillButton,
            filled ? 'check' : 'error',
            filled ? t('agent.codeFilled') : t('agent.codeFillFailed')
          );
        });
        actionsEl.appendChild(fillButton);
      }

      block.dataset.actionsReady = 'true';
    });
  }

  private refreshCodeBlockActions(): void {
    this.panelEl?.querySelectorAll<HTMLElement>('.agent-md-code-block').forEach((block) => {
      const copyButton = block.querySelector<HTMLButtonElement>('[data-code-action="copy"]');
      if (copyButton) this.setCodeActionButton(copyButton, 'content_copy', t('agent.codeCopy'));

      const fillButton = block.querySelector<HTMLButtonElement>('[data-code-action="fill"]');
      if (fillButton) {
        this.setCodeActionButton(fillButton, 'input', t('agent.codeFill'));
        const target = this.getTerminalFillTarget?.();
        fillButton.disabled = !target?.available;
        const metaEl = block.querySelector<HTMLElement>('.agent-md-code-meta');
        if (metaEl && target) {
          metaEl.textContent = t('agent.codeTarget', { target: target.label });
          metaEl.title = target.label;
        }
      }
    });
  }

  private createCodeActionButton(
    action: 'copy' | 'fill',
    icon: string,
    label: string
  ): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'agent-md-code-action';
    button.dataset.codeAction = action;
    this.setCodeActionButton(button, icon, label);
    return button;
  }

  private setCodeActionButton(button: HTMLButtonElement, icon: string, label: string): void {
    button.replaceChildren();
    const iconEl = document.createElement('span');
    iconEl.className = 'material-symbols-outlined';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.textContent = icon;
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    button.append(iconEl, labelEl);
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  private showCodeActionFeedback(button: HTMLButtonElement, icon: string, label: string): void {
    this.setCodeActionButton(button, icon, label);
    window.setTimeout(() => {
      if (!button.isConnected) return;
      const isFillButton = button.dataset.codeAction === 'fill';
      this.setCodeActionButton(
        button,
        isFillButton ? 'input' : 'content_copy',
        isFillButton ? t('agent.codeFill') : t('agent.codeCopy')
      );
    }, 1600);
  }

  private attachResponseActions(messageEl: HTMLElement, content: string): void {
    if (!content.trim()) return;
    const container = messageEl.querySelector<HTMLElement>('.flex-1');
    if (!container || container.querySelector('.agent-response-actions')) return;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'agent-response-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'agent-response-action-btn agent-response-copy-btn';
    copyBtn.setAttribute('data-i18n-title', 'agent.copyResponse');
    copyBtn.title = t('agent.copyResponse');
    copyBtn.setAttribute('aria-label', t('agent.copyResponse'));

    const iconSpan = document.createElement('span');
    iconSpan.className = 'material-symbols-outlined text-[13px]';
    iconSpan.textContent = 'content_copy';
    copyBtn.appendChild(iconSpan);

    copyBtn.addEventListener('click', async () => {
      const copied = await copyTextToClipboard(content);
      if (copied) {
        copyBtn.classList.add('is-success');
        iconSpan.textContent = 'check';
        copyBtn.title = t('agent.responseCopied');
        copyBtn.setAttribute('aria-label', t('agent.responseCopied'));
      } else {
        iconSpan.textContent = 'close';
      }
      window.setTimeout(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.classList.remove('is-success');
        iconSpan.textContent = 'content_copy';
        copyBtn.title = t('agent.copyResponse');
        copyBtn.setAttribute('aria-label', t('agent.copyResponse'));
      }, 1500);
    });

    actionsEl.appendChild(copyBtn);
    container.appendChild(actionsEl);
  }

  private refreshResponseActions(): void {
    this.panelEl?.querySelectorAll<HTMLButtonElement>('.agent-response-copy-btn').forEach((btn) => {
      btn.title = t('agent.copyResponse');
      btn.setAttribute('aria-label', t('agent.copyResponse'));
    });
  }

  private scrollToBottom(force = false): void {
    if (force) this.followMessages = true;
    if (!this.isVisible || !this.messagesEl || !this.followMessages || this.scrollFrame !== null) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = null;
      if (this.isVisible && this.messagesEl && this.followMessages) {
        this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
        const after = this.messagesEl.scrollTop;
        this.autoScrollTop = after > 0 ? after : null;
      }
    });
  }

  private renderResumeChip(): void {
    const chipsContainer = this.panelEl?.querySelector('#agent-quick-chips');
    if (!chipsContainer || chipsContainer.querySelector('#agent-resume-task-chip')) return;

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'agent-resume-task-chip';
    chip.className =
      'agent-quick-chip shrink-0 text-[11px] px-2.5 py-0.5 rounded border border-warning/60 hover:border-warning text-warning hover:text-primary transition-colors cursor-pointer flex items-center gap-1 bg-warning/10 font-medium';
    chip.innerHTML = `
      <span class="material-symbols-outlined text-[13px]">play_circle</span>
      <span data-i18n="agent.resumeInterruptedTask">${escapeHtml(t('agent.resumeInterruptedTask'))}</span>
    `;
    chip.addEventListener('click', () => {
      chip.remove();
      this.sendMessage(t('agent.resumePrompt'));
    });
    chipsContainer.prepend(chip);
  }

  private removeResumeChip(): void {
    this.panelEl?.querySelector('#agent-resume-task-chip')?.remove();
  }

  private consumeValidCarryover(): AgentReconnectCarryover | null {
    const carryover = this.initialCarryover;
    this.initialCarryover = null;
    if (!carryover || !this.isLoggedIn || this.disposed) return null;
    if (typeof this.githubId !== 'number' || carryover.githubId !== this.githubId) return null;
    if (carryover.serverId !== this.serverId) return null;
    const hasContent =
      carryover.messages.length > 0 ||
      carryover.wasInterrupted ||
      carryover.interruptedSteps.length > 0 ||
      Boolean(carryover.partialResponse) ||
      Boolean(carryover.unsentInput) ||
      Boolean(carryover.pendingTerminalSelection);
    return hasContent ? carryover : null;
  }

  private applyRestoredHistory(
    messages: AgentResumeContextMessage[],
    options: { wasInterrupted: boolean; interruptedSteps: string[]; partialResponse: string }
  ): void {
    if (!this.messagesEl) return;
    this.sessionMessages = messages.slice(-20).map((m) => ({ ...m }));
    this.messagesEl.innerHTML = '';
    for (const m of this.sessionMessages) {
      this.appendMessage(m.role, m.content, {
        hasTerminalSelection: m.hasTerminalSelection,
        restored: true,
      });
    }
    this.prepareResumeContext(options);
  }

  private prepareResumeContext(
    options: { wasInterrupted: boolean; interruptedSteps: string[]; partialResponse: string }
  ): void {
    this.pendingResumeInterrupted = options.wasInterrupted;
    this.pendingResumeSteps = options.interruptedSteps.slice(-12);
    this.pendingPartialResponse = options.partialResponse;
    this.lastRunInterrupted = options.wasInterrupted;
    this.needsResumeContext =
      this.sessionMessages.length > 0 ||
      this.pendingResumeSteps.length > 0 ||
      Boolean(this.pendingPartialResponse);
  }

  private restoreFromCarryover(carryover: AgentReconnectCarryover): void {
    this.applyRestoredHistory(carryover.messages, carryover);

    if (this.needsResumeContext || carryover.wasInterrupted) {
      this.appendSessionNotice(
        carryover.wasInterrupted
          ? 'agent.reconnectedInterruptedNotice'
          : 'agent.reconnectedContextNotice'
      );
    }
    if (carryover.wasInterrupted) {
      this.renderResumeChip();
      this.saveSessionDraft(true);
    }
    if (carryover.unsentInput && this.inputEl) {
      this.inputEl.value = carryover.unsentInput;
      this.inputEl.style.height = 'auto';
      this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 140)}px`;
    }
    if (carryover.pendingTerminalSelection) {
      this.pendingTerminalSelection = carryover.pendingTerminalSelection;
      this.renderTerminalSelectionContext();
    }
    this.updateInputState();
  }

  private appendSessionNotice(
    key: 'agent.reconnectedInterruptedNotice' | 'agent.reconnectedContextNotice'
  ): void {
    if (!this.messagesEl) return;
    const notice = document.createElement('div');
    notice.className =
      'agent-session-notice text-[11px] text-muted px-2.5 py-1.5 rounded border border-[var(--border)] bg-[var(--bg-elevated)]/60 flex items-center gap-1.5';
    notice.innerHTML = `
      <span class="material-symbols-outlined text-[13px] shrink-0" aria-hidden="true">info</span>
      <span data-i18n="${key}">${escapeHtml(t(key))}</span>
    `;
    this.messagesEl.appendChild(notice);
    this.scrollToBottom();
  }

  private refreshSessionNotices(): void {
    this.panelEl?.querySelectorAll<HTMLElement>('.agent-session-notice [data-i18n]').forEach((el) => {
      const key = el.dataset.i18n;
      if (key) el.textContent = t(key as any);
    });
  }

  private buildResumeContextPayload(): string | undefined {
    if (this.hasConfirmedSession || !this.needsResumeContext) return undefined;
    const payload = buildAgentResumeContext({
      messages: this.sessionMessages,
      wasInterrupted: this.pendingResumeInterrupted,
      interruptedSteps: this.pendingResumeSteps,
      partialResponse: this.pendingPartialResponse,
    });
    return payload || undefined;
  }

  private get sessionDraftKey(): string | null {
    return this.isLoggedIn && !this.disposed
      ? agentSessionDraftKey(this.githubId, this.serverId)
      : null;
  }

  private loadSessionDraft(): void {
    const key = this.sessionDraftKey;
    if (!key || !this.messagesEl) return;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const draft = JSON.parse(raw);
      // Never infer ownership from the current login or a colliding local server ID.
      if (
        !draft || draft.githubId !== this.githubId || draft.serverId !== this.serverId ||
        !Array.isArray(draft.messages) || draft.messages.length === 0
      ) {
        localStorage.removeItem(key);
        return;
      }
      // 仅恢复 30 分钟内的中断会话；已完成或过期会话立即清理，避免与云端提炼记忆重复
      const age = Date.now() - draft.updatedAt;
      if (
        draft.wasInterrupted !== true || !Number.isFinite(draft.updatedAt) ||
        age < 0 || age > SESSION_DRAFT_TTL_MS
      ) {
        localStorage.removeItem(key);
        return;
      }
      this.applyRestoredHistory(draft.messages, {
        wasInterrupted: true,
        interruptedSteps: Array.isArray(draft.interruptedSteps)
          ? draft.interruptedSteps.filter((s: unknown): s is string => typeof s === 'string')
          : [],
        partialResponse: typeof draft.partialResponse === 'string' ? draft.partialResponse : '',
      });
      this.renderResumeChip();
    } catch {
      /* ignore corrupted draft */
    }
  }

  private saveSessionDraft(isInterrupted: boolean): void {
    if (this.pendingTurn?.editing) return;
    const key = this.sessionDraftKey;
    if (!key) return;
    try {
      // 任务正常完成或无消息时，立即删除本地暂存草稿，由云端记忆（WorkLog & Knowledge）全权接管
      if (!isInterrupted || this.sessionMessages.length === 0) {
        localStorage.removeItem(key);
        return;
      }
      const { steps, partial } = this.collectInterruptedSnapshot();
      const draft = {
        githubId: this.githubId,
        serverId: this.serverId,
        updatedAt: Date.now(),
        messages: this.sessionMessages.slice(-20),
        wasInterrupted: true,
        ...(steps.length > 0 ? { interruptedSteps: steps } : {}),
        ...(partial ? { partialResponse: partial } : {}),
      };
      localStorage.setItem(key, JSON.stringify(draft));
    } catch {
      /* ignore unavailable storage */
    }
  }

  private clearSessionDraft(): void {
    const key = this.sessionDraftKey;
    try {
      if (key) localStorage.removeItem(key);
    } catch {
      /* ignore unavailable storage */
    }
    this.removeResumeChip();
  }

  dispose(): void {
    this.disposed = true;
    this.pendingTurn = null;
    this.memoryRequestId++;
    if (this.scrollFrame !== null) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = null;
    this.autoScrollTop = null;
    this.streamingEl = null;
    this.streamingNode = null;
    this.unifiedMemory = { workLogs: [], knowledge: [] };
    this.clearStateSync();
    this.recoveredConfirmation = null;
    this.rejectPendingConfirmation(false);
    this.clearAutoConfirmTimers();
    this.wsSend = null;
    this.localeCleanup?.();
    this.localeCleanup = null;
    this.pendingTerminalSelection = null;
    this.panelEl?.remove();
    this.panelEl = null;
    this.messagesEl = null;
    this.contextEl = null;
    this.inputEl = null;
    this.isInputComposing = false;
    this.sendBtn = null;
    this.cacheDetailsEvents?.abort();
    this.cacheDetailsEvents = null;
    this.cacheUsageBarEl = null;
    this.cacheUsageEl = null;
    this.cacheDetailsBtnEl = null;
    this.cacheDetailsEl = null;
    this.cacheDetailsOpen = false;
    this.mainCacheUsage = null;
    this.mainCacheRunId = null;
    this.memoryDrawerEl = null;
    this.memoryTabWorkLogBtn = null;
    this.memoryTabKnowledgeBtn = null;
    this.memoryContentEl = null;
    this.memoryCountEl = null;
    this.memoryAddBtn = null;
    this.memoryAddFormContainerEl = null;
    this.memoryBatchBtn = null;
    this.memoryBatchBarEl = null;
    this.memorySelectedCountEl = null;
    this.memoryBatchCancelBtn = null;
    this.memoryBatchDeleteBtn = null;
    if (this.isVisible) document.body.classList.remove('agent-panel-open');
    this.opened = false;
  }

  // ==================== Server Unified Memory Management ====================

  toggleMemoryDrawer(): void {
    if (this.isMemoryDrawerOpen) {
      this.closeMemoryDrawer();
    } else {
      this.openMemoryDrawer();
    }
  }

  openMemoryDrawer(): void {
    this.isMemoryDrawerOpen = true;
    if (this.memoryDrawerEl) {
      this.memoryDrawerEl.classList.remove('hidden');
    }
    void this.fetchServerMemory();
  }

  closeMemoryDrawer(): void {
    this.isMemoryDrawerOpen = false;
    if (this.memoryDrawerEl) {
      this.memoryDrawerEl.classList.add('hidden');
    }
    const wasRevealed = this.revealedSecretIds.size > 0;
    this.revealedSecretIds.clear();
    if (this.isBatchMode) this.exitBatchMode();
    else if (wasRevealed) this.renderMemoryContent();
    this.closeAddKnowledgeForm();
  }

  switchMemoryTab(tab: 'workLog' | 'knowledge'): void {
    if (this.activeMemoryTab !== tab && this.memoryContentEl) this.memoryContentEl.scrollTop = 0;
    this.activeMemoryTab = tab;
    this.exitBatchMode();
    if (this.memoryTabWorkLogBtn && this.memoryTabKnowledgeBtn) {
      if (tab === 'workLog') {
        this.memoryTabWorkLogBtn.className =
          'flex-1 py-1.5 text-center font-medium border-b-2 border-[var(--accent)] text-[var(--accent)] transition-colors cursor-pointer';
        this.memoryTabKnowledgeBtn.className =
          'flex-1 py-1.5 text-center font-medium border-b-2 border-transparent text-muted hover:text-primary transition-colors cursor-pointer';
        this.memoryAddBtn?.classList.add('hidden');
        this.memoryBatchBtn?.classList.add('hidden');
      } else {
        this.memoryTabWorkLogBtn.className =
          'flex-1 py-1.5 text-center font-medium border-b-2 border-transparent text-muted hover:text-primary transition-colors cursor-pointer';
        this.memoryTabKnowledgeBtn.className =
          'flex-1 py-1.5 text-center font-medium border-b-2 border-[var(--accent)] text-[var(--accent)] transition-colors cursor-pointer';
        this.memoryAddBtn?.classList.remove('hidden');
        if (this.unifiedMemory.knowledge.length > 0 && this.serverId && this.isLoggedIn) {
          this.memoryBatchBtn?.classList.remove('hidden');
        } else {
          this.memoryBatchBtn?.classList.add('hidden');
        }
      }
    }
    this.closeAddKnowledgeForm();
    this.renderMemoryContent();
  }

  toggleBatchMode(): void {
    if (this.isBatchMode) {
      this.exitBatchMode();
    } else {
      this.enterBatchMode();
    }
  }

  private enterBatchMode(): void {
    this.isBatchMode = true;
    this.selectedKnowledgeIds.clear();
    this.memoryBatchBarEl?.classList.remove('hidden');
    const textEl = this.panelEl?.querySelector('#agent-memory-batch-btn-text');
    if (textEl) textEl.textContent = t('agent.batchCancel');
    this.updateBatchBar();
    this.renderMemoryContent();
  }

  exitBatchMode(): void {
    if (!this.isBatchMode) return;
    this.isBatchMode = false;
    this.selectedKnowledgeIds.clear();
    this.memoryBatchBarEl?.classList.add('hidden');
    const textEl = this.panelEl?.querySelector('#agent-memory-batch-btn-text');
    if (textEl) textEl.textContent = t('agent.batchManage');
    this.renderMemoryContent();
  }

  private updateBatchBar(): void {
    if (this.memorySelectedCountEl) {
      this.memorySelectedCountEl.textContent = t('agent.selectedCount', {
        count: this.selectedKnowledgeIds.size,
      });
    }
    if (this.memoryBatchDeleteBtn) {
      this.memoryBatchDeleteBtn.disabled = this.selectedKnowledgeIds.size === 0;
    }
  }

  private async handleBatchDelete(): Promise<void> {
    const serverId = this.serverId;
    if (this.selectedKnowledgeIds.size === 0 || !serverId) return;
    const ids = Array.from(this.selectedKnowledgeIds);
    const count = ids.length;
    const ok = await confirmAction({
      title: t('agent.batchDelete'),
      message: t('agent.batchDeleteConfirm', { count }),
      variant: 'danger',
    });
    if (!ok || this.disposed || this.serverId !== serverId) return;

    try {
      const res = await fetch(`/api/servers/${serverId}/knowledge/batch`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (this.disposed || this.serverId !== serverId) return;
      if (res.ok) {
        notify(t('agent.batchDeleteSuccess', { count }), { variant: 'success' });
        this.exitBatchMode();
        void this.fetchServerMemory();
      } else {
        const err = await res.json().catch(() => ({ error: 'Failed to delete' }));
        notify((err as any).error || 'Failed to delete', { variant: 'danger' });
      }
    } catch {
      if (!this.disposed && this.serverId === serverId) {
        notify('Failed to delete', { variant: 'danger' });
      }
    }
  }

  private groupKnowledgeByDate(items: ServerKnowledgeItem[]): Array<{
    key: 'today' | 'yesterday' | 'older';
    label: string;
    items: ServerKnowledgeItem[];
  }> {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayStart = todayStart - 24 * 60 * 60 * 1000;

    const todayItems: ServerKnowledgeItem[] = [];
    const yesterdayItems: ServerKnowledgeItem[] = [];
    const olderItems: ServerKnowledgeItem[] = [];

    for (const item of items) {
      const ts = item.updated_at || item.created_at;
      if (ts >= todayStart) {
        todayItems.push(item);
      } else if (ts >= yesterdayStart) {
        yesterdayItems.push(item);
      } else {
        olderItems.push(item);
      }
    }

    const groups: Array<{
      key: 'today' | 'yesterday' | 'older';
      label: string;
      items: ServerKnowledgeItem[];
    }> = [];
    if (todayItems.length > 0) {
      groups.push({ key: 'today', label: t('agent.dateGroupToday'), items: todayItems });
    }
    if (yesterdayItems.length > 0) {
      groups.push({ key: 'yesterday', label: t('agent.dateGroupYesterday'), items: yesterdayItems });
    }
    if (olderItems.length > 0) {
      groups.push({ key: 'older', label: t('agent.dateGroupOlder'), items: olderItems });
    }
    return groups;
  }

  private async fetchServerMemory(): Promise<void> {
    const requestId = ++this.memoryRequestId;
    const serverId = this.serverId;
    let memory: UnifiedServerMemory = { workLogs: [], knowledge: [] };
    if (serverId) {
      try {
        const res = await fetch(`/api/servers/${serverId}/memory`, { signal: AbortSignal.timeout(10_000) });
        if (res.ok) {
          const data = (await res.json()) as UnifiedServerMemory | null;
          if (data && Array.isArray(data.workLogs) && Array.isArray(data.knowledge)) memory = data;
        }
      } catch {
        // A failed read leaves the drawer empty for this server.
      }
    }
    if (this.disposed || requestId !== this.memoryRequestId) return;
    this.unifiedMemory = memory;
    this.renderMemoryContent();
  }

  private renderMemoryContent(): void {
    if (!this.memoryContentEl) return;
    const scrollTop = this.memoryContentEl.scrollTop;
    const locale = getLocale();

    if (this.memoryCountEl) {
      if (this.activeMemoryTab === 'workLog') {
        this.memoryCountEl.textContent = this.serverId
          ? `(${this.unifiedMemory.workLogs.length})`
          : '';
      } else {
        this.memoryCountEl.textContent = this.serverId
          ? `(${this.unifiedMemory.knowledge.length})`
          : '';
      }
    }

    if (!this.serverId) {
      this.memoryContentEl.innerHTML = `
        <div class="p-4 text-center text-muted text-xs">
          ${t('agent.memoryDirectNotice')}
        </div>
      `;
      return;
    }

    const userTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (this.activeMemoryTab === 'workLog') {
      if (this.unifiedMemory.workLogs.length === 0) {
        this.memoryContentEl.innerHTML = `
          <div class="p-4 text-center text-muted text-xs">
            ${t('agent.workLogEmpty')}
          </div>
        `;
        return;
      }

      const logsHtml = this.unifiedMemory.workLogs
        .map((log) => {
          const timeStr = formatTimestampWithRelative(log.created_at, Date.now(), locale, userTz);
          return `
            <div class="agent-memory-card p-2.5 rounded border border-[var(--border)] bg-[var(--bg-elevated)] flex flex-col gap-1.5" data-log-id="${log.id}">
              <div class="flex items-center justify-between text-[11px]">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="font-bold text-primary truncate" title="${escapeHtml(log.title)}">${escapeHtml(log.title)}</span>
                  <span class="text-[10px] text-muted font-code shrink-0">${escapeHtml(timeStr)}</span>
                </div>
                <button type="button" class="agent-log-delete-btn text-muted hover:text-error transition-colors p-0.5 cursor-pointer shrink-0" data-id="${log.id}" title="${t('common.delete')}">
                  <span class="material-symbols-outlined text-[15px]">delete</span>
                </button>
              </div>
              <div class="agent-log-summary text-[11px] text-muted leading-relaxed cursor-pointer hover:text-text transition-colors select-text" title="${escapeHtml(log.summary)}">${escapeHtml(log.summary)}</div>
            </div>
          `;
        })
        .join('');

      this.memoryContentEl.innerHTML = logsHtml;
      this.memoryContentEl.scrollTop = scrollTop;

      this.memoryContentEl.querySelectorAll<HTMLElement>('.agent-log-summary').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          el.classList.toggle('expanded');
        });
      });

      this.memoryContentEl.querySelectorAll<HTMLButtonElement>('.agent-log-delete-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const logId = Number(btn.dataset.id);
          const serverId = this.serverId;
          if (!logId || !serverId) return;
          const ok = await confirmAction({
            title: t('common.delete'),
            message: t('agent.memoryDeleteConfirm'),
            variant: 'danger',
          });
          if (!ok || this.disposed || this.serverId !== serverId) return;

          try {
            const res = await fetch(`/api/servers/${serverId}/work-logs/${logId}`, {
              method: 'DELETE',
            });
            if (res.ok && !this.disposed && this.serverId === serverId) {
              notify(t('agent.memoryDeleted'), { variant: 'success' });
              void this.fetchServerMemory();
            }
          } catch {
            /* ignore */
          }
        });
      });
      return;
    }

    // Knowledge Tab
    if (this.unifiedMemory.knowledge.length === 0) {
      this.memoryBatchBtn?.classList.add('hidden');
      this.exitBatchMode();
      this.memoryContentEl.innerHTML = `
        <div class="p-4 text-center text-muted text-xs">
          ${t('agent.knowledgeEmpty')}
        </div>
      `;
      return;
    }

    if (this.serverId && this.isLoggedIn) {
      this.memoryBatchBtn?.classList.remove('hidden');
    }

    const catBadges: Record<string, { label: string; tagClass: string }> = {
      credential: {
        label: t('agent.categoryCredential'),
        tagClass: 'bg-amber-500/15 text-amber-400',
      },
      config: {
        label: t('agent.categoryConfig'),
        tagClass: 'bg-[var(--accent)]/15 text-[var(--accent)]',
      },
      rule: {
        label: t('agent.categoryRule'),
        tagClass: 'bg-[var(--accent-secondary)]/15 text-[var(--accent-secondary)]',
      },
      note: {
        label: t('agent.categoryNote'),
        tagClass: 'bg-emerald-500/15 text-emerald-400',
      },
    };

    const groups = this.groupKnowledgeByDate(this.unifiedMemory.knowledge);
    const groupsHtml = groups
      .map((g) => {
        const isCollapsed = this.collapsedDateGroups.has(g.key);
        const isAllGroupSelected =
          g.items.length > 0 && g.items.every((item) => this.selectedKnowledgeIds.has(item.id));

        const itemsHtml = g.items
          .map((k) => {
            const meta = catBadges[k.category] || catBadges.note;
            const isSecret = k.category === 'credential' || isSensitiveKeyOrValue(k.key, k.value);
            const isRevealed = this.revealedSecretIds.has(k.id);
            const displayValue = isSecret && !isRevealed ? SECRET_MASK : k.value;
            const valueTitle = isSecret ? '' : ` title="${escapeHtml(k.value)}"`;
            const isSelected = this.selectedKnowledgeIds.has(k.id);

            return `
              <div class="agent-knowledge-item group px-3 py-2 flex items-center justify-between gap-2 text-[12px] hover:bg-[var(--bg-hover)]/40 transition-colors select-text" data-knowledge-id="${k.id}">
                <div class="flex items-center gap-2 min-w-0 flex-1">
                  ${
                    this.isBatchMode
                      ? `<input type="checkbox" class="agent-knowledge-check rounded cursor-pointer shrink-0 accent-[var(--accent)]" data-id="${k.id}" ${isSelected ? 'checked' : ''} />`
                      : ''
                  }
                  <span class="px-1.5 py-0.5 rounded text-[10px] font-medium tracking-wide uppercase shrink-0 ${meta.tagClass}">${escapeHtml(meta.label)}</span>
                  <span class="font-mono font-semibold text-primary shrink-0 select-all">${escapeHtml(k.key)}:</span>
                  <span class="agent-knowledge-value font-mono text-muted group-hover:text-primary transition-colors truncate select-all flex-1 min-w-0"${valueTitle}>${escapeHtml(displayValue)}</span>
                </div>
                <div class="flex items-center gap-0.5 shrink-0">
                  ${
                    isSecret
                      ? `
                    <button type="button" class="agent-secret-toggle-btn text-muted hover:text-primary transition-colors p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-center" data-id="${k.id}" title="${isRevealed ? t('agent.hideSecret') : t('agent.revealSecret')}">
                      <span class="material-symbols-outlined text-[15px]">${isRevealed ? 'visibility_off' : 'visibility'}</span>
                    </button>
                  `
                      : ''
                  }
                  <button type="button" class="agent-knowledge-copy-btn text-muted hover:text-primary transition-colors p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-center" data-id="${k.id}" title="${t('agent.codeCopy')}">
                    <span class="material-symbols-outlined text-[15px]">content_copy</span>
                  </button>
                  ${
                    !this.isBatchMode
                      ? `
                    <button type="button" class="agent-knowledge-delete-btn text-muted hover:text-error transition-colors p-1 rounded hover:bg-[var(--bg-hover)] cursor-pointer flex items-center justify-center" data-id="${k.id}" title="${t('common.delete')}">
                      <span class="material-symbols-outlined text-[15px]">delete</span>
                    </button>
                  `
                      : ''
                  }
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <div class="agent-knowledge-group border border-[var(--border)] rounded-lg overflow-hidden bg-[var(--bg-elevated)]/30" data-group-key="${g.key}">
            <div class="agent-knowledge-group-header flex items-center justify-between px-3 py-1.5 bg-[var(--bg-elevated)]/70 cursor-pointer select-none hover:bg-[var(--bg-hover)]/40 transition-colors" data-group="${g.key}">
              <div class="flex items-center gap-1.5 text-xs font-semibold text-primary">
                <span class="material-symbols-outlined text-[16px] transition-transform duration-200 ${isCollapsed ? '-rotate-90' : ''}">expand_more</span>
                <span>${escapeHtml(g.label)}</span>
                <span class="text-[11px] font-normal text-muted">(${g.items.length})</span>
              </div>
              ${
                this.isBatchMode
                  ? `
                <button type="button" class="agent-group-select-all text-[11px] text-[var(--accent)] hover:underline cursor-pointer" data-group="${g.key}">
                  ${isAllGroupSelected ? t('agent.deselectGroup') : t('agent.selectGroup')}
                </button>
              `
                  : ''
              }
            </div>
            <div class="agent-knowledge-group-items divide-y divide-[var(--border)]/30 ${isCollapsed ? 'hidden' : ''}">
              ${itemsHtml}
            </div>
          </div>
        `;
      })
      .join('');

    this.memoryContentEl.innerHTML = groupsHtml;
    this.memoryContentEl.scrollTop = scrollTop;

    this.memoryContentEl.querySelectorAll<HTMLElement>('.agent-knowledge-group-header').forEach((hdr) => {
      hdr.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('.agent-group-select-all')) return;
        const groupKey = hdr.dataset.group;
        if (!groupKey) return;
        const collapsed = !this.collapsedDateGroups.delete(groupKey);
        if (collapsed) this.collapsedDateGroups.add(groupKey);
        hdr.parentElement?.querySelector('.agent-knowledge-group-items')?.classList.toggle('hidden', collapsed);
        hdr.querySelector('.material-symbols-outlined')?.classList.toggle('-rotate-90', collapsed);
      });
    });

    this.memoryContentEl.querySelectorAll<HTMLButtonElement>('.agent-group-select-all').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const groupKey = btn.dataset.group;
        const group = groups.find((g) => g.key === groupKey);
        if (!group) return;
        const allSelected = group.items.every((k) => this.selectedKnowledgeIds.has(k.id));
        if (allSelected) {
          for (const k of group.items) this.selectedKnowledgeIds.delete(k.id);
        } else {
          for (const k of group.items) this.selectedKnowledgeIds.add(k.id);
        }
        this.updateBatchBar();
        this.renderMemoryContent();
      });
    });

    this.memoryContentEl.querySelectorAll<HTMLInputElement>('.agent-knowledge-check').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        e.stopPropagation();
        const kId = Number(chk.dataset.id);
        if (chk.checked) {
          this.selectedKnowledgeIds.add(kId);
        } else {
          this.selectedKnowledgeIds.delete(kId);
        }
        this.updateBatchBar();
      });
    });

    this.memoryContentEl.querySelectorAll<HTMLButtonElement>('.agent-secret-toggle-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kId = Number(btn.dataset.id);
        const entry = this.unifiedMemory.knowledge.find(({ id }) => id === kId);
        const value = btn.closest('.agent-knowledge-item')?.querySelector('.agent-knowledge-value');
        if (!entry || !value) return;
        const revealed = !this.revealedSecretIds.delete(kId);
        if (revealed) this.revealedSecretIds.add(kId);
        value.textContent = revealed ? entry.value : SECRET_MASK;
        btn.title = t(revealed ? 'agent.hideSecret' : 'agent.revealSecret');
        const icon = btn.querySelector('.material-symbols-outlined');
        if (icon) icon.textContent = revealed ? 'visibility_off' : 'visibility';
      });
    });

    this.memoryContentEl.querySelectorAll<HTMLButtonElement>('.agent-knowledge-copy-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const entry = this.unifiedMemory.knowledge.find(({ id }) => id === Number(btn.dataset.id));
        if (entry && await copyTextToClipboard(entry.value)) notify(t('agent.copySuccess'), { variant: 'success' });
      });
    });

    this.memoryContentEl.querySelectorAll<HTMLButtonElement>('.agent-knowledge-delete-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kId = Number(btn.dataset.id);
        const serverId = this.serverId;
        if (!kId || !serverId) return;
        const ok = await confirmAction({
          title: t('common.delete'),
          message: t('agent.memoryDeleteConfirm'),
          variant: 'danger',
        });
        if (!ok || this.disposed || this.serverId !== serverId) return;

        try {
          const res = await fetch(`/api/servers/${serverId}/knowledge/${kId}`, {
            method: 'DELETE',
          });
          if (res.ok && !this.disposed && this.serverId === serverId) {
            notify(t('agent.memoryDeleted'), { variant: 'success' });
            void this.fetchServerMemory();
          }
        } catch {
          /* ignore */
        }
      });
    });
  }

  toggleAddKnowledgeForm(): void {
    if (!this.memoryAddFormContainerEl) return;
    if (this.memoryAddFormContainerEl.classList.contains('hidden')) {
      this.openAddKnowledgeForm();
    } else {
      this.closeAddKnowledgeForm();
    }
  }

  openAddKnowledgeForm(): void {
    if (!this.memoryAddFormContainerEl) return;
    this.memoryAddFormContainerEl.classList.remove('hidden');

    this.memoryAddFormContainerEl.innerHTML = `
      <form id="agent-add-knowledge-form" class="space-y-2">
        <div class="flex gap-2">
          <select id="agent-knowledge-category" class="terminal-input text-xs py-1 px-2 rounded border border-[var(--border)] bg-[var(--bg)] text-primary">
            <option value="credential">${t('agent.categoryCredential')}</option>
            <option value="config">${t('agent.categoryConfig')}</option>
            <option value="rule">${t('agent.categoryRule')}</option>
            <option value="note" selected>${t('agent.categoryNote')}</option>
          </select>
          <input id="agent-knowledge-key" type="text" placeholder="${t('agent.knowledgeKey')}" class="terminal-input flex-1 text-xs py-1 px-2 rounded border border-[var(--border)] bg-[var(--bg)] font-code text-primary" required maxlength="64" />
        </div>
        <div>
          <textarea id="agent-knowledge-value" rows="2" placeholder="${t('agent.knowledgeValue')}" class="terminal-input w-full text-xs py-1 px-2 rounded border border-[var(--border)] bg-[var(--bg)] font-code resize-none text-primary" required maxlength="${KNOWLEDGE_VALUE_MAX_LENGTH}"></textarea>
        </div>
        <div class="flex justify-end gap-2">
          <button type="button" id="agent-knowledge-cancel-btn" class="px-2 py-0.5 text-xs text-muted hover:text-primary cursor-pointer">${t('agent.memoryCancel')}</button>
          <button type="submit" id="agent-knowledge-submit-btn" class="cyber-button px-3 py-0.5 text-xs font-bold text-white bg-[var(--accent)] cursor-pointer">${t('agent.memorySave')}</button>
        </div>
      </form>
    `;

    const form = this.memoryAddFormContainerEl.querySelector<HTMLFormElement>('#agent-add-knowledge-form');
    const cancelBtn = this.memoryAddFormContainerEl.querySelector<HTMLButtonElement>('#agent-knowledge-cancel-btn');
    cancelBtn?.addEventListener('click', () => this.closeAddKnowledgeForm());

    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await this.handleSaveKnowledge();
    });

    const keyInput = this.memoryAddFormContainerEl.querySelector<HTMLInputElement>('#agent-knowledge-key');
    keyInput?.focus();
  }

  closeAddKnowledgeForm(): void {
    if (!this.memoryAddFormContainerEl) return;
    this.memoryAddFormContainerEl.classList.add('hidden');
    this.memoryAddFormContainerEl.replaceChildren();
  }

  private async handleSaveKnowledge(): Promise<void> {
    const serverId = this.serverId;
    if (!serverId || !this.memoryAddFormContainerEl) return;
    const catSelect = this.memoryAddFormContainerEl.querySelector<HTMLSelectElement>('#agent-knowledge-category');
    const keyInput = this.memoryAddFormContainerEl.querySelector<HTMLInputElement>('#agent-knowledge-key');
    const valInput = this.memoryAddFormContainerEl.querySelector<HTMLTextAreaElement>('#agent-knowledge-value');

    const category = catSelect?.value || 'note';
    const key = keyInput?.value || '';
    const value = valInput?.value || '';

    const normalized = normalizeKnowledgeInput({ category, key, value });
    if (!normalized.ok) return;

    try {
      const res = await fetch(`/api/servers/${serverId}/knowledge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(normalized.value),
      });

      if (res.ok && !this.disposed && this.serverId === serverId) {
        notify(t('agent.memorySaved'), { variant: 'success' });
        if (this.memoryAddFormContainerEl?.contains(valInput)) this.closeAddKnowledgeForm();
        void this.fetchServerMemory();
      }
    } catch {
      /* ignore */
    }
  }
}
