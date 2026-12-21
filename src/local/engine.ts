// Built only into CloudSSH Local. No Worker API, cloud identity or cloud connection fallback.
import { LOCAL_ORIGIN, localAddress, type LocalEvent, type LocalRequest } from '../local-protocol';
import { isRestrictedTcpPort } from '../tcp-port-policy';
import type { SSHConnectionConfig } from '../types';
import { SSHSession, type SSHSessionClient, terminalPong } from '../worker/ssh-session';

const page = globalThis as unknown as {
  onmessage: (event: { data: LocalRequest }) => void;
  postMessage(event: LocalEvent): void;
};
const post = (event: LocalEvent) => page.postMessage(event);
let session: SSHSession | undefined;
let attachment: { channel: number; client: SSHSessionClient } | undefined;
let trust: ((accepted: boolean) => void) | undefined;
let sign: ((proof: string) => void) | undefined;
let started = false;
let closed = false;

function fail(reason: string): void {
  if (closed) return;
  closed = true;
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
      if (!channel) closed = true;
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

function open(config: SSHConnectionConfig): void {
  const { host, port } = config;
  if (localAddress(host) !== host || !Number.isInteger(port) || port < 1 || port > 65535 ||
      isRestrictedTcpPort(port)) return fail('target');
  // This entry is typechecked with the shared Worker sources. The browser additionally
  // exposes outbound queue size on its standard WebSocket.
  const ws = new WebSocket(`${LOCAL_ORIGIN.replace('http:', 'ws:')}/ssh`) as WebSocket & {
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
  const timeout = setTimeout(() => fail('dial'), 20_000);
  ws.addEventListener('close', event => {
    clearTimeout(timeout);
    if (!closed) fail(event.reason || 'dial');
  });
  ws.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (state === 'challenge' && typeof data === 'string') {
      state = 'signing';
      sign = proof => {
        sign = undefined;
        state = 'connecting';
        ws.send(JSON.stringify({ host, port, proof }));
      };
      post({ kind: 'sign', nonce: data });
    } else if (state === 'connecting' && data === 'open') {
      clearTimeout(timeout);
      state = 'ready';
      session = new SSHSession(sink(0), socket, config, false, 'local:sftp', undefined, undefined,
        undefined, { confirmFirstHostKey, colo: 'LAN' });
      void session.startHandshake().catch(() => fail('dial'));
    } else if (state === 'ready' && data instanceof ArrayBuffer && data.byteLength <= 32768 && queue.length < 16) {
      queue.push(new Uint8Array(data));
      deliver();
    } else fail('dial');
  });
}

async function receive(message: LocalRequest): Promise<void> {
  if (closed) return;
  switch (message.kind) {
    case 'proof': sign?.(message.proof); break;
    case 'trust': trust?.(message.approved); break;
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
    case 'send':
      if (message.channel) {
        if (attachment?.channel === message.channel) await session?.handleSFTPWebSocketMessage(message.data);
      } else if (session) {
        await session.handleWebSocketMessage(message.data);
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

page.onmessage = ({ data }) => { void receive(data).catch(() => fail('dial')); };
post({ kind: 'open', channel: 0 });
