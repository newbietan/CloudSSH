// Cloud-orchestrated AI Agent for LAN devices and direct cloud SSH sessions.
// Runs inside SSHSessionDO with NO outbound TCP/SSH: AI config stays server-side,
// while approved SSH exec commands run on the user's browser-hosted local engine.

import { normalizeResponseDiagnostics } from '../../agent-response-diagnostics';
import { emptyAgentSessionState, MAX_AGENT_RESUME_CLIENT_BYTES } from '../../agent-session-state';
import { LOCAL_AGENT_LEASE_MS } from '../../local-protocol';
import type { Env } from '../../types';
import { parseIdleTimeout } from '../idle-timeout';
import { terminalPong } from '../ssh-session';
import { AgentCore } from './core';
import { createAgentMemoryProvider } from './memory-provider';
import { TerminalContext } from './terminal-context';
import type { AIConfig, ExecResult } from './types';

const MAX_TOOL_OUTPUT_CHARS = 512 * 1024;
const MAX_TERMINAL_SNAPSHOT_CHARS = 16_000;

interface PendingConfirmation {
  id: string;
  command: string;
  reason: string;
  resolve: (approved: boolean) => void;
  cleanup: () => void;
}

interface PendingExec {
  execId: string;
  resolve: (result: ExecResult) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface PendingReadTerminal {
  callId: string;
  finish: (snapshot: string) => void;
}

export class LocalAgentSession {
  private readonly terminalContext = new TerminalContext();
  private agentCore: AgentCore | null = null;
  private pendingConfirmation: PendingConfirmation | null = null;
  private pendingExec: PendingExec | null = null;
  private pendingReadTerminal: PendingReadTerminal | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private activityTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivity = Date.now();
  private closed = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly env: Env,
    private readonly userId: string,
    private readonly routeKey: string,
    private readonly waitUntil?: (promise: Promise<unknown>) => void,
    private readonly serverId?: number
  ) {
    const idleMs = parseIdleTimeout(this.env.IDLE_TIMEOUT);
    if (idleMs > 0) {
      this.idleTimer = setInterval(() => {
        if (this.closed || this.activityTimer !== null) return;
        if (Date.now() - this.lastActivity >= idleMs) {
          this.close();
          try { this.ws.close(1000, 'Idle timeout'); } catch { /* closing */ }
        }
      }, Math.min(idleMs, 60_000));
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      /* socket closing */
    }
  }

  // The browser must not infer delegated work from output, tool replies or an open socket.
  private syncAgentActivity(): void {
    const active = !this.closed && this.agentCore?.getStatus() === 'running' && !this.pendingConfirmation;
    if (active) {
      this.activityTimer ??= setInterval(() => this.syncAgentActivity(), LOCAL_AGENT_LEASE_MS / 3);
    } else {
      if (this.activityTimer === null) return;
      clearInterval(this.activityTimer);
      this.activityTimer = null;
      this.lastActivity = Date.now();
    }
    this.sendJson({ type: 'agent_activity', active });
  }

  private sendAgentFrame(frame: Record<string, unknown>): void {
    if (frame.subType === 'run_start' || frame.subType === 'run_end' || frame.subType === 'confirm_required') {
      this.syncAgentActivity();
    }
    if (frame.diagnostics) {
      const { purpose } = normalizeResponseDiagnostics(frame.diagnostics);
      frame = { ...frame, diagnostics: purpose ? { purpose } : undefined };
    }
    this.sendJson({ type: 'agent_frame', ...frame });
  }

  private finishConfirmation(approved: boolean): void {
    const pending = this.pendingConfirmation;
    if (!pending) return;
    this.pendingConfirmation = null;
    pending.cleanup();
    pending.resolve(approved);
    this.sendAgentFrame({
      subType: 'confirm_closed',
      confirmationId: pending.id,
    });
  }

  private cancelPendingExec(reason: string): void {
    const pending = this.pendingExec;
    if (!pending) return;
    this.pendingExec = null;
    pending.cleanup();
    this.sendJson({ type: 'agent_tool_abort', execId: pending.execId });
    pending.reject(new Error(reason));
  }

  private cancelPendingReadTerminal(): void {
    this.pendingReadTerminal?.finish(this.terminalContext.snapshot(200, 4000));
  }

  private async fetchAIConfig(): Promise<AIConfig | null> {
    try {
      const stub = this.env.USER_DB.get(this.env.USER_DB.idFromName(this.routeKey));
      const res = await stub.fetch(
        new Request(`http://internal/internal/ai-config/decrypt?user_id=${encodeURIComponent(this.userId)}`)
      );
      if (!res.ok) return null;
      return (await res.json()) as AIConfig;
    } catch {
      return null;
    }
  }

  private executeLocalCommand(command: string, timeout: number, signal?: AbortSignal): Promise<ExecResult> {
    if (this.closed || signal?.aborted) {
      return Promise.reject(new Error('exec_cancelled'));
    }
    this.cancelPendingExec('superseded');
    const execId = crypto.randomUUID();
    const clampedTimeout = Math.min(Math.max(timeout, 1000), 180_000);
    return new Promise<ExecResult>((resolve, reject) => {
      const onAbort = () => {
        if (this.pendingExec?.execId !== execId) return;
        this.pendingExec = null;
        cleanup();
        this.sendJson({ type: 'agent_tool_abort', execId });
        reject(new Error('exec_cancelled'));
      };
      const timer = setTimeout(() => {
        if (this.pendingExec?.execId !== execId) return;
        this.pendingExec = null;
        cleanup();
        this.sendJson({ type: 'agent_tool_abort', execId });
        reject(new Error('exec_timeout'));
      }, clampedTimeout + 5000);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingExec = { execId, resolve, reject, cleanup };
      this.sendJson({ type: 'agent_tool_exec', execId, command, timeout: clampedTimeout });
    });
  }

  private readLocalTerminal(lastLines: number, signal?: AbortSignal): Promise<string> {
    const clampedLines = Math.max(1, Math.min(Math.floor(lastLines) || 200, 500));
    if (this.closed || signal?.aborted) {
      return Promise.resolve(this.terminalContext.snapshot(clampedLines, 4000));
    }
    this.cancelPendingReadTerminal();
    const callId = crypto.randomUUID();
    return new Promise<string>(resolve => {
      const finish = (snapshot: string) => {
        if (this.pendingReadTerminal?.callId !== callId) return;
        this.pendingReadTerminal = null;
        cleanup();
        resolve(snapshot);
      };
      const onAbort = () => finish(this.terminalContext.snapshot(clampedLines, 4000));
      const timer = setTimeout(() => finish(this.terminalContext.snapshot(clampedLines, 4000)), 5000);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingReadTerminal = { callId, finish };
      this.sendJson({ type: 'agent_tool_read_terminal', callId, lastLines: clampedLines, maxChars: 4000 });
    });
  }

  private askConfirmation(command: string, reason: string, signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted) return Promise.resolve(false);
    this.finishConfirmation(false);
    const id = crypto.randomUUID();
    return new Promise<boolean>(resolve => {
      const onAbort = () => this.finishConfirmation(false);
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingConfirmation = { id, command, reason, resolve, cleanup };
      this.sendAgentFrame({
        subType: 'confirm_required',
        confirmationId: id,
        command,
        reason,
      });
    });
  }

  handleMessage(raw: string | ArrayBuffer): void {
    if (this.closed || typeof raw !== 'string') return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      this.sendJson(JSON.parse(terminalPong(typeof msg.id === 'string' ? msg.id : undefined)));
      return;
    }
    if (msg.type === 'agent_sync') {
      const syncId = msg.syncId;
      if (typeof syncId !== 'string' || !syncId || syncId.length > 64) return;
      const state = this.agentCore?.getSessionState() ?? emptyAgentSessionState();
      const pending = this.pendingConfirmation;
      if (pending) {
        state.phase = 'waiting_confirmation';
        state.confirmation = {
          confirmationId: pending.id,
          command: pending.command,
          reason: pending.reason,
        };
      }
      this.sendAgentFrame({ subType: 'state', syncId, state });
      return;
    }
    if (msg.type === 'agent_tool_result') {
      const pending = this.pendingExec;
      if (!pending || typeof msg.execId !== 'string' || msg.execId !== pending.execId) return;
      this.pendingExec = null;
      pending.cleanup();
      if (typeof msg.error === 'string' && msg.error) {
        pending.reject(new Error(msg.error));
        return;
      }
      const rawOut = typeof msg.stdout === 'string' ? msg.stdout : '';
      const rawErr = typeof msg.stderr === 'string' ? msg.stderr : '';
      const stdout = rawOut.length > MAX_TOOL_OUTPUT_CHARS ? rawOut.slice(-MAX_TOOL_OUTPUT_CHARS) : rawOut;
      const stderr = rawErr.length > MAX_TOOL_OUTPUT_CHARS ? rawErr.slice(-MAX_TOOL_OUTPUT_CHARS) : rawErr;
      const exitCode = typeof msg.exitCode === 'number' && Number.isFinite(msg.exitCode) ? Math.trunc(msg.exitCode) : -1;
      pending.resolve({
        stdout,
        stderr,
        exitCode,
        truncated: msg.truncated === true || rawOut.length > MAX_TOOL_OUTPUT_CHARS || rawErr.length > MAX_TOOL_OUTPUT_CHARS,
      });
      return;
    }
    if (msg.type === 'agent_tool_terminal') {
      const pending = this.pendingReadTerminal;
      if (!pending || typeof msg.callId !== 'string' || msg.callId !== pending.callId) return;
      const snapshot = typeof msg.snapshot === 'string'
        ? msg.snapshot.slice(-MAX_TERMINAL_SNAPSHOT_CHARS) : '';
      this.terminalContext.clear();
      if (snapshot) this.terminalContext.appendOutput(snapshot);
      pending.finish(snapshot);
      return;
    }
    if (msg.type === 'agent_confirm') {
      const pending = this.pendingConfirmation;
      if (pending && msg.confirmationId === pending.id && msg.command === pending.command &&
          typeof msg.approved === 'boolean') {
        this.lastActivity = Date.now();
        this.finishConfirmation(msg.approved);
        this.syncAgentActivity();
      }
      return;
    }
    if (msg.type === 'agent_stop') {
      this.lastActivity = Date.now();
      this.finishConfirmation(false);
      this.cancelPendingExec('user_stopped');
      this.cancelPendingReadTerminal();
      this.agentCore?.agentAbort('user_stopped');
      this.syncAgentActivity();
      return;
    }
    if (msg.type === 'agent_reset') {
      this.lastActivity = Date.now();
      this.finishConfirmation(false);
      this.cancelPendingExec('reset');
      this.cancelPendingReadTerminal();
      this.terminalContext.clear();
      this.agentCore?.resetSession();
      this.syncAgentActivity();
      this.sendAgentFrame({ subType: 'reset_done' });
      return;
    }
    if (msg.type === 'agent_start') {
      const message = typeof msg.message === 'string' ? msg.message : '';
      if (!message.trim()) return;
      if (typeof msg.terminalSnapshot === 'string') {
        this.terminalContext.clear();
        this.terminalContext.appendOutput(msg.terminalSnapshot.slice(-MAX_TERMINAL_SNAPSHOT_CHARS));
      }
      if (this.agentCore?.getStatus() === 'running') {
        if (msg.supersede === true) {
          this.finishConfirmation(false);
          this.cancelPendingExec('superseded');
          this.agentCore.agentAbort('superseded');
          this.syncAgentActivity();
        } else {
          this.sendAgentFrame({
            subType: 'error',
            code: 'agent_busy',
            message: 'Agent 正在运行中，请先停止当前任务',
          });
          return;
        }
      }
      this.lastActivity = Date.now();
      if (!this.agentCore) {
        // Never derive memory access from browser frames; LAN sessions have no cloud server ID.
        const memoryProvider = this.serverId === undefined ? undefined :
          createAgentMemoryProvider(this.env, this.routeKey, this.userId, this.serverId);
        this.agentCore = new AgentCore(
          this.terminalContext,
          frame => this.sendAgentFrame(frame),
          () => this.fetchAIConfig(),
          (command, timeout, signal) => this.executeLocalCommand(command, timeout, signal),
          (command, reason, signal) => this.askConfirmation(command, reason, signal),
          undefined,
          memoryProvider,
          this.waitUntil,
          (lastLines, signal) => this.readLocalTerminal(lastLines, signal)
        );
      }
      const locale = msg.locale === 'en-US' || msg.locale === 'zh-TW' ? msg.locale : 'zh-CN';
      const timezone = typeof msg.timezone === 'string' && msg.timezone.length > 0 && msg.timezone.length <= 64
        ? msg.timezone : undefined;
      const userIndex = typeof msg.userIndex === 'number' && Number.isInteger(msg.userIndex) && msg.userIndex >= 0
        ? msg.userIndex : undefined;
      const requestId = typeof msg.requestId === 'string' && msg.requestId.length > 0 && msg.requestId.length <= 64
        ? msg.requestId : undefined;
      const resumeContext = typeof msg.resumeContext === 'string' &&
          msg.resumeContext.length <= MAX_AGENT_RESUME_CLIENT_BYTES
        ? msg.resumeContext : undefined;
      void this.agentCore.handleAgentStart(
        this.userId, message, locale, timezone, userIndex, requestId, resumeContext
      );
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    this.finishConfirmation(false);
    this.cancelPendingExec('connection_closed');
    this.cancelPendingReadTerminal();
    this.closed = true;
    this.agentCore?.agentAbort('connection_closed');
    this.syncAgentActivity();
  }
}
