// Lazy cloud orchestration WebSocket client for Local LAN AI Agent sessions.
// Only opens /api/agent/local when the user actually sends an Agent message or syncs.
// Executes approved SSH exec commands via the tab's browser-hosted local SessionSocket.

import { t } from '../i18n';
import type { SessionSocket } from '../local-session';

export class LocalAgentClient {
  private ws: WebSocket | null = null;
  private queue: string[] = [];
  private disposed = false;
  private activeExecId: string | null = null;

  constructor(
    private readonly localSocket: SessionSocket,
    private readonly readTerminal: (maxLines: number, maxChars: number) => string,
    private readonly onAgentFrame: (frame: any) => void
  ) {}

  send(raw: string): void {
    if (this.disposed) return;
    let payload = raw;
    try {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg?.type === 'agent_start') {
        msg.terminalSnapshot = this.readTerminal(200, 4000);
        payload = JSON.stringify(msg);
      } else if (msg?.type === 'agent_stop' && this.activeExecId) {
        this.localSocket.abortAgentExec?.(this.activeExecId);
        this.activeExecId = null;
      }
    } catch {
      return;
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(payload);
      return;
    }
    this.queue.push(payload);
    this.ensureSocket();
  }

  private ensureSocket(): void {
    if (this.disposed) return;
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }
    const wsUrl = new URL('/api/agent/local', window.location.href);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(wsUrl.toString());
    this.ws = socket;

    socket.onopen = () => {
      if (this.disposed || this.ws !== socket) {
        socket.close(1000);
        return;
      }
      while (this.queue.length > 0 && socket.readyState === WebSocket.OPEN) {
        socket.send(this.queue.shift()!);
      }
    };

    socket.onmessage = event => {
      if (this.disposed || this.ws !== socket || typeof event.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'agent_frame') {
        this.onAgentFrame(msg);
        return;
      }
      if (msg.type === 'agent_tool_read_terminal' && typeof msg.callId === 'string') {
        const lastLines = typeof msg.lastLines === 'number' ? msg.lastLines : 200;
        const maxChars = typeof msg.maxChars === 'number' ? msg.maxChars : 4000;
        const snapshot = this.readTerminal(lastLines, maxChars);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'agent_tool_terminal', callId: msg.callId, snapshot }));
        }
        return;
      }
      if (msg.type === 'agent_tool_abort' && typeof msg.execId === 'string') {
        this.localSocket.abortAgentExec?.(msg.execId);
        if (this.activeExecId === msg.execId) this.activeExecId = null;
        return;
      }
      if (msg.type === 'agent_tool_exec' && typeof msg.execId === 'string' && typeof msg.command === 'string') {
        const execId = msg.execId;
        const timeout = typeof msg.timeout === 'number' ? msg.timeout : 10000;
        this.activeExecId = execId;
        const execute = this.localSocket.executeAgentCommand;
        if (!execute) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({
              type: 'agent_tool_result', execId, stdout: '', stderr: 'Local exec unavailable',
              exitCode: -1, error: 'exec_unavailable',
            }));
          }
          return;
        }
        void execute(execId, msg.command, timeout).then(result => {
          if (this.activeExecId === execId) this.activeExecId = null;
          if (this.disposed || this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({
            type: 'agent_tool_result',
            execId,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            truncated: result.truncated,
            error: result.error,
          }));
        }, error => {
          if (this.activeExecId === execId) this.activeExecId = null;
          if (this.disposed || this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({
            type: 'agent_tool_result',
            execId,
            stdout: '',
            stderr: error instanceof Error ? error.message : 'exec_failed',
            exitCode: -1,
            error: 'exec_failed',
          }));
        });
      }
    };

    socket.onclose = event => {
      if (this.ws === socket) this.ws = null;
      if (this.activeExecId) {
        this.localSocket.abortAgentExec?.(this.activeExecId);
        this.activeExecId = null;
      }
      if (this.disposed) return;
      const hadPending = this.queue.length > 0;
      this.queue = [];
      if (event.code !== 1000 || hadPending) {
        this.onAgentFrame({
          type: 'agent_frame',
          subType: 'error',
          message: t('agent.localConnectionLost'),
        });
      }
    };

    socket.onerror = () => {
      /* handled by onclose */
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queue = [];
    if (this.activeExecId) {
      this.localSocket.abortAgentExec?.(this.activeExecId);
      this.activeExecId = null;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try { socket.close(1000); } catch { /* ignore */ }
    }
  }
}
