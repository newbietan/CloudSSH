import { copyTextToClipboard } from './clipboard';
import { t } from './i18n';

export const RDP_CLIPBOARD_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const RDP_CLIPBOARD_MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const RDP_CLIPBOARD_MAX_DIMENSION = 4096;
const STORAGE_KEY = 'cloudssh_rdp_clipboard_sync';
const utf8 = new TextEncoder();

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Object.prototype.toString.call(bytes.buffer) === '[object ArrayBuffer]'
    ? new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)
    : bytes.slice();
}

async function clipboardBytesKey(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? toArrayBufferView(bytes) : new Uint8Array(bytes);
  if (globalThis.crypto?.subtle) {
    try {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', view));
      let hex = `${view.byteLength}:`;
      for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
      return hex;
    } catch { /* fall through to lightweight fingerprint */ }
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < view.byteLength; i++) {
    h1 = Math.imul(h1 ^ view[i], 0x01000193);
    h2 = Math.imul(h2 ^ view[view.byteLength - 1 - i], 0x85ebca6b);
  }
  return `${view.byteLength}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

export interface RdpClipboardRemoteEvent {
  kind: 'text' | 'image';
  text?: string;
  bytes?: Uint8Array;
  isPng?: boolean;
}

export interface RdpClipboardSendPayload {
  text?: string;
  dib?: Uint8Array;
}

/** Wrap a Windows CF_DIB payload with a 14-byte BITMAPFILEHEADER so browsers can decode it as BMP. */
export function dibToBmpBytes(dib: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (dib.byteLength < 40 || dib.byteLength > RDP_CLIPBOARD_MAX_IMAGE_BYTES) return null;
  const view = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const headerSize = view.getUint32(0, true);
  if (headerSize < 40 || headerSize > dib.byteLength) return null;
  const width = view.getInt32(4, true);
  const height = Math.abs(view.getInt32(8, true));
  const planes = view.getUint16(12, true);
  const bitCount = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  const colorsUsed = view.getUint32(32, true);
  if (planes !== 1 || width <= 0 || height <= 0 || width > RDP_CLIPBOARD_MAX_DIMENSION || height > RDP_CLIPBOARD_MAX_DIMENSION) return null;
  if (![1, 4, 8, 16, 24, 32].includes(bitCount)) return null;
  let paletteBytes = 0;
  if (bitCount <= 8) {
    const count = colorsUsed > 0 ? Math.min(colorsUsed, 1 << bitCount) : (1 << bitCount);
    paletteBytes = count * 4;
  } else if (compression === 3 && headerSize === 40) {
    paletteBytes = 12; // BI_BITFIELDS channel bitfields immediately follow a 40-byte BITMAPINFOHEADER.
  }
  const pixelOffset = 14 + headerSize + paletteBytes;
  if (pixelOffset > 14 + dib.byteLength) return null;
  const bmp = new Uint8Array(14 + dib.byteLength);
  const out = new DataView(bmp.buffer);
  bmp[0] = 0x42; // 'B'
  bmp[1] = 0x4d; // 'M'
  out.setUint32(2, bmp.byteLength, true);
  out.setUint32(10, pixelOffset, true);
  bmp.set(dib, 14);
  return bmp;
}

/** Bound remote PNG dimensions before handing the image to a browser decoder. */
export function isRdpClipboardPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 33 || bytes.byteLength > RDP_CLIPBOARD_MAX_IMAGE_BYTES) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) return false;
  const width = header.getUint32(16), height = header.getUint32(20);
  return width > 0 && height > 0 && width <= RDP_CLIPBOARD_MAX_DIMENSION && height <= RDP_CLIPBOARD_MAX_DIMENSION;
}

/** Encode RGBA pixels into a standard bottom-up 32-bit BI_RGB CF_DIB accepted by Windows rdpclip. */
export function rgbaToDib(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  if (width > RDP_CLIPBOARD_MAX_DIMENSION || height > RDP_CLIPBOARD_MAX_DIMENSION) return null;
  const pixelBytes = width * height * 4;
  if (rgba.byteLength < pixelBytes || 40 + pixelBytes > RDP_CLIPBOARD_MAX_IMAGE_BYTES) return null;
  const dib = new Uint8Array(40 + pixelBytes);
  const view = new DataView(dib.buffer);
  view.setUint32(0, 40, true); // biSize
  view.setInt32(4, width, true); // biWidth
  view.setInt32(8, height, true); // biHeight (positive = bottom-up)
  view.setUint16(12, 1, true); // biPlanes
  view.setUint16(14, 32, true); // biBitCount
  view.setUint32(16, 0, true); // biCompression = BI_RGB
  view.setUint32(20, pixelBytes, true); // biSizeImage
  let dst = 40;
  for (let y = height - 1; y >= 0; y--) {
    let src = y * width * 4;
    for (let x = 0; x < width; x++) {
      dib[dst++] = rgba[src + 2]; // B
      dib[dst++] = rgba[src + 1]; // G
      dib[dst++] = rgba[src]; // R
      dib[dst++] = rgba[src + 3]; // A
      src += 4;
    }
  }
  return dib;
}

/** Decode uncompressed 24/32-bit BI_RGB CF_DIB directly as a portable fallback when BMP decode fails. */
function decodeUncompressedDib(dib: Uint8Array): ImageData | null {
  if (dib.byteLength < 40) return null;
  const view = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const headerSize = view.getUint32(0, true);
  const width = view.getInt32(4, true);
  const rawHeight = view.getInt32(8, true);
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bitCount = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  if (headerSize < 40 || compression !== 0 || (bitCount !== 24 && bitCount !== 32)) return null;
  if (width <= 0 || height <= 0 || width > RDP_CLIPBOARD_MAX_DIMENSION || height > RDP_CLIPBOARD_MAX_DIMENSION) return null;
  const stride = ((width * bitCount + 31) >>> 5) * 4;
  if (headerSize + stride * height > dib.byteLength) return null;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const bytesPerPixel = bitCount / 8;
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const rowStart = headerSize + srcRow * stride;
    let dst = y * width * 4;
    for (let x = 0; x < width; x++) {
      const p = rowStart + x * bytesPerPixel;
      rgba[dst++] = dib[p + 2];
      rgba[dst++] = dib[p + 1];
      rgba[dst++] = dib[p];
      rgba[dst++] = bytesPerPixel === 4 ? (dib[p + 3] || 255) : 255;
    }
  }
  return new ImageData(rgba, width, height);
}

export async function dibToPngBlob(dib: Uint8Array): Promise<Blob | null> {
  const bmp = dibToBmpBytes(dib);
  if (!bmp) return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  let rendered = false;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(new Blob([bmp], { type: 'image/bmp' }));
      try {
        if (bitmap.width > 0 && bitmap.height > 0 && bitmap.width <= RDP_CLIPBOARD_MAX_DIMENSION && bitmap.height <= RDP_CLIPBOARD_MAX_DIMENSION) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          ctx.drawImage(bitmap, 0, 0);
          rendered = true;
        }
      } finally { bitmap.close(); }
    } catch { /* fall back to direct BI_RGB decoder */ }
  }
  if (!rendered) {
    const image = decodeUncompressedDib(dib);
    if (!image) return null;
    canvas.width = image.width;
    canvas.height = image.height;
    ctx.putImageData(image, 0, 0);
  }
  return new Promise(resolve => canvas.toBlob(blob => resolve(blob), 'image/png'));
}

export async function blobToDib(blob: Blob): Promise<Uint8Array | null> {
  if (blob.size <= 0 || blob.size > RDP_CLIPBOARD_MAX_IMAGE_BYTES) return null;
  if (typeof createImageBitmap !== 'function') return null;
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); } catch { return null; }
  try {
    let width = bitmap.width;
    let height = bitmap.height;
    if (width <= 0 || height <= 0) return null;
    const maxPixels = Math.floor((RDP_CLIPBOARD_MAX_IMAGE_BYTES - 40) / 4);
    const dimScale = Math.min(1, RDP_CLIPBOARD_MAX_DIMENSION / width, RDP_CLIPBOARD_MAX_DIMENSION / height);
    width = Math.max(1, Math.floor(width * dimScale));
    height = Math.max(1, Math.floor(height * dimScale));
    if (width * height > maxPixels) {
      const areaScale = Math.sqrt(maxPixels / (width * height));
      width = Math.max(1, Math.floor(width * areaScale));
      height = Math.max(1, Math.floor(height * areaScale));
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height);
    return rgbaToDib(data.data, width, height);
  } finally {
    bitmap.close();
  }
}

export function readStoredClipboardSync(): boolean {
  try { return localStorage.getItem(STORAGE_KEY) !== 'false'; } catch { return true; }
}

function saveStoredClipboardSync(enabled: boolean): void {
  try { localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false'); } catch { /* optional */ }
}

export function createRdpClipboardControl(callbacks: {
  onSend: (payload: RdpClipboardSendPayload) => void;
  onToggle: (enabled: boolean) => void;
  onOpen: () => void;
  onDone: () => void;
}) {
  let enabled = readStoredClipboardSync();
  let lastText = '';
  let lastImageKey: string | null = null;
  let lastDibKey: string | null = null;
  let lastRemoteText: string | null = null;
  let lastRemoteImageKey: string | null = null;
  let lastRemoteBlob: Blob | null = null;
  let lastRemoteImageUrl: string | null = null;
  let syncing = false;
  let generation = 0;
  let remoteUpdate = 0;
  const isCurrent = (started: number) => enabled && generation === started;
  const invalidate = () => { generation++; syncing = false; };

  const element = document.createElement('details');
  element.className = 'rdp-tool rdp-clipboard';
  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.textContent = t('rdp.clipboard');
  const badge = document.createElement('span');
  badge.className = 'rdp-tool-badge';
  badge.hidden = true;
  badge.setAttribute('aria-hidden', 'true');
  summary.append(label, badge);

  const panel = document.createElement('div');
  panel.className = 'rdp-tool-panel rdp-clipboard-panel';

  const header = document.createElement('div');
  header.className = 'rdp-tool-panel-header';
  const title = document.createElement('p');
  title.className = 'rdp-tool-panel-title';
  title.textContent = t('rdp.clipboardTitle');

  const toggleLabel = document.createElement('label');
  toggleLabel.className = 'rdp-tool-toggle';
  const toggleInput = document.createElement('input');
  toggleInput.type = 'checkbox';
  toggleInput.checked = enabled;
  const toggleText = document.createElement('span');
  toggleText.textContent = t('rdp.clipboardAutoSync');
  toggleLabel.append(toggleInput, toggleText);
  header.append(title, toggleLabel);

  const syncBtn = document.createElement('button');
  syncBtn.type = 'button';
  syncBtn.className = 'cyber-button text-primary rdp-tool-action';
  syncBtn.textContent = t('rdp.clipboardSyncNow');

  const draft = document.createElement('textarea');
  draft.className = 'rdp-clipboard-input';
  draft.rows = 3;
  draft.placeholder = t('rdp.clipboardPlaceholder');
  draft.setAttribute('aria-label', t('rdp.clipboardPlaceholder'));

  const sendRow = document.createElement('div');
  sendRow.className = 'rdp-tool-actions';
  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'cyber-button text-primary rdp-tool-action';
  sendBtn.textContent = t('rdp.clipboardSend');
  sendRow.append(syncBtn, sendBtn);

  const statusLine = document.createElement('p');
  statusLine.className = 'rdp-tool-status';
  statusLine.setAttribute('role', 'status');

  const remoteSection = document.createElement('div');
  remoteSection.className = 'rdp-clipboard-remote';
  remoteSection.hidden = true;
  const remoteHeader = document.createElement('div');
  remoteHeader.className = 'rdp-tool-panel-header';
  const remoteLabel = document.createElement('span');
  remoteLabel.className = 'rdp-tool-muted';
  remoteLabel.textContent = t('rdp.clipboardRemoteLatest');
  const copyRemoteBtn = document.createElement('button');
  copyRemoteBtn.type = 'button';
  copyRemoteBtn.className = 'cyber-button text-primary rdp-tool-action';
  copyRemoteBtn.textContent = t('rdp.clipboardCopy');
  remoteHeader.append(remoteLabel, copyRemoteBtn);

  const remotePreview = document.createElement('pre');
  remotePreview.className = 'rdp-clipboard-preview';
  remotePreview.hidden = true;
  const remoteImage = document.createElement('img');
  remoteImage.className = 'rdp-clipboard-image';
  remoteImage.alt = t('rdp.clipboardImageAlt');
  remoteImage.hidden = true;
  remoteSection.append(remoteHeader, remotePreview, remoteImage);

  panel.append(header, draft, sendRow, statusLine, remoteSection);
  element.append(summary, panel);

  const setStatus = (text: string) => { statusLine.textContent = text; };
  const setBadge = (visible: boolean) => {
    badge.hidden = !visible;
    element.classList.toggle('has-pending', visible);
  };
  const revokeImage = () => {
    if (lastRemoteImageUrl) {
      URL.revokeObjectURL(lastRemoteImageUrl);
      lastRemoteImageUrl = null;
    }
    remoteImage.removeAttribute('src');
    remoteImage.hidden = true;
  };

  async function readBrowserClipboard(interactive: boolean): Promise<boolean> {
    if (!enabled || syncing || !navigator.clipboard) return false;
    const started = generation;
    syncing = true;
    try {
      if (!interactive) {
        const perm = await navigator.permissions?.query({ name: 'clipboard-read' as PermissionName });
        if (!isCurrent(started) || perm?.state !== 'granted') return false;
      }
      let text = '';
      let dib: Uint8Array | null = null;
      let imageKey: string | null = null;
      let dibKey: string | null = null;
      let sawImage = false;
      if (typeof navigator.clipboard.read === 'function') {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            if (!isCurrent(started)) return false;
            if (!text && item.types.includes('text/plain')) {
              const blob = await item.getType('text/plain');
              if (blob.size <= RDP_CLIPBOARD_MAX_TEXT_BYTES) text = await blob.text();
            }
            if (!sawImage && !dib) {
              const imageType = item.types.find(type => type === 'image/png' || type === 'image/jpeg' || type === 'image/webp');
              if (imageType) {
                sawImage = true;
                const blob = await item.getType(imageType);
                if (!isCurrent(started)) return false;
                if (blob.size > 0 && blob.size <= RDP_CLIPBOARD_MAX_IMAGE_BYTES) {
                  const raw = await blob.arrayBuffer();
                  if (!isCurrent(started)) return false;
                  imageKey = await clipboardBytesKey(raw);
                  if (!isCurrent(started)) return false;
                  if (interactive || imageKey !== lastImageKey) {
                    dib = await blobToDib(blob);
                    if (!isCurrent(started)) return false;
                    if (dib) {
                      dibKey = await clipboardBytesKey(dib);
                      if (!isCurrent(started)) return false;
                      if (!interactive && dibKey === lastDibKey) {
                        lastImageKey = imageKey;
                        dib = null;
                      }
                    }
                  }
                }
              }
            }
          }
        } catch {
          if (isCurrent(started) && typeof navigator.clipboard.readText === 'function') {
            text = await navigator.clipboard.readText();
          }
        }
      } else if (typeof navigator.clipboard.readText === 'function') {
        text = await navigator.clipboard.readText();
      }
      if (!isCurrent(started)) return false;
      if (text && utf8.encode(text).length > RDP_CLIPBOARD_MAX_TEXT_BYTES) {
        if (interactive) setStatus(t('rdp.clipboardTooLarge'));
        return false;
      }
      if (!text && !sawImage) {
        if (interactive) setStatus(t('rdp.clipboardEmpty'));
        lastText = '';
        lastImageKey = null;
        lastDibKey = null;
        return false;
      }
      if (!text) lastText = '';
      if (!sawImage) {
        lastImageKey = null;
        lastDibKey = null;
      }
      const sendText = interactive || text !== lastText ? text : '';
      const sendDib = dib;
      if (!interactive && !sendText && !sendDib) return false;
      if (!sendText && !sendDib) {
        if (interactive) setStatus(t('rdp.clipboardEmpty'));
        return false;
      }
      if (text) lastText = text;
      if (imageKey && dib) lastImageKey = imageKey;
      if (dibKey && dib) lastDibKey = dibKey;
      callbacks.onSend({ text: sendText || undefined, dib: sendDib ?? undefined });
      if (interactive) setStatus(t('rdp.clipboardSent'));
      return true;
    } catch {
      if (interactive && isCurrent(started)) setStatus(t('rdp.clipboardReadDenied'));
      return false;
    } finally {
      if (generation === started) syncing = false;
    }
  }

  toggleInput.addEventListener('change', () => {
    enabled = toggleInput.checked;
    invalidate();
    saveStoredClipboardSync(enabled);
    callbacks.onToggle(enabled);
    setStatus(enabled ? '' : t('rdp.clipboardPaused'));
  });

  syncBtn.addEventListener('click', () => {
    if (!enabled) { setStatus(t('rdp.clipboardPaused')); return; }
    void readBrowserClipboard(true);
  });

  sendBtn.addEventListener('click', () => {
    if (!enabled) { setStatus(t('rdp.clipboardPaused')); return; }
    const text = draft.value;
    if (!text) { setStatus(t('rdp.clipboardEmpty')); return; }
    if (utf8.encode(text).length > RDP_CLIPBOARD_MAX_TEXT_BYTES) {
      setStatus(t('rdp.clipboardTooLarge'));
      return;
    }
    lastText = text;
    callbacks.onSend({ text });
    draft.value = '';
    setStatus(t('rdp.clipboardSent'));
  });

  draft.addEventListener('paste', (event) => {
    if (!enabled) return;
    const files = event.clipboardData?.files;
    if (!files?.length) return;
    const imageFile = Array.from(files).find(file => file.type.startsWith('image/'));
    if (!imageFile) return;
    event.preventDefault();
    const started = generation;
    void (async () => {
      const dib = await blobToDib(imageFile).catch(() => null);
      if (!isCurrent(started)) return;
      if (!dib) { setStatus(t('rdp.clipboardTooLarge')); return; }
      callbacks.onSend({ dib });
      setStatus(t('rdp.clipboardImageSent'));
    })();
  });

  copyRemoteBtn.addEventListener('click', () => {
    const started = generation;
    const update = remoteUpdate;
    const stillCurrent = () => generation === started && remoteUpdate === update;
    void (async () => {
      if (lastRemoteBlob && typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': lastRemoteBlob })]);
          if (!stillCurrent()) return;
          setBadge(false);
          setStatus(t('rdp.clipboardCopied'));
          return;
        } catch { /* fall through */ }
      }
      if (!stillCurrent()) return;
      if (lastRemoteText !== null) {
        const ok = await copyTextToClipboard(lastRemoteText);
        if (!stillCurrent()) return;
        if (ok) {
          setBadge(false);
          setStatus(t('rdp.clipboardCopied'));
          return;
        }
      }
      setStatus(t('rdp.clipboardCopyFailed'));
    })();
  });

  element.addEventListener('toggle', () => {
    if (element.open) {
      callbacks.onOpen();
      setBadge(false);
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
    isEnabled: () => enabled,
    close() { element.open = false; },
    syncFromBrowser() { void readBrowserClipboard(false); },
    async handleRemote(detail: unknown) {
      if (!enabled || !detail || typeof detail !== 'object') return;
      const item = detail as RdpClipboardRemoteEvent;
      const started = generation;
      if (item.kind === 'text' && typeof item.text === 'string') {
        if (utf8.encode(item.text).length > RDP_CLIPBOARD_MAX_TEXT_BYTES) return;
        const update = ++remoteUpdate;
        revokeImage();
        lastRemoteBlob = null;
        lastRemoteImageKey = null;
        lastImageKey = null;
        lastDibKey = null;
        lastRemoteText = item.text;
        lastText = item.text;
        remoteSection.hidden = false;
        remotePreview.hidden = false;
        remotePreview.textContent = item.text.length > 500 ? `${item.text.slice(0, 500)}…` : item.text;
        try {
          if (document.hasFocus() && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(item.text);
            if (!isCurrent(started) || remoteUpdate !== update) return;
            setBadge(false);
            setStatus(t('rdp.clipboardSyncedFromRemote'));
            return;
          }
        } catch { /* browser requires explicit user gesture */ }
        if (!isCurrent(started) || remoteUpdate !== update) return;
        setBadge(!element.open);
        setStatus(t('rdp.clipboardClickToCopy'));
      } else if (item.kind === 'image' && ArrayBuffer.isView(item.bytes) && item.bytes.byteLength > 0) {
        const imageBytes = new Uint8Array(item.bytes.buffer, item.bytes.byteOffset, item.bytes.byteLength);
        if (imageBytes.byteLength > RDP_CLIPBOARD_MAX_IMAGE_BYTES || (item.isPng && !isRdpClipboardPng(imageBytes))) return;
        const update = ++remoteUpdate;
        const payloadKey = await clipboardBytesKey(imageBytes);
        if (!isCurrent(started) || remoteUpdate !== update) return;
        const remoteKey = `${item.isPng ? 'png' : 'dib'}:${payloadKey}`;
        if (remoteKey === lastRemoteImageKey) return;
        const blob = item.isPng
          ? new Blob([toArrayBufferView(imageBytes)], { type: 'image/png' })
          : await dibToPngBlob(imageBytes);
        if (!blob || !isCurrent(started) || remoteUpdate !== update) return;
        const pngKey = item.isPng ? payloadKey : await clipboardBytesKey(await blob.arrayBuffer());
        if (!isCurrent(started) || remoteUpdate !== update) return;
        revokeImage();
        lastRemoteText = null;
        lastRemoteImageKey = remoteKey;
        lastImageKey = pngKey;
        lastDibKey = item.isPng ? null : payloadKey;
        lastRemoteBlob = blob;
        lastRemoteImageUrl = URL.createObjectURL(blob);
        remoteSection.hidden = false;
        remotePreview.hidden = true;
        remoteImage.src = lastRemoteImageUrl;
        remoteImage.hidden = false;
        try {
          if (document.hasFocus() && typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            if (!isCurrent(started) || remoteUpdate !== update) return;
            setBadge(false);
            setStatus(t('rdp.clipboardSyncedFromRemote'));
            return;
          }
        } catch { /* browser requires explicit user gesture */ }
        if (!isCurrent(started) || remoteUpdate !== update) return;
        setBadge(!element.open);
        setStatus(t('rdp.clipboardClickToCopy'));
      }
    },
    reset() {
      invalidate();
      element.open = false;
      lastText = '';
      lastImageKey = null;
      lastDibKey = null;
      lastRemoteText = null;
      lastRemoteImageKey = null;
      lastRemoteBlob = null;
      revokeImage();
      remotePreview.textContent = '';
      remotePreview.hidden = true;
      remoteSection.hidden = true;
      draft.value = '';
      setStatus('');
      setBadge(false);
    },
  };
}
