import type { AppConfig } from './app-bootstrap';
import { localizedElement, t, type TranslationKey } from './i18n';
import { createModalHeader } from './modal-ui';
import { stretchAdminPassword } from './password-stretch';
import { getActiveColorScheme } from './theme';
import { notify } from './ui-feedback';

const endpoint = '/api/auth/admin/github';
let closeActive: (() => void) | undefined;

type State = { bound: boolean; current: string; candidate: null | { githubId: number; username: string } };
function isState(value: unknown): value is State {
  const state = value as State | null;
  return !!state && typeof state.bound === 'boolean' && typeof state.current === 'string' &&
    (state.candidate === null || (!!state.candidate && Number.isSafeInteger(state.candidate.githubId) &&
      state.candidate.githubId > 0 && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(state.candidate.username)));
}

export function closeAdminGitHubBinding(): void { closeActive?.(); }

export function consumeAdminGitHubReturn(config: AppConfig, signedIn: boolean): void {
  const hash = location.hash;
  if (hash !== '#admin-github-confirm' && hash !== '#admin-github-failed') return;
  history.replaceState(history.state, '', location.pathname + location.search);
  if (hash === '#admin-github-confirm' && signedIn && config.adminGitHubBindingEnabled) {
    void openAdminGitHubBinding(config, true);
  } else {
    notify(t('auth.adminBinding.failed'), { variant: 'danger' });
  }
}

export async function openAdminGitHubBinding(config: AppConfig, returned = false): Promise<void> {
  closeAdminGitHubBinding();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const dialog = document.createElement('dialog');
  dialog.id = 'admin-github-binding-dialog';
  dialog.className = 'app-modal app-modal--motion auth-challenge-dialog';
  dialog.setAttribute('aria-labelledby', 'admin-github-binding-title');
  const form = document.createElement('form');
  form.className = 'app-modal__panel app-modal__inset auth-challenge-dialog__panel';
  const body = document.createElement('div');
  body.className = 'space-y-3';
  const actions = document.createElement('div');
  actions.className = 'auth-challenge-dialog__actions';
  const status = document.createElement('p');
  status.className = 'auth-challenge-dialog__warning';
  status.setAttribute('role', 'alert');
  status.hidden = true;
  let busy = false;
  let pendingConfirmation = false;
  let widget: string | undefined;
  let passwordInput: HTMLInputElement | undefined;
  function close(): void {
    if (busy) return;
    if (pendingConfirmation) void fetch(endpoint, { method: 'DELETE', credentials: 'same-origin',
      keepalive: true }).catch(() => {});
    cleanup();
  }
  function cleanup(): void {
    lifetime.abort();
    if (passwordInput) passwordInput.value = '';
    if (widget) window.turnstile?.remove(widget);
    if (dialog.open) dialog.close();
    dialog.remove();
    if (closeActive === cleanup) closeActive = undefined;
  }
  function showError(key: TranslationKey): void {
    status.textContent = t(key);
    status.hidden = false;
  }
  const { header, close: cross } = createModalHeader('admin-github-binding-title', 'auth.adminBinding.title', close);
  const button = (key: TranslationKey, primary: boolean) => {
    const result = localizedElement('button', key);
    result.type = primary ? 'submit' : 'button';
    result.className = `auth-challenge-dialog__button auth-challenge-dialog__button--${primary ? 'submit' : 'cancel'}`;
    return result;
  };
  const dismiss = button('common.cancel', false);
  dismiss.addEventListener('click', close);
  actions.append(dismiss);
  form.append(header, body, status, actions);
  dialog.append(form);
  document.body.append(dialog);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  closeActive = cleanup;
  dialog.showModal();

  async function request(path: string, method = 'GET', data?: object): Promise<Response> {
    return fetch(path, { method, cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}) });
  }
  function submitWith(key: TranslationKey, handler: () => Promise<void>): void {
    const submit = button(key, true);
    actions.append(submit);
    form.onsubmit = (event) => {
      event.preventDefault();
      if (busy || signal.aborted) return;
      busy = true;
      cross.disabled = dismiss.disabled = submit.disabled = true;
      status.hidden = true;
      void handler().catch(() => { if (!signal.aborted) showError(tKey('failed')); }).finally(() => {
        if (!signal.aborted) {
          busy = false;
          cross.disabled = dismiss.disabled = submit.disabled = false;
        }
      });
    };
  }
  const tKey = (name: 'failed' | 'throttled') => `auth.adminBinding.${name}` as const;
  if (!config.adminGitHubBindingEnabled || !config.passwordAuth) {
    body.append(localizedElement('p', 'auth.adminBinding.setupRequired'));
    return;
  }

  body.append(localizedElement('p', 'auth.adminBinding.loading'));
  try {
    const response = await request(endpoint);
    if (!response.ok) throw new Error('binding unavailable');
    const state: unknown = await response.json();
    if (!isState(state)) throw new Error('invalid binding state');
    if (signal.aborted) return;
    body.replaceChildren();
    const candidate = state.candidate;
    if (candidate) {
      pendingConfirmation = true;
      const heading = document.createElement('p');
      heading.className = 'font-bold';
      heading.textContent = state.bound
        ? t('auth.adminBinding.swapTarget', { current: state.current, account: candidate.username })
        : t('auth.adminBinding.target', { account: candidate.username });
      const id = document.createElement('p');
      id.className = 'text-muted text-xs';
      id.textContent = t('auth.adminBinding.githubId', { id: candidate.githubId });
      body.append(heading, id, localizedElement('p', state.bound ? 'auth.adminBinding.swapWarning' : 'auth.adminBinding.replaceWarning'));
      submitWith(state.bound ? 'auth.adminBinding.confirmSwap' : 'auth.adminBinding.confirmReplace', async () => {
        const saved = await request(endpoint, 'POST', {
          githubId: candidate.githubId, intent: state.bound ? 'rebind' : 'replace',
        });
        if (!saved.ok) throw new Error('binding not saved');
        pendingConfirmation = false;
        location.replace('/?signin');
      });
      dismiss.focus();
      return;
    }
    if (returned) showError('auth.adminBinding.failed');
    const intro = localizedElement('p', state.bound ? 'auth.adminBinding.swapIntro' : 'auth.adminBinding.firstIntro');
    const label = localizedElement('label', 'auth.adminPasswordLabel');
    label.className = 'auth-challenge-dialog__label';
    label.htmlFor = 'admin-binding-password';
    const field = document.createElement('input');
    field.type = 'password';
    field.id = 'admin-binding-password';
    field.autocomplete = 'current-password';
    field.required = true;
    field.className = 'auth-challenge-dialog__input';
    passwordInput = field;
    const challenge = document.createElement('div');
    let turnstileToken = '';
    body.append(intro, label, field, challenge);
    if (config.turnstileEnabled && config.sitekey && window.turnstile) {
      widget = window.turnstile.render(challenge, {
        sitekey: config.sitekey, theme: getActiveColorScheme(),
        callback: (token: string) => { turnstileToken = token; },
        'expired-callback': () => { turnstileToken = ''; }, 'error-callback': () => { turnstileToken = ''; },
      });
    }
    const params = config.passwordAuth;
    submitWith('auth.adminBinding.authorize', async () => {
      if (config.turnstileEnabled && !turnstileToken) { showError('auth.turnstileRequired'); return; }
      let password = field.value;
      if (!password) return;
      field.value = '';
      try {
        const key = await stretchAdminPassword(password, params.salt, params.iterations);
        password = '';
        if (signal.aborted) return;
        const started = await request(`${endpoint}/start`, 'POST', { key, turnstileToken });
        if (!started.ok) { showError(started.status === 429 ? tKey('throttled') : 'auth.adminBinding.reauthFailed'); return; }
        const { authorizationUrl } = await started.json() as { authorizationUrl: string };
        const url = new URL(authorizationUrl);
        if (url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize' || url.username || url.password) {
          throw new Error('invalid OAuth destination');
        }
        if (!signal.aborted) location.assign(url.href);
      } finally {
        password = '';
        turnstileToken = '';
        if (!signal.aborted && widget) window.turnstile?.reset(widget);
      }
    });
    field.focus();
  } catch {
    if (!signal.aborted) { body.replaceChildren(); showError(tKey('failed')); }
  }
}
