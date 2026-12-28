import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { readLocalSite } from './local-trust-guide';

// Both Local UI and explicit SSH connections use the same loopback HEAD.
// Its success is never a site grant, a cached permit, or authority to dial.
const seenKey = 'cloudssh_local_seen';
let observed = false;
// UI evidence only. Neither a previous tab nor a permission setting proves
// that CloudSSH Local is installed here. Never probe just to show a prompt.
let detectedAt: number | undefined;
export function recentlyDetectedLocal() {
  if (detectedAt === undefined) return false;
  const age = Date.now() - detectedAt;
  return age >= 0 && age < 5 * 60_000;
}
const watched = new Map<string, PermissionStatus>();

function forgetObservation() {
  observed = false;
  try {
    sessionStorage.removeItem(seenKey);
  } catch {
    // Storage is optional.
  }
}

export function localDeviceReady(source: 'device' | 'connect' = 'device') {
  detectedAt = Date.now();
  if (observed) return;
  observed = true;
  try {
    sessionStorage.setItem(seenKey, 'true');
  } catch {
    // Evidence is still available to this document.
  }
  if (source === 'device') window.dispatchEvent(new Event('cloudssh:local-device-ready'));
}

function permissionChanged(event: Event) {
  forgetObservation();
  const granted = (event.currentTarget as PermissionStatus).state === 'granted';
  window.dispatchEvent(
    new CustomEvent('cloudssh:local-permission-changed', { detail: { granted } })
  );
}

export function resetLocalAccess() {
  for (const status of watched.values()) status.removeEventListener('change', permissionChanged);
  watched.clear();
  detectedAt = undefined;
  forgetObservation();
}

type NetworkPermission = 'loopback-network' | 'local-network-access' | 'local-network';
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
  forgetObservation();
  return 'denied';
}

// Only fixed diagnostics leave this module; never expose a PermissionStatus or an error.
export async function localAccessBlock(
  interactive = false,
  allowTabHint = false
): Promise<LocalAccessBlock | null> {
  const loopback = await permission('loopback-network');
  if (loopback === 'granted') return null;
  if (loopback === 'denied') return 'loopback-network-denied';
  if (loopback === 'prompt') {
    // LAN and loopback are distinct. A LAN denial (or a combined alias)
    // cannot veto a user's request for 127.0.0.1 when loopback itself asks.
    // Silent probes still need current-page evidence AND an older grant.
    if (!observed) return 'loopback-network-prompt';
    const legacy = await permission('local-network-access');
    if (legacy === 'denied')
      return interactive ? 'loopback-network-prompt' : 'local-network-access-denied';
    if ((await permission('local-network')) === 'denied')
      return interactive ? 'loopback-network-prompt' : 'local-network-denied';
    return observed && legacy === 'granted' ? null : 'loopback-network-prompt';
  }
  for (const name of ['local-network-access', 'local-network'] as const) {
    const state = await permission(name);
    if (state !== undefined) return state === 'granted' ? null : `${name}-${state}`;
  }
  // Only engines with no queryable name can reuse an ordinary check from
  // earlier in this tab. This cannot turn a queryable prompt into a grant.
  if (observed) return null;
  try {
    if (allowTabHint && sessionStorage.getItem(seenKey) === 'true') return null;
  } catch {
    // Storage is optional.
  }
  return 'local-permission';
}

// The preflight before showing the dialog installed the live listener. A
// still-pending native request can start in the button's own click handler.
// Never use this for silent checks or to infer a grant.
export function pendingLocalPermission(): LocalAccessBlock | undefined {
  for (const name of ['loopback-network', 'local-network-access', 'local-network'] as const) {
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
  return (await localAccessBlock(false, true)) === null;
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
export async function probeLocal(signal: AbortSignal) {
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
      detectedAt = undefined;
      forgetObservation();
    } else {
      detectedAt =
        readRoutePermit(response) || readLocalSite(response.headers) ? Date.now() : undefined;
    }
    return response;
  } catch (error) {
    if (!signal.aborted || signal.reason?.name === 'TimeoutError') {
      detectedAt = undefined;
      forgetObservation();
    }
    throw error;
  }
}
