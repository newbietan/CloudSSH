import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { parseRdpDirectHost } from '../../src/rdp-schema';
import { routeDecode, routeEncode, type RouteBox } from '../../src/route-auth';
import type { RouteSample, RouteTarget, RouteTicket } from '../../src/route-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';
import { localizedElement, t } from './i18n';
import { supportsLocalDevice } from './local-platform';
import { BridgedLocalSocket } from './local-setup';
import { createModalHeader } from './modal-ui';
import { RouteQuality } from './route-quality';
import { mountRouteSettings } from './route-settings';
import type { ServerConfig } from './server-list';
import { requestText } from './ui-feedback';

interface Grant {
  id: number;
  revision: string;
  grant: string;
  placement: string;
}
class RouteDenied extends Error {}
interface Issued {
  ticket: RouteTicket;
  keyType?: string;
  idleMs?: number;
}
interface Approved {
  device: string;
  attestation: string;
}
interface Connected {
  box: RouteBox;
  agentToken: string;
  sessionId: string;
}
const encoder = new TextEncoder();
const unavailable = () => new Error(t('routing.unavailable'));
const hash = async (key: string) =>
  routeEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key))));
const eligible = (row: ServerConfig) =>
  !row.jump_server_id &&
  !row.cf_ssh_ca_team &&
  row.transport_type !== 'cf_tunnel' &&
  !isRestrictedTcpPort(row.port) &&
  !!parseRdpDirectHost(row.host);
const revision = (row: ServerConfig) =>
  hash(
    JSON.stringify([row.id, row.host, row.port, row.username, row.auth_method, row.credential_id])
  );
const placement = (row: ServerConfig) => row.region || row.inferred_hint || '';
const targetOf = (ticket: RouteTicket): RouteTarget =>
  JSON.parse(new TextDecoder().decode(routeDecode(ticket.payload, 4096)));

function latency(sample?: RouteSample | null) {
  if (
    !sample ||
    !Number.isFinite(sample.tcpMs) ||
    !Number.isFinite(sample.bannerMs) ||
    sample.tcpMs < 0 ||
    sample.tcpMs > sample.bannerMs ||
    sample.bannerMs > 5000
  )
    return null;
  return (sample.tcpMs + sample.bannerMs) / 2 + (sample.relayMs ?? 0);
}

/** This document is not the LAN UI. No browser probe without a grant or explicit enrollment. */
class RouteFrame {
  private frame?: HTMLIFrameElement;
  private opening?: Promise<HTMLIFrameElement>;
  constructor(private signal: AbortSignal) {
    signal.addEventListener('abort', () => this.frame?.remove(), { once: true });
  }
  async open() {
    if (this.frame?.isConnected) return this.frame;
    this.opening ??= this.mount().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }
  private async mount() {
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(5000)]);
    const head = await fetch(`${LOCAL_ORIGIN}/`, {
      method: 'HEAD',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (
      head.status !== 204 ||
      head.headers.get('X-CloudSSH-Local') !== 'embed-v1' ||
      !head.headers.get('X-CloudSSH-Features')?.split(/\s+/).includes('smart-route-v1')
    )
      throw unavailable();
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
  channel(action: string, ticket?: RouteTicket) {
    if (!this.frame?.contentWindow || this.signal.aborted) throw unavailable();
    const { port1, port2 } = new MessageChannel();
    this.frame.contentWindow.postMessage({ action, ticket }, LOCAL_ORIGIN, [port2]);
    return port1;
  }
  async request(action: 'status' | 'revoke', ticket: RouteTicket): Promise<Approved | null> {
    const port = this.channel(action, ticket);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        port.close();
        reject(unavailable());
      }, 4000);
      port.onmessage = ({ data }) => {
        clearTimeout(timer);
        port.close();
        if (data.kind === 'failed') reject(unavailable());
        else
          resolve(
            data.kind === 'allowed' ? { device: data.device, attestation: data.attestation } : null
          );
      };
    });
  }
}

function awaitApproval(
  frame: RouteFrame,
  ticket: RouteTicket,
  signal: AbortSignal
): Promise<Approved | null> {
  const dialog = document.createElement('dialog');
  dialog.className = 'app-modal';
  dialog.setAttribute('aria-labelledby', 'route-approve-title');
  const panel = document.createElement('section');
  panel.className = 'app-modal__panel app-modal__inset space-y-4';
  const { header } = createModalHeader('route-approve-title', 'routing.approvalTitle', () =>
    dialog.close()
  );
  const hint = localizedElement('p', 'routing.approvalHint');
  const link = localizedElement('a', 'routing.approvalLink');
  link.href = `${LOCAL_ORIGIN}/route-approve#${encodeURIComponent(JSON.stringify(ticket))}`;
  link.rel = 'noopener';
  link.referrerPolicy = 'origin';
  link.target = '_blank';
  link.className = 'block text-primary underline';
  panel.append(header, hint, link);
  dialog.append(panel);
  document.body.append(dialog);
  dialog.showModal();
  return new Promise((resolve, reject) => {
    const abort = () => dialog.close();
    const deadline = setTimeout(() => {
      reject(new Error(t('routing.failed')));
      abort();
    }, 230_000);
    let timer: ReturnType<typeof setTimeout>;
    const checkApproval = async () => {
      try {
        const approved = !document.hidden && (await frame.request('status', ticket));
        if (!dialog.open || signal.aborted) return;
        if (approved) {
          resolve(approved);
          dialog.close();
        } else timer = setTimeout(checkApproval, 1200);
      } catch {
        reject(unavailable());
        abort();
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    dialog.onclose = () => {
      clearTimeout(deadline);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      dialog.remove();
      resolve(null);
    };
    void checkApproval();
  });
}

export class SmartRouting {
  private grants = new Map<number, Grant>();
  private quality?: RouteQuality;
  private storageKey = '';
  private frame: RouteFrame;
  private loaded: Promise<void>;
  private generation = 0;
  private network = 0;
  private measuring = false;
  private listed = false;
  private ready = false;
  private retry = 0;
  private sessions = new Set<BridgedLocalSocket>();
  private stopped = new Set<string>();
  private next = new Map<number, number>();

  static create(scope: string, rows: () => ServerConfig[], signal: AbortSignal) {
    if (location.protocol !== 'https:' || !supportsLocalDevice() || !crypto.subtle) return;
    return new SmartRouting(scope, rows, signal);
  }

  private constructor(
    scope: string,
    private rows: () => ServerConfig[],
    private signal: AbortSignal
  ) {
    this.frame = new RouteFrame(signal);
    this.loaded = hash(scope).then(async (digest) => {
      if (signal.aborted) return;
      this.storageKey = `cloudssh_routes_v1:${digest}`;
      this.quality = new RouteQuality(digest);
      this.grants = this.readGrants();
      if (this.grants.size) {
        this.quality.retain([...this.grants.values()].map((entry) => entry.grant));
        await this.quality.load();
      }
    });
    mountRouteSettings({
      signal,
      servers: () => rows().filter(eligible),
      enabled: (id) => this.grants.has(id),
      enroll: (id) => this.enroll(id),
      revoke: (id) => this.revoke(id),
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
      'storage',
      (event) => {
        if (!this.storageKey || (event.key !== this.storageKey && event.key !== null)) return;
        // A storage event can withdraw consent, never start probing another tab's newly added targets.
        const stored = this.readGrants();
        for (const item of this.grants.values()) {
          if (stored.get(item.id)?.grant !== item.grant) this.forget(item, false);
        }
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

  private readGrants() {
    const result = new Map<number, Grant>();
    try {
      const stored = JSON.parse(localStorage.getItem(this.storageKey) || '[]');
      for (const entry of stored.slice(0, 128)) {
        if (
          Number.isSafeInteger(entry?.id) &&
          /^[\w-]{43}$/.test(entry.grant) &&
          /^[\w-]{43}$/.test(entry.revision)
        ) {
          result.set(entry.id, entry);
        }
      }
    } catch {
      /* storage is optional */
    }
    return result;
  }

  private persist(entry: Grant, action: 'add' | 'update' | 'remove') {
    const stored = this.readGrants();
    if (action !== 'add' && stored.get(entry.id)?.grant !== entry.grant) return;
    if (action === 'remove') stored.delete(entry.id);
    else stored.set(entry.id, entry);
    try {
      localStorage.setItem(this.storageKey, JSON.stringify([...stored.values()]));
    } catch {
      /* this tab only */
    }
  }

  private forget(entry: Grant, persist = true) {
    if (this.grants.get(entry.id) !== entry) return;
    this.grants.delete(entry.id);
    this.next.delete(entry.id);
    this.quality?.forget(entry.grant);
    if (persist) this.persist(entry, 'remove');
  }

  async refresh() {
    const generation = ++this.generation;
    await this.loaded;
    if (this.signal.aborted || generation !== this.generation) return;
    this.listed = false;
    const entries = [...this.grants.values()];
    const rows = new Map(this.rows().map((row) => [row.id, row]));
    const stale = await Promise.all(
      entries.map(async (entry) => {
        const row = rows.get(entry.id);
        return !row || !eligible(row) || entry.revision !== (await revision(row));
      })
    );
    if (generation !== this.generation || this.signal.aborted) return;
    for (const [i, entry] of entries.entries()) {
      if (this.grants.get(entry.id) !== entry) continue;
      const row = rows.get(entry.id);
      if (!row || stale[i]) {
        this.forget(entry);
        continue;
      }
      const region = placement(row);
      if (region !== entry.placement) {
        // A region change moves the Worker leg but never changes the approved SSH identity.
        this.quality?.forget(entry.grant);
        this.next.delete(entry.id);
        const updated = { ...entry, placement: region };
        this.grants.set(entry.id, updated);
        this.persist(updated, 'update');
      }
    }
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
      if ([401, 403, 409].includes(response.status)) {
        const entry = this.grants.get(id);
        if (
          entry &&
          fields.grant === entry.grant &&
          response.status !== 401 &&
          (action === 'dial' || action === 'measure')
        )
          this.forget(entry);
        throw new RouteDenied(t(response.status === 409 ? 'routing.notPinned' : 'routing.failed'));
      }
      throw new Error(t('routing.failed'));
    }
    return response.json();
  }

  private async enroll(id: number) {
    await this.loaded;
    const row = this.rows().find((item) => item.id === id);
    if (!row || !eligible(row)) throw unavailable();
    await this.frame.open().catch(() => {
      throw unavailable();
    });
    const { ticket } = await this.api<Issued>(id, 'enroll');
    const target = targetOf(ticket);
    if (
      target.site !== location.origin ||
      target.serverId !== id ||
      target.host !== row.host ||
      target.port !== row.port ||
      target.username !== row.username
    )
      throw new Error(t('routing.failed'));
    const approval = await awaitApproval(this.frame, ticket, this.signal);
    if (!approval || this.signal.aborted) return;
    let passwordProof: string | undefined;
    if (target.authMethod === 'password') {
      const password = await requestText({
        title: t('routing.title'),
        message: t('routing.passwordProof'),
        inputType: 'password',
        required: false,
        maxLength: 4096,
      });
      if (password === null || this.signal.aborted) return;
      const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(`route-v1:${password}`),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      passwordProof = routeEncode(
        new Uint8Array(
          await crypto.subtle.sign(
            'HMAC',
            key,
            encoder.encode(`${approval.device}:${ticket.signature}`)
          )
        )
      );
    }
    const { grant } = await this.api<{ grant: string }>(id, 'activate', {
      ...approval,
      passwordProof,
      ticketId: ticket.signature,
    });
    await this.quality?.load();
    const entry = { id, grant, revision: await revision(row), placement: placement(row) };
    if (this.signal.aborted) return;
    this.grants.set(id, entry);
    this.persist(entry, 'add');
    this.ready = true;
    this.next.delete(id);
    void this.collectDue();
  }

  private async revoke(id: number) {
    const entry = this.grants.get(id);
    if (!entry) return;
    this.stopped.add(entry.grant);
    try {
      await this.api(id, 'revoke', { grant: entry.grant });
      this.forget(entry);
    } finally {
      this.stopped.delete(entry.grant);
    }
    try {
      const { ticket } = await this.api<Issued>(id, 'enroll');
      await this.frame.open();
      await this.frame.request('revoke', ticket);
    } catch {
      /* Cloud authorization is already revoked even if the service is offline. */
    }
  }

  private async collectDue() {
    const quality = this.quality;
    if (
      !quality ||
      !this.listed ||
      !this.grants.size ||
      this.measuring ||
      this.signal.aborted ||
      document.hidden ||
      !navigator.onLine ||
      this.retry > Date.now()
    )
      return;
    const entry = [...this.grants.values()]
      .filter(
        (entry) =>
          quality.due(entry.grant) &&
          !this.stopped.has(entry.grant) &&
          (this.next.get(entry.id) ?? 0) <= Date.now()
      )
      .sort((a, b) => this.rankServer(b.id) - this.rankServer(a.id))[0];
    // A warm cache still needs a live isolated transport, not an extra target probe.
    if (
      !entry &&
      (this.ready || ![...this.grants.values()].some((item) => quality.prefer(item.grant)))
    )
      return;
    const network = this.network;
    this.measuring = true;
    try {
      await this.frame.open();
      this.ready = true;
      if (!entry || this.signal.aborted || document.hidden || this.grants.get(entry.id) !== entry)
        return;
      const [local, worker] = await this.measurePair(entry);
      if (!document.hidden && network === this.network && this.grants.get(entry.id) === entry) {
        quality.recordPair(entry.grant, local, worker);
      }
    } catch {
      if (!this.ready) this.retry = Date.now() + 60000;
    } finally {
      this.measuring = false;
      if (entry && this.grants.get(entry.id) === entry) this.next.set(entry.id, Date.now() + 60000);
    }
  }

  private rankServer(id: number) {
    return (
      (document.getElementById(`card-${id}`) ? 1e13 : 0) +
      (this.rows().find((item) => item.id === id)?.last_connected_at || 0)
    );
  }

  private async measurePair({ id, grant }: Grant): Promise<[number | null, number | null]> {
    const port = this.frame.channel('measure');
    let comparison: Promise<number | null> | undefined;
    const local = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        port.close();
        resolve(null);
      }, 10500);
      const finish = () => {
        clearTimeout(timer);
        port.close();
      };
      port.onmessage = async ({ data }) => {
        if (data.kind === 'nonce') {
          try {
            const { ticket } = await this.api<Issued>(id, 'measure', { grant, nonce: data.nonce });
            if (document.hidden || this.grants.get(id)?.grant !== grant) throw unavailable();
            port.postMessage({ kind: 'ticket', ticket });
            const started = performance.now();
            comparison = this.api<{ sample: RouteSample | null; processingMs: number }>(
              id,
              'measurePair',
              { grant, ticketId: ticket.signature }
            )
              .then(({ sample, processingMs }) => {
                const measured = latency(sample);
                return measured === null
                  ? null
                  : measured + Math.max(0, performance.now() - started - processingMs);
              })
              .catch(() => null);
          } catch {
            finish();
            reject(unavailable());
          }
        } else {
          finish();
          resolve(data.kind === 'sample' ? latency(data) : null);
        }
      };
    });
    return [local, comparison ? await comparison : null];
  }

  /** Only a failure before TCP/KEX may transparently select Worker. Never retry userauth. */
  async connect(row: ServerConfig): Promise<BridgedLocalSocket | null> {
    const entry = this.grants.get(row.id);
    if (
      !entry ||
      !this.listed ||
      !eligible(row) ||
      !this.ready ||
      !this.quality?.prefer(entry.grant) ||
      entry.revision !== (await revision(row))
    )
      return null;
    const { id, grant } = entry;
    if (this.stopped.has(grant)) throw new Error(t('routing.denied'));
    const withdrawn = () =>
      this.signal.aborted || this.grants.get(id) !== entry || this.stopped.has(grant);
    if (withdrawn()) throw new RouteDenied(t('routing.denied'));
    const port = this.frame.channel('dial');
    return new Promise((resolve, reject) => {
      let opened = false;
      let settled = false;
      let ticket: RouteTicket | undefined;
      let connection: Connected | undefined;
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
        if (denied || withdrawn()) return reject(new RouteDenied(t('routing.denied')));
        this.quality?.failure(grant, 'local');
        // After TCP has opened, leave a new login to an explicit user action.
        // A transport failure is not a permanent denial of this grant.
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
            const issued = await this.api<Issued>(id, 'dial', { grant, nonce: data.nonce });
            if (settled || withdrawn()) return stop(true);
            ticket = issued.ticket;
            port.postMessage({ kind: 'ticket', ...issued });
          } else if (data.kind === 'connected') opened = true;
          else if (data.kind === 'proof' && ticket && opened) {
            connection = await this.api<Connected>(id, 'authenticate', {
              grant,
              ticketId: ticket.signature,
              device: data.device,
              attestation: data.attestation,
              proof: data.proof,
            });
            if (settled || withdrawn()) {
              if (!this.signal.aborted)
                void this.api(id, 'release', { agentToken: connection.agentToken }).catch(() => {});
              return stop(true);
            }
            port.postMessage({ kind: 'authenticated', box: connection.box });
          } else if (data.kind === 'ready' && connection && ports.length === 1) {
            const { agentToken, sessionId } = connection;
            const socket = new BridgedLocalSocket(
              ports[0],
              () => {
                this.sessions.delete(socket);
                if (!this.signal.aborted)
                  void this.api(id, 'release', { agentToken }).catch(() => {});
              },
              { routeKey: grant, agentToken, sessionId }
            );
            this.sessions.add(socket);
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
    const grant = this.grants.get(id)?.grant;
    if (!grant) return;
    const route = direct ? 'local' : 'worker';
    const current = () => (this.grants.get(id)?.grant === grant ? this.quality : undefined);
    return {
      rtt: (ms: number) => current()?.sample(grant, route, ms),
      failure: () => current()?.failure(grant, route),
      transfer: (bytes: number, ms: number, direction: 'upload' | 'download') =>
        current()?.transfer(grant, route, bytes, ms, direction),
    };
  }
}
