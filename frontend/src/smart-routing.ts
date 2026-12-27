import { isHostKeyFingerprint } from '../../src/known-hosts-schema';
import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { parseRdpDirectHost } from '../../src/rdp-schema';
import { routeDecode, routeEncode, type RouteBox } from '../../src/route-auth';
import type { RouteSample, RouteTarget, RouteTicket } from '../../src/route-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';
import { t } from './i18n';
import { supportsLocalDevice } from './local-platform';
import { BridgedLocalSocket, canCheckLocalSilently } from './local-setup';
import { RouteQuality } from './route-quality';
import type { ServerConfig } from './server-list';

interface Candidate {
  id: number;
  key: string;
  ordinal: number;
  requestedUntil: number;
}
class RouteDenied extends Error {}
class ProbeError extends Error {
  constructor(readonly reason: 'local-permission' | 'component' | 'no-permit' | 'rate-limit') {
    super();
  }
}
function routeError(error: unknown) {
  if (error instanceof ProbeError) return error.reason;
  if (error instanceof RouteDenied) return 'denied';
  return 'unavailable';
}
interface Issued {
  ticket: RouteTicket;
  keyType?: string;
  idleMs?: number;
}
interface Connected {
  box?: RouteBox;
  loginToken?: string;
  agentToken: string;
  sessionId: string;
}
const encoder = new TextEncoder();
const unavailable = () => new Error(t('terminal.connectionError'));
const hash = async (key: string) =>
  routeEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key))));
const eligible = (row: ServerConfig) =>
  isHostKeyFingerprint(row.route_fingerprint) &&
  !row.jump_server_id &&
  !row.cf_ssh_ca_team &&
  row.transport_type !== 'cf_tunnel' &&
  !isRestrictedTcpPort(row.port) &&
  !!parseRdpDirectHost(row.host);
const revision = (row: ServerConfig) =>
  hash(
    JSON.stringify([
      row.id,
      row.host,
      row.port,
      row.username,
      row.auth_method,
      row.credential_id,
      row.route_fingerprint,
      row.region || row.inferred_hint || '',
    ])
  );
function matches(ticket: RouteTicket, row: ServerConfig) {
  const target: RouteTarget = JSON.parse(
    new TextDecoder().decode(routeDecode(ticket.payload, 4096))
  );
  return (
    target.site === location.origin &&
    target.serverId === row.id &&
    target.host === row.host &&
    target.port === row.port &&
    target.fingerprint === row.route_fingerprint &&
    target.username === row.username &&
    target.authMethod === row.auth_method
  );
}

function latency(sample?: RouteSample | null) {
  if (
    !sample ||
    !Number.isFinite(sample.tcpMs) ||
    !Number.isFinite(sample.bannerMs) ||
    sample.tcpMs < 0 ||
    sample.tcpMs > sample.bannerMs ||
    sample.bannerMs > 5000 ||
    !Number.isFinite(sample.relayMs ?? 0) ||
    (sample.relayMs ?? 0) < 0
  )
    return null;
  return (sample.tcpMs + sample.bannerMs) / 2 + (sample.relayMs ?? 0);
}

/** Separate from the LAN UI. Do not trigger an OS/browser permission dialog. */
class RouteFrame {
  private frame?: HTMLIFrameElement;
  private opening?: Promise<HTMLIFrameElement>;
  constructor(private signal: AbortSignal) {
    signal.addEventListener('abort', () => this.frame?.remove(), { once: true });
  }
  // The iframe may outlive trust. Obtain a fresh, origin-bound permit on *each*
  // operation, even for warm quality data. Never send this permit to the Worker.
  async open(dial = false) {
    if (!(await canCheckLocalSilently())) throw new ProbeError('local-permission');
    if (this.signal.aborted || document.hidden || !navigator.onLine) throw unavailable();
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(dial ? 1500 : 5000)]);
    const head = await fetch(`${LOCAL_ORIGIN}/`, {
      method: 'HEAD',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
    const permit = head.headers.get('X-CloudSSH-Route-Permit');
    const features = head.headers.get('X-CloudSSH-Features')?.split(/\s+/) ?? [];
    if (
      head.status !== 204 ||
      head.headers.get('X-CloudSSH-Local') !== 'embed-v1' ||
      !features.includes('smart-route-v3') ||
      !permit ||
      !/^[\w-]{43}$/.test(permit) ||
      signal.aborted
    ) {
      throw new ProbeError(features.includes('site-trust-v1') ? 'no-permit' : 'component');
    }
    if (!this.frame?.isConnected) {
      this.opening ??= this.mount(signal).finally(() => {
        this.opening = undefined;
      });
      await this.opening;
    }
    return permit;
  }
  private async mount(signal: AbortSignal) {
    const frame = document.createElement('iframe');
    frame.hidden = frame.inert = true;
    frame.sandbox.add('allow-scripts', 'allow-same-origin');
    frame.referrerPolicy = 'origin';
    frame.src = `${LOCAL_ORIGIN}/route`;
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        frame.remove();
        reject(unavailable());
      };
      signal.addEventListener('abort', cancel, { once: true });
      const ready = (event: MessageEvent) => {
        if (
          event.origin !== LOCAL_ORIGIN ||
          event.source !== frame.contentWindow ||
          event.data?.type !== 'cloudssh-route-ready'
        )
          return;
        signal.removeEventListener('abort', cancel);
        window.removeEventListener('message', ready);
        resolve();
      };
      window.addEventListener('message', ready, { signal });
      document.body.append(frame);
    });
    this.frame = frame;
    return frame;
  }
  channel(action: 'measure' | 'dial', permit: string) {
    if (!this.frame?.contentWindow || this.signal.aborted) throw unavailable();
    const { port1, port2 } = new MessageChannel();
    this.frame.contentWindow.postMessage({ action, permit }, LOCAL_ORIGIN, [port2]);
    return port1;
  }
}

// The page only carries opaque SSH bytes and the sealed handoff after rekey.
// The one-use capability stays out of URLs, storage and the loopback frame.
function relayLogin(id: number, token: string, port: MessagePort): () => void {
  const ws = new WebSocket(`wss://${location.host}/api/servers/${id}/route-login`, [
    'cloudssh-login-v2',
    `route.${token}`,
  ]);
  ws.binaryType = 'arraybuffer';
  let completed = false;
  const close = () => {
    port.close();
    ws.close();
  };
  ws.onmessage = ({ data }) => {
    if (completed) return;
    if (typeof data === 'string') {
      try {
        completed = JSON.parse(data).type === 'route_handoff';
      } catch {
        ws.close();
        return;
      }
    }
    port.postMessage(data);
  };
  ws.onclose = ({ code }) => {
    if (!completed) port.postMessage({ kind: 'login_closed', code });
    port.close();
  };
  port.onmessage = ({ data }) => {
    if (ws.readyState === WebSocket.OPEN && !completed) ws.send(data);
  };
  return close;
}

export class SmartRouting {
  private candidates = new Map<number, Candidate>();
  private quality?: RouteQuality;
  private frame: RouteFrame;
  private loaded: Promise<void>;
  private generation = 0;
  private network = 0;
  private measuring?: { entry?: Candidate; done: Promise<void> };
  private nextProbe = 0;
  private ordinal = 0;
  private listed = false;
  private ready = false;
  private retry = 0;
  private sessions = new Set<BridgedLocalSocket>();
  private next = new Map<number, number>();

  static create(scope: string, rows: () => ServerConfig[], signal: AbortSignal, debug = false) {
    if (location.protocol !== 'https:' || !supportsLocalDevice() || !crypto.subtle) return;
    return new SmartRouting(scope, rows, signal, debug);
  }

  private constructor(
    scope: string,
    private rows: () => ServerConfig[],
    private signal: AbortSignal,
    private readonly debug: boolean
  ) {
    this.frame = new RouteFrame(signal);
    this.loaded = hash(scope).then(async (digest) => {
      if (signal.aborted) return;
      this.quality = new RouteQuality(digest);
      await this.quality.load();
    });
    const reset = () => {
      this.network++;
      this.quality?.resetNetwork();
      this.next.clear();
      this.retry = 0;
    };
    const connection = (
      navigator as Navigator & {
        connection?: EventTarget & { type?: string; effectiveType?: string };
      }
    ).connection;
    let networkKind = connection?.type ?? connection?.effectiveType;
    connection?.addEventListener(
      'change',
      () => {
        const kind = connection.type ?? connection.effectiveType;
        if (kind !== networkKind) {
          networkKind = kind;
          reset();
        }
      },
      { signal }
    );
    window.addEventListener('online', reset, { signal });
    window.addEventListener(
      'cloudssh:site-trust-changed',
      () => {
        this.network++;
        this.ready = false;
        this.retry = 0;
        this.next.clear();
        void this.collectDue();
      },
      { signal }
    );
    document.addEventListener('visibilitychange', () => void this.collectDue(), { signal });
    const timer = setInterval(() => void this.collectDue(), 8000);
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer);
        this.quality?.dispose();
        for (const session of this.sessions) session.close();
      },
      { once: true }
    );
  }

  async refresh() {
    const generation = ++this.generation;
    this.listed = false;
    if (!this.rows().length) {
      this.candidates.clear();
      this.next.clear();
      return;
    }
    await this.loaded;
    if (this.signal.aborted || generation !== this.generation) return;
    const entries = await Promise.all(
      this.rows()
        .filter(eligible)
        .map(async (row) => {
          const old = this.candidates.get(row.id);
          const key = await revision(row);
          return old?.key === key
            ? old
            : { id: row.id, key, ordinal: ++this.ordinal, requestedUntil: 0 };
        })
    );
    if (this.signal.aborted || generation !== this.generation) return;
    const next = new Map(entries.map((entry) => [entry.id, entry]));
    for (const [id, old] of this.candidates) {
      if (next.get(id) !== old) this.next.delete(id);
    }
    this.candidates = next;
    this.quality?.retain(entries.map((entry) => entry.key));
    this.listed = true;
    void this.collectDue();
  }

  private async api<T>(
    id: number,
    action: string,
    fields: Record<string, unknown> = {}
  ): Promise<T> {
    const response = await fetch(`/api/servers/${id}/route`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      redirect: 'error',
      body: JSON.stringify({ action, ...fields }),
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      if ([401, 403, 409].includes(response.status)) throw new RouteDenied(t('routing.denied'));
      if (response.status === 429) throw new ProbeError('rate-limit');
      throw unavailable();
    }
    return response.json();
  }

  // Do not log server IDs, target details, fingerprints, tokens, or caught errors.
  private trace(
    event: 'probe' | 'connect' | 'connected' | 'skip',
    entry?: Candidate,
    reason?: string,
    local?: boolean
  ) {
    if (!this.debug) return;
    const choice = entry && this.quality?.decision(entry.key);
    console.info('[CloudSSH route]', {
      event,
      target: entry ? `#${entry.ordinal}` : undefined,
      route: (local ?? choice?.prefer) ? 'local' : 'worker',
      reason: reason ?? choice?.reason ?? 'not-ready',
      ...(entry ? this.quality?.diagnostics(entry.key) : {}),
    });
  }

  // All background and click-triggered observations share one queue, one
  // in-flight pair and the same per-account and per-server rate limits.
  private collectDue(clicked?: Candidate): Promise<void> | undefined {
    const quality = this.quality;
    const now = Date.now();
    if (
      !quality ||
      !this.listed ||
      !this.candidates.size ||
      this.signal.aborted ||
      document.hidden ||
      !navigator.onLine ||
      this.retry > now
    )
      return;
    if (this.measuring) {
      return this.measuring.entry === clicked ? this.measuring.done : undefined;
    }
    const due = (item: Candidate) => (this.next.get(item.id) ?? 0) <= now && quality.due(item.key);
    if (clicked && !due(clicked)) return;
    const entry =
      clicked ??
      [...this.candidates.values()]
        .filter(due)
        .sort((a, b) => this.rankServer(b, now) - this.rankServer(a, now))[0];
    // A warm cache still needs a live isolated transport, not an extra target probe.
    if (
      !entry &&
      (this.ready || ![...this.candidates.values()].some((item) => quality.prefer(item.key)))
    )
      return;
    if (entry && now < this.nextProbe) return;
    const done = this.collect(entry, quality).finally(() => {
      this.measuring = undefined;
    });
    this.measuring = { entry, done };
    return done;
  }

  private async collect(entry: Candidate | undefined, quality: RouteQuality) {
    const network = this.network;
    let permit: string | undefined;
    let attempted = false;
    try {
      permit = await this.frame.open();
      if (network !== this.network || this.signal.aborted) return;
      this.ready = true;
      if (
        !entry ||
        !this.listed ||
        document.hidden ||
        !navigator.onLine ||
        this.candidates.get(entry.id) !== entry
      )
        return;
      // Keep a rolling gap even if focus events, list reloads and clicks coincide.
      this.nextProbe = Date.now() + 6100;
      attempted = true;
      const [local, worker, timedOut] = await this.measurePair(entry, permit);
      if (
        this.listed &&
        !this.signal.aborted &&
        !document.hidden &&
        navigator.onLine &&
        network === this.network &&
        this.candidates.get(entry.id) === entry
      ) {
        quality.recordPair(entry.key, local, worker, timedOut);
        this.trace('probe', entry);
      }
    } catch (error) {
      if (this.signal.aborted || network !== this.network) return;
      if (!permit) {
        this.ready = false;
        this.retry = Date.now() + 60000;
      }
      this.trace('skip', entry, routeError(error), false);
    } finally {
      if (entry && attempted && network === this.network && this.candidates.get(entry.id) === entry)
        this.next.set(entry.id, Date.now() + 60000);
    }
  }

  private rankServer(entry: Candidate, now: number) {
    if (entry.requestedUntil > now) return 1e14 + entry.requestedUntil;
    return (
      (document.getElementById(`card-${entry.id}`) ? 1e13 : 0) +
      (this.rows().find((item) => item.id === entry.id)?.last_connected_at || 0)
    );
  }

  private async measurePair(
    { id, key }: Candidate,
    permit: string
  ): Promise<[number | null, number | null, boolean]> {
    const port = this.frame.channel('measure', permit);
    let comparison: Promise<number | 'timeout' | null> | undefined;
    let finished = false;
    const local = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        finish();
        resolve(null);
      }, 10500);
      const finish = () => {
        finished = true;
        clearTimeout(timer);
        port.close();
      };
      port.onmessage = async ({ data }) => {
        if (data.kind === 'nonce') {
          try {
            if (
              !this.listed ||
              this.candidates.get(id)?.key !== key ||
              document.hidden ||
              !navigator.onLine
            ) {
              throw unavailable();
            }
            const { ticket } = await this.api<Issued>(id, 'measure', { nonce: data.nonce });
            const row = this.rows().find((row) => row.id === id);
            if (
              finished ||
              !this.listed ||
              document.hidden ||
              !navigator.onLine ||
              this.candidates.get(id)?.key !== key ||
              !row ||
              !matches(ticket, row)
            )
              throw unavailable();
            port.postMessage({ kind: 'ticket', ticket });
            const started = performance.now();
            comparison = this.api<{
              sample: RouteSample | null;
              processingMs: number;
              timedOut?: true;
            }>(id, 'measurePair', { ticketId: ticket.signature })
              .then(({ sample, processingMs, timedOut }) => {
                if (!Number.isFinite(processingMs) || processingMs < 0) return null;
                if (timedOut === true && sample === null) return 'timeout' as const;
                const measured = latency(sample);
                return measured === null
                  ? null
                  : measured + Math.max(0, performance.now() - started - processingMs);
              })
              .catch(() => null);
          } catch (error) {
            finish();
            reject(error);
          }
        } else {
          finish();
          resolve(data.kind === 'sample' ? latency(data) : null);
        }
      };
    });
    const worker = comparison ? await comparison : null;
    return [local, worker === 'timeout' ? null : worker, worker === 'timeout'];
  }

  /** Only a failure before TCP/KEX may transparently select Worker. Never retry userauth. */
  async connect(row: ServerConfig): Promise<BridgedLocalSocket | null> {
    const entry = this.candidates.get(row.id);
    const quality = this.quality;
    if (!entry || !this.listed || !quality || !eligible(row)) {
      const reason = isHostKeyFingerprint(row.route_fingerprint)
        ? 'ineligible'
        : 'missing-fingerprint';
      this.trace('connect', entry, this.listed ? reason : 'not-ready', false);
      return null;
    }
    const { id, key } = entry;
    const network = this.network;
    const withdrawn = () =>
      this.signal.aborted || !this.listed || this.candidates.get(id) !== entry;
    if (key !== (await revision(row)) || withdrawn()) {
      this.trace('connect', entry, 'changed', false);
      return null;
    }
    entry.requestedUntil = Date.now() + 4 * 60000;
    if (!quality.prefer(key)) {
      const pending = this.collectDue(entry);
      if (pending && quality.canConfirm(key)) {
        // Do not wait on a stalled frame/API, or on a different target.
        await Promise.race([pending, new Promise<void>((resolve) => setTimeout(resolve, 1200))]);
      }
    }
    if (withdrawn()) throw new RouteDenied(t('routing.denied'));
    if (network !== this.network || !quality.prefer(key) || this.retry > Date.now()) {
      this.trace(
        'connect',
        entry,
        this.retry > Date.now() ? 'component-backoff' : undefined,
        false
      );
      return null;
    }
    // A cached choice is not authority. Every dial still requires a fresh permit.
    const permit = await this.frame.open(true).catch((error) => {
      this.trace('connect', entry, routeError(error), false);
      return null;
    });
    if (withdrawn()) throw new RouteDenied(t('routing.denied'));
    if (!permit) {
      this.ready = false;
      return null;
    }
    if (network !== this.network || !quality.prefer(key)) {
      this.trace('connect', entry, 'recheck', false);
      return null;
    }
    this.trace('connect', entry);
    const port = this.frame.channel('dial', permit);
    return new Promise((resolve, reject) => {
      let opened = false;
      let settled = false;
      let ticket: RouteTicket | undefined;
      let device: string | undefined;
      let connection: Connected | undefined;
      const release = () => {
        if (!this.signal.aborted && connection) {
          void this.api(id, 'release', { agentToken: connection.agentToken }).catch(() => {});
        }
      };
      const cancel = () => stop(false);
      const timer = setTimeout(cancel, 25000);
      const done = () => {
        settled = true;
        clearTimeout(timer);
        this.signal.removeEventListener('abort', cancel);
        port.close();
      };
      const stop = (denied: boolean) => {
        if (settled) return;
        port.postMessage({ kind: 'cancel' });
        done();
        release();
        if (denied || withdrawn()) {
          this.trace('skip', entry, 'identity-or-denied', true);
          return reject(new RouteDenied(t('routing.denied')));
        }
        this.quality?.failure(key, 'local');
        this.trace('skip', entry, opened ? 'network-after-open' : 'network-fallback', opened);
        // After TCP has opened, leave a new login to an explicit user action.
        if (opened) reject(new Error(t('terminal.connectionError')));
        else resolve(null);
      };
      this.signal.addEventListener('abort', cancel, { once: true });
      port.onmessage = async ({ data, ports }) => {
        if (settled) return;
        if (withdrawn()) {
          ports[0]?.postMessage({ kind: 'close', channel: 0 });
          ports[0]?.close();
          return stop(true);
        }
        try {
          if (data.kind === 'nonce') {
            device = data.device;
            const issued = await this.api<Issued>(id, 'dial', { device, nonce: data.nonce });
            if (settled || withdrawn() || !matches(issued.ticket, row)) return stop(true);
            ticket = issued.ticket;
            port.postMessage({ kind: 'ticket', ...issued });
          } else if (data.kind === 'connected') opened = true;
          else if (data.kind === 'proof' && ticket && opened) {
            connection = await this.api<Connected>(id, 'authenticate', {
              ticketId: ticket.signature,
              device,
              attestation: data.attestation,
              proof: data.proof,
            });
            if (settled) return release();
            if (withdrawn()) return stop(true);
            port.postMessage({ kind: 'authenticated', box: connection.box });
          } else if (
            data.kind === 'ready' &&
            connection &&
            ports.length === (connection.loginToken ? 2 : 1)
          ) {
            const { agentToken, sessionId, loginToken } = connection;
            const closeLogin = loginToken ? relayLogin(id, loginToken, ports[1]) : undefined;
            const socket = new BridgedLocalSocket(
              ports[0],
              () => {
                closeLogin?.();
                this.sessions.delete(socket);
                release();
              },
              { routeKey: key, agentToken, sessionId }
            );
            this.sessions.add(socket);
            this.trace('connected', entry, 'direct', true);
            done();
            resolve(socket);
          } else stop(data.reason === 'identity' || data.kind !== 'failed');
        } catch (error) {
          stop(error instanceof RouteDenied);
        }
      };
    });
  }

  routeObserver(id: number, direct: boolean) {
    const key = this.candidates.get(id)?.key;
    if (!key) return;
    const route = direct ? 'local' : 'worker';
    const current = () => (this.candidates.get(id)?.key === key ? this.quality : undefined);
    return {
      rtt: (ms: number) => current()?.sample(key, route, ms),
      failure: () => current()?.failure(key, route),
      transfer: (bytes: number, ms: number, direction: 'upload' | 'download') =>
        current()?.transfer(key, route, bytes, ms, direction),
    };
  }
}
