type Route = 'local' | 'worker';
type Pair = { at: number; local: number | null; worker: number | null; workerTimeout?: true };
type Passive = { rtt: { at: number; started?: number; value: number | null }[] };
type Path = { local?: string; edge?: string };
type History = {
  key: string;
  network: string;
  path: Path;
  updated: number;
  pairs: Pair[];
  local: Passive;
  worker: Passive;
  holdUntil: number;
  retryAt: number;
  failures?: number;
};

const MINUTE = 60_000;
const TTL = 120 * MINUTE;
const HOLD = 30 * MINUTE;
const MAX_KEYS = 128;
const WINDOW = 12;

// A coarse hint in addition to the two opaque, site-scoped path signals.
function networkHint() {
  const connection = (
    globalThis.navigator as Navigator & {
      connection?: { type?: string; effectiveType?: string };
    }
  )?.connection;
  return connection?.type ?? connection?.effectiveType ?? '';
}

function fresh<T extends { at: number }>(items: T[], now: number) {
  return items.filter((item) => item.at <= now && now - item.at < TTL).slice(-WINDOW);
}

// Both paths use the same latency model, in milliseconds. The tail already
// reflects variability; adding a jitter penalty would charge for it twice.
export function latencyStats(values: readonly number[]) {
  if (!values.length) throw new RangeError('Missing latency');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const p50 = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p90 = sorted[Math.ceil(sorted.length * 0.9) - 1];
  let ewma = values[0];
  for (let i = 1; i < values.length; i++) ewma = 0.7 * ewma + 0.3 * values[i];
  return { p50, p90, ewma, cost: 0.7 * p50 + 0.2 * ewma + 0.1 * p90 };
}

// Treat a gap within 5% (clamped to 5–12ms) as a tie. A persistent
// absolute saving still matters on long-haul paths.
function faster(a: number, b: number) {
  return b - a > Math.max(5, Math.min(12, b * 0.05));
}

function winner(local: number[], relay: number[]): Route | null {
  const a = latencyStats(local);
  const b = latencyStats(relay);
  if (faster(a.p90, b.p50)) return 'local';
  if (faster(b.p90, a.p50)) return 'worker';
  if (faster(a.cost, b.cost)) return 'local';
  if (faster(b.cost, a.cost)) return 'worker';
  return null;
}

function clearGain({ local, worker }: Pair, route: Route) {
  if (local === null || worker === null) return false;
  const [a, b] = route === 'local' ? [local, worker] : [worker, local];
  const gain = b - a;
  return gain >= 10 && (gain >= 100 || (gain >= 30 && gain >= b * 0.25) || gain >= b * 0.45);
}

function sshWinner(history: History, now: number) {
  // Require recent, real observations on BOTH paths. Never substitute a
  // banner estimate for an SSH RTT, nor use a failed connection as a delay.
  const readings = (route: Route) =>
    fresh(history[route].rtt, now)
      .filter((r) => r.at >= history.retryAt && now - r.at < 15 * MINUTE)
      .map((r) => r.value)
      .filter((ms) => ms !== null);
  const local = readings('local');
  const relay = readings('worker');
  if (local.length < 3 || relay.length < 3) return undefined;
  return winner(local, relay);
}

function recentPairs(history: History, now: number) {
  return fresh(history.pairs, now).filter((pair) => pair.at >= history.retryAt);
}

function comparable(pair: Pair) {
  return pair.worker !== null || pair.workerTimeout === true;
}

const worker = (reason: string) => ({ prefer: false, reason });
const direct = (reason: string) => ({ prefer: true, reason });

// A single pair can justify a short trial, not a stability claim or a hold.
// Both the absolute and relative bounds must hold for this one pair.
export const FIRST_GAIN_MS = 150;
export function quickLocal(ms: number | null): ms is number {
  return ms !== null && Number.isFinite(ms) && ms >= 0 && ms <= 150;
}

function evaluate(history: History, observations: Pair[], now: number) {
  const latest = observations.at(-1);
  if (!latest) return worker('collecting');
  if (!comparable(latest)) return worker('unpaired');
  const pairs = observations.filter(comparable);
  const ssh = sshWinner(history, now);
  if (ssh === 'worker') return worker('ssh-quality');

  // Admission precedes latency ranking. One complete, very large win
  // merits only a short trial, never a hold or an exception to backoff.
  if (pairs.length === 1) {
    const { at, local, worker: relay } = latest;
    if (
      now - at < 2 * MINUTE &&
      !history.retryAt &&
      quickLocal(local) &&
      relay !== null &&
      Number.isFinite(relay) &&
      relay >= 3 * local &&
      relay - local >= FIRST_GAIN_MS
    )
      return direct('first-gain');
    return worker('collecting');
  }

  const recent = pairs.slice(-2);
  const clear = recent.every((p) => clearGain(p, 'local'));
  if (!clear && pairs.length < 3) return worker('collecting');
  // Once both paths have enough observations, use the same window for
  // either outcome. A recent pair of decisive wins can replace an older
  // outlier in either direction, not just when Local was the faster one.
  const reverse = recent.every((p) => clearGain(p, 'worker'));
  const window = pairs.slice(clear || reverse ? -2 : -3);
  const local: number[] = [];
  const relay: number[] = [];
  for (const pair of window) {
    if (pair.local === null) return worker('local-unavailable');
    local.push(pair.local);
    if (pair.worker !== null) relay.push(pair.worker);
  }
  if (relay.length < window.length) {
    // Only the verified Worker dial deadline is reliability evidence. No
    // invented latency for a timeout, missing result or failed request.
    if (local.every(quickLocal) && window.every((p) => p.workerTimeout || clearGain(p, 'local')))
      return direct('worker-timeout');
    return worker('timeout-inconclusive');
  }

  // With enough interactive data the probes establish reachability, not
  // the winner. Otherwise apply the very same model to paired probe times.
  if (ssh === 'local') return direct('ssh-gain');
  const choice = ssh === undefined ? winner(local, relay) : ssh;
  if (choice === 'worker') {
    // A lone banner spike is not a confirmed reversal. Real SSH evidence
    // above, or two consecutive lower relay measurements, end a hold.
    if (
      now < history.holdUntil &&
      recent.some((p) => p.local !== null && p.worker !== null && p.local <= p.worker)
    )
      return direct('stable-hold');
    return worker('worker-faster');
  }
  if (choice === null) {
    // Prefer the newest healthy session in a close race. Interleaved
    // heartbeats from two open tabs must not change the preferred path.
    const latestSession = (route: Route) =>
      fresh(history[route].rtt, now)
        .filter((r) => r.at >= history.retryAt && now - r.at < 15 * MINUTE && r.value !== null)
        .reduce((latest, r) => Math.max(latest, r.started ?? r.at), 0);
    const localAt = latestSession('local');
    const relayAt = latestSession('worker');
    if (localAt > relayAt) return direct('latency-tie');
    if (relayAt > localAt) return worker('latency-tie');
  }
  if (now < history.holdUntil) return direct('stable-hold');
  if (choice === null) return worker('latency-tie');
  return direct(clear ? 'clear-gain' : 'consistent-gain');
}

/** Scope and keys must be opaque site/account and server-revision identifiers. */
export class RouteQuality {
  private readonly entries = new Map<string, History>();
  private db?: IDBDatabase;
  private network = networkHint();
  private path: Path = {};
  private disposed = false;
  private reset = false;
  private retained?: Set<string>;

  constructor(private readonly scope: string) {}

  async load(): Promise<void> {
    if (this.disposed || this.db) return;
    try {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(`cloudssh-route-quality:${this.scope}`, 1);
        open.onupgradeneeded = () => open.result.createObjectStore('metrics', { keyPath: 'key' });
        open.onerror = () => reject(open.error);
        open.onblocked = () => {
          open.onsuccess = () => open.result.close();
          reject();
        };
        open.onsuccess = () => resolve(open.result);
      });
      if (this.disposed) return db.close();
      this.db = db;
      db.onversionchange = () => db.close();
      // Keep a reset, deletion or newer measurement made while opening the DB.
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('metrics', 'readwrite');
        const store = tx.objectStore('metrics');
        const request = store.getAll();
        request.onsuccess = () => {
          if (this.disposed) return;
          const now = Date.now();
          for (const row of this.entries.values()) store.put(row);
          // Other tabs may still be draining writes from an older path. Never
          // combine their observations or reuse legacy unbound observations.
          const rows = (request.result as History[]).sort((a, b) => b.updated - a.updated);
          let bound = this.entries.size > 0;
          for (const row of rows) {
            if (this.entries.has(row.key)) continue;
            const removed = this.retained && !this.retained.has(row.key);
            const expired = row.updated > now || now - row.updated >= TTL;
            const mismatch =
              !row.path ||
              (bound && (row.path.local !== this.path.local || row.path.edge !== this.path.edge));
            if (this.reset || removed || expired || mismatch || row.network !== this.network) {
              store.delete(row.key);
            } else {
              if (!bound) {
                this.path = row.path;
                bound = true;
              }
              // Old rows may include transfer rates. Keep only SSH samples.
              row.local = { rtt: row.local.rtt };
              row.worker = { rtt: row.worker.rtt };
              this.entries.set(row.key, row);
            }
          }
          this.evict(store);
          this.retained = undefined;
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } catch {
      // IndexedDB is optional (private browsing, storage policy or quota).
      this.db?.close();
      this.db = undefined;
    }
  }

  private store() {
    try {
      return this.db?.transaction('metrics', 'readwrite').objectStore('metrics');
    } catch {
      return undefined;
    }
  }

  private evict(store?: IDBObjectStore) {
    if (this.entries.size <= MAX_KEYS) return;
    const oldest = [...this.entries.values()].sort((a, b) => a.updated - b.updated);
    for (const row of oldest.slice(0, -MAX_KEYS)) {
      this.entries.delete(row.key);
      store?.delete(row.key);
    }
  }

  private update(key: string, change: (history: History, now: number) => void) {
    if (this.disposed || globalThis.navigator?.onLine === false) return;
    const now = Date.now();
    const saved = this.entries.get(key);
    const history =
      saved && saved.updated <= now
        ? saved
        : {
            key,
            updated: now,
            network: this.network,
            path: this.path,
            pairs: [],
            holdUntil: 0,
            retryAt: 0,
            failures: 0,
            local: { rtt: [] },
            worker: { rtt: [] },
          };
    change(history, now);
    history.updated = now;
    history.path = this.path;
    this.entries.set(key, history);
    const store = this.store();
    this.evict(store);
    store?.put(history);
  }

  decision(key: string) {
    const history = this.entries.get(key);
    const now = Date.now();
    if (this.disposed || globalThis.navigator?.onLine === false) return worker('offline');
    if (!history || history.updated > now) return worker('collecting');
    if (now < history.retryAt) return worker('local-backoff');
    return evaluate(history, recentPairs(history, now), now);
  }

  prefer(key: string): boolean {
    return this.decision(key).prefer;
  }

  // A real click may use the first pair. Otherwise only join a probe that
  // could complete the ordinary two/three-pair decision.
  pendingDecision(key: string, interactive: boolean) {
    const history = this.entries.get(key);
    const pairs = history ? recentPairs(history, Date.now()).filter(comparable) : [];
    const last = pairs.at(-1);
    if (!last) return interactive && !history?.retryAt ? 'first' : undefined;
    // A prior strong, fast local reading can be waiting for confirmation
    // long after its short trial expired. It is not itself authority to dial.
    if (clearGain(last, 'local')) {
      return interactive && quickLocal(last.local) ? 'confirm' : 'repeat';
    }
    if (pairs.length >= 2) return 'repeat';
  }

  // Called only for diagnostic logging. Never expose the cache key, target or credentials.
  diagnostics(key: string) {
    const history = this.entries.get(key);
    const now = Date.now();
    const last = history?.pairs.at(-1);
    const ms = (n?: number | null) => (n == null ? null : Math.round(n));
    return {
      samples: history ? recentPairs(history, now).length : 0,
      localMs: ms(last?.local),
      workerMs: ms(last?.worker),
      workerTimeout: last?.workerTimeout === true,
      retrySeconds: Math.max(0, Math.ceil(((history?.retryAt ?? 0) - now) / 1000)),
    };
  }

  due(key: string): boolean {
    if (this.disposed || globalThis.navigator?.onLine === false) return false;
    const history = this.entries.get(key);
    const now = Date.now();
    if (!history || history.updated > now) return true;
    if (now < history.retryAt) return false;
    const pairs = recentPairs(history, now);
    if (!pairs.length) return true;
    const elapsed = now - pairs[pairs.length - 1].at;
    if (elapsed < MINUTE) return false;
    if (pairs.length < 3) return true;

    // Don't turn one inconclusive round into a 15-minute lockout. Bound
    // retries on repeatedly noisy links without changing the account budget.
    const last = pairs.slice(-3);
    const steady =
      last.every((p) => p.local !== null && p.worker !== null && faster(p.local, p.worker)) ||
      last.every((p) => p.local !== null && p.worker !== null && faster(p.worker, p.local));
    if (steady) return elapsed >= 15 * MINUTE;
    return elapsed >= (pairs.length < 6 ? 1 : 5) * MINUTE;
  }

  private backoff(history: History, now: number) {
    history.holdUntil = 0;
    if (now < history.retryAt) return; // duplicate failure notifications
    history.failures = Math.min(5, (history.failures ?? 0) + 1);
    history.retryAt = now + Math.min(15, 2 ** (history.failures - 1)) * MINUTE;
  }

  recordPair(
    key: string,
    local: number | null,
    worker: number | null,
    workerTimeout = false
  ): void {
    if ([local, worker].some((ms) => ms !== null && (!Number.isFinite(ms) || ms < 0))) return;
    const last = this.entries.get(key)?.pairs.at(-1);
    const elapsed = last ? Date.now() - last.at : MINUTE;
    if (local !== null && elapsed >= 0 && elapsed < MINUTE) return;
    this.update(key, (history, now) => {
      const pair: Pair = { at: now, local, worker };
      if (worker === null && workerTimeout) pair.workerTimeout = true;
      history.pairs = fresh([...history.pairs, pair], now);
      if (local === null) {
        this.backoff(history, now);
        return;
      }
      if (now < history.retryAt) return;
      history.failures = 0;
      const pairs = recentPairs(history, now);
      // Only three actual, independent wins earn protection from a tie
      // or isolated spike. It never overrides faster interactive SSH.
      const choice = evaluate(history, pairs, now);
      if (choice.reason === 'worker-faster' || choice.reason === 'ssh-quality') {
        history.holdUntil = 0;
      } else if (
        choice.prefer &&
        now >= history.holdUntil &&
        pairs.length >= 3 &&
        pairs
          .slice(-3)
          .every((p) => p.local !== null && p.worker !== null && faster(p.local, p.worker))
      ) {
        history.holdUntil = now + HOLD;
      }
    });
  }

  sample(key: string, route: Route, rtt: number, started = Date.now()): void {
    if (!Number.isFinite(rtt) || rtt < 0) return;
    this.update(key, (history, now) => {
      history[route].rtt = fresh([...history[route].rtt, { at: now, started, value: rtt }], now);
    });
  }

  failure(key: string, route: Route): void {
    this.update(key, (history, now) => {
      history[route].rtt = fresh([...history[route].rtt, { at: now, value: null }], now);
      if (route === 'local') this.backoff(history, now);
    });
  }

  forget(key: string): void {
    this.entries.delete(key);
    this.store()?.delete(key);
  }

  retain(keys: string[]): void {
    const retained = new Set(keys);
    this.retained = retained;
    const store = this.store();
    for (const key of this.entries.keys()) {
      if (!retained.has(key)) {
        this.entries.delete(key);
        store?.delete(key);
      }
    }
  }

  lastProbe(key: string): number {
    return this.entries.get(key)?.pairs.at(-1)?.at ?? 0;
  }

  // An absent marker ('') is a valid baseline for older components. Losing or
  // acquiring a previously observed signal also requires fresh measurements.
  observePath(source: keyof Path, marker: string): boolean {
    const previous = this.path[source];
    if (previous === marker) return false;
    // Checks always observe local before edge. A local change invalidates the old
    // edge baseline, but an edge change must retain this check's local marker.
    const changed = previous !== undefined;
    const baseline = changed && source === 'local' ? {} : this.path;
    if (changed) this.resetNetwork();
    this.path = { ...baseline, [source]: marker };
    return changed;
  }

  resetNetwork(): void {
    this.network = networkHint();
    this.path = {};
    this.reset = true;
    this.entries.clear();
    this.store()?.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.db?.close();
  }
}
