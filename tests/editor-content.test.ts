import { describe, expect, it } from 'vitest';
import {
  BINARY_SNIFF_BYTES,
  containsNullByte,
  decodeEditorContent,
  detectEol,
  EDITOR_MAX_FILE_SIZE,
  encodeEditorContent,
  isEditorSizeAllowed,
} from '../frontend/src/editor-content';

const utf8 = (text: string) => new TextEncoder().encode(text);
const withBom = (bytes: Uint8Array) => {
  const out = new Uint8Array(bytes.length + 3);
  out.set([0xef, 0xbb, 0xbf], 0);
  out.set(bytes, 3);
  return out;
};

describe('editor-content', () => {
  it('sniffs NUL bytes only within BINARY_SNIFF_BYTES window', () => {
    expect(containsNullByte(utf8('hello 配置\nworld\r\n'))).toBe(false);
    expect(containsNullByte(new Uint8Array([0x61, 0x00, 0x62]))).toBe(true);
    const beyondWindow = new Uint8Array(BINARY_SNIFF_BYTES + 4).fill(0x61);
    beyondWindow[BINARY_SNIFF_BYTES + 2] = 0;
    expect(containsNullByte(beyondWindow)).toBe(false);
  });

  it('detects CRLF vs LF and normalizes isolated CR or empty text to LF', () => {
    expect(detectEol('a\r\nb\r\nc')).toBe('\r\n');
    expect(detectEol('a\nb\nc\r\n')).toBe('\n');
    expect(detectEol('a\rb\nc')).toBe('\n');
    expect(detectEol('')).toBe('\n');
  });

  it('decodes UTF-8, UTF-8 BOM, empty, and GB18030 read-only content, and rejects binary/invalid encoding', () => {
    expect(decodeEditorContent(utf8('# title\nserver {\n}\n'))).toEqual({
      ok: true,
      content: { encoding: 'utf-8', bom: false, eol: '\n', text: '# title\nserver {\n}\n' },
    });
    expect(decodeEditorContent(withBom(utf8('key=value')))).toEqual({
      ok: true,
      content: { encoding: 'utf-8', bom: true, eol: '\n', text: 'key=value' },
    });
    expect(decodeEditorContent(new Uint8Array(0))).toEqual({
      ok: true,
      content: { encoding: 'utf-8', bom: false, eol: '\n', text: '' },
    });
    // “配置” GBK bytes: C5 E4 D6 C3
    expect(decodeEditorContent(new Uint8Array([0xc5, 0xe4, 0xd6, 0xc3]))).toEqual({
      ok: true,
      content: { encoding: 'gb18030', bom: false, eol: '\n', text: '配置' },
    });
    expect(decodeEditorContent(new Uint8Array([0x61, 0x00, 0x62]))).toEqual({
      ok: false,
      reason: 'binary',
    });
    expect(decodeEditorContent(new Uint8Array([0xff, 0x41]))).toEqual({
      ok: false,
      reason: 'encoding',
    });
  });

  it('roundtrips LF and BOM+CRLF byte-for-byte and preserves EOL after edits', () => {
    for (const original of [utf8('# title\nlisten 80;\n'), withBom(utf8('[unit]\r\nAfter=net\r\n'))]) {
      const decoded = decodeEditorContent(original);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      const reencoded = encodeEditorContent(decoded.content.text, {
        bom: decoded.content.bom,
        eol: decoded.content.eol,
      });
      expect(reencoded).toEqual(original);
    }

    const edited = encodeEditorContent('a\nc\n', { bom: false, eol: '\r\n' });
    expect(new TextDecoder().decode(edited)).toBe('a\r\nc\r\n');
  });

  it('enforces 2MB editor file size limit', () => {
    expect(EDITOR_MAX_FILE_SIZE).toBe(2 * 1024 * 1024);
    expect(isEditorSizeAllowed(0)).toBe(true);
    expect(isEditorSizeAllowed(EDITOR_MAX_FILE_SIZE)).toBe(true);
    expect(isEditorSizeAllowed(EDITOR_MAX_FILE_SIZE + 1)).toBe(false);
    expect(isEditorSizeAllowed(-1)).toBe(false);
    expect(isEditorSizeAllowed(Number.NaN)).toBe(false);
    expect(isEditorSizeAllowed(Number.POSITIVE_INFINITY)).toBe(false);
  });
});
