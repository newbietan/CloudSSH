import { LOCAL_ORIGIN, type LocalEvent, type LocalRequest } from '../../src/local-protocol';
import { signLocalDestination } from './device-identity';
import { setLocale, t } from './i18n';
import { confirmAction, notify } from './ui-feedback';
import { applyBuiltInTheme, isBuiltInTheme } from './theme';

import { LOCAL_APP } from './local-platform';

export { LOCAL_APP };
export const LOCAL_CARDS = LOCAL_APP && location.pathname === '/devices';

export interface SessionSocket {
  readyState: number;
  binaryType: BinaryType;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  openSftp?: () => SessionSocket;
}

/** Measure intrinsic card height without feeding back the parent grid's stretch. */
function measureCardsHeight(span: number): number {
  const saved = document.getElementById('local-saved');
  if (!saved) return 0;
  let extra = 0;
  const back = document.getElementById('back-to-terminal-from-auth-btn');
  if (back && !back.classList.contains('hidden')) {
    const bs = getComputedStyle(back);
    extra += back.getBoundingClientRect().height +
      (parseFloat(bs.marginTop) || 0) + (parseFloat(bs.marginBottom) || 0);
  }
  const cards = [...saved.querySelectorAll<HTMLElement>('.device-card')];
  if (!cards.length) {
    const empty = saved.firstElementChild;
    return extra + (empty ? empty.getBoundingClientRect().height : 32);
  }
  const gridStyle = getComputedStyle(saved);
  const gap = parseFloat(gridStyle.rowGap) || 0;
  const padY = (parseFloat(gridStyle.paddingTop) || 0) + (parseFloat(gridStyle.paddingBottom) || 0);
  const rows: number[] = [];
  cards.forEach((card, index) => {
    const cs = getComputedStyle(card);
    const meta = card.querySelector<HTMLElement>('.device-meta');
    const actions = card.querySelector<HTMLElement>('.server-card-actions');
    const minH = parseFloat(cs.minHeight) || 0;
    let intrinsic = card.getBoundingClientRect().height;
    if (meta && actions) {
      const ms = getComputedStyle(meta);
      const borderY = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      intrinsic = meta.offsetTop + meta.offsetHeight + (parseFloat(ms.marginBottom) || 0) +
        actions.offsetHeight + (parseFloat(cs.paddingBottom) || 0) + borderY;
    }
    const rowIndex = Math.floor(index / Math.max(1, span));
    rows[rowIndex] = Math.max(rows[rowIndex] ?? 0, minH, intrinsic);
  });
  return extra + padY + rows.reduce((sum, h) => sum + h, 0) + Math.max(0, rows.length - 1) * gap;
}

/** The parent is a display surface, not a source of connection requests.
 * Form values, profile information, input and terminal data stay in this document. */
export function initLocalFrame(preview?: HTMLElement): void {
  if (!LOCAL_APP || window.parent === window || location.origin !== LOCAL_ORIGIN) return;
  const site = new URL(document.referrer).origin;
  if (!window.isSecureContext || window.parent !== window.top) throw new Error('Invalid local context');
  document.documentElement.classList.add('local-embedded');
  if (LOCAL_CARDS) document.documentElement.classList.add('local-cards');
  const surface = preview ?? document.querySelector<HTMLElement>('#auth-section main')!;
  // Measure only after the parent's theme and locale arrive. A fallback
  // height during bootstrap would briefly resize the whole server dialog.
  let synchronized = false;
  let columns = 1;
  const report = () => {
    if (!synchronized) return;
    const terminal = document.body.classList.contains('terminal-active');
    const dialog = Boolean(document.querySelector('dialog[open]'));
    // Negotiate only a bounded grid span. The parent cannot read card data.
    const span = LOCAL_CARDS ? Math.min(columns,
      Math.max(1, document.querySelectorAll('#local-saved .device-card').length)) : 1;
    if (LOCAL_CARDS) document.documentElement.style.setProperty('--device-columns', String(span));
    const measured = LOCAL_CARDS ? measureCardsHeight(span) : surface.getBoundingClientRect().height;
    if (!terminal && !dialog && !measured) return;
    const formHeight = measured || 400;
    const height = dialog ? Math.max(formHeight, 560) : formHeight;
    window.parent.postMessage({ type: 'cloudssh-local-layout', terminal, dialog, height, span }, site);
  };
  const layout = new ResizeObserver(report);
  layout.observe(surface);
  if (LOCAL_CARDS) new MutationObserver(report).observe(surface, { childList: true, subtree: true });
  new MutationObserver(report).observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
  new MutationObserver(report).observe(document.body, {
    subtree: true, attributes: true, attributeFilter: ['open'],
  });
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== site ||
        event.data?.type !== 'cloudssh-local-display') return;
    if (LOCAL_CARDS && [1, 2, 3].includes(event.data.columns)) {
      columns = event.data.columns;
      document.documentElement.classList.toggle('local-cards-compact', columns === 1);
    }
    if (!LOCAL_CARDS && typeof event.data.hideSaved === 'boolean') {
      document.documentElement.classList.toggle('local-hide-saved', event.data.hideSaved);
    }
    const theme = event.data.theme;
    if (typeof theme === 'string' && isBuiltInTheme(theme)) applyBuiltInTheme(theme);
    const locale = event.data.locale;
    if (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'en-US') {
      setLocale(locale, { persist: false });
    }
    synchronized = true;
    report();
    // The layout read above applies initial theme styles without tweening
    // from the independent loopback page's previous appearance.
    document.documentElement.classList.add('local-display-ready');
  });
}

class Channel implements SessionSocket {
  readyState: number = WebSocket.CONNECTING;
  binaryType: BinaryType = 'arraybuffer';
  onopen: SessionSocket['onopen'] = null;
  onmessage: SessionSocket['onmessage'] = null;
  onerror: SessionSocket['onerror'] = null;
  onclose: SessionSocket['onclose'] = null;
  openSftp?: () => SessionSocket;

  constructor(private id: number, private sendToEngine: (message: LocalRequest) => void,
    private release: (id: number) => void) {}

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== WebSocket.OPEN) throw new Error('Channel not ready');
    const frame = ArrayBuffer.isView(data) ?
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer : data;
    this.sendToEngine({ kind: 'send', channel: this.id, data: frame });
  }

  close(code = 1000): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.release(this.id);
    queueMicrotask(() => this.onclose?.(new CloseEvent('close', { code })));
  }
}

/** Local terminal and SFTP keep separate lifecycles but share exactly one SSH connection. */
export function localSocket(host: string, port: number): SessionSocket {
  if (!LOCAL_APP || location.origin !== LOCAL_ORIGIN) throw new Error('Not a local build');
  const worker = new Worker('/assets/engine.js');
  const sendToEngine = (request: LocalRequest) => worker.postMessage(request);
  const channels = new Map<number, Channel>();
  let serial = 0;
  const release = (id: number) => {
    channels.delete(id);
    if (id === 0) {
      worker.terminate();
      for (const channel of channels.values()) channel.close();
    } else if (channels.has(0)) sendToEngine({ kind: 'close', channel: id });
  };
  const terminal = new Channel(0, sendToEngine, release);
  channels.set(0, terminal);
  terminal.openSftp = () => {
    const channel = ++serial;
    const socket = new Channel(channel, sendToEngine, release);
    channels.set(channel, socket);
    sendToEngine({ kind: 'attach', channel });
    return socket;
  };
  const fail = (reason: string) => {
    if (!channels.has(0)) return;
    const key = reason === 'target' ? 'local.target' :
      reason === 'banner' ? 'local.banner' : 'local.dial';
    notify(t(key), { variant: 'danger' });
    if (terminal.readyState === WebSocket.CONNECTING) terminal.onerror?.(new Event('error'));
    terminal.close();
  };
  worker.onerror = () => fail('dial');
  worker.onmessage = ({ data }: MessageEvent<LocalEvent>) => {
    if (data.kind === 'failed') return fail(data.reason);
    if (data.kind === 'sign') {
      void signLocalDestination(data.nonce, host, port).then(proof => {
        if (channels.has(0)) sendToEngine({ kind: 'proof', proof });
      }).catch(() => fail('denied'));
      return;
    }
    if (data.kind === 'verify') {
      void confirmAction({ title: t('local.verify'), variant: 'warning',
        message: t('local.fingerprint', { host, port, key: data.keyType, fingerprint: data.fingerprint }),
        confirmText: t('local.trust'),
      }).then(approved => { if (channels.has(0)) sendToEngine({ kind: 'trust', approved }); });
      return;
    }
    const socket = channels.get(data.channel);
    if (!socket) return;
    if (data.kind === 'open') {
      socket.readyState = WebSocket.OPEN;
      socket.onopen?.(new Event('open'));
    } else if (data.kind === 'close') socket.close(data.code);
    else socket.onmessage?.(new MessageEvent('message', { data: data.data }));
  };
  return terminal;
}
