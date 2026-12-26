import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { localizedElement, normalizeLocale, setLocale, t, type TranslationKey } from './i18n';

// Only the native service can resolve a request to the browser's actual HTTPS
// Origin. Never display or save a site supplied by a URL or a parent window.
async function localRequest(input: Record<string, string>) {
  const response = await fetch('/site-trust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'same-origin',
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw Error();
  return response;
}

function originLabel(site: string) {
  if (!site.startsWith('https://') || new URL(site).origin !== site) throw Error();
  const label = document.createElement('code');
  label.dir = 'ltr';
  label.className = 'block break-all text-on-surface font-bold';
  label.textContent = site;
  return label;
}

function action(key: TranslationKey, run: () => Promise<void>, failed: () => void) {
  const button = localizedElement('button', key);
  button.type = 'button';
  button.className = 'cyber-button text-primary text-sm font-bold py-2 px-4';
  button.addEventListener('click', (event) => {
    if (!event.isTrusted || button.disabled) return;
    button.disabled = true;
    void run().catch(failed);
  });
  return button;
}

/** Dedicated top-level loopback document. It never starts an SSH engine or mounts the LAN form. */
export function showSiteTrust() {
  if (location.origin !== LOCAL_ORIGIN || window !== window.top || !window.isSecureContext) return;
  const fragment = location.hash.slice(1);
  history.replaceState(null, '', '/site-trust');
  const match = /^(manage|[\w-]{43})\.(zh-CN|zh-TW|en-US)$/.exec(fragment);
  const locale = normalizeLocale(match?.[2]);
  if (locale) setLocale(locale, { persist: false });

  const main = document.createElement('main');
  main.className = 'min-h-screen flex items-center justify-center p-6';
  const panel = document.createElement('section');
  panel.className = 'cyber-box p-6 w-full max-w-lg space-y-5';
  const brand = document.createElement('div');
  brand.textContent = 'CloudSSH Local';
  brand.className = 'text-primary font-bold tracking-wide';
  const title = localizedElement('h1', 'local.trustedSites');
  title.className = 'text-lg font-bold text-on-surface';
  const body = document.createElement('div');
  body.className = 'space-y-4 text-sm text-muted leading-relaxed';
  body.setAttribute('aria-live', 'polite');
  function notice(key: TranslationKey) {
    body.replaceChildren(localizedElement('p', key));
  }
  const failed = () => notice('local.trustFailed');
  notice('common.loading');
  document.title = `${title.textContent} · CloudSSH Local`;
  panel.append(brand, title, body);
  main.append(panel);
  document.getElementById('app')!.replaceChildren(main);

  async function manage() {
    const { sites } = await (await localRequest({ action: 'list' })).json();
    if (!Array.isArray(sites) || sites.length > 128) throw Error();
    if (!sites.length) return notice('local.trustEmpty');
    body.replaceChildren(localizedElement('p', 'local.revokeHint'));
    for (const site of sites) {
      const row = document.createElement('div');
      row.className = 'flex items-center justify-between gap-3';
      const remove = action(
        'local.revokeSite',
        async () => {
          await localRequest({ action: 'revoke', site });
          row.remove();
          if (!body.querySelector('button')) notice('local.trustEmpty');
        },
        failed
      );
      remove.classList.add('local-site-revoke', 'flex-shrink-0');
      remove.setAttribute('aria-label', `${t('local.revokeSite')} ${site}`);
      row.append(originLabel(site), remove);
      body.append(row);
    }
  }

  async function inspect(request: string) {
    const response = await localRequest({ action: 'inspect', request });
    const { site, trusted, confirmation } = await response.json();
    if (trusted === true) return manage();
    if (
      trusted !== false ||
      typeof confirmation !== 'string' ||
      !/^[\w-]{43}$/.test(confirmation)
    ) {
      throw Error();
    }
    title.textContent = t('local.trustSite');
    const controls = document.createElement('div');
    controls.className = 'flex flex-wrap justify-end gap-3';
    const cancel = localizedElement('button', 'common.cancel');
    cancel.type = 'button';
    cancel.className = 'text-muted px-3 py-2';
    cancel.onclick = () => {
      window.close();
      title.textContent = t('local.trustedSites');
      void manage().catch(failed);
    };
    const confirm = action(
      'local.trustSite',
      async () => {
        cancel.disabled = true;
        await localRequest({ action: 'trust', confirmation });
        notice('local.trustDone');
        window.close();
      },
      failed
    );
    confirm.id = 'trust-site-confirm';
    controls.append(cancel, confirm);
    body.replaceChildren(originLabel(site), localizedElement('p', 'local.trustHint'), controls);
  }

  if (!fragment || match?.[1] === 'manage') void manage().catch(failed);
  else if (match) void inspect(match[1]).catch(failed);
  else failed();
}
