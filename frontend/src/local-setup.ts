import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { getLocale, localizedElement, onLocaleChange, t, type TranslationKey } from './i18n';
import { createModalHeader } from './modal-ui';
import { supportsLocalDevice } from './local-platform';
import { confirmAction } from './ui-feedback';
import { isBuiltInTheme } from './theme';

// Only the official test push injects artifact IDs. Never accept download URLs from the page.
declare const __LOCAL_ARTIFACTS__: string;
const targets = [
  ['darwin-arm64', 'macOS · Apple Silicon'], ['darwin-amd64', 'macOS · Intel'],
  ['windows-amd64', 'Windows · x64'], ['windows-arm64', 'Windows · ARM64'],
  ['linux-amd64', 'Linux · x64'], ['linux-arm64', 'Linux · ARM64'],
];
const repo = 'https://github.com/newbietan/CloudSSH';

function installation(): HTMLElement {
  const body = document.createElement('section');
  body.className = 'local-install';
  const platform = document.createElement('select');
  platform.className = 'terminal-input w-full';
  platform.setAttribute('aria-label', t('local.platform'));
  for (const [value, label] of targets) platform.add(new Option(label, value));
  platform.selectedIndex = /Windows/.test(navigator.userAgent) ? 2 : /Mac/.test(navigator.userAgent) ? 0 : 4;
  const download = document.createElement('a');
  download.rel = 'noopener noreferrer';
  download.target = '_blank';
  download.className = 'block break-all text-primary underline underline-offset-4';
  const command = document.createElement('code');
  command.className = 'block p-3 bg-black/10 text-xs select-all whitespace-pre-wrap break-all';
  const [run, ...ids] = (typeof __LOCAL_ARTIFACTS__ === 'string' ? __LOCAL_ARTIFACTS__ : '').split(',');
  const update = () => {
    const id = ids[platform.selectedIndex];
    const direct = /^\d+$/.test(run) && /^\d+$/.test(id ?? '');
    const name = `cloudssh-local-${platform.value}`;
    download.textContent = t(direct ? 'local.download' : 'local.find', { name });
    download.href = direct ? `${repo}/actions/runs/${run}/artifacts/${id}` :
      `${repo}/actions/workflows/deploy.yml?query=branch%3Atest+is%3Asuccess`;
    command.textContent = platform.value.startsWith('windows') ? '.\\cloudssh-local.exe install' :
      'chmod +x ./cloudssh-local\n./cloudssh-local install';
  };
  update();
  platform.addEventListener('change', update);
  body.append(platform, download, command);
  return body;
}

export type LocalMountMode = 'dialog' | 'add' | 'cards';

/** Invoked only after an explicit click. No cloud API or SSH fields are involved. */
export function mountLocalDevice(
  container: HTMLElement,
  modal: HTMLElement,
  mode: LocalMountMode = 'dialog'
): () => void {
  const cards = mode === 'cards';
  const hideSaved = mode === 'add';
  if (!supportsLocalDevice()) return () => {};
  const events = new AbortController();
  const bar = document.createElement('div');
  bar.className = 'local-device-status';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const retry = localizedElement('button', 'local.retry');
  retry.type = 'button';
  retry.className = 'cyber-button px-3 py-2 text-primary text-xs';
  bar.append(status, retry);
  const content = document.createElement('div');
  content.className = 'local-device-content';
  container.classList.add('local-device');
  container.replaceChildren(bar, content);
  let pending: AbortController | undefined;
  let frame: HTMLIFrameElement | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let online = false;
  let checking = false;
  let lastCheck = 0;
  let displaySent = false;
  let reveal = 0;

  function show(key: TranslationKey, ready = false): void {
    container.setAttribute('aria-busy', String(key === 'local.checking'));
    if (key !== 'local.checking') {
      modal.classList.remove('local-device-pending');
      container.style.removeProperty('min-height');
    }
    status.dataset.i18n = key;
    status.textContent = t(key);
    bar.classList.toggle('is-online', ready);
    bar.hidden = cards && ready;
    retry.hidden = ready || key === 'local.checking';
  }

  function removeFrame(): void {
    clearTimeout(timeout);
    cancelAnimationFrame(reveal);
    reveal = 0;
    displaySent = false;
    frame?.remove();
    frame = undefined;
    modal.classList.remove('local-device-session', 'local-device-dialog');
    if (cards) return;
    const heading = modal.querySelector<HTMLElement>('#modal-title');
    if (heading) heading.textContent = t('server.add');
  }

  function unavailable(key: 'local.notDetected' | 'local.update' | 'local.unavailable'): void {
    removeFrame();
    online = false;
    checking = false;
    show(key);
    if (cards || key === 'local.unavailable') content.replaceChildren();
    else content.replaceChildren(installation());
  }

  window.addEventListener('message', event => {
    if (!frame || !displaySent || event.origin !== LOCAL_ORIGIN || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (data?.type !== 'cloudssh-local-layout' || typeof data.terminal !== 'boolean' ||
        !Number.isFinite(data.height)) return;
    clearTimeout(timeout);
    // Lay out the frame at its actual width before revealing it. Coalesce any
    // initial reports from older companions into a single visible commit.
    if (!online && !reveal) {
      reveal = requestAnimationFrame(() => {
        reveal = 0;
        if (!frame || events.signal.aborted) return;
        checking = false;
        online = true;
        show('local.ready', true);
        frame.inert = false;
      });
    }
    const overlayDialog = cards && !data.terminal && data.dialog === true;
    modal.classList.toggle('local-device-session', data.terminal);
    modal.classList.toggle('local-device-dialog', overlayDialog);
    if (data.terminal || overlayDialog) {
      frame.style.removeProperty('height');
      frame.style.removeProperty('min-height');
    } else if (cards) {
      frame.style.removeProperty('height');
      frame.style.minHeight = `${Math.max(32, Math.min(1400, Math.ceil(data.height)))}px`;
    } else {
      frame.style.removeProperty('min-height');
      frame.style.height = `${Math.max(240, Math.min(1400, Math.ceil(data.height)))}px`;
    }
    if (cards && [1, 2, 3].includes(data.span)) {
      modal.style.setProperty('--card-span', String(data.span));
    }
    if (cards) return;
    const heading = modal.querySelector<HTMLElement>('#modal-title');
    if (heading) heading.textContent = t('server.add');
  }, { signal: events.signal });

  async function check(): Promise<void> {
    if (checking || events.signal.aborted || modal.classList.contains('local-device-session') ||
        modal.classList.contains('local-device-dialog')) return;
    const signal = (pending = new AbortController()).signal;
    checking = true;
    lastCheck = Date.now();
    if (!online) {
      // Preserve the existing offline card while checking again on focus or retry.
      if (content.firstChild) container.style.minHeight = `${container.offsetHeight}px`;
      show('local.checking');
      content.replaceChildren();
    }
    try {
      const response = await fetch(LOCAL_ORIGIN + '/', {
        method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      });
      if (signal.aborted) return;
      const mode = response.headers.get('X-CloudSSH-Local');
      if (response.status !== 204 || (mode !== 'embed-v1' && mode !== 'standalone')) {
        unavailable('local.notDetected');
        return;
      }
      // Older local engines drop the initial probe and restart every healthy shell.
      const features = response.headers.get('X-CloudSSH-Features')?.split(/\s+/);
      if (mode !== 'embed-v1' || response.headers.get('X-CloudSSH-Session') !== 'single-use' ||
          response.headers.get('X-CloudSSH-Vault') !== 'v1' ||
          response.headers.get('X-CloudSSH-Credentials') !== 'browser-key' ||
          !features?.includes('early-pong') || !features.includes('device-cards') ||
          !features.includes('device-edit')) {
        unavailable('local.update');
        return;
      }
      if (online) { checking = false; return; }
      frame = document.createElement('iframe');
      frame.title = t(cards ? 'local.saved' : 'local.title');
      frame.className = 'local-device-frame';
      frame.inert = true;
      frame.referrerPolicy = 'origin';
      frame.sandbox.add('allow-scripts', 'allow-same-origin');
      frame.sandbox.add('allow-forms', 'allow-downloads');
      frame.src = LOCAL_ORIGIN + (cards ? '/devices' : '/');
      frame.addEventListener('load', event => {
        if (event.target !== frame) return;
        displaySent = true;
        syncDisplay();
      });
      content.replaceChildren(frame);
      timeout = setTimeout(() => unavailable('local.unavailable'), 9000);
    } catch {
      if (!signal.aborted) unavailable('local.notDetected');
    }
  }
  retry.addEventListener('click', () => void check());
  const refresh = () => {
    if (!document.hidden && Date.now() - lastCheck > 1200) void check();
  };
  function syncDisplay(): void {
    if (!displaySent || !frame) return;
    // Layout only. No credentials, search terms, account, target or custom CSS.
    const theme = document.documentElement.dataset.theme ?? '';
    const columns = window.innerWidth >= 1024 ? 3 : window.innerWidth >= 768 ? 2 : 1;
    frame.contentWindow?.postMessage({
      type: 'cloudssh-local-display', locale: getLocale(), theme: isBuiltInTheme(theme) ? theme : null,
      ...(cards ? { columns } : { hideSaved }),
    }, LOCAL_ORIGIN);
  }
  if (cards) {
    window.addEventListener('resize', syncDisplay, { signal: events.signal });
    events.signal.addEventListener('abort', onLocaleChange(syncDisplay), { once: true });
    const theme = new MutationObserver(syncDisplay);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    events.signal.addEventListener('abort', () => theme.disconnect(), { once: true });
  } else {
    window.addEventListener('focus', refresh, { signal: events.signal });
    document.addEventListener('visibilitychange', refresh, { signal: events.signal });
  }
  void check();
  return () => {
    events.abort();
    pending?.abort();
    removeFrame();
    container.removeAttribute('aria-busy');
    container.style.removeProperty('min-height');
    container.replaceChildren();
  };
}

export function confirmLocalClose(): Promise<boolean> {
  return confirmAction({
    title: t('local.title'), message: t('local.closeSession'),
    confirmText: t('terminal.disconnect'), variant: 'warning',
  });
}

// Anonymous deployments have no server manager; keep their original entry point.
export function initLocalSetup(): void {
  if (!supportsLocalDevice()) return;
  const target = document.getElementById('connection-form-container');
  if (!target) return;
  const button = localizedElement('button', 'local.title');
  button.type = 'button';
  button.id = 'local-anonymous-btn';
  button.className = 'cyber-button text-primary py-2 px-3 text-xs font-bold mt-4 w-full';
  button.addEventListener('click', () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'app-modal';
    dialog.setAttribute('aria-labelledby', 'local-title');
    dialog.style.setProperty('--app-modal-width', '34rem');
    const panel = document.createElement('section');
    panel.className = 'app-modal__panel';
    const dismiss = async () => {
      if (!dialog.classList.contains('local-device-session') || await confirmLocalClose()) dialog.close();
    };
    dialog.addEventListener('cancel', event => { event.preventDefault(); void dismiss(); });
    const { header } = createModalHeader('local-title', 'local.title', () => void dismiss());
    header.classList.add('app-modal__header--bar');
    const body = document.createElement('div');
    body.className = 'app-modal__inset';
    panel.append(header, body);
    dialog.append(panel);
    document.body.append(dialog);
    dialog.showModal();
    const dispose = mountLocalDevice(body, dialog);
    dialog.addEventListener('close', () => { dispose(); dialog.remove(); }, { once: true });
  });
  target.after(button);
}
