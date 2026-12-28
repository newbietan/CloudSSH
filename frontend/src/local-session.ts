import {
  LOCAL_ORIGIN,
  type LocalBridgeToHost,
  type LocalBridgeToParent,
  type LocalEvent,
  type LocalRequest,
} from '../../src/local-protocol';
import type { DetectedOS } from '../../src/os-key';
import { rawHostKeyType } from '../../src/ssh/algorithms';
import { signLocalDestination } from './device-identity';
import { getLocale, setLocale, t, type TranslationKey } from './i18n';
import { localizedSSHMessage } from './terminal-status';
import {
  confirmLocalFirstKey,
  normalizeChangedHostKeyMessage,
  normalizeVerifiedHostKeyMessage,
  saveKnownHost,
} from './known-hosts';
import { deviceDetails, type DeviceDetails } from './local-vault';
import type { SSHConnectionConfig } from './terminal';
import { chooseConfirmAction, notify } from './ui-feedback';
import { applyBuiltInTheme, isBuiltInTheme } from './theme';

import { LOCAL_APP } from './local-platform';

export { LOCAL_APP };
export const LOCAL_CARDS = LOCAL_APP && location.pathname === '/devices';

export interface LocalExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: boolean;
  error?: string;
}

type OSProbe = (report: (os: DetectedOS) => void) => void;
export type FirstShellReady = (
  detectOS?: OSProbe,
  onSave?: (key: 'local.savedOk' | 'local.storageError') => void
) => void;

// Private to the loopback frame: never expose the probe or its result on the parent port.
function localOSProbe(worker: Worker) {
  let report: ((os: DetectedOS) => void) | undefined;
  const request: OSProbe = callback => {
    report = callback;
    worker.postMessage({ kind: 'detect_os' } satisfies LocalRequest);
  };
  return {
    request,
    finish(os: DetectedOS | null) {
      if (os) report?.(os);
      report = undefined;
    },
  };
}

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
  isLocal?: boolean;
  smartRoute?: import('../../src/route-protocol').RouteIdentity;
  detectOS?: OSProbe;
  setAgentActive?: (active: boolean) => void;
  executeAgentCommand?: (execId: string, command: string, timeout: number) => Promise<LocalExecResult>;
  abortAgentExec?: (execId: string) => void;
}

let parentOrigin: string | null = null;
let unifiedTabsEnabled = false;
let hideDetailsEnabled = false;
let syncedParentDetails: DeviceDetails = {};
let parentDetailsListener: ((details: DeviceDetails) => void) | null = null;
let parentResetListener: (() => void) | null = null;

export function isUnifiedLocalSession(): boolean {
  return LOCAL_APP && window.parent !== window && unifiedTabsEnabled && Boolean(parentOrigin);
}

export function isParentDetailsHidden(): boolean {
  return hideDetailsEnabled;
}

export function getParentDeviceDetails(): DeviceDetails {
  return syncedParentDetails;
}

export function setParentDetailsHandler(listener: (details: DeviceDetails) => void): void {
  parentDetailsListener = listener;
}

export function setParentResetHandler(listener: () => void): void {
  parentResetListener = listener;
}

/** Measure intrinsic card height without feeding back the parent grid's stretch. */
function measureCardsHeight(span: number): number | null {
  const saved = document.getElementById('local-saved');
  if (!saved || saved.hidden) return null; // The initial vault read is still pending.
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
    // Zero collapses the grid slot; storage errors still need a visible row.
    return extra + (empty ? Math.max(32, empty.getBoundingClientRect().height) : 0);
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
  // A newly added card can arrive while the parent still hides the iframe.
  return Math.max(32, extra + padY + rows.reduce((sum, h) => sum + h, 0) + (rows.length - 1) * gap);
}

/** The parent is a display surface, never a source of credentials or dial targets.
 * Only explicit user clicks inside this loopback document authorize and start SSH. */
export function initLocalFrame(preview?: HTMLElement): void {
  if (!LOCAL_APP || window.parent === window || location.origin !== LOCAL_ORIGIN) return;
  const site = new URL(document.referrer).origin;
  if (!window.isSecureContext || window.parent !== window.top) throw new Error('Invalid local context');
  parentOrigin = site;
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
    if (measured === null || (!LOCAL_CARDS && !terminal && !dialog && !measured)) return;
    const formHeight = LOCAL_CARDS ? measured : measured || 400;
    const height = dialog ? Math.max(formHeight, 560) : formHeight;
    window.parent.postMessage({ type: 'cloudssh-local-layout', terminal, dialog, height, span }, site);
  };
  const layout = new ResizeObserver(report);
  layout.observe(surface);
  if (LOCAL_CARDS) new MutationObserver(report).observe(surface, {
    childList: true, subtree: true, attributeFilter: ['hidden'],
  });
  new MutationObserver(report).observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
  new MutationObserver(report).observe(document.body, {
    subtree: true, attributes: true, attributeFilter: ['open'],
  });
  const applyDetails = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const input = raw as { name?: unknown; tags?: unknown };
    syncedParentDetails = deviceDetails(input.name, input.tags);
    parentDetailsListener?.(syncedParentDetails);
  };
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== site) return;
    const msg = event.data;
    if (msg?.type === 'cloudssh-local-details') {
      if (!LOCAL_CARDS && hideDetailsEnabled) applyDetails(msg);
      return;
    }
    if (msg?.type === 'cloudssh-local-reset') {
      if (!LOCAL_CARDS) {
        syncedParentDetails = {};
        parentResetListener?.();
      }
      return;
    }
    if (msg?.type !== 'cloudssh-local-display') return;
    if (typeof msg.unifiedTabs === 'boolean') unifiedTabsEnabled = msg.unifiedTabs;
    if (LOCAL_CARDS && [1, 2, 3].includes(msg.columns)) {
      columns = msg.columns;
      document.documentElement.classList.toggle('local-cards-compact', columns === 1);
    }
    if (!LOCAL_CARDS && typeof msg.hideSaved === 'boolean') {
      document.documentElement.classList.toggle('local-hide-saved', msg.hideSaved);
    }
    if (!LOCAL_CARDS && typeof msg.hideDetails === 'boolean') {
      hideDetailsEnabled = msg.hideDetails;
      document.documentElement.classList.toggle('local-hide-details', hideDetailsEnabled);
      if (hideDetailsEnabled && msg.details) applyDetails(msg.details);
    }
    const theme = msg.theme;
    if (typeof theme === 'string' && isBuiltInTheme(theme) && theme !== document.documentElement.dataset.theme) {
      applyBuiltInTheme(theme);
    }
    const locale = msg.locale;
    if (locale !== getLocale() && (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'en-US')) {
      setLocale(locale, { persist: false });
    }
    synchronized = true;
    report();
    // The layout read above applies initial theme styles without tweening
    // from the independent loopback page's previous appearance.
    document.documentElement.classList.add('local-display-ready');
  });
}

export function localFailureKey(reason: string): TranslationKey {
  switch (reason) {
    case 'target': return 'local.target';
    case 'banner': return 'local.banner';
    case 'timeout': return 'local.dialTimeout';
    case 'refused': return 'local.dialRefused';
    case 'unreachable': return 'local.unreachable';
    case 'component': return 'local.componentLost';
    case 'denied': return 'local.authorizationFailed';
    case 'ssh_handshake': return 'local.sshHandshakeFailed';
    case 'disconnected': return 'local.disconnected';
    default: return 'local.dial';
  }
}

/** Start a user-authorized local SSH Worker and transfer its session MessagePort after KEX to the parent tab bar.
 * Credentials, vault commits, /authorize signing, TOFU and known-host pins never leave this origin. */
export function startBridgedLocalSession(
  label: string,
  initialConfig: SSHConnectionConfig,
  options: { onFirstShellReady?: FirstShellReady } = {}
): Promise<boolean> {
  if (!isUnifiedLocalSession() || !parentOrigin) return Promise.resolve(false);
  const site = parentOrigin;
  let currentConfig: SSHConnectionConfig | null = { ...initialConfig };
  let verifyLegacyRsa = false;
  let shellCommitted = false;

  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (!ok) currentConfig = null;
      resolve(ok);
    };

    const attempt = () => {
      if (!currentConfig) { finish(false); return; }
      const attemptConfig = currentConfig;
      const expectedFp = attemptConfig.expectedFingerprint ?? null;
      const worker = new Worker('/assets/engine.js');
      const probe = localOSProbe(worker);
      const sessionId = crypto.randomUUID();
      let sentConfig = false;
      let handedOff = false;
      let retrying = false;
      let closed = false;
      let localPort: MessagePort | null = null;

      // MessagePort queues messages until the receiver starts it. An extra JS queue
      // would lose the final frames if the Worker exits during the handoff.
      const sendToParent = (msg: LocalBridgeToParent) => localPort?.postMessage(msg);

      const teardown = (notifyParentClosed: boolean) => {
        if (closed) return;
        closed = true;
        worker.terminate();
        if (localPort) {
          localPort.onmessage = null;
          localPort.close();
          localPort = null;
        }
        if (notifyParentClosed && handedOff) {
          window.parent.postMessage({ type: 'cloudssh-local-session-closed', sessionId }, site);
        }
      };

      const handoff = () => {
        if (handedOff || closed) return;
        handedOff = true;
        currentConfig = null;
        const channel = new MessageChannel();
        localPort = channel.port1;
        localPort.onmessage = ({ data }: MessageEvent<LocalBridgeToHost>) => {
          if (closed || !data || typeof data !== 'object') return;
          if (data.kind === 'close' && data.channel === 0) {
            teardown(true);
            return;
          }
          if (data.kind === 'send') {
            worker.postMessage({ kind: 'send', channel: data.channel, data: data.data });
          } else if (data.kind === 'attach' || data.kind === 'close') {
            worker.postMessage({ kind: data.kind, channel: data.channel });
          } else if (data.kind === 'agent_activity' && typeof data.active === 'boolean') {
            worker.postMessage({ kind: 'agent_activity', active: data.active });
          } else if (data.kind === 'agent_exec') {
            worker.postMessage({
              kind: 'agent_exec', execId: data.execId, command: data.command, timeout: data.timeout,
            });
          } else if (data.kind === 'agent_exec_abort') {
            worker.postMessage({ kind: 'agent_exec_abort', execId: data.execId });
          }
        };
        localPort.start();
        window.parent.postMessage({
          type: 'cloudssh-local-session',
          sessionId,
          label,
          host: attemptConfig.host,
          port: attemptConfig.port,
          username: attemptConfig.username,
        }, site, [channel.port2]);
        finish(true);
      };

      worker.onerror = () => {
        if (closed) return;
        if (!handedOff) {
          notify(t('local.componentLost'), { variant: 'danger' });
          teardown(false);
          finish(false);
        } else {
          sendToParent({ kind: 'failed', reason: 'component' });
          teardown(false);
        }
      };

      worker.onmessage = ({ data }: MessageEvent<LocalEvent>) => {
        if (closed) return;
        if (data.kind === 'open') {
          if (data.channel === 0 && !sentConfig) {
            sentConfig = true;
            worker.postMessage({
              kind: 'send',
              channel: 0,
              data: JSON.stringify({
                host: attemptConfig.host,
                port: attemptConfig.port,
                username: attemptConfig.username,
                password: attemptConfig.password,
                authMethod: attemptConfig.authMethod,
                privateKey: attemptConfig.privateKey,
                certificate: attemptConfig.certificate,
                expectedFingerprint: attemptConfig.expectedFingerprint,
                expectedHostKeyType: attemptConfig.expectedHostKeyType,
                verifyLegacyRsa: verifyLegacyRsa || undefined,
                cols: 80,
                rows: 24,
              }),
            });
          } else if (data.channel > 0 && handedOff) {
            sendToParent({ kind: 'open', channel: data.channel });
          }
          return;
        }
        if (data.kind === 'sign') {
          void signLocalDestination(data.nonce, attemptConfig.host, attemptConfig.port).then(proof => {
            if (!closed) worker.postMessage({ kind: 'proof', proof });
          }).catch(() => {
            if (closed) return;
            notify(t('local.authorizationFailed'), { variant: 'danger' });
            teardown(false);
            finish(false);
          });
          return;
        }
        if (data.kind === 'verify') {
          void confirmLocalFirstKey(
            attemptConfig.host, attemptConfig.port, data.fingerprint, data.keyType
          ).then(() => {
            if (!closed) worker.postMessage({ kind: 'trust', approved: true });
          }).catch(() => {
            if (closed) return;
            notify(t('local.pinFailed'), { variant: 'danger' });
            teardown(false);
            finish(false);
          });
          return;
        }
        if (data.kind === 'failed') {
          if (!handedOff) {
            notify(t(localFailureKey(data.reason)), { variant: 'danger' });
            teardown(false);
            finish(false);
          } else {
            sendToParent({ kind: 'failed', reason: data.reason });
            teardown(false);
          }
          return;
        }
        if (data.kind === 'close') {
          if (data.channel === 0) {
            if (!handedOff) {
              teardown(false);
              if (!retrying) finish(false);
            } else {
              sendToParent({ kind: 'close', channel: 0, code: data.code });
              teardown(false);
            }
          } else if (handedOff) {
            sendToParent({ kind: 'close', channel: data.channel, code: data.code });
          }
          return;
        }
        if (data.kind === 'os_detected') return probe.finish(data.os);
        if (data.kind === 'agent_exec_result') {
          if (handedOff) sendToParent(data);
          return;
        }
        if (data.kind === 'data') {
          if (data.channel === 0 && typeof data.data === 'string') {
            let msg: Record<string, unknown> | null = null;
            try { msg = JSON.parse(data.data) as Record<string, unknown>; } catch { /* terminal text */ }
            if (msg && typeof msg === 'object') {
              // First-contact pins were already committed before acknowledging 'verify'.
              if (msg.type === 'host_key_verified') return;
              if (msg.type === 'host_key_type_learned') {
                const hostKey = normalizeVerifiedHostKeyMessage(msg);
                if (hostKey && !hostKey.firstSeen && expectedFp === hostKey.fingerprint &&
                    hostKey.host === attemptConfig.host && hostKey.port === attemptConfig.port) {
                  void saveKnownHost(hostKey, expectedFp, false).catch(() => {
                    if (handedOff) return sendToParent({ kind: 'notice', key: 'terminal.hostKeySaveFailed' });
                    notify(t('terminal.hostKeySaveFailed'), {
                      title: t('terminal.hostKeySaveTitle'), variant: 'danger',
                    });
                  });
                }
                return;
              }
              if (msg.type === 'host_key_changed' && !handedOff) {
                const hostKey = normalizeChangedHostKeyMessage(msg);
                if (!hostKey) { teardown(false); finish(false); return; }
                const canRetry = hostKey.canRetryWithRsa &&
                  attemptConfig.host === hostKey.host && attemptConfig.port === hostKey.port &&
                  attemptConfig.expectedFingerprint === hostKey.expectedFingerprint &&
                  !attemptConfig.expectedHostKeyType;
                const knownType = hostKey.expectedKeyType;
                const keyTypeDiffers = Boolean(knownType && rawHostKeyType(knownType) !== rawHostKeyType(hostKey.keyType));
                const baseMsg = t('terminal.hostKeyChangeMessage', {
                  host: hostKey.displayHost, port: hostKey.port,
                  known: hostKey.expectedFingerprint, actual: hostKey.fingerprint, keyType: hostKey.keyType,
                });
                retrying = true;
                teardown(false);
                void chooseConfirmAction({
                  title: t('terminal.hostKeyChangeTitle'),
                  message: keyTypeDiffers
                    ? `${baseMsg}\n\n${t('terminal.hostKeyTypeDiffers', { keyType: knownType! })}`
                    : baseMsg,
                  confirmText: t('terminal.hostKeyTrustAndReconnect'),
                  cancelText: t('terminal.hostKeyCancel'),
                  alternativeText: canRetry ? t('terminal.hostKeyRetryWithRsa') : undefined,
                  variant: 'danger',
                }).then(async choice => {
                  if (!choice) { finish(false); return; }
                  if (choice === 'alternative') {
                    verifyLegacyRsa = true;
                    attempt();
                    return;
                  }
                  try {
                    await saveKnownHost(hostKey, hostKey.expectedFingerprint, false);
                  } catch {
                    notify(t('terminal.hostKeyTrustFailed'), {
                      title: t('terminal.hostKeyChangeTitle'), variant: 'danger',
                    });
                    finish(false);
                    return;
                  }
                  currentConfig = {
                    ...attemptConfig,
                    expectedFingerprint: hostKey.fingerprint,
                    expectedHostKeyType: hostKey.keyType,
                  };
                  verifyLegacyRsa = false;
                  attempt();
                });
                return;
              }
              if (msg.type === 'status') {
                if (msg.event === 'shell_ready' && !shellCommitted) {
                  shellCommitted = true;
                  options.onFirstShellReady?.(probe.request, key => sendToParent({ kind: 'notice', key }));
                }
                if (!handedOff && (
                  msg.event === 'host_key_accepted' || msg.event === 'auth_service_accepted' ||
                  msg.event === 'auth_success' || msg.event === 'shell_ready'
                )) {
                  handoff();
                }
              } else if (msg.type === 'auth_challenge' && !handedOff) {
                handoff();
              } else if (msg.type === 'error' && !handedOff) {
                const event = typeof msg.event === 'string' ? msg.event : undefined;
                const detail = msg.params && typeof msg.params === 'object' && 'message' in msg.params
                  ? msg.params.message : undefined;
                const fallback = t('local.sshHandshakeFailed');
                const message = typeof detail === 'string' ? detail : fallback;
                notify(localizedSSHMessage(fallback, event, { message }), { variant: 'danger' });
                teardown(false);
                finish(false);
                return;
              }
            }
          }
          if (handedOff) sendToParent({ kind: 'data', channel: data.channel, data: data.data });
        }
      };
    };

    attempt();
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
  isLocal = true;
  detectOS?: OSProbe;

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
  const probe = localOSProbe(worker);
  terminal.detectOS = probe.request;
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
    notify(t(localFailureKey(reason)), { variant: 'danger' });
    if (terminal.readyState === WebSocket.CONNECTING) terminal.onerror?.(new Event('error'));
    terminal.close();
  };
  worker.onerror = () => fail('component');
  worker.onmessage = ({ data }: MessageEvent<LocalEvent>) => {
    if (data.kind === 'failed') return fail(data.reason);
    if (data.kind === 'sign') {
      void signLocalDestination(data.nonce, host, port).then(proof => {
        if (channels.has(0)) sendToEngine({ kind: 'proof', proof });
      }).catch(() => fail('denied'));
      return;
    }
    if (data.kind === 'verify') {
      void confirmLocalFirstKey(host, port, data.fingerprint, data.keyType).then(() => {
        if (channels.has(0)) sendToEngine({ kind: 'trust', approved: true });
      }).catch(() => {
        if (!channels.has(0)) return;
        notify(t('local.pinFailed'), { variant: 'danger' });
        terminal.close();
      });
      return;
    }
    if (data.kind === 'os_detected') return probe.finish(data.os);
    if (!('channel' in data)) return;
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
