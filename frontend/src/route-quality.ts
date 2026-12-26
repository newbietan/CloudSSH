type Route = 'local' | 'worker';
type Pair = { at: number; local: number | null; worker: number | null };
type Reading<T = number> = { at: number; value: T };
type Passive = {
  rtt: Reading<number | null>[];
  rates: (Reading & { direction: 'upload' | 'download' })[];
};
type History = {
  key: string;
  network: string;
  updated: number;
  pairs: Pair[];
  local: Passive;
  worker: Passive;
  holdUntil: number;
  retryAt: number;
};

const MINUTE = 60_000;
const TTL = 120 * MINUTE;
const HOLD = 30 * MINUTE;
const MAX_KEYS = 128;
const WINDOW = 12;

// Only a coarse hint across reloads. The owner invalidates on network changes.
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

// Called only for windows with at least three successful measurements.
function statistics(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const p50 = sorted[Math.ceil(values.length * 0.5) - 1];
  const p90 = sorted[Math.ceil(values.length * 0.9) - 1];
  let ewma = values[0];
  let jitter = 0;
  for (let i = 1; i < values.length; i++) {
    ewma = 0.7 * ewma + 0.3 * values[i];
    jitter += Math.abs(values[i] - values[i - 1]);
  }
  jitter /= values.length - 1;
  return { p50, p90, jitter, cost: (2 * p50 + p90 + ewma) / 4 + jitter / 2 };
}

// Allow a few ms of timer noise, but never trade a worse tail for the median.
function stable(local: ReturnType<typeof statistics>, worker: ReturnType<typeof statistics>) {
  return local.jitter <= worker.jitter + 5 && local.p90 <= worker.p90 + 5;
}

function qualifies(history: History, now: number) {
  const pairs = fresh(history.pairs, now).filter((pair) => pair.at >= history.retryAt);
  if (
    pairs.length < 3 ||
    !pairs
      .slice(-3)
      .every(
        ({ local, worker }) =>
          local !== null && worker !== null && local <= worker * 0.85 && worker - local >= 10
      )
  )
    return false;

  // Compare only simultaneous successes; timeouts affect reliability, not latency.
  const localTimes: number[] = [];
  const workerTimes: number[] = [];
  let reliability = 0;
  for (const pair of pairs) {
    if (pair.local !== null && pair.worker !== null) {
      localTimes.push(pair.local);
      workerTimes.push(pair.worker);
    }
    reliability += Number(pair.worker === null) - Number(pair.local === null);
  }
  const local = statistics(localTimes);
  const worker = statistics(workerTimes);
  if (!stable(local, worker) || reliability < 0) return false;
  // Score differences on a common scale. Savings saturate at a 65% latency
  // improvement; tiny jitter fluctuations near zero should not dominate RTT.
  const gain = (worker.cost - local.cost) / Math.max(1, worker.cost);
  let lead =
    40 * Math.min(1, gain / 0.65) +
    (25 * (worker.jitter - local.jitter)) / Math.max(25, worker.jitter, local.jitter) +
    (20 * reliability) / pairs.length;

  // Passive evidence can veto or discount a win, never replace a probe or mix
  // SSH RTT with TCP/banner latency. Require three observations on BOTH paths.
  const running = (route: Route) => {
    const rtt = fresh(history[route].rtt, now);
    const times = rtt.map((item) => item.value).filter((value) => value !== null);
    if (times.length < 3) return;
    return { ...statistics(times), success: times.length / rtt.length };
  };
  const localSSH = running('local');
  const workerSSH = running('worker');
  if (localSSH && workerSSH) {
    if (
      !stable(localSSH, workerSSH) ||
      localSSH.cost > workerSSH.cost + 5 ||
      localSSH.success < workerSSH.success
    )
      return false;
    lead += 15 * (localSSH.success - workerSSH.success);
  }
  for (const direction of ['upload', 'download']) {
    const rates = (route: Route) =>
      fresh(history[route].rates, now)
        .filter((item) => item.direction === direction)
        .map((item) => item.value);
    const localRates = rates('local');
    const workerRates = rates('worker');
    if (localRates.length >= 3 && workerRates.length >= 3) {
      lead -= 30 * Math.max(0, 1 - statistics(localRates).p50 / statistics(workerRates).p50);
    }
  }
  return lead >= 8;
}

/** Scope and keys must be opaque site/account and server-revision identifiers. */
export class RouteQuality {
  private readonly entries = new Map<string, History>();
  private db?: IDBDatabase;
  private network = networkHint();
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
          for (const row of request.result as History[]) {
            if (this.entries.has(row.key)) continue;
            const removed = this.retained && !this.retained.has(row.key);
            const expired = row.updated > now || now - row.updated >= TTL;
            if (this.reset || removed || expired || row.network !== this.network) {
              store.delete(row.key);
            } else {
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
            pairs: [],
            holdUntil: 0,
            retryAt: 0,
            local: { rtt: [], rates: [] },
            worker: { rtt: [], rates: [] },
          };
    change(history, now);
    history.updated = now;
    this.entries.set(key, history);
    const store = this.store();
    this.evict(store);
    store?.put(history);
  }

  prefer(key: string): boolean {
    const history = this.entries.get(key);
    if (!history || this.disposed || globalThis.navigator?.onLine === false) return false;
    const now = Date.now();
    return (
      now >= history.updated &&
      now >= history.retryAt &&
      (now < history.holdUntil || qualifies(history, now))
    );
  }

  // Scheduling remains with the caller. Bootstrap at one-minute intervals,
  // then probe at most once per 15 minutes, even if neither path wins.
  due(key: string): boolean {
    if (this.disposed || globalThis.navigator?.onLine === false) return false;
    const history = this.entries.get(key);
    const now = Date.now();
    if (!history || history.updated > now) return true;
    if (now < history.retryAt) return false;
    const pairs = fresh(history.pairs, now).filter((pair) => pair.at >= history.retryAt);
    return (
      !pairs.length || now - pairs[pairs.length - 1].at >= (pairs.length < 3 ? 1 : 15) * MINUTE
    );
  }

  recordPair(key: string, local: number | null, worker: number | null): void {
    if ([local, worker].some((ms) => ms !== null && (!Number.isFinite(ms) || ms < 0))) return;
    const last = this.entries.get(key)?.pairs.at(-1);
    const elapsed = last ? Date.now() - last.at : MINUTE;
    if (local !== null && elapsed >= 0 && elapsed < MINUTE) return;
    const preferred = this.prefer(key);
    this.update(key, (history, now) => {
      history.pairs = fresh([...history.pairs, { at: now, local, worker }], now);
      if (local === null) {
        history.holdUntil = 0;
        history.retryAt = now + HOLD;
      } else if (!preferred && qualifies(history, now)) {
        history.holdUntil = now + HOLD;
      }
    });
  }

  sample(key: string, route: Route, rtt: number): void {
    if (!Number.isFinite(rtt) || rtt < 0) return;
    this.update(key, (history, now) => {
      history[route].rtt = fresh([...history[route].rtt, { at: now, value: rtt }], now);
    });
  }

  failure(key: string, route: Route): void {
    this.update(key, (history, now) => {
      history[route].rtt = fresh([...history[route].rtt, { at: now, value: null }], now);
      if (route === 'local') {
        history.holdUntil = 0;
        history.retryAt = now + HOLD;
      }
    });
  }

  transfer(
    key: string,
    route: Route,
    bytes: number,
    durationMs: number,
    direction: 'upload' | 'download' = 'download'
  ): void {
    // Skip small transfers where setup dominates the useful transfer time.
    if (!Number.isFinite(bytes) || !Number.isFinite(durationMs)) return;
    if (bytes < 256 * 1024 || durationMs < 1000) return;
    this.update(key, (history, now) => {
      const rate = { at: now, value: bytes / durationMs, direction };
      history[route].rates = fresh([...history[route].rates, rate], now);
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

  resetNetwork(): void {
    this.network = networkHint();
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
