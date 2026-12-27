import { isRdpPort, parseRdpDirectHost, readRdpJson } from '../rdp-schema';
import { ALLOWED_LOCATION_HINTS, type Env } from '../types';
import { isReservedHostname } from './dns-check';
import { resolveRdpDirectHost } from './rdp-direct-dns';

const BUDGET_MS = 3000;
const MAX_PREAMBLE_BYTES = 64 * 1024;
const MAX_IDENTIFICATION_BYTES = 255; // RFC 4253 §4.2, including CRLF.
export const ROUTE_MEASURE_PATH = '/internal/route-measure';

type Target = { host: string; port: number; locationHint?: string };
type Timings = { tcpMs: number; bannerMs: number; handlerMs: number };

// A stalled socket.opened (or a disconnected DO fetch) need not settle on abort.
async function bounded<T>(
  remaining: number,
  run: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
  timedOut?: () => boolean
): Promise<T | 'timeout' | null> {
  if (!Number.isSafeInteger(remaining) || remaining <= 0 || parent?.aborted) return null;
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), Math.min(remaining, BUDGET_MS));
  try {
    const stopped = new Promise<'timeout' | null>((resolve) => {
      // Only our own deadline is negative latency evidence. Rejected requests,
      // invalid identification and disconnects are all inconclusive.
      signal.addEventListener(
        'abort',
        () => resolve(controller.signal.aborted && timedOut?.() ? 'timeout' : null),
        { once: true }
      );
    });
    return await Promise.race([run(signal), stopped]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Only for saved, authorized endpoints. Never forward credentials or request headers. */
export async function measureWorkerRoute(
  env: Env,
  target: Target
): Promise<{ tcpMs: number; bannerMs: number; relayMs: number } | 'timeout' | null> {
  const started = Date.now();
  return bounded(BUDGET_MS, async (signal) => {
    const id = env.SSH_SESSION.newUniqueId();
    const locationHint = ALLOWED_LOCATION_HINTS.find((hint) => hint === target.locationHint);
    const stub = locationHint ? env.SSH_SESSION.get(id, { locationHint }) : env.SSH_SESSION.get(id);
    const request = new Request(`https://internal${ROUTE_MEASURE_PATH}`, {
      method: 'POST',
      // Leave room to report the DO's verified timeout within the outer deadline.
      headers: { 'x-route-deadline': String(started + BUDGET_MS - 300) },
      body: JSON.stringify({ host: target.host, port: target.port }),
      signal,
    });
    const response = await stub.fetch(request);
    if (!response.ok) return null;
    const result = await response.json<Timings | 'timeout' | null>();
    if (result === 'timeout') return 'timeout' as const;
    if (!result) return null;
    const { tcpMs, bannerMs, handlerMs } = result;
    const elapsed = Date.now() - started;
    if (
      ![tcpMs, bannerMs, handlerMs].every(Number.isSafeInteger) ||
      tcpMs < 0 ||
      tcpMs > bannerMs ||
      bannerMs > handlerMs ||
      handlerMs > BUDGET_MS ||
      elapsed > BUDGET_MS
    )
      return null;
    return { tcpMs, bannerMs, relayMs: Math.max(0, elapsed - handlerMs) };
  });
}

async function hasSshIdentification(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<boolean> {
  let line = '';
  let total = 0;
  while (total < MAX_PREAMBLE_BYTES) {
    const { value, done } = await reader.read();
    if (done || !value.length) return false;
    for (const byte of value) {
      if (++total > MAX_PREAMBLE_BYTES || line.length >= MAX_IDENTIFICATION_BYTES) return false;
      if (byte !== 10) {
        line += String.fromCharCode(byte);
      } else if (line.startsWith('SSH-')) {
        return /^SSH-(?:2\.0|1\.99)-[!-~]+(?: [ -~]*)?\r?$/.test(line);
      } else {
        line = '';
      }
    }
  }
  return false;
}

// Additional special-use ranges excluded by the Local route policy, after RDP canonicalization.
function isExcludedRouteIp(ip: string): boolean {
  if (!ip.includes(':')) {
    return ip === '168.63.129.16' || /^192\.(?:31\.196|52\.193|175\.48)\./.test(ip);
  }
  if (ip.startsWith('2620:4f:8000:')) return true;
  // ISATAP interface IDs start with 0000:5efe or 0200:5efe, even across compressed zeros.
  const [left, right] = ip.split('::');
  const head = left.split(':');
  const tail = right ? right.split(':') : [];
  const group = (i: number) => head[i] ?? tail[tail.length + i - 8] ?? '0';
  return (group(4) === '0' || group(4) === '200') && group(5) === '5efe';
}

/** Private SSHSessionDO POST only. A passive identification check, not a login or KEX. */
export async function handleRouteMeasure(request: Request): Promise<Response> {
  const started = Date.now();
  const remaining = Number(request.headers.get('x-route-deadline')) - started;
  let dialedAt: number | undefined;
  let socket: Socket | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const result = await bounded(
      remaining,
      async (signal): Promise<Timings | null> => {
        const target = (await readRdpJson(request, signal)) as Target | null;
        if (!target || typeof target.host !== 'string' || !isRdpPort(target.port)) return null;
        const { port } = target;
        const host = parseRdpDirectHost(target.host);
        if (!host || isReservedHostname(host.host) || /\.(arpa|lan|home)$/.test(host.host)) {
          return null;
        }
        const candidates =
          host.kind === 'domain' ? await resolveRdpDirectHost(host.host, signal) : [host.host];
        if (candidates.some(isExcludedRouteIp)) return null;
        const [ip] = candidates;
        const { connect } = await import('cloudflare:sockets');
        signal.throwIfAborted();
        const dialed = Date.now();
        dialedAt = dialed;
        socket = connect({ hostname: ip.includes(':') ? `[${ip}]` : ip, port });
        void socket.closed.catch(() => {});
        await socket.opened;
        signal.throwIfAborted();
        const tcpMs = Date.now() - dialed;
        reader = socket.readable.getReader();
        if (!(await hasSshIdentification(reader))) return null;
        const finished = Date.now();
        return { tcpMs, bannerMs: finished - dialed, handlerMs: finished - started };
      },
      request.signal,
      // A slow DO start, DNS timeout, policy rejection or aborted request
      // must never count as a timeout on the validated public SSH endpoint.
      () => dialedAt !== undefined && Date.now() - dialedAt >= 2000
    );
    return Response.json(result);
  } finally {
    void reader?.cancel().catch(() => {});
    void socket?.close().catch(() => {});
    reader?.releaseLock();
  }
}
