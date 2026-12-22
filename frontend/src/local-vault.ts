import { type DetectedOS, isDetectedOS } from '../../src/os-key';
import { normalizeServerTags } from '../../src/server-tags';
import { LOCAL_ORIGIN, localAddress } from '../../src/local-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';

import { LOCAL_APP } from './local-platform';

export interface LocalTarget {
  region?: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey' | 'none';
}

interface SealedSecret {
  v: 2;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

export interface DeviceDetails {
  name?: string;
  tags?: string[];
}

export interface DeviceUpdate extends LocalTarget, DeviceDetails {
  /** undefined = keep saved credential (same authMethod); string = replace credential ('' allowed for password). */
  secret?: string;
}

export function deviceDetails(name: unknown, tags: unknown): DeviceDetails {
  const label = typeof name === 'string' ? name.trim().slice(0, 100) : '';
  const normalized = normalizeServerTags(tags);
  return { ...(label ? { name: label } : {}), ...(normalized.length ? { tags: normalized } : {}) };
}

export interface SavedDevice extends LocalTarget, DeviceDetails {
  updatedAt?: number;
  os?: DetectedOS;
  id: string;
  site: string;
  savedAt: number;
  // Older records are displayable/removable, never silently converted or opened.
  secret?: SealedSecret | { v: 1 };
}

/** Transient until shell_ready. The handle is not a field of the device row. */
export interface PendingDevice {
  row: SavedDevice;
  key?: CryptoKey;
}

const encoder = new TextEncoder();
const maxBytes = 256 * 1024;
const store = 'devices';
const keyStore = 'deviceKeys';

// Never use a parent message, an account id or an arbitrary URL parameter as the namespace.
export function localSite(): string {
  if (!LOCAL_APP) return 'anonymous:' + location.origin;
  if (location.origin !== LOCAL_ORIGIN) throw new Error('Not a local page');
  return window.parent === window ? LOCAL_ORIGIN : new URL(document.referrer).origin;
}

export function validDeviceHost(host: string): boolean {
  return typeof host === 'string' && host.length > 0 && host.length <= 1024 && !/[\s/?#@]/.test(host);
}

export function credentialTooLarge(value: string): boolean {
  if (value.length > maxBytes) return true;
  if (value.length <= maxBytes / 3) return false;
  const bytes = encoder.encode(value);
  bytes.fill(0);
  return bytes.byteLength > maxBytes;
}

export function deviceId(site: string, target: LocalTarget): string {
  const { host, port, username, authMethod } = target;
  // Only the site-origin anonymous vault accepts public hosts. The local engine
  // still validates canonical LAN literals here, at dial time and in the bridge.
  const anonymous = site.startsWith('anonymous:');
  if (!validDeviceHost(host) ||
      (!anonymous && localAddress(host) !== host) || !Number.isInteger(port) ||
      port < 1 || port > 65535 || isRestrictedTcpPort(port) || typeof username !== 'string' ||
      !username.length || username.length > 1024 || !['password', 'publickey', 'none'].includes(authMethod)) {
    throw new Error('Invalid local device');
  }
  return JSON.stringify([site, host, port, username, authMethod]);
}

function algorithm(row: SavedDevice, iv: Uint8Array<ArrayBuffer>): AesGcmParams {
  const additionalData = encoder.encode(JSON.stringify(['cloudssh-local', 2, row.id, row.savedAt]));
  return { name: 'AES-GCM', iv, additionalData };
}

function validKey(key: CryptoKey | undefined): key is CryptoKey {
  return key instanceof CryptoKey && !key.extractable && key.type === 'secret' &&
    key.algorithm.name === 'AES-GCM' && (key.algorithm as AesKeyAlgorithm).length === 256 &&
    key.usages.includes('decrypt');
}

// Each successful save receives a new browser-generated key. IndexedDB clones
// the non-exportable CryptoKey directly; no raw key, JWK or localStorage fallback.
export async function sealDevice(
  site: string,
  target: LocalTarget,
  value: string,
  details?: DeviceDetails
): Promise<PendingDevice> {
  const { host, port, username, authMethod } = target;
  const id = deviceId(site, target);
  const row: SavedDevice = {
    id, site, host, port, username, authMethod, savedAt: Date.now(),
    ...deviceDetails(details?.name, details?.tags),
  };
  if (site.startsWith('anonymous:') && target.region && /^[a-z-]{2,10}$/.test(target.region)) {
    row.region = target.region;
  }
  if (authMethod === 'none') return { row };
  if (value.length > maxBytes || (authMethod === 'publickey' && !value.trim())) {
    throw new Error('Invalid local credential');
  }
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = encoder.encode(value);
  try {
    if (bytes.byteLength > maxBytes) throw new Error('Credential too large');
    const ciphertext = await crypto.subtle.encrypt(algorithm(row, iv), key, bytes);
    row.secret = { v: 2, iv, ciphertext };
    return { row, key };
  } finally {
    bytes.fill(0);
  }
}

export async function openDevice(site: string, target: LocalTarget, row: SavedDevice,
  key: CryptoKey | undefined): Promise<string> {
  const id = deviceId(site, target);
  const secret = row.secret;
  if (row.site !== site || row.id !== id || deviceId(site, row) !== id || secret?.v !== 2 ||
      !(secret.iv instanceof Uint8Array) || secret.iv.length !== 12 || !validKey(key) ||
      !(secret.ciphertext instanceof ArrayBuffer) || secret.ciphertext.byteLength > maxBytes + 16) {
    throw new Error('Invalid saved device');
  }
  const bytes = new Uint8Array(await crypto.subtle.decrypt(algorithm(row, secret.iv), key, secret.ciphertext));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

export class DeviceChangedError extends Error {
  constructor() { super('Device changed'); }
}

export class DeviceExistsError extends Error {
  constructor() { super('Device already exists'); }
}

function vaultName(): string {
  return LOCAL_APP ? 'cloudssh-local-vault' : 'cloudssh-anonymous-vault';
}

function broadcastVault(site: string): void {
  if (typeof BroadcastChannel !== 'function') return;
  try {
    const bus = new BroadcastChannel(vaultName());
    bus.postMessage({ site });
    bus.close();
  } catch { /* Ignore environments without BroadcastChannel. */ }
}

/** Same-origin refresh signal only; never carries endpoints, names or secrets. */
export function onDevicesChange(listener: () => void, signal?: AbortSignal): () => void {
  if (typeof BroadcastChannel !== 'function') return () => {};
  let bus: BroadcastChannel;
  try { bus = new BroadcastChannel(vaultName()); }
  catch { return () => {}; }
  bus.onmessage = event => {
    try {
      if (event.data?.site === localSite()) listener();
    } catch { /* Ignore invalid site context. */ }
  };
  const stop = () => bus.close();
  signal?.addEventListener('abort', stop, { once: true });
  return stop;
}

// Bump the schema without rewriting v1 ciphertext. No saved secret is replaced
// until the user supplies the original credential and SSH succeeds again.
async function transaction<T>(mode: IDBTransactionMode,
  action: (rows: IDBObjectStore, tx: IDBTransaction) => IDBRequest<T>, includeKeys = false) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(vaultName(), 2);
    req.onupgradeneeded = event => {
      if (event.oldVersion === 0) {
        req.result.createObjectStore(store, { keyPath: 'id' }).createIndex('site', 'site');
      }
      req.result.createObjectStore(keyStore);
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(includeKeys ? [store, keyStore] : store, mode);
      tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
      try {
        const request = action(tx.objectStore(store), tx);
        tx.oncomplete = () => resolve(request.result);
      } catch (error) {
        // A browser may reject CryptoKey cloning synchronously. Do not commit
        // either half of the replacement if that happens.
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}

/** The read-only frame never loads credential envelopes, even as ciphertext. */
export async function savedTargets(): Promise<LocalTarget[]> {
  const site = localSite();
  const keys = await transaction('readonly', db => db.index('site').getAllKeys(site));
  const targets: LocalTarget[] = [];
  for (const key of keys) {
    if (typeof key !== 'string') continue;
    try {
      const [, host, port, username, authMethod] = JSON.parse(key);
      const target = { host, port, username, authMethod };
      if (deviceId(site, target) === key) targets.push(target);
    } catch { /* Ignore malformed local records. */ }
  }
  return targets;
}

export async function savedDevices(): Promise<SavedDevice[]> {
  const site = localSite();
  const rows: SavedDevice[] = await transaction('readonly', db => db.index('site').getAll(site));
  return rows.filter(row => {
    try {
      return row.site === site && deviceId(site, row) === row.id &&
        (row.authMethod === 'none' ? !row.secret : !!row.secret);
    } catch { return false; }
  }).map(row => {
    const { name, tags, ...rest } = row;
    return { ...rest, ...deviceDetails(name, tags) };
  }).sort((a, b) => b.savedAt - a.savedAt);
}

export async function saveDevice({ row, key }: PendingDevice, onlyIfMissing = false): Promise<void> {
  const site = localSite();
  const valid = row.authMethod === 'none' ? !key && !row.secret : row.secret?.v === 2 && validKey(key);
  if (!valid || row.site !== site || deviceId(site, row) !== row.id) throw new Error('Mismatched device');
  await transaction('readwrite', (rows, tx) => {
    if (key) tx.objectStore(keyStore).put(key, row.id);
    // Legacy import cannot replace a newer, explicitly saved record. A duplicate
    // key aborts the transaction, including the key write above.
    return onlyIfMissing ? rows.add(row) : rows.put(row);
  }, true);
  broadcastVault(site);
}

/** Metadata only. A late result must not recreate a deleted device or overwrite
 * a newer credential, target, or user edit. No key-store access or cloud write. */
export async function rememberDeviceOS(
  device: Pick<SavedDevice, 'id' | 'savedAt'>, os: DetectedOS
): Promise<void> {
  if (!LOCAL_APP || !isDetectedOS(os)) return;
  const site = localSite();
  let changed = false;
  await transaction('readwrite', rows => {
    const request = rows.get(device.id);
    request.onsuccess = () => {
      const current: SavedDevice | undefined = request.result;
      if (!current || current.site !== site || current.savedAt !== device.savedAt ||
          current.id !== device.id || isDetectedOS(current.os)) return;
      rows.put({ ...current, os });
      changed = true;
    };
    return request;
  });
  if (changed) broadcastVault(site);
}

/** Compare the exact version in the same transaction as the edit or removal.
 * Renaming never decrypts or rewrites the secret, its key or the bound savedAt. */
export async function changeDevice(row: SavedDevice, details: DeviceDetails | null): Promise<void> {
  const site = localSite();
  const id = deviceId(site, row);
  if (id !== row.id || row.site !== site) throw new Error('Mismatched device');
  let changed = false;
  try {
    await transaction('readwrite', (rows, tx) => {
      const request = rows.get(id);
      request.onsuccess = () => {
        const current: SavedDevice | undefined = request.result;
        if (!current || current.savedAt !== row.savedAt || current.updatedAt !== row.updatedAt) {
          changed = true;
          tx.abort();
          return;
        }
        if (details) {
          const { name: _name, tags: _tags, ...rest } = current;
          rows.put({
            ...rest,
            ...deviceDetails(details.name, details.tags),
            updatedAt: Math.max(Date.now(), (current.updatedAt ?? 0) + 1),
          });
        } else {
          tx.objectStore(keyStore).delete(id);
          rows.delete(id);
        }
      };
      return request;
    }, details === null);
  } catch (error) {
    if (changed) throw new DeviceChangedError();
    throw error;
  }
  broadcastVault(site);
}

/** Full device edit: metadata-only updates never touch or decrypt the stored key;
 * endpoint/auth/credential edits atomically re-seal under a fresh CryptoKey. */
export async function updateDevice(
  row: SavedDevice,
  next: DeviceUpdate,
  overwrite = false
): Promise<void> {
  const site = localSite();
  const oldId = deviceId(site, row);
  if (oldId !== row.id || row.site !== site) throw new Error('Mismatched device');
  const newId = deviceId(site, next);
  const details = deviceDetails(next.name, next.tags);
  const region = site.startsWith('anonymous:') && next.region && /^[a-z-]{2,10}$/.test(next.region)
    ? next.region : undefined;
  const sameTarget = newId === oldId;
  const replacingSecret = next.secret !== undefined;

  if (sameTarget && !replacingSecret) {
    let changed = false;
    try {
      await transaction('readwrite', (rows, tx) => {
        const request = rows.get(oldId);
        request.onsuccess = () => {
          const current: SavedDevice | undefined = request.result;
          if (!current || current.savedAt !== row.savedAt || current.updatedAt !== row.updatedAt) {
            changed = true;
            tx.abort();
            return;
          }
          const { name: _name, tags: _tags, region: _region, ...rest } = current;
          rows.put({
            ...rest,
            ...details,
            ...(region ? { region } : {}),
            updatedAt: Math.max(Date.now(), (current.updatedAt ?? 0) + 1),
          });
        };
        return request;
      });
    } catch (error) {
      if (changed) throw new DeviceChangedError();
      throw error;
    }
    broadcastVault(site);
    return;
  }

  let value = '';
  if (next.authMethod !== 'none') {
    if (replacingSecret) value = next.secret!;
    else if (next.authMethod === row.authMethod) {
      try {
        value = await readCredential(row, row);
      } catch (error) {
        // A concurrent rotation may already have replaced the key. The write below
        // still checks the version atomically even if decryption succeeded.
        const latest = await currentDevice(row);
        if (!latest || latest.savedAt !== row.savedAt || latest.updatedAt !== row.updatedAt) {
          throw new DeviceChangedError();
        }
        if (error instanceof DOMException && error.name === 'OperationError') {
          throw new Error('Invalid saved device');
        }
        throw error;
      }
    } else throw new Error('Invalid local credential');
  }
  const sealed = await sealDevice(site, { ...next, region }, value, details);
  sealed.row.updatedAt = Math.max(Date.now(), (row.updatedAt ?? 0) + 1);

  let failure: 'changed' | 'exists' | null = null;
  try {
    await transaction('readwrite', (rows, tx) => {
      const request = rows.get(oldId);
      request.onsuccess = () => {
        const current: SavedDevice | undefined = request.result;
        if (!current || current.savedAt !== row.savedAt || current.updatedAt !== row.updatedAt) {
          failure = 'changed';
          tx.abort();
          return;
        }
        const commit = () => {
          if (LOCAL_APP && current.host === next.host && current.port === next.port &&
              isDetectedOS(current.os)) sealed.row.os = current.os;
          const keys = tx.objectStore(keyStore);
          if (!sameTarget) {
            rows.delete(oldId);
            keys.delete(oldId);
          }
          if (sealed.key) keys.put(sealed.key, newId);
          else keys.delete(newId);
          rows.put(sealed.row);
        };
        if (!sameTarget && !overwrite) {
          const check = rows.get(newId);
          check.onsuccess = () => {
            if (check.result) {
              failure = 'exists';
              tx.abort();
              return;
            }
            commit();
          };
        } else {
          commit();
        }
      };
      return request;
    }, true);
  } catch (error) {
    if (failure === 'changed') throw new DeviceChangedError();
    if (failure === 'exists') throw new DeviceExistsError();
    throw error;
  }
  broadcastVault(site);
}

export async function currentDevice(target: LocalTarget): Promise<SavedDevice | undefined> {
  const id = deviceId(localSite(), target);
  return transaction('readonly', db => db.get(id));
}

export async function readCredential(target: LocalTarget, row: SavedDevice): Promise<string> {
  const site = localSite();
  const id = deviceId(site, target);
  if (row.secret?.v !== 2 || row.id !== id) throw new Error('Re-save required');
  const key = await transaction('readonly', (_, tx) => tx.objectStore(keyStore).get(id), true);
  return openDevice(site, target, row, key);
}
