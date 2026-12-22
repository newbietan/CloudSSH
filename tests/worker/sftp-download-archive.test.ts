import { describe, expect, it, vi } from 'vitest';
import { SSHChannel } from '../../src/ssh/channel';
import type { SSHConnectionConfig } from '../../src/types';
import {
  type SFTPFileAttributes,
  type SFTPFileEntry,
  SSH_FX_EOF,
  SSH_FX_NO_SUCH_FILE,
  SSH_FX_PERMISSION_DENIED,
  SSH_FXP_ATTRS,
  SSH_FXP_DATA,
  SSH_FXP_HANDLE,
  SSH_FXP_STATUS,
  SSH_S_IFDIR,
  SSH_S_IFLNK,
  SSH_S_IFREG,
} from '../../src/ssh/sftp-types';
import { SFTPHandler } from '../../src/worker/sftp-handler';
import { SSHSession } from '../../src/worker/ssh-session';
import { concatChunks, parseZipArchive } from './fixtures/zip-reader';

type MockNode =
  | {
      kind: 'dir';
      permissions?: number;
      mtime?: number;
      omitReaddirPerms?: boolean;
      openDirError?: number;
      children: Record<string, MockNode>;
    }
  | {
      kind: 'file';
      permissions?: number;
      mtime?: number;
      data: Uint8Array;
      reportedSize?: number;
      omitReaddirPerms?: boolean;
      openError?: number;
      failReadAfterBytes?: number;
    }
  | {
      kind: 'symlink';
      permissions?: number;
      mtime?: number;
      target: string;
    }
  | {
      kind: 'special';
      permissions: number; // FIFO 0o010644, socket 0o140755, etc.
      mtime?: number;
    };

function createMockArchiveHarness(tree: Record<string, MockNode>) {
  const sendJSON = vi.fn();
  const binaryChunks: Uint8Array[] = [];
  const openHandles = new Set<number>();
  const openedFiles: string[] = [];
  let nextHandleId = 1;

  const lookup = (remotePath: string, followLeaf = false, depth = 0): MockNode | null => {
    if (depth > 8) return null;
    const parts = remotePath.split('/').filter(Boolean);
    let current: MockNode | undefined = { kind: 'dir', children: tree };
    for (let i = 0; i < parts.length; i++) {
      if (!current || current.kind !== 'dir') return null;
      current = current.children[parts[i]];
      if (!current) return null;
      const isLast = i === parts.length - 1;
      if (current.kind === 'symlink' && (!isLast || followLeaf)) {
        const rest = parts.slice(i + 1).join('/');
        const nextPath = rest ? `${current.target.replace(/\/+$/, '')}/${rest}` : current.target;
        return lookup(nextPath, followLeaf, depth + 1);
      }
    }
    return current ?? null;
  };

  const resolveSymlink = (remotePath: string): MockNode | null => lookup(remotePath, true);

  const toAttrs = (node: MockNode): SFTPFileAttributes => {
    if (node.kind === 'dir') {
      return { permissions: node.permissions ?? (SSH_S_IFDIR | 0o755), mtime: node.mtime ?? 1735689600, size: 0 };
    }
    if (node.kind === 'file') {
      return {
        permissions: node.permissions ?? (SSH_S_IFREG | 0o644),
        mtime: node.mtime ?? 1735689600,
        size: node.reportedSize ?? node.data.length,
      };
    }
    if (node.kind === 'symlink') {
      return { permissions: node.permissions ?? (SSH_S_IFLNK | 0o777), mtime: node.mtime ?? 1735689600, size: 0 };
    }
    return { permissions: node.permissions, mtime: node.mtime ?? 1735689600, size: 0 };
  };

  const attrsMap = new Map<Uint8Array, SFTPFileAttributes>();
  const statusMap = new Map<Uint8Array, { code: number; message: string }>();
  const handleMap = new Map<number, { kind: 'dir'; path: string; node: Extract<MockNode, { kind: 'dir' }> } | { kind: 'file'; path: string; node: Extract<MockNode, { kind: 'file' }> }>();
  const dataMap = new Map<Uint8Array, Uint8Array>();

  const makeAttrsResp = (attrs: SFTPFileAttributes) => {
    const resp = new Uint8Array([SSH_FXP_ATTRS]);
    attrsMap.set(resp, attrs);
    return resp;
  };
  const makeStatusResp = (code: number, message: string) => {
    const resp = new Uint8Array([SSH_FXP_STATUS]);
    statusMap.set(resp, { code, message });
    return resp;
  };
  const makeHandleResp = (id: number) => new Uint8Array([SSH_FXP_HANDLE, id]);

  const handler = new SFTPHandler(
    1,
    new SSHChannel(),
    vi.fn(),
    sendJSON,
    (chunk) => binaryChunks.push(chunk.slice()),
    vi.fn()
  );

  const sftpMock = {
    lstat: vi.fn(async (path: string) => {
      const node = lookup(path);
      if (!node) return makeStatusResp(SSH_FX_NO_SUCH_FILE, 'No such file');
      return makeAttrsResp(toAttrs(node));
    }),
    stat: vi.fn(async (path: string) => {
      const node = resolveSymlink(path);
      if (!node) return makeStatusResp(SSH_FX_NO_SUCH_FILE, 'No such file');
      return makeAttrsResp(toAttrs(node));
    }),
    openDir: vi.fn(async (path: string) => {
      const node = resolveSymlink(path);
      if (!node) return makeStatusResp(SSH_FX_NO_SUCH_FILE, 'No such directory');
      if (node.kind !== 'dir') return makeStatusResp(SSH_FX_PERMISSION_DENIED, 'Not a directory');
      if (node.openDirError !== undefined) {
        return makeStatusResp(node.openDirError, 'Permission denied');
      }
      const id = nextHandleId++;
      openHandles.add(id);
      handleMap.set(id, { kind: 'dir', path, node });
      return makeHandleResp(id);
    }),
    listAllEntries: vi.fn(
      async (
        handle: Uint8Array,
        _maxEntries: number,
        options?: { beforeRequest?: () => void }
      ) => {
        options?.beforeRequest?.();
        const entry = handleMap.get(handle[0]);
        if (!entry || entry.kind !== 'dir') throw new Error('Invalid dir handle');
        const entries: SFTPFileEntry[] = [
          { filename: '.', longname: '.', attrs: { permissions: SSH_S_IFDIR | 0o755 } },
          { filename: '..', longname: '..', attrs: { permissions: SSH_S_IFDIR | 0o755 } },
        ];
        for (const [name, child] of Object.entries(entry.node.children)) {
          const attrs = toAttrs(child);
          if (
            (child.kind === 'dir' || child.kind === 'file') &&
            child.omitReaddirPerms
          ) {
            delete attrs.permissions;
          }
          entries.push({ filename: name, longname: name, attrs });
        }
        return { entries, isTruncated: false };
      }
    ),
    openFile: vi.fn(async (path: string) => {
      openedFiles.push(path);
      const node = resolveSymlink(path);
      if (!node) return makeStatusResp(SSH_FX_NO_SUCH_FILE, 'No such file');
      if (node.kind !== 'file') return makeStatusResp(SSH_FX_PERMISSION_DENIED, 'Not a regular file');
      if (node.openError !== undefined) {
        return makeStatusResp(node.openError, 'Permission denied');
      }
      const id = nextHandleId++;
      openHandles.add(id);
      handleMap.set(id, { kind: 'file', path, node });
      return makeHandleResp(id);
    }),
    readFile: vi.fn(async (handle: Uint8Array, offset: number, length: number) => {
      const entry = handleMap.get(handle[0]);
      if (!entry || entry.kind !== 'file') throw new Error('Invalid file handle');
      const { node } = entry;
      if (node.failReadAfterBytes !== undefined && offset >= node.failReadAfterBytes) {
        return makeStatusResp(4, 'I/O read error');
      }
      if (offset >= node.data.length) {
        return makeStatusResp(SSH_FX_EOF, 'EOF');
      }
      // Simulate real OpenSSH 32 KiB per-read packet cap.
      const chunk = node.data.subarray(offset, Math.min(node.data.length, offset + Math.min(length, 32 * 1024)));
      const resp = new Uint8Array([SSH_FXP_DATA]);
      dataMap.set(resp, chunk);
      return resp;
    }),
    closeHandle: vi.fn(async (handle: Uint8Array) => {
      openHandles.delete(handle[0]);
      handleMap.delete(handle[0]);
    }),
    parseAttrsResponse: (resp: Uint8Array) => attrsMap.get(resp) ?? {},
    parseStatusResponse: (resp: Uint8Array) => statusMap.get(resp) ?? { code: 4, message: 'Failure' },
    parseHandleResponse: (resp: Uint8Array) => resp.subarray(1),
    parseDataResponse: (resp: Uint8Array) => dataMap.get(resp) ?? new Uint8Array(0),
  };

  Object.assign(handler, { ready: true, sftp: sftpMock });

  return {
    handler,
    sftpMock,
    sendJSON,
    binaryChunks,
    openedFiles,
    openHandles,
  };
}

describe('SFTPHandler.downloadArchive', () => {
  it('archives mixed folder + nested empty subfolder + top-level file with exact contents', async () => {
    const encoder = new TextEncoder();
    const bigContent = new Uint8Array(150 * 1024);
    for (let i = 0; i < bigContent.length; i++) bigContent[i] = i & 0xff;

    const harness = createMockArchiveHarness({
      work: {
        kind: 'dir',
        children: {
          docs: {
            kind: 'dir',
            children: {
              '指南.md': { kind: 'file', data: encoder.encode('# 中文指南\n') },
              empty: { kind: 'dir', children: {} },
              nested: {
                kind: 'dir',
                omitReaddirPerms: true,
                children: {
                  'big.bin': { kind: 'file', data: bigContent, omitReaddirPerms: true },
                },
              },
            },
          },
          'README.md': { kind: 'file', data: encoder.encode('hello root file') },
        },
      },
    });

    await harness.handler.downloadArchive(['/work/docs', '/work/README.md'], 'work.zip');

    expect(harness.openHandles.size).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_download_scan', filename: 'work.zip' })
    );
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_download_start',
        filename: 'work.zip',
        isArchive: true,
        totalFiles: 3,
        totalDirs: 3,
        skippedCount: 0,
      })
    );
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_download_done',
        filename: 'work.zip',
        isArchive: true,
        totalFiles: 3,
        totalDirs: 3,
        skippedCount: 0,
      })
    );

    const entries = parseZipArchive(concatChunks(harness.binaryChunks));
    expect(entries.map((e) => e.name)).toEqual([
      'docs/',
      'docs/empty/',
      'docs/nested/',
      'docs/nested/big.bin',
      'docs/指南.md',
      'README.md',
    ]);
    expect(new TextDecoder().decode(entries[4].data)).toBe('# 中文指南\n');
    expect(entries[3].data).toEqual(bigContent);
    expect(new TextDecoder().decode(entries[5].data)).toBe('hello root file');
  });

  it('archives a single empty folder cleanly', async () => {
    const harness = createMockArchiveHarness({
      empty_dir: { kind: 'dir', children: {} },
    });

    await harness.handler.downloadArchive(['/empty_dir']);

    expect(harness.openHandles.size).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_download_done',
        filename: 'empty_dir.zip',
        isArchive: true,
        totalFiles: 0,
        totalDirs: 1,
        skippedCount: 0,
      })
    );
    const entries = parseZipArchive(concatChunks(harness.binaryChunks));
    expect(entries.map((e) => e.name)).toEqual(['empty_dir/']);
  });

  it('dereferences depth-0 symlink once, skips nested symlink cycles and special files (FIFO/socket)', async () => {
    const encoder = new TextEncoder();
    const harness = createMockArchiveHarness({
      real_logs: {
        kind: 'dir',
        children: {
          'app.log': { kind: 'file', data: encoder.encode('ok') },
          loop_link: { kind: 'symlink', target: '/real_logs' },
          pipe: { kind: 'special', permissions: 0o010644 }, // FIFO
          sock: { kind: 'special', permissions: 0o140755 }, // Socket
          unreadable_sub: { kind: 'dir', openDirError: SSH_FX_PERMISSION_DENIED, children: {} },
        },
      },
      logs_link: { kind: 'symlink', target: '/real_logs' },
    });

    await harness.handler.downloadArchive(['/logs_link'], 'logs_link.zip');

    expect(harness.openHandles.size).toBe(0);
    expect(harness.openedFiles).toEqual(['/logs_link/app.log']);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_download_done',
        filename: 'logs_link.zip',
        totalFiles: 1,
        totalDirs: 1,
        skippedCount: 4, // loop_link + pipe + sock + unreadable_sub
      })
    );
    const entries = parseZipArchive(concatChunks(harness.binaryChunks));
    expect(entries.map((e) => e.name)).toEqual(['logs_link/', 'logs_link/app.log']);
  });

  it('skips files that become unreadable before openFile while keeping archive valid', async () => {
    const encoder = new TextEncoder();
    const harness = createMockArchiveHarness({
      dir: {
        kind: 'dir',
        children: {
          'good.txt': { kind: 'file', data: encoder.encode('good') },
          'secret.key': {
            kind: 'file',
            data: encoder.encode('secret'),
            openError: SSH_FX_PERMISSION_DENIED,
          },
        },
      },
    });

    await harness.handler.downloadArchive(['/dir']);

    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_download_done',
        totalFiles: 1,
        skippedCount: 1,
      })
    );
    const entries = parseZipArchive(concatChunks(harness.binaryChunks));
    expect(entries.map((e) => e.name)).toEqual(['dir/', 'dir/good.txt']);
  });

  it('aborts with sftp_error and closes handle if a read fails mid-file (never emits done)', async () => {
    const harness = createMockArchiveHarness({
      dir: {
        kind: 'dir',
        children: {
          'broken.bin': {
            kind: 'file',
            data: new Uint8Array(96 * 1024),
            failReadAfterBytes: 32 * 1024,
          },
        },
      },
    });

    await harness.handler.downloadArchive(['/dir']);

    expect(harness.openHandles.size).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_error', operation: 'download' })
    );
    expect(harness.sendJSON).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_download_done' })
    );
  });

  it('handles shrunk files and unknown-size (0-stat) files accurately', async () => {
    const encoder = new TextEncoder();
    const harness = createMockArchiveHarness({
      dir: {
        kind: 'dir',
        children: {
          'shrunk.txt': {
            kind: 'file',
            data: encoder.encode('short'),
            reportedSize: 200_000,
          },
          'proc_out.txt': {
            kind: 'file',
            data: encoder.encode('streamed from proc'),
            reportedSize: 0,
          },
        },
      },
    });

    await harness.handler.downloadArchive(['/dir']);

    const entries = parseZipArchive(concatChunks(harness.binaryChunks));
    const byName = Object.fromEntries(entries.map((e) => [e.name, new TextDecoder().decode(e.data)]));
    expect(byName['dir/shrunk.txt']).toBe('short');
    expect(byName['dir/proc_out.txt']).toBe('streamed from proc');
  });

  it('rejects Zip-Slip directory entries returned by a malicious server', async () => {
    const harness = createMockArchiveHarness({
      dir: {
        kind: 'dir',
        children: {
          '../evil.txt': { kind: 'file', data: new Uint8Array([1, 2, 3]) },
        },
      },
    });

    await harness.handler.downloadArchive(['/dir']);

    expect(harness.binaryChunks.length).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_error',
        operation: 'download',
        message: expect.stringContaining('Invalid SFTP directory entry name'),
      })
    );
  });

  it('fails fast before streaming when size, entry count, or depth budgets are exceeded', async () => {
    const harness = createMockArchiveHarness({
      big: {
        kind: 'dir',
        children: {
          'a.bin': { kind: 'file', data: new Uint8Array(600) },
          'b.bin': { kind: 'file', data: new Uint8Array(600) },
        },
      },
      deep: {
        kind: 'dir',
        children: {
          l2: {
            kind: 'dir',
            children: {
              l3: { kind: 'dir', children: {} },
            },
          },
        },
      },
    });

    // Size limit exceeded during Phase 1 scan -> 0 binary chunks sent.
    await harness.handler.downloadArchive(['/big'], undefined, { maxTotalBytes: 1000 });
    expect(harness.binaryChunks.length).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_error', operation: 'download' })
    );

    harness.sendJSON.mockClear();
    // Entry limit exceeded -> 0 binary chunks sent.
    await harness.handler.downloadArchive(['/big'], undefined, { maxEntries: 2 });
    expect(harness.binaryChunks.length).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_error', operation: 'download' })
    );

    harness.sendJSON.mockClear();
    // Depth limit exceeded -> 0 binary chunks sent.
    await harness.handler.downloadArchive(['/deep'], undefined, { maxDepth: 2 });
    expect(harness.binaryChunks.length).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_error', operation: 'download' })
    );
  });

  it('rejects invalid paths and duplicate top-level basenames', async () => {
    const harness = createMockArchiveHarness({
      a: { kind: 'dir', children: { dup: { kind: 'file', data: new Uint8Array([1]) } } },
      b: { kind: 'dir', children: { dup: { kind: 'file', data: new Uint8Array([2]) } } },
    });

    await harness.handler.downloadArchive(['/']);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_error', operation: 'download' })
    );

    harness.sendJSON.mockClear();
    await harness.handler.downloadArchive(['/a/dup', '/b/dup']);
    expect(harness.sendJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sftp_error',
        operation: 'download',
        message: expect.stringContaining('重名'),
      })
    );
  });

  it('cancels cleanly during streaming and closes open SFTP handles', async () => {
    const harness = createMockArchiveHarness({
      dir: {
        kind: 'dir',
        children: {
          'large.bin': { kind: 'file', data: new Uint8Array(256 * 1024) },
        },
      },
    });

    const origReadFile = harness.sftpMock.readFile;
    let reads = 0;
    harness.sftpMock.readFile = vi.fn(async (handle, offset, length) => {
      reads++;
      if (reads === 2) harness.handler.cancelDownload();
      return origReadFile(handle, offset, length);
    });

    await harness.handler.downloadArchive(['/dir']);

    expect(harness.openHandles.size).toBe(0);
    expect(harness.sendJSON).toHaveBeenCalledWith({ type: 'sftp_download_cancelled' });
    expect(harness.sendJSON).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sftp_download_done' })
    );
  });

  it('routes sftp_download_archive through SSHSession with share-policy check and bounded audit', async () => {
    const sftpSent: string[] = [];
    const ws = { readyState: 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    const sftpWs = {
      readyState: 1,
      send: vi.fn((payload: string) => sftpSent.push(payload)),
      close: vi.fn(),
    } as unknown as WebSocket;
    const config: SSHConnectionConfig = {
      host: 'ssh.example.com',
      port: 22,
      username: 'alice',
      password: 'secret',
      authMethod: 'password',
      sessionPolicy: {
        source: 'share',
        shareId: 'share-1',
        shareRef: 'ref-1',
        allowAgent: false,
        allowSftp: true,
        allowMetadataMutation: false,
        allowHostKeyMutation: false,
        allowReconnect: false,
        sessionExpiresAt: Date.now() + 60_000,
      },
    };
    const session = new SSHSession(ws, { close: vi.fn() }, config);
    const writeShareAudit = vi.fn(async () => true);
    const downloadArchive = vi.fn(async () => {});
    Object.assign(session, {
      state: 'ready',
      sftpWs,
      sftpHandler: { downloadArchive },
      writeShareAudit,
    });

    await (session as any).handleSFTPMessage({
      type: 'sftp_download_archive',
      paths: ['/work/docs', '/work/README.md'],
      filename: 'work.zip',
    });

    expect(writeShareAudit).toHaveBeenCalledWith(
      'sftp.request',
      expect.objectContaining({
        operation: 'download',
        archive: true,
        filename: 'work.zip',
        pathCount: 2,
        path: '/work/docs',
        paths: ['/work/docs', '/work/README.md'],
      })
    );
    expect(downloadArchive).toHaveBeenCalledWith(['/work/docs', '/work/README.md'], 'work.zip');

    // Disallowed share policy rejects sftp_download_archive as operation='download'.
    config.sessionPolicy!.allowSftp = false;
    await (session as any).handleSFTPMessage({
      type: 'sftp_download_archive',
      paths: ['/work/docs'],
      filename: 'docs.zip',
    });
    expect(sftpSent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({ type: 'sftp_error', operation: 'download' })
    );
  });
});

describe('SFTP single-file download actual byte limits', () => {
  const MAX_BYTES = 500 * 1024 * 1024;
  const CHUNK_BYTES = 128 * 1024;

  function createDownload(size: number, readBlock: (offset: number, length: number) => Uint8Array) {
    let sentBytes = 0;
    const sendJSON = vi.fn();
    const closeHandle = vi.fn(async () => {});
    const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON,
      (data) => { sentBytes += data.length; }, vi.fn());
    Object.assign(handler, {
      ready: true,
      sftp: {
        stat: vi.fn(async () => new Uint8Array([SSH_FXP_ATTRS])),
        parseAttrsResponse: () => ({ size }),
        openFile: vi.fn(async () => new Uint8Array([SSH_FXP_HANDLE])),
        parseHandleResponse: () => new Uint8Array([1]),
        closeHandle,
      },
      readBlock: vi.fn(async (_handle: Uint8Array, offset: number, length: number) => readBlock(offset, length)),
    });
    return { handler, sendJSON, closeHandle, sentBytes: () => sentBytes };
  }

  it('stops an unknown-size stream at the 500MiB limit and closes the handle', async () => {
    const chunk = new Uint8Array(CHUNK_BYTES);
    const test = createDownload(0, (offset, length) =>
      offset <= MAX_BYTES ? chunk.subarray(0, length) : new Uint8Array());
    await test.handler.downloadFile('/proc/large-output');
    expect(test.sentBytes()).toBeLessThanOrEqual(MAX_BYTES);
    expect(test.sendJSON).toHaveBeenCalledWith(expect.objectContaining({
      type: 'sftp_error', operation: 'download', message: expect.stringContaining('500'),
    }));
    expect(test.sendJSON).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_download_done' }));
    expect(test.closeHandle).toHaveBeenCalledOnce();
  });

  it('allows exactly 500MiB when the unknown-size stream reaches EOF', async () => {
    const chunk = new Uint8Array(CHUNK_BYTES);
    const test = createDownload(0, (offset, length) => offset < MAX_BYTES
      ? chunk.subarray(0, Math.min(length, MAX_BYTES - offset)) : new Uint8Array());
    await test.handler.downloadFile('/proc/finite-output');
    expect(test.sentBytes()).toBe(MAX_BYTES);
    expect(test.sendJSON).toHaveBeenCalledWith(expect.objectContaining({
      type: 'sftp_download_done', size: MAX_BYTES,
    }));
    expect(test.closeHandle).toHaveBeenCalledOnce();
  });

  it.each([0, 17])('keeps ordinary empty and known-size downloads working (%s bytes)', async (size) => {
    const bytes = new Uint8Array(size);
    const test = createDownload(size, (offset, length) => bytes.subarray(offset, offset + length));
    await test.handler.downloadFile('/home/user/file');
    expect(test.sentBytes()).toBe(size);
    expect(test.sendJSON).toHaveBeenCalledWith(expect.objectContaining({
      type: 'sftp_download_done', size,
    }));
    expect(test.closeHandle).toHaveBeenCalledOnce();
  });
});
