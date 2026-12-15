import type { ServerExpiry } from './server-expiry-schema';

export interface SSHPacket {
  length: number;
  paddingLength: number;
  payload: Uint8Array;
  mac?: Uint8Array;
}

export interface KEXInitMessage {
  kexAlgorithms: string[];
  hostKeyAlgorithms: string[];
  encryptionC2S: string[];
  encryptionS2C: string[];
  macC2S: string[];
  macS2C: string[];
  compressionC2S: string[];
  compressionS2C: string[];
}

export interface SessionKeys {
  ivClientToServer: Uint8Array;
  ivServerToClient: Uint8Array;
  encKeyClientToServer: Uint8Array;
  encKeyServerToClient: Uint8Array;
  integrityKeyC2S: Uint8Array;
  integrityKeyS2C: Uint8Array;
  sessionID: Uint8Array;
}

export interface ECDHResult {
  sharedSecret: Uint8Array;
  exchangeHash: Uint8Array;
  sessionID: Uint8Array;
  hostKey: Uint8Array;
  signature: Uint8Array;
}

export interface AuthResult {
  success: boolean;
  allowedMethods?: string[];
  /** RFC 4252: whether a previous authentication step partially succeeded. */
  partialSuccess?: boolean;
}

interface SSHHostKeyPin {
  expectedFingerprint?: string;
  /** Verified wire key type, used only to order the KEXINIT algorithms. */
  expectedHostKeyType?: string;
  /** Explicit one-shot verification of an existing legacy pin via RSA-SHA2. */
  verifyLegacyRsa?: boolean;
}

export interface SSHConnectionConfig extends SSHHostKeyPin {
  host: string;
  port: number;
  username: string;
  password: string;
  authMethod?: 'password' | 'publickey' | 'none';
  privateKey?: string;
  /** 可选 OpenSSH 用户证书（单行文本或 Base64） */
  certificate?: string;
  cols?: number;
  rows?: number;
  /** Path-scoped known-host identity; defaults to host for direct connections. */
  knownHostIdentity?: string;
  userId?: string;
  githubId?: string;
  /** Worker-only scope for saved SSH sessions opened through a bound administrator login. */
  adminSessionDigest?: string;
  /**
   * UserDBDO 路由键。GitHub / 管理员与 githubId 相同；
   * Access 用户是邮箱路由键，不能用哨兵 githubId `-2`。
   */
  userDbRouteKey?: string;
  /** 已保存服务器的记录 ID（token 路径下由 handleConnectServer 填充，供 OS 检测持久化） */
  serverId?: number;
  /** 已检测并持久化的操作系统标识（已设置则连接时跳过重复检测） */
  os?: string | null;
  /**
   * Cloudflare DO locationHint。
   * - 用户保存服务器时手动覆盖的 `region` → 优先使用
   * - 系统保存服务器时自动推断并持久化的 `inferred_hint` → 次优
   * - undefined → Cloudflare 自行决定 DO 实例位置（行为同改造前）
   * 连接时仅做白名单过滤（实际取值由 user-db.handleConnectServer 计算）。
   */
  locationHint?: string;
  /** Saved jump hosts ordered from the public entry hop toward this target. */
  jumpHosts?: SSHJumpHostConfig[];
  /** 仅可由 Worker 内部的一次性分享兑换流程写入，客户端输入必须剥离。 */
  sessionPolicy?: SSHSessionPolicy;
  /**
   * 传输协议类型：'direct'（直连 TCP / 跳板机）或 'cf_tunnel'（Cloudflare 隧道 WSS）
   */
  transportType?: 'direct' | 'cf_tunnel';
  /**
   * Cloudflare 隧道公共主机名（例如 ssh.example.com）。
   * 仅在 transportType === 'cf_tunnel' 时生效。
   */
  cfTunnelHost?: string;
  /**
   * Cloudflare Zero Trust Access Service Token Client ID（可选）
   */
  cfAccessClientId?: string;
  /**
   * Cloudflare Zero Trust Access Service Token Client Secret（可选）
   */
  cfAccessClientSecret?: string;
}

export interface SSHSessionPolicy {
  source: 'share';
  shareId: string;
  /** 用于定位独立 SSHShareDO 的不透明引用，不包含用户或服务器信息。 */
  shareRef: string;
  allowAgent: false;
  allowSftp: boolean;
  allowMetadataMutation: false;
  allowHostKeyMutation: false;
  allowReconnect: false;
  /** 分享会话的绝对结束时间（Unix 毫秒）。 */
  sessionExpiresAt: number;
}

export interface SSHJumpHostConfig extends SSHHostKeyPin {
  serverId: number;
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  authMethod: 'password' | 'publickey' | 'none';
  privateKey: string;
  /** 可选 OpenSSH 用户证书 */
  certificate?: string;
  knownHostIdentity: string;
}

/**
 * Cloudflare Durable Object `get()` 支持的 locationHint 值。
 * 参考: https://developers.cloudflare.com/durable-objects/reference/data-location/
 */
export const ALLOWED_LOCATION_HINTS = [
  'wnam',
  'enam',
  'sam',
  'weur',
  'eeur',
  'apac',
  'apac-ne',
  'apac-se',
  'oc',
  'afr',
  'me',
] as const;
export type LocationHint = (typeof ALLOWED_LOCATION_HINTS)[number];

export interface TerminalSize {
  cols: number;
  rows: number;
}

export function normalizeTerminalSize(cols: unknown, rows: unknown): TerminalSize | null {
  if (
    typeof cols !== 'number' ||
    typeof rows !== 'number' ||
    !Number.isFinite(cols) ||
    !Number.isFinite(rows)
  ) {
    return null;
  }

  const size = {
    cols: Math.floor(cols),
    rows: Math.floor(rows),
  };

  if (size.cols < 10 || size.cols > 2000 || size.rows < 5 || size.rows > 2000) {
    return null;
  }

  return size;
}

export interface Env {
  SSH_SESSION: DurableObjectNamespace;
  /** Isolated, bounded personal MCP execution pools. Optional during staged deployment. */
  MCP_EXECUTION?: DurableObjectNamespace;
  USER_DB: DurableObjectNamespace;
  SSH_SHARE: DurableObjectNamespace;
  IDLE_TIMEOUT?: string;
  /** Deployment-local RDP device-envelope signing root Durable Object. */
  RDP_AUTHORITY?: DurableObjectNamespace;
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITEKEY?: string;
  // GitHub OAuth（可选，未配置则登录功能自动禁用）
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  // GitHub 登录白名单（可选，逗号分隔的数字 GitHub user ID；未配置则不限制）
  GITHUB_ALLOWED_USER_IDS?: string;
  // 普通 SSH 连接是否必须先登录（生产默认 false，测试默认 true）
  REQUIRE_AUTH?: string;
  BASE_URL?: string;
  // 调试模式（设为 true 启用调试日志输出到前端）
  DEBUG_MODE?: string;
  // 单管理员密码认证（可选）。
  // 格式：pbkdf2$sha256$<iterations>$<salt-b64url>$<verifier-b64url>，由 `pnpm run hash-password` 生成。
  // 非空且格式合法即启用密码模式：GitHub OAuth 路由禁用，全实例仅本地管理员一个账号。
  // 置空/删除即刻退回 GitHub 模式；verifier = SHA-256(PBKDF2(password, salt, iterations))。
  // 浏览器端执行 PBKDF2 预拉伸（server relief），Worker 侧仅做一次 SHA-256 比对（Free 套餐 CPU 安全）。
  ADMIN_PASSWORD_HASH?: string;
  // 强制 Cloudflare Access 模式（可选；运行时 ctx.access 自动感知，绝不信任原始身份标头）
  CF_ACCESS?: string;
}

/** /api/config 下发的密码认证公开参数（盐与迭代数非机密，供浏览器预拉伸） */
export interface PasswordAuthParams {
  kdf: 'pbkdf2-sha256';
  iterations: number;
  salt: string; // base64url
}

export type LoginMethod = 'password' | 'github' | 'cf_access';

export interface UserInfo {
  id: number;
  github_id: number;
  username: string;
  /** 本地管理员（密码模式）与 CF Access 用户无头像，恒为 null；GitHub 用户为头像 URL */
  avatar_url: string | null;
  /** Cloudflare Access 模式下的已验证邮箱 */
  email?: string | null;
  /** 当前会话实际使用的登录方式（用于门控仅限密码会话可用的管理员入口） */
  login_method?: LoginMethod;
}

export interface ServerConfig {
  id: number;
  user_id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'publickey' | 'none';
  /** 引用的凭据库条目 ID；NULL 表示使用服务器独立凭据 */
  credential_id?: number | null;
  /** 引用的凭据库条目名称（列表查询 JOIN 返回） */
  credential_name?: string | null;
  /** 用户手动指定的区域偏好；空表示 Auto（依赖系统推断的 inferred_hint） */
  region?: string | null;
  /** 系统在保存/更新服务器时通过第三方 IPinfo 自动推断并持久化的 hint */
  inferred_hint?: string | null;
  /** 用户用于组织和筛选服务器的单层标签 */
  tags: string[];
  /** 连接时检测到的远端操作系统（canonical key，如 ubuntu/debian/centos） */
  os?: string | null;
  /** Optional saved server used as the immediate SSH jump host. */
  jump_server_id?: number | null;
  /** 传输协议类型：直连 TCP ('direct') 或 Cloudflare 隧道 ('cf_tunnel')，默认为 'direct' */
  transport_type?: 'direct' | 'cf_tunnel';
  /** Cloudflare 隧道公共主机名（如 ssh.example.com） */
  cf_tunnel_host?: string | null;
  /** Cloudflare Zero Trust Access Service Token Client ID（可选） */
  cf_access_client_id?: string | null;
  /** 是否已保存 Cloudflare Zero Trust Access Service Token Secret */
  has_cf_access_client_secret?: boolean;
  /** Cloudflare Zero Trust SSH CA 团队标识（非空表示使用原生 SSH CA 短期证书认证） */
  cf_ssh_ca_team?: string | null;
  /** 最近连接成功的 Unix 毫秒时间戳 */
  last_connected_at?: number | null;
  /** 可选服务器到期与自动续期配置 */
  expiry?: ServerExpiry | null;
  created_at: string;
  updated_at: string;
}

export type {
  ExpiryLocale,
  ExpiryNotifyChannel,
  ExpiryReminderSettingsSummary,
  ExpiryReminderTestPayload,
  ExpiryReminderUpdatePayload,
  ExpiryTargetKind,
  ExpiryUrgency,
  RemindDaysBefore,
  RenewCycle,
  ServerExpiry,
  ServerExpiryInput,
} from './server-expiry-schema';

export type {
  ServerWorkLog,
  ServerKnowledgeItem,
  UnifiedServerMemory,
  KnowledgeCategory,
} from './server-memory-schema';

export const SSH_MSG_DISCONNECT = 1;
export const SSH_MSG_IGNORE = 2;
export const SSH_MSG_UNIMPLEMENTED = 3;
export const SSH_MSG_DEBUG = 4;
export const SSH_MSG_SERVICE_REQUEST = 5;
export const SSH_MSG_SERVICE_ACCEPT = 6;
export const SSH_MSG_EXT_INFO = 7;
export const SSH_MSG_KEXINIT = 20;
export const SSH_MSG_NEWKEYS = 21;
export const SSH_MSG_KEX_ECDH_INIT = 30;
export const SSH_MSG_KEX_ECDH_REPLY = 31;
export const SSH_MSG_USERAUTH_REQUEST = 50;
export const SSH_MSG_USERAUTH_FAILURE = 51;
export const SSH_MSG_USERAUTH_SUCCESS = 52;
// User-auth message numbers 60/61 are method-specific. These names apply only
// while keyboard-interactive is active; 60 is PK_OK/PASSWD_CHANGEREQ in the
// publickey/password methods and must be disambiguated by session state.
export const SSH_MSG_USERAUTH_INFO_REQUEST = 60;
export const SSH_MSG_USERAUTH_INFO_RESPONSE = 61;
export const SSH_MSG_GLOBAL_REQUEST = 80;
export const SSH_MSG_REQUEST_SUCCESS = 81;
export const SSH_MSG_REQUEST_FAILURE = 82;
export const SSH_MSG_CHANNEL_OPEN = 90;
export const SSH_MSG_CHANNEL_OPEN_CONFIRMATION = 91;
export const SSH_MSG_CHANNEL_OPEN_FAILURE = 92;
export const SSH_MSG_CHANNEL_WINDOW_ADJUST = 93;
export const SSH_MSG_CHANNEL_DATA = 94;
export const SSH_MSG_CHANNEL_EXTENDED_DATA = 95;
export const SSH_MSG_CHANNEL_EOF = 96;
export const SSH_MSG_CHANNEL_CLOSE = 97;
export const SSH_MSG_CHANNEL_REQUEST = 98;
export const SSH_MSG_CHANNEL_SUCCESS = 99;
export const SSH_MSG_CHANNEL_FAILURE = 100;

export const SESSION_GRACE_PERIOD_MS = 60_000;
export const SESSION_RING_BUFFER_MAX_BYTES = 128 * 1024;

export interface SessionCreatedMessage {
  type: 'session_created';
  sessionId: string;
  resumeToken: string;
  expiresIn: number;
  /** 该会话是否绑定了设备公钥（分享会话必须绑定才支持断线恢复）。 */
  deviceBound?: boolean;
  /** 是否允许断线自动恢复（分享会话未绑定设备时为 false，凭据为空串）。 */
  resumeEnabled?: boolean;
}

export interface SessionResumedMessage {
  type: 'session_resumed';
  sessionId: string;
  /** 每次成功恢复后轮换的新 resume token；旧 token 立即失效。 */
  resumeToken?: string;
  /** 断线期间保留的 SFTP attach URL，供前端在恢复后重建 SFTP 数据通道。 */
  sftpAttachUrl?: string;
}
