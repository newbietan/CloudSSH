import { CREDENTIAL_PASSWORD_MAX_LENGTH } from '../credential-schema';
import { isHostKeyFingerprint } from '../known-hosts-schema';
import { sealRoutePacket } from '../route-auth';
import type { SSHConnectionConfig } from '../types';
import { SSHSession, type SSHSessionClient } from './ssh-session';

const LOGIN_TIMEOUT_MS = 180_000;
const MAX_FRAME_BYTES = 32 * 1024;
const MAX_LOGIN_BYTES = 4 * 1024 * 1024;
const MAX_LOGIN_FRAMES = 4096;
const encoder = new TextEncoder();

function challengeReply(text: string, id: string): 'ack' | 'reply' | undefined {
  // SSHSession treats non-JSON-prefixed strings as terminal input.
  if (!text.startsWith('{')) return;
  const message = JSON.parse(text);
  if (message.id !== id) return;
  const count = Object.keys(message).length;
  switch (message.type) {
    case 'auth_challenge_ack':
      if (count === 2) return 'ack';
      break;
    case 'auth_cancel':
      if (count === 2) return 'reply';
      break;
    case 'auth_response':
      if (
        count === 3 &&
        (message.useStoredPassword === true ||
          (Array.isArray(message.responses) &&
            message.responses.every((value: unknown) => typeof value === 'string')))
      )
        return 'reply';
  }
}

/** Only called with a consumed login capability and its server-side connection config. */
export function openRouteLogin(
  config: SSHConnectionConfig,
  recipient: string,
  binding: string,
  authorizeHandoff: () => boolean
): Response {
  if (
    config.transportType !== 'direct' ||
    config.jumpHosts?.length ||
    config.sessionPolicy ||
    config.authMethod !== 'password' ||
    typeof config.password !== 'string' ||
    config.password.length > CREDENTIAL_PASSWORD_MAX_LENGTH ||
    !isHostKeyFingerprint(config.expectedFingerprint) ||
    !recipient ||
    !binding
  ) {
    return new Response(null, { status: 403 });
  }

  const [client, ws] = Object.values(new WebSocketPair());
  ws.binaryType = 'arraybuffer';
  ws.accept();
  let closed = false;
  let sealing = false;
  let challengeId: string | undefined;
  let credit: ReadableStreamDefaultController<Uint8Array> | undefined;
  let remaining = MAX_LOGIN_BYTES;
  let frames = MAX_LOGIN_FRAMES;
  const deadline = setTimeout(() => finish(1008), LOGIN_TIMEOUT_MS);

  function finish(code: number): void {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    session.close(code === 1000);
    try {
      ws.close(code);
    } catch {
      // The peer may have already gone away.
    }
  }

  // Bound cumulative traffic (including queued WS sends) and tiny-frame churn.
  function account(bytes: number): void {
    remaining -= bytes;
    if (remaining < 0 || --frames < 0) {
      finish(1009);
      throw new Error('Route login limit exceeded');
    }
  }

  function send(data: string | Uint8Array): void {
    if (closed || sealing) throw new Error('Route login ended');
    account(typeof data === 'string' ? encoder.encode(data).length : data.byteLength);
    try {
      ws.send(data);
    } catch {
      finish(1011);
      throw new Error('Route login disconnected');
    }
  }

  const socket = {
    // No prefetch: the next read belongs to the local engine once rekey completes.
    readable: new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (closed || sealing) return controller.close();
          if (credit) return;
          credit = controller;
          send('{"type":"route_read"}');
        },
      },
      { highWaterMark: 0 }
    ),
    writable: new WritableStream<Uint8Array>({ write: send }),
    close() {
      credit?.close();
      credit = undefined;
    },
  };
  const facade: SSHSessionClient = {
    get readyState() {
      return ws.readyState;
    },
    send(data) {
      if (typeof data !== 'string' || closed || sealing) return;
      const frame = JSON.parse(data);
      if (frame.type === 'auth_challenge') challengeId = frame.id;
      else if (frame.type !== 'status' && frame.type !== 'error') return;
      send(data);
    },
    close: (code) => finish(code ?? 1011),
  };
  const session = new SSHSession(
    facade,
    socket,
    config,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      allowHostKeyMutation: false,
      idleTimeoutMs: 0,
      async onRouteHandoff(state) {
        try {
          if (closed || sealing) return;
          sealing = true;
          const box = await sealRoutePacket(state, recipient, `handoff:${binding}`);
          if (closed || ws.readyState !== WebSocket.OPEN || authorizeHandoff() !== true) {
            return finish(1008);
          }
          // The handed-off SSHSession releases its locks without closing the transport.
          ws.send(JSON.stringify({ type: 'route_handoff', box }));
          clearTimeout(deadline);
          ws.close(1000);
          closed = true;
        } catch {
          finish(1011);
        } finally {
          state.fill(0);
        }
      },
    }
  );

  ws.addEventListener('close', () => finish(1000));
  ws.addEventListener('error', () => finish(1011));
  ws.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (sealing) return finish(1008);
    try {
      if (data instanceof ArrayBuffer) {
        if (!credit || !data.byteLength || data.byteLength > MAX_FRAME_BYTES) return finish(1008);
        account(data.byteLength);
        const controller = credit;
        credit = undefined;
        controller.enqueue(new Uint8Array(data));
        return;
      }
      if (typeof data !== 'string' || !challengeId || data.length > MAX_FRAME_BYTES) {
        return finish(1008);
      }
      const bytes = encoder.encode(data).length;
      const reply = challengeReply(data, challengeId);
      if (bytes > MAX_FRAME_BYTES || !reply) return finish(1008);
      account(bytes);
      if (reply !== 'ack') challengeId = undefined;
      void session.handleWebSocketMessage(data).catch(() => finish(1011));
    } catch {
      finish(1008);
    }
  });
  void session.startHandshake().catch(() => finish(1011));
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: { 'Sec-WebSocket-Protocol': 'cloudssh-login-v2' },
  });
}
