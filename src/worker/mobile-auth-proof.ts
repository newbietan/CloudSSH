const CLOCK_PAST_MS = 45_000;
const CLOCK_FUTURE_MS = 15_000;
export const MOBILE_REPLAY_TTL_MS = CLOCK_PAST_MS + CLOCK_FUTURE_MS + 1;

export interface MobileSignedRequest {
  deviceId: string;
  issuedAtMS: number;
  nonce: string;
  signature: string;
  method: string;
  target: string;
  bodyHash: string;
}

export function mobileBase64url(bytes: Uint8Array): string {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeMobileBase64(value: unknown, count: number): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string' || value.length !== Math.ceil(count * 4 / 3) || /[^A-Za-z0-9_-]/.test(value)) return null;
  try {
    const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
    return bytes.length === count && mobileBase64url(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

export function isMobileOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://') ||
      /[^a-z0-9.:\[\]\/-]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.origin !== value || url.port === '0') return false;
    if (url.hostname.startsWith('[')) return true;
    const name = url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname;
    return name.length <= 253 && name.split('.').every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch {
    return false;
  }
}

export async function mobileHash(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return mobileBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export function newMobileSecret(bytes = 32): string {
  return mobileBase64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function importPoint(value: unknown, algorithm: 'ECDSA' | 'ECDH'): Promise<CryptoKey | null> {
  const point = decodeMobileBase64(value, 65);
  if (!point || point[0] !== 4) return null;
  try {
    return await crypto.subtle.importKey('raw', point, { name: algorithm, namedCurve: 'P-256' }, false,
      algorithm === 'ECDSA' ? ['verify'] : []);
  } catch { return null; }
}

export async function isMobilePublicKey(value: unknown, algorithm: 'ECDSA' | 'ECDH'): Promise<boolean> {
  return (await importPoint(value, algorithm)) !== null;
}

export function isMobileDeviceName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= 48 && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(value);
}

async function verifyProof(publicKey: string, proof: unknown, parts: readonly string[]): Promise<boolean> {
  const signature = decodeMobileBase64(proof, 64);
  if (!signature) return false;
  try {
    const key = await importPoint(publicKey, 'ECDSA');
    return !!key && await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature,
      new TextEncoder().encode(parts.join('\n')));
  } catch { return false; }
}

/** A captured claim cannot authorize a different key, name, invitation or instance. */
export async function verifyMobilePairClaim(origin: string, codeHash: string, publicKey: string, name: string, proof: string) {
  return isMobileOrigin(origin) && !!decodeMobileBase64(codeHash, 32) && isMobileDeviceName(name) &&
    await verifyProof(publicKey, proof, ['cloudssh-mobile-pair-claim-v1', origin, codeHash, publicKey, name]);
}

export function isMobileRequestTime(issuedAtMS: number, now: number): boolean {
  return Number.isSafeInteger(issuedAtMS) && issuedAtMS > now - CLOCK_PAST_MS && issuedAtMS <= now + CLOCK_FUTURE_MS;
}

/** Authority must recheck current registration and consume the nonce after verification. */
export async function verifyMobileSignedRequest(origin: string, signed: MobileSignedRequest, publicKey: string, now = Date.now()) {
  return isMobileOrigin(origin) && isMobileRequestTime(signed.issuedAtMS, now) &&
    !!decodeMobileBase64(signed.deviceId, 16) && !!decodeMobileBase64(signed.nonce, 16) &&
    !!decodeMobileBase64(signed.bodyHash, 32) && /^(GET|POST|PUT|DELETE)$/.test(signed.method) &&
    /^\/api\/mobile\/v1\/[\x21-\x7e]{1,255}$/.test(signed.target) &&
    await verifyProof(publicKey, signed.signature, ['cloudssh-mobile-request-v1', origin, signed.method, signed.target,
      signed.deviceId, String(signed.issuedAtMS), signed.nonce, signed.bodyHash]);
}
