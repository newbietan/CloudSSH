import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { getLocale, localizedElement, t, type TranslationKey } from './i18n';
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

function link(url: string, label: string): HTMLAnchorElement {
  const node = document.createElement('a');
  node.href = url;
  node.textContent = label;
  node.rel = 'noopener noreferrer';
  node.target = '_blank';
  node.className = 'text-primary underline underline-offset-4';
  return node;
}

function installation(): HTMLElement {
  const body = document.createElement('section');
  body.className = 'local-install';
  const platform = document.createElement('select');
  platform.className = 'terminal-input w-full';
  platform.setAttribute('aria-label', t('local.platform'));
  for (const [value, label] of targets) platform.add(new Option(label, value));
  platform.selectedIndex = /Windows/.test(navigator.userAgent) ? 2 : /Mac/.test(navigator.userAgent) ? 0 : 4;
  const download = link('', '');
  const command = document.createElement('code');
  command.className = 'block p-3 bg-black/10 text-xs select-all whitespace-pre-wrap break-all';
  const [run, ...ids] = (typeof __LOCAL_ARTIFACTS__ === 'string' ? __LOCAL_ARTIFACTS__ : '').split(',');
  const update = () => {
    const id = ids[platform.selectedIndex];
    const direct = /^\d+$/.test(run) && /^\d+$/.test(id ?? '');
    const name = `cloudssh-local-${platform.value}`;
    download.classList.add('block', 'break-all');
    download.textContent = t(direct ? 'local.download' : 'local.find', { name });
    download.href = direct ? `${repo}/actions/runs/${run}/artifacts/${id}` :
      `${repo}/actions/workflows/deploy.yml?query=branch%3Atest+is%3Asuccess`;
    const site = /^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(location.origin) ? ` ${location.origin}` : '';
    command.textContent = (platform.value.startsWith('windows') ? '.\\cloudssh-local.exe install' :
      'chmod +x ./cloudssh-local\n./cloudssh-local install') + site;
  };
  update();
  platform.addEventListener('change', update);
  body.append(localizedElement('h3', 'local.first'), platform, download,
    localizedElement('p', 'local.install'), command, localizedElement('p', 'local.after'),
    link(`${repo}/blob/test/docs/local-ssh.md`, t('local.guide')));
  return body;
}

/** Invoked only after an explicit click. No cloud API or SSH fields are involved. */
export function mountLocalDevice(container: HTMLElement, modal: HTMLElement): () => void {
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
  const open = link(LOCAL_ORIGIN + '/', t('local.open'));
  open.classList.add('local-device-open');
  container.classList.add('local-device');
  container.replaceChildren(bar, content, open);
  let pending: AbortController | undefined;
  let frame: HTMLIFrameElement | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let online = false;
  let checking = false;
  let lastCheck = 0;

  function show(key: TranslationKey, ready = false): void {
    status.dataset.i18n = key;
    status.textContent = t(key);
    bar.classList.toggle('is-online', ready);
    retry.hidden = ready || key === 'local.checking';
  }

  function removeFrame(): void {
    clearTimeout(timeout);
    frame?.remove();
    frame = undefined;
    modal.classList.remove('local-device-session');
    const heading = modal.querySelector<HTMLElement>('#modal-title');
    if (heading) heading.textContent = t('server.add');
  }

  function unavailable(standalone: boolean): void {
    removeFrame();
    online = false;
    checking = false;
    if (standalone) {
      show('local.standalone');
      content.replaceChildren(localizedElement('p', 'local.authorize'),
        link(`${repo}/blob/test/docs/local-ssh.md`, t('local.guide')));
    } else {
      show('local.notDetected');
      content.replaceChildren(localizedElement('p', 'local.permission'), installation());
    }
  }

  window.addEventListener('message', event => {
    if (!frame || event.origin !== LOCAL_ORIGIN || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (data?.type !== 'cloudssh-local-layout' || typeof data.terminal !== 'boolean' ||
        !Number.isFinite(data.height)) return;
    clearTimeout(timeout);
    checking = false;
    online = true;
    show('local.ready', true);
    frame.hidden = false;
    frame.style.height = `${Math.max(240, Math.min(1400, Math.ceil(data.height)))}px`;
    modal.classList.toggle('local-device-session', data.terminal);
    const heading = modal.querySelector<HTMLElement>('#modal-title');
    if (heading) heading.textContent = t(data.terminal ? 'local.title' : 'server.add');
  }, { signal: events.signal });

  async function check(): Promise<void> {
    if (checking || events.signal.aborted || modal.classList.contains('local-device-session')) return;
    const signal = (pending = new AbortController()).signal;
    checking = true;
    lastCheck = Date.now();
    if (!online) {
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
      if (response.status !== 204 || mode !== 'embed-v1') {
        unavailable(response.status === 204 && mode === 'standalone');
        return;
      }
      if (online) { checking = false; return; }
      frame = document.createElement('iframe');
      frame.title = t('local.title');
      frame.className = 'local-device-frame';
      frame.hidden = true;
      frame.referrerPolicy = 'origin';
      frame.sandbox.add('allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-downloads');
      frame.src = LOCAL_ORIGIN + '/';
      frame.addEventListener('load', () => {
        // Allowlisted display preferences only. No credentials, account, target or custom CSS.
        const theme = document.documentElement.dataset.theme ?? '';
        frame?.contentWindow?.postMessage({
          type: 'cloudssh-local-display', locale: getLocale(), theme: isBuiltInTheme(theme) ? theme : null,
        }, LOCAL_ORIGIN);
      });
      content.replaceChildren(frame);
      timeout = setTimeout(() => unavailable(true), 9000);
    } catch {
      if (!signal.aborted) unavailable(false);
    }
  }
  retry.addEventListener('click', () => void check());
  const refresh = () => {
    if (!document.hidden && Date.now() - lastCheck > 1200) void check();
  };
  window.addEventListener('focus', refresh, { signal: events.signal });
  document.addEventListener('visibilitychange', refresh, { signal: events.signal });
  void check();
  return () => {
    events.abort();
    pending?.abort();
    removeFrame();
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
