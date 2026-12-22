import { LOCAL_APP } from './local-platform';
import {
  currentDevice, deviceId, type LocalTarget, localSite, saveDevice, sealDevice,
} from './local-vault';

// Read-only compatibility with the previous opt-in anonymous format. The old
// origin-derived key is never used to write credentials. Never import history
// entries without an encrypted credential, or transient SSH CA identities.
async function deriveKey(salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(window.location.origin + ':cloudssh');
  const baseKey = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

async function decryptCredentials(
  stored: string
): Promise<{
  host: string;
  port: string;
  username: string;
  password: string;
  privateKey?: string;
  authMethod?: string;
} | null> {
  try {
    const raw = Uint8Array.from(atob(stored), (c) => c.charCodeAt(0));
    const salt = raw.slice(0, 16);
    const iv = raw.slice(16, 28);
    const data = raw.slice(28);
    const key = await deriveKey(salt);
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
    return JSON.parse(new TextDecoder().decode(decrypted));
  } catch {
    return null;
  }
}


const historyKey = 'cloudssh_recent_connections';
const singleKey = 'cloudssh_cred';

async function importOne(stored: unknown, hint?: LocalTarget): Promise<boolean> {
  if (typeof stored !== 'string' || !stored || stored.length > 512 * 1024) return false;
  const value = await decryptCredentials(stored);
  if (!value) return false;
  const { host, username, password, privateKey } = value;
  const authMethod = value.authMethod ?? (privateKey ? 'publickey' : 'password');
  if (authMethod !== 'password' && authMethod !== 'publickey' && authMethod !== 'none') return false;
  const target: LocalTarget = { host, port: Number(value.port || 22), username, authMethod };
  const site = localSite();
  if (hint && deviceId(site, hint) !== deviceId(site, target)) return false;
  const secret = authMethod === 'publickey' ? privateKey : authMethod === 'password' ? password : '';
  if (typeof secret !== 'string') return false;
  // An already migrated or newly saved row wins, even when two pages race.
  if (!await currentDevice(target)) {
    await saveDevice(await sealDevice(site, { ...target, region: hint?.region }, secret), true);
  }
  return true;
}

let migration: Promise<void> | undefined;
export function migrateAnonymousDevices(): Promise<void> {
  if (LOCAL_APP) return Promise.resolve();
  return migration ??= migrate().catch(() => {
    // Leave legacy data untouched if storage or Web Crypto is unavailable.
    migration = undefined;
  });
}

async function migrate(): Promise<void> {
  const raw = localStorage.getItem(historyKey);
  if (raw && raw.length <= 3 * 1024 * 1024) {
    let rows: unknown;
    try { rows = JSON.parse(raw); } catch { rows = null; }
    if (Array.isArray(rows) && rows.length <= 5) {
      const remaining = [];
      for (const row of rows) {
        if (!row?.encryptedCred) continue;
        try {
          if (await importOne(row.encryptedCred, row)) continue;
        } catch { /* Preserve records that cannot be safely migrated. */ }
        remaining.push(row);
      }
      if (localStorage.getItem(historyKey) === raw) {
        if (remaining.length) localStorage.setItem(historyKey, JSON.stringify(remaining));
        else localStorage.removeItem(historyKey);
      }
    }
  }
  const old = localStorage.getItem(singleKey);
  if (!old) return;
  try {
    if (await importOne(old) && localStorage.getItem(singleKey) === old) localStorage.removeItem(singleKey);
  } catch { /* Keep an invalid legacy record, but do not retry it on every card refresh. */ }
}
