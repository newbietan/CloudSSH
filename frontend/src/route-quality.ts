type Route = 'local' | 'worker';
type Pair = { at: number; local: number | null; worker: number | null; workerTimeout?: true };
type Reading<T = number> = { at: number; value: T };
type Passive = {
  rtt: Reading<number | null>[];
  rates: (Reading & { direction: 'upload' | 'download' })[];
};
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

// At least two paired probes or three passive observations.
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

// Use the same units for both paths. Jitter already costs half its mean
// absolute change in statistics(); don't penalize it a second time when
// even the slower local observations beat a typical relay observation.
function advantage(local: number, worker: number, strong = false) {
  const gain = worker - local;
  if (gain < 10 || gain < worker * 0.15) return false;
  return !strong || gain >= 100 || (gain >= 30 && gain >= worker * 0.25) || gain >= worker * 0.45;
}

function wins({ local, worker }: Pair, strong = false) {
  return local !== null && worker !== null && advantage(local, worker, strong);
}

function safeTail(local: ReturnType<typeof statistics>, relay: ReturnType<typeof statistics>) {
  return (
    local.p90 <= relay.p50 * 0.75 ||
    (local.p90 <= relay.p90 + 5 && local.jitter <= relay.jitter + 5 + (relay.p50 - local.p50) / 4)
  );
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
  // An API error isn't a slow relay, nor is it a valid earlier round. A
  // missing latest observation must never turn into an affirmative vote.
  const last = observations.at(-1);
  if (last && !comparable(last)) return worker('unpaired');
  const pairs = observations.filter(comparable);
  if (pairs.length === 1) {
    const { at, local, worker: relay } = pairs[0];
    if (
      now - at < 2 * MINUTE &&
      !history.retryAt &&
      quickLocal(local) &&
      relay !== null &&
      Number.isFinite(relay) &&
      relay >= 3 * local &&
      relay - local >= FIRST_GAIN_MS
    ) {
      return checkPassive(history, now, 1 - local / relay, 'first-gain');
    }
    return worker('collecting');
  }
  if (!pairs.length) return worker('collecting');
  // Two independent large wins are provisional. Ordinary gains still need
  // three wins; an inconclusive older round should not veto newer evidence.
  const fast = pairs.slice(-2).every((pair) => wins(pair, true));
  const window = pairs.slice(fast ? -2 : -3);
  if (!fast && window.length < 3) return worker('collecting');
  const localTimes: number[] = [];
  const workerTimes: number[] = [];
  let timeouts = 0;
  for (const pair of window) {
    if (pair.local === null) return worker('local-unavailable');
    localTimes.push(pair.local);
    if (pair.worker !== null) workerTimes.push(pair.worker);
    else if (pair.workerTimeout === true) timeouts++;
    else return worker('unpaired');
  }

  const local = statistics(localTimes);
  let lead: number;
  if (timeouts) {
    // Only a Worker-confirmed probe deadline counts, never an API failure,
    // invalid target, missing result or 429. No synthetic Worker latency.
    if (
      local.p90 > 150 ||
      local.jitter > 20 ||
      !window.every((pair) => pair.workerTimeout === true || wins(pair, true))
    ) {
      return worker('timeout-inconclusive');
    }
    lead = 0.5;
  } else {
    const relay = statistics(workerTimes);
    if (!safeTail(local, relay)) return worker('jitter-or-tail');
    lead = (relay.cost - local.cost) / Math.max(1, relay.cost);
    if (!window.every((pair) => wins(pair))) {
      // Banner races can be a tie while the interactive paths differ a lot.
      // Require three complete, non-losing rounds and a clear SSH RTT win.
      if (window.some((p) => p.local === null || p.worker === null || p.local > p.worker))
        return worker('insufficient-gain');
      return checkPassive(history, now, lead, 'ssh-gain');
    }
  }

  const reason = fast ? 'clear-gain' : 'consistent-gain';
  return checkPassive(history, now, lead, timeouts ? 'worker-timeout' : reason);
}

function checkPassive(history: History, now: number, initialLead: number, reason: string) {
  let lead = initialLead;
  // Compare like with like. Weight actual SSH interaction more than banner
  // estimates once BOTH paths have enough observations. Never mix Worker
  // RTT with local TCP samples or impute a missing path.
  const running = (route: Route) => {
    const rtt = fresh(history[route].rtt, now).filter((item) => item.at >= history.retryAt);
    const times = rtt.map((item) => item.value).filter((value) => value !== null);
    if (times.length < 3) return;
    return { ...statistics(times), success: times.length / rtt.length };
  };
  const localSSH = running('local');
  const workerSSH = running('worker');
  if (
    reason === 'ssh-gain' &&
    (!localSSH || !workerSSH || !advantage(localSSH.cost, workerSSH.cost, true))
  )
    return worker('insufficient-gain');
  if (localSSH && workerSSH) {
    const sshGain = (workerSSH.cost - localSSH.cost) / Math.max(1, workerSSH.cost);
    if (
      advantage(workerSSH.cost, localSSH.cost) ||
      localSSH.success < workerSSH.success ||
      (localSSH.p90 > workerSSH.p90 + 20 && localSSH.p90 > workerSSH.p90 * 1.5)
    )
      return worker('ssh-quality');
    lead = 0.4 * lead + 0.6 * sshGain + 0.25 * (localSSH.success - workerSSH.success);
  }
  for (const direction of ['upload', 'download']) {
    const rates = (route: Route) =>
      fresh(history[route].rates, now)
        .filter((item) => item.direction === direction && item.at >= history.retryAt)
        .map((item) => item.value);
    const localRates = rates('local');
    const workerRates = rates('worker');
    if (localRates.length >= 3 && workerRates.length >= 3) {
      const local = statistics(localRates).p50;
      const relay = statistics(workerRates).p50;
      lead += (0.15 * (local - relay)) / Math.max(local, relay);
    }
  }
  return lead < 0.06 ? worker('quality-margin') : direct(reason);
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
            local: { rtt: [], rates: [] },
            worker: { rtt: [], rates: [] },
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
    // A hold smooths isolated probe noise, not persistently worse real SSH.
    if (now < history.holdUntil) return checkPassive(history, now, 0.4, 'stable-hold');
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
    if (
      wins(last, true) ||
      (pairs.length >= 2 &&
        (last.workerTimeout ||
          (last.local !== null && last.worker !== null && last.local <= last.worker)))
    ) {
      return 'repeat';
    }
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
    const clearWorker = last.every(
      (pair) => pair.local !== null && pair.worker !== null && !wins(pair)
    );
    const clearLocal = last.every((pair) => wins(pair)) && evaluate(history, pairs, now).prefer;
    if (clearWorker || clearLocal) return elapsed >= 15 * MINUTE;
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
      // Two independent reversals end the hold early; a single outlier
      // doesn't. Reversals require two actual measurements, not API errors.
      if (
        pairs.length >= 2 &&
        pairs
          .slice(-2)
          .every((p) => p.local !== null && p.worker !== null && advantage(p.worker, p.local))
      ) {
        history.holdUntil = 0;
      }
      if (
        pairs.length >= 3 &&
        now >= history.holdUntil &&
        pairs.slice(-3).every((p) => wins(p)) &&
        evaluate(history, pairs, now).prefer
      ) {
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
      if (route === 'local') this.backoff(history, now);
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

  lastProbe(key: string): number {
    return this.entries.get(key)?.pairs.at(-1)?.at ?? 0;
  }

  // An absent marker ('') is a valid baseline for older components. Losing or
  // acquiring a previously observed signal also requires fresh measurements.
  observePath(source: keyof Path, marker: string): boolean {
    const previous = this.path[source];
    if (previous === marker) return false;
    const path = { ...this.path, [source]: marker };
    if (previous !== undefined) this.resetNetwork();
    this.path = path;
    return previous !== undefined;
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
