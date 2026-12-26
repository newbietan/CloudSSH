import type { DetectedOS } from './os-key';
import type { RouteProof, RouteBox } from './route-auth';
import type { RouteTarget, RouteTicket } from './route-protocol';

// Internal messages between the loopback UI and a dedicated per-tab Web Worker.
// Only the worker sees SSH packet bytes; only the UI can sign a destination.
export const LOCAL_ORIGIN = 'http://127.0.0.1:37629';
// Only the cloud Agent renews this lease. A silent/stalled bridge must not pin an SSH session.
export const LOCAL_AGENT_LEASE_MS = 30_000;
export type LocalRequest =
  | { kind: 'route_begin' }
  | { kind: 'route_ticket'; ticket: RouteTicket; permit: string; target: RouteTarget; keyType?: string; idleMs: number }
  | { kind: 'route_auth'; box: RouteBox }
  | { kind: 'route_login'; data: string | ArrayBuffer }
  | { kind: 'send'; channel: number; data: string | ArrayBuffer }
  | { kind: 'attach' | 'close'; channel: number }
  | { kind: 'proof'; proof: string }
  | { kind: 'trust'; approved: boolean }
  | { kind: 'detect_os' }
  | { kind: 'agent_activity'; active: boolean }
  | { kind: 'agent_exec'; execId: string; command: string; timeout: number }
  | { kind: 'agent_exec_abort'; execId: string };
export type LocalEvent =
  | { kind: 'route_connected' }
  | { kind: 'route_proof'; proof: RouteProof }
  | { kind: 'route_password'; recipient: string }
  | { kind: 'route_login'; data: string | ArrayBuffer }
  | { kind: 'open'; channel: number }
  | { kind: 'data'; channel: number; data: string | ArrayBuffer }
  | { kind: 'close'; channel: number; code: number }
  | { kind: 'sign'; nonce: string }
  | { kind: 'verify'; fingerprint: string; keyType: string }
  | { kind: 'os_detected'; os: DetectedOS | null }
  | { kind: 'failed'; reason: string }
  | {
      kind: 'agent_exec_result';
      execId: string;
      stdout: string;
      stderr: string;
      exitCode: number;
      truncated?: boolean;
      error?: string;
    };

/** Messages carried over the per-session MessageChannel transferred to the parent tab bar. */
export type LocalBridgeToHost =
  | { kind: 'ready' }
  | { kind: 'send'; channel: number; data: string | ArrayBuffer }
  | { kind: 'attach' | 'close'; channel: number }
  | { kind: 'agent_activity'; active: boolean }
  | { kind: 'agent_exec'; execId: string; command: string; timeout: number }
  | { kind: 'agent_exec_abort'; execId: string };

export type LocalBridgeToParent =
  | { kind: 'notice'; key: 'local.savedOk' | 'local.storageError' | 'terminal.hostKeySaveFailed' }
  | { kind: 'open'; channel: number }
  | { kind: 'data'; channel: number; data: string | ArrayBuffer }
  | { kind: 'close'; channel: number; code: number }
  | { kind: 'failed'; reason: string }
  | {
      kind: 'agent_exec_result';
      execId: string;
      stdout: string;
      stderr: string;
      exitCode: number;
      truncated?: boolean;
      error?: string;
    };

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
