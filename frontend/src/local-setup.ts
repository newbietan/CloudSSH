import { LOCAL_ORIGIN } from '../../src/local-protocol';
import { localizedElement, t } from './i18n';
import { createModalHeader } from './modal-ui';

// Only the official test push injects artifact IDs. Never accept download URLs from the page.
declare const __LOCAL_ARTIFACTS__: string;
const targets = [
  ['darwin-arm64', 'macOS · Apple Silicon'], ['darwin-amd64', 'macOS · Intel'],
  ['windows-amd64', 'Windows · x64'], ['windows-arm64', 'Windows · ARM64'],
  ['linux-amd64', 'Linux · x64'], ['linux-arm64', 'Linux · ARM64'],
];
const repo = 'https://github.com/newbietan/CloudSSH';

function link(url: string, label: string): HTMLAnchorElement {
  const node = document.createElement('a');
  node.href = url;
  node.textContent = label;
  node.rel = 'noopener noreferrer';
  node.target = '_blank';
  node.className = 'text-primary underline underline-offset-4';
  return node;
}

function showSetup(): void {
  const dialog = document.createElement('dialog');
  dialog.className = 'app-modal';
  dialog.setAttribute('aria-labelledby', 'local-title');
  dialog.style.setProperty('--app-modal-width', '32rem');
  const panel = document.createElement('section');
  panel.className = 'app-modal__panel';
  const { header } = createModalHeader('local-title', 'local.title', () => dialog.close());
  header.classList.add('app-modal__header--bar');
  const body = document.createElement('div');
  body.className = 'app-modal__inset space-y-4 text-sm leading-relaxed';
  const open = link(LOCAL_ORIGIN + '/', t('local.open'));
  open.className = 'connect-btn w-full block text-center py-3 font-bold';
  const platform = document.createElement('select');
  platform.className = 'terminal-input w-full';
  platform.setAttribute('aria-label', t('local.platform'));
  for (const [value, label] of targets) platform.add(new Option(label, value));
  platform.selectedIndex = /Windows/.test(navigator.userAgent) ? 2 : /Mac/.test(navigator.userAgent) ? 0 : 4;
  const download = link('', '');
  const command = document.createElement('code');
  command.className = 'block p-3 bg-black/10 text-xs select-all whitespace-pre-wrap break-all';
  const [run, ...ids] = (typeof __LOCAL_ARTIFACTS__ === 'string' ? __LOCAL_ARTIFACTS__ : '').split(',');
  const update = () => {
    const id = ids[platform.selectedIndex];
    const direct = /^\d+$/.test(run) && /^\d+$/.test(id ?? '');
    const name = `cloudssh-local-${platform.value}`;
    download.classList.add('block', 'break-all');
    download.textContent = t(direct ? 'local.download' : 'local.find', { name });
    download.href = direct ? `${repo}/actions/runs/${run}/artifacts/${id}` :
      `${repo}/actions/workflows/deploy.yml?query=branch%3Atest+is%3Asuccess`;
    command.textContent = platform.value.startsWith('windows') ? '.\\cloudssh-local.exe install' :
      'chmod +x ./cloudssh-local\n./cloudssh-local install';
  };
  update();
  platform.addEventListener('change', update);
  const instructions = localizedElement('p', 'local.install');
  instructions.className = 'text-xs text-muted';
  body.append(localizedElement('p', 'local.about'), open, localizedElement('h3', 'local.first'),
    platform, download, instructions, command, localizedElement('p', 'local.after'),
    link(`${repo}/blob/test/docs/local-ssh.md`, t('local.guide')));
  panel.append(header, body);
  dialog.append(panel);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

export function initLocalSetup(): void {
  for (const id of ['connection-form-container', 'credentials-btn']) {
    const target = document.getElementById(id);
    if (!target) continue;
    const button = localizedElement('button', 'local.title');
    button.type = 'button';
    button.className = 'cyber-button text-primary py-2 px-3 text-xs font-bold';
    button.addEventListener('click', showSetup);
    if (id === 'credentials-btn') {
      button.id = 'local-connect-btn';
      button.classList.add('whitespace-nowrap');
      target.parentElement?.classList.add('flex-wrap');
      target.before(button);
    } else {
      button.id = 'local-anonymous-btn';
      button.classList.add('mt-4', 'w-full');
      target.after(button);
    }
  }
}
