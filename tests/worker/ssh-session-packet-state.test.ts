/// <reference lib="es2022" />
import { describe, expect, it, vi } from 'vitest';
import { getCipherSpec } from '../../src/ssh/algorithms';
import { SSHChannel } from '../../src/ssh/channel';
import { SSHAESCTRCipher, SSHAESGCMCipher, SSHHMAC } from '../../src/ssh/crypto';
import { KEXInitBuilder, parseKEXInit } from '../../src/ssh/kex';
import { SSHPacketBuilder } from '../../src/ssh/packet';
import { concat, encodeString } from '../../src/ssh/utils';
import { SSHSession } from '../../src/worker/ssh-session';
import {
  SSH_MSG_CHANNEL_CLOSE, SSH_MSG_CHANNEL_EOF, SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
} from '../../src/types';

function createSession() {
  const ws = {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
  };
  const socket = { close: vi.fn() };
  const session = new SSHSession(ws as unknown as WebSocket, socket as never, {
    host: 'ssh.example.com',
    port: 22,
    username: 'alice',
    password: 'secret',
    authMethod: 'password',
  });
  return { session, ws, socket };
}

describe('SSHSession channel lifecycle and input boundaries', () => {
  const confirmation = (id: number, remote: number) => {
    const bytes = new Uint8Array(17);
    bytes[0] = SSH_MSG_CHANNEL_OPEN_CONFIRMATION;
    const view = new DataView(bytes.buffer);
    view.setUint32(1, id);
    view.setUint32(5, remote);
    return bytes;
  };

  it.each([0, 7])('closes only the confirmed remote SFTP channel (%i), even after reopening', async remote => {
    const { session, socket } = createSession();
    const state = session as any;
    const send = vi.fn(async (_data: Uint8Array) => {});
    state.sendEncrypted = state.sendPacketReply = send;
    await state.openSFTPChannel();
    send.mockClear();
    state.closeSFTPChannel();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    await state.openSFTPChannel();
    send.mockClear();
    await state.handleSessionPacket(SSH_MSG_CHANNEL_OPEN_CONFIRMATION, confirmation(1, remote));
    expect(send).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(SSH_MSG_CHANNEL_CLOSE, 0, 0, 0, remote));
    expect(state.sftpHandler.getChannelID()).toBe(2);
    await state.handleSessionPacket(SSH_MSG_CHANNEL_OPEN_CONFIRMATION, confirmation(2, 8));
    send.mockClear();
    state.closeSFTPChannel();
    await Promise.resolve();
    expect(send.mock.calls.map(([frame]) => [frame[0], frame[4]])).toEqual([
      [SSH_MSG_CHANNEL_EOF, 8], [SSH_MSG_CHANNEL_CLOSE, 8],
    ]);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it.each([false, true])('replies once on remote SFTP close (EOF first: %s)', async eof => {
    const { session, socket } = createSession();
    const state = session as any;
    const send = vi.fn(async (_data: Uint8Array) => {});
    state.sendEncrypted = state.sendPacketReply = send;
    await state.openSFTPChannel();
    await state.handleSessionPacket(SSH_MSG_CHANNEL_OPEN_CONFIRMATION, confirmation(1, 9));
    send.mockClear();
    for (const type of eof ? [SSH_MSG_CHANNEL_EOF, SSH_MSG_CHANNEL_CLOSE] : [SSH_MSG_CHANNEL_CLOSE]) {
      await state.handleSessionPacket(type, Uint8Array.of(type, 0, 0, 0, 1));
    }
    expect(send).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(SSH_MSG_CHANNEL_CLOSE, 0, 0, 0, 9));
    expect(state.channels.has(1)).toBe(false);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('replaces the SFTP channel and ignores late input and replies from the old attachment', async () => {
    const { session } = createSession();
    const state = session as any;
    state.state = 'ready';
    state.sendEncrypted = vi.fn(async () => {});
    const client = () => ({ readyState: 1, send: vi.fn(), close: vi.fn() });
    const first = client();
    const second = client();
    const init = JSON.stringify({ type: 'sftp_init' });
    state.attachSFTPWebSocket(first);
    await state.handleSFTPWebSocketMessage(init, first);
    await state.sftpTaskQueue;
    const stale = state.sftpHandler;
    state.attachSFTPWebSocket(second);
    state.detachSFTPWebSocket(first);
    await state.handleSFTPWebSocketMessage(init, second);
    await state.sftpTaskQueue;
    expect(first.close).toHaveBeenCalledOnce();
    expect(state.sftpHandler.getChannelID()).toBe(2);
    stale.sendJSON({ type: 'sftp_error', operation: 'upload' });
    stale.sendBinary(Uint8Array.of(1));
    await state.handleSFTPWebSocketMessage(JSON.stringify({ type: 'sftp_close' }), first);
    await state.sftpTaskQueue;
    expect(state.sftpHandler.getChannelID()).toBe(2);
    expect(second.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'sftp_socket_ready' }));
  });

  it('does not interpret a cancelled SFTP open failure as a shell failure', async () => {
    const { session, socket } = createSession();
    const state = session as any;
    state.sendEncrypted = vi.fn().mockResolvedValue(undefined);
    await state.openSFTPChannel();
    state.closeSFTPChannel();
    await state.handleSessionPacket(SSH_MSG_CHANNEL_OPEN_FAILURE,
      Uint8Array.of(SSH_MSG_CHANNEL_OPEN_FAILURE, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0));
    expect(socket.close).not.toHaveBeenCalled();
    expect(state.channels.has(1)).toBe(false);
  });

  it('rejects malformed paths before dispatch and bounds SSH string inputs', async () => {
    const { session } = createSession();
    const state = session as any;
    const stat = vi.fn();
    Object.assign(state, { state: 'ready', sftpHandler: { stat }, sendSFTPJSON: vi.fn() });
    for (const path of [null, { length: 1 }, [], '', 'a\0b', '界'.repeat(1366)]) {
      state.sendSFTPJSON.mockClear();
      await state.handleSFTPMessage({ type: 'sftp_stat', path, requestId: 'stat-1' });
      expect(state.sendSFTPJSON).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'sftp_error', operation: 'stat', requestId: 'stat-1',
      }));
    }
    expect(stat).not.toHaveBeenCalled();
    expect(() => encodeString({ length: 1 } as any)).toThrow(TypeError);
  });

  it('only issues a remote checksum command for known POSIX targets', async () => {
    const { session } = createSession();
    const state = session as any;
    state.state = 'ready';
    state.executeAgentCommand = vi.fn().mockResolvedValue({ exitCode: 0, stdout: 'a'.repeat(64) });
    for (const os of [undefined, 'unknown', 'windows', 'invalid']) {
      state.config.os = os;
      expect(await session.computeRemoteChecksum('/tmp/file')).toBeNull();
    }
    expect(state.executeAgentCommand).not.toHaveBeenCalled();
    session.setDetectedOS('windows');
    expect(await session.computeRemoteChecksum('/tmp/file')).toBeNull();
    session.setDetectedOS('linux');
    expect(await session.computeRemoteChecksum('/tmp/file')).toBe('a'.repeat(64));
  });

  it('detaches SFTP control queue/counters and aborts in-flight checksum on socket replacement', async () => {
    const { session } = createSession();
    const state = session as any;
    state.state = 'ready';
    state.config.os = 'linux';
    state.sendEncrypted = vi.fn().mockResolvedValue(undefined);
    let checksumSignal: AbortSignal | undefined;
    let releaseChecksum!: () => void;
    state.executeAgentCommand = vi.fn((_cmd: string, _timeout: number, signal?: AbortSignal) => {
      checksumSignal = signal;
      return new Promise(resolve => {
        releaseChecksum = () => resolve({ exitCode: 0, stdout: '' });
      });
    });

    const first = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const second = { readyState: 1, send: vi.fn(), close: vi.fn() };
    session.attachSFTPWebSocket(first);
    await state.handleSFTPWebSocketMessage(JSON.stringify({ type: 'sftp_init' }), first);
    await state.sftpTaskQueue;
    const oldHandler = state.sftpHandler;
    oldHandler.ready = true;
    oldHandler.uploadPath = '/tmp/slow.bin';
    oldHandler.uploadHandle = Uint8Array.of(1);
    oldHandler.uploadTotalSize = 0;
    oldHandler.uploadBytesWritten = 0;
    oldHandler.sftp.closeHandle = vi.fn().mockResolvedValue(undefined);

    // 占满旧连接的控制队列，同时让队头阻塞在 30s 远端校验上。
    await state.handleSFTPWebSocketMessage(JSON.stringify({ type: 'sftp_upload_end' }), first);
    await vi.waitFor(() => expect(checksumSignal).toBeDefined());
    state.sftpQueue.tasks = 1024;

    // 新连接替换旧连接后应立即中断旧校验且拥有独立控制队列。
    session.attachSFTPWebSocket(second);
    expect(checksumSignal?.aborted).toBe(true);
    await state.handleSFTPWebSocketMessage(JSON.stringify({ type: 'sftp_init' }), second);
    await state.sftpTaskQueue;
    expect(state.sftpHandler.getChannelID()).toBe(2);
    expect(second.send).not.toHaveBeenCalledWith(expect.stringContaining('SFTP control queue full'));
    releaseChecksum();
  });

  it('allows empty path on sftp_list to fall back to current directory', async () => {
    const { session } = createSession();
    const state = session as any;
    const listDirectory = vi.fn().mockResolvedValue(undefined);
    Object.assign(state, { state: 'ready', sftpHandler: { listDirectory }, sendSFTPJSON: vi.fn() });
    await state.handleSFTPMessage({ type: 'sftp_list', path: '', requestId: 'list-1' });
    expect(listDirectory).toHaveBeenCalledExactlyOnceWith('.', 'list-1');
  });
});

describe('SSHSession packet encryption state', () => {
  it('drops data for a channel closed while its writer was paused by rekey', async () => {
    const { session, socket } = createSession();
    const internal = session as any;
    const channel = new SSHChannel();
    channel.buildOpenSession(1);
    internal.channels.set(1, channel);
    internal.isRekeying = true;
    internal.previousStateBeforeRekey = 'ready';
    const build = vi.spyOn(internal, 'buildEncryptedChannelDataPacket');
    const write = internal.sendEncryptedChannelData({ bytesConsumed: 1 }, channel);
    const rejected = expect(write).rejects.toThrow('SSH channel closed while writing');
    channel.buildClose();
    internal.channels.delete(1);
    internal.finishRekey();
    await rejected;
    expect(build).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('close during an awaited parse prevents subsequent packet dispatch', async () => {
    const { session } = createSession();
    const internal = session as any;
    let finish!: (packet: any) => void;
    internal.packetParser = {
      nextPacket: vi.fn(() => new Promise(resolve => { finish = resolve; })),
      getBufferLength: vi.fn(() => 0), clear: vi.fn(),
    };
    internal.handlePacket = vi.fn();
    const processing = internal.processPackets();
    session.close(true);
    finish({ payload: new Uint8Array([2]), length: 1, paddingLength: 0 });
    await processing;
    expect(internal.handlePacket).not.toHaveBeenCalled();
    expect(internal.packetParser.clear).toHaveBeenCalledOnce();
  });

  it('close during socket read never feeds late bytes back into cleared buffers', async () => {
    const { session, socket } = createSession();
    const internal = session as any;
    let finish!: (result: any) => void;
    Object.assign(socket, { readable: { getReader: () => ({
      read: () => new Promise(resolve => { finish = resolve; }),
      releaseLock: vi.fn(),
    }) } });
    const feed = vi.spyOn(internal.packetParser, 'feed');
    const reading = internal.startReading();
    session.close(true);
    finish({ done: false, value: new Uint8Array(100) });
    await reading;
    expect(feed).not.toHaveBeenCalled();
    expect(internal.packetParser.getBufferLength()).toBe(0);
  });

  it('invalid GCM tag closes TCP/WS immediately and discards queued packets', async () => {
    const { session, ws, socket } = createSession();
    const internal = session as any;
    const key = new Uint8Array(16);
    const iv = new Uint8Array(12);
    const encrypt = new SSHAESGCMCipher(key, iv);
    const decrypt = new SSHAESGCMCipher(key, iv);
    await encrypt.init();
    await decrypt.init();
    internal.state = 'ready';
    internal.negotiatedCipherS2C = 'aes128-gcm@openssh.com';
    internal.decryptCipher = decrypt;
    const decryptSpy = vi.spyOn(decrypt, 'decrypt');
    const wire = await SSHPacketBuilder.build(
      new Uint8Array([2]), 16, (data, seq, aad) => encrypt.encrypt(data, seq, aad), 0, true
    );
    wire[wire.length - 1] ^= 1;
    internal.packetParser.feed(concat(wire, wire));
    await internal.processPackets();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(1011);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('packet_error'));
    expect(internal.packetParser.getBufferLength()).toBe(0);
    expect(decryptSpy).toHaveBeenCalledOnce();
    await internal.processPackets();
    expect(decryptSpy).toHaveBeenCalledOnce();
  });

  it.each([
    {
      cipher: 'aes128-gcm@openssh.com',
      mac: 'none',
      expectedAuthTag: true,
      expectedMacLength: 0,
    },
    {
      cipher: 'aes128-ctr',
      mac: 'hmac-sha2-256',
      expectedAuthTag: false,
      expectedMacLength: 32,
    },
  ])(
    'recomputes $cipher framing after a packet enables encryption',
    async ({ cipher, mac, expectedAuthTag, expectedMacLength }) => {
      const { session } = createSession();
      const internal = session as any;
      const decrypt = vi.fn(async (data: Uint8Array) => data);
      const verify = vi.fn(async () => true);
      const nextPacket = vi
        .fn()
        .mockResolvedValueOnce({
          length: 12,
          paddingLength: 10,
          payload: new Uint8Array([21]),
          mac: new Uint8Array(0),
        })
        .mockResolvedValueOnce(null);

      internal.negotiatedCipherS2C = cipher;
      internal.negotiatedMacS2C = mac;
      internal.packetParser = {
        nextPacket,
        getBufferLength: vi.fn(() => 0),
      };
      internal.handlePacket = vi.fn(async () => {
        internal.decryptCipher = { decrypt };
        internal.activeCipherS2C = getCipherSpec(cipher);
        internal.decryptMac = expectedMacLength > 0 ? { verify, length: expectedMacLength } : null;
      });

      await internal.processPackets();

      expect(nextPacket).toHaveBeenCalledTimes(2);
      expect(nextPacket.mock.calls[0][0]).toBe(8);
      expect(nextPacket.mock.calls[0][2]).toBe(false);
      expect(nextPacket.mock.calls[0][3]).toBe(0);

      const [blockSize, decryptPacket, hasAuthTag, macLength, verifyMac] = nextPacket.mock.calls[1];
      expect(blockSize).toBe(16);
      expect(hasAuthTag).toBe(expectedAuthTag);
      expect(macLength).toBe(expectedMacLength);
      expect(typeof decryptPacket).toBe('function');
      expect(typeof verifyMac === 'function').toBe(expectedMacLength > 0);
    }
  );

  it('parses NEWKEYS and the first CTR/HMAC packet from one TCP chunk', async () => {
    const { session, ws, socket } = createSession();
    const internal = session as any;
    const keys = {
      ivClientToServer: new Uint8Array(16).fill(0x11),
      ivServerToClient: new Uint8Array(16).fill(0x22),
      encKeyClientToServer: new Uint8Array(16).fill(0x33),
      encKeyServerToClient: new Uint8Array(16).fill(0x44),
      integrityKeyC2S: new Uint8Array(32).fill(0x55),
      integrityKeyS2C: new Uint8Array(32).fill(0x66),
      sessionID: new Uint8Array(32).fill(0x77),
    };

    internal.state = 'kex';
    internal.negotiatedCipherC2S = 'aes128-ctr';
    internal.negotiatedCipherS2C = 'aes128-ctr';
    internal.negotiatedMacC2S = 'hmac-sha2-256';
    internal.negotiatedMacS2C = 'hmac-sha2-256';
    internal.writeSocket = vi.fn(async () => {});
    const handlePacket = vi.spyOn(internal, 'handlePacket');

    const serverCipher = new SSHAESCTRCipher(keys.encKeyServerToClient, keys.ivServerToClient);
    const serverMac = new SSHHMAC('hmac-sha2-256', keys.integrityKeyS2C);
    await serverCipher.init();
    await serverMac.init();
    await internal.sendNewKeys(keys);

    const newKeysPacket = await SSHPacketBuilder.build(new Uint8Array([21]), 8, null, 0);
    const extInfoPacket = await SSHPacketBuilder.build(
      new Uint8Array([7, 0, 0, 0, 0]),
      16,
      (data, seq, aad) => serverCipher.encrypt(data, seq, aad),
      1,
      false,
      (packet, seq) => serverMac.sign(packet, seq)
    );

    internal.packetParser.feed(concat(newKeysPacket, extInfoPacket));
    await internal.processPackets();

    expect(handlePacket).toHaveBeenCalledTimes(2);
    expect(handlePacket.mock.calls.map(([packet]: any[]) => packet.payload[0])).toEqual([21, 7]);
    expect(internal.packetParser.getBufferLength()).toBe(0);
    expect(internal.state).toBe('auth');
    expect(ws.close).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('sendMutex resets to a fresh resolved Promise when queue drains to prevent unbounded chain leak', async () => {
    const { session } = createSession();
    const internal = session as any;
    internal.socketWriter = { write: vi.fn(async () => {}) };

    const initialMutex = internal.sendMutex;
    await internal.sendEncryptedPacket(async () => new Uint8Array([1, 2, 3]));

    // After all writes finish, sendMutex is reset to a fresh resolved Promise
    expect(internal.sendMutexPendingCount).toBe(0);
    expect(internal.sendMutex).not.toBe(initialMutex);

    // Verify it resolves immediately without pending chain
    let resolved = false;
    void internal.sendMutex.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(true);
  });

  it('handles server-initiated SSH_MSG_KEXINIT in ready state (Rekeying) and restores ready state seamlessly', async () => {
    const { session, ws, socket } = createSession();
    const internal = session as any;

    internal.state = 'ready';
    internal.encryptCipher = { encrypt: vi.fn(async (d: Uint8Array) => d) };
    internal.decryptCipher = { decrypt: vi.fn(async (d: Uint8Array) => d) };
    internal.writeSocket = vi.fn(async () => {});
    const keys = {
      ivClientToServer: new Uint8Array(16).fill(0x11),
      ivServerToClient: new Uint8Array(16).fill(0x22),
      encKeyClientToServer: new Uint8Array(16).fill(0x33),
      encKeyServerToClient: new Uint8Array(16).fill(0x44),
      integrityKeyC2S: new Uint8Array(32).fill(0x55),
      integrityKeyS2C: new Uint8Array(32).fill(0x66),
    };
    internal.handleECDHReply = vi.fn(async () => { await internal.sendNewKeys(keys); });

    // Valid KEXINIT payload from server
    const proposal = parseKEXInit(KEXInitBuilder.build());
    const serverKexPayload = concat(Uint8Array.of(20), new Uint8Array(16), ...[
      proposal.kexAlgorithms.join(','), proposal.hostKeyAlgorithms.join(','),
      'aes128-ctr', 'aes128-ctr', 'hmac-sha2-256', 'hmac-sha2-256', 'none', 'none', '', '',
    ].map(encodeString), new Uint8Array(5));

    // Step 1: Server sends KEXINIT during ready state
    await internal.handlePacket({
      length: serverKexPayload.length,
      paddingLength: 0,
      payload: serverKexPayload,
    });

    expect(internal.isRekeying).toBe(true);
    expect(internal.state).toBe('rekey');
    expect(internal.isReady()).toBe(true); // isReady() reports true during rekeying to avoid false disconnects
    expect(internal.activeCipherC2S.aead).toBe(true);
    expect(internal.activeCipherS2C.aead).toBe(true);
    const applicationSend = internal.sendEncrypted(Uint8Array.of(2));
    await internal.sendPacketReply(Uint8Array.of(82));
    await internal.sendKeepalive();
    expect(internal.writeSocket).toHaveBeenCalledTimes(2);

    // Step 2: Server sends ECDH reply
    await internal.handlePacket({
      length: 1,
      paddingLength: 0,
      payload: new Uint8Array([31]), // SSH_MSG_KEX_ECDH_REPLY
    });
    expect(internal.handleECDHReply).toHaveBeenCalled();
    expect(internal.writeSocket).toHaveBeenCalledTimes(3);
    expect(internal.activeCipherC2S.aead).toBe(false);
    expect(internal.activeCipherS2C.aead).toBe(true);

    // Step 3: Server sends NEWKEYS
    await internal.handlePacket({
      length: 1,
      paddingLength: 0,
      payload: new Uint8Array([21]), // SSH_MSG_NEWKEYS
    });

    // Successfully completes rekeying and restores to ready state
    expect(internal.isRekeying).toBe(false);
    expect(internal.state).toBe('ready');
    await applicationSend;
    expect(internal.writeSocket).toHaveBeenCalledTimes(5);
    expect(internal.activeCipherC2S.aead).toBe(false);
    expect(internal.activeCipherS2C.aead).toBe(false);
    expect(internal.pendingReceiveKeys).toBeNull();
    expect(keys.encKeyClientToServer.every(byte => byte === 0)).toBe(true);
    expect(ws.close).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });
});
