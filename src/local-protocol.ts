// Internal messages between the loopback UI and a dedicated per-tab Web Worker.
// Only the worker sees SSH packet bytes; only the UI can sign a destination.
export const LOCAL_ORIGIN = 'http://127.0.0.1:37629';
export type LocalRequest =
  | { kind: 'send'; channel: number; data: string | ArrayBuffer }
  | { kind: 'attach' | 'close'; channel: number }
  | { kind: 'proof'; proof: string }
  | { kind: 'trust'; approved: boolean };
export type LocalEvent =
  | { kind: 'open'; channel: number }
  | { kind: 'data'; channel: number; data: string | ArrayBuffer }
  | { kind: 'close'; channel: number; code: number }
  | { kind: 'sign'; nonce: string }
  | { kind: 'verify'; fingerprint: string; keyType: string }
  | { kind: 'failed'; reason: string };

/** Accept canonical decimal IPv4 or ULA IPv6 literals only. The native check is authoritative. */
export function localAddress(value: string): string | null {
  if (/^f[cd][0-9a-f]{2}:[0-9a-f:]+$/i.test(value)) {
    try { return new URL(`http://[${value}]`).hostname.slice(1, -1); } catch { return null; }
  }
  const octets = value.split('.').map(Number);
  if (octets.length !== 4 || octets.join('.') !== value ||
      !octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) return null;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ? value : null;
}
