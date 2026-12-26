import { localizedElement, t } from './i18n';
import { createModalHeader } from './modal-ui';

export function mountRouteSettings(options: {
  signal: AbortSignal;
  servers: () => readonly { id: number; name: string; host: string; port: number }[];
  enabled: (id: number) => boolean;
  enroll: (id: number) => Promise<void>;
  revoke: (id: number) => Promise<void>;
}): void {
  const filters = document.querySelector('#server-search-wrapper .server-filters');
  if (!filters || options.signal.aborted) return;

  const open = localizedElement('button', 'routing.title');
  open.type = 'button';
  open.className =
    'text-xs text-muted hover:underline underline-offset-4 cursor-pointer whitespace-nowrap';
  open.setAttribute('aria-haspopup', 'dialog');
  filters.append(open);

  const dialog = document.createElement('dialog');
  dialog.className = 'app-modal';
  const titleId = 'route-settings-title';
  dialog.setAttribute('aria-labelledby', titleId);
  const panel = document.createElement('section');
  panel.className = 'app-modal__panel app-modal__inset';
  const { header } = createModalHeader(titleId, 'routing.title', () => dialog.close());
  const scope = localizedElement('p', 'routing.scope');
  scope.className = 'text-sm mt-3 leading-relaxed';
  const empty = localizedElement('p', 'routing.empty');
  empty.className = 'text-sm text-muted mt-4';
  const label = localizedElement('label', 'routing.server');
  label.className = 'block text-xs text-muted mt-4 mb-1';
  const select = document.createElement('select');
  label.htmlFor = select.id = 'route-settings-server';
  select.className = 'terminal-input text-sm w-full';
  const disclosure = localizedElement('p', 'routing.disclosure');
  disclosure.className = 'text-xs text-muted mt-3 leading-relaxed';
  const error = document.createElement('p');
  error.className = 'text-sm text-error mt-3';
  error.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'app-modal__actions items-center mt-4';
  const status = document.createElement('span');
  status.className = 'text-sm mr-auto';
  status.setAttribute('role', 'status');
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'app-modal__button';
  actions.append(status, action);
  const settings = document.createElement('div');
  settings.append(scope, label, select, disclosure, error, actions);
  panel.append(header, empty, settings);
  dialog.append(panel);
  document.body.append(dialog);

  function showState() {
    const id = Number(select.value);
    const enabled = options.enabled(id);
    status.textContent = t(enabled ? 'routing.enabled' : 'routing.disabled');
    action.textContent = t(enabled ? 'routing.revoke' : 'routing.enable');
    action.classList.toggle('app-modal__button--primary', !enabled);
    action.onclick = () => update(id, enabled);
  }

  async function update(id: number, revoking: boolean) {
    error.textContent = '';
    action.disabled = select.disabled = true;
    status.textContent = t('routing.pending');
    try {
      if (revoking) await options.revoke(id);
      else await options.enroll(id);
    } catch (cause) {
      error.textContent =
        cause instanceof Error && cause.message ? cause.message : t('routing.failed');
    } finally {
      if (!options.signal.aborted) {
        action.disabled = select.disabled = false;
        showState();
      }
    }
  }

  select.addEventListener('change', () => {
    error.textContent = '';
    showState();
  });
  open.addEventListener('click', () => {
    if (!action.disabled) {
      const servers = options.servers();
      error.textContent = '';
      select.replaceChildren(
        ...servers.map(({ id, name, host, port }) => {
          const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
          return new Option(`${name} — ${address}:${port}`, String(id));
        })
      );
      empty.hidden = servers.length > 0;
      settings.hidden = !servers.length;
      if (servers.length) showState();
    }
    dialog.showModal();
  });
  options.signal.addEventListener(
    'abort',
    () => {
      dialog.close();
      dialog.remove();
      open.remove();
    },
    { once: true }
  );
}
