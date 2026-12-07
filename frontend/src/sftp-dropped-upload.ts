import { MAX_SFTP_DROP_PATH_BYTES } from '../../src/sftp-drop-policy';

export const SFTP_DROP_LIMITS = {
  entries: 2000,
  depth: 32,
  pathBytes: 1024 * 1024,
  scanMs: 20_000,
} as const;

export type DropSource = FileSystemEntry;
export type DropUploadTask =
  | { kind: 'directory'; path: string }
  | { kind: 'file'; path: string; parent: string; file: File };

export class SFTPDropError extends Error {
  constructor(readonly code: 'limit' | 'invalid' | 'unreadable' | 'timeout') {
    super(code);
  }
}

/** Drag data is only available synchronously during the drop event. Keep entry handles, not the DataTransfer. */
export function captureSFTPDrop(data: DataTransfer): DropSource[] {
  const sources: DropSource[] = [];
  if (data.items.length > SFTP_DROP_LIMITS.entries || data.files.length > SFTP_DROP_LIMITS.entries) {
    throw new SFTPDropError('limit');
  }
  for (let index = 0; index < data.items.length; index++) {
    const item = data.items[index];
    if (item.kind !== 'file') continue;
    // A FileList alone can contain directory placeholders indistinguishable from regular files.
    const source = item.webkitGetAsEntry?.();
    if (!source) throw new SFTPDropError('unreadable');
    sources.push(source);
  }
  if (!sources.length && data.files.length) throw new SFTPDropError('unreadable');
  return sources;
}

function readEntry<T>(
  signal: AbortSignal,
  read: (ok: (value: T) => void, error: () => void) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    const fail = () => {
      signal.removeEventListener('abort', abort);
      reject(new SFTPDropError('unreadable'));
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      read((value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      }, fail);
    } catch {
      fail();
    }
  });
}

/** Build the whole bounded, parent-first plan before any remote writes. Never reads file contents. */
export async function planSFTPDrop(
  sources: readonly DropSource[], destination: string, cancelled: AbortSignal
): Promise<DropUploadTask[]> {
  const scan = new AbortController();
  const forwardAbort = () => scan.abort(cancelled.reason);
  if (cancelled.aborted) forwardAbort();
  cancelled.addEventListener('abort', forwardAbort, { once: true });
  const timer = setTimeout(() => scan.abort(new SFTPDropError('timeout')), SFTP_DROP_LIMITS.scanMs);
  const { signal } = scan;
  const result: DropUploadTask[] = [];
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  let pathBytes = 0;

  async function visit(source: DropSource, parent: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    if (seen.size >= SFTP_DROP_LIMITS.entries || depth > SFTP_DROP_LIMITS.depth) {
      throw new SFTPDropError('limit');
    }
    const name = source.name;
    if (!name || name === '.' || name === '..' || /[/\\\0\uD800-\uDFFF]/u.test(name)) {
      throw new SFTPDropError('invalid');
    }
    const path = `${parent === '/' ? '' : parent}/${name}`;
    if (path.length > MAX_SFTP_DROP_PATH_BYTES) throw new SFTPDropError('limit');
    const bytes = encoder.encode(path);
    pathBytes += bytes.length;
    if (bytes.length > MAX_SFTP_DROP_PATH_BYTES || pathBytes > SFTP_DROP_LIMITS.pathBytes) {
      throw new SFTPDropError('limit');
    }
    if (seen.has(path)) throw new SFTPDropError('invalid');
    seen.add(path);

    if (source.isDirectory && !source.isFile) {
      result.push({ kind: 'directory', path });
      const reader = (source as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const children = await readEntry<FileSystemEntry[]>(signal, (ok, fail) => reader.readEntries(ok, fail));
        signal.throwIfAborted();
        if (!children.length) break;
        if (children.length > SFTP_DROP_LIMITS.entries - seen.size) throw new SFTPDropError('limit');
        for (const child of children) await visit(child, path, depth + 1);
      }
      return;
    }

    const file = source.isFile && !source.isDirectory
      ? await readEntry<File>(signal, (ok, fail) => (source as FileSystemFileEntry).file(ok, fail))
      : null;
    signal.throwIfAborted();
    if (!file || file.name !== name) throw new SFTPDropError('unreadable');
    result.push({ kind: 'file', path, parent, file });
  }

  try {
    if (!destination.startsWith('/') || destination.includes('\0')) throw new SFTPDropError('invalid');
    if (sources.length > SFTP_DROP_LIMITS.entries) throw new SFTPDropError('limit');
    const root = destination.replace(/\/+$/, '') || '/';
    for (const source of sources) await visit(source, root, 1);
    return result;
  } finally {
    clearTimeout(timer);
    cancelled.removeEventListener('abort', forwardAbort);
  }
}
