import { isHostKeyFingerprint, MAX_KNOWN_HOST_IDENTITY_LENGTH } from '../../src/known-hosts-schema';
import { localAddress, LOCAL_ORIGIN } from '../../src/local-protocol';
import { normalizeHostKeyType } from '../../src/ssh/algorithms';

const STORAGE_KEY = 'cloudssh_known_hosts';

interface KnownHostRecord {
  fingerprint: string;
  keyType?: string;
}

export interface VerifiedHostKeyMessage {
  fingerprint: string;
  keyType: string;
  host: string;
  port: number;
  displayHost: string;
  firstSeen: boolean;
}

export interface ChangedHostKeyMessage extends Omit<VerifiedHostKeyMessage, 'firstSeen'> {
  expectedFingerprint: string;
  expectedKeyType?: string;
  canRetryWithRsa: boolean;
}

function normalizeIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const host = value.trim();
  return host && host.length <= MAX_KNOWN_HOST_IDENTITY_LENGTH ? host : null;
}

function normalizeFingerprint(value: unknown): string | null {
  const fingerprint = typeof value === 'string' ? value.trim() : value;
  return isHostKeyFingerprint(fingerprint) ? fingerprint : null;
}

function normalizeHostKeyBase(message: unknown): Omit<VerifiedHostKeyMessage, 'firstSeen'> | null {
  if (!message || typeof message !== 'object') return null;
  const input = message as Record<string, unknown>;
  const fingerprint = normalizeFingerprint(input.fingerprint);
  const host = normalizeIdentity(input.host);
  const { port } = input;
  const keyType = normalizeHostKeyType(input.keyType);
  const displayHost = normalizeIdentity(input.displayHost) ?? host;
  if (!fingerprint || !host || !keyType || !displayHost ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { fingerprint, host, port, keyType, displayHost };
}

export function normalizeVerifiedHostKeyMessage(message: unknown): VerifiedHostKeyMessage | null {
  const base = normalizeHostKeyBase(message);
  if (!base || typeof (message as Record<string, unknown>).firstSeen !== 'boolean') return null;
  return { ...base, firstSeen: (message as { firstSeen: boolean }).firstSeen };
}

export function normalizeChangedHostKeyMessage(message: unknown): ChangedHostKeyMessage | null {
  const base = normalizeHostKeyBase(message);
  if (!base) return null;
  const input = message as Record<string, unknown>;
  const expectedFingerprint = normalizeFingerprint(input.expectedFingerprint);
  if (!expectedFingerprint || expectedFingerprint === base.fingerprint) return null;
  const expectedKeyType = normalizeHostKeyType(input.expectedKeyType);
  return { ...base, expectedFingerprint, expectedKeyType,
    canRetryWithRsa: !expectedKeyType && input.canRetryWithRsa === true };
}

function normalizeRecord(value: unknown): KnownHostRecord | null {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : null;
  const fingerprint = normalizeFingerprint(record ? record.fingerprint : value);
  return fingerprint ? { fingerprint, keyType: normalizeHostKeyType(record?.keyType) } : null;
}

type LocalRecords = Record<string, unknown> & { keyTypes?: Record<string, KnownHostRecord> };

function localRecords(): LocalRecords {
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw ? JSON.parse(raw) as LocalRecords : {};
}

function readLocalRecord(map: LocalRecords, id: string): KnownHostRecord | null {
  // Keep the original string pins readable even by an older cached frontend.
  const fingerprint = normalizeFingerprint(map[id]);
  if (!fingerprint) return null;
  const metadata = map.keyTypes?.[id];
  return { fingerprint, keyType: metadata?.fingerprint === fingerprint
    ? normalizeHostKeyType(metadata.keyType) : undefined };
}

type HostKey = Pick<VerifiedHostKeyMessage, 'host' | 'port' | 'fingerprint' | 'keyType'>;

// All endpoints share one storage document. First-contact verification holds
// this same lock through readback, so the synchronous update must not reacquire it.
function updateLocalRecord(
  { host, port, fingerprint, keyType }: HostKey,
  previousFingerprint: string | null,
  requireCloud = false
): void {
  const map = localRecords();
  const id = `${host}:${port}`;
  const current = readLocalRecord(map, id);
  if ((current?.fingerprint ?? null) !== previousFingerprint &&
      current?.fingerprint !== fingerprint && !(requireCloud && !current)) {
    throw new Error('Known host record changed');
  }
  const recordType = current?.fingerprint === fingerprint ? current.keyType ?? keyType : keyType;
  map[id] = fingerprint;
  (map.keyTypes ??= {})[id] = { fingerprint, keyType: recordType };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
}

/** First contact expects no fingerprint; other writes require the exact old fingerprint. */
export async function saveKnownHost(
  { host, port, fingerprint, keyType }: HostKey,
  previousFingerprint: string | null,
  requireCloud = false
): Promise<void> {
  const key = { host, port, fingerprint, keyType };
  if (requireCloud) {
    const response = await fetch('/api/known-hosts', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...key, previousFingerprint }),
    });
    if (!response.ok) throw new Error(`Known-host update failed (${response.status})`);
  }

  try {
    const locks = globalThis.navigator?.locks;
    if (locks) {
      await locks.request(STORAGE_KEY, async () => updateLocalRecord(key, previousFingerprint, requireCloud));
    } else {
      // Preserve non-loopback sites without Web Locks, never bypass locking on loopback.
      if (globalThis.location?.origin === LOCAL_ORIGIN) throw new Error('Web Locks unavailable');
      updateLocalRecord(key, previousFingerprint, requireCloud);
    }
  } catch (error) {
    // For saved servers the successful cloud write is authoritative.
    if (!requireCloud) throw error;
  }
}

/** Only the loopback engine asks for this, after verifying the KEX signature
 * and before it can authenticate. Never replace a known key, even across two tabs. */
export async function confirmLocalFirstKey(
  host: string, port: number, fingerprint: string, keyType: string
): Promise<void> {
  const key = normalizeHostKeyBase({ host, port, fingerprint, keyType });
  if (!key || localAddress(host) !== host) throw new Error('Invalid local host key');
  await navigator.locks.request(STORAGE_KEY, async () => {
    // Recheck the record after KEX: another frame may have set it in the meantime.
    const current = await loadKnownHost(host, port, true);
    if (current && current.fingerprint !== key.fingerprint) throw new Error('Known host record changed');
    updateLocalRecord(key, null);
    const pinned = await loadKnownHost(host, port, true);
    if (pinned?.fingerprint !== key.fingerprint || pinned.keyType !== key.keyType) {
      throw new Error('Local host key not confirmed');
    }
  });
}

/** Prefer the authenticated cloud record; old local string pins still carry full trust. */
export async function loadKnownHost(host: string, port: number, localOnly = false): Promise<KnownHostRecord | null> {
  // Never disclose a loopback workspace target to a server API. Corrupt pins must fail closed.
  if (localOnly) {
    const map = localRecords();
    const id = `${host}:${port}`;
    const record = readLocalRecord(map, id);
    if (!record && (Object.hasOwn(map, id) || map.keyTypes?.[id])) {
      throw new Error('Invalid local host key');
    }
    return record;
  }
  try {
    const response = await fetch(`/api/known-hosts?host=${encodeURIComponent(host)}&port=${port}`);
    if (response.ok) {
      const record = normalizeRecord(await response.json());
      if (record) return record;
    }
  } catch {
    /* Cloud record unavailable */
  }

  try {
    return readLocalRecord(localRecords(), `${host}:${port}`);
  } catch {
    return null;
  }
}
