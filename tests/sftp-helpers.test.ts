import { describe, expect, it } from 'vitest';
import { validateRemoteName } from '../frontend/src/sftp-dialogs';
import {
  escapeHtml,
  formatSize,
  parsePathBreadcrumbs,
  sortSFTPEntries,
  type SortableEntry,
} from '../frontend/src/sftp-helpers';
import { updateSelection } from '../frontend/src/sftp-selection';
import { UploadWaiter } from '../frontend/src/sftp-transfer';

describe('SFTP helpers, validation, selection & upload waiter', () => {
  it('parsePathBreadcrumbs normalizes root, nested, and unprefixed/trailing-slash paths', () => {
    expect(parsePathBreadcrumbs('/')).toEqual([{ name: '/', path: '/' }]);
    expect(parsePathBreadcrumbs('/var/log/nginx')).toEqual([
      { name: '/', path: '/' },
      { name: 'var', path: '/var' },
      { name: 'log', path: '/var/log' },
      { name: 'nginx', path: '/var/log/nginx' },
    ]);
    expect(parsePathBreadcrumbs('home/ubuntu/')).toEqual([
      { name: '/', path: '/' },
      { name: 'home', path: '/home' },
      { name: 'ubuntu', path: '/home/ubuntu' },
    ]);
  });

  it('sortSFTPEntries always places directories first across name, size, and mtime orders', () => {
    const entries: SortableEntry[] = [
      { name: 'zebra.txt', isDir: false, size: 500, modifiedTime: 1000 },
      { name: 'alpha.txt', isDir: false, size: 1500, modifiedTime: 3000 },
      { name: 'beta.txt', isDir: false, size: 200, modifiedTime: 2000 },
      { name: 'docs', isDir: true, size: 0, modifiedTime: 4000 },
      { name: 'bin', isDir: true, size: 0, modifiedTime: 500 },
    ];
    expect(sortSFTPEntries(entries, { field: 'name', direction: 'asc' }).map((e) => e.name)).toEqual([
      'bin', 'docs', 'alpha.txt', 'beta.txt', 'zebra.txt',
    ]);
    expect(sortSFTPEntries(entries, { field: 'name', direction: 'desc' }).map((e) => e.name)).toEqual([
      'docs', 'bin', 'zebra.txt', 'beta.txt', 'alpha.txt',
    ]);
    expect(sortSFTPEntries(entries, { field: 'size', direction: 'asc' }).map((e) => e.name)).toEqual([
      'bin', 'docs', 'beta.txt', 'zebra.txt', 'alpha.txt',
    ]);
    expect(sortSFTPEntries(entries, { field: 'size', direction: 'desc' }).map((e) => e.name)).toEqual([
      'bin', 'docs', 'alpha.txt', 'zebra.txt', 'beta.txt',
    ]);
    expect(sortSFTPEntries(entries, { field: 'mtime', direction: 'desc' }).map((e) => e.name)).toEqual([
      'docs', 'bin', 'alpha.txt', 'beta.txt', 'zebra.txt',
    ]);
    expect(sortSFTPEntries(entries, { field: 'mtime', direction: 'asc' }).map((e) => e.name)).toEqual([
      'bin', 'docs', 'zebra.txt', 'beta.txt', 'alpha.txt',
    ]);
  });

  it('formats sizes, escapes HTML, and validates remote filenames strictly', () => {
    expect(formatSize(500)).toBe('500 B');
    expect(formatSize(2048)).toBe('2.0 KB');
    expect(formatSize(10 * 1024 * 1024)).toBe('10.0 MB');
    expect(formatSize(2 * 1024 * 1024 * 1024)).toBe('2.0 GB');
    expect(escapeHtml('<script>alert("xss")&</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&amp;&lt;/script&gt;'
    );

    for (const ok of ['app.js', 'nginx-2025.conf', '中文文档.pdf', '.env']) {
      expect(validateRemoteName(ok)).toBeNull();
    }
    for (const bad of ['.', '..', 'foo/bar', '/etc', 'test\0bad']) {
      expect(validateRemoteName(bad)).not.toBeNull();
    }
  });

  it('updateSelection handles single click, additive Ctrl/Cmd toggle, and Shift range', () => {
    const plain = updateSelection(new Set([1, 2]), 4, 2, 10, { additive: false, range: false });
    expect([...plain.selected]).toEqual([4]);
    expect(plain.anchor).toBe(4);

    expect([...updateSelection(new Set([1, 2]), 2, 1, 10, { additive: true, range: false }).selected]).toEqual([1]);
    expect([...updateSelection(new Set([1]), 3, 1, 10, { additive: true, range: false }).selected]).toEqual([1, 3]);
    expect([...updateSelection(new Set([2]), 5, 2, 10, { additive: false, range: true }).selected]).toEqual([2, 3, 4, 5]);
  });

  it('UploadWaiter coordinates ready, conflict, queued progress, completion, and rejection', async () => {
    const waiter = new UploadWaiter();
    const ready = waiter.waitReady();
    waiter.resolveReady();
    expect(await ready).toEqual({ status: 'ready' });

    const conflict = waiter.waitReady();
    waiter.resolveConflict({ path: '/remote/app.js', existingSize: 1024 });
    expect(await conflict).toEqual({
      status: 'conflict',
      conflict: { path: '/remote/app.js', existingSize: 1024 },
    });

    waiter.resolveProgress(100);
    waiter.resolveProgress(200);
    expect(await waiter.waitProgress()).toBe(100);
    expect(await waiter.waitProgress()).toBe(200);
    const nextProgress = waiter.waitProgress();
    waiter.resolveProgress(300);
    expect(await nextProgress).toBe(300);

    const complete = waiter.waitComplete();
    waiter.resolveComplete();
    await expect(complete).resolves.toBeUndefined();

    const aborted = waiter.waitReady();
    waiter.reject('network aborted');
    await expect(aborted).rejects.toThrow('network aborted');
  });
});
