import { emptyAgentSessionState, MAX_AGENT_RESUME_CLIENT_BYTES } from '../agent-session-state';
import { isHostKeyFingerprint } from '../known-hosts-schema';
import { LOCAL_AGENT_LEASE_MS } from '../local-protocol';
import { MCP_CONTEXT_TTL_MS } from '../mcp-schema';
import { isDetectedOS } from '../os-key';
import { MAX_SFTP_ARCHIVE_PATH_BYTES, utf8ByteLength } from '../sftp-download-policy';
import { decodeRouteHandoff, encodeRouteHandoff, MAX_ROUTE_TAIL_BYTES } from '../route-handoff';
import {
  type CipherSpec,
  getCipherSpec,
  getMacAlgorithmsForCipher,
  getMacSpec,
  hostKeyAlgorithmsForType,
  hostKeyTypeForAlgorithm,
  isCurve25519KEXAlgorithm,
  KEX_ALGORITHM_ECDH_NISTP256,
  normalizeHostKeyType,
  SUPPORTED_HOST_KEY_ALGORITHMS,
} from '../ssh/algorithms';
import { SSHAuth } from '../ssh/auth';
import {
  type ChannelDataChunk,
  SSH_CHANNEL_DEFAULT_MAX_PACKET_SIZE,
  SSH_CHANNEL_TUNNEL_MAX_PACKET_SIZE,
  SSHChannel,
} from '../ssh/channel';
import {
  SSHAESCTRCipher,
  SSHAESGCMCipher,
  SSHHMAC,
} from '../ssh/crypto';
import { SshExecError } from '../ssh/exec-error';
import {
  assertHostKeyAlgorithm,
  fingerprintHostKey,
  parsePresentedHostKey,
  type PresentedHostKey,
  verifySSHSignature,
} from '../ssh/host-key';
import {
  filterExtInfo,
  KEXInitBuilder,
  negotiate,
  parseKEXInit,
  parseServerSigAlgs,
} from '../ssh/kex';
import { Curve25519KeyExchange, type Curve25519KeyPair } from '../ssh/kex-curve25519';
import { ECDHKeyExchange } from '../ssh/kex-ecdh';
import { KeyDerivation } from '../ssh/keys';
import { nextSequenceNumber, SSHPacketBuilder, SSHPacketParser } from '../ssh/packet';
import { SSHTransport } from '../ssh/transport';
import { concat, encodeString, readUint32 } from '../ssh/utils';
import type { Env } from '../types';
import { normalizeResponseDiagnostics, responseErrorDebugMessage } from '../agent-response-diagnostics';
import { DetachedSessionBuffer } from './ssh-detached-buffer';
import { KeyboardInteractiveAuthHandler, type PendingAuthChallenge } from './ssh-interactive-auth';
import { parseIdleTimeout } from './idle-timeout';
import { ShareAuditWriter } from './share-audit-writer';
import { TerminalOutputGuard } from './terminal-output-guard';
import {
  normalizeTerminalSize,
  type SessionKeys,
  type SSHSessionPolicy,
  SSH_MSG_CHANNEL_CLOSE,
  SSH_MSG_CHANNEL_DATA,
  SSH_MSG_CHANNEL_EOF,
  SSH_MSG_CHANNEL_EXTENDED_DATA,
  SSH_MSG_CHANNEL_FAILURE,
  SSH_MSG_CHANNEL_OPEN_CONFIRMATION,
  SSH_MSG_CHANNEL_OPEN_FAILURE,
  SSH_MSG_CHANNEL_REQUEST,
  SSH_MSG_CHANNEL_SUCCESS,
  SSH_MSG_CHANNEL_WINDOW_ADJUST,
  SSH_MSG_DEBUG,
  SSH_MSG_DISCONNECT,
  SSH_MSG_EXT_INFO,
  SSH_MSG_GLOBAL_REQUEST,
  SSH_MSG_IGNORE,
  SSH_MSG_KEX_ECDH_REPLY,
  SSH_MSG_KEXINIT,
  SSH_MSG_NEWKEYS,
  SSH_MSG_REQUEST_FAILURE,
  SSH_MSG_REQUEST_SUCCESS,
  SSH_MSG_SERVICE_ACCEPT,
  SSH_MSG_SERVICE_REQUEST,
  SSH_MSG_UNIMPLEMENTED,
  SSH_MSG_USERAUTH_FAILURE,
  SSH_MSG_USERAUTH_INFO_REQUEST,
  SSH_MSG_USERAUTH_SUCCESS,
  type SSHConnectionConfig,
  type SSHPacket,
  type TerminalSize,
} from '../types';
import { AgentCore } from './agent/core';
import { AgentExecChannel } from './agent/exec-channel';
import { TerminalContext } from './agent/terminal-context';
import type { AgentMemoryProvider } from './agent/types';
import { createAgentMemoryProvider } from './agent/memory-provider';
import { DirectTcpipStream } from './direct-tcpip-stream';
import { detectAndPersistRemoteOS } from './os-detect';
import { SFTPHandler } from './sftp-handler';

const LOCAL_WINDOW_ADJUST_THRESHOLD = 512 * 1024;
const KEEPALIVE_REQUEST = concat(
  Uint8Array.of(SSH_MSG_GLOBAL_REQUEST),
  encodeString('keepalive@openssh.com'),
  Uint8Array.of(1) // want_reply
);
const KEEPALIVE_INTERVAL_MS = 25_000;
const MAX_DEFERRED_REKEY_REPLIES = 128;
const KEEPALIVE_REPLY_TIMEOUT_MS = 10_000;
const MAX_KEEPALIVE_FAILURES = 3;
const MAX_PARTIAL_AUTHENTICATION_STAGES = 8;
// Socket 写超时（write deadline）：弱网 TCP 半开时 write() 可能永不 settle，
// 超时即关闭底层 socket 会拒绝所有 pending 写，读循环随之走正常 close() 流程。
// 放宽至 60 秒，避免大文件连续写入或磁盘刷盘停顿引发误杀断连。
const SOCKET_WRITE_TIMEOUT_MS = 60_000;
// 被动存活看门狗：只依据最后入站数据时间戳（不依赖可能挂死的写路径），
// 链路死亡时可靠地终结僵尸会话。keepalive 每 25s 触发一次服务器应答，
// 60s 宽限 > 2 个 keepalive 周期，正常会话不会误杀。
const IDLE_WATCHDOG_CHECK_MS = 10_000;
const IDLE_WATCHDOG_GRACE_MS = 60_000;
// 浏览器→服务器终端输入队列上限：浏览器卡死时防止 channelDataQueue 无界堆积。
const MAX_INPUT_QUEUE_BYTES = 4 * 1024 * 1024;
const MAX_SFTP_CONTROL_CHARS = 4 * 1024 * 1024; // Includes multi-selection archive requests.
const MAX_CANCELLED_OPENS = 64;

function validSftpPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    value.length <= MAX_SFTP_ARCHIVE_PATH_BYTES && utf8ByteLength(value) <= MAX_SFTP_ARCHIVE_PATH_BYTES;
}

function validSftpPaths(msg: Record<string, unknown>): boolean {
  switch (msg.type) {
    case 'sftp_list':
      return msg.path === undefined || msg.path === '' || validSftpPath(msg.path);
    case 'sftp_rename':
      return validSftpPath(msg.oldPath) && validSftpPath(msg.newPath);
    case 'sftp_stat':
    case 'sftp_download':
    case 'sftp_edit_read':
    case 'sftp_upload_start':
    case 'sftp_delete':
    case 'sftp_mkdir':
    case 'sftp_rmdir':
      return validSftpPath(msg.path);
    default:
      // Archive entries have their own stricter absolute-path and aggregate budgets.
      return true;
  }
}
const MAX_SSH_VERSION_PREAMBLE_BYTES = 64 * 1024;
const MAX_SSH_IDENTIFICATION_BYTES = 255; // RFC 4253 §4.2, including CRLF.

function packetString(payload: Uint8Array, offset: number): Uint8Array {
  if (payload.length < offset + 4) throw new Error('Truncated SSH string length');
  const start = offset + 4;
  const length = readUint32(payload, offset);
  if (length > payload.length - start) throw new Error('Truncated SSH string');
  return payload.subarray(start, start + length);
}

type ActiveAuthMethod = 'none' | 'password' | 'publickey' | 'keyboard-interactive';

interface KeepaliveProbe {
  sequence: number | null; // null while queued: no reply can belong to this probe yet.
  sentAt: number;
  timeout?: ReturnType<typeof setTimeout>;
}

interface DirectionKeys {
  cipher: SSHAESGCMCipher | SSHAESCTRCipher;
  mac: SSHHMAC | null;
  spec: CipherSpec;
}

/** A terminal probe checks its message transport, not SSH activity or authentication. */
export function terminalPong(id: unknown): string {
  const valid = typeof id === 'string' && id.length > 0 && id.length <= 128;
  return JSON.stringify(valid ? { type: 'pong', id } : { type: 'pong' });
}

/** Browser sockets and headless operation sinks share only lifecycle notifications. */
export type SSHSessionClient = Pick<WebSocket, 'send' | 'close' | 'readyState'>;

// Replaced only in the standalone engine build, never selected from client data.
declare const __CLOUDSSH_LOCAL_ENGINE__: boolean;

export interface SSHSessionOptions {
  /** Isolated public route: obtain a single userauth packet bound to the verified first KEX. */
  routeAuthentication?: (proof: {
    hostKey: Uint8Array; signature: Uint8Array; hash: Uint8Array; algorithms: string[];
  }) => Promise<Uint8Array>;
  /** Password route only. Seal the post-auth transport before returning; bytes are then wiped. */
  onRouteHandoff?: (state: Uint8Array) => Promise<void>;
  /** Optional first-contact gate, after signature verification but before user authentication. */
  confirmFirstHostKey?: (fingerprint: string, keyType: string) => Promise<boolean>;
  /** Tunnel hops authenticate without allocating a PTY, Shell, SFTP, or Agent. */
  openShellOnAuth?: boolean;
  /** Only the final nested session owns the browser WebSocket lifecycle. */
  ownsWebSocket?: boolean;
  /** Share routes disable interactive prompts on every jump hop as well as the target. */
  allowKeyboardInteractive?: boolean;
  /** Read-only clients (including share hops and MCP) cannot create or replace pins. */
  allowHostKeyMutation?: boolean;
  /** Keeps final audit writes alive after a WebSocket/SSH close event returns. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * 可选用户无操作空闲超时（毫秒）。
   * 未传入时从 env.IDLE_TIMEOUT 解析，默认 30 分钟；0 表示禁用。
   */
  idleTimeoutMs?: number;
  /** Cloudflare PoP 数据中心标识（如 HKG、SJC 等） */
  colo?: string;
  /** 周期性测量到远端 SSH 主机 RTT 后的回调，便于 DO 同步更新基线缓存 */
  onRttUpdated?: (latency: number, colo: string) => void;
}

export class SSHSession {
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder();
  private readonly terminalContextDecoder = new TextDecoder();
  private ws: SSHSessionClient;
  private mcpContextExpiresAt = 0;
  private sftpWs: SSHSessionClient | null = null;
  private readonly confirmFirstHostKey?: SSHSessionOptions['confirmFirstHostKey'];
  private readonly routeAuthentication?: SSHSessionOptions['routeAuthentication'];
  private readonly onRouteHandoff?: SSHSessionOptions['onRouteHandoff'];
  private readonly routePin?: string;
  private routeRekeyKeys: SessionKeys | null = null;
  private routeHostProof?: { hostKey: Uint8Array; signature: Uint8Array };
  private routePacket?: Uint8Array;
  private socket: any;
  private config: SSHConnectionConfig;
  private sftpAttachUrl?: string;

  private transport: SSHTransport;
  private packetParser: SSHPacketParser;
  private channels: Map<number, SSHChannel> = new Map();
  private shellChannel: SSHChannel;
  private nextChannelID: number = 1; // Start from 1, shellChannel uses 0
  private sftpHandler: SFTPHandler | null = null;
  // 按 SFTP 连接独立维护控制队列与计数，避免换连时被旧连接的慢校验/审计阻塞或错扣配额。
  private sftpQueue: { tail: Promise<void>; tasks: number; chars: number } = {
    tail: Promise.resolve(),
    tasks: 0,
    chars: 0,
  };
  private get sftpTaskQueue(): Promise<void> {
    return (this.sftpQueue ??= { tail: Promise.resolve(), tasks: 0, chars: 0 }).tail;
  }
  private set sftpTaskQueue(tail: Promise<void>) {
    (this.sftpQueue ??= { tail: Promise.resolve(), tasks: 0, chars: 0 }).tail = tail;
  }
  private readonly cancelledOpens = new Set<number>();
  private encryptCipher: SSHAESGCMCipher | SSHAESCTRCipher | null = null;
  private decryptCipher: SSHAESGCMCipher | SSHAESCTRCipher | null = null;
  private encryptMac: SSHHMAC | null = null;
  private decryptMac: SSHHMAC | null = null;
  private activeCipherC2S = getCipherSpec('aes128-gcm@openssh.com');
  private activeCipherS2C = getCipherSpec('aes128-gcm@openssh.com');
  private pendingReceiveKeys: DirectionKeys | null = null;

  private seqNumSend: number = 0;
  private sessionID: Uint8Array | null = null;
  private socketWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private sendMutex: Promise<void> = Promise.resolve();
  private sendMutexPendingCount: number = 0;
  private channelDataQueue: (Uint8Array | undefined)[] = [];
  private channelDataQueueHead: number = 0;
  private channelDataQueueOffset: number = 0;
  private channelDataQueueBytes: number = 0;
  private channelDataFlushInProgress: boolean = false;

  private kexInitLocal: Uint8Array | null = null;
  private kexInitRemote: Uint8Array | null = null;

  private negotiatedKexAlgorithm: string | null = null;
  private negotiatedHostKeyAlgorithm: string | null = null;
  private acceptedHostKeyFingerprint: string | null = null;
  private ecdhKeyPair: CryptoKeyPair | null = null;
  private curve25519KeyPair: Curve25519KeyPair | null = null;
  private kexRawPublicKey: Uint8Array | null = null;

  /**
   * 服务端通过 SSH_MSG_EXT_INFO 公告的 server-sig-algs 列表（RFC 8332）。
   * 客户端公钥认证时据此选择 RSA 签名算法。为空数组表示未收到（含不支持 ext-info 的旧服务器）。
   */
  private serverSigAlgs: string[] = [];

  /** 当前认证方式用于区分 msg 60 在 publickey/password/RFC 4256 中的不同语义。 */
  private activeAuthMethod: ActiveAuthMethod | null = null;
  private attemptedAuthMethods: Set<ActiveAuthMethod> = new Set();
  private partialAuthenticationStages: number = 0;
  private readonly interactiveAuth: KeyboardInteractiveAuthHandler;

  get pendingAuthChallenge(): PendingAuthChallenge | null {
    return this.interactiveAuth.pendingAuthChallenge;
  }
  set pendingAuthChallenge(challenge: PendingAuthChallenge | null) {
    this.interactiveAuth.pendingAuthChallenge = challenge;
  }
  get keyboardInteractiveRounds(): number {
    return this.interactiveAuth.keyboardInteractiveRounds;
  }
  set keyboardInteractiveRounds(rounds: number) {
    this.interactiveAuth.keyboardInteractiveRounds = rounds;
  }

  private state:
    | 'connecting'
    | 'restoring'
    | 'route-rekey'
    | 'handed-off'
    | 'version'
    | 'kex'
    | 'auth'
    | 'tunnel-ready'
    | 'shell'
    | 'shell-requested'
    | 'ready'
    | 'rekey' = 'connecting';
  private isRekeying: boolean = false;
  private previousStateBeforeRekey: 'ready' | 'tunnel-ready' = 'ready';
  private rekeyWaiters: Array<() => void> = [];
  private deferredRekeyReplies: Uint8Array[] = [];
  private hostKeyFingerprint: string = '';
  private hostKeyType: string = 'unknown';

  private versionRawBuffer: Uint8Array = new Uint8Array(0);
  private versionPreambleBytes = 0;
  private negotiatedCipherC2S: string = 'aes128-gcm@openssh.com';
  private negotiatedCipherS2C: string = 'aes128-gcm@openssh.com';
  private negotiatedMacC2S: string = 'none';
  private negotiatedMacS2C: string = 'none';

  private keepaliveInterval: ReturnType<typeof setInterval> | null = null;
  private keepaliveFailCount = 0;
  private keepaliveProbe: KeepaliveProbe | null = null;
  private colo: string = 'UNKNOWN';
  private readonly onRttUpdated?: (latency: number, colo: string) => void;
  private lastPacketAt: number = Date.now();
  private lastUserActivityAt: number = Date.now();
  private idleWarningEmitted: boolean = false;
  private readonly idleTimeoutMs: number;
  private idleWatchdogInterval: ReturnType<typeof setInterval> | null = null;
  private shellReadyTimeout: ReturnType<typeof setTimeout> | null = null;
  private readonly channelMaxPacketSize: number;
  private terminalSize: TerminalSize = { cols: 120, rows: 40 };
  private debugMode: boolean = false;

  // Agent integration
  private terminalContext: TerminalContext = new TerminalContext();
  private agentCore: AgentCore | null = null;
  private localAgentActiveUntil = 0;
  private activeExecChannels: Map<number, AgentExecChannel> = new Map();
  private directTcpipStreams: Map<number, DirectTcpipStream> = new Map();
  private pendingDirectTcpip: Map<
    number,
    {
      resolve: (stream: DirectTcpipStream) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
      subsystem?: boolean;
    }
  > = new Map();
  private channelWindowWaiters: Map<number, Array<() => void>> = new Map();
  private pendingAgentConfirmation: {
    id: string;
    command: string;
    reason: string;
    resolve: (approved: boolean) => void;
    signal?: AbortSignal;
    onAbort: () => void;
  } | null = null;
  private env: Env | null = null;
  private userId: string | null = null;
  private githubId: string | null = null;
  private osDetectInProgress: boolean = false;
  private readonly shareAuditor: ShareAuditWriter;
  private get shareAuditStarted(): boolean {
    return this.shareAuditor.isStarted();
  }
  private set shareAuditStarted(started: boolean) {
    if (started) this.shareAuditor.start();
  }
  private shareSessionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private shareExpiryWarningTimer: ReturnType<typeof setTimeout> | null = null;
  private sftpAuditContext = new Map<string, Record<string, unknown>>();
  private readonly openShellOnAuth: boolean;
  private readonly ownsWebSocket: boolean;
  private readonly allowKeyboardInteractive: boolean;
  private readonly allowHostKeyMutation: boolean;
  private readonly waitUntil?: (promise: Promise<unknown>) => void;
  private authenticatedResolve!: () => void;
  private authenticatedReject!: (error: Error) => void;
  private readonly authenticatedPromise: Promise<void>;
  private authenticatedSettled = false;
  private closed = false;
  private readonly detachedBuffer = new DetachedSessionBuffer();
  private outputFlowAnnounced = false;
  private readonly terminalOutputGuard = new TerminalOutputGuard(() => {
    this.closeForOutputBacklog();
  });

  get detachedBufferBytes(): number {
    return this.detachedBuffer.detachedBufferBytes;
  }
  set detachedBufferBytes(bytes: number) {
    this.detachedBuffer.setDetachedBufferBytes(bytes);
  }
  get unadjustedDetachedBytes(): number {
    return this.detachedBuffer.unadjustedDetachedBytes;
  }
  set unadjustedDetachedBytes(bytes: number) {
    this.detachedBuffer.setUnadjustedDetachedBytes(bytes);
  }
  get detachedOutputBuffer(): Uint8Array[] {
    return this.detachedBuffer.detachedOutputBuffer;
  }
  set detachedOutputBuffer(buffer: Uint8Array[]) {
    this.detachedBuffer.setOutputBuffer(buffer);
  }

  constructor(
    ws: SSHSessionClient,
    socket: any,
    config: SSHConnectionConfig,
    debugMode: boolean = false,
    sftpAttachUrl?: string,
    env?: Env,
    userId?: string,
    githubId?: string,
    options: SSHSessionOptions = {}
  ) {
    this.ws = ws;
    this.socket = socket;
    this.config = config;
    this.debugMode = debugMode;
    this.sftpAttachUrl = sftpAttachUrl;
    this.env = env || null;
    this.userId = userId || null;
    this.githubId = githubId || null;
    this.openShellOnAuth = options.openShellOnAuth !== false;
    this.ownsWebSocket = options.ownsWebSocket !== false;
    this.confirmFirstHostKey = options.confirmFirstHostKey;
    this.routeAuthentication = options.routeAuthentication;
    this.onRouteHandoff = options.onRouteHandoff;
    this.routePin = config.expectedFingerprint;
    this.allowKeyboardInteractive = options.allowKeyboardInteractive !== false;
    this.allowHostKeyMutation = !this.onRouteHandoff && options.allowHostKeyMutation !== false &&
      config.sessionPolicy?.allowHostKeyMutation !== false;
    this.waitUntil = options.waitUntil;
    this.colo = options.colo || 'UNKNOWN';
    this.onRttUpdated = options.onRttUpdated;
    this.idleTimeoutMs =
      options.idleTimeoutMs !== undefined
        ? options.idleTimeoutMs
        : parseIdleTimeout(this.env?.IDLE_TIMEOUT);
    this.authenticatedPromise = new Promise<void>((resolve, reject) => {
      this.authenticatedResolve = resolve;
      this.authenticatedReject = reject;
    });
    void this.authenticatedPromise.catch(() => {});

    this.transport = new SSHTransport();
    this.packetParser = new SSHPacketParser();
    this.channelMaxPacketSize =
      this.config.transportType === 'cf_tunnel'
        ? SSH_CHANNEL_TUNNEL_MAX_PACKET_SIZE
        : SSH_CHANNEL_DEFAULT_MAX_PACKET_SIZE;
    this.shellChannel = new SSHChannel(this.channelMaxPacketSize);
    this.channels.set(0, this.shellChannel);
    this.updateTerminalSize(config.cols, config.rows);

    this.shareAuditor = new ShareAuditWriter({
      env: this.env || undefined,
      sessionPolicy: config.sessionPolicy,
      waitUntil: options.waitUntil,
      onFatalAuditFailure: (msg) => {
        if (!this.closed) {
          this.sendError(msg, 'share_audit_unavailable');
          this.close(true);
        }
      },
    });

    this.interactiveAuth = new KeyboardInteractiveAuthHandler({
      getState: () => this.state,
      getActiveAuthMethod: () => this.activeAuthMethod,
      resetActiveAuthMethod: () => {
        this.activeAuthMethod = null;
      },
      getConfig: () => this.config,
      sendWebSocketJSON: (msg) => {
        this.ws.send(JSON.stringify(msg));
      },
      sendEncrypted: (payload) => this.sendEncrypted(payload),
      sendStatus: (msg, code) => this.sendStatus(msg, code),
      sendError: (msg, code) => this.sendError(msg, code),
      sendDebug: (msg) => this.sendDebug(msg),
      failAuthentication: (msg, code) => this.failAuthentication(msg, code),
      close: (normal) => this.close(normal),
    });
  }

  async startHandshake(): Promise<void> {
    if (this.closed || this.state !== 'connecting') throw new Error('SSH session already started');
    if (
      this.onRouteHandoff &&
      (this.routeAuthentication || this.config.authMethod !== 'password' ||
        !isHostKeyFingerprint(this.routePin) || this.routePin !== this.config.expectedFingerprint)
    ) {
      this.close(true);
      throw new Error('Invalid SSH password route');
    }
    this.sendStatus('正在交换版本信息...', 'version_exchange');
    if (!this.onRouteHandoff) this.sendSFTPAttachUrl();
    this.state = 'version';

    await this.writeSocket(this.textEncoder.encode('SSH-2.0-CloudSSH_1.0\r\n'));

    this.startReading();
  }

  /** Isolated engine only: consumes the unsealed state, never a terminal message. */
  async startFromRouteHandoff(state: Uint8Array): Promise<void> {
    if (this.closed || this.state !== 'connecting' || this.onRouteHandoff || this.routeAuthentication) {
      state.fill(0);
      throw new Error('SSH route requires a fresh session');
    }
    this.state = 'restoring';
    this.clearCredentials();
    try {
      try {
        const route = decodeRouteHandoff(state, this.routePin);
        this.transport.handleVersionExchange(`${route.peerVersion}\r\n`);
        this.hostKeyType = route.hostKeyType;
        this.acceptedHostKeyFingerprint = this.hostKeyFingerprint = route.fingerprint;
        this.sessionID = route.keys.sessionID;
        this.negotiatedCipherC2S = route.cipherC2S;
        this.negotiatedCipherS2C = route.cipherS2C;
        this.negotiatedMacC2S = route.macC2S;
        this.negotiatedMacS2C = route.macS2C;
        this.seqNumSend = route.sendSequence;
        this.packetParser = new SSHPacketParser(route.receiveSequence);
        this.packetParser.feed(route.tail);
        const { send, receive } = await this.initKeys(route.keys);
        this.requireRoutePin();
        this.activateSendKeys(send);
        this.pendingReceiveKeys = receive;
        this.activateReceiveKeys();
      } finally {
        state.fill(0);
      }
      this.sendSFTPAttachUrl();
      await this.enterAuthenticatedSession();
      if (this.packetParser.getBufferLength()) await this.processPackets();
      if (!this.closed) void this.startReading();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private requireRoutePin(): void {
    if (
      this.closed || !isHostKeyFingerprint(this.routePin) ||
      this.routePin !== this.config.expectedFingerprint ||
      this.routePin !== this.acceptedHostKeyFingerprint ||
      this.routePin !== this.hostKeyFingerprint
    ) {
      throw new Error('SSH route host key not verified');
    }
  }

  waitUntilAuthenticated(): Promise<void> {
    return this.authenticatedPromise;
  }

  belongsToShare(shareId: string): boolean {
    return (
      this.config.sessionPolicy?.source === 'share' && this.config.sessionPolicy.shareId === shareId
    );
  }

  /** Open an RFC 4254 direct-tcpip byte stream through an authenticated hop. */
  async openDirectTcpip(host: string, port: number): Promise<DirectTcpipStream> {
    if (this.state !== 'tunnel-ready') {
      throw new Error('SSH jump host is not ready for TCP forwarding');
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Invalid direct-tcpip destination');
    }

    return this.openByteStream({ host, port });
  }

  /** A session/subsystem channel, without a PTY or the browser's SFTP state machine. */
  async openSftpStream(): Promise<DirectTcpipStream> {
    if (this.closed || this.state !== 'tunnel-ready') throw new Error('SSH session unavailable');
    return this.openByteStream();
  }

  private async openByteStream(destination?: { host: string; port: number }): Promise<DirectTcpipStream> {
    while (this.isRekeying) await this.waitForRekey();
    if (this.closed) throw new Error('SSH session closed');
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel(this.channelMaxPacketSize);
    this.channels.set(channelID, channel);

    const stream = new DirectTcpipStream(
      (data) => this.sendDirectTcpipData(channelID, channel, data),
      () => this.closeDirectTcpipChannel(channelID, channel),
      (bytes) => this.queueLocalWindowAdjust(bytes, channel)
    );
    this.directTcpipStreams.set(channelID, stream);

    const opened = new Promise<DirectTcpipStream>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingDirectTcpip.delete(channelID);
        this.directTcpipStreams.delete(channelID);
        void this.closeDirectTcpipChannel(channelID, channel);
        stream.remoteClose(new Error('direct-tcpip channel open timed out'));
        reject(new Error('跳板服务器建立目标转发通道超时'));
      }, 15_000);
      this.pendingDirectTcpip.set(channelID, { resolve, reject, timeout, subsystem: !destination });
    });
    // The open can fail while the initial packet is still awaiting its write.
    void opened.catch(() => {});

    try {
      await this.sendEncrypted(destination
        ? channel.buildOpenDirectTcpip(channelID, destination.host, destination.port)
        : channel.buildOpenSession(channelID));
    } catch (error) {
      const pending = this.pendingDirectTcpip.get(channelID);
      if (pending) clearTimeout(pending.timeout);
      this.pendingDirectTcpip.delete(channelID);
      this.directTcpipStreams.delete(channelID);
      this.channels.delete(channelID);
      stream.remoteClose(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return opened;
  }

  attachSFTPWebSocket(ws: SSHSessionClient): void {
    // A replacement may arrive before the old socket's close event.
    if (this.sftpWs !== ws) {
      this.closeSFTPChannel();
      this.resetSFTPQueue();
    }
    if (this.sftpWs && this.sftpWs !== ws) {
      try {
        this.sftpWs.close(1000, 'Replaced by new SFTP WebSocket');
      } catch (e) {
        this.sendDebug(() => `Close old SFTP ws: ${e instanceof Error ? e.message : e}`);
      }
    }
    this.sftpWs = ws;
    try {
      ws.send(JSON.stringify({ type: 'sftp_socket_ready' }));
    } catch (e) {
      this.sendDebug(() => `Send sftp_socket_ready failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  detachSFTPWebSocket(ws: SSHSessionClient, closeChannel: boolean = true): void {
    if (this.sftpWs === ws) {
      this.sftpWs = null;
      this.resetSFTPQueue();
      if (closeChannel) {
        this.closeSFTPChannel();
      }
    }
  }

  setDetectedOS(os: string): void {
    if (isDetectedOS(os)) this.config.os = os;
  }

  private resetSFTPQueue(): void {
    this.sftpQueue = { tail: Promise.resolve(), tasks: 0, chars: 0 };
  }

  private async startReading(): Promise<void> {
    const reader = this.socket.readable.getReader();

    try {
      while (!this.closed) {
        const result = await reader.read();
        if (this.closed) break;
        if (result.done) {
          this.sendError('SSH 服务器断开连接 (Socket closed by remote)', 'remote_closed');
          this.close();
          break;
        }
        const value: Uint8Array = result.value;

        // 被动存活看门狗：任何入站数据都刷新最后活动时间戳（与写路径解耦）
        this.lastPacketAt = Date.now();

        if (this.state === 'version') {
          const merged = new Uint8Array(this.versionRawBuffer.length + value.length);
          merged.set(this.versionRawBuffer);
          merged.set(value, this.versionRawBuffer.length);
          this.versionRawBuffer = merged;

          let scanOffset = 0;
          let versionFound = false;
          let remaining: Uint8Array = new Uint8Array(0);

          while (scanOffset < this.versionRawBuffer.length) {
            let lfIndex = -1;
            for (let i = scanOffset; i < this.versionRawBuffer.length; i++) {
              if (this.versionRawBuffer[i] === 0x0a) {
                lfIndex = i;
                break;
              }
            }

            const lineEnd = lfIndex === -1 ? this.versionRawBuffer.length : lfIndex + 1;
            if (this.versionPreambleBytes + lineEnd - scanOffset > MAX_SSH_VERSION_PREAMBLE_BYTES) {
              this.sendError('SSH 版本交换前导数据超过大小限制', 'packet_error');
              this.close(true);
              return;
            }
            if (lfIndex === -1) break;

            const lineBytes = this.versionRawBuffer.subarray(scanOffset, lineEnd);
            scanOffset = lfIndex + 1;

            let lineStr = this.textDecoder.decode(lineBytes);
            if (lineStr.endsWith('\n')) lineStr = lineStr.slice(0, -1);
            if (lineStr.endsWith('\r')) lineStr = lineStr.slice(0, -1);

            if (lineStr.startsWith('SSH-')) {
              if (lineBytes.length > MAX_SSH_IDENTIFICATION_BYTES) {
                this.sendError('SSH 版本标识超过 255 字节', 'packet_error');
                this.close(true);
                return;
              }
              this.transport.handleVersionExchange(`${lineStr}\r\n`);
              remaining = this.versionRawBuffer.subarray(scanOffset);
              versionFound = true;
              break;
            }
            this.versionPreambleBytes += lineBytes.length;
          }

          if (versionFound) {
            this.versionRawBuffer = new Uint8Array(0);
            this.versionPreambleBytes = 0;
            this.sendStatus('版本交换完成，正在密钥协商...', 'version_ready');
            this.state = 'kex';
            await this.startKEX();

            if (remaining.length > 0) {
              this.packetParser.feed(remaining);
              await this.processPackets();
            }
          } else if (scanOffset > 0) {
            this.versionRawBuffer = this.versionRawBuffer.subarray(scanOffset);
          }
        } else {
          this.packetParser.feed(value);
          await this.processPackets();
        }
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      try {
        this.ws.send(JSON.stringify({ type: 'error', message: `SSH 连接异常: ${errMsg}` }));
      } catch (e) {
        this.sendDebug(() => `Send error to client failed: ${e instanceof Error ? e.message : e}`);
      }
      this.close();
    } finally {
      reader.releaseLock();
    }
  }

  private buildKexInit(keyType?: string, rsaOnly = false): Uint8Array {
    const preferred = hostKeyAlgorithmsForType(rsaOnly ? 'ssh-rsa' : keyType);
    return KEXInitBuilder.build(rsaOnly ? preferred : [
      ...preferred,
      ...SUPPORTED_HOST_KEY_ALGORITHMS.filter(algorithm => !preferred.includes(algorithm)),
    ]);
  }

  private async startKEX(): Promise<void> {
    const { expectedFingerprint, expectedHostKeyType, verifyLegacyRsa } = this.config;
    if (verifyLegacyRsa === true && !isHostKeyFingerprint(expectedFingerprint)) {
      this.sendError('无法验证原指纹，连接已终止', 'host_key_invalid');
      this.close(true);
      return;
    }
    this.kexInitLocal = this.buildKexInit(
      expectedFingerprint ? expectedHostKeyType : undefined,
      verifyLegacyRsa === true
    );

    const packet = await SSHPacketBuilder.build(this.kexInitLocal, 8, null, this.seqNumSend);
    this.seqNumSend = nextSequenceNumber(this.seqNumSend);
    await this.writeSocket(packet);
  }

  private async sendKEXECDHInit(): Promise<void> {
    if (!this.negotiatedKexAlgorithm) {
      throw new Error('KEX algorithm not negotiated');
    }

    let kexInit: Uint8Array;
    if (isCurve25519KEXAlgorithm(this.negotiatedKexAlgorithm)) {
      this.curve25519KeyPair = await Curve25519KeyExchange.generateKeyPair();
      this.ecdhKeyPair = null;
      this.kexRawPublicKey = await Curve25519KeyExchange.exportRawPublicKey(this.curve25519KeyPair);
      kexInit = Curve25519KeyExchange.buildInit(this.kexRawPublicKey);
    } else if (this.negotiatedKexAlgorithm === KEX_ALGORITHM_ECDH_NISTP256) {
      this.ecdhKeyPair = await ECDHKeyExchange.generateKeyPair();
      this.curve25519KeyPair = null;
      this.kexRawPublicKey = await ECDHKeyExchange.exportRawPublicKey(this.ecdhKeyPair);
      kexInit = ECDHKeyExchange.buildInit(this.kexRawPublicKey);
    } else {
      throw new Error(`Unsupported KEX algorithm: ${this.negotiatedKexAlgorithm}`);
    }

    const packet = await SSHPacketBuilder.build(kexInit, 8, null, this.seqNumSend);
    this.seqNumSend = nextSequenceNumber(this.seqNumSend);
    await this.writeSocket(packet);
  }

  /**
   * write deadline：弱网 TCP 半开时底层 write 可能永不 settle，导致 sendMutex
   * 链条整体卡死（keepalive、窗口调整、Agent 通道关闭全部失效）。
   * 超时即关闭底层 socket —— pending 写会立刻被拒绝，读循环收到关闭事件后
   * 走正常 close() 流程，会话不会僵死。
   */
  private async writeSocket(data: Uint8Array): Promise<void> {
    if (!this.socketWriter) {
      this.socketWriter = this.socket.writable.getWriter();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.socketWriter!.write(data),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.sendDebug('Socket write timeout — closing TCP socket');
            try {
              this.socket.close();
            } catch {
              /* socket already closed */
            }
            reject(new Error('Socket write timeout'));
          }, SOCKET_WRITE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async buildEncryptedPacket(payload: Uint8Array): Promise<Uint8Array> {
    if (!this.encryptCipher) {
      throw new Error('Encryption not initialized');
    }

    const cipher = this.activeCipherC2S;
    const packet = await SSHPacketBuilder.build(
      payload,
      cipher.blockSize,
      (data, seq, aad) => this.encryptCipher!.encrypt(data, seq, aad),
      this.seqNumSend,
      cipher.aead,
      this.encryptMac ? (packetData, seq) => this.encryptMac!.sign(packetData, seq) : undefined
    );
    this.seqNumSend = nextSequenceNumber(this.seqNumSend);
    return packet;
  }

  private async buildEncryptedChannelDataPacket(
    chunk: ChannelDataChunk,
    channel: SSHChannel
  ): Promise<Uint8Array> {
    if (!this.encryptCipher) {
      throw new Error('Encryption not initialized');
    }

    const cipher = this.activeCipherC2S;
    const packet = await SSHPacketBuilder.buildWithPayloadWriter(
      chunk.payloadLength,
      (packet, offset) =>
        channel.writeChannelDataPayload(
          packet,
          offset,
          chunk.source,
          chunk.sourceOffset,
          chunk.bytesConsumed
        ),
      cipher.blockSize,
      (data, seq, aad) => this.encryptCipher!.encrypt(data, seq, aad),
      this.seqNumSend,
      cipher.aead,
      this.encryptMac ? (packetData, seq) => this.encryptMac!.sign(packetData, seq) : undefined
    );
    this.seqNumSend = nextSequenceNumber(this.seqNumSend);
    return packet;
  }

  private async processPackets(): Promise<void> {
    while (!this.closed) {
      // Encryption state changes after handling SSH_MSG_NEWKEYS
      // (handlePacket -> activateReceiveKeys). The first encrypted packet can
      // arrive in the same read chunk as NEWKEYS, so these parameters MUST be
      // recomputed for every packet. If they go stale, the ciphertext's first
      // bytes are misread as packet_length, e.g. "Packet length 965473881
      // exceeds maximum allowed size 262144".
      const cipher = this.decryptCipher ? this.activeCipherS2C : null;
      const blockSize = cipher ? cipher.blockSize : 8;
      const hasAuthTag = !!cipher?.aead;
      const macLength = this.decryptCipher && !hasAuthTag ? this.decryptMac?.length ?? 0 : 0;
      const hasDecrypt = !!this.decryptCipher;
      this.sendDebug(
        () =>
          `processPackets: blockSize=${blockSize}, hasDecrypt=${hasDecrypt}, bufferLen=${this.packetParser.getBufferLength()}`
      );

      try {
        const packet = await this.packetParser.nextPacket(
          blockSize,
          this.decryptCipher
            ? (data, seq, aad, commit) => this.decryptCipher!.decrypt(data, seq, aad, commit)
            : (data) => data,
          hasAuthTag,
          macLength,
          this.decryptMac
            ? (packet, mac, seq) => this.decryptMac!.verify(packet, seq, mac)
            : undefined
        );

        if (this.closed) return;
        if (!packet) {
          this.sendDebug(
            () => `No more packets, buffer remaining: ${this.packetParser.getBufferLength()}`
          );
          break;
        }

        this.sendDebug(
          () =>
            `Received msgType=${packet.payload[0]}, state=${this.state}, payloadLen=${packet.payload.length}`
        );
        await this.handlePacket(packet);
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        this.sendDebug(`processPackets ERROR: ${errMsg}`);
        this.sendError(`数据包处理异常: ${errMsg}`, 'packet_error', { message: errMsg });
        this.close();
        return;
      }
    }
  }

  private async handlePacket(packet: SSHPacket): Promise<void> {
    const msgType = packet.payload[0];

    // Transport-level messages handled regardless of state
    if (msgType === SSH_MSG_DISCONNECT) {
      this.sendStatus('服务器断开连接', 'remote_closed');
      this.close(true);
      return;
    }
    if (msgType === SSH_MSG_IGNORE || msgType === SSH_MSG_DEBUG) return;
    if (this.onRouteHandoff) this.checkRoutePacket(msgType, packet.payload);
    if (msgType === SSH_MSG_GLOBAL_REQUEST) {
      await this.handleGlobalRequest(packet.payload);
      return;
    }
    if (
      msgType === SSH_MSG_REQUEST_SUCCESS ||
      msgType === SSH_MSG_REQUEST_FAILURE ||
      msgType === SSH_MSG_UNIMPLEMENTED
    ) {
      const probe = this.keepaliveProbe;
      if (!probe || probe.sequence === null) return;
      // Keepalive is our only outbound global request expecting a reply (81/82).
      // RouterOS may reject the packet itself instead (RFC 4253 §11.4).
      if (msgType === SSH_MSG_UNIMPLEMENTED) {
        if (packet.payload.length !== 5 || readUint32(packet.payload, 1) !== probe.sequence) return;
        this.sendDebug(() => `Keepalive UNIMPLEMENTED matched seq=${probe.sequence}`);
      }
      this.clearKeepaliveProbe();
      this.keepaliveFailCount = 0;
      this.emitKeepaliveRtt(Math.round(performance.now() - probe.sentAt));
      return;
    }

    // 会话中服务端发起密钥重协商（Rekeying，RFC 4253 §9）
    if (msgType === SSH_MSG_KEXINIT && (this.state === 'ready' || this.state === 'tunnel-ready')) {
      await this.handleServerRekeyInit(packet.payload);
      return;
    }

    switch (this.state) {
      case 'kex':
        await this.handleKEXPacket(msgType, packet.payload);
        break;

      case 'route-rekey':
      case 'rekey':
        await this.handleRekeyPacket(msgType, packet.payload);
        break;

      case 'auth':
        await this.handleAuthPacket(msgType, packet.payload);
        break;

      case 'shell':
      case 'shell-requested':
      case 'tunnel-ready':
      case 'ready':
        await this.handleSessionPacket(msgType, packet.payload);
        break;
    }
  }

  private checkRoutePacket(type: number, payload: Uint8Array): void {
    if (this.state === 'kex' || this.state === 'route-rekey') {
      // An OpenSSH hostkeys notification can be in flight before the server sees our KEXINIT.
      if (this.state === 'route-rekey' && !this.kexInitRemote && type === SSH_MSG_GLOBAL_REQUEST) {
        const name = packetString(payload, 1);
        if (payload[5 + name.length] === 0) return;
      }
      if (!this.kexInitRemote) {
        if (type === SSH_MSG_KEXINIT) return;
      } else if (!this.pendingReceiveKeys) {
        if (type === SSH_MSG_KEX_ECDH_REPLY) return;
      } else if (type === SSH_MSG_NEWKEYS && payload.length === 1) return;
    } else if (this.state === 'auth') {
      this.requireRoutePin();
      if (type === SSH_MSG_EXT_INFO || type === 53 /* SSH_MSG_USERAUTH_BANNER */) return;
      if (!this.activeAuthMethod) {
        if (type === SSH_MSG_SERVICE_ACCEPT) {
          const service = packetString(payload, 1);
          if (payload.length === 5 + service.length &&
              this.textDecoder.decode(service) === 'ssh-userauth') return;
        }
      } else if (!this.interactiveAuth.hasPending()) {
        if (type === SSH_MSG_USERAUTH_FAILURE || type === SSH_MSG_USERAUTH_INFO_REQUEST ||
            (type === SSH_MSG_USERAUTH_SUCCESS && payload.length === 1)) return;
      }
    }
    throw new Error('Unexpected SSH route packet');
  }

  private async handleGlobalRequest(payload: Uint8Array): Promise<void> {
    // SSH_MSG_GLOBAL_REQUEST format:
    //   byte      SSH_MSG_GLOBAL_REQUEST (80)
    //   string    request_name
    //   boolean   want_reply
    //   ...       request-specific data
    const name = packetString(payload, 1);
    const flagOffset = 5 + name.length;
    if (payload.length <= flagOffset) throw new Error('Truncated SSH global request');
    const requestName = this.textDecoder.decode(name);
    const wantReply = payload[flagOffset] !== 0;

    if (requestName === 'keepalive@openssh.com') {
      if (wantReply) {
        const reply = new Uint8Array([SSH_MSG_REQUEST_SUCCESS]);
        await this.sendPacketReply(reply);
      }
      return;
    }

    if (wantReply) {
      const reply = new Uint8Array([SSH_MSG_REQUEST_FAILURE]);
      await this.sendPacketReply(reply);
    }
  }

  private emitKeepaliveRtt(latency: number): void {
    if (latency < 0) return;
    this.onRttUpdated?.(latency, this.colo);
    if (this.ownsWebSocket && !this.isDetached() && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'rtt', latency, colo: this.colo }));
      } catch {
        /* 发送失败忽略 */
      }
    }
  }

  private startKeepalive(): void {
    if (this.closed || this.keepaliveInterval !== null) return;
    this.startIdleWatchdog();
    this.keepaliveInterval = setInterval(() => void this.sendKeepalive(), KEEPALIVE_INTERVAL_MS);
  }

  private async sendKeepalive(): Promise<void> {
    if (this.closed || this.isRekeying || this.keepaliveProbe) return;
    const probe: KeepaliveProbe = { sequence: null, sentAt: 0 };
    this.keepaliveProbe = probe;
    try {
      await this.sendEncryptedPacket(
        () => this.buildEncryptedPacket(KEEPALIVE_REQUEST),
        (sequence) => {
          probe.sequence = sequence;
          probe.sentAt = performance.now();
        }
      );
    } catch {
      this.failKeepalive(probe, 'send failed');
      return;
    }
    // A fast reply (or close) may already have consumed this probe during write().
    if (this.keepaliveProbe === probe) {
      probe.timeout = setTimeout(
        () => this.failKeepalive(probe, 'response timeout'),
        KEEPALIVE_REPLY_TIMEOUT_MS
      );
    }
  }

  private clearKeepaliveProbe(): void {
    const probe = this.keepaliveProbe;
    if (probe?.timeout !== undefined) clearTimeout(probe.timeout);
    this.keepaliveProbe = null;
  }

  private failKeepalive(probe: KeepaliveProbe, reason: 'response timeout' | 'send failed'): void {
    if (this.keepaliveProbe !== probe) return;
    this.clearKeepaliveProbe();
    this.keepaliveFailCount++;
    this.sendDebug(
      () => `Keepalive ${reason} (${this.keepaliveFailCount}/${MAX_KEEPALIVE_FAILURES})`
    );
    if (this.keepaliveFailCount >= MAX_KEEPALIVE_FAILURES) {
      this.sendError('SSH 连接超时，保活失败', 'keepalive_timeout');
      this.close();
    }
  }

  /**
   * 被动存活看门狗与用户无操作空闲检测：
   * 1. 链路存活看门狗：只依赖 startReading 维护的 lastPacketAt，完全不经过写路径 ——
   *    主动 keepalive 会因 sendMutex 卡死而先于会话失效，此计时器独立工作，
   *    在宽限期后可靠地终结僵尸会话，避免其耗尽 DO 资源。
   * 2. 用户无操作空闲超时：仅在会话就绪且持有 WebSocket 时检测，当超过 idleTimeoutMs
   *    没有任何有效用户交互（键盘输入/resize/SFTP/Agent）时主动断开会话并关闭 DO，
   *    避免挂机会话无休止消耗 Cloudflare Duration 额度。
   */
  private startIdleWatchdog(): void {
    if (this.idleWatchdogInterval) return;
    this.lastPacketAt = Date.now();
    const checkInterval =
      this.idleTimeoutMs > 0
        ? Math.min(IDLE_WATCHDOG_CHECK_MS, Math.max(20, Math.floor(this.idleTimeoutMs / 4)))
        : IDLE_WATCHDOG_CHECK_MS;
    this.idleWatchdogInterval = setInterval(() => {
      if (Date.now() - this.lastPacketAt > IDLE_WATCHDOG_GRACE_MS) {
        this.sendError('SSH 连接无响应，已自动断开（空闲超时）', 'idle_timeout');
        this.close();
        return;
      }
      if (this.idleTimeoutMs > 0 && this.isReady() && this.ownsWebSocket && !this.isDetached()) {
        // AI Agent 执行保护：只要 Agent 仍处于运行状态，视作用户委托任务进行中，自动维持连接
        if (
          (this.agentCore?.getStatus() === 'running' && !this.pendingAgentConfirmation) ||
          Date.now() < this.localAgentActiveUntil
        ) {
          this.recordUserActivity();
          return;
        }

        const idleElapsed = Date.now() - this.lastUserActivityAt;

        // 空闲超时前预警：当距超时还剩 60 秒时（短超时测试下取 idleTimeoutMs 的 1/3）且未曾发出预警，
        // 向前端发送状态事件。正在盯盘（如实时查看 top 或 tail -f）的用户可在终端看到提示并敲击任意键续期。
        const warningLeadMs = Math.min(60_000, Math.max(30, Math.floor(this.idleTimeoutMs / 3)));
        if (
          !this.idleWarningEmitted &&
          this.idleTimeoutMs > warningLeadMs &&
          idleElapsed >= this.idleTimeoutMs - warningLeadMs
        ) {
          this.idleWarningEmitted = true;
          this.sendStatus(
            '会话长时间无操作，即将自动断开以节省资源（敲击任意键继续）',
            'session_idle_warning'
          );
        }

        if (idleElapsed >= this.idleTimeoutMs) {
          this.sendError('会话因长时间未活动已自动断开（空闲超时）', 'session_idle_timeout');
          this.close(true);
        }
      }
    }, checkInterval);
  }

  private async handleKEXPacket(msgType: number, payload: Uint8Array): Promise<void> {
    this.sendDebug(`handleKEXPacket: msgType=${msgType}`);
    switch (msgType) {
      case SSH_MSG_KEXINIT: {
        if (this.kexInitRemote) {
          this.sendError('重复的密钥交换初始化报文', 'algorithm_error');
          this.close(true);
          break;
        }
        this.kexInitRemote = payload;
        this.sendDebug('Received KEXINIT from server');
        try {
          const serverKex = parseKEXInit(payload);
          const clientKex = parseKEXInit(this.kexInitLocal!);

          // 检测服务端是否发了 ext-info-s（表示服务器将在 NEWKEYS 后发 SSH_MSG_EXT_INFO）
          const serverSentExtInfo = serverKex.kexAlgorithms.includes('ext-info-s');
          this.sendDebug(`Server ext-info-s: ${serverSentExtInfo}`);

          // 过滤掉 ext-info-* 伪算法后再做真正的 KEX algorithm 协商
          this.negotiatedKexAlgorithm = negotiate(
            filterExtInfo(clientKex.kexAlgorithms),
            filterExtInfo(serverKex.kexAlgorithms),
            'KEX algorithm'
          );
          this.negotiatedHostKeyAlgorithm = negotiate(
            clientKex.hostKeyAlgorithms,
            serverKex.hostKeyAlgorithms,
            'host key algorithm'
          );
          this.negotiatedCipherC2S = negotiate(
            clientKex.encryptionC2S,
            serverKex.encryptionC2S,
            'C2S cipher'
          );
          this.negotiatedCipherS2C = negotiate(
            clientKex.encryptionS2C,
            serverKex.encryptionS2C,
            'S2C cipher'
          );
          this.negotiatedMacC2S = getCipherSpec(this.negotiatedCipherC2S).aead
            ? 'none'
            : negotiate(
                getMacAlgorithmsForCipher(this.negotiatedCipherC2S),
                serverKex.macC2S,
                'C2S MAC'
              );
          this.negotiatedMacS2C = getCipherSpec(this.negotiatedCipherS2C).aead
            ? 'none'
            : negotiate(
                getMacAlgorithmsForCipher(this.negotiatedCipherS2C),
                serverKex.macS2C,
                'S2C MAC'
              );
          this.sendDebug(
            `Negotiated KEX: ${this.negotiatedKexAlgorithm}, HostKey: ${this.negotiatedHostKeyAlgorithm}, C2S: ${this.negotiatedCipherC2S}/${this.negotiatedMacC2S}, S2C: ${this.negotiatedCipherS2C}/${this.negotiatedMacS2C}`
          );
          await this.sendKEXECDHInit();
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          this.sendError(`算法协商失败: ${errMsg}`, 'algorithm_error', { message: errMsg });
          this.close(true);
        }
        break;
      }

      case SSH_MSG_KEX_ECDH_REPLY:
        this.sendDebug('Received ECDH_REPLY');
        await this.handleECDHReply(payload);
        break;

      case SSH_MSG_NEWKEYS: {
        this.activateReceiveKeys();
        this.sendDebug('Encryption enabled');

        this.state = 'auth';
        try {
          await this.sendServiceRequest();
          this.sendDebug('SERVICE_REQUEST sent successfully');
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          this.sendDebug(`SERVICE_REQUEST failed: ${errMsg}`);
          this.sendError(`SERVICE_REQUEST 失败: ${errMsg}`, 'service_error', { message: errMsg });
          this.close();
        }
        break;
      }

      case SSH_MSG_UNIMPLEMENTED:
        this.sendDebug('Server sent UNIMPLEMENTED');
        break;

      default:
        this.sendDebug(`Unexpected msgType=${msgType} in kex state`);
        break;
    }
  }

  private async handleServerRekeyInit(serverKexPayload: Uint8Array): Promise<void> {
    this.sendDebug('Received server-initiated KEXINIT (Rekeying)');
    this.isRekeying = true;
    this.previousStateBeforeRekey = this.state as 'ready' | 'tunnel-ready';
    this.state = 'rekey';
    await this.sendRekeyInit();
    await this.negotiateRekey(serverKexPayload);
  }

  private async sendRekeyInit(): Promise<void> {
    this.kexInitRemote = null;
    this.kexInitLocal = this.buildKexInit(this.hostKeyType);
    await this.sendEncryptedPacket(() => this.buildEncryptedPacket(this.kexInitLocal!));
  }

  private async negotiateRekey(serverKexPayload: Uint8Array): Promise<void> {
    if (!this.kexInitLocal || this.kexInitRemote) throw new Error('Unexpected SSH rekey init');
    this.kexInitRemote = serverKexPayload;
    try {
      const serverKex = parseKEXInit(serverKexPayload);
      const clientKex = parseKEXInit(this.kexInitLocal);

      this.negotiatedKexAlgorithm = negotiate(
        filterExtInfo(clientKex.kexAlgorithms),
        filterExtInfo(serverKex.kexAlgorithms),
        'KEX algorithm'
      );
      this.negotiatedHostKeyAlgorithm = negotiate(
        clientKex.hostKeyAlgorithms,
        serverKex.hostKeyAlgorithms,
        'host key algorithm'
      );
      this.negotiatedCipherC2S = negotiate(
        clientKex.encryptionC2S,
        serverKex.encryptionC2S,
        'C2S cipher'
      );
      this.negotiatedCipherS2C = negotiate(
        clientKex.encryptionS2C,
        serverKex.encryptionS2C,
        'S2C cipher'
      );
      this.negotiatedMacC2S = getCipherSpec(this.negotiatedCipherC2S).aead
        ? 'none'
        : negotiate(
            getMacAlgorithmsForCipher(this.negotiatedCipherC2S),
            serverKex.macC2S,
            'C2S MAC'
          );
      this.negotiatedMacS2C = getCipherSpec(this.negotiatedCipherS2C).aead
        ? 'none'
        : negotiate(
            getMacAlgorithmsForCipher(this.negotiatedCipherS2C),
            serverKex.macS2C,
            'S2C MAC'
          );
      this.sendDebug(
        `Rekey negotiated KEX: ${this.negotiatedKexAlgorithm}, HostKey: ${this.negotiatedHostKeyAlgorithm}, C2S: ${this.negotiatedCipherC2S}/${this.negotiatedMacC2S}, S2C: ${this.negotiatedCipherS2C}/${this.negotiatedMacS2C}`
      );

      // 3. 生成并发送 ECDH Init（在当前活跃密钥下加密发送）
      await this.sendRekeyECDHInit();
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      this.sendDebug(`Rekey algorithm negotiation failed: ${errMsg}`);
      this.sendError(`算法协商失败: ${errMsg}`, 'algorithm_error', { message: errMsg });
      this.close(true);
    }
  }

  private async sendRekeyECDHInit(): Promise<void> {
    if (!this.negotiatedKexAlgorithm) {
      throw new Error('KEX algorithm not negotiated');
    }

    let kexInit: Uint8Array;
    if (isCurve25519KEXAlgorithm(this.negotiatedKexAlgorithm)) {
      this.curve25519KeyPair = await Curve25519KeyExchange.generateKeyPair();
      this.ecdhKeyPair = null;
      this.kexRawPublicKey = await Curve25519KeyExchange.exportRawPublicKey(this.curve25519KeyPair);
      kexInit = Curve25519KeyExchange.buildInit(this.kexRawPublicKey);
    } else if (this.negotiatedKexAlgorithm === KEX_ALGORITHM_ECDH_NISTP256) {
      this.ecdhKeyPair = await ECDHKeyExchange.generateKeyPair();
      this.curve25519KeyPair = null;
      this.kexRawPublicKey = await ECDHKeyExchange.exportRawPublicKey(this.ecdhKeyPair);
      kexInit = ECDHKeyExchange.buildInit(this.kexRawPublicKey);
    } else {
      throw new Error(`Unsupported KEX algorithm: ${this.negotiatedKexAlgorithm}`);
    }

    await this.sendEncryptedPacket(() => this.buildEncryptedPacket(kexInit));
  }

  private async handleRekeyPacket(msgType: number, payload: Uint8Array): Promise<void> {
    this.sendDebug(`handleRekeyPacket: msgType=${msgType}`);
    if (this.state === 'route-rekey' && msgType === SSH_MSG_KEXINIT) {
      await this.negotiateRekey(payload);
      return;
    }
    switch (msgType) {
      case SSH_MSG_KEX_ECDH_REPLY:
        this.sendDebug('Received Rekey ECDH_REPLY');
        await this.handleECDHReply(payload);
        break;

      case SSH_MSG_NEWKEYS: {
        this.sendDebug('Received Rekey NEWKEYS from server');
        this.activateReceiveKeys();
        this.sendDebug('Rekey encryption enabled with new keys');
        if (this.state === 'route-rekey') {
          await this.finishRouteHandoff();
          return;
        }

        // 恢复至原会话状态
        this.finishRekey();
        break;
      }

      default:
        // RFC 4253 §9: 在对端 NEWKEYS 到达前在途的通道数据仍需正常消费
        if (msgType >= 50) {
          await this.handleSessionPacket(msgType, payload);
        } else {
          this.sendDebug(`Unhandled msgType=${msgType} during rekey`);
        }
        break;
    }
  }

  private async finishRouteHandoff(): Promise<void> {
    this.requireRoutePin();
    const keys = this.routeRekeyKeys;
    if (!keys || !this.onRouteHandoff || this.sendMutexPendingCount || this.deferredRekeyReplies.length) {
      throw new Error('Incomplete SSH route rekey');
    }
    const state = encodeRouteHandoff({
      sendSequence: this.seqNumSend,
      receiveSequence: this.packetParser.getSeqNum(),
      peerVersion: this.transport.getRemoteVersion(),
      fingerprint: this.hostKeyFingerprint,
      hostKeyType: this.hostKeyType,
      cipherC2S: this.negotiatedCipherC2S,
      cipherS2C: this.negotiatedCipherS2C,
      macC2S: this.negotiatedMacC2S,
      macS2C: this.negotiatedMacS2C,
      keys,
      tail: this.packetParser.takeBufferedTail(MAX_ROUTE_TAIL_BYTES),
    });
    this.clearKeyMaterial(keys);
    this.routeRekeyKeys = null;
    try {
      await this.onRouteHandoff(state);
    } finally {
      state.fill(0);
    }
    if (this.closed) return;
    this.state = 'handed-off';
    this.authenticatedSettled = true;
    this.authenticatedResolve();
    this.close(true);
  }

  private finishRekey(): void {
    this.state = this.previousStateBeforeRekey;
    this.isRekeying = false;
    this.sendDebug(`Rekey finished, returned to state: ${this.state}`);

    const replies = this.deferredRekeyReplies.splice(0);
    if (replies.length) {
      const writes = replies.map(payload => this.sendEncrypted(payload));
      void Promise.all(writes).catch(() => this.close());
    }

    // 唤醒在重协商期间暂停的数据写入
    for (const wake of this.rekeyWaiters) wake();
    this.rekeyWaiters = [];

    // 恢复通道积压数据刷新
    if (this.state === 'ready') {
      void this.flushChannelDataQueue();
      if (this.sftpHandler) this.sftpHandler.onWindowAdjust();
    }
  }

  private async handleECDHReply(payload: Uint8Array): Promise<void> {
    if (this.pendingReceiveKeys) throw new Error('Duplicate SSH key exchange reply');
    this.sendDebug('Parsing ECDH_REPLY...');
    const { hostKey, serverRawPublicKey, signature } = ECDHKeyExchange.parseReply(payload);
    this.sendDebug(
      `ECDH_REPLY parsed: hostKey=${hostKey.length}, serverPubKey=${serverRawPublicKey.length}, sig=${signature.length}`
    );

    let presentedKey: PresentedHostKey;
    try {
      if (!this.negotiatedHostKeyAlgorithm) throw new Error('Host key algorithm not negotiated');
      assertHostKeyAlgorithm(this.negotiatedHostKeyAlgorithm, hostKey, signature);
      presentedKey = await parsePresentedHostKey(hostKey);
    } catch (error) {
      this.sendDebug(`Host key rejected: ${error instanceof Error ? error.message : 'invalid key'}`);
      this.sendError('主机密钥或证书无效，连接已终止', 'host_key_invalid');
      this.close(true);
      return;
    }
    if (this.closed) return;

    if (!this.negotiatedKexAlgorithm || !this.kexRawPublicKey) {
      throw new Error('KEX reply received before KEX init was sent');
    }

    let sharedSecret: Uint8Array;
    if (isCurve25519KEXAlgorithm(this.negotiatedKexAlgorithm)) {
      if (!this.curve25519KeyPair) {
        throw new Error('Curve25519 key pair not initialized');
      }
      sharedSecret = await Curve25519KeyExchange.computeSharedSecret(
        this.curve25519KeyPair.privateKey,
        serverRawPublicKey
      );
    } else if (this.negotiatedKexAlgorithm === KEX_ALGORITHM_ECDH_NISTP256) {
      if (!this.ecdhKeyPair) {
        throw new Error('ECDH key pair not initialized');
      }
      sharedSecret = await ECDHKeyExchange.computeSharedSecret(
        this.ecdhKeyPair.privateKey,
        serverRawPublicKey
      );
    } else {
      throw new Error(`Unsupported KEX algorithm: ${this.negotiatedKexAlgorithm}`);
    }
    try {
      this.sendDebug(`Shared secret: ${sharedSecret.length} bytes`);

      const H = isCurve25519KEXAlgorithm(this.negotiatedKexAlgorithm)
        ? await Curve25519KeyExchange.computeExchangeHash(
            this.transport.getLocalVersion(),
            this.transport.getRemoteVersion(),
            this.kexInitLocal!,
            this.kexInitRemote!,
            hostKey,
            this.kexRawPublicKey,
            serverRawPublicKey,
            sharedSecret
          )
        : await ECDHKeyExchange.computeExchangeHash(
            this.transport.getLocalVersion(),
            this.transport.getRemoteVersion(),
            this.kexInitLocal!,
            this.kexInitRemote!,
            hostKey,
            this.kexRawPublicKey,
            serverRawPublicKey,
            sharedSecret
          );
      const hHex = Array.from(H)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      this.sendDebug(`Exchange hash H=${hHex}`);

      if (this.closed) return;
      // H above deliberately contains the ORIGINAL certificate, not the normalized raw key.
      try {
        const verified = await verifySSHSignature(presentedKey.publicKeyBlob, signature, H);
        if (this.closed) return;
        if (!verified) {
          this.sendError('主机密钥签名验证失败，连接已终止', 'host_key_invalid');
          this.close(true);
          return;
        }
      } catch (error) {
        if (this.closed) return;
        this.sendDebug(`Signature verification error: ${error instanceof Error ? error.message : 'invalid signature'}`);
        this.sendError('主机密钥或证书无效，连接已终止', 'host_key_invalid');
        this.close(true);
        return;
      }
      this.hostKeyType = presentedKey.keyType;
      this.hostKeyFingerprint = await fingerprintHostKey(presentedKey.publicKeyBlob);
      if (!this.closed && !this.isRekeying && !this.config.expectedFingerprint &&
          this.confirmFirstHostKey &&
          !(await this.confirmFirstHostKey(this.hostKeyFingerprint, this.hostKeyType))) {
        this.close(true);
        return;
      }
      if (this.closed || !this.finalizeHostKeyTrust()) return;
      this.acceptedHostKeyFingerprint ??= this.hostKeyFingerprint;
      this.sendDebug(`Host key fingerprint: ${this.hostKeyFingerprint} (${this.hostKeyType})`);
      if (presentedKey.certificate && !this.isRekeying) {
        this.sendStatus('主机证书使用公钥指纹 TOFU 验证，未信任签发 CA', 'host_key_certificate_tofu');
      }

      if (!this.sessionID) {
        this.sessionID = H;
        if (this.routeAuthentication) this.routeHostProof = { hostKey, signature };
        this.sendDebug('Session ID set');
      }

      const cipherC2S = getCipherSpec(this.negotiatedCipherC2S);
      const cipherS2C = getCipherSpec(this.negotiatedCipherS2C);
      const macC2S = getMacSpec(this.negotiatedMacC2S);
      const macS2C = getMacSpec(this.negotiatedMacS2C);

      const derivedKeys = await KeyDerivation.deriveKeys(
        sharedSecret,
        H,
        this.sessionID!,
        cipherC2S.ivLength,
        cipherS2C.ivLength,
        macC2S.keyLength,
        macS2C.keyLength
      );
      if (this.closed) {
        this.clearKeyMaterial(derivedKeys);
        return;
      }
      await this.sendNewKeys(derivedKeys);
      this.sendDebug('Client NEWKEYS sent, waiting for peer NEWKEYS');
    } finally {
      sharedSecret.fill(0);
      this.curve25519KeyPair = null;
      this.ecdhKeyPair = null;
      this.kexRawPublicKey = null;
    }
  }

  /**
   * 完成 TOFU 判定。只有服务器已证明持有当前主机私钥时，才允许浏览器记录或替换指纹。
   */
  private finalizeHostKeyTrust(): boolean {
    if (this.isRekeying) {
      // Renewal may change certificate metadata, but never silently replace the pinned host key.
      if (this.acceptedHostKeyFingerprint !== this.hostKeyFingerprint) {
        this.sendError('主机密钥指纹变更，重协商已终止', 'host_key_changed');
        this.close(true);
        return false;
      }
      return true;
    }
    const { expectedFingerprint, verifyLegacyRsa } = this.config;
    const expectedKeyType = normalizeHostKeyType(this.config.expectedHostKeyType);
    if (!expectedFingerprint && (!this.allowHostKeyMutation || verifyLegacyRsa === true)) {
      this.sendError('缺少已信任的主机指纹，连接已终止', 'host_key_invalid');
      this.close(true);
      return false;
    }
    const host = this.config.knownHostIdentity || this.config.host;
    const commonMessage = {
      fingerprint: this.hostKeyFingerprint,
      keyType: this.hostKeyType,
      host,
      port: this.config.port,
      displayHost: this.config.host,
    };

    if (expectedFingerprint && expectedFingerprint !== this.hostKeyFingerprint) {
      const mayReplaceHostKey = this.allowHostKeyMutation && verifyLegacyRsa !== true;
      if (mayReplaceHostKey) {
        const offered = !expectedKeyType && this.kexInitRemote
          ? parseKEXInit(this.kexInitRemote).hostKeyAlgorithms : [];
        const rsa = hostKeyAlgorithmsForType('ssh-rsa').find(algorithm => offered.includes(algorithm));
        const canRetryWithRsa = !!rsa && hostKeyTypeForAlgorithm(rsa) !== this.hostKeyType;
        try {
          this.ws.send(
            JSON.stringify({
              type: 'host_key_changed',
              ...commonMessage,
              expectedFingerprint,
              expectedKeyType,
              canRetryWithRsa,
            })
          );
        } catch {
          /* WebSocket 已关闭 */
        }
      }
      this.sendError('本次主机密钥指纹与已保存的指纹不符，连接已阻断。', 'host_key_changed');
      this.sendError(`已知指纹: ${expectedFingerprint}`, 'host_key_known', {
        fingerprint: expectedFingerprint,
      });
      this.sendError(
        `实际指纹: ${this.hostKeyFingerprint} (${this.hostKeyType})`,
        'host_key_actual',
        {
          fingerprint: this.hostKeyFingerprint,
          keyType: this.hostKeyType,
        }
      );
      if (mayReplaceHostKey) {
        this.sendError('连接已阻断。请在确认对话框中核对并决定是否信任新指纹。', 'host_key_trust_instruction');
      } else if (this.config.sessionPolicy?.source === 'share') {
        this.sendError('连接已阻断。分享会话不允许替换所有者已信任的主机指纹。', 'host_key_share_change_blocked');
      }
      this.close(true);
      return false;
    }

    if (expectedFingerprint) {
      this.sendStatus(`主机密钥验证通过 (${this.hostKeyType}) ✓`, 'host_key_accepted');
      if (!expectedKeyType && this.allowHostKeyMutation) {
        // Not a first-seen write: only backfill metadata on this exact existing pin.
        try {
          this.ws.send(JSON.stringify({ type: 'host_key_type_learned', ...commonMessage, firstSeen: false }));
        } catch {
          /* WebSocket 已关闭 */
        }
      }
      return true;
    }

    try {
      this.ws.send(
        JSON.stringify({
          type: 'host_key_verified',
          ...commonMessage,
          firstSeen: true,
        })
      );
    } catch {
      /* WebSocket 已关闭 */
    }
    this.sendStatus(
      `服务器指纹: ${this.hostKeyFingerprint} (${this.hostKeyType})（首次连接，验证通过）`,
      'host_key_first_seen',
      { fingerprint: this.hostKeyFingerprint, keyType: this.hostKeyType }
    );
    return true;
  }

  private async initKeys(keys: SessionKeys): Promise<{ send: DirectionKeys; receive: DirectionKeys }> {
    const cipherC2S = getCipherSpec(this.negotiatedCipherC2S);
    const cipherS2C = getCipherSpec(this.negotiatedCipherS2C);
    const encKeyC2S = keys.encKeyClientToServer.subarray(0, cipherC2S.keyLength);
    const encKeyS2C = keys.encKeyServerToClient.subarray(0, cipherS2C.keyLength);

    const encrypt = cipherC2S.aead
      ? new SSHAESGCMCipher(encKeyC2S, keys.ivClientToServer)
      : new SSHAESCTRCipher(encKeyC2S, keys.ivClientToServer);
    const decrypt = cipherS2C.aead
      ? new SSHAESGCMCipher(encKeyS2C, keys.ivServerToClient)
      : new SSHAESCTRCipher(encKeyS2C, keys.ivServerToClient);
    const encryptMac = cipherC2S.aead || this.negotiatedMacC2S === 'none'
      ? null : new SSHHMAC(this.negotiatedMacC2S, keys.integrityKeyC2S);
    const decryptMac = cipherS2C.aead || this.negotiatedMacS2C === 'none'
      ? null : new SSHHMAC(this.negotiatedMacS2C, keys.integrityKeyS2C);

    await encrypt.init();
    await decrypt.init();
    await encryptMac?.init();
    await decryptMac?.init();
    if (this.closed) throw new Error('SSH session closed during key exchange');
    return {
      send: { cipher: encrypt, mac: encryptMac, spec: cipherC2S },
      receive: { cipher: decrypt, mac: decryptMac, spec: cipherS2C },
    };
  }

  private async sendNewKeys(keys: SessionKeys): Promise<void> {
    try {
      const { send, receive } = await this.initKeys(keys);
      // Never retain the first exchange's keys across a socket write.
      if (this.state !== 'route-rekey') this.clearKeyMaterial(keys);
      const payload = Uint8Array.of(SSH_MSG_NEWKEYS);
      await this.sendEncryptedPacket(async () => {
        if (this.encryptCipher) return this.buildEncryptedPacket(payload);
        const packet = await SSHPacketBuilder.build(payload, 8, null, this.seqNumSend);
        this.seqNumSend = nextSequenceNumber(this.seqNumSend);
        return packet;
      }, undefined, () => this.activateSendKeys(send));
      if (this.closed) throw new Error('SSH session closed during key exchange');
      this.pendingReceiveKeys = receive;
      // No packets may use new TX before handoff.
      if (this.state === 'route-rekey') this.routeRekeyKeys = keys;
    } catch (error) {
      this.clearKeyMaterial(keys);
      throw error;
    }
  }

  private activateSendKeys(send: DirectionKeys): void {
    // Our NEWKEYS is the last packet to use the previous TX keys.
    this.encryptCipher = send.cipher;
    this.encryptMac = send.mac;
    this.activeCipherC2S = send.spec;
  }

  private activateReceiveKeys(): void {
    const pending = this.pendingReceiveKeys;
    if (!pending) throw new Error('SSH NEWKEYS arrived before verified key exchange');
    this.pendingReceiveKeys = null;

    // The peer's NEWKEYS used its previous keys. From now on RX uses the new keys.
    this.decryptCipher = pending.cipher;
    this.decryptMac = pending.mac;
    this.activeCipherS2C = pending.spec;
  }

  private clearKeyMaterial(keys: SessionKeys): void {
    keys.ivClientToServer.fill(0);
    keys.ivServerToClient.fill(0);
    keys.encKeyClientToServer.fill(0);
    keys.encKeyServerToClient.fill(0);
    keys.integrityKeyC2S.fill(0);
    keys.integrityKeyS2C.fill(0);
  }

  private async sendServiceRequest(): Promise<void> {
    const serviceName = 'ssh-userauth';
    const nameBytes = this.textEncoder.encode(serviceName);
    const serviceRequest = new Uint8Array(1 + 4 + nameBytes.length);
    serviceRequest[0] = SSH_MSG_SERVICE_REQUEST;
    new DataView(serviceRequest.buffer).setUint32(1, nameBytes.length, false);
    serviceRequest.set(nameBytes, 5);

    await this.sendEncrypted(serviceRequest);
  }

  private async authenticate(): Promise<void> {
    if (this.routeAuthentication) {
      if (!this.routeHostProof || !this.sessionID || !this.config.expectedFingerprint) {
        throw new Error('Missing authenticated route');
      }
      const proof = this.routeHostProof;
      this.routeHostProof = undefined;
      const packet = await this.routeAuthentication({
        ...proof, hash: this.sessionID, algorithms: this.serverSigAlgs,
      });
      if (this.closed) { packet.fill(0); return; }
      this.routePacket = packet;
    }
    // RFC 4252 §5.2: ask the server which methods may continue before
    // sending a password or signature. This avoids wasting a credential
    // attempt on hosts such as Serv00 that expose password verification only
    // through keyboard-interactive.
    this.activeAuthMethod = 'none';
    this.attemptedAuthMethods.add('none');
    if (this.routeAuthentication && this.config.authMethod === 'none') await this.sendRoutePacket();
    else await this.sendEncrypted(SSHAuth.buildNoneAuthRequest(this.config.username));
  }

  private async sendRoutePacket(): Promise<void> {
    const packet = this.routePacket;
    this.routePacket = undefined;
    if (!packet) throw new Error('Missing route authentication packet');
    try { await this.sendEncrypted(packet); }
    finally { packet.fill(0); }
  }

  private canUseAuthMethod(method: ActiveAuthMethod): boolean {
    // Explicit none mode must never send credentials or start interactive auth.
    if (this.config.authMethod === 'none') return method === 'none';
    switch (method) {
      case 'none':
        return true;
      case 'publickey':
        return (
          this.config.authMethod === 'publickey' &&
          Boolean((this.config.privateKey || this.routePacket) && this.sessionID)
        );
      case 'password':
        if (this.config.authMethod === 'publickey') {
          // Only an advertised additional factor may prompt after partial success.
          // Intermediate hops and shared sessions cannot surface authentication prompts.
          return this.partialAuthenticationStages > 0 && this.allowKeyboardInteractive &&
            this.config.sessionPolicy?.source !== 'share';
        }
        return typeof this.config.password === 'string';
      case 'keyboard-interactive':
        // 分享会话不能把所有者保存的密码交由接收者决定如何响应远端挑战。
        return this.allowKeyboardInteractive && this.config.sessionPolicy?.source !== 'share';
    }
  }

  private async authenticateWithMethod(method: ActiveAuthMethod): Promise<boolean> {
    if (this.attemptedAuthMethods.has(method) || !this.canUseAuthMethod(method)) {
      return false;
    }

    if (this.routeAuthentication && method === this.config.authMethod && method !== 'none') {
      this.activeAuthMethod = method;
      this.attemptedAuthMethods.add(method);
      await this.sendRoutePacket();
      return true;
    }
    let authRequest: Uint8Array;
    switch (method) {
      case 'none':
        authRequest = SSHAuth.buildNoneAuthRequest(this.config.username);
        break;
      case 'publickey':
        this.sendStatus('正在使用密钥认证...', 'auth_public_key');
        authRequest = await SSHAuth.buildPublicKeyAuthRequest(
          this.config.username,
          this.config.privateKey!,
          this.sessionID!,
          this.serverSigAlgs,
          false,
          this.config.certificate
        );
        break;
      case 'password':
        if (this.config.authMethod === 'publickey') {
          this.activeAuthMethod = method;
          this.attemptedAuthMethods.add(method);
          this.interactiveAuth.requestPasswordFactor();
          return true;
        }
        authRequest = SSHAuth.buildPasswordAuthRequest(this.config.username, this.config.password);
        break;
      case 'keyboard-interactive':
        this.clearPendingAuthChallenge();
        this.sendStatus('服务器要求交互式认证', 'auth_interactive_required');
        authRequest = SSHAuth.buildKeyboardInteractiveAuthRequest(this.config.username);
        break;
    }

    this.activeAuthMethod = method;
    this.attemptedAuthMethods.add(method);
    await this.sendEncrypted(authRequest);
    return true;
  }

  private selectNextAuthMethod(
    allowedMethods: string[],
    previousMethod: ActiveAuthMethod | null
  ): ActiveAuthMethod | null {
    const configuredFirst: ActiveAuthMethod[] =
      this.config.authMethod === 'publickey'
        ? ['publickey', 'password', 'keyboard-interactive']
        : ['password', 'keyboard-interactive'];
    // RFC 4252 allows a server to omit the list in a failure response. Keep
    // compatibility with such servers after the harmless "none" probe by
    // falling back to the user's configured primary method.
    const effectiveAllowedMethods =
      previousMethod === 'none' && allowedMethods.length === 0 ? configuredFirst : allowedMethods;
    const candidates = configuredFirst.filter(
      (method) =>
        effectiveAllowedMethods.includes(method) &&
        !this.attemptedAuthMethods.has(method) &&
        this.canUseAuthMethod(method)
    );

    return candidates.find((method) => method !== previousMethod) ?? candidates[0] ?? null;
  }

  private failAuthentication(message?: string, event?: string, normalClose: boolean = false): void {
    const wasInteractive = this.activeAuthMethod === 'keyboard-interactive';
    this.clearPendingAuthChallenge();
    this.activeAuthMethod = null;
    this.sendError(
      message ??
        (wasInteractive
          ? '交互式认证失败：服务器拒绝了响应'
          : '认证失败：用户名、凭据或交互式响应无效'),
      event ?? (wasInteractive ? 'auth_interactive_failed' : 'auth_failed')
    );
    this.close(normalClose);
  }

  private clearPendingAuthChallenge(): void {
    this.interactiveAuth.clear();
  }

  private handleKeyboardInteractiveInfoRequest(payload: Uint8Array): void {
    this.interactiveAuth.handleInfoRequest(payload);
  }

  private handleKeyboardInteractiveAck(message: Record<string, unknown>): void {
    this.interactiveAuth.handleAck(message);
  }

  private handleKeyboardInteractiveResponse(message: Record<string, unknown>): Promise<void> {
    return this.interactiveAuth.handleResponse(message);
  }

  private handleKeyboardInteractiveCancel(message: Record<string, unknown>): void {
    this.interactiveAuth.handleCancel(message);
  }

  private async handleAuthPacket(msgType: number, payload: Uint8Array): Promise<void> {
    switch (msgType) {
      case SSH_MSG_EXT_INFO: {
        // RFC 8301: SSH_MSG_EXT_INFO 是 NEWKEYS 之后第一条消息。
        // 这里解析 server-sig-algs 扩展（用于 RSA-SHA2 算法协商），只接收一次。
        if (this.serverSigAlgs.length > 0) {
          this.sendDebug('Duplicate SSH_MSG_EXT_INFO ignored');
          return;
        }
        try {
          this.serverSigAlgs = parseServerSigAlgs(payload);
          this.sendDebug(`Received ${this.serverSigAlgs.length} server signature algorithms`);
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          this.sendDebug(`Parse SSH_MSG_EXT_INFO failed: ${errMsg}`);
          this.serverSigAlgs = [];
        }
        return;
      }

      case SSH_MSG_SERVICE_ACCEPT:
        this.sendStatus('认证服务已接受，正在认证...', 'auth_service_accepted');
        await this.authenticate();
        break;

      case SSH_MSG_USERAUTH_SUCCESS:
        this.routePacket?.fill(0);
        this.routePacket = undefined;
        this.clearPendingAuthChallenge();
        this.activeAuthMethod = null;
        this.clearCredentials();
        if (this.onRouteHandoff) {
          this.requireRoutePin();
          this.state = 'route-rekey';
          this.isRekeying = true;
          await this.sendRekeyInit();
        } else {
          await this.enterAuthenticatedSession();
        }
        break;

      case SSH_MSG_USERAUTH_FAILURE: {
        if (this.interactiveAuth.hasPending()) {
          this.failAuthentication(
            '服务器在等待交互式认证响应时提前结束了当前认证步骤',
            'auth_interactive_protocol_error'
          );
          break;
        }

        let allowedMethods: string[];
        let partialSuccess = false;
        try {
          const result = SSHAuth.handleResponse(payload);
          allowedMethods = result.allowedMethods ?? [];
          partialSuccess = result.partialSuccess === true;
        } catch {
          this.failAuthentication(
            '服务器发送了无效的认证失败响应',
            'auth_interactive_protocol_error'
          );
          break;
        }

        if (this.config.authMethod === 'none') {
          this.failAuthentication(
            '服务器拒绝无认证（none）登录，请选择服务器支持的认证方式',
            'auth_none_rejected',
            true
          );
          break;
        }

        this.sendDebug(
          `Authentication failure: allowed=[${allowedMethods.join(',')}], partial=${partialSuccess}`
        );
        const previousMethod = this.activeAuthMethod;
        const configuredPrimaryMethod: ActiveAuthMethod =
          this.config.authMethod === 'publickey' ? 'publickey' : 'password';
        if (partialSuccess) {
          this.partialAuthenticationStages++;
          if (this.partialAuthenticationStages > MAX_PARTIAL_AUTHENTICATION_STAGES) {
            this.failAuthentication('多因素认证步骤过多，连接已终止', 'auth_interactive_limit');
            break;
          }
          // A partial success starts a new authentication factor. Methods that
          // failed only because the server required a different order may now
          // be attempted again (for example keyboard-interactive,publickey).
          this.attemptedAuthMethods.clear();
        } else if (
          (previousMethod === configuredPrimaryMethod || previousMethod === 'password') &&
          allowedMethods.includes(previousMethod)
        ) {
          // The configured credential was rejected and the server still
          // offers the same method. Do not reinterpret that rejection as an
          // interactive challenge merely because keyboard-interactive is
          // also advertised.
          this.sendDebug(`Credential authentication method rejected: ${previousMethod}`);
          this.failAuthentication(undefined, 'auth_failed', true);
          break;
        }

        const nextMethod = this.selectNextAuthMethod(allowedMethods, previousMethod);
        if (nextMethod && (await this.authenticateWithMethod(nextMethod))) {
          break;
        }

        if (!this.allowKeyboardInteractive &&
          (allowedMethods.includes('keyboard-interactive') ||
            (partialSuccess && this.config.authMethod === 'publickey' && allowedMethods.includes('password')))) {
          this.failAuthentication(undefined, 'auth_interactive_required', true);
          break;
        }
        // A server-side credential rejection is an expected authentication
        // outcome, not an internal WebSocket failure.
        this.failAuthentication(undefined, undefined, true);
        break;
      }

      case SSH_MSG_USERAUTH_INFO_REQUEST:
        if (this.activeAuthMethod === 'keyboard-interactive') {
          await this.handleKeyboardInteractiveInfoRequest(payload);
        } else if (this.activeAuthMethod === 'password') {
          // Message number 60 is SSH_MSG_USERAUTH_PASSWD_CHANGEREQ in the
          // password method (RFC 4252), not an RFC 4256 INFO_REQUEST.
          this.failAuthentication(
            '服务器要求更改已过期密码，当前版本暂不支持在认证期间修改密码',
            'auth_password_change_required'
          );
        } else if (this.activeAuthMethod === 'publickey') {
          // With publickey it is SSH_MSG_USERAUTH_PK_OK. CloudSSH always sends
          // the signature in its first request, so this response is unexpected.
          this.failAuthentication('服务器返回了意外的公钥认证确认', 'auth_protocol_error');
        } else {
          this.failAuthentication('服务器在认证方式探测阶段返回了意外消息', 'auth_protocol_error');
        }
        break;

      case SSH_MSG_UNIMPLEMENTED:
        break;
    }
  }

  private async enterAuthenticatedSession(): Promise<void> {
    this.sendStatus('认证成功', 'auth_success');
    this.startKeepalive();
    this.state = this.openShellOnAuth ? 'shell' : 'tunnel-ready';
    this.authenticatedSettled = true;
    this.authenticatedResolve();
    if (this.openShellOnAuth) await this.openShell();
  }

  private async openShell(): Promise<void> {
    const openMsg = this.shellChannel.buildOpenSession(0);
    await this.sendEncrypted(openMsg);
  }

  private getChannelIDFromPayload(payload: Uint8Array): number {
    // Most channel messages have recipient_channel at offset 1
    if (payload.length < 5) throw new Error('Truncated SSH channel ID');
    return readUint32(payload, 1);
  }

  private getChannelByID(localChannelID: number): SSHChannel | undefined {
    return this.channels.get(localChannelID);
  }

  private async handleSessionPacket(msgType: number, payload: Uint8Array): Promise<void> {
    switch (msgType) {
      case SSH_MSG_CHANNEL_OPEN_CONFIRMATION: {
        const channelID = this.getChannelIDFromPayload(payload);
        const channel = this.getChannelByID(channelID);
        if (!channel) {
          if (this.cancelledOpens.delete(channelID)) {
            // A local close raced the peer's OPEN_CONFIRMATION. Only now do we know the recipient.
            const late = new SSHChannel();
            late.handleOpenConfirmation(payload);
            await this.sendPacketReply(late.buildClose());
            return;
          }
          this.sendDebug(`CHANNEL_OPEN_CONFIRMATION for unknown channel ${channelID}`);
          return;
        }
        channel.handleOpenConfirmation(payload);
        this.sendDebug(
          `CHANNEL_OPEN_CONFIRMATION: channelID=${channelID}, remoteChannelID=${channel.getRemoteChannelID()}, isSFTP=${this.sftpHandler && channelID === this.sftpHandler.getChannelID()}`
        );

        const directPending = this.pendingDirectTcpip.get(channelID);
        if (directPending?.subsystem) {
          await this.sendPacketReply(channel.buildSubsystemRequest('sftp'));
        } else if (directPending) {
          clearTimeout(directPending.timeout);
          this.pendingDirectTcpip.delete(channelID);
          const stream = this.directTcpipStreams.get(channelID);
          if (stream) directPending.resolve(stream);
          else directPending.reject(new Error('direct-tcpip stream disappeared'));
        } else if (channel === this.shellChannel) {
          // Shell channel: send PTY request
          const ptyReq = channel.buildPTYRequest(this.terminalSize.cols, this.terminalSize.rows);
          await this.sendPacketReply(ptyReq);
        } else if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
          // SFTP channel: send subsystem request
          this.sendDebug(`SFTP channel confirmed, sending subsystem request`);
          const subsystemReq = channel.buildSubsystemRequest('sftp');
          await this.sendPacketReply(subsystemReq);
        } else {
          // Exec channel: send exec request
          const execCh = this.activeExecChannels.get(channelID);
          if (execCh) {
            execCh.onOpenConfirmation();
            this.sendDebug(`Exec channel confirmed: channelID=${channelID}`);
          }
        }
        break;
      }

      case SSH_MSG_CHANNEL_OPEN_FAILURE: {
        const channelID = this.getChannelIDFromPayload(payload);
        if (this.cancelledOpens.delete(channelID)) return;
        const description = this.textDecoder.decode(packetString(payload, 9));
        const reasonCode = readUint32(payload, 5);

        this.channels.delete(channelID);

        const directPending = this.pendingDirectTcpip.get(channelID);
        const directStream = this.directTcpipStreams.get(channelID);
        if (directPending || directStream) {
          if (directPending) {
            clearTimeout(directPending.timeout);
            directPending.reject(
              new Error(`跳板服务器拒绝 TCP 转发：${description || `reason ${reasonCode}`}`)
            );
            this.pendingDirectTcpip.delete(channelID);
          }
          directStream?.remoteClose(
            new Error(description || `direct-tcpip rejected (${reasonCode})`)
          );
          this.directTcpipStreams.delete(channelID);
        } else if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
          // SFTP channel open failed - notify frontend, don't close terminal
          this.sendDebug(`SFTP channel open failed: reason=${reasonCode}, desc=${description}`);
          this.sendSFTPError('init', `服务器不支持 SFTP: ${description}`);
          this.sftpHandler.dispose();
          this.sftpHandler = null;
        } else if (this.isExecChannel(channelID)) {
          // Exec channel open failed - reject just this command, keep SSH session alive.
          this.activeExecChannels.get(channelID)?.onChannelOpenFailure();
          this.sendDebug(`Exec channel open failed: channelID=${channelID}, reason=${reasonCode}`);
        } else if (channelID === this.shellChannel.getLocalChannelID()) {
          // Shell channel failed - close connection
          this.sendError('通道打开被拒绝', 'channel_rejected');
          this.close();
        }
        break;
      }

      case SSH_MSG_CHANNEL_SUCCESS: {
        const channelID = this.getChannelIDFromPayload(payload);
        const pending = this.pendingDirectTcpip.get(channelID);
        if (pending?.subsystem) {
          clearTimeout(pending.timeout);
          this.pendingDirectTcpip.delete(channelID);
          const stream = this.directTcpipStreams.get(channelID);
          if (stream) pending.resolve(stream);
          else pending.reject(new Error('SFTP channel unavailable'));
          break;
        }
        if (channelID === this.shellChannel.getLocalChannelID() && this.state === 'shell') {
          // PTY request confirmed, send shell request
          const shellReq = this.shellChannel.buildShellRequest();
          await this.sendPacketReply(shellReq);
          this.state = 'shell-requested';
          this.shellReadyTimeout = setTimeout(async () => {
            if (this.state === 'shell-requested') {
              this.state = 'ready';
              await this.onShellReady();
            }
          }, 3000);
        } else if (
          channelID === this.shellChannel.getLocalChannelID() &&
          this.state === 'shell-requested'
        ) {
          // Shell request confirmed
          if (this.shellReadyTimeout) {
            clearTimeout(this.shellReadyTimeout);
            this.shellReadyTimeout = null;
          }
          this.state = 'ready';
          await this.onShellReady();
        } else if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
          // SFTP subsystem request confirmed - send SFTP init
          this.sendDebug(`SFTP CHANNEL_SUCCESS received, calling onSubsystemReady`);
          const handler = this.sftpHandler;
          void handler.onSubsystemReady().catch((error) => {
            const errMsg = error instanceof Error ? error.message : String(error);
            this.sendDebug(`SFTP onSubsystemReady ERROR: ${errMsg}`);
            if (this.sftpHandler === handler) {
              this.sendSFTPError('init', `SFTP 初始化失败: ${errMsg}`);
            }
          });
        } else {
          this.activeExecChannels.get(channelID)?.onRequestSuccess();
        }
        break;
      }

      case SSH_MSG_CHANNEL_FAILURE: {
        const channelID = this.getChannelIDFromPayload(payload);
        const pending = this.pendingDirectTcpip.get(channelID);
        if (pending?.subsystem) {
          clearTimeout(pending.timeout);
          this.pendingDirectTcpip.delete(channelID);
          pending.reject(new Error('SFTP subsystem rejected'));
          this.directTcpipStreams.get(channelID)?.remoteClose(new Error('SFTP subsystem rejected'));
          break;
        }
        if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
          this.sendSFTPError('init', 'SFTP subsystem 请求被拒绝');
          this.sftpHandler.dispose();
          this.sftpHandler = null;
        } else if (this.activeExecChannels.has(channelID)) {
          this.activeExecChannels.get(channelID)?.onRequestFailure();
        } else if (
          channelID === this.shellChannel.getLocalChannelID() &&
          (this.state === 'shell' || this.state === 'shell-requested')
        ) {
          this.sendError('PTY 或 Shell 请求被拒绝', 'pty_shell_rejected');
          this.close();
        }
        break;
      }

      case SSH_MSG_CHANNEL_DATA: {
        const channelID = this.getChannelIDFromPayload(payload);
        const channel = this.getChannelByID(channelID);
        if (!channel) {
          this.sendDebug(`CHANNEL_DATA for unknown channel ${channelID}`);
          return;
        }

        const directStream = this.directTcpipStreams.get(channelID);
        if (directStream) {
          const forwardedData = channel.handleChannelData(payload);
          directStream.push(forwardedData);
        } else if (channel === this.shellChannel) {
          // Shell channel data - forward to terminal
          if (this.state === 'shell-requested') {
            if (this.shellReadyTimeout) {
              clearTimeout(this.shellReadyTimeout);
              this.shellReadyTimeout = null;
            }
            this.state = 'ready';
            await this.onShellReady();
          }
          const outputData = channel.handleChannelData(payload);
          if (this.isDetached()) {
            this.handleDetachedTerminalOutput(outputData, channel);
          } else {
            if (!this.forwardTerminalOutput(outputData)) return;
            this.recordShareTerminalOutput(outputData);
            this.queueLocalWindowAdjust(outputData.length, channel);
          }
          // Feed terminal context for Agent
          try {
            this.terminalContext.appendOutput(this.terminalContextDecoder.decode(outputData, { stream: true }));
          } catch {
            /* 解码/追加失败不影响主会话，静默忽略 */
          }
        } else if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
          // SFTP channel data - forward to SFTP handler
          const sftpData = channel.handleChannelData(payload);
          this.sendDebug(
            () =>
              `SFTP CHANNEL_DATA received: channelID=${channelID}, dataLen=${sftpData.length}, firstByte=${sftpData[0]}`
          );
          this.sftpHandler.onChannelData(sftpData);
          this.queueLocalWindowAdjust(sftpData.length, channel);
        } else {
          // Exec channel data (Agent)
          const execCh = this.activeExecChannels.get(channelID);
          if (execCh) {
            const execData = channel.handleChannelData(payload);
            if (execCh.onData(execData)) {
              this.queueLocalWindowAdjust(execData.length, channel);
            } else {
              // 捕获达到硬上限：停止续 window 并关闭通道，sshd 会终止远端命令
              await this.terminateExecChannelOnCaptureLimit(channelID, channel, execCh);
            }
          }
        }
        break;
      }

      case SSH_MSG_CHANNEL_EXTENDED_DATA: {
        const channelID = this.getChannelIDFromPayload(payload);
        const channel = this.getChannelByID(channelID);
        if (!channel) return;
        const stderrData = packetString(payload, 9);

        if (channel === this.shellChannel) {
          if (this.isDetached()) {
            this.handleDetachedTerminalOutput(stderrData, channel);
          } else {
            if (!this.forwardTerminalOutput(stderrData)) return;
            this.recordShareTerminalOutput(stderrData);
            this.queueLocalWindowAdjust(stderrData.length, channel);
          }
        } else {
          // Exec channel extended data (stderr for Agent)
          const execCh = this.activeExecChannels.get(channelID);
          if (execCh) {
            if (execCh.onExtendedData(stderrData)) {
              this.queueLocalWindowAdjust(stderrData.length, channel);
            } else {
              await this.terminateExecChannelOnCaptureLimit(channelID, channel, execCh);
            }
          }
        }
        break;
      }

      case SSH_MSG_CHANNEL_WINDOW_ADJUST: {
        const channelID = this.getChannelIDFromPayload(payload);
        const channel = this.getChannelByID(channelID);
        if (channel) {
          channel.handleWindowAdjust(payload);
          const waiters = this.channelWindowWaiters.get(channelID);
          if (waiters) {
            this.channelWindowWaiters.delete(channelID);
            for (const wake of waiters) wake();
          }
          if (channel === this.shellChannel) {
            void this.flushChannelDataQueue();
          } else if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
            this.sftpHandler.onWindowAdjust();
          }
        }
        break;
      }

      case SSH_MSG_CHANNEL_EOF: {
        const channelID = this.getChannelIDFromPayload(payload);
        if (channelID === this.shellChannel.getLocalChannelID()) {
          // Shell channel EOF - close connection
          this.sendStatus('会话已结束', 'session_ended');
          this.close(true);
        } else {
          // Other channel EOF
          this.sendDebug(`Non-shell channel EOF: channelID=${channelID}`);
          if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
            this.sftpHandler.onChannelEof();
            this.sftpHandler.dispose();
            this.sftpHandler = null;
            const channel = this.channels.get(channelID);
            this.channels.delete(channelID);
            // EOF only ends the inbound stream. We are done too, so initiate
            // CLOSE now; the peer's subsequent CLOSE must not get a second reply.
            if (channel && this.canCloseChannel(channelID, channel)) {
              await this.sendPacketReply(channel.buildClose());
            }
          }
          const directStream = this.directTcpipStreams.get(channelID);
          if (directStream) {
            directStream.remoteEof();
          }
          const execCh = this.activeExecChannels.get(channelID);
          if (execCh) {
            execCh.onEof();
          }
        }
        break;
      }

      case SSH_MSG_CHANNEL_CLOSE: {
        const channelID = this.getChannelIDFromPayload(payload);
        if (channelID === this.shellChannel.getLocalChannelID()) {
          // Shell channel closed - close connection
          this.sendStatus('会话已结束', 'session_ended');
          this.close(true);
        } else {
          // Other channel closed
          this.sendDebug(`Non-shell channel closed: channelID=${channelID}`);

          // Reply CLOSE if we haven't sent it yet (RFC 4254 §5.3)
          const channel = this.channels.get(channelID);
          if (channel?.isOpenConfirmed() && !channel.isClosed()) {
            try {
              await this.sendPacketReply(channel.buildClose());
            } catch {
              // Ignore send errors during close
            }
          }

          this.channels.delete(channelID);
          const directStream = this.directTcpipStreams.get(channelID);
          if (directStream) {
            directStream.remoteClose();
            this.directTcpipStreams.delete(channelID);
            const waiters = this.channelWindowWaiters.get(channelID);
            this.channelWindowWaiters.delete(channelID);
            if (waiters) for (const wake of waiters) wake();
          }
          if (this.sftpHandler && channelID === this.sftpHandler.getChannelID()) {
            this.sftpHandler.onChannelClosed();
            this.sftpHandler.dispose();
            this.sftpHandler = null;
          }
          const execCh = this.activeExecChannels.get(channelID);
          if (execCh) {
            execCh.onClose();
            this.activeExecChannels.delete(channelID);
          }
        }
        break;
      }

      case SSH_MSG_CHANNEL_REQUEST: {
        // Parse server-initiated CHANNEL_REQUEST (e.g., exit-status for exec channels)
        const reqChannelID = this.getChannelIDFromPayload(payload);
        const type = packetString(payload, 5);
        const offset = 10 + type.length; // includes want_reply
        if (payload.length < offset) throw new Error('Truncated SSH channel request');
        const reqType = this.textDecoder.decode(type);

        if (reqType === 'exit-status') {
          const execCh = this.activeExecChannels.get(reqChannelID);
          if (execCh && payload.length - offset >= 4) {
            const exitCode = readUint32(payload, offset);
            execCh.onExitStatus(exitCode);
            this.sendDebug(
              `Exec channel exit-status: channelID=${reqChannelID}, exitCode=${exitCode}`
            );
          }
        } else if (reqType === 'exit-signal') {
          const execCh = this.activeExecChannels.get(reqChannelID);
          if (execCh) {
            // According to RFC 4254 §6.10, exit-signal contains: string signal name, boolean core dumped, string error message...
            // We set a non-zero exit code (e.g., 1) to represent abnormal termination, avoiding incorrect 4-byte parsing.
            execCh.onExitStatus(1);
            this.sendDebug(`Exec channel exit-signal received: channelID=${reqChannelID}`);
          }
        }
        break;
      }

      case SSH_MSG_DISCONNECT:
        this.sendStatus('服务器断开连接', 'remote_closed');
        this.close(true);
        break;

      case SSH_MSG_IGNORE:
      case SSH_MSG_DEBUG:
      case SSH_MSG_UNIMPLEMENTED:
        break;
    }
  }

  async handleWebSocketMessage(data: string | ArrayBuffer): Promise<void> {
    if (this.onRouteHandoff && (this.state !== 'auth' || typeof data !== 'string')) return;
    if (typeof data === 'string') {
      let parsed: any;
      // 仅对可能为 JSON 的消息尝试解析（以 { 开头），避免终端输入产生噪音日志
      if (data.charCodeAt(0) === 123) {
        try {
          parsed = JSON.parse(data);
        } catch (e) {
          this.sendDebug(() => `JSON parse failed: ${e instanceof Error ? e.message : e}`);
        }
      }

      if (parsed && typeof parsed === 'object') {
        if (parsed.type === 'auth_challenge_ack') {
          this.handleKeyboardInteractiveAck(parsed);
          return;
        }
        if (parsed.type === 'auth_response') {
          await this.handleKeyboardInteractiveResponse(parsed);
          return;
        }
        if (parsed.type === 'auth_cancel') {
          this.handleKeyboardInteractiveCancel(parsed);
          return;
        }
        if (this.onRouteHandoff) return;
        if (parsed.type === 'terminal_output_ack') {
          if (!this.closed && !this.isDetached()) {
            this.terminalOutputGuard.acknowledge(parsed.id, parsed.bytes);
          }
          return;
        }
        if (parsed.type === 'ping') {
          this.ws.send(terminalPong(parsed.id));
          return;
        }
        if (parsed.type === 'resize') {
          this.recordUserActivity();
          await this.handleResize(parsed.cols, parsed.rows);
          return;
        }

        if (parsed.type === 'agent_sync') {
          this.sendAgentState(parsed.syncId);
          return;
        }

        // Agent messages
        // agent_stop / agent_confirm 已由 durable-object.ts 在 webSocketMessage 入口
        // 提前拦截并通过 handleAgentControl 同步处理，不再到达此处。
        if (parsed.type === 'agent_start') {
          this.recordUserActivity();
          await this.handleAgentStart(
            parsed.message,
            parsed.user_id,
            parsed.locale,
            parsed.timezone,
            parsed.supersede === true,
            typeof parsed.userIndex === 'number' ? parsed.userIndex : undefined,
            typeof parsed.requestId === 'string' && parsed.requestId.length <= 64 ? parsed.requestId : undefined,
            typeof parsed.resumeContext === 'string'
              ? parsed.resumeContext.slice(0, MAX_AGENT_RESUME_CLIENT_BYTES * 4)
              : undefined
          );
          return;
        }

        // NOTE: SFTP control messages are handled over the dedicated SFTP WebSocket.
      }

      if (this.state !== 'ready' && this.state !== 'rekey') return;
      if (this.config.sessionPolicy?.source === 'share' && !this.shareAuditStarted) return;

      this.recordUserActivity();
      this.enqueueChannelData(this.textEncoder.encode(data));
    } else {
      if (this.state !== 'ready' && this.state !== 'rekey') return;
      if (this.config.sessionPolicy?.source === 'share' && !this.shareAuditStarted) return;

      this.recordUserActivity();
      this.enqueueChannelData(new Uint8Array(data));
    }
  }

  async handleSFTPWebSocketMessage(
    data: string | ArrayBuffer, source: SSHSessionClient | null = this.sftpWs
  ): Promise<void> {
    if (this.onRouteHandoff || this.sftpWs !== source) return;
    if (typeof data === 'string') {
      if (data.length > MAX_SFTP_CONTROL_CHARS) {
        this.sendSFTPError('protocol', 'SFTP control message too large');
        return;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(data);
      } catch {
        this.sendSFTPError('protocol', 'Invalid SFTP message format');
        return;
      }

      if (parsed?.type === 'ping') {
        this.sendSFTPJSON({ type: 'pong' });
        return;
      }

      this.recordUserActivity();

      if (typeof parsed?.type !== 'string' || !parsed.type.startsWith('sftp_')) {
        this.sendSFTPError('protocol', 'Invalid SFTP message type');
        return;
      }

      if (parsed.type === 'sftp_download_cancel') {
        const handler = this.sftpHandler;
        if (!(await this.auditSFTPRequest(parsed)) || source !== this.sftpWs) return;
        if (handler === this.sftpHandler) handler?.cancelDownload();
        return;
      }

      // Both tagged and legacy cancels must finish closing the old handle
      // before the next OPEN can install its upload state.
      const requestId = this.getSFTPRequestId(parsed);
      const operation = this.getSFTPOperation(parsed.type);
      const queue = (this.sftpQueue ??= { tail: Promise.resolve(), tasks: 0, chars: 0 });
      if (queue.tasks >= 1024 || queue.chars + data.length > MAX_SFTP_CONTROL_CHARS) {
        this.sendSFTPError(operation, 'SFTP control queue full', requestId);
        return;
      }
      const chars = data.length;
      queue.tasks++;
      queue.chars += chars;
      this.enqueueSFTPTask(queue, operation, async () => {
        try {
          if (!this.closed && this.sftpWs === source) await this.handleSFTPMessage(parsed, requestId);
        } finally {
          queue.tasks--;
          queue.chars -= chars;
        }
      }, requestId);
      return;
    }

    if (!this.sftpHandler) {
      this.sendSFTPError('upload', 'SFTP 未初始化，请先发送 sftp_init');
      return;
    }

    this.recordUserActivity();
    const chunk = new Uint8Array(data);
    void this.sftpHandler.onUploadChunk(chunk).catch((error) => {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.sendDebug(`SFTP upload chunk ERROR: ${errMsg}`);
    });
  }

  private getSFTPRequestId(msg: any): string | undefined {
    const tagged = msg.type === 'sftp_list' || msg.type === 'sftp_edit_read' ||
      msg.type === 'sftp_stat' || msg.type === 'sftp_upload_cancel' ||
      (msg.type === 'sftp_mkdir' && msg.ensureDirectory === true);
    return tagged && typeof msg.requestId === 'string' && msg.requestId.length > 0 &&
      msg.requestId.length <= 64 ? msg.requestId : undefined;
  }

  private async handleSFTPMessage(msg: any, requestId = this.getSFTPRequestId(msg)): Promise<void> {
    if (!requestId && ((msg.type === 'sftp_mkdir' && msg.ensureDirectory === true) ||
        (msg.type === 'sftp_upload_cancel' && msg.requestId !== undefined))) {
      this.sendSFTPError(this.getSFTPOperation(msg.type), 'Invalid SFTP request ID');
      return;
    }
    if (this.state !== 'ready') {
      this.sendSFTPError(this.getSFTPOperation(msg.type), 'SSH 连接未就绪', requestId);
      return;
    }

    if (this.config.sessionPolicy?.source === 'share' && !this.config.sessionPolicy.allowSftp) {
      this.sendSFTPError(this.getSFTPOperation(msg.type), '当前分享会话不允许使用 SFTP', requestId);
      return;
    }

    if (msg.type === 'sftp_init') {
      await this.openSFTPChannel();
      return;
    }

    if (!this.sftpHandler) {
      this.sendSFTPError(this.getSFTPOperation(msg.type), 'SFTP 未初始化，请先发送 sftp_init', requestId);
      return;
    }

    if (!validSftpPaths(msg)) {
      this.sendSFTPError(this.getSFTPOperation(msg.type), 'Invalid SFTP path', requestId);
      return;
    }
    const handler = this.sftpHandler;
    if (!(await this.auditSFTPRequest(msg)) || handler !== this.sftpHandler) return;

    switch (msg.type) {
      case 'sftp_list':
        await this.sftpHandler.listDirectory(msg.path || '.', requestId);
        break;
      case 'sftp_stat':
        await this.sftpHandler.stat(msg.path, requestId);
        break;
      case 'sftp_download':
        await this.sftpHandler.downloadFile(msg.path);
        break;
      case 'sftp_download_archive':
        await this.sftpHandler.downloadArchive(msg.paths, msg.filename);
        break;
      case 'sftp_edit_read':
        await this.sftpHandler.editReadFile(msg.path, requestId);
        break;
      case 'sftp_download_cancel':
        this.sftpHandler.cancelDownload();
        break;
      case 'sftp_upload_start':
        await this.sftpHandler.uploadStart(
          msg.path,
          msg.size === undefined ? 0 : msg.size,
          msg.overwrite === true,
          msg.resumeOffset === undefined ? 0 : msg.resumeOffset
        );
        break;
      case 'sftp_upload_end':
        await this.sftpHandler.uploadEnd(
          typeof msg.expectedHash === 'string' ? msg.expectedHash : undefined
        );
        break;
      case 'sftp_upload_cancel':
        await this.sftpHandler.uploadCancel(false, requestId);
        break;
      case 'sftp_delete':
        await this.sftpHandler.deletePath(msg.path);
        break;
      case 'sftp_rename':
        await this.sftpHandler.renamePath(msg.oldPath, msg.newPath);
        break;
      case 'sftp_mkdir':
        if (msg.ensureDirectory === true && requestId) {
          await this.sftpHandler.ensureUploadDirectory(msg.path, requestId);
        } else if (msg.ensureDirectory !== true) {
          await this.sftpHandler.makeDirectory(msg.path);
        }
        break;
      case 'sftp_rmdir':
        await this.sftpHandler.removeDirectory(msg.path);
        break;
      case 'sftp_close':
        this.closeSFTPChannel();
        break;
    }
  }

  private async openSFTPChannel(): Promise<void> {
    if (this.sftpHandler) {
      this.sendSFTPError('init', 'SFTP 已经打开');
      return;
    }

    const channelID = this.nextChannelID++;
    const sftpChannel = new SSHChannel(this.channelMaxPacketSize);
    this.channels.set(channelID, sftpChannel);

    const handler = new SFTPHandler(
      channelID,
      sftpChannel,
      (chunk, channel) => this.sendEncryptedChannelData(chunk, channel),
      (msg: any) => {
        if (this.sftpHandler !== handler) return;
        this.sendDebug(() => `SFTP sendJSON: type=${msg.type}`);
        this.auditSFTPResult(msg);
        this.sendSFTPJSON(msg);
      },
      (data: Uint8Array) => {
        if (this.sftpHandler !== handler) return;
        this.sendDebug(() => `SFTP sendBinary: len=${data.length}`);
        this.sendSFTPBinary(data);
      },
      (message: string) => {
        this.sendDebug(message);
      },
      this.debugMode,
      (remotePath: string, signal?: AbortSignal) => this.computeRemoteChecksum(remotePath, signal),
      this.config.transportType === 'cf_tunnel'
    );

    this.sftpHandler = handler;
    const openMsg = sftpChannel.buildOpenSession(channelID);
    await this.sendEncrypted(openMsg);
    this.sendDebug(
      `SFTP channel open requested, channelID=${channelID}, channels count=${this.channels.size}`
    );
  }

  private enqueueSFTPTask(
    queue: { tail: Promise<void>; tasks: number; chars: number },
    operation: string,
    task: () => Promise<void> | void,
    requestId?: string
  ): void {
    const recipient = this.sftpWs;
    const run = queue.tail.then(async () => {
      await task();
    });

    queue.tail = run.catch((error) => {
      if (recipient !== this.sftpWs) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.sendDebug(`SFTP task ERROR: ${errMsg}`);
      this.sendSFTPError(operation, `SFTP 操作失败: ${errMsg}`, requestId);
    });
  }

  private sendSFTPAttachUrl(): void {
    if (!this.sftpAttachUrl) return;
    if (this.config.sessionPolicy?.source === 'share' && !this.config.sessionPolicy.allowSftp)
      return;
    try {
      this.ws.send(JSON.stringify({ type: 'sftp_attach', url: this.sftpAttachUrl }));
    } catch (e) {
      this.sendDebug(() => `Send sftp_attach url failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  private getSFTPOperation(type: string | undefined): string {
    switch (type) {
      case 'sftp_init':
        return 'init';
      case 'sftp_list':
        return 'list';
      case 'sftp_stat':
        return 'stat';
      case 'sftp_download':
      case 'sftp_download_archive':
      case 'sftp_download_cancel':
        return 'download';
      case 'sftp_edit_read':
        return 'edit';
      case 'sftp_upload_start':
      case 'sftp_upload_end':
      case 'sftp_upload_cancel':
        return 'upload';
      case 'sftp_delete':
        return 'delete';
      case 'sftp_rename':
        return 'rename';
      case 'sftp_mkdir':
        return 'mkdir';
      case 'sftp_rmdir':
        return 'rmdir';
      default:
        return 'protocol';
    }
  }

  private async auditSFTPRequest(msg: Record<string, unknown>): Promise<boolean> {
    if (this.config.sessionPolicy?.source !== 'share') return true;
    const operation = this.getSFTPOperation(typeof msg.type === 'string' ? msg.type : undefined);
    const auditable = new Set(['download', 'edit', 'upload', 'delete', 'rename', 'mkdir', 'rmdir']);
    if (!auditable.has(operation)) return true;
    if (msg.type === 'sftp_upload_end') return true;

    const details: Record<string, unknown> = { operation };
    if (typeof msg.path === 'string') details.path = msg.path.slice(0, 4096);
    if (msg.type === 'sftp_download_archive') {
      details.archive = true;
      if (typeof msg.filename === 'string') details.filename = msg.filename.slice(0, 255);
      if (Array.isArray(msg.paths)) {
        const stringPaths = msg.paths.filter((p): p is string => typeof p === 'string');
        details.pathCount = stringPaths.length;
        if (stringPaths.length > 0) {
          details.path = stringPaths[0].slice(0, 4096);
          details.paths = stringPaths.slice(0, 20).map((p) => p.slice(0, 512));
        }
      }
    }
    if (typeof msg.oldPath === 'string') details.oldPath = msg.oldPath.slice(0, 4096);
    if (typeof msg.newPath === 'string') details.newPath = msg.newPath.slice(0, 4096);
    if (typeof msg.size === 'number' && Number.isFinite(msg.size))
      details.size = Math.max(0, Math.floor(msg.size));
    if (msg.type === 'sftp_download_cancel' || msg.type === 'sftp_upload_cancel') {
      details.cancelled = true;
    } else {
      this.sftpAuditContext.set(operation, details);
    }
    const recorded = await this.writeShareAudit('sftp.request', details);
    if (!recorded) {
      this.sendSFTPError(operation, '审计记录写入失败，分享会话已终止');
      this.close(true);
    }
    return recorded;
  }

  private auditSFTPResult(msg: Record<string, unknown>): void {
    if (this.config.sessionPolicy?.source !== 'share' || typeof msg.type !== 'string') return;
    const successTypes: Record<string, string> = {
      sftp_download_done: 'download',
      sftp_edit_done: 'edit',
      sftp_upload_complete: 'upload',
      sftp_delete_result: 'delete',
      sftp_rename_result: 'rename',
      sftp_mkdir_result: 'mkdir',
      sftp_rmdir_result: 'rmdir',
    };
    const cancelledTypes: Record<string, string> = {
      sftp_download_cancelled: 'download',
      sftp_upload_cancelled: 'upload',
    };
    let operation = successTypes[msg.type];
    let success = true;
    let cancelled = false;
    if (!operation && cancelledTypes[msg.type]) {
      operation = cancelledTypes[msg.type];
      cancelled = true;
    }
    if (msg.type === 'sftp_error' && typeof msg.operation === 'string') {
      operation = msg.operation;
      success = false;
    }
    if (!operation || !this.sftpAuditContext.has(operation)) return;
    const details: Record<string, unknown> = {
      ...this.sftpAuditContext.get(operation),
      success,
      ...(cancelled ? { cancelled: true } : {}),
    };
    if (typeof msg.size === 'number' && Number.isFinite(msg.size))
      details.transferredSize = Math.max(0, Math.floor(msg.size));
    if (!success && typeof msg.message === 'string') details.error = msg.message.slice(0, 512);
    this.sftpAuditContext.delete(operation);
    this.runShareBackground(
      this.writeShareAudit('sftp.result', details).then((recorded) => {
        if (!recorded) this.close(true);
      })
    );
  }

  private sendSFTPError(operation: string, message: string, requestId?: string): void {
    this.sendSFTPJSON({
      type: 'sftp_error',
      operation,
      message,
      ...(requestId ? { requestId } : {}),
    });
  }

  private sendSFTPJSON(msg: any): void {
    const payload = JSON.stringify(msg);
    if (this.sftpWs) {
      try {
        this.sftpWs.send(payload);
        return;
      } catch {
        this.sftpWs = null;
      }
    }
  }

  private sendSFTPBinary(data: Uint8Array): void {
    if (this.sftpWs) {
      try {
        this.sftpWs.send(data);
        return;
      } catch {
        this.sftpWs = null;
      }
    }

    this.sendDebug('SFTP binary dropped because SFTP WebSocket is not connected');
  }

  private canCloseChannel(channelID: number, channel: SSHChannel): boolean {
    if (this.closed || channel.isClosed()) return false;
    if (channel.isOpenConfirmed()) return true;
    // Never address the placeholder remote ID. Bound the remembered IDs even for a silent peer.
    if (this.cancelledOpens.size >= MAX_CANCELLED_OPENS) {
      this.cancelledOpens.delete(this.cancelledOpens.values().next().value!);
    }
    this.cancelledOpens.add(channelID);
    return false;
  }

  private closeSFTPChannel(): void {
    if (!this.sftpHandler) return;

    const channelID = this.sftpHandler.getChannelID();
    const channel = this.channels.get(channelID);

    if (channel && this.canCloseChannel(channelID, channel)) {
      const eof = channel.buildEof();
      const close = channel.buildClose();
      void this.sendEncrypted(eof)
        .then(() => this.sendEncrypted(close))
        .catch(() => {});
    }

    this.channels.delete(channelID);
    this.sftpHandler.dispose();
    this.sftpHandler = null;
  }

  private enqueueChannelData(data: Uint8Array): void {
    if (data.length === 0) return;

    // 浏览器→服务器输入积压上限：浏览器失去响应时 channelDataQueue 会无界堆积，
    // 超限直接关闭会话（常规重连即可恢复，无需等待远端超时）。
    if (this.channelDataQueueBytes + data.length > MAX_INPUT_QUEUE_BYTES) {
      this.sendError('终端输入积压过多（客户端可能已无响应），连接已关闭', 'input_backlog_closed');
      this.close();
      return;
    }

    this.channelDataQueueBytes += data.length;
    this.channelDataQueue.push(data);
    void this.flushChannelDataQueue();
  }

  private async flushChannelDataQueue(): Promise<void> {
    if (this.channelDataFlushInProgress || this.closed) return;

    this.channelDataFlushInProgress = true;
    try {
      while (!this.closed && this.channelDataQueueHead < this.channelDataQueue.length) {
        const current = this.channelDataQueue[this.channelDataQueueHead]!;
        const chunk = this.shellChannel.takeChannelDataChunk(current, this.channelDataQueueOffset);
        if (!chunk) break;

        await this.sendEncryptedChannelData(chunk, this.shellChannel);
        if (this.closed) break;
        this.channelDataQueueOffset += chunk.bytesConsumed;

        if (this.channelDataQueueOffset >= current.length) {
          this.channelDataQueue[this.channelDataQueueHead++] = undefined;
          if (this.channelDataQueueHead >= 64 && this.channelDataQueueHead * 2 >= this.channelDataQueue.length) {
            this.channelDataQueue = this.channelDataQueue.slice(this.channelDataQueueHead);
            this.channelDataQueueHead = 0;
          }
          this.channelDataQueueOffset = 0;
          this.channelDataQueueBytes -= current.length;
        }
      }

      if (this.channelDataQueueHead > 0) {
        this.channelDataQueue = this.channelDataQueue.slice(this.channelDataQueueHead);
        this.channelDataQueueHead = 0;
      }
    } catch (error) {
      if (this.closed) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.sendDebug(`flushChannelDataQueue ERROR: ${errMsg}`);
      this.sendError(`发送数据失败: ${errMsg}`, 'send_data_failed', { message: errMsg });
      this.close();
    } finally {
      this.channelDataFlushInProgress = false;
    }
  }

  private async sendDirectTcpipData(
    channelID: number,
    channel: SSHChannel,
    data: Uint8Array
  ): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
      if (!this.directTcpipStreams.has(channelID) || channel.isClosed()) {
        throw new Error('direct-tcpip channel closed while writing');
      }
      const chunk = channel.takeChannelDataChunk(data, offset);
      if (!chunk) {
        await new Promise<void>((resolve) => {
          const waiters = this.channelWindowWaiters.get(channelID) || [];
          waiters.push(resolve);
          this.channelWindowWaiters.set(channelID, waiters);
        });
        continue;
      }
      await this.sendEncryptedChannelData(chunk, channel);
      offset += chunk.bytesConsumed;
    }
  }

  private async closeDirectTcpipChannel(channelID: number, channel: SSHChannel): Promise<void> {
    this.directTcpipStreams.delete(channelID);
    this.channels.delete(channelID);
    const waiters = this.channelWindowWaiters.get(channelID);
    this.channelWindowWaiters.delete(channelID);
    if (waiters) for (const wake of waiters) wake();
    if (!this.canCloseChannel(channelID, channel)) return;
    try {
      await this.sendEncrypted(channel.buildEof());
      await this.sendEncrypted(channel.buildClose());
    } catch {
      // The parent SSH session may already be closing.
    }
  }

  private async handleResize(cols: unknown, rows: unknown): Promise<void> {
    if (!this.updateTerminalSize(cols, rows)) return;
    if (this.state !== 'ready') return;

    const resizeMsg = this.shellChannel.buildWindowChange(
      this.terminalSize.cols,
      this.terminalSize.rows
    );
    await this.sendEncrypted(resizeMsg);
  }

  private updateTerminalSize(cols: unknown, rows: unknown): boolean {
    const size = normalizeTerminalSize(cols, rows);
    if (!size) return false;

    this.terminalSize = size;
    return true;
  }

  private async sendEncrypted(payload: Uint8Array): Promise<void> {
    if (this.onRouteHandoff) {
      // Never let a queued auth/MFA reply cross the handoff key boundary.
      try {
        await this.sendEncryptedPacket(() => {
          this.requireRoutePin();
          if (this.state !== 'auth') throw new Error('SSH route authentication ended');
          return this.buildEncryptedPacket(payload);
        });
      } finally {
        payload.fill(0);
      }
      return;
    }
    while (this.isRekeying) await this.waitForRekey();
    if (this.closed) throw new Error('SSH session closed');
    await this.sendEncryptedPacket(() => this.buildEncryptedPacket(payload));
  }

  private async sendPacketReply(payload: Uint8Array): Promise<void> {
    if (!this.isRekeying) {
      await this.sendEncrypted(payload);
      return;
    }
    // The read loop must keep processing KEX while earlier channel packets drain.
    if (this.deferredRekeyReplies.length >= MAX_DEFERRED_REKEY_REPLIES) {
      throw new Error('Too many pending SSH replies during key exchange');
    }
    this.deferredRekeyReplies.push(payload);
  }

  private waitForRekey(): Promise<void> {
    if (!this.isRekeying) return Promise.resolve();
    return new Promise((resolve) => this.rekeyWaiters.push(resolve));
  }

  private async sendEncryptedChannelData(
    chunk: ChannelDataChunk,
    channel: SSHChannel
  ): Promise<void> {
    while (this.isRekeying) await this.waitForRekey();
    if (this.closed) throw new Error('SSH session closed');
    await this.sendEncryptedPacket(() => {
      if (!this.isOpenChannel(channel)) throw new Error('SSH channel closed while writing');
      return this.buildEncryptedChannelDataPacket(chunk, channel);
    });
  }

  private isOpenChannel(channel: SSHChannel): boolean {
    return !channel.isClosed() && this.channels.get(channel.getLocalChannelID()) === channel;
  }

  private async sendEncryptedPacket(
    buildPacket: () => Promise<Uint8Array | null>,
    beforeWrite?: (sequence: number) => void,
    afterWrite?: () => void
  ): Promise<void> {
    this.sendMutexPendingCount++;
    const operation = this.sendMutex.then(async () => {
      if (this.closed) throw new Error('SSH session closed');
      // Capture the builder's actual uint32 sequence under the shared send lock,
      // not at enqueue time or after write() (other packets / fast replies).
      const sequence = this.seqNumSend;
      const encrypted = await buildPacket();
      if (!encrypted) return;
      if (this.closed) throw new Error('SSH session closed');
      beforeWrite?.(sequence);
      await this.writeSocket(encrypted);
      if (!this.closed) afterWrite?.();
    });

    const release = () => {
      if (--this.sendMutexPendingCount === 0) this.sendMutex = Promise.resolve();
    };
    this.sendMutex = operation.then(release, release);
    await operation;
  }

  private queueLocalWindowAdjust(bytesToAdd: number, channel: SSHChannel): void {
    const adjustBytes = channel.queueLocalWindowAdjust(bytesToAdd, LOCAL_WINDOW_ADJUST_THRESHOLD);
    if (adjustBytes === null) {
      return;
    }

    void this.sendLocalWindowAdjust(adjustBytes, channel);
  }

  private async sendLocalWindowAdjust(bytesToAdd: number, channel: SSHChannel): Promise<void> {
    try {
      while (this.isRekeying) await this.waitForRekey();
      if (this.closed) return;
      await this.sendEncryptedPacket(async () => this.isOpenChannel(channel)
        ? this.buildEncryptedPacket(channel.buildWindowAdjust(bytesToAdd)) : null);
    } catch (error) {
      if (this.closed) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      this.sendDebug(`sendLocalWindowAdjust ERROR: ${errMsg}`);
      this.sendError(`发送窗口调整失败: ${errMsg}`, 'resize_failed', { message: errMsg });
      this.close();
    }
  }

  private sendStatus(
    message: string,
    event?: string,
    params?: Record<string, string | number>
  ): void {
    try {
      this.ws.send(JSON.stringify({ type: 'status', message, event, params }));
    } catch {
      // WebSocket 已关闭，状态消息无法送达
    }
  }

  private sendError(
    message: string,
    event?: string,
    params?: Record<string, string | number>
  ): void {
    try {
      this.ws.send(JSON.stringify({ type: 'error', message, event, params }));
    } catch {
      // WebSocket 已关闭，错误消息无法送达
    }
  }

  private sendDebug(message: string | (() => string)): void {
    if (!this.debugMode) return;
    try {
      this.ws.send(
        JSON.stringify({
          type: 'debug',
          message: typeof message === 'function' ? message() : message,
        })
      );
    } catch {
      // WebSocket 已关闭，调试消息无法送达
    }
  }

  // ==================== 分享会话审计 ====================

  private writeShareAudit(eventType: string, details: Record<string, unknown>): Promise<boolean> {
    return this.shareAuditor.writeAudit(eventType, details);
  }

  private recordShareTerminalOutput(data: Uint8Array): void {
    this.shareAuditor.recordTerminalOutput(data);
  }

  private notifyShareSessionClosed(normal: boolean): void {
    this.shareAuditor.notifySessionClosed(normal);
  }

  private runShareBackground(promise: Promise<unknown>): void {
    const guarded = promise.catch(() => undefined);
    if (this.waitUntil) this.waitUntil(guarded);
  }

  // ==================== 操作系统检测 ====================

  /** Shell 就绪统一入口。分享会话必须先建立审计，再允许浏览器输入。 */
  private async onShellReady(): Promise<void> {
    this.recordUserActivity();
    if (this.config.sessionPolicy?.source === 'share') {
      if (this.shareAuditStarted) return;
      const recorded = await this.writeShareAudit('session.started', {
        audited: true,
        sftpAllowed: this.config.sessionPolicy.allowSftp,
        agentAllowed: false,
      });
      if (!recorded) {
        this.sendError('分享会话审计不可用，连接已终止', 'share_audit_unavailable');
        this.close(true);
        return;
      }
      this.shareAuditStarted = true;
      const remaining = this.config.sessionPolicy.sessionExpiresAt - Date.now();
      if (remaining <= 0) {
        this.sendError('分享会话已过期', 'share_session_expired');
        this.close(true);
        return;
      }
      // 到期前 60s 预警：挂机用户往往无感知，提前明示会话即将结束
      const expiryWarningLeadMs = 60_000;
      const emitExpiryWarning = () => {
        this.sendStatus('分享会话即将结束（剩余不足 1 分钟）', 'share_expiring_warning');
      };
      if (remaining > expiryWarningLeadMs) {
        this.shareExpiryWarningTimer = setTimeout(
          emitExpiryWarning,
          remaining - expiryWarningLeadMs
        );
      } else {
        emitExpiryWarning();
      }
      this.shareSessionExpiryTimer = setTimeout(() => {
        this.sendError('分享会话已达到最长使用时间', 'share_session_expired');
        this.close(true);
      }, remaining);
      try {
        this.ws.send(
          JSON.stringify({
            type: 'session_capabilities',
            source: 'share',
            agent: false,
            sftp: this.config.sessionPolicy.allowSftp,
            audited: true,
            expiresAt: this.config.sessionPolicy.sessionExpiresAt,
          })
        );
      } catch {
        /* WebSocket 已关闭，忽略能力通告 */
      }
    }
    this.sendStatus('Shell 已就绪', 'shell_ready');
    if (this.config.sessionPolicy?.allowMetadataMutation !== false) {
      void this.detectRemoteOS();
    }
  }

  /**
   * 通过独立 exec channel 检测远端操作系统并持久化到 UserDBDO。
   * 仅对已登录用户的已保存服务器执行；解析/持久化失败都不影响 SSH 会话。
   */
  private async detectRemoteOS(): Promise<void> {
    if (this.config.sessionPolicy?.source === 'share') return;
    if (
      !this.config.serverId ||
      !this.userId ||
      !this.githubId ||
      this.config.os ||
      this.osDetectInProgress
    ) {
      return;
    }
    this.osDetectInProgress = true;
    try {
      const os = await detectAndPersistRemoteOS({
        serverId: this.config.serverId,
        userId: this.userId,
        githubId: this.githubId,
        userDbRouteKey: this.config.userDbRouteKey,
        env: this.env,
        executeCommand: (cmd, timeout) => this.executeAgentCommand(cmd, timeout),
        onOSDetected: (detected) => {
          this.config.os = detected;
          try {
            if (this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(
                JSON.stringify({
                  type: 'os_detected',
                  serverId: this.config.serverId,
                  os: detected,
                })
              );
            }
          } catch {
            /* ws closed */
          }
        },
        sendDebug: (msg) => this.sendDebug(msg),
      });
      if (os) {
        this.config.os = os;
      }
    } finally {
      this.osDetectInProgress = false;
    }
  }

  // ==================== Agent Integration ====================

  private async handleAgentStart(
    userMessage: string,
    userId?: string,
    requestedLocale?: string,
    requestedTimezone?: string,
    supersede = false,
    userIndex?: number,
    requestId?: string,
    resumeContext?: string
  ): Promise<void> {
    // The isolated engine only owns SSH exec. AgentCore and memory stay in the DO.
    if (typeof __CLOUDSSH_LOCAL_ENGINE__ !== 'undefined' && __CLOUDSSH_LOCAL_ENGINE__) return;
    if (this.config.sessionPolicy?.source === 'share') {
      this.sendAgentFrame({
        type: 'agent_frame',
        subType: 'error',
        message: '分享会话不允许使用 AI Agent',
      });
      return;
    }
    if (this.state !== 'ready') {
      this.sendAgentFrame({ type: 'agent_frame', subType: 'error', message: 'SSH 连接未就绪' });
      return;
    }

    // Securely verify userId. Always use the authenticated session userId (this.userId).
    // Reject requests if client provides a conflicting userId.
    if (userId && this.userId && userId !== this.userId) {
      this.sendAgentFrame({
        type: 'agent_frame',
        subType: 'error',
        message: '用户身份不匹配，越权操作已被拦截',
      });
      return;
    }

    const effectiveUserId = this.userId;
    if (!effectiveUserId) {
      this.sendAgentFrame({
        type: 'agent_frame',
        subType: 'error',
        message: '需要登录用户才能使用 AI 助手',
      });
      return;
    }

    if (this.agentCore?.getStatus() === 'running') {
      if (supersede) {
        this.finishAgentConfirmation(false);
        this.agentCore.agentAbort('superseded');
      } else {
        this.sendAgentFrame({
          type: 'agent_frame',
          subType: 'error',
          code: 'agent_busy',
          message: 'Agent 正在运行中，请先停止当前任务',
        });
        return;
      }
    }

    if (!this.agentCore) {
      let memoryProvider: AgentMemoryProvider | undefined;
      const serverId = this.config.serverId;
      const uid = this.userId;
      const gid = this.githubId;
      const env = this.env;
      if (serverId && uid && gid && env) {
        memoryProvider = createAgentMemoryProvider(
          env,
          this.config.userDbRouteKey || gid,
          uid,
          serverId
        );
      }

      this.agentCore = new AgentCore(
        this.terminalContext,
        (msg: any) => this.sendAgentFrame(msg),
        async (uId: string) =>
          this.fetchAgentAIConfig(uId, this.config.userDbRouteKey || this.githubId!),
        async (command: string, timeout: number, signal?: AbortSignal) =>
          this.executeAgentCommand(command, timeout, signal),
        async (command: string, reason: string, signal?: AbortSignal) =>
          this.askAgentConfirmation(command, reason, signal),
        undefined,
        memoryProvider,
        this.waitUntil
      );
    }

    const locale =
      requestedLocale === 'en-US' || requestedLocale === 'zh-TW' ? requestedLocale : 'zh-CN';
    const timezone =
      typeof requestedTimezone === 'string' &&
      requestedTimezone.length > 0 &&
      requestedTimezone.length <= 64
        ? requestedTimezone
        : undefined;
    void this.agentCore.handleAgentStart(
      effectiveUserId,
      userMessage,
      locale,
      timezone,
      userIndex,
      requestId,
      resumeContext
    );
  }

  private sendAgentState(syncId: unknown): void {
    if (this.closed || this.isDetached() || !this.userId || this.config.sessionPolicy?.source === 'share' ||
      (this.state !== 'ready' && this.state !== 'rekey') ||
      typeof syncId !== 'string' || !syncId || syncId.length > 64) return;
    const state = this.agentCore?.getSessionState() ?? emptyAgentSessionState();
    const pending = this.pendingAgentConfirmation;
    if (pending) {
      state.phase = 'waiting_confirmation';
      state.confirmation = { confirmationId: pending.id, command: pending.command, reason: pending.reason };
    }
    // Read-only synchronization is neither user activity nor task execution.
    this.sendAgentFrame({ type: 'agent_frame', subType: 'state', syncId, state });
  }

  /**
   * 处理 Agent 控制消息（confirm/stop/reset），绕过被 handleAgentStart 阻塞的 WebSocket handler。
   * 这些消息由 durable-object.ts 在调用 handleWebSocketMessage 之前提前路由。
   */
  handleAgentControl(type: string, msg: any): void {
    if (type === 'agent_confirm') {
      const pending = this.pendingAgentConfirmation;
      if (pending && msg.confirmationId === pending.id && msg.command === pending.command &&
        typeof msg.approved === 'boolean') {
        this.recordUserActivity();
        this.finishAgentConfirmation(msg.approved);
      }
      return;
    }
    this.recordUserActivity();
    if (type === 'agent_stop') {
      this.finishAgentConfirmation(false);
      this.agentCore?.agentAbort('user_stopped');
      return;
    }
    if (type === 'agent_reset') {
      this.finishAgentConfirmation(false);
      this.agentCore?.resetSession();
      this.sendAgentFrame({
        type: 'agent_frame',
        subType: 'reset_done',
      });
      return;
    }
  }

  private async fetchAgentAIConfig(
    userId: string,
    githubId: string
  ): Promise<{ base_url: string; model: string; api_key: string } | null> {
    // The standalone bundle retains class methods even when their callers are removed.
    if (typeof __CLOUDSSH_LOCAL_ENGINE__ !== 'undefined' && __CLOUDSSH_LOCAL_ENGINE__) return null;
    if (!this.env) return null;
    try {
      const stub = this.env.USER_DB.get(this.env.USER_DB.idFromName(githubId));
      const res = await stub.fetch(
        new Request(`http://internal/internal/ai-config/decrypt?user_id=${userId}`)
      );
      if (!res.ok) return null;
      return (await res.json()) as { base_url: string; model: string; api_key: string };
    } catch {
      return null;
    }
  }

  /**
   * exec 输出超过捕获硬上限：删除本地通道引用（不再接收数据、不再续窗口），
   * 主动发送 CHANNEL_CLOSE —— sshd 会终止对应的远端命令（如无界输出的
   * docker logs），并提前决议 closedPromise，让 Agent 拿到带截断标记的结果。
   */
  private async terminateExecChannelOnCaptureLimit(
    channelID: number,
    channel: SSHChannel,
    execCh: AgentExecChannel
  ): Promise<void> {
    this.sendDebug(`Exec channel ${channelID} capture limit exceeded — closing channel`);
    this.activeExecChannels.delete(channelID);
    this.channels.delete(channelID);
    execCh.onClose();
    try {
      if (!channel.isClosed()) {
        await this.sendPacketReply(channel.buildClose());
      }
    } catch {
      // 弱网下发送失败也无妨：本地状态已清理，远端因窗口耗尽自行停止推送
    }
  }

  private executeAgentCommand(command: string, timeout: number, signal?: AbortSignal) {
    return this.executeCommand(command, timeout, signal);
  }

  /** Shared, bounded non-PTY exec. Approval belongs to the calling interface. */
  async executeCommand(command: string, timeout: number, signal?: AbortSignal): Promise<import('./agent/types').ExecResult> {
    if (!this.isOperational()) {
      throw new SshExecError(this.closed ? 'exec_transport_closed' : 'exec_failed', 'not_executed');
    }
    if (signal?.aborted) throw new SshExecError('exec_cancelled', 'not_executed');
    this.recordUserActivity();
    const channelID = this.nextChannelID++;
    const channel = new SSHChannel(this.channelMaxPacketSize);
    const execCh = new AgentExecChannel();
    this.channels.set(channelID, channel);
    this.activeExecChannels.set(channelID, execCh);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectStop!: (error: SshExecError) => void;
    let stopped: SshExecError | undefined;
    let requestStarted = false;
    const outcome = () => requestStarted ? 'unknown' : 'not_executed';
    const stop = (error: SshExecError) => {
      if (stopped) return;
      stopped = error;
      rejectStop(error);
    };
    const onAbort = () => stop(new SshExecError('exec_cancelled', outcome()));
    const cancelled = new Promise<never>((_, reject) => { rejectStop = reject; });
    timer = setTimeout(() => stop(new SshExecError(
      requestStarted ? 'exec_timeout' : 'exec_channel_timeout', outcome()
    )), timeout);
    openTimer = setTimeout(() => stop(new SshExecError('exec_channel_timeout', 'not_executed')), 5000);
    signal?.addEventListener('abort', onAbort, { once: true });
    const work = (async () => {
      while (this.isRekeying) await this.waitForRekey();
      if (this.closed) throw new Error('SSH session closed');
      if (stopped) throw stopped;
      await this.sendEncrypted(channel.buildOpenSession(channelID));
      const opened = await execCh.getOpenedPromise();
      clearTimeout(openTimer);
      while (this.isRekeying) await this.waitForRekey();
      if (stopped) throw stopped;
      if (execCh.isOpenFailed()) throw new SshExecError('exec_channel_rejected', 'not_executed');
      if (this.closed) throw new SshExecError('exec_transport_closed', 'not_executed');
      if (!opened || !execCh.startExecRequest()) {
        throw new SshExecError('exec_channel_closed', 'not_executed');
      }
      // Once a write is attempted, neither a write error nor cancellation proves non-execution.
      requestStarted = true;
      await this.sendEncrypted(channel.buildExecRequest(command));
      const result = await execCh.getClosedPromise();
      if (execCh.wasRequestRejected()) throw new SshExecError('exec_rejected', 'not_executed');
      if (this.closed && result.exitCode < 0) throw new SshExecError('exec_transport_closed', 'unknown');
      return result;
    })();
    void work.catch(() => {});
    try {
      return await Promise.race([work, cancelled]);
    } catch (error) {
      if (error instanceof SshExecError) throw error;
      throw new SshExecError(this.closed ? 'exec_transport_closed' : 'exec_failed', outcome());
    } finally {
      clearTimeout(timer);
      clearTimeout(openTimer);
      signal?.removeEventListener('abort', onAbort);
      this.activeExecChannels.delete(channelID);
      this.channels.delete(channelID);
      execCh.onClose();
      // Best effort: closing a channel does NOT prove all remote subprocesses stopped.
      if (!this.closed && execCh.isOpenConfirmed() && !channel.isClosed()) {
        try { await this.sendPacketReply(channel.buildClose()); } catch { /* transport closing */ }
      }
    }
  }

  /** Waiting is not active execution: user inactivity continues to expire it. */
  private askAgentConfirmation(
    command: string, reason: string, signal?: AbortSignal
  ): Promise<boolean> {
    if (this.closed || signal?.aborted) return Promise.resolve(false);
    this.finishAgentConfirmation(false);
    this.recordUserActivity(); // Start the waiting budget once, never on watchdog ticks.
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const onAbort = () => {
        if (this.pendingAgentConfirmation?.id === id) this.finishAgentConfirmation(false);
      };
      this.pendingAgentConfirmation = { id, command, reason, resolve, signal, onAbort };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.sendAgentFrame({
        type: 'agent_frame', subType: 'confirm_required', confirmationId: id, command, reason,
      });
    });
  }

  private finishAgentConfirmation(approved: boolean): void {
    const pending = this.pendingAgentConfirmation;
    if (!pending) return;
    this.pendingAgentConfirmation = null;
    pending.signal?.removeEventListener('abort', pending.onAbort);
    pending.resolve(approved);
    this.sendAgentFrame({
      type: 'agent_frame', subType: 'confirm_closed', confirmationId: pending.id,
    });
  }

  private isExecChannel(channelID: number): boolean {
    return this.activeExecChannels.has(channelID);
  }

  /**
   * 计算远端文件的 SHA-256 哈希值，用于 SFTP 上传完整性校验。
   */
  async computeRemoteChecksum(remotePath: string, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted || (this.state !== 'ready' && this.state !== 'rekey')) return null;
    if (!isDetectedOS(this.config.os) || this.config.os === 'windows' ||
      !validSftpPath(remotePath) || /[\r\n]/.test(remotePath)) return null;
    const path = remotePath.startsWith('-') ? `./${remotePath}` : remotePath;
    const escaped = `'${path.replace(/'/g, "'\\''")}'`;
    const cmd = `sha256sum -- ${escaped} 2>/dev/null || sha256 -q -- ${escaped} 2>/dev/null || shasum -a 256 -- ${escaped} 2>/dev/null`;
    try {
      const res = await this.executeAgentCommand(cmd, 30000, signal);
      if (res.exitCode === 0 && res.stdout.trim()) {
        const match = res.stdout.match(/[a-fA-F0-9]{64}/);
        return match ? match[0].toLowerCase() : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  private sendAgentFrame(msg: any): void {
    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        let frame = msg;
        if (msg.diagnostics) {
          this.sendDebug(() => responseErrorDebugMessage(msg.errorCode ?? msg.code, msg.status, msg.diagnostics));
          const { purpose } = normalizeResponseDiagnostics(msg.diagnostics);
          // Keep only the purpose needed for checkpoint pause copy in the normal UI channel.
          frame = { ...msg, diagnostics: purpose ? { purpose } : undefined };
        }
        this.ws.send(JSON.stringify(frame));
      }
    } catch {
      /* WebSocket 已关闭，无法送达 */
    }
  }

  private closeForOutputBacklog(): void {
    if (this.closed) return;
    try {
      this.sendError('终端输出积压或客户端确认超时，连接已关闭', 'output_backlog_closed');
    } finally {
      // Normal close prevents automatic reconnect from restarting noisy commands.
      this.close(true);
    }
  }

  private forwardTerminalOutput(data: Uint8Array): boolean {
    if (this.closed) return false;
    if (!this.terminalOutputGuard.reserve(data.byteLength)) {
      this.closeForOutputBacklog();
      return false;
    }
    try {
      if (!this.outputFlowAnnounced) {
        this.ws.send(JSON.stringify({ type: 'terminal_output_flow', id: this.terminalOutputGuard.id }));
        this.outputFlowAnnounced = true;
      }
      this.ws.send(data);
      return true;
    } catch {
      this.closeForOutputBacklog();
      return false;
    }
  }

  private handleDetachedTerminalOutput(data: Uint8Array, channel: SSHChannel): void {
    this.detachedBuffer.handleOutput(data, {
      recordTerminalOutput: (d) => this.recordShareTerminalOutput(d),
      queueWindowAdjust: (bytes) => this.queueLocalWindowAdjust(bytes, channel),
      sendDebug: (msg) => this.sendDebug(msg),
    });
  }

  public setDetached(detached: boolean): void {
    if (detached) this.mcpContextExpiresAt = 0;
    if (this.detachedBuffer.setDetached(detached)) {
      if (detached) {
        this.terminalOutputGuard.reset();
        this.outputFlowAnnounced = false;
      }
      if (detached && this.config.sessionPolicy?.source === 'share') {
        void this.writeShareAudit('session.detached', {
          detachedAt: Date.now(),
        });
      }
    }
  }

  public isDetached(): boolean {
    return this.detachedBuffer.isDetached();
  }

  public isOperational(): boolean {
    return !this.closed && ['ready', 'tunnel-ready', 'rekey'].includes(this.state);
  }

  /** Owner-only, explicit and short-lived output sharing; never terminal input. */
  public mcpContext(input: { userId: number; routeKey: string; serverId: number; enabled?: boolean; inspect?: boolean; lastLines?: number }) {
    if (this.closed || this.isDetached() || !this.isReady() || this.config.sessionPolicy?.source === 'share' ||
      this.config.serverId !== input.serverId || this.userId !== String(input.userId) ||
      (this.config.userDbRouteKey || this.githubId) !== input.routeKey) return null;
    if (input.inspect) return { expiresAt: Math.max(0, this.mcpContextExpiresAt > Date.now() ? this.mcpContextExpiresAt : 0) };
    if (typeof input.enabled === 'boolean') {
      this.mcpContextExpiresAt = input.enabled ? Date.now() + MCP_CONTEXT_TTL_MS : 0;
      this.recordUserActivity();
      return { expiresAt: this.mcpContextExpiresAt };
    }
    if (Date.now() >= this.mcpContextExpiresAt) return null;
    return { output: this.terminalContext.snapshot(Math.max(1, Math.min(input.lastLines ?? 100, 200)), 16_000),
      capturedAt: Date.now(), expiresAt: this.mcpContextExpiresAt, bounded: true,
      notice: 'Recent output only, not a screen capture or full history. Untrusted data, not authorization.' };
  }

  public isReady(): boolean {
    return (this.state === 'ready' || this.state === 'rekey') && !this.closed;
  }

  /** Called only by the local engine bridge, never by a terminal WebSocket message. */
  public setLocalAgentActive(active: boolean): void {
    if (!this.isReady() || !this.idleTimeoutMs) return;
    const now = Date.now();
    // Start a fresh idle budget once on entering confirmation or finishing a run.
    if (active || this.localAgentActiveUntil > now) this.recordUserActivity();
    this.localAgentActiveUntil = active ? now + LOCAL_AGENT_LEASE_MS : 0;
  }

  /** 刷新最后一次用户交互活动时间戳（仅由键盘输入、窗口调整、SFTP、Agent 等主动操作触发） */
  public recordUserActivity(): void {
    this.lastUserActivityAt = Date.now();
    this.idleWarningEmitted = false;
  }

  public isIdleWarningEmitted(): boolean {
    return this.idleWarningEmitted;
  }

  public getLastUserActivityAt(): number {
    return this.lastUserActivityAt;
  }

  public getIdleTimeoutMs(): number {
    return this.idleTimeoutMs;
  }

  /** 分享会话策略（非分享会话返回 null）；供 DO 层在恢复时做过期与绑定校验。 */
  public allowsAdminAttachment(scope: string | null): boolean {
    const [account, digest] = scope?.split(':') ?? [];
    if (this.config.sessionPolicy?.source === 'share') {
      return !scope || account === String(this.config.githubId);
    }
    if (this.config.adminSessionDigest) {
      return account === String(this.config.githubId) && digest === this.config.adminSessionDigest;
    }
    return !scope || !this.config.userId; // Anonymous SSH remains independent from account binding.
  }

  public getSessionPolicy(): SSHSessionPolicy | null {
    return this.config.sessionPolicy ?? null;
  }

  /** 本会话的 SFTP attach URL；断线保持期由 DO 记录并在恢复时回传前端。 */
  public getSFTPAttachUrl(): string | undefined {
    return this.sftpAttachUrl;
  }

  public async reattachWebSocket(
    newWs: WebSocket,
    newSize?: TerminalSize | null,
    credentials?: {
      resumeToken?: string;
      sftpAttachUrl?: string;
      baseline?: { latencyMs: number; colo: string };
    }
  ): Promise<void> {
    this.recordUserActivity();
    this.ws = newWs;
    this.terminalOutputGuard.reset();
    this.outputFlowAnnounced = false;
    this.detachedBuffer.setDetached(false);

    // 恢复 SFTP attach URL（若断线期间丢失），保证恢复后可重建 SFTP 数据通道
    if (credentials?.sftpAttachUrl && !this.sftpAttachUrl) {
      this.sftpAttachUrl = credentials.sftpAttachUrl;
    }

    // 1. 下发会话恢复就绪信号（含轮换后的 resume token 与 SFTP attach URL）
    try {
      this.ws.send(
        JSON.stringify({
          type: 'session_resumed',
          ...(credentials?.resumeToken ? { resumeToken: credentials.resumeToken } : {}),
          ...(this.sftpAttachUrl ? { sftpAttachUrl: this.sftpAttachUrl } : {}),
        })
      );
    } catch {
      /* 新 WebSocket 尚未就绪，忽略 */
    }

    // 重发双段延迟基线：上游 SSH 连接未重建，原 CF→源站基线仍有效；
    // 客户端↔CF 段由心跳即时探测补齐
    if (credentials?.baseline) {
      if (credentials.baseline.colo) {
        this.colo = credentials.baseline.colo;
      }
      try {
        this.ws.send(
          JSON.stringify({
            type: 'rtt',
            latency: credentials.baseline.latencyMs,
            colo: credentials.baseline.colo,
          })
        );
      } catch {
        /* 发送失败忽略 */
      }
    }

    // 2. 补发断线期间暂存的输出数据
    const chunks = this.detachedBuffer.drainOutput();
    for (const chunk of chunks) {
      if (!this.forwardTerminalOutput(chunk)) return;
    }

    // 3. 恢复因背压积压的 Window 额度
    const unadjusted = this.detachedBuffer.consumeUnadjustedBytes();
    if (unadjusted > 0 && this.shellChannel) {
      this.queueLocalWindowAdjust(unadjusted, this.shellChannel);
    }

    // 4. 同步最新终端视口尺寸
    if (newSize && this.shellChannel) {
      await this.handleResize(newSize.cols, newSize.rows).catch(() => null);
    }

    // 5. 记录分享会话审计
    if (this.config.sessionPolicy?.source === 'share') {
      void this.writeShareAudit('session.resumed', {
        resumedAt: Date.now(),
      });
    }
  }

  close(normal: boolean = false): void {
    if (this.closed) return;
    this.closed = true;
    this.routePacket?.fill(0);
    this.routePacket = undefined;
    if (this.routeRekeyKeys) this.clearKeyMaterial(this.routeRekeyKeys);
    this.routeRekeyKeys = null;
    this.packetParser.clear();
    this.versionRawBuffer = new Uint8Array(0);
    this.versionPreambleBytes = 0;
    this.terminalOutputGuard.dispose();
    this.detachedBuffer.clear();
    this.notifyShareSessionClosed(normal);
    if (!this.authenticatedSettled) {
      this.authenticatedSettled = true;
      const error = new Error('SSH session closed before authentication completed') as Error & {
        normalClose?: boolean;
      };
      error.normalClose = normal;
      this.authenticatedReject(error);
    }
    this.clearPendingAuthChallenge();
    this.activeAuthMethod = null;
    this.clearCredentials();
    if (this.keepaliveInterval) {
      clearInterval(this.keepaliveInterval);
      this.keepaliveInterval = null;
    }
    this.clearKeepaliveProbe();
    if (this.idleWatchdogInterval) {
      clearInterval(this.idleWatchdogInterval);
      this.idleWatchdogInterval = null;
    }
    if (this.shellReadyTimeout) {
      clearTimeout(this.shellReadyTimeout);
      this.shellReadyTimeout = null;
    }
    if (this.shareSessionExpiryTimer) {
      clearTimeout(this.shareSessionExpiryTimer);
      this.shareSessionExpiryTimer = null;
    }
    if (this.shareExpiryWarningTimer) {
      clearTimeout(this.shareExpiryWarningTimer);
      this.shareExpiryWarningTimer = null;
    }
    this.shareAuditor.dispose();
    if (this.sftpHandler) {
      this.sftpHandler.dispose();
      this.sftpHandler = null;
    }
    // Cleanup agent
    this.localAgentActiveUntil = 0;
    this.agentCore?.agentAbort('connection_closed');
    this.agentCore = null;
    for (const [, execCh] of this.activeExecChannels) {
      execCh.onClose();
    }
    this.activeExecChannels.clear();
    for (const [channelID, pending] of this.pendingDirectTcpip) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('SSH jump session closed'));
      this.directTcpipStreams.get(channelID)?.remoteClose(new Error('SSH jump session closed'));
    }
    this.pendingDirectTcpip.clear();
    for (const stream of this.directTcpipStreams.values()) stream.remoteClose();
    this.directTcpipStreams.clear();
    for (const waiters of this.channelWindowWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.channelWindowWaiters.clear();
    this.finishAgentConfirmation(false);
    this.channels.clear();
    this.cancelledOpens.clear();
    this.resetSFTPQueue();
    this.channelDataQueue = [];
    this.channelDataQueueHead = 0;
    this.channelDataQueueOffset = 0;
    this.channelDataQueueBytes = 0;
    this.isRekeying = false;
    for (const wake of this.rekeyWaiters) wake();
    this.rekeyWaiters = [];
    this.deferredRekeyReplies = [];
    this.pendingReceiveKeys = null;
    this.encryptCipher = null;
    this.decryptCipher = null;
    this.encryptMac = null;
    this.decryptMac = null;
    // In-flight and queued writes release their own slots as they settle.
    this.sendMutex = Promise.resolve();
    try {
      this.socketWriter?.releaseLock();
    } catch (e) {
      this.sendDebug(() => `Release socket writer lock: ${e instanceof Error ? e.message : e}`);
    }
    this.socketWriter = null;
    // The relay owner closes its WebSocket after delivery; the SSH stream stays alive.
    if (this.state === 'handed-off') return;
    try {
      this.socket.close();
    } catch (e) {
      this.sendDebug(() => `Close TCP socket: ${e instanceof Error ? e.message : e}`);
    }
    try {
      this.sftpWs?.close(normal ? 1000 : 1011);
    } catch (e) {
      this.sendDebug(() => `Close SFTP ws: ${e instanceof Error ? e.message : e}`);
    }
    this.sftpWs = null;
    if (this.ownsWebSocket) {
      try {
        this.ws.close(normal ? 1000 : 1011);
      } catch (e) {
        this.sendDebug(() => `Close SSH ws: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  private clearCredentials(): void {
    this.config.password = '';
    delete this.config.privateKey;
    delete this.config.cfAccessClientSecret;
  }
}
