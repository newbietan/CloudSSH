import qrcode from 'qrcode-generator';
import { localizedElement, t, type TranslationKey } from './i18n';
import { createModalHeader } from './modal-ui';
import { confirmAction } from './ui-feedback';
import './mobile-devices.css';

const ROOT = '/api/mobile/v1/owner';
const SAFE_ID = /^[A-Za-z0-9_-]{22}$/;
const LINK_PREFIX = 'org.cloudssh.mobile.development://pair/v1?';

interface Device {
  id: string;
  name: string;
  boundAtMS: number;
  lastSeenAtMS: number | null;
  current: boolean;
}
interface Invite { id: string; uri: string; expiresAtMS: number }
interface Status { state: 'waiting' | 'scanned' | 'approved'; name: string | null }

function button(key: TranslationKey, primary = false): HTMLButtonElement {
  const node = localizedElement('button', key);
  node.type = 'button';
  node.className = `mobile-device-button${primary ? ' mobile-device-button--primary' : ''}`;
  return node;
}
function localize(node: HTMLElement, key: TranslationKey) {
  node.dataset.i18n = key;
  node.textContent = t(key);
}

function safePairURI(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 850 || !uri.startsWith(LINK_PREFIX) || uri.includes('#')) return false;
  const fields = new URLSearchParams(uri.slice(LINK_PREFIX.length));
  const code = fields.get('code');
  return fields.size === 2 && fields.get('origin') === location.origin && !!code && /^[A-Za-z0-9_-]{43}$/.test(code);
}

function drawQR(canvas: HTMLCanvasElement, uri: string): void {
  const matrix = qrcode(0, 'M');
  matrix.addData(uri);
  matrix.make();
  const cells = matrix.getModuleCount();
  const scale = Math.max(4, Math.floor(450 / (cells + 8)));
  canvas.width = canvas.height = (cells + 8) * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('qr_unavailable');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let row = 0; row < cells; row++) {
    for (let col = 0; col < cells; col++) {
      if (matrix.isDark(row, col)) ctx.fillRect((col + 4) * scale, (row + 4) * scale, scale, scale);
    }
  }
}

class MobileDeviceError extends Error {
  constructor(readonly status: number, readonly code: string) { super('Mobile device request failed'); }
}
async function call<T>(path: string, method: string, signal: AbortSignal, value?: unknown): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 8_000);
  try {
    const response = await fetch(ROOT + path, { method, signal: controller.signal, cache: 'no-store',
      credentials: 'same-origin', redirect: 'error', ...(value === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
      }) });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { code?: unknown } | null;
      throw new MobileDeviceError(response.status, typeof payload?.code === 'string' ? payload.code : '');
    }
    return await response.json() as T;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export class MobileDevicesManager {
  private identity: string | null = null;
  private close: (() => void) | null = null;
  private trigger: HTMLButtonElement | null = null;

  init(): void {
    this.trigger = document.querySelector('#mobile-devices-btn');
    this.trigger?.addEventListener('click', () => this.open());
  }

  setIdentity(identity: string | null): void {
    if (identity !== this.identity) this.close?.();
    this.identity = identity;
    if (this.trigger) this.trigger.hidden = identity === null;
  }

  private open(): void {
    if (!this.identity || this.close) return;
    const owner = this.identity;
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    const dialog = document.createElement('dialog');
    dialog.className = 'app-modal app-modal--motion mobile-devices';
    dialog.setAttribute('aria-labelledby', 'mobile-devices-title');
    const panel = document.createElement('div');
    panel.className = 'app-modal__panel app-modal__inset mobile-devices__panel';
    const { header } = createModalHeader('mobile-devices-title', 'mobileDevices.title', () => dismiss());
    const hint = localizedElement('p', 'mobileDevices.description');
    const feedback = document.createElement('p');
    feedback.setAttribute('role', 'status');
    feedback.hidden = true;
    const say = (key: TranslationKey) => { feedback.hidden = false; localize(feedback, key); };
    const create = button('mobileDevices.add', true);
    create.autofocus = true;
    const pairing = document.createElement('section');
    pairing.hidden = true;
    pairing.className = 'mobile-devices__pairing';
    const qr = document.createElement('canvas');
    qr.className = 'mobile-devices__qr';
    qr.setAttribute('role', 'img');
    qr.dataset.i18nAriaLabel = 'mobileDevices.qr';
    qr.setAttribute('aria-label', t('mobileDevices.qr'));
    const openApp = localizedElement('a', 'mobileDevices.openApp');
    openApp.className = 'mobile-device-button';
    const scanNote = localizedElement('p', 'mobileDevices.scan');
    const claimed = document.createElement('p');
    claimed.className = 'mobile-devices__name';
    claimed.hidden = true;
    const form = document.createElement('form');
    form.hidden = true;
    form.className = 'mobile-devices__confirm';
    const codeLabel = localizedElement('label', 'mobileDevices.code');
    codeLabel.htmlFor = 'mobile-device-confirmation';
    const code = document.createElement('input');
    code.id = codeLabel.htmlFor;
    code.type = 'text';
    code.inputMode = 'numeric';
    code.autocomplete = 'off';
    code.maxLength = 6;
    code.pattern = '[0-9]{6}';
    code.required = true;
    const approve = button('mobileDevices.approve', true);
    approve.type = 'submit';
    form.append(codeLabel, code, approve);
    const cancel = button('common.cancel');
    pairing.append(scanNote, qr, openApp, claimed, form, cancel);
    const devices = document.createElement('ul');
    devices.className = 'mobile-devices__list';
    const refresh = button('app.retry');
    refresh.hidden = true;
    panel.append(header, hint, create, pairing, feedback, localizedElement('h3', 'mobileDevices.bound'), devices, refresh);
    dialog.append(panel);
    let invite: Invite | null = null;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let submitting = false;
    let creating = false;
    const active = () => !signal.aborted && this.identity === owner;

    function clearPairing() {
      const old = invite;
      invite = null;
      clearTimeout(statusTimer);
      pairing.hidden = true;
      qr.width = qr.height = 0;
      openApp.removeAttribute('href');
      code.value = '';
      claimed.textContent = '';
      create.disabled = false;
      return old;
    }

    const discard = (old: Invite | null) => {
      if (old) void call(`/pairings/${old.id}`, 'DELETE', new AbortController().signal).catch(() => {});
    };
    const dismiss = () => {
      if (signal.aborted) return;
      lifetime.abort();
      document.removeEventListener('visibilitychange', wake);
      discard(clearPairing());
      dialog.close();
      dialog.remove();
      this.close = null;
    };
    this.close = dismiss;
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); dismiss(); });

    async function list() {
      try {
        const { devices: rows } = await call<{ devices: Device[] }>('/devices', 'GET', signal);
        if (!active()) return;
        if (!Array.isArray(rows) || rows.length > 24) throw new Error('bad device list');
        refresh.hidden = true;
        const cards: HTMLLIElement[] = [];
        for (const row of rows) {
          if (!SAFE_ID.test(row.id) || typeof row.name !== 'string' || row.name.length > 48 || !Number.isSafeInteger(row.boundAtMS)) {
            throw new Error('bad device list');
          }
          const item = document.createElement('li');
          const summary = document.createElement('div');
          const name = document.createElement('strong');
          name.className = 'mobile-devices__name';
          name.textContent = row.name;
          const date = document.createElement('small');
          date.append(localizedElement('span', 'mobileDevices.boundAt'), ' ', new Date(row.boundAtMS).toLocaleString());
          summary.append(name, date);
          if (row.lastSeenAtMS && Number.isSafeInteger(row.lastSeenAtMS)) {
            const last = document.createElement('small');
            last.append(localizedElement('span', 'mobileDevices.lastSeen'), ' ', new Date(row.lastSeenAtMS).toLocaleString());
            summary.append(last);
          }
          if (row.current === false) summary.append(localizedElement('small', 'mobileDevices.inactive'));
          const revoke = button('mobileDevices.revoke');
          revoke.addEventListener('click', async () => {
            if (!await confirmAction({ title: t('mobileDevices.revoke'), message: t('mobileDevices.revokeConfirm'),
              confirmText: t('mobileDevices.revoke'), variant: 'danger' }) || !active()) return;
            revoke.disabled = true;
            try {
              await call(`/devices/${row.id}`, 'DELETE', signal);
              if (active()) { say('mobileDevices.revoked'); await list(); }
            } catch { if (active()) say('mobileDevices.failed'); }
            finally { revoke.disabled = false; }
          });
          item.append(summary, revoke);
          cards.push(item);
        }
        devices.replaceChildren(...(cards.length ? cards : [localizedElement('li', 'mobileDevices.empty')]));
      } catch { if (active()) { say('mobileDevices.failed'); refresh.hidden = false; } }
    }

    function wake() { if (!document.hidden) { clearTimeout(statusTimer); void check(); } }
    async function check() {
      const expected = invite;
      if (!active() || !expected || checking || document.hidden) return;
      if (Date.now() >= expected.expiresAtMS) { clearPairing(); say('mobileDevices.expired'); return; }
      checking = true;
      try {
        const state = await call<Status>(`/pairings/${expected.id}`, 'GET', signal);
        if (!active() || invite !== expected) return;
        if (state.state === 'approved') {
          clearPairing();
          say('mobileDevices.approved');
          await list();
        } else if (state.state === 'scanned' && typeof state.name === 'string' && state.name.length <= 48) {
          if (form.hidden) {
            qr.hidden = true;
            qr.width = qr.height = 0;
            openApp.hidden = true;
            openApp.removeAttribute('href');
            scanNote.hidden = true;
            form.hidden = false;
            claimed.hidden = false;
            claimed.textContent = state.name;
            say('mobileDevices.scanned');
          }
        }
      } catch (error) {
        if (active() && invite === expected && error instanceof MobileDeviceError && error.status === 410) {
          clearPairing();
          say('mobileDevices.expired');
        }
      } finally {
        checking = false;
        if (active() && invite && !document.hidden) statusTimer = setTimeout(check, 1500);
      }
    }
    document.addEventListener('visibilitychange', wake);
    refresh.addEventListener('click', () => { void list(); });
    cancel.addEventListener('click', () => { discard(clearPairing()); feedback.hidden = true; create.focus(); });
    create.addEventListener('click', async () => {
      if (!active() || creating || invite) return;
      creating = true;
      create.disabled = true;
      feedback.hidden = true;
      try {
        const fresh = await call<Invite>('/pairings', 'POST', signal);
        if (!SAFE_ID.test(fresh.id) || !safePairURI(fresh.uri) || !Number.isSafeInteger(fresh.expiresAtMS)) throw new Error('bad invite');
        if (!active()) { discard(fresh); return; }
        invite = fresh;
        drawQR(qr, fresh.uri);
        openApp.href = fresh.uri;
        scanNote.hidden = qr.hidden = openApp.hidden = false;
        form.hidden = claimed.hidden = true;
        pairing.hidden = false;
        void check();
      } catch (error) {
        if (active()) {
          discard(clearPairing());
          say(error instanceof MobileDeviceError && error.status === 429 ? 'mobileDevices.limit' : 'mobileDevices.failed');
        }
      } finally { creating = false; }
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const expected = invite;
      if (!active() || !expected || submitting || !/^\d{6}$/.test(code.value)) return;
      submitting = true;
      approve.disabled = true;
      try {
        await call(`/pairings/${expected.id}/approve`, 'POST', signal, { confirmation: code.value });
        if (active() && invite === expected) { clearPairing(); say('mobileDevices.approved'); await list(); }
      } catch (error) {
        if (!active() || invite !== expected) return;
        if (error instanceof MobileDeviceError && error.code === 'wrong_confirmation') {
          code.focus(); code.select(); say('mobileDevices.wrongCode');
        } else if (error instanceof MobileDeviceError && error.status === 410) {
          clearPairing(); say('mobileDevices.expired');
        } else { say('mobileDevices.failed'); }
      } finally { submitting = false; approve.disabled = false; }
    });
    document.body.append(dialog);
    dialog.showModal();
    void list();
  }
}
