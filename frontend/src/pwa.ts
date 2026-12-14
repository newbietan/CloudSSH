import { localizedElement } from './i18n';
import { createModalHeader } from './modal-ui';
import { onColorSchemeChange } from './theme';

interface InstallEvent extends Event {
  prompt: () => Promise<unknown>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function showInstallGuide(apple: boolean): void {
  const dialog = document.createElement('dialog');
  dialog.className = 'app-modal app-modal--motion pwa-guide';
  dialog.setAttribute('aria-labelledby', 'pwa-guide-title');
  const panel = document.createElement('section');
  panel.className = 'app-modal__panel app-modal__inset';
  const { header } = createModalHeader('pwa-guide-title', 'pwa.install', () => dialog.close());
  const icon = document.createElement('img');
  icon.src = '/pwa/apple-touch-icon.png';
  icon.alt = '';
  icon.width = icon.height = 40;
  header.prepend(icon);

  const steps = document.createElement('ol');
  steps.append(
    localizedElement('li', apple ? 'pwa.appleMenu' : 'pwa.androidMenu'),
    localizedElement('li', apple ? 'pwa.appleAdd' : 'pwa.androidAdd'),
    localizedElement('li', apple ? 'pwa.appleConfirm' : 'pwa.androidConfirm')
  );
  panel.append(header, steps, localizedElement('p', 'pwa.online'));
  dialog.append(panel);
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    // Opening the guide closes the mobile menu containing the trigger.
    if (document.getElementById('user-space-section')?.classList.contains('flex')) {
      document.getElementById('user-space-more-btn')?.focus();
    }
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

async function registerOfflinePage(): Promise<void> {
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
  } catch {
    // Storage restrictions and private browsing must not block a normal web session.
  }
}

/** Installation is opt-in. Never derive the start URL from a share or session link. */
export function initPwa(): void {
  if (!window.isSecureContext || window.top !== window || location.pathname !== '/' ||
      [...new URLSearchParams(location.search).keys()].some(key => key !== 'lang')) return;

  const color = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (color) {
    const sync = () => { color.content = document.documentElement.style.getPropertyValue('--bg') || '#0b1424'; };
    sync();
    onColorSchemeChange(sync);
  }
  if ('serviceWorker' in navigator) void registerOfflinePage();

  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(navigator.userAgent);
  // Desktop browsers keep their own address-bar install entry; the in-app control is mobile-only.
  if (!apple && !isAndroid) return;

  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-pwa-install]');
  const standalone = window.matchMedia('(display-mode: standalone)');
  let installed = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  let pending: InstallEvent | null = null;
  let prompting = false;
  function render(): void {
    for (const button of buttons) {
      button.hidden = installed || standalone.matches;
      button.disabled = prompting;
    }
  }
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    pending = event as InstallEvent;
    render();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    pending = null;
    render();
  });
  standalone.addEventListener('change', render);
  for (const button of buttons) {
    button.addEventListener('click', async () => {
      if (installed || standalone.matches || prompting) return;
      if (!pending) return showInstallGuide(apple);
      const current = pending;
      pending = null; // Each native installation event may be used only once.
      prompting = true;
      render();
      try {
        const requestInstall = current.prompt.bind(current);
        await requestInstall();
        if ((await current.userChoice).outcome === 'accepted') installed = true;
      } catch {
        if (!installed) showInstallGuide(apple);
      } finally {
        prompting = false;
        render();
      }
    });
  }
  render();
}
