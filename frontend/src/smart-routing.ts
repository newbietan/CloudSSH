import { isHostKeyFingerprint } from '../../src/known-hosts-schema';
import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { parseRdpDirectHost } from '../../src/rdp-schema';
import { type RouteBox, routeDecode, routeEncode } from '../../src/route-auth';
import type { RouteSample, RouteTarget, RouteTicket } from '../../src/route-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';
import { t } from './i18n';
import {
  activeLocalClick,
  forgetRememberedLocal,
  hasLocalEvidence,
  isSmartRoutingDisabled,
  type LocalAccessBlock,
  localAccessBlock,
  mayRequestLocalAccess,
  pendingLocalPermission,
  probeLocal,
  readRoutePermit,
  smartRoutingOptOutKey,
} from './local-access';
import { supportsLocalDevice } from './local-platform';
import { BridgedLocalSocket } from './local-setup';
import { readLocalSite } from './local-trust-guide';
import { checkRouteAccess, type RouteAccessDecision } from './route-access';
import { FIRST_GAIN_MS, quickLocal, RouteQuality } from './route-quality';
import type { ServerConfig } from './server-list';

const optOutKey = smartRoutingOptOutKey;
const maxCooldownKeys = 64;

function readCooldowns(storageKey: string, now: number): Record<string, number> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const active: Record<string, number> = {};
    for (const [key, until] of Object.entries(parsed)) {
      if (typeof until === 'number' && Number.isFinite(until) && until > now && until <= now + 65000) {
        active[key] = until;
      }
    }
    return active;
  } catch {
    return {};
  }
}

function writeCooldown(
  storageKey: string,
  key: string,
  until: number,
  now: number,
  overwrite = false
) {
  try {
    const active = readCooldowns(storageKey, now);
    active[key] = overwrite ? until : Math.max(active[key] ?? 0, until);
    const entries = Object.entries(active)
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxCooldownKeys);
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage is optional.
  }
}

interface Candidate {
  id: number;
  key: string;
  ordinal: number;
  requestedUntil: number;
}

class RouteDenied extends Error {}
class ProbeError extends Error {
  constructor(
    readonly reason: LocalAccessBlock | 'component' | 'no-permit' | 'rate-limit',
    readonly retryAfterMs?: number
  ) {
    super();
  }
}
function routeError(error: unknown) {
  if (error instanceof ProbeError) return error.reason;
  if (error instanceof RouteDenied) return 'denied';
  return 'unavailable';
}
interface Measurement {
  local: number | null;
  worker: number | null;
  timedOut: boolean;
  edge?: string;
  pairedEdge?: string;
}
class ProbeProgress {
  permitted = false;
  fastLocal = false;
  localDone = false;
  // Stop waiting as soon as either leg rules out a first-pair win. The
  // measurement itself still completes and consumes its ordinary budget.
  decline!: () => void;
  readonly declined = new Promise<void>((resolve) => {
    this.decline = resolve;
  });
}
interface Probe {
  entry?: Candidate;
  progress: ProbeProgress;
  done: Promise<void>;
}

async function waitForProbe(probe: Probe, mode: 'first' | 'confirm' | 'repeat') {
  // Only spend more time once Local has proved available. The full pair,
  // never the elapsed wait or a missing result, decides the actual route.
  const { done, progress } = probe;
  const settled = mode === 'first' ? Promise.race([done, progress.declined]) : done;
  const wait = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
    });
    try {
      return await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  if (!(await wait(1200)) || mode === 'repeat' || !progress.permitted) return;
  if (progress.localDone && !progress.fastLocal) return;
  // A slow ticket can precede a fast local banner. Give the Worker leg
  // its own bounded window only after a successful, fast local result.
  if (!progress.fastLocal && !(await wait(1500))) return;
  if (progress.fastLocal) await wait(3000);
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
const checkInterval = 60_000;
const wakeInterval = 10_000;

function pathMarker(headers: Headers) {
  const tag = headers.get('X-CloudSSH-Network');
  return tag && /^[\w-]{43}$/.test(tag) ? tag : '';
}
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

/** Measurement and dial operations are always silent, even on the foreground path. */
class RouteFrame {
  private frame?: HTMLIFrameElement;
  private opening?: Promise<HTMLIFrameElement>;
  constructor(
    lifetime: AbortSignal,
    private signal: AbortSignal
  ) {
    // Existing sockets still need the frame after opting out in another tab.
    lifetime.addEventListener('abort', () => this.frame?.remove(), { once: true });
  }
  // The iframe may outlive trust. Obtain a fresh, origin-bound permit on *each*
  // operation, even for warm quality data. Never send this permit to the Worker.
  async open(dial = false, checkOnly = false) {
    const blocked = await localAccessBlock();
    if (blocked) throw new ProbeError(blocked);
    if (this.signal.aborted || document.hidden || !navigator.onLine) throw unavailable();
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(dial ? 1500 : 5000)]);
    const head = await probeLocal(signal, 'connect');
    if (signal.aborted || document.hidden || !navigator.onLine) throw unavailable();
    const permit = readRoutePermit(head);
    if (!permit) {
      const site =
        head.status === 204 && head.headers.get('X-CloudSSH-Local') === 'embed-v1'
          ? readLocalSite(head.headers)
          : null;
      throw new ProbeError(site && !site.trusted ? 'no-permit' : 'component');
    }
    if (!checkOnly && !this.frame?.isConnected) {
      this.opening ??= this.mount(signal).finally(() => {
        this.opening = undefined;
      });
      await this.opening;
    }
    return { permit, marker: pathMarker(head.headers) };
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
  private cooldownKey?: string;
  private frame: RouteFrame;
  private loaded: Promise<void>;
  private generation = 0;
  private network = 0;
  private measuring?: Probe;
  private relayTail?: Probe;
  private nextProbe = 0;
  private nextBackground = 0;
  private reservations: number[] = [];
  private firstList = true;
  private reserveUntil = 0;
  private hint?: { id: number; until: number };
  private ordinal = 0;
  private listed = false;
  private lastCheck = -Infinity;
  private suspended = 0;
  private retry = 0;
  private accessBlock?: 'prompt' | 'browser';
  private guided = false;
  private authorizing = false;
  // Stop new route work independently of the lifetime of open SSH sessions.
  private readonly disabled = new AbortController();
  private readonly routing: AbortSignal;
  onAccessNeeded?: (signal: AbortSignal) => Promise<RouteAccessDecision>;
  private openingDials = 0;
  private sessions = new Set<BridgedLocalSocket>();
  private next = new Map<number, number>();

  static create(scope: string, rows: () => ServerConfig[], signal: AbortSignal, debug = false) {
    if (
      location.protocol !== 'https:' ||
      !supportsLocalDevice() ||
      !crypto.subtle ||
      isSmartRoutingDisabled()
    )
      return;
    return new SmartRouting(scope, rows, signal, debug);
  }

  isActive() {
    return !this.routing.aborted;
  }

  private constructor(
    scope: string,
    private rows: () => ServerConfig[],
    private signal: AbortSignal,
    private readonly debug: boolean
  ) {
    const routing = AbortSignal.any([signal, this.disabled.signal]);
    this.routing = routing;
    this.frame = new RouteFrame(signal, routing);
    window.addEventListener(
      'storage',
      (event) => {
        if (event.key === optOutKey && event.newValue === 'true') this.disable();
      },
      { signal: routing }
    );
    this.loaded = hash(scope).then(async (digest) => {
      if (routing.aborted) return;
      this.cooldownKey = `cloudssh-route-cooldown:${digest}`;
      // Retire per-server preferences without applying them.
      try {
        localStorage.removeItem(`cloudssh-route-preference:${digest}`);
      } catch {
        // Storage is optional.
      }
      this.quality = new RouteQuality(digest);
      await this.quality.load();
    });
    const reset = () => {
      this.quality?.resetNetwork();
      this.changed('browser-network-changed');
      void this.collectDue();
    };
    const resume = () => {
      if (document.hidden || !navigator.onLine) this.suspended++;
      else void this.collectDue(undefined, true);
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
        if (kind === networkKind) return resume();
        networkKind = kind;
        reset();
      },
      { signal: routing }
    );
    window.addEventListener('online', reset, { signal: routing });
    window.addEventListener('offline', resume, { signal: routing });
    window.addEventListener('focus', resume, { signal: routing });
    window.addEventListener('pageshow', resume, { signal: routing });
    const resumeLocal = async () => {
      // A silent check might still be about to set the component cooldown.
      await this.measuring?.done;
      if ((!this.retry && !this.accessBlock) || routing.aborted) return;
      this.retry = 0;
      this.accessBlock = undefined;
      this.lastCheck = -Infinity;
      void this.collectDue();
    };
    const recheck = (event: Event) => {
      const trust = event.type === 'cloudssh:site-trust-changed';
      // The browser may announce a grant during the very HEAD that asked
      // for it. Don't invalidate that probe. Revocation still cancels it.
      if (
        !trust &&
        (this.measuring || this.openingDials || this.authorizing) &&
        (event as CustomEvent).detail?.granted === true
      ) {
        this.trace('network', undefined, 'permission-changed', false);
        void resumeLocal();
        return;
      }
      this.changed(trust ? 'trust-changed' : 'permission-changed');
      void this.collectDue();
    };
    window.addEventListener('cloudssh:site-trust-changed', recheck, { signal: routing });
    window.addEventListener('cloudssh:local-permission-changed', recheck, { signal: routing });
    window.addEventListener('cloudssh:local-device-ready', resumeLocal, { signal: routing });
    document.addEventListener('visibilitychange', resume, { signal: routing });
    const timer = setInterval(() => void this.collectDue(), 8000);
    routing.addEventListener(
      'abort',
      () => {
        clearInterval(timer);
        this.quality?.dispose();
      },
      { once: true }
    );
    signal.addEventListener(
      'abort',
      () => {
        for (const session of this.sessions) session.close();
      },
      { once: true }
    );
  }

  private disable() {
    this.disabled.abort();
    this.network++;
  }

  private deferAccess(reason: string) {
    this.accessBlock = undefined;
    if (mayRequestLocalAccess(reason)) this.accessBlock = 'prompt';
    else if (reason.endsWith('-denied')) this.accessBlock = 'browser';
    this.retry = Date.now() + 60000;
  }

  private changed(reason: string) {
    this.network++;
    this.retry = 0;
    this.accessBlock = undefined;
    this.lastCheck = -Infinity;
    // Keep both measurement budgets and every open SSH/SFTP stream intact.
    this.trace('network', undefined, reason, false);
  }

  private observe(source: 'local' | 'edge', marker: string) {
    if (this.quality?.observePath(source, marker)) {
      this.changed(source === 'local' ? 'local-path-changed' : 'edge-path-changed');
    }
  }

  // A hover or keyboard focus only ranks already permitted background work.
  // It never initiates a request or passes activation to a later task.
  prioritize(id: number) {
    this.hint = { id, until: Date.now() + 5000 };
  }

  private sharedCooldown(key: string, now: number) {
    if (!this.cooldownKey) return 0;
    return readCooldowns(this.cooldownKey, now)[key] ?? 0;
  }

  private recordCooldown(key: string, until: number, now = Date.now(), overwrite = false) {
    if (!this.cooldownKey) return;
    writeCooldown(this.cooldownKey, key, until, now, overwrite);
  }

  async refresh() {
    if (this.routing.aborted) return;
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
            : {
                id: row.id,
                key,
                ordinal: ++this.ordinal,
                requestedUntil: 0,
              };
        })
    );
    if (this.signal.aborted || generation !== this.generation) return;
    const next = new Map(entries.map((entry) => [entry.id, entry]));
    for (const [id, old] of this.candidates) {
      if (next.get(id) !== old) this.next.delete(id);
    }
    // Carry the one-minute guard across reloads, network changes and sibling
    // tabs so refreshes do not collide with the server's 55-second per-target limit.
    const now = Date.now();
    const shared = this.cooldownKey ? readCooldowns(this.cooldownKey, now) : {};
    for (const entry of entries) {
      const last = this.quality?.lastProbe(entry.key);
      const localUntil = last && last <= now ? last + 60000 : 0;
      const until = Math.max(this.next.get(entry.id) ?? 0, localUntil, shared[entry.key] ?? 0);
      if (until > now) this.next.set(entry.id, until);
    }
    this.candidates = next;
    this.quality?.retain(entries.map((entry) => entry.key));
    this.listed = true;
    // Don't spend the first global slot on an arbitrary card while the user
    // is choosing. A single target can always be joined, so start it now.
    if (this.firstList && entries.length) {
      this.firstList = false;
      if (entries.length > 1) {
        this.reserveUntil = Date.now() + 3200;
        const idle = setTimeout(() => void this.collectDue(), 3200);
        this.routing.addEventListener('abort', () => clearTimeout(idle), { once: true });
      }
    }
    void this.collectDue();
  }

  private async api<T>(
    id: number,
    action: string,
    fields: Record<string, unknown> = {}
  ): Promise<{ value: T; marker: string }> {
    const response = await fetch(`/api/servers/${id}/route`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      redirect: 'error',
      body: JSON.stringify({ action, ...fields }),
      signal: AbortSignal.any([
        this.signal,
        AbortSignal.timeout(action === 'network' ? 4000 : 8000),
      ]),
    });
    if (!response.ok) {
      if ([401, 403, 409].includes(response.status)) throw new RouteDenied(t('routing.denied'));
      if (response.status === 429) {
        const retryAfter = Number(response.headers?.get('Retry-After'));
        const retryAfterMs =
          Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60
            ? Math.ceil(retryAfter) * 1000
            : 60000;
        throw new ProbeError('rate-limit', retryAfterMs);
      }
      throw unavailable();
    }
    const value = response.status === 204 ? undefined : await response.json();
    return { value: value as T, marker: pathMarker(response.headers) };
  }

  // Do not log server IDs, target details, fingerprints, tokens, or caught errors.
  private trace(
    event: 'probe' | 'connect' | 'connected' | 'skip' | 'network' | 'access',
    entry?: Candidate,
    reason?: string,
    local?: boolean
  ) {
    if (!this.debug) return;
    const choice = entry && this.quality?.decision(entry.key);
    const timing = entry && this.quality?.diagnostics(entry.key);
    if (timing)
      timing.retrySeconds = Math.max(
        timing.retrySeconds,
        Math.ceil((this.retry - Date.now()) / 1000)
      );
    console.info('[CloudSSH route]', {
      event,
      target: entry ? `#${entry.ordinal}` : undefined,
      route: (local ?? choice?.prefer) ? 'local' : 'worker',
      reason: reason ?? choice?.reason ?? 'not-ready',
      ...timing,
    });
  }

  // All observations share one queue and one local probe. A completed local
  // leg can leave one slow relay response draining behind an active click.
  private collectDue(clicked?: Candidate, wake = false, interactive = false): Probe | undefined {
    const quality = this.quality;
    const now = Date.now();
    if (
      !quality ||
      this.authorizing ||
      this.routing.aborted ||
      !this.listed ||
      !this.candidates.size ||
      document.hidden ||
      !navigator.onLine ||
      this.retry > now
    )
      return;
    if (clicked && this.relayTail?.entry === clicked) return this.relayTail;
    if (this.measuring) {
      if (this.measuring.entry === clicked) return this.measuring;
      if (!interactive || this.relayTail || !this.measuring.progress.localDone) return;
    }
    if (now < this.reserveUntil && !interactive) return;
    const due = (item: Candidate) =>
      Math.max(this.next.get(item.id) ?? 0, this.sharedCooldown(item.key, now)) <= now &&
      quality.due(item.key);
    const pool = clicked ? [clicked] : [...this.candidates.values()];
    let entry: Candidate | undefined;
    let best = -Infinity;
    for (const item of pool) {
      if (!due(item)) continue;
      const rank = this.rankServer(item, now);
      if (rank > best) {
        entry = item;
        best = rank;
      }
    }
    // Locally mirror the rolling budget (the issuer and bridge still
    // arbitrate across tabs). Reserve two of ten slots for actual clicks.
    // Preserve spacing between background probes and the bridge's global
    // one-second gap, including slow ticket issuance and failed attempts.
    this.reservations = this.reservations.filter((at) => now - at < 60000);
    if (
      entry &&
      (now < this.nextProbe ||
        (!interactive && now < this.nextBackground) ||
        this.reservations.length >= (interactive ? 10 : 8))
    )
      return;
    // No target due? Use a single lightweight path check for the entire list,
    // even if all the cached choices favor Worker. Never ping an SSH target here.
    if (!entry && now - this.lastCheck < (wake || clicked ? wakeInterval : checkInterval)) return;
    if (this.measuring) {
      if (!entry) return;
      this.relayTail = this.measuring;
    }
    const network = this.network;
    const progress = new ProbeProgress();
    const done = this.collect(entry, quality, progress, clicked ?? pool[0]).finally(() => {
      if (this.relayTail?.progress === progress) this.relayTail = undefined;
      else this.measuring = undefined;
      if (network !== this.network) void this.collectDue();
    });
    this.measuring = { entry, done, progress };
    return this.measuring;
  }

  private async collect(
    entry: Candidate | undefined,
    quality: RouteQuality,
    progress: ProbeProgress,
    fallback: Candidate
  ) {
    let network = this.network;
    const suspended = this.suspended;
    const target = entry ?? fallback;
    const current = () =>
      network === this.network &&
      suspended === this.suspended &&
      !this.signal.aborted &&
      this.listed &&
      !document.hidden &&
      navigator.onLine &&
      this.candidates.get(target.id) === target;
    let rateLimited = false;
    this.lastCheck = Date.now();
    try {
      const { permit, marker } = await this.frame.open(false, !entry);
      if (!current()) return;
      progress.permitted = true;
      this.accessBlock = undefined;
      this.observe('local', marker);
      network = this.network;
      if (!entry) {
        const check = await this.api<void>(target.id, 'network');
        if (current()) this.observe('edge', check.marker);
        return;
      }
      // Reserve before awaiting either side; never lose the guard on an epoch change.
      const started = Date.now();
      this.reservations.push(started);
      this.nextBackground = started + 6100;
      this.nextProbe = started + 1100;
      this.next.set(entry.id, started + 60000);
      this.recordCooldown(entry.key, started + 60000, started);
      const { local, worker, timedOut, edge, pairedEdge } = await this.measurePair(
        entry,
        permit,
        progress
      );
      if (!current()) return;
      if (edge !== undefined) this.observe('edge', edge);
      if (pairedEdge !== undefined && pairedEdge !== edge) {
        this.observe('edge', pairedEdge);
        return; // The two halves straddled a change. Neither is evidence.
      }
      quality.recordPair(entry.key, local, worker, timedOut);
      this.trace('probe', entry);
    } catch (error) {
      if (!current()) return;
      if (error instanceof ProbeError && error.reason === 'rate-limit' && entry) {
        rateLimited = true;
        const now = Date.now();
        const until = now + (error.retryAfterMs ?? 60000);
        this.next.set(entry.id, until);
        this.recordCooldown(entry.key, until, now, true);
      } else if (!progress.permitted) {
        this.deferAccess(routeError(error));
      }
      this.trace('skip', entry, routeError(error), false);
    } finally {
      if (suspended === this.suspended) this.lastCheck = Date.now();
      if (entry && progress.permitted && !rateLimited && this.candidates.get(entry.id) === entry) {
        const now = Date.now();
        this.next.set(entry.id, now + 60000);
        this.recordCooldown(entry.key, now + 60000, now);
      }
    }
  }

  private rankServer(entry: Candidate, now: number) {
    if (entry.requestedUntil > now) return 1e15 + entry.requestedUntil;
    if (this.hint?.id === entry.id && this.hint.until > now) return 1e14;
    // Cover unseen cards first, then oldest due time first. A visible
    // noisy target must not starve the other cards on every pass.
    const next = this.next.get(entry.id);
    if (next !== undefined) return -next;
    return (
      (document.getElementById(`card-${entry.id}`) ? 1e13 : 0) +
      (this.rows().find((item) => item.id === entry.id)?.last_connected_at || 0)
    );
  }

  private async measurePair(
    { id, key }: Candidate,
    permit: string,
    progress: ProbeProgress
  ): Promise<Measurement> {
    const network = this.network;
    const suspended = this.suspended;
    const obsolete = () => network !== this.network || suspended !== this.suspended;
    let edge: string | undefined;
    let pairedEdge: string | undefined;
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
              obsolete() ||
              !this.listed ||
              this.candidates.get(id)?.key !== key ||
              document.hidden ||
              !navigator.onLine
            ) {
              throw unavailable();
            }
            const issued = await this.api<Issued>(id, 'measure', { nonce: data.nonce });
            const { ticket } = issued.value;
            edge = issued.marker;
            const row = this.rows().find((row) => row.id === id);
            if (
              finished ||
              obsolete() ||
              !this.listed ||
              document.hidden ||
              !navigator.onLine ||
              this.candidates.get(id)?.key !== key ||
              !row ||
              !matches(ticket, row)
            )
              throw unavailable();
            this.nextProbe = Date.now() + 1100;
            port.postMessage({ kind: 'ticket', ticket });
            const started = performance.now();
            comparison = this.api<{
              sample: RouteSample | null;
              processingMs: number;
              timedOut?: true;
            }>(id, 'measurePair', { ticketId: ticket.signature })
              .then(({ value: { sample, processingMs, timedOut }, marker }) => {
                pairedEdge = marker;
                if (!Number.isFinite(processingMs) || processingMs < 0) return null;
                if (timedOut === true && sample === null) return 'timeout' as const;
                const measured = latency(sample);
                return measured === null
                  ? null
                  : measured + Math.max(0, performance.now() - started - processingMs);
              })
              .catch(() => null);
            void comparison.then((ms) => {
              if (typeof ms !== 'number' || ms < FIRST_GAIN_MS) progress.decline();
            });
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
    progress.localDone = true;
    progress.fastLocal = quickLocal(local);
    if (!progress.fastLocal) progress.decline();
    const worker = comparison ? await comparison : null;
    return {
      local,
      worker: worker === 'timeout' ? null : worker,
      timedOut: worker === 'timeout',
      edge,
      pairedEdge,
    };
  }

  /** Only a failure before TCP/KEX may transparently select Worker. Never retry userauth. */
  connect(row: ServerConfig, click?: MouseEvent): Promise<BridgedLocalSocket | null> {
    return this.attempt(row, click, false);
  }

  private async attempt(
    row: ServerConfig,
    click: MouseEvent | undefined,
    checked: boolean
  ): Promise<BridgedLocalSocket | null> {
    if (this.disabled.signal.aborted) return null;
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
    const interactive = activeLocalClick(click);
    const prefer = () => quality.prefer(key);
    const fallback = (reason?: string) => {
      this.trace('connect', entry, reason, false);
      return null;
    };
    const showAccessGuide = async (reason: string): Promise<BridgedLocalSocket | null> => {
      if (
        !interactive ||
        !this.onAccessNeeded ||
        this.guided ||
        this.disabled.signal.aborted ||
        document.hidden ||
        !navigator.onLine
      )
        return fallback(reason);
      this.guided = true;
      this.trace('access', entry, 'browser-permission', false);
      this.authorizing = true;
      let decision: RouteAccessDecision;
      try {
        decision = await this.onAccessNeeded(this.routing);
      } finally {
        this.authorizing = false;
      }
      if (decision === 'disabled') {
        forgetRememberedLocal();
        try {
          localStorage.setItem(optOutKey, 'true');
        } catch {
          // Storage may be unavailable. Honor the choice for this instance.
        }
        this.disable();
      }
      if (key !== (await revision(row)) || withdrawn()) throw new RouteDenied(t('routing.denied'));
      if (
        decision !== 'ready' ||
        this.disabled.signal.aborted ||
        document.hidden ||
        !navigator.onLine
      )
        return fallback(reason);
      this.retry = 0;
      this.accessBlock = undefined;
      this.lastCheck = -Infinity;
      this.reserveUntil = 0;
      return this.attempt(row, undefined, true);
    };
    entry.requestedUntil = Date.now() + 4 * 60000;
    // Permission is a prerequisite, not a side effect of winning a probe slot.
    // On a real Connect click with prior Local evidence, probe directly first so
    // non-blocking browsers enable silently and strict LNA browsers can show
    // their native prompt immediately. Show in-page guidance only if the browser
    // suppressed or failed to complete the native request; explicit denial or
    // a missing component stays silent.
    if (interactive && this.onAccessNeeded && !document.hidden && navigator.onLine) {
      const blocked = pendingLocalPermission() ?? (await localAccessBlock());
      if (withdrawn()) throw new RouteDenied(t('routing.denied'));
      if (blocked) {
        if (
          !mayRequestLocalAccess(blocked) ||
          !hasLocalEvidence() ||
          this.guided ||
          this.authorizing
        ) {
          return fallback(blocked);
        }
        this.trace('access', entry, 'request-access', false);
        this.authorizing = true;
        let outcome: 'ready' | 'continue' | 'browser';
        try {
          outcome = await checkRouteAccess(this.routing, click!);
        } finally {
          this.authorizing = false;
        }
        if (key !== (await revision(row)) || withdrawn())
          throw new RouteDenied(t('routing.denied'));
        if (this.disabled.signal.aborted || document.hidden || !navigator.onLine)
          return fallback(blocked);
        if (outcome === 'ready') {
          this.retry = 0;
          this.accessBlock = undefined;
          this.lastCheck = -Infinity;
          this.reserveUntil = 0;
          return this.attempt(row, undefined, true);
        }
        if (outcome === 'browser') return showAccessGuide(blocked);
        return fallback(blocked);
      }
      if (this.accessBlock) {
        this.accessBlock = undefined;
        this.retry = 0;
        this.lastCheck = -Infinity;
      }
    }
    let fallbackReason: string | undefined;
    if (!prefer()) {
      const decision = quality.pendingDecision(key, interactive || checked);
      const pending = this.collectDue(entry, false, interactive || checked);
      if (pending?.entry === entry) {
        if (decision) await waitForProbe(pending, decision);
        if (decision && (this.measuring === pending || this.relayTail === pending))
          fallbackReason = 'probe-pending';
      } else if (quality.due(key) && !pending) {
        fallbackReason = this.measuring ? 'probe-busy' : 'probe-budget';
      }
    }
    if (withdrawn()) throw new RouteDenied(t('routing.denied'));
    // An unrelated background permission skip may arrive while this click
    // joins a probe. Recheck the actual permission at the dial instead.
    const paused = this.retry > Date.now() && !(interactive && this.accessBlock === 'prompt');
    if (network !== this.network || !prefer() || paused) {
      if (network !== this.network) fallbackReason = 'recheck';
      if (paused) fallbackReason = 'component-backoff';
      return fallback(fallbackReason);
    }
    // A cached choice is not authority. Every dial still requires a fresh permit.
    const suspended = this.suspended;
    this.openingDials++;
    const fresh = await this.frame
      .open(true)
      .catch((error) => {
        const reason = routeError(error);
        if (error instanceof ProbeError && network === this.network && !withdrawn()) {
          this.deferAccess(reason);
        }
        fallbackReason = reason;
        return null;
      })
      .finally(() => {
        this.openingDials--;
      });
    if (withdrawn()) throw new RouteDenied(t('routing.denied'));
    if (!fresh) return fallback(fallbackReason);
    if (suspended !== this.suspended || document.hidden) return null;
    if (network === this.network) {
      this.retry = 0;
      this.accessBlock = undefined;
      this.observe('local', fresh.marker);
    }
    if (network !== this.network || !prefer()) {
      void this.collectDue(entry);
      this.trace('connect', entry, 'recheck', false);
      return null;
    }
    this.trace('connect', entry);
    const port = this.frame.channel('dial', fresh.permit);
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
      const stop = (denied: boolean, recheck = false) => {
        if (settled) return;
        port.postMessage({ kind: 'cancel' });
        done();
        release();
        if (denied || withdrawn()) {
          this.trace('skip', entry, 'identity-or-denied', true);
          return reject(new RouteDenied(t('routing.denied')));
        }
        if (!opened && (recheck || network !== this.network)) {
          this.trace('connect', entry, 'recheck', false);
          void this.collectDue(entry);
          return resolve(null);
        }
        if (network === this.network) this.quality?.failure(key, 'local');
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
            if (network !== this.network || suspended !== this.suspended) return stop(false, true);
            device = data.device;
            const { value: issued, marker } = await this.api<Issued>(id, 'dial', {
              device,
              nonce: data.nonce,
            });
            if (settled || withdrawn() || !matches(issued.ticket, row)) return stop(true);
            // Reuse the signed-ticket request. Do not let any ticket reach
            // the bridge before both observations agree with the chosen path.
            if (suspended !== this.suspended || document.hidden) return stop(false, true);
            if (network === this.network) this.observe('edge', marker);
            if (network !== this.network || !prefer()) return stop(false, true);
            this.lastCheck = Date.now();
            ticket = issued.ticket;
            port.postMessage({ kind: 'ticket', ...issued });
          } else if (data.kind === 'connected') opened = true;
          else if (data.kind === 'proof' && ticket && opened) {
            const authenticated = await this.api<Connected>(id, 'authenticate', {
              ticketId: ticket.signature,
              device,
              attestation: data.attestation,
              proof: data.proof,
            });
            connection = authenticated.value;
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
    if (this.disabled.signal.aborted) return;
    const key = this.candidates.get(id)?.key;
    if (!key) return;
    const route = direct ? 'local' : 'worker';
    const started = Date.now();
    const network = this.network;
    const current = () =>
      network === this.network && this.candidates.get(id)?.key === key ? this.quality : undefined;
    return {
      rtt: (ms: number) => current()?.sample(key, route, ms, started),
      failure: () => current()?.failure(key, route),
    };
  }
}
