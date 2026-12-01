import { decodeMobileBase64, mobileBase64url } from './mobile-auth-proof';

export interface MobileEnvelope { version: 1; senderKey: string; iv: string; ciphertext: string }
const encoder = new TextEncoder();

/** Scoped P-256/HKDF/AES-GCM. The caller owns authorization and rechecks resource revision after sealing. */
export async function sealMobileEnvelope(recipientKey: string, nonce: string, context: string[], value: unknown, limit = 24 * 1024): Promise<MobileEnvelope> {
  const point = decodeMobileBase64(recipientKey, 65);
  const salt = decodeMobileBase64(nonce, 32);
  if (!point || !salt) throw new Error('invalid_grant');
  const curve = { name: 'ECDH', namedCurve: 'P-256' } as const;
  const recipient = await crypto.subtle.importKey('raw', point, curve, false, []);
  // Workers' declaration uses `$public` rather than WebCrypto's actual `public` property.
  const ecdh = crypto.subtle as unknown as {
    generateKey(algorithm: typeof curve, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
    exportKey(format: 'raw', key: CryptoKey): Promise<ArrayBuffer>;
    deriveBits(algorithm: { name: 'ECDH'; public: CryptoKey }, key: CryptoKey, length: number): Promise<ArrayBuffer>;
  };
  const ephemeral = await ecdh.generateKey(curve, false, ['deriveBits']);
  const senderKey = mobileBase64url(new Uint8Array(await ecdh.exportKey('raw', ephemeral.publicKey)));
  const aad = encoder.encode([...context, recipientKey, senderKey].join('\n'));
  const bits = new Uint8Array(await ecdh.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256));
  let input: CryptoKey;
  try { input = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']); }
  finally { bits.fill(0); }
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: aad }, input,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encoder.encode(JSON.stringify(value));
  try {
    if (plain.length > limit) throw new Error('credential_too_large');
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain);
    return { version: 1, senderKey, iv: mobileBase64url(iv), ciphertext: mobileBase64url(new Uint8Array(ciphertext)) };
  } finally { plain.fill(0); }
}

/** Fail closed across deployment versions; never relay a credential response with extra fields. */
export function isMobileEnvelope(value: unknown, plaintextLimit = 24 * 1024): value is MobileEnvelope {
  if (!value || typeof value !== 'object') return false;
  const box = value as Record<string, unknown>;
  return Object.keys(box).length === 4 && box.version === 1 && !!decodeMobileBase64(box.senderKey, 65) &&
    !!decodeMobileBase64(box.iv, 12) && typeof box.ciphertext === 'string' && box.ciphertext.length >= 23 &&
    box.ciphertext.length <= Math.ceil((plaintextLimit + 16) * 4 / 3) && !/[^A-Za-z0-9_-]/.test(box.ciphertext);
}
