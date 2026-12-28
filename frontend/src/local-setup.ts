import {
  LOCAL_ORIGIN,
  type LocalBridgeToHost,
  type LocalBridgeToParent,
} from '../../src/local-protocol';
import { getLocale, localizedElement, onLocaleChange, t, type TranslationKey } from './i18n';
import {
  canCheckLocalSilently,
  enableSmartRouting,
  isSmartRoutingDisabled,
  localDeviceReady,
  probeLocal,
  resetLocalAccess,
  smartRoutingOptOutKey,
} from './local-access';
import { localFailureKey, type LocalExecResult, type SessionSocket } from './local-session';
import { beginLocalSetup, localSiteControl, readLocalSite, returningFromLocalSetup } from './local-trust-guide';
import { createModalHeader } from './modal-ui';
import { type LocalBuild, localUpdateState, supportsLocalDevice } from './local-platform';
import { confirmAction, notify } from './ui-feedback';
import { isBuiltInTheme } from './theme';

// Never use loopback data in download URLs. Only test builds add preview artifact IDs.
declare const __LOCAL_ARTIFACTS__: string;
declare const __LOCAL_BUILD__: LocalBuild | null;
const targets = [
  ['darwin-arm64', 'macOS · Apple Silicon'], ['darwin-amd64', 'macOS · Intel'],
  ['windows-amd64', 'Windows · x64'], ['windows-arm64', 'Windows · ARM64'],
  ['linux-amd64', 'Linux · x64'], ['linux-arm64', 'Linux · ARM64'],
];
const repo = 'https://github.com/newbietan/CloudSSH';

export interface BridgedLocalSession {
  sessionId: string;
  label: string;
  host: string;
  port: number;
  username: string;
  socket: SessionSocket;
}

export interface LocalDeviceMount {
  dispose(): void;
  hasActiveSessions(): boolean;
  isOnline(): boolean;
  syncDetails(name: string, tags: string): void;
  resetForm(): void;
  onSessionsEmpty(listener: () => void): void;
}

let localSessionHandler: ((session: BridgedLocalSession) => void) | null = null;

export function registerLocalSessionHandler(handler: typeof localSessionHandler): void {
  if (!handler) resetLocalAccess();
  localSessionHandler = handler;
}

class BridgedSubChannel implements SessionSocket {
  readyState: number = WebSocket.CONNECTING;
  binaryType: BinaryType = 'arraybuffer';
  onopen: SessionSocket['onopen'] = null;
  onmessage: SessionSocket['onmessage'] = null;
  onerror: SessionSocket['onerror'] = null;
  onclose: SessionSocket['onclose'] = null;

  constructor(
    private readonly id: number,
    private readonly sendToHost: (msg: LocalBridgeToHost) => void,
    private readonly release: (id: number) => void
  ) {}

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== WebSocket.OPEN) throw new Error('Channel not ready');
    const frame = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer
      : data;
    this.sendToHost({ kind: 'send', channel: this.id, data: frame });
  }

  close(code = 1000): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.release(this.id);
    queueMicrotask(() => this.onclose?.(new CloseEvent('close', { code })));
  }
}

export class BridgedLocalSocket implements SessionSocket {
  readyState: number = WebSocket.OPEN;
  binaryType: BinaryType = 'arraybuffer';
  onopen: SessionSocket['onopen'] = null;
  onerror: SessionSocket['onerror'] = null;
  onclose: SessionSocket['onclose'] = null;
  isLocal = true;

  private _onmessage: SessionSocket['onmessage'] = null;
  private readySent = false;
  private closed = false;
  private serial = 0;
  private channels = new Map<number, BridgedSubChannel>();
  private pendingExecs = new Map<string, { resolve: (res: LocalExecResult) => void; reject: (err: Error) => void }>();

  constructor(
    private readonly port: MessagePort,
    private readonly onReleased: () => void,
    readonly smartRoute?: import('../../src/route-protocol').RouteIdentity
  ) {}

  get onmessage(): SessionSocket['onmessage'] {
    return this._onmessage;
  }

  set onmessage(handler: SessionSocket['onmessage']) {
    this._onmessage = handler;
    if (handler && !this.readySent && !this.closed) {
      this.readySent = true;
      // Only start receiving after the terminal is bound. Older components wait for ready.
      this.port.onmessage = ({ data }: MessageEvent<LocalBridgeToParent>) => this.handleMessage(data);
      this.port.postMessage({ kind: 'ready' } satisfies LocalBridgeToHost);
    }
  }

  private sendToHost(msg: LocalBridgeToHost): void {
    if (this.closed) return;
    this.port.postMessage(msg);
  }

  private handleMessage(data: LocalBridgeToParent): void {
    if (this.closed || !data || typeof data !== 'object') return;
    if (data.kind === 'notice') {
      if (data.key === 'local.savedOk') notify(t(data.key), { variant: 'success' });
      else if (data.key === 'local.storageError' || data.key === 'terminal.hostKeySaveFailed') {
        notify(t(data.key), { variant: 'danger' });
      }
      return;
    }
    if (data.kind === 'agent_exec_result') {
      const pending = this.pendingExecs.get(data.execId);
      if (pending) {
        this.pendingExecs.delete(data.execId);
        pending.resolve({
          stdout: data.stdout,
          stderr: data.stderr,
          exitCode: data.exitCode,
          truncated: data.truncated,
          error: data.error,
        });
      }
      return;
    }
    if (data.kind === 'failed') {
      if (!this.smartRoute) notify(t(localFailureKey(data.reason)), { variant: 'danger' });
      this.finishClose(1006);
      return;
    }
    if (data.channel === 0) {
      if (data.kind === 'data') {
        this._onmessage?.(new MessageEvent('message', { data: data.data }));
      } else if (data.kind === 'close') {
        this.finishClose(data.code);
      }
      return;
    }
    const sub = this.channels.get(data.channel);
    if (!sub) return;
    if (data.kind === 'open') {
      sub.readyState = WebSocket.OPEN;
      sub.onopen?.(new Event('open'));
    } else if (data.kind === 'data') {
      sub.onmessage?.(new MessageEvent('message', { data: data.data }));
    } else if (data.kind === 'close') {
      this.channels.delete(data.channel);
      if (sub.readyState !== WebSocket.CLOSED) {
        sub.readyState = WebSocket.CLOSED;
        sub.onclose?.(new CloseEvent('close', { code: data.code }));
      }
    }
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== WebSocket.OPEN) throw new Error('Local session not open');
    const frame = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer
      : data;
    this.sendToHost({ kind: 'send', channel: 0, data: frame });
  }

  openSftp = (): SessionSocket => {
    const id = ++this.serial;
    const sub = new BridgedSubChannel(
      id,
      msg => this.sendToHost(msg),
      channelId => {
        this.channels.delete(channelId);
        this.sendToHost({ kind: 'close', channel: channelId });
      }
    );
    this.channels.set(id, sub);
    this.sendToHost({ kind: 'attach', channel: id });
    return sub;
  };

  setAgentActive(active: boolean): void {
    this.sendToHost({ kind: 'agent_activity', active });
  }

  executeAgentCommand = (execId: string, command: string, timeout: number): Promise<LocalExecResult> => {
    if (this.closed || this.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('SSH session closed'));
    }
    return new Promise<LocalExecResult>((resolve, reject) => {
      this.pendingExecs.set(execId, { resolve, reject });
      this.sendToHost({ kind: 'agent_exec', execId, command, timeout });
    });
  };

  abortAgentExec = (execId: string): void => {
    if (this.closed) return;
    this.sendToHost({ kind: 'agent_exec_abort', execId });
  };

  private finishClose(code: number): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
    for (const pending of this.pendingExecs.values()) {
      pending.reject(new Error('SSH session closed'));
    }
    this.pendingExecs.clear();
    for (const sub of this.channels.values()) {
      sub.readyState = WebSocket.CLOSED;
      sub.onclose?.(new CloseEvent('close', { code }));
    }
    this.channels.clear();
    this.port.onmessage = null;
    this.port.close();
    this.onReleased();
    queueMicrotask(() => this.onclose?.(new CloseEvent('close', { code })));
  }

  close(code = 1000): void {
    if (this.closed) return;
    try { this.port.postMessage({ kind: 'close', channel: 0 } satisfies LocalBridgeToHost); } catch { /* ignore */ }
    this.finishClose(code);
  }
}

// Reloading after setup closes Add Server. If cards are off, finish just the
// explicit setup in this tab without mounting a frame or asking for permission.
export function resumeLocalSetup(signal: AbortSignal) {
  if (!localSessionHandler || !supportsLocalDevice() || !returningFromLocalSetup()) return;
  let checking = false;
  const control = localSiteControl(signal, () => void refresh());
  async function refresh() {
    if (checking || signal.aborted || document.hidden ||
        (!control.active() && !returningFromLocalSetup())) return;
    checking = true;
    try {
      if (!(await canCheckLocalSilently())) {
        control.update(null);
        return;
      }
      if (signal.aborted || document.hidden) return;
      const { headers, status } = await probeLocal(AbortSignal.any([signal, AbortSignal.timeout(6000)]));
      control.update(status === 204 && localUpdateState(headers, __LOCAL_BUILD__) !== 'required'
        ? readLocalSite(headers) : null);
    } catch {
      control.update(null);
    } finally {
      checking = false;
    }
  }
  const onReturn = () => { if (control.active()) void refresh(); };
  window.addEventListener('focus', onReturn, { signal });
  document.addEventListener('visibilitychange', onReturn, { signal });
  if (document.hidden) document.addEventListener('visibilitychange', refresh, { once: true, signal });
  else void refresh();
}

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
  const notes = document.createElement('a');
  notes.rel = download.rel;
  notes.target = download.target;
  notes.className = 'block text-xs text-muted underline underline-offset-4';
  notes.href = `${repo}/releases/tag/cloudssh-local`;
  notes.textContent = t('local.releaseNotes');

  // The test site also offers its own candidate build for compatibility testing.
  const [run, ...ids] = __LOCAL_ARTIFACTS__.split(',');
  const preview = ids.length === targets.length &&
    [run, ...ids].every(id => /^[1-9]\d*$/.test(id)) ? notes.cloneNode() as HTMLAnchorElement : null;
  if (preview) preview.textContent = t('local.preview');
  const update = () => {
    const target = targets[platform.selectedIndex]?.[0];
    if (!target) return;
    const name = `cloudssh-local-${target}.zip`;
    download.textContent = t('local.download', { name });
    download.href = `${repo}/releases/download/cloudssh-local/${name}`;
    if (preview) preview.href = `${repo}/actions/runs/${run}/artifacts/${ids[platform.selectedIndex]}`;
    command.textContent = target.startsWith('windows') ? '.\\cloudssh-local.exe install' :
      'chmod +x ./cloudssh-local\n./cloudssh-local install';
  };
  update();
  platform.addEventListener('change', update);
  body.append(platform, download, notes);
  if (preview) body.append(preview);
  body.append(command);
  return body;
}

function showInstallationDialog(mode: 'install' | 'update'): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = `app-modal local-${mode}-dialog`;
  dialog.style.setProperty('--app-modal-width', '30rem');
  const titleId = `local-${mode}-title`;
  dialog.setAttribute('aria-labelledby', titleId);
  const panel = document.createElement('section');
  panel.className = 'app-modal__panel app-modal__inset';
  const { header } = createModalHeader(titleId, `local.${mode}Title`, () => dialog.close());
  const hint = localizedElement('p', `local.${mode}Hint`);
  hint.className = 'text-xs text-muted mt-3 leading-relaxed';
  panel.append(header, hint, installation());
  dialog.append(panel);
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.showModal();
  return dialog;
}

export type LocalMountMode = 'add' | 'cards';

const noopMount: LocalDeviceMount = {
  dispose() {},
  hasActiveSessions: () => false,
  isOnline: () => false,
  syncDetails() {},
  resetForm() {},
  onSessionsEmpty() {},
};

/** Only an explicitly selected form or an enabled card preference may invoke the probe. */
export function mountLocalDevice(
  container: HTMLElement,
  modal: HTMLElement,
  mode: LocalMountMode,
  options: {
    initialDetails?: { name: string; tags: string };
    promptInstall?: boolean;
    onCardsEmpty?: (empty: boolean) => void;
  } = {}
): LocalDeviceMount {
  const cards = mode === 'cards';
  const hideSaved = mode === 'add';
  const hideDetails = mode === 'add';
  // Only signed-in User Space registers a handler, even if a saved preference exists.
  if (!localSessionHandler || !supportsLocalDevice()) return noopMount;
  const events = new AbortController();
  const bar = document.createElement('div');
  bar.className = 'local-device-status';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const retry = localizedElement('button', 'local.retry');
  retry.type = 'button';
  retry.className = 'cyber-button px-3 py-2 text-primary text-xs';
  bar.append(status, retry);
  const setup = localizedElement('button', 'local.updateAvailable');
  setup.type = 'button';
  setup.hidden = true;
  setup.className = 'local-update-button text-xs text-primary';
  setup.setAttribute('aria-haspopup', 'dialog');
  // A banner above a cards iframe would offset that row from adjacent cloud cards.
  if (cards) document.getElementById('server-device-filter')?.after(setup);
  else bar.append(setup);
  const reenableRouting = !cards ? localizedElement('button', 'routing.reenable') : null;
  const syncReenable = (ready = online) => {
    if (!reenableRouting) return;
    const showButton = ready && location.protocol === 'https:' && isSmartRoutingDisabled();
    if (showButton) {
      if (reenableRouting.parentNode !== setup.parentNode) setup.before(reenableRouting);
    } else {
      reenableRouting.remove();
    }
  };
  if (reenableRouting) {
    reenableRouting.type = 'button';
    reenableRouting.className = 'local-routing-reenable text-xs text-primary';
    reenableRouting.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      enableSmartRouting();
      reenableRouting.remove();
      notify(t('routing.reenabled'), { variant: 'success' });
    });
    window.addEventListener('cloudssh:smart-routing-enabled', () => syncReenable(), { signal: events.signal });
    window.addEventListener('storage', (event) => {
      if (event.key === smartRoutingOptOutKey) syncReenable();
    }, { signal: events.signal });
  }
  const siteControl = localSiteControl(events.signal, () => refresh(), cards ? undefined : setup);
  let site: ReturnType<typeof readLocalSite> = null;
  let setupDialog: HTMLDialogElement | undefined;
  let initialCheck = true;
  function openSetup(): void {
    if (!setup.hidden && !setupDialog?.open) {
      beginLocalSetup();
      setupDialog = showInstallationDialog(online ? 'update' : 'install');
    }
  }
  setup.addEventListener('click', openSetup);
  const content = document.createElement('div');
  content.className = 'local-device-content';
  container.classList.add('local-device');
  container.replaceChildren(bar, content);
  let pending: AbortController | undefined;
  let frame: HTMLIFrameElement | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let online = false;
  let updateAvailable = false;
  let checking = false;
  let lastCheck = 0;
  let displaySent = false;
  let reveal = 0;
  let latestDetails = options.initialDetails ?? { name: '', tags: '' };
  const activeSessions = new Map<string, BridgedLocalSocket>();
  const ownsPanel = () => mode !== 'add' || modal.classList.contains('local-device-mode');
  const emptyListeners = new Set<() => void>();

  function releaseSession(sessionId: string): void {
    if (!activeSessions.delete(sessionId)) return;
    if (activeSessions.size === 0) {
      for (const listener of [...emptyListeners]) listener();
    }
  }

  function show(key: TranslationKey, ready = false): void {
    container.setAttribute('aria-busy', String(key === 'local.checking'));
    if (key !== 'local.checking') {
      if (ownsPanel()) modal.classList.remove('local-device-pending');
      container.style.removeProperty('min-height');
    }
    status.dataset.i18n = key;
    status.textContent = t(key);
    bar.classList.toggle('is-online', ready);
    const install = cards && key === 'local.notDetected';
    bar.hidden = cards && (ready || install);
    retry.hidden = ready || install || key === 'local.checking';
    setup.hidden = !install && !(ready && updateAvailable);
    if (setupDialog?.open && key !== 'local.checking' &&
        (setup.hidden || (ready && setupDialog.classList.contains('local-install-dialog')))) {
      setupDialog.close();
    }
    const setupKey = install ? 'local.installTitle' : 'local.updateAvailable';
    setup.dataset.i18n = setupKey;
    setup.textContent = t(setupKey);
    if (ready) localDeviceReady();
    siteControl.update(ready ? site : null);
    syncReenable(ready);
    if (install) {
      options.onCardsEmpty?.(true);
      // A restored preference or a late probe must not interrupt another task.
      if (initialCheck && options.promptInstall && setup.getClientRects().length && !document.querySelector('dialog[open]')) {
        openSetup();
      }
    }
    if (key !== 'local.checking') initialCheck = false;
  }

  function removeFrame(): void {
    clearTimeout(timeout);
    cancelAnimationFrame(reveal);
    reveal = 0;
    displaySent = false;
    frame?.remove();
    frame = undefined;
    if (ownsPanel()) modal.classList.remove('local-device-session', 'local-device-dialog');
    if (cards) modal.style.removeProperty('--card-span');
  }

  function unavailable(key: 'local.notDetected' | 'local.update' | 'local.unavailable'): void {
    removeFrame();
    online = false;
    checking = false;
    show(key);
    if ((cards && key !== 'local.update') || key === 'local.unavailable') content.replaceChildren();
    else {
      if (!cards || options.promptInstall) beginLocalSetup();
      content.replaceChildren(installation());
    }
  }

  window.addEventListener('message', event => {
    if (!frame || !displaySent || event.origin !== LOCAL_ORIGIN || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (data?.type === 'cloudssh-local-session-closed' && typeof data.sessionId === 'string') {
      activeSessions.get(data.sessionId)?.close();
      return;
    }
    if (data?.type === 'cloudssh-local-session') {
      const sessionId = data.sessionId;
      if (!localSessionHandler || typeof sessionId !== 'string' || activeSessions.has(sessionId) ||
          typeof data.label !== 'string' || typeof data.host !== 'string' ||
          typeof data.port !== 'number' || typeof data.username !== 'string' || event.ports.length !== 1) {
        for (const port of event.ports) {
          port.postMessage({ kind: 'close', channel: 0 } satisfies LocalBridgeToHost);
          port.close();
        }
        return;
      }
      const socket = new BridgedLocalSocket(event.ports[0], () => releaseSession(sessionId));
      activeSessions.set(sessionId, socket);
      localSessionHandler({
        sessionId,
        label: data.label,
        host: data.host,
        port: data.port,
        username: data.username,
        socket,
      });
      return;
    }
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
    // A pre-handoff trust or key prompt lives in the iframe, not the terminal.
    // Give it the visible panel even when the surrounding form is scrolled.
    const overlayDialog = !data.terminal && data.dialog === true;
    if (ownsPanel()) {
      modal.classList.toggle('local-device-session', data.terminal);
      modal.classList.toggle('local-device-dialog', overlayDialog);
    }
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
    if (cards) {
      if ([1, 2, 3].includes(data.span)) modal.style.setProperty('--card-span', String(data.span));
      options.onCardsEmpty?.(!data.terminal && !overlayDialog && data.height === 0);
    }
  }, { signal: events.signal });

  async function check(): Promise<void> {
    if (checking || events.signal.aborted || modal.classList.contains('local-device-session') ||
        modal.classList.contains('local-device-dialog') || activeSessions.size > 0) return;
    pending = new AbortController();
    const { signal } = pending;
    checking = true;
    lastCheck = Date.now();
    if (!online && !setupDialog?.open) {
      // Preserve the existing offline card while checking again on focus or retry.
      if (content.firstChild) container.style.minHeight = `${container.offsetHeight}px`;
      show('local.checking');
      content.replaceChildren();
    }
    try {
      const response = await probeLocal(AbortSignal.any([signal, AbortSignal.timeout(6000)]));
      if (signal.aborted) return;
      const mode = response.headers.get('X-CloudSSH-Local');
      if (response.status !== 204 || (mode !== 'embed-v1' && mode !== 'standalone')) {
        unavailable('local.notDetected');
        return;
      }
      const state = localUpdateState(response.headers, __LOCAL_BUILD__);
      if (state === 'required') {
        unavailable('local.update');
        return;
      }
      updateAvailable = state === 'optional';
      site = readLocalSite(response.headers);
      if (online) {
        checking = false;
        show('local.ready', true);
        return;
      }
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
        lastDisplay = '';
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
    if (document.hidden || (!siteControl.active() && Date.now() - lastCheck <= 1200)) return;
    if (!cards) {
      void check();
      return;
    }
    // Returning to an open installer must not prompt for network access.
    if (!setupDialog?.open && !siteControl.active()) return;
    void canCheckLocalSilently().then(allowed => {
      if (allowed && !document.hidden && (setupDialog?.open || siteControl.active())) void check();
      if (!allowed) siteControl.update(null);
    });
  };
  let lastDisplay = '';
  function syncDisplay(): void {
    if (!displaySent || !frame) return;
    // Layout & non-secret display metadata only. Never pass targets, search terms or credentials.
    const { theme: selected = '', colorScheme } = document.documentElement.dataset;
    const theme = isBuiltInTheme(selected) ? selected : colorScheme === 'light' ? 'standard-light' : 'cyberpunk';
    const columns = window.innerWidth >= 1024 ? 3 : window.innerWidth >= 768 ? 2 : 1;
    const locale = getLocale();
    const unifiedTabs = Boolean(localSessionHandler);
    const display = `${theme}:${locale}:${columns}:${unifiedTabs}`;
    if (display === lastDisplay) return;
    lastDisplay = display;
    frame.contentWindow?.postMessage({
      type: 'cloudssh-local-display', locale, theme, unifiedTabs,
      ...(cards ? { columns } : { hideSaved, hideDetails, ...(hideDetails ? { details: latestDetails } : {}) }),
    }, LOCAL_ORIGIN);
  }
  if (cards) window.addEventListener('resize', syncDisplay, { signal: events.signal });
  events.signal.addEventListener('abort', onLocaleChange(syncDisplay), { once: true });
  const themeObserver = new MutationObserver(syncDisplay);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-color-scheme'] });
  events.signal.addEventListener('abort', () => themeObserver.disconnect(), { once: true });
  window.addEventListener('focus', refresh, { signal: events.signal });
  document.addEventListener('visibilitychange', refresh, { signal: events.signal });
  void check();
  return {
    dispose() {
      events.abort();
      pending?.abort();
      setupDialog?.close();
      setup.remove();
      emptyListeners.clear();
      for (const socket of activeSessions.values()) socket.close();
      removeFrame();
      container.removeAttribute('aria-busy');
      container.style.removeProperty('min-height');
      container.replaceChildren();
    },
    hasActiveSessions: () => activeSessions.size > 0,
    isOnline: () => online,
    syncDetails(name: string, tags: string) {
      latestDetails = { name, tags };
      if (!displaySent || !frame || !hideDetails) return;
      frame.contentWindow?.postMessage({ type: 'cloudssh-local-details', name, tags }, LOCAL_ORIGIN);
    },
    resetForm() {
      latestDetails = { name: '', tags: '' };
      if (!displaySent || !frame || cards) return;
      frame.contentWindow?.postMessage({ type: 'cloudssh-local-reset' }, LOCAL_ORIGIN);
    },
    onSessionsEmpty(listener: () => void) {
      emptyListeners.add(listener);
    },
  };
}

export function confirmLocalClose(): Promise<boolean> {
  return confirmAction({
    title: t('local.title'), message: t('local.closeSession'),
    confirmText: t('terminal.disconnect'), variant: 'warning',
  });
}
