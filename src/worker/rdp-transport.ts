import { connect } from 'cloudflare:sockets';
import { RDP_FRAME, RDP_WINDOW, isRdpPort, isRdpTunnelHost, parseRdpDirectHost } from '../rdp-schema';
import { RdpDirectDnsError, resolveRdpDirectHost } from './rdp-direct-dns';
import type { RdpLease } from './rdp-store';

export interface RdpTransport {
  read(deliver: (data: Uint8Array) => Promise<void>): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  close(): void;
}

export async function checkRdpTunnelHost(host: string, signal: AbortSignal): Promise<void> {
  if (!isRdpTunnelHost(host)) throw new Error('invalid_tunnel');
  try { await resolveRdpDirectHost(host, signal); }
  catch (error) {
    signal.throwIfAborted();
    throw new Error(error instanceof RdpDirectDnsError && error.code === 'direct_dns_blocked' ? 'dns_blocked' : 'dns_failed');
  }
}

type DirectSocket = ReturnType<typeof connect>;

function closeDirectSocket(socket: DirectSocket): void {
  void socket.close().catch(() => {});
}

async function dialDirectSocket(ip: string, port: number, signal: AbortSignal, timeoutMs: number): Promise<DirectSocket> {
  signal.throwIfAborted();
  // Workerd appends ':port' to the hostname; IPv6 literals require brackets here only.
  const socket = connect({ hostname: ip.includes(':') ? `[${ip}]` : ip, port });
  void socket.closed.catch(() => {});
  let cancel!: () => void;
  let expire!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    expire = () => reject(new Error('dial_timeout'));
  });
  const timer = setTimeout(expire, timeoutMs);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    await Promise.race([socket.opened, stopped]);
    signal.throwIfAborted();
    return socket;
  } catch (err) {
    closeDirectSocket(socket);
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

async function selectDirectSocket(candidates: string[], port: number, signal: AbortSignal): Promise<DirectSocket> {
  // Within the outer 10 s relay deadline, leave room for bounded DNS and lease checks.
  const timeoutMs = candidates.length === 1 ? 6000 : 2000;
  for (const ip of candidates) {
    try { return await dialDirectSocket(ip, port, signal, timeoutMs); }
    catch { signal.throwIfAborted(); }
  }
  throw new Error('dial_failed');
}

function directTransport(socket: DirectSocket, signal: AbortSignal): RdpTransport {
  try {
    signal.throwIfAborted();
    const writer = socket.writable.getWriter();
    let released = false;
    const finish = () => {
      if (released) return;
      released = true;
      signal.removeEventListener('abort', finish);
      closeDirectSocket(socket);
      void writer.abort().catch(() => {}).finally(() => writer.releaseLock());
    };
    signal.addEventListener('abort', finish, { once: true });
    return {
      async read(deliver) {
        const reader = socket.readable.getReader();
        try {
          for (;;) {
            const frame = await reader.read();
            if (frame.done) return;
            await deliver(frame.value);
          }
        } finally { reader.releaseLock(); }
      },
      write: data => writer.write(data),
      close: finish,
    };
  } catch (err) { closeDirectSocket(socket); throw err; }
}

export async function openRdpTransport(lease: RdpLease, signal: AbortSignal): Promise<RdpTransport> {
  const { host, route, port } = lease.profile;
  signal.throwIfAborted();
  if (route === 'direct') {
    // The store resolves legacy rows to 3389. Never guess a missing port on an ambiguous lease.
    const target = parseRdpDirectHost(host);
    if (!target || !isRdpPort(port)) throw new Error('invalid_target');
    const candidates = target.kind === 'domain' ? await resolveRdpDirectHost(target.host, signal) : [target.host];
    // Only TCP establishment can fall back. TLS, pin verification and NLA see one socket.
    return directTransport(await selectDirectSocket(candidates, port, signal), signal);
  }
  if (route !== 'tunnel' || port !== undefined) throw new Error('invalid_tunnel');
  await checkRdpTunnelHost(host, signal);
  const headers = new Headers({ Upgrade: 'websocket' });
  if (lease.accessId && lease.accessSecret) {
    headers.set('CF-Access-Client-Id', lease.accessId);
    headers.set('CF-Access-Client-Secret', lease.accessSecret);
  }
  const response = await fetch(`https://${host}/`, { headers, redirect: 'manual', signal });
  const upstream = response.webSocket;
  if (response.status !== 101 || !upstream) {
    void response.body?.cancel().catch(() => {});
    throw new Error('tunnel_unavailable');
  }
  const ws: WebSocket & { readonly bufferedAmount?: number } = upstream;
  const initialQueue = ws.bufferedAmount;
  const observesQueue = typeof initialQueue === 'number' && Number.isSafeInteger(initialQueue) && initialQueue >= 0;
  ws.binaryType = 'arraybuffer';
  let closed = false;
  let receiver: ((data: Uint8Array) => Promise<void>) | undefined;
  // accept() can deliver frames while the relay is still renewing its lease. Charge them
  // to the live window immediately, but only drain after read() or discard on close().
  let startReading!: () => void;
  let chain = new Promise<void>(resolve => { startReading = resolve; });
  let queued = 0;
  let earlyFrames = 0;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  void done.catch(() => {});
  function close() {
    if (closed) return;
    closed = true;
    startReading();
    signal.removeEventListener('abort', close);
    try { ws.close(1000, 'RDP closed'); } catch { /* already closed */ }
    resolveDone();
  }
  function fail() {
    rejectDone(new Error('tunnel_closed'));
    close();
  }
  ws.addEventListener('message', ({ data }) => {
    if (closed) return;
    if (!(data instanceof ArrayBuffer) || !data.byteLength || queued + data.byteLength > RDP_WINDOW) return fail();
    // Tiny messages must not build a window's worth of one-byte promises before authorization.
    if (!receiver && ++earlyFrames > RDP_WINDOW / RDP_FRAME) return fail();
    queued += data.byteLength;
    chain = chain.then(async () => {
      if (!closed) await receiver?.(new Uint8Array(data));
    }).catch(fail).finally(() => { queued -= data.byteLength; });
  });
  ws.addEventListener('close', () => { void chain.finally(close); });
  ws.addEventListener('error', fail);
  signal.addEventListener('abort', close, { once: true });
  ws.accept();
  if (signal.aborted) { close(); signal.throwIfAborted(); }
  return {
    read(deliver) { receiver = deliver; startReading(); return done; },
    async write(data) {
      if (closed || data.length > RDP_FRAME) throw new Error('tunnel_write_limit');
      // Cloudflared uses a 16 KiB per-message copy buffer. This is the TLS byte stream, not RDP PDUs.
      if (observesQueue) {
        const deadline = Date.now() + 25_000;
        // The runtime only reports pending output; there is no drain event. The relay serializes writes.
        for (;;) {
          const pending = ws.bufferedAmount;
          if (closed || typeof pending !== 'number' || !Number.isSafeInteger(pending) || pending < 0) throw new Error('tunnel_closed');
          if (pending + data.length <= RDP_WINDOW) break;
          if (Date.now() >= deadline) throw new Error('tunnel_write_timeout');
          await new Promise(resolve => setTimeout(resolve, 8));
        }
        ws.send(data);
        return;
      }
      // Workers WebSockets do not expose bufferedAmount; retain carrier pacing while rdp-relay
      // bounds unacknowledged inbound bytes via RDP_WINDOW so large transfers are never capped at 8 MiB.
      ws.send(data);
      if (data.length >= 1024) await new Promise(resolve => setTimeout(resolve, Math.ceil(data.length / 1024)));
    },
    close,
  };
}
