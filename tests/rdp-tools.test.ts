import { describe, expect, it } from 'vitest';
import { dibToBmpBytes, isRdpClipboardPng, rgbaToDib } from '../frontend/src/rdp-clipboard';
import { formatRdpFileSize, sanitizeRdpFileName } from '../frontend/src/rdp-files';
import { RDP_SHORTCUTS } from '../frontend/src/rdp-shortcuts';

describe('RDP clipboard DIB helpers', () => {
  it('encodes RGBA pixels into a valid bottom-up 32-bit BI_RGB DIB and wraps it as BMP', () => {
    // 2x2 image: top row red, green; bottom row blue, white.
    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 255, 255,
    ]);
    const dib = rgbaToDib(rgba, 2, 2);
    expect(dib).not.toBeNull();
    expect(dib!.byteLength).toBe(40 + 16);
    const view = new DataView(dib!.buffer);
    expect(view.getUint32(0, true)).toBe(40);
    expect(view.getInt32(4, true)).toBe(2);
    expect(view.getInt32(8, true)).toBe(2);
    expect(view.getUint16(14, true)).toBe(32);
    // Bottom-up row 0 starts with blue pixel (BGRA = 255, 0, 0, 255).
    expect(Array.from(dib!.subarray(40, 44))).toEqual([255, 0, 0, 255]);
    // Top row starts with red pixel (BGRA = 0, 0, 255, 255).
    expect(Array.from(dib!.subarray(48, 52))).toEqual([0, 0, 255, 255]);

    const bmp = dibToBmpBytes(dib!);
    expect(bmp).not.toBeNull();
    expect(bmp![0]).toBe(0x42);
    expect(bmp![1]).toBe(0x4d);
    const bmpView = new DataView(bmp!.buffer);
    expect(bmpView.getUint32(2, true)).toBe(14 + dib!.byteLength);
    expect(bmpView.getUint32(10, true)).toBe(54);
  });

  it('rejects malformed, oversized, or zero-dimension DIB payloads', () => {
    expect(rgbaToDib(new Uint8ClampedArray(4), 0, 1)).toBeNull();
    expect(rgbaToDib(new Uint8ClampedArray(4), 5000, 1)).toBeNull();
    expect(dibToBmpBytes(new Uint8Array(10))).toBeNull();
    const bad = new Uint8Array(40);
    new DataView(bad.buffer).setUint32(0, 40, true);
    expect(dibToBmpBytes(bad)).toBeNull();
  });

  it('checks a PNG IHDR and bounds both dimensions before preview', () => {
    const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFdoAAAAASUVORK5CYII=', 'base64'));
    expect(isRdpClipboardPng(png)).toBe(true);
    expect(isRdpClipboardPng(png.subarray(0, 24))).toBe(false);
    const header = new DataView(png.buffer);
    header.setUint32(20, 4096);
    expect(isRdpClipboardPng(png)).toBe(true);
    header.setUint32(20, 4097);
    expect(isRdpClipboardPng(png)).toBe(false);
    header.setUint32(20, 0);
    expect(isRdpClipboardPng(png)).toBe(false);
  });
});

describe('RDP file transfer helpers', () => {
  it('sanitizes filenames safely and strips traversal/illegal Windows characters', () => {
    expect(sanitizeRdpFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeRdpFileName('C:\\Users\\Alice\\report:final?.pdf')).toBe('report_final_.pdf');
    expect(sanitizeRdpFileName('  ...  ')).toBeNull();
    expect(sanitizeRdpFileName('')).toBeNull();
    const longName = `${'a'.repeat(220)}.tar.gz`;
    const safe = sanitizeRdpFileName(longName);
    expect(safe).not.toBeNull();
    expect(safe!.length).toBeLessThanOrEqual(180);
    expect(safe!.endsWith('.gz')).toBe(true);
  });

  it('formats file sizes cleanly', () => {
    expect(formatRdpFileSize(0)).toBe('0 B');
    expect(formatRdpFileSize(512)).toBe('512 B');
    expect(formatRdpFileSize(1536)).toBe('1.5 KiB');
    expect(formatRdpFileSize(128 * 1024 * 1024)).toBe('128 MiB');
  });
});

describe('RDP shortcut presets', () => {
  it('includes Ctrl+Alt+Del and common Windows reserved combinations', () => {
    const ids = RDP_SHORTCUTS.map(s => s.id);
    expect(ids).toEqual(expect.arrayContaining(['ctrl-alt-del', 'win', 'win-d', 'win-l', 'alt-tab', 'ctrl-shift-esc', 'prtsc']));
    for (const preset of RDP_SHORTCUTS) {
      expect(preset.keys.length).toBeGreaterThan(0);
      expect(preset.keys.length).toBeLessThanOrEqual(4);
    }
  });
});
