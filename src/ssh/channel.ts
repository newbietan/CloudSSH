import {
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_OPEN,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
} from '../types';
import { encodeString, readUint32, writeUint32 } from './utils';

const SESSION_FIELD = encodeString('session');
const DIRECT_TCPIP_FIELD = encodeString('direct-tcpip');
const PTY_REQ_FIELD = encodeString('pty-req');
const SHELL_FIELD = encodeString('shell');
const SUBSYSTEM_FIELD = encodeString('subsystem');
const EXEC_FIELD = encodeString('exec');
const XTERM_256COLOR_FIELD = encodeString('xterm-256color');
const WINDOW_CHANGE_FIELD = encodeString('window-change');
const EMPTY_TERMINAL_MODES_FIELD = encodeString(new Uint8Array([0]));
const UINT32_MAX = 0xffffffff;

export interface ChannelDataChunk {
  source: Uint8Array;
  sourceOffset: number;
  bytesConsumed: number;
  payloadLength: number;
}

function writeBytes(target: Uint8Array, offset: number, source: Uint8Array): number {
  target.set(source, offset);
  return offset + source.length;
}

/** RFC 4254 §5.1: 默认直连 TCP 模式单包最大载荷上限 (32KB)，满血最高吞吐 */
export const SSH_CHANNEL_DEFAULT_MAX_PACKET_SIZE = 32768;

/**
 * RFC 4254 §5.1: 隧道模式 SSH 通道载荷上限（16KiB）。
 * 这不含 SSH/加密开销；cloudflared 的 16KiB 消息边界由 tunnel-stream.ts 在加密后分帧保护。
 */
export const SSH_CHANNEL_TUNNEL_MAX_PACKET_SIZE = 16384;

/** 兼容别名：默认直连上限 */
export const SSH_CHANNEL_MAX_PACKET_SIZE = SSH_CHANNEL_DEFAULT_MAX_PACKET_SIZE;

export class SSHChannel {
  private localChannelID: number = 0;
  private remoteChannelID: number = 0;
  private openConfirmed = false;
  private localWindowSize: number = 2097152;
  private remoteWindowSize: number = 0;
  private maxPacketSize: number = SSH_CHANNEL_DEFAULT_MAX_PACKET_SIZE;
  private pendingLocalWindowAdjustBytes: number = 0;
  private eofSent: boolean = false;
  private closed: boolean = false;

  constructor(maxPacketSize: number = SSH_CHANNEL_DEFAULT_MAX_PACKET_SIZE) {
    this.maxPacketSize = maxPacketSize;
  }

  getMaxPacketSize(): number {
    return this.maxPacketSize;
  }

  getLocalChannelID(): number {
    return this.localChannelID;
  }

  getRemoteChannelID(): number {
    return this.remoteChannelID;
  }

  // Zero is a valid remote ID. Only OPEN_CONFIRMATION assigns it.
  isOpenConfirmed(): boolean {
    return this.openConfirmed;
  }

  isClosed(): boolean {
    return this.closed;
  }

  buildOpenSession(channelID: number = 0): Uint8Array {
    this.localChannelID = channelID;

    const payload = new Uint8Array(1 + SESSION_FIELD.length + 12);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_OPEN;
    offset = writeBytes(payload, offset, SESSION_FIELD);
    writeUint32(payload, offset, this.localChannelID);
    offset += 4;
    writeUint32(payload, offset, this.localWindowSize);
    offset += 4;
    writeUint32(payload, offset, this.maxPacketSize);
    return payload;
  }

  /** RFC 4254 §7.2: request a TCP connection from the SSH server. */
  buildOpenDirectTcpip(
    channelID: number,
    host: string,
    port: number,
    originHost: string = '127.0.0.1',
    originPort: number = 0
  ): Uint8Array {
    this.localChannelID = channelID;
    const hostField = encodeString(host);
    const originHostField = encodeString(originHost);
    const payload = new Uint8Array(
      1 + DIRECT_TCPIP_FIELD.length + 12 + hostField.length + 4 + originHostField.length + 4
    );
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_OPEN;
    offset = writeBytes(payload, offset, DIRECT_TCPIP_FIELD);
    writeUint32(payload, offset, this.localChannelID);
    offset += 4;
    writeUint32(payload, offset, this.localWindowSize);
    offset += 4;
    writeUint32(payload, offset, this.maxPacketSize);
    offset += 4;
    offset = writeBytes(payload, offset, hostField);
    writeUint32(payload, offset, port);
    offset += 4;
    offset = writeBytes(payload, offset, originHostField);
    writeUint32(payload, offset, originPort);
    return payload;
  }

  handleOpenConfirmation(payload: Uint8Array): void {
    if (payload.length < 17) {
      throw new Error(`Truncated SSH channel open confirmation (${payload.length} bytes)`);
    }
    let offset = 1;
    offset += 4;
    this.remoteChannelID = readUint32(payload, offset);
    this.openConfirmed = true;
    offset += 4;
    this.remoteWindowSize = readUint32(payload, offset);
    offset += 4;
    const serverMaxPacket = readUint32(payload, offset);
    if (serverMaxPacket > 0) {
      this.maxPacketSize = Math.min(this.maxPacketSize, serverMaxPacket);
    }
  }

  buildPTYRequest(cols: number, rows: number): Uint8Array {
    const payload = new Uint8Array(
      1 +
        4 +
        PTY_REQ_FIELD.length +
        1 +
        XTERM_256COLOR_FIELD.length +
        16 +
        EMPTY_TERMINAL_MODES_FIELD.length
    );
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, PTY_REQ_FIELD);
    payload[offset++] = 0x01;
    offset = writeBytes(payload, offset, XTERM_256COLOR_FIELD);
    writeUint32(payload, offset, cols);
    offset += 4;
    writeUint32(payload, offset, rows);
    offset += 4;
    writeUint32(payload, offset, 0);
    offset += 4;
    writeUint32(payload, offset, 0);
    offset += 4;
    writeBytes(payload, offset, EMPTY_TERMINAL_MODES_FIELD);
    return payload;
  }

  buildShellRequest(): Uint8Array {
    const payload = new Uint8Array(1 + 4 + SHELL_FIELD.length + 1);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, SHELL_FIELD);
    payload[offset] = 0x01;
    return payload;
  }

  buildSubsystemRequest(subsystem: string): Uint8Array {
    const name = encodeString(subsystem);
    const payload = new Uint8Array(1 + 4 + SUBSYSTEM_FIELD.length + 1 + name.length);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, SUBSYSTEM_FIELD);
    payload[offset++] = 0x01; // want_reply = true
    writeBytes(payload, offset, name);
    return payload;
  }

  buildExecRequest(command: string): Uint8Array {
    const cmdBytes = encodeString(command);
    const payload = new Uint8Array(1 + 4 + EXEC_FIELD.length + 1 + cmdBytes.length);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, EXEC_FIELD);
    payload[offset++] = 0x01; // want_reply = true
    writeBytes(payload, offset, cmdBytes);
    return payload;
  }

  buildEof(): Uint8Array {
    this.eofSent = true;
    const payload = new Uint8Array(5);
    payload[0] = SSH_MSG_CHANNEL_EOF;
    writeUint32(payload, 1, this.remoteChannelID);
    return payload;
  }

  buildClose(): Uint8Array {
    this.closed = true;
    const payload = new Uint8Array(5);
    payload[0] = SSH_MSG_CHANNEL_CLOSE;
    writeUint32(payload, 1, this.remoteChannelID);
    return payload;
  }

  takeChannelDataChunk(data: Uint8Array, offset: number = 0): ChannelDataChunk | null {
    const bytesAvailable = data.length - offset;
    if (bytesAvailable <= 0) {
      return null;
    }

    const bytesToSend = Math.min(bytesAvailable, this.maxPacketSize, this.remoteWindowSize);
    if (bytesToSend <= 0) {
      return null;
    }

    this.remoteWindowSize -= bytesToSend;
    return {
      source: data,
      sourceOffset: offset,
      bytesConsumed: bytesToSend,
      payloadLength: 9 + bytesToSend,
    };
  }

  writeChannelDataPayload(
    target: Uint8Array,
    offset: number,
    source: Uint8Array,
    sourceOffset: number,
    sourceLength: number
  ): void {
    target[offset] = SSH_MSG_CHANNEL_DATA;
    writeUint32(target, offset + 1, this.remoteChannelID);
    writeUint32(target, offset + 5, sourceLength);
    target.set(source.subarray(sourceOffset, sourceOffset + sourceLength), offset + 9);
  }

  handleWindowAdjust(payload: Uint8Array): number {
    if (payload.length < 9) {
      throw new Error(`Truncated SSH window adjust (${payload.length} bytes)`);
    }
    const recipientChannelID = readUint32(payload, 1);
    if (recipientChannelID !== this.localChannelID) {
      return 0;
    }

    const bytesToAdd = readUint32(payload, 5);
    this.remoteWindowSize = Math.min(UINT32_MAX, this.remoteWindowSize + bytesToAdd);
    return bytesToAdd;
  }

  handleChannelData(payload: Uint8Array): Uint8Array {
    if (payload.length < 9) {
      throw new Error(`Truncated SSH channel data (${payload.length} bytes)`);
    }
    let offset = 1;
    offset += 4;
    const dataLen = readUint32(payload, offset);
    offset += 4;
    if (dataLen > payload.length - offset) {
      throw new Error(`Truncated SSH channel data payload (${dataLen} > ${payload.length - offset})`);
    }
    return payload.subarray(offset, offset + dataLen);
  }

  buildWindowChange(cols: number, rows: number): Uint8Array {
    const payload = new Uint8Array(1 + 4 + WINDOW_CHANGE_FIELD.length + 1 + 16);
    let offset = 0;
    payload[offset++] = SSH_MSG_CHANNEL_REQUEST;
    writeUint32(payload, offset, this.remoteChannelID);
    offset += 4;
    offset = writeBytes(payload, offset, WINDOW_CHANGE_FIELD);
    payload[offset++] = 0x00;
    writeUint32(payload, offset, cols);
    offset += 4;
    writeUint32(payload, offset, rows);
    offset += 4;
    writeUint32(payload, offset, 0);
    offset += 4;
    writeUint32(payload, offset, 0);
    return payload;
  }

  buildWindowAdjust(bytesToAdd: number): Uint8Array {
    const payload = new Uint8Array(9);
    payload[0] = SSH_MSG_CHANNEL_WINDOW_ADJUST;
    writeUint32(payload, 1, this.remoteChannelID);
    writeUint32(payload, 5, bytesToAdd);
    return payload;
  }

  queueLocalWindowAdjust(bytesToAdd: number, threshold: number): number | null {
    this.pendingLocalWindowAdjustBytes += bytesToAdd;
    if (this.pendingLocalWindowAdjustBytes < threshold) {
      return null;
    }

    const adjustBytes = this.pendingLocalWindowAdjustBytes;
    this.pendingLocalWindowAdjustBytes = 0;
    return adjustBytes;
  }
}
