import { MAX_SFTP_ARCHIVE_BYTES } from '../sftp-download-policy';
import { formatFileSize } from '../ssh/sftp-types';

// Standard ZIP 2.0 (STORE, UTF-8 filenames, Bit 3 Data Descriptor for streaming files).
const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_END_OF_CENTRAL_DIR = 0x06054b50;

const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const ZIP_METHOD_STORE = 0;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;

const LOCAL_FILE_HEADER_FIXED_BYTES = 30;
const DATA_DESCRIPTOR_BYTES = 16;
const CENTRAL_DIR_HEADER_FIXED_BYTES = 46;
const EOCD_BYTES = 22;
const MAX_ZIP_UINT16 = 0xffff;
const MAX_ZIP_UINT32 = 0xffffffff;
const CENTRAL_DIR_FLUSH_THRESHOLD = 64 * 1024;

const utf8Encoder = new TextEncoder();

// Precomputed IEEE 802.3 CRC-32 lookup table (1 KiB).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, data: Uint8Array): number {
  let current = crc >>> 0;
  for (let i = 0; i < data.length; i++) {
    current = CRC32_TABLE[(current ^ data[i]) & 0xff] ^ (current >>> 8);
  }
  return current >>> 0;
}

export function crc32Finalize(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32(data: Uint8Array): number {
  return crc32Finalize(crc32Update(0xffffffff, data));
}

export function unixTimeToDosDateTime(mtimeSeconds?: number): { dosTime: number; dosDate: number } {
  const safeSeconds =
    typeof mtimeSeconds === 'number' && Number.isFinite(mtimeSeconds) && mtimeSeconds > 0
      ? mtimeSeconds
      : Math.floor(Date.now() / 1000);
  const date = new Date(safeSeconds * 1000);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + 1;
  let day = date.getUTCDate();
  let hours = date.getUTCHours();
  let minutes = date.getUTCMinutes();
  let seconds = date.getUTCSeconds();

  if (year < 1980) {
    year = 1980;
    month = 1;
    day = 1;
    hours = 0;
    minutes = 0;
    seconds = 0;
  } else if (year > 2107) {
    year = 2107;
    month = 12;
    day = 31;
    hours = 23;
    minutes = 59;
    seconds = 58;
  }

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (Math.floor(seconds / 2) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/** Mask Unix mode bits to remove setuid/setgid/sticky before writing ZIP external attributes. */
export function buildZipExternalAttributes(isDir: boolean, mode?: number): number {
  const defaultPerm = isDir ? 0o0755 : 0o0644;
  const maskedPerm =
    typeof mode === 'number' && Number.isFinite(mode) ? mode & 0o0777 : defaultPerm;
  const unixMode = (isDir ? 0o040000 : 0o100000) | maskedPerm;
  const dosAttr = isDir ? 0x10 : 0;
  return ((unixMode << 16) | dosAttr) >>> 0;
}

/** Strict Zip-Slip defense: ensure every ZIP entry path is strictly relative and normalized. */
export function normalizeZipEntryPath(path: string, isDir: boolean): string {
  if (!path || path.includes('\0') || path.includes('\\') || path.startsWith('/')) {
    throw new Error('Invalid ZIP entry path');
  }

  const normalized = isDir ? (path.endsWith('/') ? path : `${path}/`) : path;
  if (!isDir && normalized.endsWith('/')) {
    throw new Error('Invalid ZIP file entry path');
  }

  const trimmed = isDir ? normalized.slice(0, -1) : normalized;
  if (!trimmed || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error('Invalid ZIP entry path');
  }

  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error('Invalid ZIP entry path');
    }
  }
  return normalized;
}

export function estimateZipDirectoryBytes(zipPath: string): number {
  const normalized = normalizeZipEntryPath(zipPath, true);
  const nameLen = utf8Encoder.encode(normalized).length;
  return LOCAL_FILE_HEADER_FIXED_BYTES + nameLen + CENTRAL_DIR_HEADER_FIXED_BYTES + nameLen;
}

export function estimateZipFileBytes(zipPath: string, fileSize: number): number {
  const normalized = normalizeZipEntryPath(zipPath, false);
  const nameLen = utf8Encoder.encode(normalized).length;
  const safeSize = Math.max(0, Math.floor(fileSize));
  return (
    LOCAL_FILE_HEADER_FIXED_BYTES +
    nameLen +
    safeSize +
    DATA_DESCRIPTOR_BYTES +
    CENTRAL_DIR_HEADER_FIXED_BYTES +
    nameLen
  );
}

export function estimateZipArchiveSize(
  entries: ReadonlyArray<{ kind: 'dir'; zipPath: string } | { kind: 'file'; zipPath: string; size: number }>
): number {
  let total = EOCD_BYTES;
  for (const entry of entries) {
    total +=
      entry.kind === 'dir'
        ? estimateZipDirectoryBytes(entry.zipPath)
        : estimateZipFileBytes(entry.zipPath, entry.size);
  }
  return total;
}

export interface ZipEntryOptions {
  mtime?: number;
  mode?: number;
}

interface CentralDirectoryRecord {
  nameBytes: Uint8Array;
  flags: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  size: number;
  externalAttributes: number;
  localHeaderOffset: number;
}

interface ActiveFileEntry {
  nameBytes: Uint8Array;
  flags: number;
  dosTime: number;
  dosDate: number;
  externalAttributes: number;
  localHeaderOffset: number;
  crc: number;
  size: number;
}

export interface StreamingZipWriterOptions {
  emit: (chunk: Uint8Array) => void;
  maxArchiveBytes?: number;
}

/**
 * O(1) payload-memory streaming ZIP 2.0 writer (STORE + Bit 3 Data Descriptor + UTF-8).
 * Streams file payloads directly to `emit` without buffering file data, keeping only
 * compact Central Directory metadata in memory until `finish()`.
 */
export class StreamingZipWriter {
  private readonly emit: (chunk: Uint8Array) => void;
  private readonly maxArchiveBytes: number;
  private readonly records: CentralDirectoryRecord[] = [];
  private readonly seenNames = new Set<string>();
  private activeFile: ActiveFileEntry | null = null;
  private centralDirectoryBytes = 0;
  private bytesWritten = 0;
  private finished = false;

  constructor(options: StreamingZipWriterOptions) {
    this.emit = options.emit;
    const configuredMax = options.maxArchiveBytes ?? MAX_SFTP_ARCHIVE_BYTES;
    if (!Number.isFinite(configuredMax) || configuredMax < EOCD_BYTES || configuredMax > MAX_ZIP_UINT32) {
      throw new Error('Invalid maxArchiveBytes for ZIP writer');
    }
    this.maxArchiveBytes = Math.floor(configuredMax);
  }

  get entryCount(): number {
    return this.records.length;
  }

  get totalBytesWritten(): number {
    return this.bytesWritten;
  }

  addDirectory(zipPath: string, options: ZipEntryOptions = {}): void {
    this.assertReadyForNewEntry();
    const normalized = normalizeZipEntryPath(zipPath, true);
    const nameBytes = this.registerEntryName(normalized);
    const { dosTime, dosDate } = unixTimeToDosDateTime(options.mtime);
    const flags = ZIP_FLAG_UTF8;
    const externalAttributes = buildZipExternalAttributes(true, options.mode);

    const localHeaderBytes = LOCAL_FILE_HEADER_FIXED_BYTES + nameBytes.length;
    const centralHeaderBytes = CENTRAL_DIR_HEADER_FIXED_BYTES + nameBytes.length;
    this.assertCapacity(localHeaderBytes + centralHeaderBytes);

    const localHeaderOffset = this.bytesWritten;
    const header = buildLocalFileHeader(nameBytes, flags, dosTime, dosDate);
    this.emitChunk(header);

    this.records.push({
      nameBytes,
      flags,
      dosTime,
      dosDate,
      crc32: 0,
      size: 0,
      externalAttributes,
      localHeaderOffset,
    });
    this.centralDirectoryBytes += centralHeaderBytes;
  }

  beginFile(zipPath: string, options: ZipEntryOptions = {}): void {
    this.assertReadyForNewEntry();
    const normalized = normalizeZipEntryPath(zipPath, false);
    const nameBytes = this.registerEntryName(normalized);
    const { dosTime, dosDate } = unixTimeToDosDateTime(options.mtime);
    const flags = ZIP_FLAG_UTF8 | ZIP_FLAG_DATA_DESCRIPTOR;
    const externalAttributes = buildZipExternalAttributes(false, options.mode);

    const localHeaderBytes = LOCAL_FILE_HEADER_FIXED_BYTES + nameBytes.length;
    const centralHeaderBytes = CENTRAL_DIR_HEADER_FIXED_BYTES + nameBytes.length;
    this.assertCapacity(localHeaderBytes + DATA_DESCRIPTOR_BYTES + centralHeaderBytes);

    const localHeaderOffset = this.bytesWritten;
    const header = buildLocalFileHeader(nameBytes, flags, dosTime, dosDate);
    this.emitChunk(header);

    this.activeFile = {
      nameBytes,
      flags,
      dosTime,
      dosDate,
      externalAttributes,
      localHeaderOffset,
      crc: 0xffffffff,
      size: 0,
    };
  }

  writeFileChunk(chunk: Uint8Array): void {
    if (this.finished || !this.activeFile) {
      throw new Error('No active ZIP file entry');
    }
    if (chunk.length === 0) return;

    const centralHeaderBytes = CENTRAL_DIR_HEADER_FIXED_BYTES + this.activeFile.nameBytes.length;
    const nextFileSize = this.activeFile.size + chunk.length;
    if (nextFileSize > MAX_ZIP_UINT32) {
      throw new Error('ZIP entry exceeds 32-bit size limit');
    }
    this.assertCapacity(chunk.length + DATA_DESCRIPTOR_BYTES + centralHeaderBytes);

    this.activeFile.crc = crc32Update(this.activeFile.crc, chunk);
    this.activeFile.size = nextFileSize;
    this.emitChunk(chunk);
  }

  endFile(): void {
    if (this.finished || !this.activeFile) {
      throw new Error('No active ZIP file entry');
    }

    const entry = this.activeFile;
    const finalCrc = crc32Finalize(entry.crc);
    const centralHeaderBytes = CENTRAL_DIR_HEADER_FIXED_BYTES + entry.nameBytes.length;
    this.assertCapacity(DATA_DESCRIPTOR_BYTES + centralHeaderBytes);

    const descriptor = new Uint8Array(DATA_DESCRIPTOR_BYTES);
    const view = new DataView(descriptor.buffer);
    view.setUint32(0, SIG_DATA_DESCRIPTOR, true);
    view.setUint32(4, finalCrc, true);
    view.setUint32(8, entry.size >>> 0, true);
    view.setUint32(12, entry.size >>> 0, true);
    this.emitChunk(descriptor);

    this.records.push({
      nameBytes: entry.nameBytes,
      flags: entry.flags,
      dosTime: entry.dosTime,
      dosDate: entry.dosDate,
      crc32: finalCrc,
      size: entry.size,
      externalAttributes: entry.externalAttributes,
      localHeaderOffset: entry.localHeaderOffset,
    });
    this.centralDirectoryBytes += centralHeaderBytes;
    this.activeFile = null;
  }

  finish(): number {
    if (this.finished) {
      throw new Error('ZIP writer already finished');
    }
    if (this.activeFile) {
      throw new Error('Cannot finish ZIP while a file entry is still open');
    }
    if (this.records.length > MAX_ZIP_UINT16) {
      throw new Error('ZIP entry count exceeds 16-bit limit');
    }

    const centralDirOffset = this.bytesWritten;
    if (centralDirOffset > MAX_ZIP_UINT32) {
      throw new Error('ZIP central directory offset exceeds 32-bit limit');
    }

    this.assertCapacity(0);
    this.finished = true;

    let pendingChunks: Uint8Array[] = [];
    let pendingBytes = 0;

    const flushPending = (): void => {
      if (pendingBytes === 0) return;
      if (pendingChunks.length === 1) {
        this.emitChunk(pendingChunks[0]);
      } else {
        const merged = new Uint8Array(pendingBytes);
        let offset = 0;
        for (const chunk of pendingChunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        this.emitChunk(merged);
      }
      pendingChunks = [];
      pendingBytes = 0;
    };

    for (const record of this.records) {
      const header = buildCentralDirectoryHeader(record);
      pendingChunks.push(header);
      pendingBytes += header.length;
      if (pendingBytes >= CENTRAL_DIR_FLUSH_THRESHOLD) {
        flushPending();
      }
    }

    const eocd = new Uint8Array(EOCD_BYTES);
    const view = new DataView(eocd.buffer);
    view.setUint32(0, SIG_END_OF_CENTRAL_DIR, true);
    view.setUint16(4, 0, true); // disk number
    view.setUint16(6, 0, true); // central dir start disk
    view.setUint16(8, this.records.length, true);
    view.setUint16(10, this.records.length, true);
    view.setUint32(12, this.centralDirectoryBytes >>> 0, true);
    view.setUint32(16, centralDirOffset >>> 0, true);
    view.setUint16(20, 0, true); // comment length

    pendingChunks.push(eocd);
    pendingBytes += eocd.length;
    flushPending();

    return this.bytesWritten;
  }

  private assertReadyForNewEntry(): void {
    if (this.finished) throw new Error('ZIP writer already finished');
    if (this.activeFile) throw new Error('Finish current ZIP file entry before starting a new one');
    if (this.records.length >= MAX_ZIP_UINT16) throw new Error('ZIP entry count exceeds 16-bit limit');
  }

  private registerEntryName(normalizedPath: string): Uint8Array {
    if (this.seenNames.has(normalizedPath)) {
      throw new Error(`Duplicate ZIP entry path: ${normalizedPath}`);
    }
    const nameBytes = utf8Encoder.encode(normalizedPath);
    if (nameBytes.length > MAX_ZIP_UINT16) {
      throw new Error('ZIP entry path exceeds 65535 bytes');
    }
    this.seenNames.add(normalizedPath);
    return nameBytes;
  }

  private assertCapacity(additionalBytes: number): void {
    const projectedTotal = this.bytesWritten + additionalBytes + this.centralDirectoryBytes + EOCD_BYTES;
    if (projectedTotal > this.maxArchiveBytes) {
      throw new Error(`打包文件过大，最大支持 ${formatFileSize(this.maxArchiveBytes)}`);
    }
  }

  private emitChunk(chunk: Uint8Array): void {
    if (this.bytesWritten + chunk.length > this.maxArchiveBytes) {
      throw new Error(`打包文件过大，最大支持 ${formatFileSize(this.maxArchiveBytes)}`);
    }
    this.bytesWritten += chunk.length;
    this.emit(chunk);
  }
}

function buildLocalFileHeader(
  nameBytes: Uint8Array,
  flags: number,
  dosTime: number,
  dosDate: number
): Uint8Array {
  const header = new Uint8Array(LOCAL_FILE_HEADER_FIXED_BYTES + nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, SIG_LOCAL_FILE_HEADER, true);
  view.setUint16(4, ZIP_VERSION_NEEDED, true);
  view.setUint16(6, flags, true);
  view.setUint16(8, ZIP_METHOD_STORE, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, 0, true); // crc32 (0 for dir or Bit 3 Data Descriptor)
  view.setUint32(18, 0, true); // compressed size
  view.setUint32(22, 0, true); // uncompressed size
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true); // extra field length
  header.set(nameBytes, LOCAL_FILE_HEADER_FIXED_BYTES);
  return header;
}

function buildCentralDirectoryHeader(record: CentralDirectoryRecord): Uint8Array {
  const header = new Uint8Array(CENTRAL_DIR_HEADER_FIXED_BYTES + record.nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, SIG_CENTRAL_DIR_HEADER, true);
  view.setUint16(4, ZIP_VERSION_MADE_BY_UNIX, true);
  view.setUint16(6, ZIP_VERSION_NEEDED, true);
  view.setUint16(8, record.flags, true);
  view.setUint16(10, ZIP_METHOD_STORE, true);
  view.setUint16(12, record.dosTime, true);
  view.setUint16(14, record.dosDate, true);
  view.setUint32(16, record.crc32, true);
  view.setUint32(20, record.size >>> 0, true);
  view.setUint32(24, record.size >>> 0, true);
  view.setUint16(28, record.nameBytes.length, true);
  view.setUint16(30, 0, true); // extra length
  view.setUint16(32, 0, true); // comment length
  view.setUint16(34, 0, true); // disk number start
  view.setUint16(36, 0, true); // internal file attributes
  view.setUint32(38, record.externalAttributes, true);
  view.setUint32(42, record.localHeaderOffset >>> 0, true);
  header.set(record.nameBytes, CENTRAL_DIR_HEADER_FIXED_BYTES);
  return header;
}
