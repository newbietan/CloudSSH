import { describe, expect, it } from 'vitest';
import {
  buildZipExternalAttributes,
  crc32,
  estimateZipArchiveSize,
  normalizeZipEntryPath,
  StreamingZipWriter,
  unixTimeToDosDateTime,
} from '../../src/worker/sftp-zip';
import { concatChunks, parseZipArchive } from './fixtures/zip-reader';

describe('StreamingZipWriter', () => {
  it('computes IEEE 802.3 CRC-32 accurately', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
  });

  it('streams directories, UTF-8 names, 0-byte files, and multi-chunk binary files matching exact size estimate', () => {
    const encoder = new TextEncoder();
    const binaryPayload = new Uint8Array(4096);
    for (let i = 0; i < binaryPayload.length; i++) binaryPayload[i] = (i * 31) & 0xff;
    const textPayload = encoder.encode('你好，CloudSSH SFTP 打包下载！\n');

    const chunks: Uint8Array[] = [];
    const zip = new StreamingZipWriter({ emit: (chunk) => chunks.push(chunk) });

    zip.addDirectory('项目', { mtime: 1735689600, mode: 0o4755 });
    zip.addDirectory('项目/空目录/', { mtime: 1735689600, mode: 0o0750 });
    zip.beginFile('项目/说明.txt', { mtime: 1735689600, mode: 0o6644 });
    zip.writeFileChunk(textPayload.subarray(0, 10));
    zip.writeFileChunk(textPayload.subarray(10));
    zip.endFile();
    zip.beginFile('项目/empty.log', { mtime: 1735689600, mode: 0o0600 });
    zip.endFile();
    zip.beginFile('data.bin', { mtime: 1735689600, mode: 0o0644 });
    zip.writeFileChunk(binaryPayload.subarray(0, 1024));
    zip.writeFileChunk(binaryPayload.subarray(1024));
    zip.endFile();
    const totalWritten = zip.finish();

    const estimated = estimateZipArchiveSize([
      { kind: 'dir', zipPath: '项目/' },
      { kind: 'dir', zipPath: '项目/空目录/' },
      { kind: 'file', zipPath: '项目/说明.txt', size: textPayload.length },
      { kind: 'file', zipPath: '项目/empty.log', size: 0 },
      { kind: 'file', zipPath: 'data.bin', size: binaryPayload.length },
    ]);
    expect(totalWritten).toBe(estimated);

    const archive = concatChunks(chunks);
    expect(archive.length).toBe(totalWritten);

    const parsed = parseZipArchive(archive);
    expect(parsed.map((e) => e.name)).toEqual([
      '项目/',
      '项目/空目录/',
      '项目/说明.txt',
      '项目/empty.log',
      'data.bin',
    ]);

    // Directories use UTF-8 flag without Data Descriptor; setuid stripped from mode 0o4755 -> 0o0755.
    expect(parsed[0].flags).toBe(0x0800);
    expect(parsed[0].externalAttributes).toBe(buildZipExternalAttributes(true, 0o0755));
    expect((parsed[0].externalAttributes >>> 16) & 0o7000).toBe(0);

    // Files use UTF-8 + Bit 3 Data Descriptor; setuid/setgid stripped from 0o6644 -> 0o0644.
    expect(parsed[2].flags).toBe(0x0808);
    expect(parsed[2].externalAttributes).toBe(buildZipExternalAttributes(false, 0o0644));
    expect(new TextDecoder().decode(parsed[2].data)).toBe('你好，CloudSSH SFTP 打包下载！\n');

    expect(parsed[3].uncompressedSize).toBe(0);
    expect(parsed[3].data.length).toBe(0);

    expect(parsed[4].data).toEqual(binaryPayload);
  });

  it('rejects Zip-Slip paths, drive prefixes, and duplicate entry names', () => {
    expect(() => normalizeZipEntryPath('/etc/passwd', false)).toThrow();
    expect(() => normalizeZipEntryPath('../escape.txt', false)).toThrow();
    expect(() => normalizeZipEntryPath('dir/../escape.txt', false)).toThrow();
    expect(() => normalizeZipEntryPath('dir\\escape.txt', false)).toThrow();
    expect(() => normalizeZipEntryPath('C:evil.txt', false)).toThrow();
    expect(() => normalizeZipEntryPath('bad\0name', false)).toThrow();
    expect(() => normalizeZipEntryPath('dir/', false)).toThrow();

    const zip = new StreamingZipWriter({ emit: () => {} });
    zip.addDirectory('dup/');
    expect(() => zip.addDirectory('dup')).toThrow(/Duplicate/);
  });

  it('enforces maxArchiveBytes including Data Descriptor, Central Directory, and EOCD', () => {
    const payload = new Uint8Array(200);
    const exactSize = estimateZipArchiveSize([{ kind: 'file', zipPath: 'a.bin', size: payload.length }]);

    const okChunks: Uint8Array[] = [];
    const okZip = new StreamingZipWriter({
      emit: (c) => okChunks.push(c),
      maxArchiveBytes: exactSize,
    });
    okZip.beginFile('a.bin');
    okZip.writeFileChunk(payload);
    okZip.endFile();
    expect(okZip.finish()).toBe(exactSize);

    const overZip = new StreamingZipWriter({
      emit: () => {},
      maxArchiveBytes: exactSize - 1,
    });
    overZip.beginFile('a.bin');
    expect(() => overZip.writeFileChunk(payload)).toThrow(/打包文件过大/);
  });

  it('clamps DOS timestamps safely to 1980..2107', () => {
    const early = unixTimeToDosDateTime(1); // 1970 -> clamped to 1980-01-01
    expect(early.dosDate).toBe((0 << 9) | (1 << 5) | 1);
    expect(early.dosTime).toBe(0);

    const future = unixTimeToDosDateTime(9_999_999_999); // clamped to 2107-12-31
    expect(future.dosDate).toBe(((2107 - 1980) << 9) | (12 << 5) | 31);
  });
});
