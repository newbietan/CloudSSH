const SHA256_FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
export const MAX_KNOWN_HOST_IDENTITY_LENGTH = 2048;

export function isHostKeyFingerprint(value: unknown): value is string {
  return typeof value === 'string' && value.length === 50 && SHA256_FINGERPRINT.test(value);
}

/** One saved-server attempt, bound to the existing pin and the exact hop that reported it. */
export interface LegacyRsaRetry {
  host: string;
  port: number;
  fingerprint: string;
}

export function parseLegacyRsaRetry(value: unknown): LegacyRsaRetry | null {
  if (!value || typeof value !== 'object') return null;
  const { host, port, fingerprint } = value as Partial<LegacyRsaRetry>;
  if (typeof host !== 'string' || !host || host.length > MAX_KNOWN_HOST_IDENTITY_LENGTH ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !isHostKeyFingerprint(fingerprint)) return null;
  return { host, port, fingerprint };
}
