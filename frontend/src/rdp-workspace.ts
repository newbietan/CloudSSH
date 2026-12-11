import { isRdpId } from '../../src/rdp-schema';
import { t } from './i18n';
import { confirmAction } from './ui-feedback';
import { bindRdpFullscreen } from './rdp-fullscreen';
import { createRdpLatencyMeter } from './rdp-latency';
import { createRdpClipboardControl } from './rdp-clipboard';
import { createRdpFilesControl } from './rdp-files';
import { createRdpAudioControl, createRdpShortcutsControl } from './rdp-shortcuts';
import modalCss from './app-modal.css?inline';

const intentKey = 'cloudssh_rdp_open_once'; // Contains no credentials; never sufficient for authorization.
const themeProperties = [
  '--bg', '--bg-surface', '--bg-elevated', '--text', '--text-muted', '--on-surface',
  '--on-surface-variant', '--accent', '--accent-secondary', '--accent-bg', '--on-accent', '--border',
  '--border-strong', '--font-ui', '--modal-radius', '--modal-overlay', '--shadow-modal',
  '--control-radius', '--control-min-height', '--card-padding', '--surface-blur',
  '--surface-saturate', '--app-modal-filter',
];

export function rdpEntryId(): string | undefined {
  const id = /^\/rdp\/([^/]+)$/.exec(location.pathname)?.[1];
  return isRdpId(id) ? id : undefined;
}

/** Verified account home and RDP pages can host the isolated runtime. Login pages never need it. */
export class RdpWorkspace {
  private dialog?: HTMLDialogElement;
  private observer?: MutationObserver;
  private readonly events = new AbortController();
  private releaseView?: () => void;
  private returning?: HTMLDialogElement;
  private accountUrl = '/';

  constructor(private readonly hasSshTabs: () => boolean, private readonly refreshCard: () => void,
    private readonly standalone = false, private readonly sameOwner?: () => Promise<boolean>) {
    window.addEventListener('popstate', () => {
      if (this.dialog) void this.leave(); else this.restore(false);
    }, { signal: this.events.signal });
    let leftDuringDesktop = false;
    window.addEventListener('pagehide', () => {
      leftDuringDesktop = !!this.dialog;
      if (leftDuringDesktop) {
        const app = document.getElementById('app');
        if (app) { app.hidden = true; app.inert = true; }
      }
      this.close();
    }, { signal: this.events.signal });
    window.addEventListener('pageshow', e => {
      if (e.persisted && (this.standalone || leftDuringDesktop || rdpEntryId())) location.replace('/');
    }, { signal: this.events.signal });
    this.restore(true);
  }
  private async leave(): Promise<void> {
    const dialog = this.dialog;
    if (this.standalone || !dialog) {
      this.close();
      if (this.standalone) location.replace('/');
      else history.replaceState(null, '', this.accountUrl);
      return;
    }
    if (this.returning === dialog) return;
    this.returning = dialog;
    // Disconnect immediately. Keep the list behind the modal inert until the original owner is confirmed.
    const message = document.createElement('p');
    message.className = 'm-auto text-muted';
    message.setAttribute('role', 'status');
    message.textContent = t('rdp.returning');
    this.observer?.disconnect();
    this.releaseClient();
    dialog.replaceChildren(message);
    let ok = false;
    try { ok = await this.sameOwner?.() === true; } catch { /* An unverifiable identity must not reveal a previous list. */ }
    if (this.dialog !== dialog || this.events.signal.aborted) return;
    if (!ok) { location.replace('/'); return; }
    // popstate already restored the previous URL on browser Back. Toolbar Back consumes the entry we pushed.
    if (rdpEntryId()) history.back();
    this.close();
  }
  private restore(consumeIntent: boolean): void {
    this.close();
    const id = rdpEntryId();
    if (!id) { if (this.standalone) this.leave(); return; }
    let connect = false;
    if (consumeIntent) {
      try {
        const saved = sessionStorage.getItem(intentKey);
        sessionStorage.removeItem(intentKey);
        const now = Date.now();
        const intent = JSON.parse(saved ?? 'null');
        connect = intent?.id === id && intent.until >= now && intent.until <= now + 30000;
      } catch { /* Deep links and unavailable storage require a Connect click. */ }
    }
    if (connect) this.mount(id);
    else this.leave(); // Bookmark/refresh is not permission to release credentials.
  }
  async open(id: string): Promise<void> {
    if (!isRdpId(id) || this.events.signal.aborted) return;
    const path = `/rdp/${id}`;
    if (!window.crossOriginIsolated) {
      if (this.hasSshTabs() && !await confirmAction({ title: t('rdp.open'), message: t('rdp.leaveSsh'),
        confirmText: t('authChallenge.continue'), cancelText: t('common.cancel') })) return;
      if (this.events.signal.aborted) return;
      try { sessionStorage.setItem(intentKey, JSON.stringify({ id, until: Date.now() + 30000 })); } catch { /* ask on entry */ }
      location.assign(path);
      return;
    }
    this.accountUrl = location.pathname + location.search + location.hash;
    history.pushState(null, '', path);
    this.mount(id);
  }
  private mount(id: string): void {
    this.close();
    const dialog = document.createElement('dialog');
    dialog.className = 'rdp-workspace';
    dialog.setAttribute('aria-label', t('rdp.open'));
    const shell = document.createElement('div');
    shell.className = 'rdp-shell';
    const viewport = document.createElement('div');
    viewport.className = 'rdp-viewport';
    const bar = document.createElement('header');
    bar.className = 'rdp-toolbar';
    const title = document.createElement('h1');
    title.textContent = t('rdp.desktopTitle');
    // showModal() would otherwise focus Back while Full screen is disabled.
    title.tabIndex = -1;
    title.autofocus = true;
    const button = (label: string) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'rdp-tool-btn';
      item.textContent = label;
      return item;
    };
    const fullscreen = button(t('rdp.fullscreen'));
    const resolution = document.createElement('select');
    resolution.className = 'rdp-resolution';
    const back = button(t('common.back'));
    back.title = t('rdp.disconnectBack');
    back.onclick = () => this.leave();
    const latency = createRdpLatencyMeter();
    const frame = document.createElement('iframe');
    const dispatchToClient = (type: string, detail?: unknown) => {
      const win = frame.contentWindow as (Window & typeof globalThis) | null;
      if (current() && win && frame.contentDocument) {
        const Ctor = win.CustomEvent ?? CustomEvent;
        win.dispatchEvent(new Ctor(`cloudssh-rdp-${type}`, { detail }));
      }
    };
    const tools = document.createElement('div');
    tools.className = 'rdp-tools';
    tools.setAttribute('role', 'group');
    tools.setAttribute('aria-label', t('rdp.toolsGroup'));
    tools.hidden = true;
    const focusCanvasNow = () => {
      if (!current() || !dialog.open || document.hidden || !document.hasFocus()) return;
      const client = frame.contentDocument;
      if (client && !client.querySelector('dialog[open]')) {
        client.getElementById('canvas')?.focus({ preventScroll: true });
      }
    };
    const closePopovers = (except?: HTMLElement) => {
      if (except !== latency.element) latency.close();
      if (except !== shortcuts.element) shortcuts.close();
      if (except !== clipboard.element) clipboard.close();
      if (except !== files.element) files.close();
    };
    const shortcuts = createRdpShortcutsControl({
      onSend: keys => {
        dispatchToClient('shortcut', { keys });
        focusCanvasNow();
      },
      onOpen: () => closePopovers(shortcuts.element),
      onDone: focusCanvasNow,
    });
    const clipboard = createRdpClipboardControl({
      onSend: payload => dispatchToClient('clipboard-send', payload),
      onToggle: enabled => {
        frame.dataset.clipboardEnabled = enabled ? 'true' : 'false';
        dispatchToClient('clipboard-toggle', { enabled });
      },
      onOpen: () => closePopovers(clipboard.element),
      onDone: focusCanvasNow,
    });
    const files = createRdpFilesControl({
      onUpload: (name, bytes) => dispatchToClient('file-upload', { name, bytes }),
      onDownload: path => dispatchToClient('file-download', { path }),
      onDelete: path => dispatchToClient('file-delete', { path }),
      onClear: () => dispatchToClient('files-clear'),
      onRefresh: () => dispatchToClient('files-refresh'),
      onOpen: () => closePopovers(files.element),
      onDone: focusCanvasNow,
    });
    const audio = createRdpAudioControl({
      onToggle: muted => {
        frame.dataset.audioMuted = muted ? 'true' : 'false';
        dispatchToClient('audio', { muted });
        focusCanvasNow();
      },
    });
    latency.element.addEventListener('toggle', () => {
      if (latency.element.open) closePopovers(latency.element);
    });
    tools.append(shortcuts.element, clipboard.element, files.element, audio.element);
    bar.append(title, latency.element, tools, resolution, fullscreen, back);
    const dismissOutsidePopovers = (event: Event) => {
      if (!(event.target instanceof Node)) return;
      // Safari/WebKit does not focus clicked buttons inside a <details> panel; instead it
      // falls back focus to the <dialog> ancestor before `click` fires. Ignore container focusin.
      if (event.type === 'focusin' && (event.target === dialog || event.target === shell || event.target === bar)) return;
      if (!latency.element.contains(event.target)) latency.close();
      if (!shortcuts.element.contains(event.target)) shortcuts.close();
      if (!clipboard.element.contains(event.target)) clipboard.close();
      if (!files.element.contains(event.target)) files.close();
    };
    dialog.addEventListener('pointerdown', dismissOutsidePopovers);
    dialog.addEventListener('focusin', dismissOutsidePopovers);
    const dropOverlay = document.createElement('div');
    dropOverlay.className = 'rdp-drop-overlay';
    dropOverlay.hidden = true;
    dropOverlay.textContent = t('rdp.filesDropHint');
    frame.title = t('rdp.open');
    frame.src = `/rdp/${id}/client`;
    // Only the host toolbar may request fullscreen. No deferred SDL request on a canvas click.
    frame.allow = "fullscreen 'none'; clipboard-read 'none'; clipboard-write 'none'";
    frame.dataset.connectSaved = 'true';
    frame.dataset.clipboardEnabled = clipboard.isEnabled() ? 'true' : 'false';
    frame.dataset.audioMuted = audio.isMuted() ? 'true' : 'false';
    const applyTheme = () => {
      const doc = frame.contentDocument;
      if (!doc || doc.location.origin !== location.origin) return;
      const sheet = doc.getElementById('cloudssh-modal-css');
      if (sheet && !sheet.textContent) sheet.textContent = modalCss;
      const style = getComputedStyle(document.body);
      const root = doc.documentElement;
      for (const key of themeProperties) root.style.setProperty(key, style.getPropertyValue(key));
      root.dataset.uiStyle = document.documentElement.dataset.uiStyle ?? '';
      root.dataset.theme = document.documentElement.dataset.theme ?? '';
      root.style.colorScheme = getComputedStyle(document.documentElement).colorScheme;
    };
    frame.onload = () => {
      applyTheme();
      // Pointer actions in an iframe don't bubble to the host toolbar.
      frame.contentDocument?.addEventListener('pointerdown', () => closePopovers(), { capture: true });
    };
    frame.addEventListener('focus', () => closePopovers());
    const current = () => this.dialog === dialog && this.returning !== dialog && !this.events.signal.aborted;
    const focusDesktop = () => {
      if (!current() || !dialog.open || document.hidden || !document.hasFocus()) return;
      // Move the default or fullscreen focus, not a user's deliberate focus on Back or another dialog.
      const active = document.activeElement;
      if (![title, fullscreen, frame, shell, dialog, document.body].some(el => el === active) &&
          !(resolution.hidden && active === resolution)) return;
      const client = frame.contentDocument;
      if (client && !client.querySelector('dialog[open]')) {
        client.getElementById('canvas')?.focus({ preventScroll: true });
      }
    };
    const presentation = bindRdpFullscreen(shell, viewport, frame, fullscreen, resolution, () => {
      if (current()) frame.contentWindow?.dispatchEvent(new Event('cloudssh-rdp-fullscreen-error'));
    }, focusDesktop);
    this.releaseView = () => {
      presentation.dispose();
      clipboard.reset();
      files.reset();
      dropOverlay.hidden = true;
      // Ask a live same-origin client to close its socket and cancel pending work before removing it.
      if (frame.contentDocument) frame.contentWindow?.dispatchEvent(new Event('cloudssh-rdp-disconnect'));
    };
    let retried = false;
    frame.addEventListener('cloudssh-rdp-reconnect', event => {
      if (!current() || retried) return;
      const { revision, fingerprint } = (event as CustomEvent).detail ?? {};
      if (!Number.isSafeInteger(revision) || revision < 1 || typeof fingerprint !== 'string' ||
          !/^[a-f0-9]{64}$/.test(fingerprint)) return;
      retried = true;
      latency.update(null);
      tools.hidden = true;
      closePopovers();
      clipboard.reset();
      files.reset();
      dropOverlay.hidden = true;
      presentation.setReady(false);
      frame.dataset.reconnectRevision = String(revision);
      frame.dataset.reconnectFingerprint = fingerprint;
      frame.dataset.connectSaved = 'true';
      frame.dataset.clipboardEnabled = clipboard.isEnabled() ? 'true' : 'false';
      frame.dataset.audioMuted = audio.isMuted() ? 'true' : 'false';
      frame.src = `/rdp/${id}/client`;
    });
    frame.addEventListener('cloudssh-rdp-starting', event => {
      if (!current()) return;
      const name = (event as CustomEvent).detail;
      if (typeof name === 'string') title.textContent = `${t('rdp.desktopTitle')} · ${name}`;
    });
    frame.addEventListener('cloudssh-rdp-latency', event => {
      if (current()) latency.update((event as CustomEvent).detail);
    });
    frame.addEventListener('cloudssh-rdp-display-control', () => {
      if (current()) presentation.enableDisplayControl();
    });
    frame.addEventListener('cloudssh-rdp-ready', () => {
      if (!current()) return;
      tools.hidden = false;
      presentation.setReady(true);
      focusDesktop();
    });
    frame.addEventListener('cloudssh-rdp-ended', () => {
      if (!current()) return;
      latency.update(null);
      tools.hidden = true;
      closePopovers();
      clipboard.reset();
      files.reset();
      dropOverlay.hidden = true;
      presentation.setReady(false);
    });
    frame.addEventListener('cloudssh-rdp-clipboard-remote', event => {
      if (current()) void clipboard.handleRemote((event as CustomEvent).detail);
    });
    frame.addEventListener('cloudssh-rdp-clipboard-sync-request', () => {
      if (current()) clipboard.syncFromBrowser();
    });
    frame.addEventListener('cloudssh-rdp-files', event => {
      if (current()) files.updateSnapshot((event as CustomEvent).detail);
    });
    frame.addEventListener('cloudssh-rdp-file-upload-result', event => {
      if (current()) files.handleUploadResult((event as CustomEvent).detail);
    });
    frame.addEventListener('cloudssh-rdp-file-download-ready', event => {
      if (current()) files.handleDownloadReady((event as CustomEvent).detail);
    });
    frame.addEventListener('cloudssh-rdp-file-drag', event => {
      if (current()) dropOverlay.hidden = (event as CustomEvent).detail !== true;
    });
    frame.addEventListener('cloudssh-rdp-file-drop', event => {
      if (!current()) return;
      dropOverlay.hidden = true;
      const dropped = (event as CustomEvent).detail?.files;
      if (Array.isArray(dropped) && dropped.length > 0) {
        files.uploadFiles(dropped as File[]);
        closePopovers(files.element);
        files.element.open = true;
      }
    });
    // Both events change card metadata, but only a real first frame may record a connection.
    const refreshCard = () => { if (current()) this.refreshCard(); };
    frame.addEventListener('cloudssh-rdp-recorded', refreshCard, { once: true });
    frame.addEventListener('cloudssh-rdp-trust-updated', refreshCard, { once: true });
    this.observer = new MutationObserver(applyTheme);
    this.observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme', 'data-ui-style'] });
    dialog.oncancel = event => { event.preventDefault(); }; // Don't drop a desktop on an accidental Esc.
    viewport.append(frame, dropOverlay);
    shell.append(bar, viewport);
    dialog.append(shell);
    document.body.append(dialog);
    this.dialog = dialog;
    dialog.showModal();
  }
  private releaseClient(): void {
    try { this.releaseView?.(); } catch { /* An already-detached client still gets removed. */ }
    this.releaseView = undefined;
  }
  private close(): void {
    this.observer?.disconnect();
    this.observer = undefined;
    const dialog = this.dialog;
    this.dialog = this.returning = undefined;
    this.releaseClient();
    dialog?.close();
    dialog?.remove(); // Destroys the isolated WASM realm even if it did not acknowledge closure.
  }
  dispose(): void { this.events.abort(); this.close(); }
}
