import { describe, expect, it } from 'vitest';
import {
  buildArchiveFilename,
  DEFAULT_SFTP_ARCHIVE_FILENAME,
  getSFTPPathLeaf,
  getSFTPPathParent,
  isValidSFTPArchivePath,
  isValidSFTPChildName,
  MAX_SFTP_ARCHIVE_FILENAME_LENGTH,
  MAX_SFTP_ARCHIVE_PATH_BYTES,
  sanitizeArchiveFilename,
} from '../src/sftp-download-policy';
import { getSFTPUploadPolicy } from '../src/sftp-upload-policy';

describe('SFTP archive download policy helpers', () => {
  it('validates directory child names strictly', () => {
    expect(isValidSFTPChildName('readme.md')).toBe(true);
    expect(isValidSFTPChildName('日志-2026-12-07T12:00:00.txt')).toBe(true);
    expect(isValidSFTPChildName('.env')).toBe(true);

    expect(isValidSFTPChildName('')).toBe(false);
    expect(isValidSFTPChildName('.')).toBe(false);
    expect(isValidSFTPChildName('..')).toBe(false);
    expect(isValidSFTPChildName('a/b')).toBe(false);
    expect(isValidSFTPChildName('a\\b')).toBe(false);
    expect(isValidSFTPChildName('bad\0name')).toBe(false);
    expect(isValidSFTPChildName(null)).toBe(false);
  });

  it('validates absolute archive paths and rejects traversal or root', () => {
    expect(isValidSFTPArchivePath('/etc/nginx')).toBe(true);
    expect(isValidSFTPArchivePath('/home/dev/中文目录')).toBe(true);
    expect(isValidSFTPArchivePath('/file.txt')).toBe(true);

    expect(isValidSFTPArchivePath('/')).toBe(false);
    expect(isValidSFTPArchivePath('')).toBe(false);
    expect(isValidSFTPArchivePath('relative/path')).toBe(false);
    expect(isValidSFTPArchivePath('/etc/nginx/')).toBe(false);
    expect(isValidSFTPArchivePath('/etc/../passwd')).toBe(false);
    expect(isValidSFTPArchivePath('/etc/./nginx')).toBe(false);
    expect(isValidSFTPArchivePath('/etc//nginx')).toBe(false);
    expect(isValidSFTPArchivePath('/etc/bad\\name')).toBe(false);
    expect(isValidSFTPArchivePath('/etc/bad\0name')).toBe(false);

    const oversized = '/' + 'a'.repeat(MAX_SFTP_ARCHIVE_PATH_BYTES);
    expect(isValidSFTPArchivePath(oversized)).toBe(false);
  });

  it('extracts path leaf and parent cleanly', () => {
    expect(getSFTPPathLeaf('/etc/nginx/conf.d')).toBe('conf.d');
    expect(getSFTPPathLeaf('/file.txt')).toBe('file.txt');
    expect(getSFTPPathParent('/etc/nginx/conf.d')).toBe('/etc/nginx');
    expect(getSFTPPathParent('/file.txt')).toBe('/');
  });

  it('derives and sanitizes archive filenames safely', () => {
    expect(buildArchiveFilename('/home/dev/project', ['docs'])).toBe('docs.zip');
    expect(buildArchiveFilename('/home/dev/project', ['backup.zip'])).toBe('backup.zip');
    expect(buildArchiveFilename('/home/dev/project', ['docs', 'README.md'])).toBe('project.zip');
    expect(buildArchiveFilename('/', ['etc', 'var'])).toBe(DEFAULT_SFTP_ARCHIVE_FILENAME);
    expect(buildArchiveFilename('~', ['docs', 'a.txt'])).toBe(DEFAULT_SFTP_ARCHIVE_FILENAME);

    expect(sanitizeArchiveFilename('my:bad/name*?<>|')).toBe('my_bad_name_____.zip');
    expect(sanitizeArchiveFilename('...\x00\x1f...')).toBe(DEFAULT_SFTP_ARCHIVE_FILENAME);
    expect(sanitizeArchiveFilename(123)).toBe(DEFAULT_SFTP_ARCHIVE_FILENAME);

    const longName = sanitizeArchiveFilename('x'.repeat(300));
    expect(longName.endsWith('.zip')).toBe(true);
    expect(longName.length).toBeLessThanOrEqual(MAX_SFTP_ARCHIVE_FILENAME_LENGTH);
  });

  it.each([true, false])('keeps upload policy (tunnel=%s) bounded, chunk-aligned, ACK-safe and frozen', (isTunnel) => {
    const policy = getSFTPUploadPolicy(isTunnel);
    expect(policy.minWindowBytes).toBeLessThanOrEqual(policy.initialWindowBytes);
    expect(policy.initialWindowBytes).toBeLessThanOrEqual(policy.maxWindowBytes);
    expect(policy.progressAckBytes).toBeLessThanOrEqual(policy.minWindowBytes);
    expect(policy.maxInFlightWrites * policy.chunkSize).toBeLessThanOrEqual(policy.maxWindowBytes);
    for (const size of [
      policy.minWindowBytes,
      policy.initialWindowBytes,
      policy.maxWindowBytes,
      policy.windowStepBytes,
      policy.progressAckBytes,
    ]) {
      expect(size).toBeGreaterThan(0);
      expect(size % policy.chunkSize).toBe(0);
    }
    expect(Object.isFrozen(policy)).toBe(true);
  });
});
