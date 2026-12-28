import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { getLocale, localizedElement, t } from './i18n';
import {
  activeLocalClick,
  canCheckLocalSilently,
  localAccessBlock,
  localDeviceReady,
  mayRequestLocalAccess,
  probeLocal,
  readRoutePermit,
} from './local-access';
import { readLocalSite } from './local-trust-guide';
import { createModalHeader } from './modal-ui';

export type RouteAccessIssue = 'prompt' | 'browser' | 'trust';

// Only the first explicit permission button can ask the browser. All other
// checks, including the return from the trust page, must be silent.
export async function checkRouteAccess(signal: AbortSignal, request?: MouseEvent) {
  const blocked = await localAccessBlock(activeLocalClick(request));
  if (blocked && (!mayRequestLocalAccess(blocked) || !activeLocalClick(request))) return 'browser';
  if (signal.aborted || document.hidden || !navigator.onLine) return 'unavailable';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(blocked ? 30000 : 5000)]);
  let head: Response;
  try {
    head = await probeLocal(deadline);
  } catch {
    return blocked && !signal.aborted && !(await canCheckLocalSilently())
      ? 'browser'
      : 'unavailable';
  }
  if (
    deadline.aborted ||
    head.status !== 204 ||
    head.headers.get('X-CloudSSH-Local') !== 'embed-v1'
  )
    return 'unavailable';
  const site = readLocalSite(head.headers);
  const trusted = !!readRoutePermit(head);
  if (!trusted && (!site || site.trusted)) return 'unavailable';
  // A valid Local response proves reachability only. Do not retain the
  // permit or start a measurement while access is still ambiguous.
  localDeviceReady('connect');
  if (!(await canCheckLocalSilently())) return 'browser';
  return trusted ? 'ready' : site;
}

/** Only reached from a real Connect/Duplicate, never from a background measurement. */
export function requestRouteAccess(issue: RouteAccessIssue, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || document.hidden) return Promise.resolve(false);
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
    const hint = document.createElement('p');
    hint.id = 'route-access-help';
    hint.className = 'text-sm text-muted mt-3 leading-relaxed';
    hint.setAttribute('role', 'status');
    const trust = localizedElement('a', 'local.trustSite');
    trust.className = 'text-primary text-sm underline';
    trust.target = '_blank';
    trust.rel = 'noopener noreferrer';
    trust.hidden = true;
    const actions = document.createElement('div');
    actions.className = 'flex flex-wrap gap-3 justify-end mt-5';
    const later = localizedElement('button', 'routing.accessLater');
    later.type = 'button';
    later.className = 'text-xs text-muted';
    later.onclick = () => dialog.close();
    let canAsk = issue === 'prompt';
    const recheck = localizedElement(
      'button',
      canAsk ? 'routing.accessRequest' : 'routing.accessCheck'
    );
    recheck.type = 'button';
    recheck.className = 'cyber-button text-primary text-xs px-3 py-2';
    actions.append(later, recheck);
    panel.append(header, hint, trust, actions);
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
        resolve(!signal.aborted && dialog.returnValue === 'ready');
      },
      { once: true }
    );

    async function check(request?: MouseEvent) {
      if (recheck.disabled || !dialog.open || document.hidden || signal.aborted) return;
      recheck.disabled = true;
      trust.hidden = true;
      trust.removeAttribute('href');
      canAsk = false;
      hint.textContent = t(request ? 'routing.requesting' : 'local.checking');
      try {
        const result = await checkRouteAccess(AbortSignal.any([signal, lifetime.signal]), request);
        if (!dialog.open || signal.aborted) return;
        if (result === 'ready') {
          dialog.close('ready');
        } else if (result === 'browser') {
          hint.textContent = t('routing.browserHelp');
        } else if (!result || result === 'unavailable') {
          hint.textContent = t('routing.unavailableHelp');
        } else {
          hint.textContent = t('routing.trustHelp');
          trust.href = `${LOCAL_ORIGIN}/site-trust#${result.id}.${getLocale()}`;
          trust.hidden = false;
        }
      } finally {
        recheck.dataset.i18n = 'routing.accessCheck';
        recheck.textContent = t('routing.accessCheck');
        recheck.disabled = false;
      }
    }
    recheck.onclick = (event) => {
      if (activeLocalClick(event)) void check(canAsk ? event : undefined);
    };
    document.body.append(dialog);
    dialog.showModal();
    if (issue === 'trust') void check();
    else hint.textContent = t(canAsk ? 'routing.promptHelp' : 'routing.browserHelp');
  });
}
