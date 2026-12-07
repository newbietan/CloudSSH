import { expect } from 'vitest';
import { crc32 } from '../../../src/worker/sftp-zip';

export interface ParsedZipEntry {
  name: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttributes: number;
  data: Uint8Array;
}

/** Pure-TS ZIP reader for verifying generated archives byte-for-byte across all environments. */
export function parseZipArchive(archive: Uint8Array): ParsedZipEntry[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const decoder = new TextDecoder();

  let eocdOffset = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('EOCD signature not found');

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50);
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const entryCrc = view.getUint32(cursor + 16, true);
    const compSize = view.getUint32(cursor + 20, true);
    const uncompSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const lfhOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(archive.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    expect(view.getUint32(lfhOffset, true)).toBe(0x04034b50);
    const lfhFlags = view.getUint16(lfhOffset + 6, true);
    const lfhNameLen = view.getUint16(lfhOffset + 26, true);
    const lfhExtraLen = view.getUint16(lfhOffset + 28, true);
    expect(lfhFlags).toBe(flags);
    expect(decoder.decode(archive.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen))).toBe(name);

    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = archive.slice(dataStart, dataStart + compSize);
    expect(crc32(data)).toBe(entryCrc);

    if ((flags & 0x0008) !== 0) {
      const ddOffset = dataStart + compSize;
      expect(view.getUint32(ddOffset, true)).toBe(0x08074b50);
      expect(view.getUint32(ddOffset + 4, true)).toBe(entryCrc);
      expect(view.getUint32(ddOffset + 8, true)).toBe(compSize);
      expect(view.getUint32(ddOffset + 12, true)).toBe(uncompSize);
    }

    entries.push({
      name,
      flags,
      method,
      crc32: entryCrc,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      externalAttributes,
      data,
    });
  }

  expect(cursor).toBe(eocdOffset);
  return entries;
}

export function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
