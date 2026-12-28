import { localizedElement } from './i18n';
import {
  activeLocalClick,
  localAccessBlock,
  localDeviceReady,
  mayRequestLocalAccess,
  pendingLocalPermission,
  probeLocal,
  readRoutePermit,
} from './local-access';
import { readLocalSite } from './local-trust-guide';
import { createModalHeader } from './modal-ui';

export type RouteAccessDecision = 'ready' | 'continue' | 'disabled';

export async function checkRouteAccess(
  signal: AbortSignal,
  request: MouseEvent
): Promise<'ready' | 'continue' | 'browser'> {
  if (!activeLocalClick(request)) return 'browser';
  const blocked = pendingLocalPermission() ?? (await localAccessBlock());
  if (blocked && !mayRequestLocalAccess(blocked)) return 'continue';
  if (!activeLocalClick(request)) return 'browser';
  if (signal.aborted || document.hidden || !navigator.onLine) return 'continue';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(blocked ? 30000 : 5000)]);
  let head: Response;
  try {
    head = await probeLocal(deadline, 'connect');
  } catch {
    // Abort or 30s timeout: let the user's connection proceed through Worker.
    if (signal.aborted || deadline.aborted) return 'continue';
    // Re-check permission after the failed request:
    // - null ('granted'): browser allowed access, so CloudSSH Local is not running -> silent Worker.
    // - '*-denied': user explicitly declined the native browser prompt -> silent Worker.
    // - '*-prompt' / 'local-permission': native prompt was suppressed or dismissed -> show guidance.
    const after = await localAccessBlock();
    if (after === null || after.endsWith('-denied')) return 'continue';
    return 'browser';
  }
  if (
    deadline.aborted ||
    head.status !== 204 ||
    head.headers.get('X-CloudSSH-Local') !== 'embed-v1'
  )
    return 'continue';
  const permitted = !!readRoutePermit(head);
  if (permitted || readLocalSite(head.headers)) localDeviceReady('connect');
  // Local trust is separate. Without a permit, continue through Worker
  // rather than opening another guide or granting trust on the user's behalf.
  if (!permitted) return 'continue';
  // A verified 204 + valid permit from 127.0.0.1:37629 is direct proof that
  // loopback access works in this browser, even when Permissions API still
  // reports 'prompt' (e.g., local proxy or non-blocking LNA rollout).
  return 'ready';
}

/** Only reached when a real Connect/Duplicate probe failed while permission still asks. */
export function requestRouteAccess(signal: AbortSignal): Promise<RouteAccessDecision> {
  if (signal.aborted || document.hidden) return Promise.resolve('continue');
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'app-modal';
    dialog.style.setProperty('--app-modal-width', '28rem');
    dialog.setAttribute('aria-labelledby', 'route-access-title');
    dialog.setAttribute('aria-describedby', 'route-access-help');
    const panel = document.createElement('section');
    panel.className = 'app-modal__panel app-modal__inset';
    const { header } = createModalHeader('route-access-title', 'routing.accessTitle', () =>
      dialog.close()
    );
    // Only the wording varies by browser. Access is decided by the Permissions API.
    const help = /\bFirefox\//i.test(navigator.userAgent)
      ? 'routing.browserHelpFirefox'
      : 'routing.browserHelp';
    const hint = localizedElement('p', help);
    hint.id = 'route-access-help';
    hint.className = 'text-sm text-muted mt-3 leading-relaxed whitespace-pre-line';
    hint.setAttribute('role', 'status');
    const actions = document.createElement('div');
    actions.className = 'flex flex-wrap gap-3 justify-end mt-5';
    const later = localizedElement('button', 'routing.accessLater');
    later.type = 'button';
    later.className = 'text-xs text-muted';
    later.onclick = (event) => {
      if (activeLocalClick(event)) dialog.close('disabled');
    };
    actions.append(later);
    panel.append(header, hint, actions);
    dialog.append(panel);

    const cancel = () => dialog.close();
    signal.addEventListener('abort', cancel, { once: true });
    dialog.addEventListener(
      'close',
      () => {
        signal.removeEventListener('abort', cancel);
        dialog.remove();
        resolve(!signal.aborted && dialog.returnValue === 'disabled' ? 'disabled' : 'continue');
      },
      { once: true }
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}
