import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { getLocale, localizedElement, t } from './i18n';
import { canCheckLocalSilently, probeLocal } from './local-access';
import { readLocalSite } from './local-trust-guide';
import { createModalHeader } from './modal-ui';

/** Only reached from a real Connect/Duplicate, never from a background measurement. */
export function requestRouteAccess(
  issue: 'browser' | 'trust',
  signal: AbortSignal
): Promise<boolean> {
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
    const recheck = localizedElement('button', 'routing.accessCheck');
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

    async function check() {
      if (recheck.disabled || !dialog.open || document.hidden) return;
      recheck.disabled = true;
      trust.hidden = true;
      trust.removeAttribute('href');
      hint.textContent = t('local.checking');
      try {
        // The original gesture has expired. Never trigger another browser
        // prompt here. This HEAD is only for the site confirmation link;
        // routing must obtain its own fresh permit after the dialog closes.
        if (!(await canCheckLocalSilently())) {
          hint.textContent = t('routing.browserHelp');
          return;
        }
        if (!dialog.open || signal.aborted || document.hidden) return;
        const head = await probeLocal(
          AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(5000)])
        );
        if (!dialog.open || signal.aborted) return;
        const site =
          head.status === 204 && head.headers.get('X-CloudSSH-Local') === 'embed-v1'
            ? readLocalSite(head.headers)
            : null;
        if (!site) {
          hint.textContent = t('local.notDetected');
        } else if (site.trusted) {
          dialog.close('ready');
        } else {
          hint.textContent = t('routing.trustHelp');
          trust.href = `${LOCAL_ORIGIN}/site-trust#${site.id}.${getLocale()}`;
          trust.hidden = false;
        }
      } catch {
        if (dialog.open) hint.textContent = t('local.notDetected');
      } finally {
        recheck.disabled = false;
      }
    }
    recheck.onclick = () => void check();
    document.body.append(dialog);
    dialog.showModal();
    if (issue === 'trust') void check();
    else hint.textContent = t('routing.browserHelp');
  });
}
