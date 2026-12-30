// Built only into CloudSSH Local. No cloud fetch, AI API keys or transport fallback.
import { makeRouteRecipient, openRoutePacket, routeEncode, type RouteBox } from '../route-auth';
import { normalizeHostKeyType } from '../ssh/algorithms';
import { LOCAL_ORIGIN, localAddress, type LocalEvent, type LocalRequest } from '../local-protocol';
import { isRestrictedTcpPort } from '../tcp-port-policy';
import type { SSHConnectionConfig } from '../types';
import { DETECT_OS_COMMAND, isDetectedOS, parseDetectedOS } from '../worker/os-detect';
import { SSHSession, type SSHSessionClient, terminalPong } from '../worker/ssh-session';
import { passwordLogin } from './route-login';

const page = globalThis as unknown as {
  onmessage: (event: { data: LocalRequest }) => void;
  postMessage(event: LocalEvent): void;
};
const post = (event: LocalEvent) => page.postMessage(event);
let session: SSHSession | undefined;
let attachment: { channel: number; client: SSHSessionClient } | undefined;
let activeAgentExec: { execId: string; controller: AbortController } | undefined;
let trust: ((accepted: boolean) => void) | undefined;
let sign: ((proof: string) => void) | undefined;
let started = false;
let osRequested = false;
let closed = false;

function fail(reason: string): void {
  if (closed) return;
  closed = true;
  activeAgentExec?.controller.abort('closed');
  activeAgentExec = undefined;
  post({ kind: 'failed', reason });
  session?.close(true);
}

function sink(channel: number): SSHSessionClient {
  return {
    readyState: WebSocket.OPEN,
    send(value) {
      const data = typeof value === 'string' || value instanceof ArrayBuffer ? value :
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
      post({ kind: 'data', channel, data });
    },
    close(code = 1000) {
      if (!channel) {
        closed = true;
        activeAgentExec?.controller.abort('closed');
        activeAgentExec = undefined;
      }
      post({ kind: 'close', channel, code });
    },
  };
}

function confirmFirstHostKey(fingerprint: string, keyType: string): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => trust?.(false), 90_000);
    trust = accepted => {
      clearTimeout(timer);
      trust = undefined;
      resolve(accepted);
    };
    post({ kind: 'verify', fingerprint, keyType });
  });
}

type RouteStart = Extract<LocalRequest, { kind: 'route_ticket' }>;
let acceptRoute: ((request: RouteStart) => void) | undefined;
let acceptPacket: ((box: RouteBox) => void) | undefined;
let login: Awaited<ReturnType<typeof passwordLogin>> | undefined;

function open(config?: SSHConnectionConfig): void {
  const direct = !config;
  let authorization: RouteStart | undefined;
  if (config && (localAddress(config.host) !== config.host || !Number.isInteger(config.port) ||
      config.port < 1 || config.port > 65535 || isRestrictedTcpPort(config.port))) return fail('target');
  // This entry is typechecked with the shared Worker sources. The browser additionally
  // exposes outbound queue size on its standard WebSocket.
  const ws = new WebSocket(`${LOCAL_ORIGIN.replace('http:', 'ws:')}/${direct ? 'route-ssh' : 'ssh'}`) as WebSocket & {
    readonly bufferedAmount: number;
  };
  ws.binaryType = 'arraybuffer';
  let state: 'challenge' | 'signing' | 'connecting' | 'ready' = 'challenge';
  let source: ReadableStreamDefaultController<Uint8Array>;
  // Go caps unacknowledged reads at 16 frames. Return credit only after a stream read.
  const queue: Uint8Array[] = [];
  let waiting = false;
  function deliver(): void {
    if (!waiting || !queue.length || ws.readyState !== WebSocket.OPEN) return;
    waiting = false;
    source.enqueue(queue.shift()!);
    ws.send('ack');
  }
  const socket = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) { source = controller; },
      pull() { waiting = true; deliver(); },
    }, { highWaterMark: 0 }),
    writable: new WritableStream<Uint8Array>({
      async write(bytes) {
        for (let i = 0; i < bytes.length; i += 32768) {
          while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > 512 * 1024) {
            await new Promise(resolve => setTimeout(resolve, 8));
          }
          if (ws.readyState !== WebSocket.OPEN) throw new Error('Local socket closed');
          ws.send(bytes.subarray(i, i + 32768));
        }
      },
    }),
    close() { ws.close(); },
  };
  // Only an explicit dial result from the bridge describes the LAN target.
  // A missing challenge or an interrupted loopback socket is not an SSH rejection.
  const timeout = setTimeout(() => fail(state === 'connecting' ? 'timeout' : 'component'), 20_000);
  ws.addEventListener('close', event => {
    clearTimeout(timeout);
    if (closed) return;
    if (state === 'connecting' && ['timeout', 'refused', 'unreachable', 'dial', 'denied', 'target'].includes(event.reason)) {
      fail(event.reason);
    } else if (state === 'ready' && event.code === 1000 && event.reason === 'eof') {
      // No more credit is needed. Drain the bounded tail before exposing TCP EOF
      // so SSHSession can distinguish shell EOF from an unexpected disconnect.
      for (const bytes of queue) source.enqueue(bytes);
      queue.length = 0;
      source.close();
    } else if (state === 'ready') {
      fail(event.reason === 'banner' ? 'banner' : 'disconnected');
    } else {
      fail('component');
    }
  });
  ws.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (state === 'challenge' && typeof data === 'string') {
      state = 'signing';
      if (direct) {
        acceptRoute = request => {
          acceptRoute = undefined;
          const { target, ticket, keyType } = request;
          if (target.purpose !== 'dial' || target.nonce !== data) return fail('denied');
          authorization = request;
          config = {
            host: target.host, port: target.port, username: target.username, password: '',
            authMethod: target.authMethod, expectedFingerprint: target.fingerprint,
            expectedHostKeyType: normalizeHostKeyType(keyType), cols: 80, rows: 24,
          };
          state = 'connecting';
          ws.send(JSON.stringify({ ticket, permit: request.permit }));
        };
      } else {
        sign = proof => {
          sign = undefined;
          state = 'connecting';
          ws.send(JSON.stringify({ host: config!.host, port: config!.port, proof }));
        };
      }
      post({ kind: 'sign', nonce: data });
    } else if (state === 'connecting' && data === 'open') {
      clearTimeout(timeout);
      state = 'ready';
      if (!config || (direct && !authorization)) return fail('denied');
      if (direct) post({ kind: 'route_connected' });
      session = new SSHSession(sink(0), socket, config, false, 'local:sftp', undefined, undefined,
        undefined, authorization ? {
          colo: 'DIRECT', idleTimeoutMs: authorization.idleMs,
          routeAuthentication: config.authMethod === 'password' ? undefined : async ({ hostKey, signature, hash, algorithms }) => {
            const keys = await makeRouteRecipient();
            const box = await new Promise<RouteBox>(resolve => {
              acceptPacket = resolve;
              post({ kind: 'route_proof', proof: {
                recipient: keys.recipient, hostKey: routeEncode(hostKey), signature: routeEncode(signature),
                hash: routeEncode(hash), algorithms,
              } });
            });
            return openRoutePacket(box, keys, authorization!.ticket.signature);
          },
        } : { confirmFirstHostKey, colo: 'LAN' });
      if (authorization && config.authMethod === 'password') {
        const abort = () => fail('ssh_handshake');
        void passwordLogin(socket, session, authorization.ticket.signature, post, abort,
          () => { login = undefined; }).then(value => { login = value; }, abort);
      } else void session.startHandshake().catch(() => fail('ssh_handshake'));
    } else if (state === 'ready' && data instanceof ArrayBuffer && data.byteLength <= 32768 && queue.length < 16) {
      queue.push(new Uint8Array(data));
      deliver();
    } else fail('component');
  });
}

async function receive(message: LocalRequest): Promise<void> {
  if (closed) return;
  switch (message.kind) {
    case 'route_begin':
      if (!started) { started = true; open(); }
      break;
    case 'route_ticket': acceptRoute?.(message); break;
    case 'route_login': login?.receive(message.data); break;
    case 'route_auth': acceptPacket?.(message.box); acceptPacket = undefined; break;
    case 'proof': sign?.(message.proof); break;
    case 'trust': trust?.(message.approved); break;
    case 'detect_os': {
      // Fixed, read-only probe for the local card. Neither the command nor its output
      // is part of an Agent task, the terminal stream or the parent MessagePort.
      if (!session?.isReady() || osRequested) return;
      osRequested = true;
      let os: string | undefined;
      try {
        const result = await session.executeCommand(DETECT_OS_COMMAND, 5000);
        if (result.exitCode === 0 && !result.truncated) os = parseDetectedOS(result.stdout);
      } catch { /* Optional metadata: restricted shells may reject exec. */ }
      if (!closed) {
        const detected = isDetectedOS(os) ? os : null;
        if (detected) session?.setDetectedOS(detected);
        post({ kind: 'os_detected', os: detected });
      }
      break;
    }
    case 'attach': {
      if (!session?.isReady() || !message.channel) {
        post({ kind: 'close', channel: message.channel, code: 1000 });
        return;
      }
      const client = sink(message.channel);
      attachment = { channel: message.channel, client };
      post({ kind: 'open', channel: message.channel });
      session.attachSFTPWebSocket(client);
      break;
    }
    case 'close':
      if (attachment?.channel === message.channel) {
        session?.detachSFTPWebSocket(attachment.client);
        attachment = undefined;
      }
      break;
    case 'agent_activity':
      if (typeof message.active === 'boolean') session?.setLocalAgentActive(message.active);
      break;
    case 'agent_exec_abort':
      if (activeAgentExec && (!message.execId || activeAgentExec.execId === message.execId)) {
        activeAgentExec.controller.abort('aborted');
      }
      break;
    case 'agent_exec': {
      const { execId, command, timeout } = message;
      if (typeof execId !== 'string' || !execId || execId.length > 64) break;
      if (typeof command === 'string' && command.length > 65536) {
        post({
          kind: 'agent_exec_result', execId, stdout: '', stderr: 'Command exceeds 65536 characters',
          exitCode: -1, error: 'exec_command_too_long',
        });
        break;
      }
      if (!session?.isReady() || typeof command !== 'string' || !command) {
        post({
          kind: 'agent_exec_result', execId, stdout: '', stderr: 'SSH session not ready',
          exitCode: -1, error: 'exec_not_ready',
        });
        break;
      }
      activeAgentExec?.controller.abort('superseded');
      const controller = new AbortController();
      activeAgentExec = { execId, controller };
      const clampedTimeout = Number.isFinite(timeout) ? Math.min(Math.max(timeout, 1000), 180000) : 10000;
      void session.executeCommand(command, clampedTimeout, controller.signal).then(result => {
        if (closed) return;
        post({
          kind: 'agent_exec_result', execId,
          stdout: result.stdout, stderr: result.stderr,
          exitCode: result.exitCode, truncated: result.truncated,
        });
      }, error => {
        if (closed) return;
        const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code : 'exec_failed';
        post({
          kind: 'agent_exec_result', execId, stdout: '',
          stderr: error instanceof Error ? error.message : 'exec_failed',
          exitCode: -1, error: code,
        });
      }).finally(() => {
        if (activeAgentExec?.execId === execId) activeAgentExec = undefined;
      });
      break;
    }
    case 'send':
      if (message.channel) {
        if (attachment?.channel === message.channel) await session?.handleSFTPWebSocketMessage(message.data);
      } else if (session) {
        if (login && typeof message.data === 'string' && JSON.parse(message.data).type?.startsWith('auth_')) {
          login.reply(message.data);
        } else await session.handleWebSocketMessage(message.data);
      } else if (typeof message.data === 'string') {
        // The terminal probes as soon as this worker opens, before the signed
        // loopback dial creates SSHSession. Never send those probes over SSH.
        const pending = JSON.parse(message.data);
        if (pending?.type === 'ping') {
          post({ kind: 'data', channel: 0, data: terminalPong(pending.id) });
          return;
        }
        if (started) return;
        started = true;
        const { host, port, username, password, privateKey, certificate, authMethod, cols, rows,
          expectedFingerprint, expectedHostKeyType, verifyLegacyRsa } = pending;
        open({ host, port, username, password: password ?? '', privateKey, certificate, authMethod,
          cols, rows, expectedFingerprint, expectedHostKeyType, verifyLegacyRsa });
      }
  }
}

page.onmessage = ({ data }) => { void receive(data).catch(() => fail('component')); };
post({ kind: 'open', channel: 0 });
