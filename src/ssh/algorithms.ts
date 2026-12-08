export const KEX_ALGORITHM_CURVE25519_SHA256 = 'curve25519-sha256';
export const KEX_ALGORITHM_ECDH_NISTP256 = 'ecdh-sha2-nistp256';

export const SUPPORTED_KEX_ALGORITHMS = [
  KEX_ALGORITHM_CURVE25519_SHA256,
  KEX_ALGORITHM_ECDH_NISTP256,
];

export const ED25519_HOST_CERTIFICATE_ALGORITHM = 'ssh-ed25519-cert-v01@openssh.com';

// RSA certificate negotiation names select the signature hash, while the wire key
// remains ssh-rsa-cert-v01@openssh.com. Never offer its legacy SHA-1 negotiation name.
export const HOST_CERTIFICATE_ALGORITHMS: Record<string, { keyType: string; signatureType: string }> = {
  [ED25519_HOST_CERTIFICATE_ALGORITHM]: {
    keyType: ED25519_HOST_CERTIFICATE_ALGORITHM, signatureType: 'ssh-ed25519',
  },
  'rsa-sha2-512-cert-v01@openssh.com': {
    keyType: 'ssh-rsa-cert-v01@openssh.com', signatureType: 'rsa-sha2-512',
  },
  'rsa-sha2-256-cert-v01@openssh.com': {
    keyType: 'ssh-rsa-cert-v01@openssh.com', signatureType: 'rsa-sha2-256',
  },
  ...Object.fromEntries(['nistp256', 'nistp384', 'nistp521'].map((curve) => [
    `ecdsa-sha2-${curve}-cert-v01@openssh.com`, {
      keyType: `ecdsa-sha2-${curve}-cert-v01@openssh.com`, signatureType: `ecdsa-sha2-${curve}`,
    },
  ])),
};

export const SUPPORTED_HOST_KEY_ALGORITHMS = [
  'ssh-ed25519',
  ...Object.keys(HOST_CERTIFICATE_ALGORITHMS),
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
];

export function hostKeyTypeForAlgorithm(algorithm: string): string {
  if (Object.hasOwn(HOST_CERTIFICATE_ALGORITHMS, algorithm)) {
    return HOST_CERTIFICATE_ALGORITHMS[algorithm].keyType;
  }
  return algorithm === 'rsa-sha2-512' || algorithm === 'rsa-sha2-256' ? 'ssh-rsa' : algorithm;
}

const HOST_KEY_TYPES = new Set(SUPPORTED_HOST_KEY_ALGORITHMS.map(hostKeyTypeForAlgorithm));

export function normalizeHostKeyType(value: unknown): string | undefined {
  return typeof value === 'string' && HOST_KEY_TYPES.has(value) ? value : undefined;
}

export function rawHostKeyType(keyType: string): string {
  return keyType.replace(/-cert-v01@openssh\.com$/, '');
}

/** Prefer the same wire form, then the other form of the same underlying key type. */
export function hostKeyAlgorithmsForType(keyType: unknown): string[] {
  const known = normalizeHostKeyType(keyType);
  if (!known) return [];
  const rawType = rawHostKeyType(known);
  const sameForm: string[] = [];
  const otherForm: string[] = [];
  for (const algorithm of SUPPORTED_HOST_KEY_ALGORITHMS) {
    if (algorithm === 'ssh-rsa') continue; // A known RSA public key is not a reason to prefer SHA-1.
    const type = hostKeyTypeForAlgorithm(algorithm);
    if (type === known) sameForm.push(algorithm);
    else if (rawHostKeyType(type) === rawType) otherForm.push(algorithm);
  }
  return [...sameForm, ...otherForm];
}

export const SUPPORTED_ENCRYPTION_ALGORITHMS = [
  'aes128-gcm@openssh.com',
  'aes256-gcm@openssh.com',
  'aes128-ctr',
  'aes192-ctr',
  'aes256-ctr',
];

export const SUPPORTED_MAC_ALGORITHMS = ['hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1'];

export interface CipherSpec {
  mode: 'gcm' | 'ctr';
  blockSize: number;
  ivLength: number;
  keyLength: number;
  aead: boolean;
}

export interface MacSpec {
  length: number;
  keyLength: number;
}

const CIPHER_SPECS: Record<string, CipherSpec> = {
  'aes256-gcm@openssh.com': { mode: 'gcm', blockSize: 16, ivLength: 12, keyLength: 32, aead: true },
  'aes128-gcm@openssh.com': { mode: 'gcm', blockSize: 16, ivLength: 12, keyLength: 16, aead: true },
  'aes256-ctr': { mode: 'ctr', blockSize: 16, ivLength: 16, keyLength: 32, aead: false },
  'aes192-ctr': { mode: 'ctr', blockSize: 16, ivLength: 16, keyLength: 24, aead: false },
  'aes128-ctr': { mode: 'ctr', blockSize: 16, ivLength: 16, keyLength: 16, aead: false },
};

const MAC_SPECS: Record<string, MacSpec> = {
  none: { length: 0, keyLength: 32 },
  'hmac-sha1': { length: 20, keyLength: 20 },
  'hmac-sha2-256': { length: 32, keyLength: 32 },
  'hmac-sha2-512': { length: 64, keyLength: 64 },
};

export function isCurve25519KEXAlgorithm(algorithm: string): boolean {
  return algorithm === KEX_ALGORITHM_CURVE25519_SHA256;
}

export function getCipherSpec(algorithm: string): CipherSpec {
  const spec = CIPHER_SPECS[algorithm];
  if (!spec) throw new Error(`Unsupported cipher: ${algorithm}`);
  return spec;
}

export function getMacSpec(algorithm: string): MacSpec {
  const spec = MAC_SPECS[algorithm];
  if (!spec) throw new Error(`Unsupported MAC algorithm: ${algorithm}`);
  return spec;
}

export function getMacAlgorithmsForCipher(cipher: string): string[] {
  if (getCipherSpec(cipher).aead) return ['none'];
  return SUPPORTED_MAC_ALGORITHMS;
}
