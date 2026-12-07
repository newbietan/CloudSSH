// Shared wire limit for a destination prepared by a dropped folder batch.
export const MAX_SFTP_DROP_PATH_BYTES = 4096;

export function isSFTPDropDirectoryPath(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0') ||
      path.length > MAX_SFTP_DROP_PATH_BYTES ||
      new TextEncoder().encode(path).length > MAX_SFTP_DROP_PATH_BYTES) return false;
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  return !!leaf && leaf !== '.' && leaf !== '..';
}
