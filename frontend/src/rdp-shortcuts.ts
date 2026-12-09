import { t } from './i18n';

export interface RdpShortcutKey {
  code: string;
  key: string;
  keyCode: number;
  location?: number;
}

export interface RdpShortcutPreset {
  id: string;
  label: string;
  keys: readonly RdpShortcutKey[];
}

export const RDP_SHORTCUTS: readonly RdpShortcutPreset[] = [
  {
    id: 'ctrl-alt-del',
    label: 'Ctrl + Alt + Del',
    keys: [
      { code: 'ControlLeft', key: 'Control', keyCode: 17, location: 1 },
      { code: 'AltLeft', key: 'Alt', keyCode: 18, location: 1 },
      { code: 'Delete', key: 'Delete', keyCode: 46 },
    ],
  },
  {
    id: 'win',
    label: 'Win',
    keys: [{ code: 'MetaLeft', key: 'Meta', keyCode: 91, location: 1 }],
  },
  {
    id: 'win-d',
    label: 'Win + D',
    keys: [
      { code: 'MetaLeft', key: 'Meta', keyCode: 91, location: 1 },
      { code: 'KeyD', key: 'd', keyCode: 68 },
    ],
  },
  {
    id: 'win-l',
    label: 'Win + L',
    keys: [
      { code: 'MetaLeft', key: 'Meta', keyCode: 91, location: 1 },
      { code: 'KeyL', key: 'l', keyCode: 76 },
    ],
  },
  {
    id: 'alt-tab',
    label: 'Alt + Tab',
    keys: [
      { code: 'AltLeft', key: 'Alt', keyCode: 18, location: 1 },
      { code: 'Tab', key: 'Tab', keyCode: 9 },
    ],
  },
  {
    id: 'ctrl-shift-esc',
    label: 'Ctrl + Shift + Esc',
    keys: [
      { code: 'ControlLeft', key: 'Control', keyCode: 17, location: 1 },
      { code: 'ShiftLeft', key: 'Shift', keyCode: 16, location: 1 },
      { code: 'Escape', key: 'Escape', keyCode: 27 },
    ],
  },
  {
    id: 'prtsc',
    label: 'PrtSc',
    keys: [{ code: 'PrintScreen', key: 'PrintScreen', keyCode: 44 }],
  },
];

const AUDIO_STORAGE_KEY = 'cloudssh_rdp_audio_muted';

export function readStoredAudioMuted(): boolean {
  try { return localStorage.getItem(AUDIO_STORAGE_KEY) === 'true'; } catch { return false; }
}

function saveStoredAudioMuted(muted: boolean): void {
  try { localStorage.setItem(AUDIO_STORAGE_KEY, muted ? 'true' : 'false'); } catch { /* optional */ }
}

export function createRdpShortcutsControl(callbacks: {
  onSend: (keys: readonly RdpShortcutKey[]) => void;
  onOpen: () => void;
  onDone: () => void;
}) {
  const element = document.createElement('details');
  element.className = 'rdp-tool rdp-shortcuts';
  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.textContent = t('rdp.shortcuts');
  summary.append(label);

  const panel = document.createElement('div');
  panel.className = 'rdp-tool-panel rdp-shortcuts-panel';
  for (const preset of RDP_SHORTCUTS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rdp-shortcut-item';
    btn.dataset.shortcut = preset.id;
    btn.textContent = preset.label;
    btn.addEventListener('click', () => {
      element.open = false;
      callbacks.onSend(preset.keys);
    });
    panel.append(btn);
  }
  element.append(summary, panel);

  element.addEventListener('toggle', () => {
    if (element.open) callbacks.onOpen();
  });
  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !element.open) return;
    event.preventDefault();
    event.stopPropagation();
    element.open = false;
    callbacks.onDone();
  });

  return {
    element,
    close() { element.open = false; },
  };
}

export function createRdpAudioControl(callbacks: {
  onToggle: (muted: boolean) => void;
}) {
  let muted = readStoredAudioMuted();
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'cyber-button text-primary rdp-tool-btn rdp-audio-btn';
  const sync = () => {
    element.textContent = t(muted ? 'rdp.audioOff' : 'rdp.audioOn');
    element.setAttribute('aria-pressed', String(!muted));
    element.title = t(muted ? 'rdp.audioUnmuteHint' : 'rdp.audioMuteHint');
  };
  element.addEventListener('click', () => {
    muted = !muted;
    saveStoredAudioMuted(muted);
    sync();
    callbacks.onToggle(muted);
  });
  sync();
  return {
    element,
    isMuted: () => muted,
  };
}
