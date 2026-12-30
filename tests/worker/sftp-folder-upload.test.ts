import { describe, expect, it, vi } from 'vitest';
import { SSHChannel } from '../../src/ssh/channel';
import {
  SSH_FX_FAILURE, SSH_FX_NO_SUCH_FILE, SSH_FX_OK, SSH_FX_PERMISSION_DENIED,
  SSH_FXP_ATTRS, SSH_FXP_STATUS, SSH_S_IFDIR, SSH_S_IFLNK, SSH_S_IFREG,
} from '../../src/ssh/sftp-types';
import { SFTPHandler } from '../../src/worker/sftp-handler';
import { SSHSession } from '../../src/worker/ssh-session';

const path = '/target/dir';
const id = 'drop-dir-1';
const status = (code: number) => Uint8Array.of(SSH_FXP_STATUS, code);
const attrs = Uint8Array.of(SSH_FXP_ATTRS);

function createHandler(permissions: number | undefined = SSH_S_IFDIR) {
  const sendJSON = vi.fn();
  const handler = new SFTPHandler(1, new SSHChannel(), vi.fn(), sendJSON, vi.fn(), vi.fn());
  const sftp = {
    lstat: vi.fn(async () => attrs),
    mkdir: vi.fn(async () => status(SSH_FX_OK)),
    parseAttrsResponse: vi.fn((): { permissions?: number } => ({ permissions })),
    parseStatusResponse: vi.fn((response: Uint8Array) => ({ code: response[1], message: 'untrusted status' })),
  };
  Object.assign(handler, { sftp, ready: true });
  return { handler, sftp, sendJSON };
}

describe('prepare a single upload directory', () => {
  it('merges an existing real directory without sending MKDIR', async () => {
    const { handler, sftp, sendJSON } = createHandler();
    await handler.ensureUploadDirectory(path, id);
    expect(sftp.lstat).toHaveBeenCalledExactlyOnceWith(path);
    expect(sftp.mkdir).not.toHaveBeenCalled();
    expect(sendJSON).toHaveBeenCalledExactlyOnceWith({ type: 'sftp_mkdir_result', path, requestId: id, success: true });
  });

  it.each([SSH_S_IFLNK, SSH_S_IFREG])('never merges a link or file: mode %i', async (mode) => {
    const { handler, sftp, sendJSON } = createHandler(mode);
    await handler.ensureUploadDirectory(path, id);
    expect(sftp.mkdir).not.toHaveBeenCalled();
    expect(sendJSON).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'sftp_error', operation: 'mkdir', requestId: id, code: 'not_directory',
    }));
  });

  it('creates a missing directory and preserves the request ID', async () => {
    const { handler, sftp, sendJSON } = createHandler();
    sftp.lstat.mockResolvedValueOnce(status(SSH_FX_NO_SUCH_FILE));
    await handler.ensureUploadDirectory(path, id);
    expect(sftp.mkdir).toHaveBeenCalledExactlyOnceWith(path);
    expect(sendJSON).toHaveBeenCalledExactlyOnceWith({ type: 'sftp_mkdir_result', path, requestId: id, success: true });
  });

  it('rechecks a concurrent creation but rejects an ambiguous type or unavailable path', async () => {
    const { handler, sftp, sendJSON } = createHandler();
    sftp.lstat.mockResolvedValueOnce(status(SSH_FX_NO_SUCH_FILE));
    sftp.mkdir.mockResolvedValueOnce(status(SSH_FX_FAILURE));
    await handler.ensureUploadDirectory(path, id);
    expect(sftp.lstat).toHaveBeenCalledTimes(2);
    expect(sendJSON).toHaveBeenLastCalledWith(expect.objectContaining({ success: true }));
    sftp.parseAttrsResponse.mockReturnValueOnce({});
    await handler.ensureUploadDirectory(path, id);
    expect(sendJSON).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'sftp_error', requestId: id }));
    sftp.lstat.mockResolvedValueOnce(status(SSH_FX_PERMISSION_DENIED));
    await handler.ensureUploadDirectory(path, id);
    expect(sftp.mkdir).toHaveBeenCalledTimes(1);
    expect(sendJSON.mock.lastCall?.[0].message).not.toContain('untrusted status');
  });

  it.each(['relative', '/target/..', '/target/\0', `/${'字'.repeat(1400)}`, 42])('rejects invalid destination %j before I/O', async (bad) => {
    const { handler, sftp, sendJSON } = createHandler();
    await handler.ensureUploadDirectory(bad, id);
    expect(sftp.lstat).not.toHaveBeenCalled();
    expect(sendJSON).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'sftp_error', requestId: id }));
  });
});

function router() {
  const session = Object.create(SSHSession.prototype);
  const sftpHandler = { makeDirectory: vi.fn(), ensureUploadDirectory: vi.fn(), uploadStart: vi.fn(), uploadCancel: vi.fn() };
  const sendSFTPJSON = vi.fn();
  Object.assign(session, { state: 'ready', config: {}, sftpHandler, sendSFTPJSON, sftpTaskQueue: Promise.resolve(), recordUserActivity: vi.fn() });
  const send = (frame: object) => session.handleSFTPWebSocketMessage(JSON.stringify(frame));
  return { session, send, sftpHandler, sendSFTPJSON };
}

describe('folder upload WebSocket dispatch', () => {
  it('preserves manual mkdir and refuses invalid IDs or share policy bypasses', async () => {
    const { session, send, sftpHandler, sendSFTPJSON } = router();
    await send({ type: 'sftp_mkdir', path });
    await send({ type: 'sftp_mkdir', path, ensureDirectory: true, requestId: 'x'.repeat(65) });
    await session.sftpTaskQueue;
    expect(sftpHandler.makeDirectory).toHaveBeenCalledExactlyOnceWith(path);
    expect(sftpHandler.ensureUploadDirectory).not.toHaveBeenCalled();
    session.config.sessionPolicy = { source: 'share', allowSftp: false };
    await send({ type: 'sftp_mkdir', path, ensureDirectory: true, requestId: id });
    await session.sftpTaskQueue;
    expect(sendSFTPJSON).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'mkdir', requestId: id }));
    expect(sftpHandler.ensureUploadDirectory).not.toHaveBeenCalled();
  });

  it.each([undefined, 'cancel-1'])('orders cancellation %s between OPENs without deleting partial files', async requestId => {
    const { session, send, sftpHandler } = router();
    let finishOpen!: () => void;
    sftpHandler.uploadStart.mockReturnValueOnce(new Promise<void>((resolve) => { finishOpen = resolve; }));
    await send({ type: 'sftp_upload_start', path: `${path}/part`, size: 20 });
    let finishCancel!: () => void;
    sftpHandler.uploadCancel.mockReturnValueOnce(new Promise<void>(resolve => { finishCancel = resolve; }));
    await send({ type: 'sftp_upload_cancel', requestId, deletePartial: true });
    const cancelling = session.sftpTaskQueue;
    await send({ type: 'sftp_upload_start', path: `${path}/next`, size: 30 });
    expect(sftpHandler.uploadStart).toHaveBeenCalledOnce();
    expect(sftpHandler.uploadCancel).not.toHaveBeenCalled();
    finishOpen();
    await vi.waitFor(() => expect(sftpHandler.uploadCancel).toHaveBeenCalledExactlyOnceWith(false, requestId));
    expect(sftpHandler.uploadStart).toHaveBeenCalledOnce();
    finishCancel();
    await cancelling;
    await session.sftpTaskQueue;
    expect(sftpHandler.uploadStart).toHaveBeenCalledTimes(2);
  });
});
