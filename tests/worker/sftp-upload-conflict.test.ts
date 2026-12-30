import { describe, expect, it, vi } from 'vitest';
import { getSFTPUploadPolicy } from '../../src/sftp-upload-policy';
import { SSHChannel } from '../../src/ssh/channel';
import {
  SSH_FX_FAILURE,
  SSH_FX_NO_SUCH_FILE,
  SSH_FX_OK,
  SSH_FX_PERMISSION_DENIED,
  SSH_FXF_CREAT,
  SSH_FXF_EXCL,
  SSH_FXF_TRUNC,
  SSH_FXF_WRITE,
  SSH_FXP_ATTRS,
  SSH_FXP_HANDLE,
  SSH_FXP_STATUS,
  SSH_S_IFLNK,
  SSH_S_IFREG,
} from '../../src/ssh/sftp-types';
import { SFTPHandler } from '../../src/worker/sftp-handler';

function createHandler(sftpOverrides: Record<string, unknown>, isTunnel = false) {
  const sendJSON = vi.fn();
  const handler = new SFTPHandler(
    1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn(), false, undefined, isTunnel
  );
  const sftp = {
    stat: vi.fn(),
    parseAttrsResponse: vi.fn(),
    parseStatusResponse: vi.fn(),
    openFile: vi.fn(),
    parseHandleResponse: vi.fn(() => new Uint8Array([1])),
    ...sftpOverrides,
  };

  Object.assign(handler as unknown as Record<string, unknown>, {
    ready: true,
    sftp,
  });

  return { handler, sendJSON, sftp };
}

function writableHandler(isTunnel = false) {
  const writeFile = vi.fn().mockResolvedValue(Uint8Array.of(SSH_FXP_STATUS));
  const closeHandle = vi.fn().mockResolvedValue(undefined);
  const { handler, sendJSON } = createHandler({
    openFile: vi.fn().mockResolvedValue(Uint8Array.of(SSH_FXP_HANDLE)),
    parseStatusResponse: vi.fn(() => ({ code: SSH_FX_OK, message: 'OK' })),
    writeFile,
    closeHandle,
  }, isTunnel);
  return { handler, sendJSON, writeFile, closeHandle };
}

it('releases sent packets during a continuous flush and resumes a partial packet in order', async () => {
  const channel = new SSHChannel(1);
  channel.handleWindowAdjust(channel.buildWindowAdjust(257));
  const sent: number[] = [];
  let retained = 0;
  let peakSlots = 0;
  const handler = new SFTPHandler(1, channel, async ({ source, sourceOffset }) => {
    sent.push(source[sourceOffset]);
    const queue = handler['sftpSendQueue'];
    retained = Math.max(retained, queue.filter(Boolean).length);
    peakSlots = Math.max(peakSlots, queue.length);
    if (sent.length < 256) handler['channelDataSend'](Uint8Array.of(sent.length));
    if (sent.length === 256) handler['channelDataSend'](Uint8Array.of(7, 8));
  }, vi.fn(), vi.fn(), vi.fn());
  handler['channelDataSend'](Uint8Array.of(0));
  await vi.waitFor(() => expect(sent).toHaveLength(257));
  expect(retained).toBe(1);
  expect(peakSlots).toBeLessThanOrEqual(64);
  channel.handleWindowAdjust(channel.buildWindowAdjust(1));
  handler.onWindowAdjust();
  await vi.waitFor(() => expect(handler['sftpSendQueue']).toHaveLength(0));
  expect(sent).toEqual([...Array.from({ length: 256 }, (_, i) => i), 7, 8]);
});

describe('SFTP 同名上传保护', () => {
  it('目标文件存在时返回冲突且不打开文件', async () => {
    const { handler, sendJSON, sftp } = createHandler({
      stat: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_ATTRS])),
      parseAttrsResponse: vi.fn(() => ({
        size: 2048,
        permissions: SSH_S_IFREG | 0o644,
      })),
    });

    await handler.uploadStart('/home/deploy/config.yml', 1024);

    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_upload_conflict',
      path: '/home/deploy/config.yml',
      existingSize: 2048,
    });
    expect(sftp.openFile).not.toHaveBeenCalled();
  });

  it('新文件使用 EXCL 创建，避免检查后的竞态覆盖', async () => {
    const { handler, sendJSON, sftp } = createHandler({
      stat: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      parseStatusResponse: vi.fn(() => ({
        code: SSH_FX_NO_SUCH_FILE,
        message: '文件不存在',
      })),
      openFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
    });

    await handler.uploadStart('/home/deploy/new.txt', 3);

    expect(sftp.openFile).toHaveBeenCalledWith(
      '/home/deploy/new.txt',
      SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_EXCL
    );
    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_upload_ready',
      path: '/home/deploy/new.txt',
      isTunnel: false,
    });
  });

  it('明确确认覆盖后才使用 TRUNC，且不重复执行 stat', async () => {
    const { handler, sendJSON, sftp } = createHandler({
      openFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
    });

    await handler.uploadStart('/home/deploy/config.yml', 3, true);

    expect(sftp.stat).not.toHaveBeenCalled();
    expect(sftp.openFile).toHaveBeenCalledWith(
      '/home/deploy/config.yml',
      SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_TRUNC
    );
    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_upload_ready',
      path: '/home/deploy/config.yml',
      isTunnel: false,
    });
  });

  it('stat 权限错误时停止上传，不把检查失败当作文件不存在', async () => {
    const { handler, sendJSON, sftp } = createHandler({
      stat: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      parseStatusResponse: vi.fn(() => ({
        code: SSH_FX_PERMISSION_DENIED,
        message: '权限被拒绝',
      })),
    });

    await handler.uploadStart('/root/config.yml', 3);

    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_error',
      operation: 'upload',
      message: '检查目标文件失败: 权限被拒绝',
    });
    expect(sftp.openFile).not.toHaveBeenCalled();
  });

  it('断点续传：resumeOffset > 0 时使用 WRITE | CREAT 追加写入，不截断也不重复 stat', async () => {
    const { handler, sendJSON, sftp } = createHandler({
      openFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
    });

    await handler.uploadStart('/home/deploy/archive.tar.gz', 500 * 1024 * 1024, false, 300 * 1024 * 1024);

    expect(sftp.stat).not.toHaveBeenCalled();
    expect(sftp.openFile).toHaveBeenCalledWith(
      '/home/deploy/archive.tar.gz',
      SSH_FXF_WRITE | SSH_FXF_CREAT
    );
    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_upload_ready',
      path: '/home/deploy/archive.tar.gz',
      resumed: true,
      resumeOffset: 300 * 1024 * 1024,
      isTunnel: false,
    });
  });

  it('上传完成时执行 SHA-256 哈希完整性校验并返回对比结果', async () => {
    const sendJSON = vi.fn();
    const computeChecksum = vi.fn(async () => 'abc123def456');
    const handler = new SFTPHandler(
      1,
      new SSHChannel(),
      vi.fn(),
      sendJSON,
      vi.fn(),
      vi.fn(),
      false,
      computeChecksum
    );
    const sftp = {
      openFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
      closeHandle: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      parseHandleResponse: vi.fn(() => new Uint8Array([1])),
    };
    Object.assign(handler as unknown as Record<string, unknown>, { ready: true, sftp });

    await handler.uploadStart('/home/deploy/archive.tar.gz', 0, true);
    await handler.uploadEnd('abc123def456');

    expect(computeChecksum).toHaveBeenCalledWith('/home/deploy/archive.tar.gz', expect.any(AbortSignal));
    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_upload_complete',
      path: '/home/deploy/archive.tar.gz',
      size: 0,
      hash: 'abc123def456',
      hashMatch: true,
    });
  });

  it('waits for queued writes and verifies the final file size before completing an upload', async () => {
    const pending: Array<(status: Uint8Array) => void> = [];
    const { handler, sendJSON, writeFile, closeHandle } = writableHandler();
    writeFile.mockImplementation(() => new Promise<Uint8Array>(resolve => pending.push(resolve)));
    Object.assign(handler, { maxInFlightWrites: 1 });

    await handler.uploadStart('/tmp/upload.txt', 2, true);
    const first = handler.onUploadChunk(Uint8Array.of(65));
    const second = handler.onUploadChunk(Uint8Array.of(66));
    const ended = handler.uploadEnd();
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(closeHandle).not.toHaveBeenCalled();

    pending[0](Uint8Array.of(SSH_FXP_STATUS));
    await vi.waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(closeHandle).not.toHaveBeenCalled();
    pending[1](Uint8Array.of(SSH_FXP_STATUS));
    await Promise.all([first, second, ended]);

    expect(closeHandle).toHaveBeenCalledOnce();
    expect(sendJSON).toHaveBeenCalledWith({ type: 'sftp_upload_complete', path: '/tmp/upload.txt', size: 2 });
  });

  it.each([false, true])('accepts a final chunk straddling the browser window (tunnel=%s)', async isTunnel => {
    const { handler, sendJSON } = writableHandler(isTunnel);
    const { chunkSize, maxWindowBytes } = getSFTPUploadPolicy(isTunnel);
    const size = maxWindowBytes + chunkSize - 1;
    await handler.uploadStart('/file', size, true);
    const writes = [handler.onUploadChunk(new Uint8Array(chunkSize - 1))];
    for (let i = 0; i < maxWindowBytes; i += chunkSize) {
      writes.push(handler.onUploadChunk(new Uint8Array(chunkSize)));
    }
    await Promise.all([...writes, handler.uploadEnd()]);
    expect(sendJSON).toHaveBeenCalledWith({ type: 'sftp_upload_complete', path: '/file', size });
  });

  it.each([
    ['direct window', false, 64, 128 * 1024],
    ['tunnel window', true, 64, 32 * 1024],
    ['tiny chunk count', false, 1024, 1],
  ] as const)('bounds active and waiting writes by %s and fails the upload', async (_, tunnel, count, bytes) => {
    const { handler, sendJSON, writeFile, closeHandle } = writableHandler(tunnel);
    await handler.uploadStart('/file', count * bytes + 1, true);
    const writes = Array.from({ length: count }, () => handler.onUploadChunk(new Uint8Array(bytes)));
    expect(sendJSON).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error' }));
    writes.push(handler.onUploadChunk(Uint8Array.of(1)));
    expect(sendJSON).toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error', operation: 'upload' }));
    await Promise.all([...writes, handler.uploadEnd()]);
    expect(writeFile).toHaveBeenCalledTimes(16);
    expect(closeHandle).toHaveBeenCalledOnce();
    expect(sendJSON).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_upload_complete' }));
  });

  it.each([0, 128 * 1024 + 1])('rejects an invalid %i-byte upload chunk even if size matches', async size => {
    const { handler, sendJSON, writeFile } = writableHandler();
    await handler.uploadStart('/file', size, true);
    await handler.onUploadChunk(new Uint8Array(size));
    await handler.uploadEnd();
    expect(writeFile).not.toHaveBeenCalled();
    expect(sendJSON).toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error', operation: 'upload' }));
    expect(sendJSON).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_upload_complete' }));
  });

  it.each(['WRITE', 'CLOSE'])('does not acknowledge an upload if the server rejects %s', async operation => {
    const { handler, sendJSON, writeFile, closeHandle } = writableHandler();
    const rejected = operation === 'WRITE' ? writeFile : closeHandle;
    rejected.mockRejectedValueOnce(new Error(`${operation} failed`));
    await handler.uploadStart('/file', 1, true);
    await handler.onUploadChunk(Uint8Array.of(1));
    await handler.uploadEnd();
    expect(sendJSON).toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error', operation: 'upload' }));
    expect(sendJSON).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_upload_complete' }));
  });

  it.each([
    ['隧道', true, 32 * 1024, 64],
    ['直连', false, 128 * 1024, 64],
  ])('%s流水线受 16 个在途写并发上限及逐块 ACK 约束', async (_label, isTunnel, chunkSize, totalChunks) => {
    let pendingWritesCount = 0;
    let maxObservedInFlight = 0;
    const writeResolvers: Array<() => void> = [];

    const sendJSON = vi.fn();
    const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn(), false, undefined, isTunnel);
    const sftp = {
      openFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
      parseHandleResponse: vi.fn(() => new Uint8Array([1])),
      writeFile: vi.fn(async () => {
        pendingWritesCount++;
        maxObservedInFlight = Math.max(maxObservedInFlight, pendingWritesCount);
        await new Promise<void>((resolve) => writeResolvers.push(resolve));
        pendingWritesCount--;
        return new Uint8Array([SSH_FXP_STATUS, 0, 0, 0, 0, 0, 0, 0, 0]);
      }),
      parseStatusResponse: vi.fn(() => ({ code: 0, message: 'OK' })),
    };
    Object.assign(handler as unknown as Record<string, unknown>, { ready: true, sftp });

    const maxInFlight = getSFTPUploadPolicy(isTunnel).maxInFlightWrites;
    expect(maxInFlight).toBe(16);
    await handler.uploadStart('/test.bin', 10 * 1024 * 1024, true);

    const promises = Array.from({ length: totalChunks }, () => handler.onUploadChunk(new Uint8Array(chunkSize)));
    expect(maxObservedInFlight).toBe(maxInFlight);
    expect(sftp.writeFile).toHaveBeenCalledTimes(maxInFlight);

    writeResolvers.shift()!();
    await vi.waitFor(() => expect(sftp.writeFile).toHaveBeenCalledTimes(maxInFlight + 1));
    if (isTunnel) {
      expect(sendJSON).toHaveBeenCalledWith({
        type: 'sftp_upload_progress',
        loaded: chunkSize,
        total: 10 * 1024 * 1024,
      });
    }

    // One completed WRITE must free room in the byte window.
    promises.push(handler.onUploadChunk(new Uint8Array(chunkSize)));
    expect(sendJSON).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error' }));
    const drain = (async () => {
      while (sftp.writeFile.mock.calls.length < promises.length || writeResolvers.length > 0 || pendingWritesCount > 0) {
        while (writeResolvers.length > 0) writeResolvers.shift()!();
        await new Promise((r) => setTimeout(r, 0));
      }
    })();
    await Promise.all([...promises, drain]);
    expect(sftp.writeFile).toHaveBeenCalledTimes(promises.length);
    expect(pendingWritesCount).toBe(0);
    expect(maxObservedInFlight).toBe(maxInFlight);
  });
});

describe('SFTP 目录递归删除 (rmdirRecursive)', () => {
  it('空目录直接通过原生 rmdir 成功删除', async () => {
    const sendJSON = vi.fn();
    const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn());
    const sftp = {
      rmdir: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      parseStatusResponse: vi.fn(() => ({ code: SSH_FX_OK, message: 'OK' })),
    };
    Object.assign(handler as unknown as Record<string, unknown>, { ready: true, sftp });

    await handler.removeDirectory('/home/developer/empty_dir');

    expect(sftp.rmdir).toHaveBeenCalledWith('/home/developer/empty_dir', {
      deadline: expect.any(Number),
    });
    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_rmdir_result',
      path: '/home/developer/empty_dir',
      success: true,
    });
  });

  it('非空目录遇 Failure (ENOTEMPTY) 自动触发递归清理并彻底删除', async () => {
    const sendJSON = vi.fn();
    const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn());

    const removedFiles: string[] = [];
    const removedDirs: string[] = [];

    const sftp = {
      rmdir: vi.fn().mockImplementation(async (path: string) => {
        if (path === '/test_dir' && (removedFiles.length < 2 || removedDirs.length < 1)) {
          return new Uint8Array([SSH_FXP_STATUS]);
        }
        if (path === '/test_dir/sub_dir' && !removedFiles.includes('/test_dir/sub_dir/sub_file.txt')) {
          return new Uint8Array([SSH_FXP_STATUS]);
        }
        removedDirs.push(path);
        return new Uint8Array([SSH_FXP_STATUS]);
      }),
      lstat: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_ATTRS])),
      parseAttrsResponse: vi.fn(() => ({ permissions: 0o40755 })),
      openDir: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
      parseHandleResponse: vi.fn((resp: Uint8Array) => resp),
      closeHandle: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      listAllEntries: vi.fn().mockImplementation(async () => {
        if (sftp.listAllEntries.mock.calls.length === 1) {
          return {
            entries: [
              { filename: '.', longname: '', attrs: { permissions: 0o040000 | 0o755 } },
              { filename: '..', longname: '', attrs: { permissions: 0o040000 | 0o755 } },
              { filename: 'file1.txt', longname: '', attrs: { permissions: 0o100000 | 0o644 } },
              { filename: 'sub_dir', longname: '', attrs: { permissions: 0o040000 | 0o755 } },
            ],
            isTruncated: false,
          };
        }
        return {
          entries: [
            { filename: '.', longname: '', attrs: { permissions: 0o040000 | 0o755 } },
            { filename: '..', longname: '', attrs: { permissions: 0o040000 | 0o755 } },
            { filename: 'sub_file.txt', longname: '', attrs: { permissions: 0o100000 | 0o644 } },
          ],
          isTruncated: false,
        };
      }),
      removeFile: vi.fn().mockImplementation(async (filePath: string) => {
        removedFiles.push(filePath);
        return new Uint8Array([SSH_FXP_STATUS]);
      }),
      parseStatusResponse: vi.fn(() => {
        if (sftp.parseStatusResponse.mock.calls.length === 1) {
          return { code: SSH_FX_FAILURE, message: 'Failure' };
        }
        return { code: SSH_FX_OK, message: 'OK' };
      }),
    };

    Object.assign(handler as unknown as Record<string, unknown>, { ready: true, sftp });

    await handler.removeDirectory('/test_dir');

    expect(removedFiles).toContain('/test_dir/file1.txt');
    expect(removedFiles).toContain('/test_dir/sub_dir/sub_file.txt');
    expect(removedDirs).toContain('/test_dir/sub_dir');
    expect(removedDirs).toContain('/test_dir');

    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_rmdir_result',
      path: '/test_dir',
      success: true,
    });
  });

  it('拒绝空路径、根目录、./.. 结尾及含 NUL 字节的 rmdir 路径，且不对符号链接递归删除', async () => {
    const sendJSON = vi.fn();
    const sftp = {
      rmdir: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      lstat: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_ATTRS])),
      parseAttrsResponse: vi.fn(() => ({ permissions: SSH_S_IFLNK | 0o777 })),
      parseStatusResponse: vi.fn(() => ({ code: SSH_FX_FAILURE, message: 'Not a directory' })),
      openDir: vi.fn(),
    };
    const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn());
    Object.assign(handler as unknown as Record<string, unknown>, { ready: true, sftp });

    for (const badPath of ['', '/', '///', '.', '..', '/foo/.', '/foo/..', '/foo\0bar']) {
      await handler.removeDirectory(badPath);
    }
    expect(sftp.rmdir).not.toHaveBeenCalled();
    expect(sftp.lstat).not.toHaveBeenCalled();
    expect(sendJSON).toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error', operation: 'rmdir' }));

    sendJSON.mockClear();
    await handler.removeDirectory('/home/deploy/symlink/');
    expect(sftp.rmdir).toHaveBeenCalledWith('/home/deploy/symlink', expect.any(Object));
    expect(sftp.lstat).toHaveBeenCalledWith('/home/deploy/symlink', expect.any(Object));
    expect(sftp.openDir).not.toHaveBeenCalled();
    expect(sendJSON).toHaveBeenCalledWith(expect.objectContaining({ type: 'sftp_error', operation: 'rmdir' }));
  });
});

describe('SFTP 上传取消', () => {
  it('uploadCancel 立即中止排队的后续分片，不再发起新的 writeFile 请求', async () => {
    const writeResolvers: Array<() => void> = [];
    const sendJSON = vi.fn();
    const sftp = {
      openFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_HANDLE])),
      parseHandleResponse: vi.fn(() => new Uint8Array([1])),
      writeFile: vi.fn(() => new Promise<Uint8Array>((resolve) => {
        writeResolvers.push(() => resolve(new Uint8Array([SSH_FXP_STATUS])));
      })),
      parseStatusResponse: vi.fn(() => ({ code: SSH_FX_OK, message: 'OK' })),
      closeHandle: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
      removeFile: vi.fn().mockResolvedValue(new Uint8Array([SSH_FXP_STATUS])),
    };
    const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn());
    Object.assign(handler, { ready: true, sftp, maxInFlightWrites: 1 });

    await handler.uploadStart('/tmp/abort.bin', 1024, true);
    const c1 = handler.onUploadChunk(new Uint8Array(64));
    const c2 = handler.onUploadChunk(new Uint8Array(64));
    const c3 = handler.onUploadChunk(new Uint8Array(64));
    expect(sftp.writeFile).toHaveBeenCalledTimes(1);

    const cancelling = handler.uploadCancel(true);
    expect(writeResolvers).toHaveLength(1);
    writeResolvers[0]();
    await Promise.all([c1, c2, c3, cancelling]);

    expect(sftp.writeFile).toHaveBeenCalledTimes(1);
    expect(sftp.closeHandle).toHaveBeenCalledOnce();
    expect(sftp.removeFile).toHaveBeenCalledWith('/tmp/abort.bin');
    expect(sendJSON).toHaveBeenCalledWith({ type: 'sftp_upload_cancelled' });

    await handler.uploadStart('/tmp/retry.bin', 1, true);
    const retry = handler.onUploadChunk(Uint8Array.of(42));
    expect(writeResolvers).toHaveLength(2);
    writeResolvers[1]();
    await Promise.all([retry, handler.uploadEnd()]);
    expect(sendJSON).toHaveBeenCalledWith({
      type: 'sftp_upload_complete', path: '/tmp/retry.bin', size: 1,
    });
  });
});
