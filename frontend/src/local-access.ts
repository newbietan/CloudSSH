import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { readLocalSite } from './local-trust-guide';

// Both Local UI and explicit SSH connections use the same loopback HEAD.
// Its success is never a site grant, a cached permit, or authority to dial.
const seenKey = 'cloudssh_local_seen';
const presentKey = 'cloudssh_local_present';
export const smartRoutingOptOutKey = 'cloudssh_smart_routing_disabled';

export function isSmartRoutingDisabled() {
  try {
    return localStorage.getItem(smartRoutingOptOutKey) === 'true';
  } catch {
    return false;
  }
}

export function enableSmartRouting() {
  try {
    localStorage.removeItem(smartRoutingOptOutKey);
  } catch {
    // Storage may be unavailable.
  }
  window.dispatchEvent(new Event('cloudssh:smart-routing-enabled'));
}
let observed = false;
// UI/probe hint only. Neither a prior observation nor a stored marker grants
// browser permission or site trust; failures and explicit denials clear both.
let detectedAt: number | undefined;
export function recentlyDetectedLocal() {
  if (detectedAt === undefined) return false;
  const age = Date.now() - detectedAt;
  return age >= 0 && age < 5 * 60_000;
}

function rememberLocal() {
  try {
    localStorage.setItem(presentKey, 'true');
  } catch {
    // Storage is optional.
  }
}

export function forgetRememberedLocal() {
  try {
    localStorage.removeItem(presentKey);
  } catch {
    // Storage is optional.
  }
}

export function hasRememberedLocal() {
  try {
    return localStorage.getItem(presentKey) === 'true';
  } catch {
    return false;
  }
}

export function hasLocalEvidence() {
  return recentlyDetectedLocal() || hasRememberedLocal();
}

const watched = new Map<string, PermissionStatus>();

function forgetObservation(clearEvidence = false) {
  observed = false;
  try {
    sessionStorage.removeItem(seenKey);
  } catch {
    // Storage is optional.
  }
  if (clearEvidence) {
    detectedAt = undefined;
    forgetRememberedLocal();
  }
}

function recordObservation(routeCapable: boolean, notifyReady: boolean) {
  if (routeCapable) {
    detectedAt = Date.now();
    rememberLocal();
  } else {
    detectedAt = undefined;
    forgetRememberedLocal();
  }
  const wasObserved = observed;
  observed = true;
  try {
    sessionStorage.setItem(seenKey, 'true');
  } catch {
    // Evidence is still available to this document.
  }
  if (notifyReady && !wasObserved) window.dispatchEvent(new Event('cloudssh:local-device-ready'));
}

export function localDeviceReady(source: 'device' | 'connect' = 'device') {
  recordObservation(true, source === 'device');
}

function permissionChanged(event: Event) {
  const state = (event.currentTarget as PermissionStatus).state;
  forgetObservation(state === 'denied');
  window.dispatchEvent(
    new CustomEvent('cloudssh:local-permission-changed', { detail: { granted: state === 'granted' } })
  );
}

export function resetLocalAccess() {
  for (const status of watched.values()) status.removeEventListener('change', permissionChanged);
  watched.clear();
  detectedAt = undefined;
  forgetObservation(false);
}

// For 127.0.0.1, use the most specific supported permission. On Edge the
// combined alias can report a LAN-only grant or denial, not loopback access.
const permissionOrder = ['loopback-network', 'local-network-access', 'local-network'] as const;
type NetworkPermission = (typeof permissionOrder)[number];
export type LocalAccessBlock = `${NetworkPermission}-${'prompt' | 'denied'}` | 'local-permission';

async function permission(name: NetworkPermission): Promise<PermissionState | undefined> {
  let status: PermissionStatus;
  try {
    status = await navigator.permissions.query({ name: name as PermissionName });
  } catch {
    return undefined; // Not all engines recognize these names.
  }
  // Keep a live PermissionStatus (not a saved grant) per supported name.
  if (!watched.has(name) && typeof status.addEventListener === 'function') {
    watched.set(name, status);
    status.addEventListener('change', permissionChanged);
  }
  if (status.state === 'granted' || status.state === 'prompt') return status.state;
  forgetObservation(true);
  return 'denied';
}

// Only fixed diagnostics leave this module; never expose a PermissionStatus or an error.
export async function localAccessBlock(allowTabHint = false): Promise<LocalAccessBlock | null> {
  for (const name of permissionOrder) {
    const state = await permission(name);
    if (state !== undefined) {
      if (state === 'granted') return null;
      if (state === 'denied') return `${name}-denied`;
      // Never infer loopback access from a LAN or combined alias. Only a live,
      // verified 204 from 127.0.0.1:37629 in this document proves this browser
      // allows loopback access without prompting.
      return observed ? null : `${name}-prompt`;
    }
  }
  // Only engines with no queryable name can reuse an ordinary check from
  // earlier in this tab. This cannot override a queryable denial.
  if (observed) return null;
  try {
    if (allowTabHint && sessionStorage.getItem(seenKey) === 'true') return null;
  } catch {
    // Storage is optional.
  }
  return 'local-permission';
}

// The preflight installed the live listener. A still-pending native request can
// start synchronously in the click handler without an extra permissions await.
export function pendingLocalPermission(): LocalAccessBlock | undefined {
  if (observed) return undefined;
  for (const name of permissionOrder) {
    const status = watched.get(name);
    if (status) return status.state === 'prompt' ? `${name}-prompt` : undefined;
  }
}

export function activeLocalClick(event?: MouseEvent): boolean {
  return event?.type === 'click' && event.isTrusted && navigator.userActivation?.isActive !== false;
}

export function mayRequestLocalAccess(reason: string) {
  return reason === 'local-permission' || reason.endsWith('-prompt');
}

export async function canCheckLocalSilently() {
  return (await localAccessBlock(true)) === null;
}

/** The guide may verify availability, but every route operation needs its own HEAD. */
export function readRoutePermit(head: Response) {
  const permit = head.headers.get('X-CloudSSH-Route-Permit');
  return head.status === 204 &&
    head.headers.get('X-CloudSSH-Local') === 'embed-v1' &&
    head.headers.get('X-CloudSSH-Features')?.split(/\s+/).includes('smart-route-v3') &&
    permit &&
    /^[\w-]{43}$/.test(permit)
    ? permit
    : null;
}

/** Fixed, credentialless HEAD for both ordinary setup and silent rechecks. */
export async function probeLocal(signal: AbortSignal, source: 'device' | 'connect' = 'device') {
  try {
    // Browsers that implement Local Network Access can classify this
    // request up front. Older Fetch implementations ignore the hint.
    const options = {
      method: 'HEAD',
      targetAddressSpace: 'loopback',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    } as const;
    const response = await fetch(`${LOCAL_ORIGIN}/`, options);
    if (signal.aborted) return response;
    if (response.status !== 204 || response.headers.get('X-CloudSSH-Local') !== 'embed-v1') {
      forgetObservation(true);
    } else {
      const routeCapable = Boolean(readRoutePermit(response) || readLocalSite(response.headers));
      recordObservation(routeCapable, routeCapable && source === 'device');
    }
    return response;
  } catch (error) {
    if (!signal.aborted || signal.reason?.name === 'TimeoutError') {
      forgetObservation(true);
    }
    throw error;
  }
}
