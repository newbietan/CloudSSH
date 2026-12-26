import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { getLocale, localizedElement, onLocaleChange, t } from './i18n';

// Presentation only. No request, permit or trust decision goes into browser storage.
const seenKey = 'cloudssh_site_trust_guide_seen';
const setupKey = 'cloudssh_local_setup_until';
const setupWindow = 30 * 60_000;
let seen = false;
let setupUntil = 0;

function alreadyShown(): boolean {
  try {
    return seen || localStorage.getItem(seenKey) === 'true';
  } catch {
    return seen;
  }
}

function finishGuide() {
  seen = true;
  setupUntil = 0;
  try {
    localStorage.setItem(seenKey, 'true');
  } catch {
    // Keep the in-memory choice if storage is blocked.
  }
  try {
    sessionStorage.removeItem(setupKey);
  } catch {
    // A stale timestamp cannot override the preference.
  }
}

// The installation instructions ask users to reload. Carry that explicit intent
// across a reload in this tab, not across every visit or ordinary card restore.
export function beginLocalSetup() {
  if (location.protocol !== 'https:' || alreadyShown()) return;
  setupUntil = Date.now() + setupWindow;
  try {
    sessionStorage.setItem(setupKey, String(setupUntil));
  } catch {
    // A same-page retry still works.
  }
}

export function returningFromLocalSetup() {
  if (location.protocol !== 'https:' || alreadyShown()) return false;
  let until = setupUntil;
  try {
    until ||= Number(sessionStorage.getItem(setupKey));
  } catch {
    // Only the same-page intent is available.
  }
  const remaining = until - Date.now();
  return remaining > 0 && remaining <= setupWindow;
}

export function readLocalSite(headers: Headers) {
  const features = headers.get('X-CloudSSH-Features')?.split(/\s+/) ?? [];
  const id = headers.get('X-CloudSSH-Site-Request') ?? '';
  if (
    location.protocol !== 'https:' ||
    !features.includes('site-trust-v1') ||
    !/^[\w-]{43}$/.test(id)
  ) {
    return null;
  }
  return { id, trusted: features.includes('smart-route-v3') };
}

/** The add form keeps a manual link. The list only finishes an explicit setup. */
export function localSiteControl(signal: AbortSignal, refresh: () => void, setup?: HTMLElement) {
  const link = localizedElement('a', 'local.trustSite');
  link.className = 'local-site-trust text-xs text-primary';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  let guide: HTMLElement | undefined;
  let requestId = '';
  let trusted: boolean | undefined;
  let lastCheck = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function removeGuide() {
    guide?.remove();
    guide = undefined;
    link.classList.remove('cyber-button');
  }

  function syncLink() {
    if (!requestId || signal.aborted) return;
    const key = trusted ? 'local.trustedSites' : 'local.trustSite';
    link.dataset.i18n = key;
    link.textContent = t(key);
    link.href = `${LOCAL_ORIGIN}/site-trust#${trusted ? 'manage' : requestId}.${getLocale()}`;
    if (!guide && setup && link.parentNode !== setup.parentNode) setup.before(link);
  }

  function offer() {
    if (guide || !requestId || trusted || document.hidden || signal.aborted || alreadyShown())
      return;
    if (!setup && !returningFromLocalSetup()) return;
    const slot = setup ? setup.parentElement : document.getElementById('server-list-notice');
    if (!slot) return;
    guide = document.createElement('section');
    guide.className = 'local-trust-guide';
    guide.classList.toggle('is-standalone', !setup);
    link.classList.add('cyber-button');
    const copy = document.createElement('div');
    if (!setup) copy.append(localizedElement('strong', 'local.ready'));
    copy.append(localizedElement('p', 'local.trustGuide'));
    const actions = document.createElement('div');
    actions.className = 'local-trust-actions';
    const later = localizedElement('button', 'local.trustLater');
    later.type = 'button';
    later.className = 'text-xs text-muted';
    later.onclick = () => {
      clearTimeout(timer);
      removeGuide();
      syncLink();
      (setup ? link : document.getElementById('show-local-devices'))?.focus({
        preventScroll: true,
      });
    };
    actions.append(link, later);
    guide.append(copy, actions);
    if (setup) slot.append(guide);
    else slot.before(guide);
    finishGuide();
  }

  // noopener isolates the confirmation page. Some browsers keep this window
  // focused, so briefly recheck the credentialless HEAD after an explicit click.
  function recheck(delay: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!link.isConnected || signal.aborted) return;
      if (delay < 8000) recheck(delay * 2);
      refresh();
    }, delay);
  }
  const renew = () => {
    if (Date.now() - lastCheck > 60_000) refresh();
  };
  link.addEventListener('click', () => recheck(1000), { signal });
  link.addEventListener('focus', renew, { signal });
  link.addEventListener('pointerenter', renew, { signal });
  document.addEventListener('visibilitychange', offer, { signal });
  const stopLocaleSync = onLocaleChange(syncLink);
  signal.addEventListener(
    'abort',
    () => {
      stopLocaleSync();
      clearTimeout(timer);
      removeGuide();
      link.remove();
    },
    { once: true }
  );

  return {
    active: () => link.isConnected,
    update(site: ReturnType<typeof readLocalSite>) {
      if (signal.aborted) return;
      // A restored device grid is not an invitation to onboard this site.
      if (!setup && !guide && !returningFromLocalSetup()) return;
      lastCheck = Date.now();
      requestId = site?.id ?? '';
      if (!site) {
        clearTimeout(timer);
        removeGuide();
        link.remove();
        link.removeAttribute('href');
        return;
      }
      const allowed = site.trusted;
      if (trusted !== allowed && (allowed || trusted !== undefined)) {
        clearTimeout(timer);
        window.dispatchEvent(new Event('cloudssh:site-trust-changed'));
      }
      trusted = allowed;
      if (trusted) {
        removeGuide();
        if (!alreadyShown()) finishGuide();
      }
      syncLink();
      offer();
    },
  };
}
