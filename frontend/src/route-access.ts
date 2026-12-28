import { localizedElement, t } from './i18n';
import {
  activeLocalClick,
  canCheckLocalSilently,
  localAccessBlock,
  localDeviceReady,
  mayRequestLocalAccess,
  pendingLocalPermission,
  probeLocal,
  readRoutePermit,
} from './local-access';
import { readLocalSite } from './local-trust-guide';
import { createModalHeader } from './modal-ui';

export type RouteAccessIssue = 'prompt' | 'browser';
export type RouteAccessDecision = 'ready' | 'continue' | 'disabled';

// Only the first explicit permission button can ask the browser. Retrying
// after a manual settings change must be silent.
export async function checkRouteAccess(signal: AbortSignal, request?: MouseEvent) {
  const active = activeLocalClick(request);
  const pending = active ? pendingLocalPermission() : undefined;
  const blocked = pending ?? (await localAccessBlock(active));
  if (blocked && (!mayRequestLocalAccess(blocked) || !activeLocalClick(request))) return 'browser';
  if (signal.aborted || document.hidden || !navigator.onLine) return 'continue';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(blocked ? 30000 : 5000)]);
  let head: Response;
  try {
    head = await probeLocal(deadline);
  } catch {
    // A browser can grant access even if Local is not running. Don't ask
    // for the same grant again, and never treat a failure as a permit.
    if (signal.aborted) return 'continue';
    return blocked && (await canCheckLocalSilently()) ? 'continue' : 'browser';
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
  return (await canCheckLocalSilently()) ? 'ready' : 'browser';
}

/** Only reached from a real Connect/Duplicate, never from a background measurement. */
export function requestRouteAccess(
  issue: RouteAccessIssue,
  signal: AbortSignal
): Promise<RouteAccessDecision> {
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
    let canAsk = issue === 'prompt';
    const hint = localizedElement('p', canAsk ? 'routing.promptHelp' : 'routing.browserHelp');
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
    const recheck = localizedElement(
      'button',
      canAsk ? 'routing.accessRequest' : 'routing.accessCheck'
    );
    recheck.type = 'button';
    recheck.className = 'cyber-button text-primary text-xs px-3 py-2';
    actions.append(later, recheck);
    panel.append(header, hint, actions);
    dialog.append(panel);

    const lifetime = new AbortController();
    const cancel = () => dialog.close();
    signal.addEventListener('abort', cancel, { once: true });
    dialog.addEventListener(
      'close',
      () => {
        lifetime.abort();
        signal.removeEventListener('abort', cancel);
        dialog.remove();
        const decision = dialog.returnValue;
        if (!signal.aborted && (decision === 'disabled' || decision === 'ready')) resolve(decision);
        else resolve('continue');
      },
      { once: true }
    );

    recheck.onclick = async (event) => {
      if (
        !activeLocalClick(event) ||
        recheck.disabled ||
        !dialog.open ||
        document.hidden ||
        signal.aborted
      )
        return;
      recheck.disabled = true;
      const request = canAsk ? event : undefined;
      canAsk = false;
      const pending = request ? 'routing.requesting' : 'local.checking';
      hint.dataset.i18n = pending;
      hint.textContent = t(pending);
      const result = await checkRouteAccess(AbortSignal.any([signal, lifetime.signal]), request);
      if (!dialog.open || signal.aborted) return;
      if (result !== 'browser') {
        dialog.close(result);
        return;
      }
      hint.dataset.i18n = 'routing.browserHelp';
      hint.textContent = t('routing.browserHelp');
      recheck.dataset.i18n = 'routing.accessCheck';
      recheck.textContent = t('routing.accessCheck');
      recheck.disabled = false;
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
