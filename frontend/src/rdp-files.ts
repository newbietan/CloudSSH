import { t } from './i18n';

export const RDP_SHARE_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const RDP_SHARE_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export interface RdpShareFileItem {
  path: string;
  name: string;
  size: number;
  mtime: number;
  origin: 'local' | 'remote';
}

export interface RdpShareSnapshot {
  files: RdpShareFileItem[];
  totalBytes: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  newRemote?: RdpShareFileItem[];
}

export function formatRdpFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
}

export function sanitizeRdpFileName(raw: string): string | null {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[\s.]+$/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  if (cleaned.length <= 180) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  if (dot > 0 && cleaned.length - dot <= 20) {
    return cleaned.slice(0, 180 - (cleaned.length - dot)) + cleaned.slice(dot);
  }
  return cleaned.slice(0, 180);
}

export function createRdpFilesControl(callbacks: {
  onUpload: (name: string, bytes: Uint8Array) => void;
  onDownload: (path: string) => void;
  onDelete: (path: string) => void;
  onClear: () => void;
  onRefresh: () => void;
  onOpen: () => void;
  onDone: () => void;
}) {
  let totalBytes = 0;
  let maxFileBytes = RDP_SHARE_MAX_FILE_BYTES;
  let maxTotalBytes = RDP_SHARE_MAX_TOTAL_BYTES;
  let unreadRemote = 0;
  let generation = 0;

  const element = document.createElement('details');
  element.className = 'rdp-tool rdp-files';
  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.textContent = t('rdp.files');
  const badge = document.createElement('span');
  badge.className = 'rdp-tool-badge rdp-tool-badge-count';
  badge.hidden = true;
  summary.append(label, badge);

  const panel = document.createElement('div');
  panel.className = 'rdp-tool-panel rdp-files-panel';

  const header = document.createElement('div');
  header.className = 'rdp-tool-panel-header';
  const title = document.createElement('p');
  title.className = 'rdp-tool-panel-title';
  title.textContent = t('rdp.filesTitle');
  const usage = document.createElement('span');
  usage.className = 'rdp-tool-muted rdp-files-usage';
  usage.textContent = `0 B / ${formatRdpFileSize(maxTotalBytes)}`;
  header.append(title, usage);

  const hint = document.createElement('p');
  hint.className = 'rdp-tool-hint';
  hint.textContent = t('rdp.filesHint');

  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'rdp-tool-actions';
  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'cyber-button text-primary rdp-tool-action';
  uploadBtn.textContent = t('rdp.filesUpload');
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'cyber-button text-primary rdp-tool-action';
  clearBtn.textContent = t('rdp.filesClear');
  clearBtn.disabled = true;
  actions.append(uploadBtn, clearBtn, input);

  const statusLine = document.createElement('p');
  statusLine.className = 'rdp-tool-status';
  statusLine.setAttribute('role', 'status');

  const list = document.createElement('ul');
  list.className = 'rdp-files-list';
  const empty = document.createElement('p');
  empty.className = 'rdp-tool-muted rdp-files-empty';
  empty.textContent = t('rdp.filesEmpty');

  panel.append(header, hint, actions, statusLine, empty, list);
  element.append(summary, panel);

  const updateBadge = () => {
    badge.hidden = unreadRemote <= 0;
    badge.textContent = unreadRemote > 99 ? '99+' : String(unreadRemote);
    element.classList.toggle('has-pending', unreadRemote > 0);
  };

  async function uploadFiles(files: readonly File[]) {
    if (!files.length) return;
    const started = generation;
    let projectedTotal = totalBytes;
    for (const file of files) {
      const safeName = sanitizeRdpFileName(file.name);
      if (!safeName) {
        statusLine.textContent = t('rdp.filesInvalidName');
        continue;
      }
      if (file.size > maxFileBytes) {
        statusLine.textContent = t('rdp.filesTooLarge').replace('{name}', safeName).replace('{limit}', formatRdpFileSize(maxFileBytes));
        continue;
      }
      if (projectedTotal + file.size > maxTotalBytes) {
        statusLine.textContent = t('rdp.filesQuotaExceeded').replace('{limit}', formatRdpFileSize(maxTotalBytes));
        break;
      }
      statusLine.textContent = t('rdp.filesUploading').replace('{name}', safeName);
      try {
        const buffer = await file.arrayBuffer();
        if (generation !== started) return;
        projectedTotal += buffer.byteLength;
        callbacks.onUpload(safeName, new Uint8Array(buffer));
      } catch {
        if (generation !== started) return;
        statusLine.textContent = t('rdp.filesUploadFailed').replace('{name}', safeName);
      }
    }
  }

  uploadBtn.addEventListener('click', () => {
    input.value = '';
    input.click();
  });
  input.addEventListener('change', () => {
    const selected = input.files ? Array.from(input.files) : [];
    input.value = '';
    void uploadFiles(selected);
  });
  clearBtn.addEventListener('click', () => {
    callbacks.onClear();
    statusLine.textContent = '';
  });

  element.addEventListener('toggle', () => {
    if (element.open) {
      callbacks.onOpen();
      unreadRemote = 0;
      updateBadge();
      callbacks.onRefresh();
    }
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
    uploadFiles(files: readonly File[]) { void uploadFiles(files); },
    updateSnapshot(detail: unknown) {
      if (!detail || typeof detail !== 'object') return;
      const snap = detail as Partial<RdpShareSnapshot>;
      const items = Array.isArray(snap.files) ? snap.files : [];
      totalBytes = typeof snap.totalBytes === 'number' && snap.totalBytes >= 0 ? snap.totalBytes : 0;
      if (typeof snap.maxFileBytes === 'number' && snap.maxFileBytes > 0) maxFileBytes = snap.maxFileBytes;
      if (typeof snap.maxTotalBytes === 'number' && snap.maxTotalBytes > 0) maxTotalBytes = snap.maxTotalBytes;
      usage.textContent = `${formatRdpFileSize(totalBytes)} / ${formatRdpFileSize(maxTotalBytes)}`;
      clearBtn.disabled = items.length === 0;
      empty.hidden = items.length > 0;
      list.replaceChildren();
      for (const item of items) {
        if (!item || typeof item.path !== 'string' || typeof item.name !== 'string') continue;
        const row = document.createElement('li');
        row.className = 'rdp-files-item';
        const meta = document.createElement('div');
        meta.className = 'rdp-files-meta';
        const nameEl = document.createElement('span');
        nameEl.className = 'rdp-files-name';
        nameEl.textContent = item.name;
        nameEl.title = item.path;
        const sub = document.createElement('span');
        sub.className = 'rdp-tool-muted rdp-files-sub';
        const originLabel = item.origin === 'remote' ? t('rdp.filesFromRemote') : t('rdp.filesFromLocal');
        sub.textContent = `${originLabel} · ${formatRdpFileSize(item.size)}`;
        meta.append(nameEl, sub);

        const rowActions = document.createElement('div');
        rowActions.className = 'rdp-files-row-actions';
        const downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'cyber-button text-primary rdp-files-btn';
        downloadBtn.textContent = t('rdp.filesDownload');
        downloadBtn.addEventListener('click', () => callbacks.onDownload(item.path));
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'cyber-button text-primary rdp-files-btn';
        deleteBtn.textContent = t('rdp.filesDelete');
        deleteBtn.addEventListener('click', () => callbacks.onDelete(item.path));
        rowActions.append(downloadBtn, deleteBtn);

        row.append(meta, rowActions);
        list.append(row);
      }
      if (Array.isArray(snap.newRemote) && snap.newRemote.length > 0) {
        if (!element.open) {
          unreadRemote += snap.newRemote.length;
          updateBadge();
        }
        statusLine.textContent = t('rdp.filesReceived').replace('{name}', snap.newRemote[0].name);
      }
    },
    handleUploadResult(detail: unknown) {
      if (!detail || typeof detail !== 'object') return;
      const result = detail as { ok?: boolean; reason?: string; name?: string };
      const name = typeof result.name === 'string' ? result.name : '';
      if (result.ok) {
        statusLine.textContent = t('rdp.filesUploaded').replace('{name}', name);
      } else if (result.reason === 'too_large') {
        statusLine.textContent = t('rdp.filesTooLarge').replace('{name}', name).replace('{limit}', formatRdpFileSize(maxFileBytes));
      } else if (result.reason === 'quota_exceeded') {
        statusLine.textContent = t('rdp.filesQuotaExceeded').replace('{limit}', formatRdpFileSize(maxTotalBytes));
      } else {
        statusLine.textContent = t('rdp.filesUploadFailed').replace('{name}', name);
      }
    },
    handleDownloadReady(detail: unknown) {
      if (!detail || typeof detail !== 'object') return;
      const { name, bytes } = detail as { name?: unknown; bytes?: unknown };
      if (typeof name !== 'string' || !ArrayBuffer.isView(bytes)) return;
      const { buffer, byteOffset, byteLength } = bytes;
      const data = Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' ?
        new Uint8Array(buffer as ArrayBuffer, byteOffset, byteLength) :
        new Uint8Array(buffer, byteOffset, byteLength).slice();
      const blob = new Blob([data], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = sanitizeRdpFileName(name) ?? 'download';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    },
    reset() {
      generation++;
      element.open = false;
      totalBytes = 0;
      unreadRemote = 0;
      updateBadge();
      usage.textContent = `0 B / ${formatRdpFileSize(maxTotalBytes)}`;
      clearBtn.disabled = true;
      empty.hidden = false;
      list.replaceChildren();
      statusLine.textContent = '';
    },
  };
}
