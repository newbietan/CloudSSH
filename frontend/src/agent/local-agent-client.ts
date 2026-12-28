// Lazy cloud orchestration for LAN devices and direct cloud SSH sessions.
// Only opens /api/agent/local when the user starts a run.
// Executes approved SSH exec commands via the tab's browser-hosted local SessionSocket.

import type { SessionSocket } from '../local-session';

export class LocalAgentClient {
  private ws: WebSocket | null = null;
  private queue: string[] = [];
  private disposed = false;
  private activeExecId: string | null = null;

  constructor(
    private readonly localSocket: SessionSocket,
    private readonly readTerminal: (maxLines: number, maxChars: number) => string,
    private readonly onAgentFrame: (frame: any) => void,
    private readonly onDisconnect: (unexpected: boolean) => void
  ) {}

  send(raw: string): void {
    if (this.disposed || this.localSocket.readyState !== WebSocket.OPEN) return;
    let payload = raw;
    try {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      if (msg?.type === 'agent_start') {
        msg.terminalSnapshot = this.readTerminal(200, 4000);
        payload = JSON.stringify(msg);
      } else if (!this.ws || (msg?.type === 'agent_confirm' && this.ws.readyState !== WebSocket.OPEN)) {
        // Never create a session for a control frame or queue approvals across handshakes.
        return;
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
    // A closing socket still owns the run until onclose resets the panel.
    if (this.ws && this.ws.readyState !== WebSocket.CONNECTING) return;
    this.queue.push(payload);
    if (!this.ws) this.ensureSocket();
  }

  private ensureSocket(): void {
    const wsUrl = new URL('/api/agent/local', window.location.href);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const route = this.localSocket.smartRoute;
    let socket: WebSocket;
    try {
      // The server selects only the public protocol name. Keep the session capability
      // out of URLs and request logs.
      if (route && !route.agentToken) throw new Error('Missing Agent capability');
      socket = route
        ? new WebSocket(wsUrl.toString(), ['cloudssh-agent-v1', `route.${route.agentToken}`])
        : new WebSocket(wsUrl.toString());
    } catch {
      // Do not expose browser diagnostics that could contain protocol parameters.
      this.queue = [];
      this.onDisconnect(true);
      return;
    }
    this.ws = socket;
    const connected = () => !this.disposed && this.ws === socket &&
      socket.readyState === WebSocket.OPEN && this.localSocket.readyState === WebSocket.OPEN;

    socket.onopen = () => {
      if (!connected()) {
        socket.close(1000);
        return;
      }
      while (this.queue.length > 0 && socket.readyState === WebSocket.OPEN) {
        socket.send(this.queue.shift()!);
      }
    };

    socket.onmessage = event => {
      if (!connected() || typeof event.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'agent_activity' && typeof msg.active === 'boolean') {
        this.localSocket.setAgentActive?.(msg.active);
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
          if (!connected() || this.activeExecId !== execId) return;
          this.activeExecId = null;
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
          if (!connected() || this.activeExecId !== execId) return;
          this.activeExecId = null;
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
      if (this.disposed || this.ws !== socket) return;
      this.ws = null;
      this.localSocket.setAgentActive?.(false);
      if (this.activeExecId) {
        this.localSocket.abortAgentExec?.(this.activeExecId);
        this.activeExecId = null;
      }
      const hadPending = this.queue.length > 0;
      this.queue = [];
      this.onDisconnect(event.code !== 1000 || hadPending);
    };

    socket.onerror = () => {
      /* handled by onclose */
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.localSocket.setAgentActive?.(false);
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
