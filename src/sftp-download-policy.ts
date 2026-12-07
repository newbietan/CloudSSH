// Shared limits, path validation, and archive naming helpers for SFTP folder/mixed downloads.

export const MAX_SFTP_ARCHIVE_BYTES = 500 * 1024 * 1024; // 500 MiB (aligned with MAX_SFTP_FILE_SIZE)
export const MAX_SFTP_ARCHIVE_PATH_BYTES = 4096;
export const MAX_SFTP_ARCHIVE_TOP_LEVEL_PATHS = 500;
export const MAX_SFTP_ARCHIVE_FILENAME_LENGTH = 180;
export const DEFAULT_SFTP_ARCHIVE_FILENAME = 'sftp-download.zip';

export const SFTP_ARCHIVE_POLICY = {
  maxTotalBytes: MAX_SFTP_ARCHIVE_BYTES,
  maxEntries: 5_000,
  maxEntryBytes: 16 * 1024 * 1024,
  maxRequests: 50_000,
  maxDepth: 32,
  maxTopLevelPaths: MAX_SFTP_ARCHIVE_TOP_LEVEL_PATHS,
  timeoutMs: 5 * 60_000,
} as const;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** Validate a single directory child name (prevents traversal, separators, and NUL injection). */
export function isValidSFTPChildName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\\0]/.test(name)
  );
}

/** Validate an absolute remote path submitted for archive download. */
export function isValidSFTPArchivePath(path: unknown): path is string {
  if (
    typeof path !== 'string' ||
    path.length <= 1 ||
    !path.startsWith('/') ||
    path.endsWith('/') ||
    path.includes('\0') ||
    path.length > MAX_SFTP_ARCHIVE_PATH_BYTES ||
    utf8ByteLength(path) > MAX_SFTP_ARCHIVE_PATH_BYTES
  ) {
    return false;
  }

  const segments = path.slice(1).split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
  }

  const leaf = segments[segments.length - 1];
  return isValidSFTPChildName(leaf);
}

export function getSFTPPathLeaf(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const slashIndex = trimmed.lastIndexOf('/');
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

export function getSFTPPathParent(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const slashIndex = trimmed.lastIndexOf('/');
  if (slashIndex <= 0) return '/';
  return trimmed.slice(0, slashIndex);
}

function sanitizeFilenameBase(raw: string): string {
  // Strip control characters and cross-platform forbidden filename characters.
  // eslint-disable-next-line no-control-regex
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

/** Normalize a client-supplied or derived archive filename into a safe `.zip` filename. */
export function sanitizeArchiveFilename(
  raw: unknown,
  fallback = DEFAULT_SFTP_ARCHIVE_FILENAME
): string {
  const safeFallback = fallback.toLowerCase().endsWith('.zip')
    ? fallback
    : DEFAULT_SFTP_ARCHIVE_FILENAME;
  if (typeof raw !== 'string') return safeFallback;

  const withoutZipSuffix = raw.toLowerCase().endsWith('.zip') ? raw.slice(0, -4) : raw;
  const cleaned = sanitizeFilenameBase(withoutZipSuffix);
  if (!cleaned) return safeFallback;

  const maxBaseLength = Math.max(1, MAX_SFTP_ARCHIVE_FILENAME_LENGTH - 4);
  const truncated = cleaned.slice(0, maxBaseLength).replace(/\.+$/, '').trim();
  if (!truncated) return safeFallback;
  return `${truncated}.zip`;
}

/**
 * Derive a user-friendly archive filename from the current directory and selected entry names:
 * - Single selected item: `<itemName>.zip`
 * - Multiple selected items inside `/path/to/dir`: `<dir>.zip`
 * - Multiple selected items inside `/` or `~`: `sftp-download.zip`
 */
export function buildArchiveFilename(currentPath: string, itemNames: readonly string[]): string {
  if (itemNames.length === 1) {
    return sanitizeArchiveFilename(itemNames[0], DEFAULT_SFTP_ARCHIVE_FILENAME);
  }
  const normalizedPath = currentPath.replace(/\/+$/, '');
  if (!normalizedPath || normalizedPath === '/' || normalizedPath === '~') {
    return DEFAULT_SFTP_ARCHIVE_FILENAME;
  }
  const dirName = getSFTPPathLeaf(normalizedPath);
  if (!dirName || dirName === '~' || dirName === '.' || dirName === '..') {
    return DEFAULT_SFTP_ARCHIVE_FILENAME;
  }
  return sanitizeArchiveFilename(dirName, DEFAULT_SFTP_ARCHIVE_FILENAME);
}
