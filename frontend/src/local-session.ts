import { LOCAL_ORIGIN, type LocalEvent, type LocalRequest } from '../../src/local-protocol';
import { exportDevicePublicKeySpki, signLocalDestination } from './device-identity';
import { setLocale, t } from './i18n';
import { confirmAction, notify, requestText } from './ui-feedback';
import { applyBuiltInTheme, isBuiltInTheme } from './theme';

// Defined only by the companion build. A URL, fragment or server config cannot switch modes.
declare const __CLOUDSSH_LOCAL__: boolean;
export const LOCAL_APP = typeof __CLOUDSSH_LOCAL__ !== 'undefined' && __CLOUDSSH_LOCAL__;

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

/** Only the separately installed workspace can be framed, and only by the site
 * explicitly authorized by the installer and enforced by the component's CSP.
 * Form values, profile information, input and terminal data stay in this document. */
export function initLocalFrame(): void {
  if (!LOCAL_APP || window.parent === window || location.origin !== LOCAL_ORIGIN) return;
  const site = new URL(document.referrer).origin;
  if (!site.startsWith('https://')) throw new Error('Missing authorized site');
  document.documentElement.classList.add('local-embedded');
  const report = () => {
    const terminal = document.body.classList.contains('terminal-active');
    const formHeight = document.querySelector('#auth-section main')?.getBoundingClientRect().height || 400;
    const height = document.querySelector('dialog[open]') ? Math.max(formHeight, 430) : formHeight;
    window.parent.postMessage({ type: 'cloudssh-local-layout', terminal, height }, site);
  };
  const layout = new ResizeObserver(report);
  layout.observe(document.querySelector('#auth-section main')!);
  new MutationObserver(report).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  new MutationObserver(report).observe(document.body, {
    subtree: true, attributes: true, attributeFilter: ['open'],
  });
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== site ||
        event.data?.type !== 'cloudssh-local-display') return;
    const theme = event.data.theme;
    if (typeof theme === 'string' && isBuiltInTheme(theme)) applyBuiltInTheme(theme);
    const locale = event.data.locale;
    if (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'en-US') {
      setLocale(locale, { persist: false });
    }
    report();
  });
  report();
}

export async function pairLocalBrowser(): Promise<boolean> {
  if (!LOCAL_APP || location.origin !== LOCAL_ORIGIN) return false;
  const publicKey = await exportDevicePublicKeySpki();
  if (!publicKey) throw new Error('Browser key unavailable');
  const submit = async (path: string, body: string) => (await fetch(path, {
    method: 'POST', mode: 'same-origin', credentials: 'omit', redirect: 'error',
    headers: { 'Content-Type': 'application/octet-stream' }, body,
  })).status === 204;
  if (await submit('/check', publicKey)) return true;
  const code = await requestText({
    title: t('local.pair'), message: t('local.enterCode'), label: t('local.code'),
    inputType: 'password', required: true, maxLength: 64, confirmText: t('local.pair'),
  });
  if (!code) return false;
  return submit('/pair', `${code.trim()}\n${publicKey}`);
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
    const key = reason === 'pair' ? 'local.pairFailed' : reason === 'target' ? 'local.target' :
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
      }).catch(() => fail('pair'));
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
