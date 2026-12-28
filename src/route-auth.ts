export interface RouteProof {
  hostKey: string;
  signature: string;
  hash: string;
  algorithms: string[];
  recipient: string;
}

export interface RouteBox {
  sender: string;
  iv: string;
  ciphertext: string;
}

const curve = { name: 'ECDH', namedCurve: 'P-256' } as const;
const encoder = new TextEncoder();
const MAX_PACKET_BYTES = 128 * 1024; // Includes room for a 64 KiB OpenSSH user certificate.
const TAG_BYTES = 16;
const MAX_BOX_BYTES = MAX_PACKET_BYTES + TAG_BYTES;

export function routeEncode(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BOX_BYTES) {
    throw new Error('Invalid route data length');
  }
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(raw).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function routeDecode(str: string, max = MAX_BOX_BYTES): Uint8Array {
  if (
    typeof str !== 'string' ||
    !Number.isSafeInteger(max) ||
    max < 1 ||
    str.length > Math.ceil((Math.min(max, MAX_BOX_BYTES) * 4) / 3) ||
    str.length % 4 === 1 ||
    !/^[A-Za-z0-9_-]+$/.test(str)
  ) {
    throw new Error('Invalid route encoding');
  }
  const raw = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  if (routeEncode(bytes) !== str) {
    throw new Error('Non-canonical route encoding');
  }
  return bytes;
}

interface RouteRecipient {
  privateKey: CryptoKey;
  recipient: string;
}

async function ephemeralKey() {
  const pair = (await crypto.subtle.generateKey(curve, false, ['deriveBits'])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer;
  return { privateKey: pair.privateKey, point: routeEncode(new Uint8Array(raw)) };
}

export async function makeRouteRecipient(): Promise<RouteRecipient> {
  const { privateKey, point } = await ephemeralKey();
  return { privateKey, recipient: point };
}

function decodePoint(encoded: string): Uint8Array {
  const point = routeDecode(encoded, 65);
  if (point.length !== 65 || point[0] !== 4) {
    throw new Error('Invalid route public key');
  }
  return point;
}

async function packetKey(
  privateKey: CryptoKey,
  recipient: string,
  sender: string,
  binding: string,
  usage: 'encrypt' | 'decrypt'
) {
  if (typeof binding !== 'string' || !binding.length || binding.length > 256) {
    throw new Error('Invalid route binding');
  }
  const point = decodePoint(usage === 'encrypt' ? recipient : sender);
  // WebCrypto checks the uncompressed peer point is on P-256 before agreement.
  const peer = await crypto.subtle.importKey('raw', point, curve, false, []);
  const agreement = { name: 'ECDH', public: peer };
  const bits = await crypto.subtle.deriveBits(agreement, privateKey, 256);
  let hkdf: CryptoKey;
  try {
    hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  } finally {
    new Uint8Array(bits).fill(0);
  }
  const aad = encoder.encode(
    JSON.stringify(['cloudssh-route-auth-v1', binding, recipient, sender])
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(binding), info: aad },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
  return { key, aad };
}

export async function sealRoutePacket(
  data: Uint8Array,
  recipient: string,
  binding: string
): Promise<RouteBox> {
  if (!(data instanceof Uint8Array) || !data.length || data.length > MAX_PACKET_BYTES) {
    throw new Error('Invalid route packet length');
  }
  const { privateKey, point: sender } = await ephemeralKey();
  const { key, aad } = await packetKey(privateKey, recipient, sender, binding, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
    key,
    data
  );
  return { sender, iv: routeEncode(iv), ciphertext: routeEncode(new Uint8Array(ciphertext)) };
}

export async function openRoutePacket(
  box: RouteBox,
  keys: RouteRecipient,
  binding: string
): Promise<Uint8Array> {
  if (!box || typeof box !== 'object' || Array.isArray(box) || Object.keys(box).length !== 3) {
    throw new Error('Invalid route box');
  }
  decodePoint(keys.recipient);
  if (keys.privateKey.extractable) {
    throw new Error('Invalid route recipient');
  }
  const iv = routeDecode(box.iv, 12);
  const ciphertext = routeDecode(box.ciphertext);
  if (iv.length !== 12 || ciphertext.length <= TAG_BYTES) {
    throw new Error('Invalid route box');
  }
  const { key, aad } = await packetKey(
    keys.privateKey,
    keys.recipient,
    box.sender,
    binding,
    'decrypt'
  );
  const packet = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
    key,
    ciphertext
  );
  return new Uint8Array(packet);
}
