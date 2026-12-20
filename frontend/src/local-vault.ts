import { LOCAL_ORIGIN, localAddress } from '../../src/local-protocol';
import { isRestrictedTcpPort } from '../../src/tcp-port-policy';

export interface LocalTarget {
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey' | 'none';
}

interface SealedSecret {
  v: 1;
  originalEncryptedKey: boolean;
  salt: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

export interface SavedDevice extends LocalTarget {
  id: string;
  site: string;
  savedAt: number;
  secret?: SealedSecret;
}

const encoder = new TextEncoder();
const maxBytes = 256 * 1024;
const store = 'devices';

// Never use a parent message, an account id or an arbitrary URL parameter as the namespace.
export function localSite(): string {
  if (location.origin !== LOCAL_ORIGIN) throw new Error('Not a local page');
  return window.parent === window ? LOCAL_ORIGIN : new URL(document.referrer).origin;
}

export function deviceId(site: string, target: LocalTarget): string {
  const { host, port, username, authMethod } = target;
  if (typeof host !== 'string' || localAddress(host) !== host || !Number.isInteger(port) ||
      port < 1 || port > 65535 || isRestrictedTcpPort(port) || typeof username !== 'string' ||
      !username.length || username.length > 1024 || !['password', 'publickey', 'none'].includes(authMethod)) {
    throw new Error('Invalid local device');
  }
  return JSON.stringify([site, host, port, username, authMethod]);
}

// A fresh salt per save, fixed KDF budget, and no persisted decryption key. Bind
// the envelope to its exact destination and method, not just the database row.
async function protection(id: string, passphrase: string, header: Omit<SealedSecret, 'ciphertext'>) {
  const { v, salt, iv, originalEncryptedKey } = header;
  if (!passphrase || passphrase.length > 1024 || v !== 1 || typeof originalEncryptedKey !== 'boolean' ||
      !(salt instanceof Uint8Array) || salt.length !== 16 || !(iv instanceof Uint8Array) || iv.length !== 12) {
    throw new Error('Invalid local protection');
  }
  const bytes = encoder.encode(passphrase);
  try {
    const raw = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, hash: 'SHA-256', iterations: 600_000 }, raw,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
    const additionalData = encoder.encode(JSON.stringify(['cloudssh-local', v, id, originalEncryptedKey]));
    return { key, algorithm: { name: 'AES-GCM', iv, additionalData } };
  } finally {
    bytes.fill(0);
  }
}

export async function sealDevice(site: string, target: LocalTarget, value: string,
  passphrase: string, originalEncryptedKey: boolean): Promise<SavedDevice> {
  const { host, port, username, authMethod } = target;
  const id = deviceId(site, target);
  // Whitelist fields: never serialize the SSH configuration or spread user input into storage.
  const row: SavedDevice = { id, site, host, port, username, authMethod, savedAt: Date.now() };
  if (authMethod === 'none') return row;
  if (value.length > maxBytes || (authMethod === 'publickey' && !value.trim()) ||
      (originalEncryptedKey && authMethod !== 'publickey')) throw new Error('Invalid local credential');
  const header = {
    v: 1 as const, originalEncryptedKey,
    salt: crypto.getRandomValues(new Uint8Array(16)), iv: crypto.getRandomValues(new Uint8Array(12)),
  };
  const { key, algorithm } = await protection(id, passphrase, header);
  const bytes = encoder.encode(value);
  try {
    if (bytes.byteLength > maxBytes) throw new Error('Credential too large');
    const ciphertext = await crypto.subtle.encrypt(algorithm, key, bytes);
    row.secret = { ...header, ciphertext };
    return row;
  } finally {
    bytes.fill(0);
  }
}

export async function openDevice(site: string, target: LocalTarget, row: SavedDevice,
  passphrase: string): Promise<string> {
  const id = deviceId(site, target);
  const secret = row.secret;
  if (row.site !== site || row.id !== id || deviceId(site, row) !== id || !secret ||
      !(secret.ciphertext instanceof ArrayBuffer) || secret.ciphertext.byteLength > maxBytes + 16) {
    throw new Error('Invalid saved device');
  }
  const { key, algorithm } = await protection(id, passphrase, secret);
  const bytes = new Uint8Array(await crypto.subtle.decrypt(algorithm, key, secret.ciphertext));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

// Transactions finish before success is reported (including quota failures). Keep
// this store independent of both the five recent items and the cloud login state.
async function transaction<T>(mode: IDBTransactionMode, action: (rows: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('cloudssh-local-vault', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(store, { keyPath: 'id' }).createIndex('site', 'site');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      tx.onabort = () => reject(tx.error);
      const request = action(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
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
  }).sort((a, b) => b.savedAt - a.savedAt);
}

export async function saveDevice(row: SavedDevice): Promise<void> {
  const site = localSite();
  if (row.site !== site || deviceId(site, row) !== row.id) throw new Error('Mismatched device');
  await transaction('readwrite', db => db.put(row));
}

export async function forgetDevice(row: SavedDevice): Promise<void> {
  await transaction('readwrite', db => db.delete(deviceId(localSite(), row)));
}

export async function currentDevice(target: LocalTarget): Promise<SavedDevice | undefined> {
  const id = deviceId(localSite(), target);
  return transaction('readonly', db => db.get(id));
}
