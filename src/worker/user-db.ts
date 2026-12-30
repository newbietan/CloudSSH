import { normalizeAIBaseUrl } from '../ai-endpoint';
import { isHostKeyFingerprint, type LegacyRsaRetry, MAX_KNOWN_HOST_IDENTITY_LENGTH } from '../known-hosts-schema';
import { normalizeHostKeyType } from '../ssh/algorithms';
import { ADMIN_BINDING_KEY, ADMIN_BINDING_PATH, handleAdminBindingStore, readAdminBinding, validGitHubId } from './admin-binding-state';
import { McpConfigError, McpStore } from './mcp-store';
import { ExpiryStore } from './expiry-store';
import { RdpStore } from './rdp-store';
import { RouteStore } from './route-store';
import { RdpDevices } from './rdp-devices';
import { executionName } from './mcp-auth';
import type { McpActivity } from '../mcp-schema';
import { resolveModelBudget } from '../ai-model-policy';
import { ServerMemoryStore } from './server-memory-store';
import { distillMemory } from './agent/memory';
import { ResponsesError } from './agent/responses-client';
import type { AIConfig } from './agent/types';
import {
  CREDENTIAL_MAX_COUNT,
  CREDENTIAL_NAME_MAX_LENGTH,
  CREDENTIAL_PRIVATE_KEY_MAX_BYTES,
  type CredentialKind,
  type CredentialServerRef,
  type CredentialSummary,
  type CredentialValidationError,
  normalizeCredentialCreateInput,
  normalizeCredentialUpdateInput,
} from '../credential-schema';
import { SSHAuth } from '../ssh/auth';
import { normalizeSnippetInput, SNIPPET_MAX_COUNT } from '../snippet-schema';
import { normalizeMobileShortcutsPayload } from '../mobile-shortcuts-schema';
import { normalizeUserThemePayload } from '../theme-schema';
import {
  ALLOWED_LOCATION_HINTS,
  type Env,
  type SSHConnectionConfig,
  type SSHJumpHostConfig,
} from '../types';
import { parseServerExpiryInput, type ServerExpiry } from '../server-expiry-schema';
import { CF_ACCESS_USER_GITHUB_ID, LOCAL_ADMIN_GITHUB_ID, getAccessUserRouteKey } from './auth';
import { inferLocationHint } from './ip-geo';
import { isDetectedOS } from './os-detect';
import { deserializeServerRow, parseStoredServerTags, serializeServerTags } from './server-tags';
import { isValidTunnelHostname } from './tunnel-stream';
import { extractPrivateKeyAndCertificate } from '../ssh/user-cert';
import { sanitizeTeamName } from './cf-ssh-ca';

const AUTH_METHODS = new Set(['password', 'publickey', 'none']);
const MAX_JUMP_HOSTS = 3;

const CREDENTIAL_VALIDATION_MESSAGES: Record<CredentialValidationError, string> = {
  nameRequired: '凭据名称不能为空',
  nameTooLong: `凭据名称不能超过 ${CREDENTIAL_NAME_MAX_LENGTH} 个字符`,
  invalidKind: '不支持的凭据类型',
  credentialRequired: '凭据内容不能为空',
  credentialTooLarge: '凭据内容超出大小限制',
};

// 单管理员密码登录节流（DO 持久化，跨 isolate 权威；指数退避封顶 15 分钟）
const LOGIN_LOCKOUT_THRESHOLD = 5;
const LOGIN_LOCKOUT_BASE_SEC = 60;
const LOGIN_LOCKOUT_MAX_SEC = 15 * 60;
const accountSchemaQuery = "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'users'";
const provisioningPaths = new Set([
  ADMIN_BINDING_PATH, '/internal/access-user', '/internal/oauth-user',
  '/internal/local-admin-user', '/internal/login-throttle',
]);

interface StoredServerRow {
  id: number;
  user_id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  credential: string;
  auth_method: string;
  credential_id: number | null;
  resolved_credential?: string | null;
  resolved_credential_kind?: string | null;
  resolved_credential_version?: number | null;
  region: string | null;
  inferred_hint: string | null;
  os: string | null;
  jump_server_id: number | null;
  transport_type: string | null;
  cf_tunnel_host: string | null;
  cf_access_client_id: string | null;
  cf_access_client_secret: string | null;
  cf_ssh_ca_team: string | null;
}

const sshConnectionColumns = [
  'host', 'port', 'username', 'credential', 'auth_method', 'credential_id', 'jump_server_id',
  'region', 'inferred_hint', 'transport_type', 'cf_tunnel_host', 'cf_access_client_id',
  'cf_access_client_secret', 'cf_ssh_ca_team',
] as const satisfies readonly (keyof StoredServerRow)[];

// Placement hints affect Worker routing, not the endpoint authorized on the local device.
const routeConnectionColumns = sshConnectionColumns.filter(
  column => column !== 'region' && column !== 'inferred_hint'
);

type ServerConnectInput = {
  user_id: number;
  ephemeralCredential?: string;
  routeKey?: string;
  adminSessionDigest?: string;
  legacyRsaRetry?: LegacyRsaRetry;
};

// ====== 行形状帮助类型：与 UserDBDO 内各 SELECT 列一一对应（配合 query<T> 消除逐处 as unknown as） ======
type UserRow = { id: number; github_id: number; username: string; avatar_url: string };
type ServerRow = {
  id: number;
  user_id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  auth_method: string;
  credential_id: number | null;
  credential_name: string | null;
  region: string | null;
  inferred_hint: string | null;
  tags: string;
  os: string | null;
  jump_server_id: number | null;
  transport_type: string | null;
  cf_tunnel_host: string | null;
  cf_access_client_id: string | null;
  has_cf_access_client_secret: number;
  cf_ssh_ca_team: string | null;
  last_connected_at: number | null;
  created_at: string;
  updated_at: string;
};
type CredentialRow = {
  id: number;
  user_id: number;
  name: string;
  kind: string;
  key_type: string | null;
  key_fingerprint: string | null;
  has_certificate: number;
  updated_version: number;
  created_at: string;
  updated_at: string;
};
type CredentialOwnerRow = { id: number; user_id: number; kind: string; name: string };
type CredentialRefRow = { id: number; name: string; credential_id: number };
type UserIdRow = { user_id: number };
type LoginThrottleRow = { fail_count: number; locked_until: number; last_fail_at: number };
type JumpRow = {
  user_id: number;
  jump_server_id: number | null;
  cf_ssh_ca_team: string | null;
};
type ServerNameRow = { name: string };

function formatServerResponse(row: ServerRow, expiry?: ServerExpiry | null) {
  const { cf_access_client_secret: _unused, ...base } = deserializeServerRow(row) as Record<
    string,
    unknown
  >;
  return {
    ...base,
    credential_id: row.credential_id ?? null,
    credential_name: row.credential_name ?? null,
    transport_type: (row.transport_type === 'cf_tunnel' ? 'cf_tunnel' : 'direct') as
      | 'direct'
      | 'cf_tunnel',
    cf_tunnel_host: row.cf_tunnel_host || null,
    cf_access_client_id: row.cf_access_client_id || null,
    has_cf_access_client_secret: Boolean(row.has_cf_access_client_secret),
    cf_ssh_ca_team: row.cf_ssh_ca_team || null,
    ...(expiry ? { expiry } : {}),
  };
}

function formatCredentialResponse(
  row: CredentialRow,
  servers: CredentialServerRef[]
): CredentialSummary {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind === 'publickey' ? 'publickey' : 'password',
    key_type: row.key_type ?? null,
    key_fingerprint: row.key_fingerprint ?? null,
    has_certificate: Boolean(row.has_certificate),
    updated_version: row.updated_version,
    usage_count: servers.length,
    servers,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
type ShareMetaRow = { user_id: number; server_id: number; share_ref: string; status: string };
type ThemeRow = { theme_data: string };
type FingerprintRow = { fingerprint: string };
type KnownHostRow = FingerprintRow & { key_type: string | null };
type AIBudgetRow = { context_window?: number | null; max_output_tokens?: number | null; budget_source?: string | null };
type AIConfigRow = AIBudgetRow & { base_url: string; model: string; api_key_last4: string; updated_at: string };
type AIConfigSecretRow = AIBudgetRow & { base_url: string; model: string; api_key_enc: string };

/**
 * UserDBDO — 按 GitHub 用户 ID 命名并隔离的用户数据库 Durable Object
 *
 * 职责：
 * - 用户管理（GitHub OAuth 登录后创建/更新）
 * - Session 管理（创建/验证/清除）
 * - 服务器配置 CRUD（含 AES-256-GCM 凭据加密）
 * - One-time-token 生成与消费（安全传递凭据）
 */
export class UserDBDO {
  private initialized = false;
  private mcpStore!: McpStore;
  private rdpStore?: RdpStore;
  private routes?: RouteStore;
  private alarmSchedule: Promise<void> = Promise.resolve();
  private mcpState: DurableObjectState;
  private env: Env;
  private db: any; // SqlStorage (DO SQLite)
  // one-time-token 内存存储：token → { config, expiresAt }
  private connectTokens: Map<string, { config: SSHConnectionConfig; expiresAt: number }> =
    new Map();
  private static readonly MAX_CONNECT_TOKENS = 1000;
  private derivedKeyCache = new Map<number, Promise<CryptoKey>>();
  private memoryStore!: ServerMemoryStore;
  private memoryRun: Promise<void> | null = null;
  private expiryStore!: ExpiryStore;
  private expiryRun: Promise<void> | null = null;

  constructor(state: DurableObjectState, env: Env) {
    this.env = env;
    this.mcpState = state;
    this.db = (state.storage as any).sql;
    // An unprovisioned shard can be queried by a failed lookup. A read must not create tables or alarms.
    if (!this.one(accountSchemaQuery)) return;
    this.initializeStores();
    // Old pending rows become recoverable after deployment/reconstruction, without a live SSH tab.
    if (typeof state.blockConcurrencyWhile === 'function') {
      state.blockConcurrencyWhile(async () => {
        await this.memoryStore.rearm();
        await this.scheduleMcpAlarm();
      });
    }
  }

  private initializeStores(): void {
    this.initSchema();
    const runTransaction = <T>(callback: () => T): T =>
      typeof this.mcpState.storage.transactionSync === 'function'
        ? this.mcpState.storage.transactionSync(callback)
        : callback();
    this.mcpStore = new McpStore(this.db,
      (value, userId) => this.encryptCredential(value, userId),
      (value, userId) => this.decryptCredential(value, userId));
    this.memoryStore = new ServerMemoryStore(this.db,
      runTransaction,
      (value, userId) => this.encryptCredential(value, userId),
      (value, userId) => this.decryptCredential(value, userId),
      async at => { await this.scheduleMcpAlarm(at); });
    this.expiryStore = new ExpiryStore(this.db,
      runTransaction,
      (value, userId) => this.encryptCredential(value, userId),
      (value, userId) => this.decryptCredential(value, userId),
      async () => { await this.scheduleMcpAlarm(); });
    this.initialized = true;
  }

  async alarm(): Promise<void> {
    if (!this.initialized) return;
    if (!this.memoryRun) this.memoryRun = this.processMemoryTask().finally(() => { this.memoryRun = null; });
    if (!this.expiryRun) {
      this.expiryRun = this.expiryStore.processDueReminders().catch(() => {
        console.error('[UserDB] expiry reminder processing failed');
      }).finally(() => { this.expiryRun = null; });
    }
    try { await Promise.allSettled([this.memoryRun, this.expiryRun]); }
    finally { await this.scheduleMcpAlarm(); }
  }

  /** Keep the earliest memory, activity, or expiry-reminder deadline; no second background queue. */
  private scheduleMcpAlarm(memoryDue?: number): Promise<void> {
    const work = async () => {
      const storage = this.mcpState.storage;
      const cleanupDue = this.mcpStore.cleanup();
      const expiryDue = this.expiryStore.nextAlarmAt();
      if (typeof storage.setAlarm !== 'function') return;
      const current = typeof storage.getAlarm === 'function' ? await storage.getAlarm() : null;
      const due = [cleanupDue, memoryDue, expiryDue, current].filter((value): value is number => value != null);
      if (due.length) await storage.setAlarm(Math.max(Date.now() + 1, Math.min(...due)));
    };
    const scheduled = this.alarmSchedule.then(work);
    this.alarmSchedule = scheduled.catch(() => {});
    return scheduled;
  }

  private async processMemoryTask(): Promise<void> {
    const row = this.memoryStore.nextTask();
    await this.memoryStore.rearm();
    if (!row) return;
    const controller = new AbortController();
    let timer!: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { controller.abort('memory_timeout'); reject(new ResponsesError('responses_timeout')); }, 25_000);
    });
    try {
      await Promise.race([expired, (async () => {
        const task = await this.memoryStore.taskInput(row);
        const response = await this.handleGetAIConfigDecrypted(row.user_id);
        if (!response.ok) throw new ResponsesError('ai_not_configured');
        const config = await response.json<AIConfig>();
        const memory = await this.memoryStore.read(row.server_id, row.user_id);
        controller.signal.throwIfAborted();
        const batch = await distillMemory(config, task, memory, controller.signal);
        await this.memoryStore.saveBatch(row.server_id, row.user_id, batch, row, controller.signal);
      })()]);
    } catch {
      this.memoryStore.retryTask(row);
    } finally {
      clearTimeout(timer);
      await this.memoryStore.rearm();
    }
  }

  /**
   * SqlStorage 无类型句柄的薄封装：行形状由调用方按 SELECT 列声明（T），
   * 消除逐处 as unknown as。仅编译期 cast，运行时行为与 toArray() 完全一致。
   */
  private query<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.exec(sql, ...params).toArray() as T[];
  }

  private one<T>(sql: string, ...params: unknown[]): T | null {
    const rows = this.query<T>(sql, ...params);
    return rows.length > 0 ? rows[0] : null;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS system_config (
        key         TEXT PRIMARY KEY,
        value       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        github_id   INTEGER UNIQUE NOT NULL,
        username    TEXT NOT NULL,
        avatar_url  TEXT,
        created_at  TEXT DEFAULT (datetime('now')),
        updated_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token       TEXT PRIMARY KEY,
        user_id     INTEGER NOT NULL REFERENCES users(id),
        expires_at  TEXT NOT NULL,
        created_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS servers (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id),
        name        TEXT NOT NULL,
        host        TEXT NOT NULL,
        port        INTEGER DEFAULT 22,
        username    TEXT NOT NULL,
        credential  TEXT NOT NULL,
        auth_method TEXT DEFAULT 'password',
        credential_id INTEGER DEFAULT NULL,
        region      TEXT DEFAULT NULL,
        inferred_hint TEXT DEFAULT NULL,
        tags        TEXT NOT NULL DEFAULT '[]',
        os          TEXT DEFAULT NULL,
        jump_server_id INTEGER DEFAULT NULL,
        transport_type TEXT NOT NULL DEFAULT 'direct',
        cf_tunnel_host TEXT DEFAULT NULL,
        cf_access_client_id TEXT DEFAULT NULL,
        cf_access_client_secret TEXT DEFAULT NULL,
        cf_ssh_ca_team TEXT DEFAULT NULL,
        last_connected_at INTEGER DEFAULT NULL,
        created_at  TEXT DEFAULT (datetime('now')),
        updated_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS ssh_route_grants (
        id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        identity TEXT NOT NULL, device TEXT NOT NULL, measured INTEGER NOT NULL,
        UNIQUE(user_id,server_id,device)
      );
      CREATE TABLE IF NOT EXISTS ssh_route_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        grant_id TEXT REFERENCES ssh_route_grants(id) ON DELETE CASCADE,
        identity TEXT NOT NULL, owner TEXT NOT NULL, purpose TEXT NOT NULL, expires INTEGER NOT NULL,
        signature TEXT UNIQUE, payload TEXT NOT NULL, authority TEXT
      );
      CREATE INDEX IF NOT EXISTS ssh_route_attempt_expiry ON ssh_route_attempts(expires);
      CREATE TABLE IF NOT EXISTS ssh_route_sessions (
        id TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
        grant_id TEXT NOT NULL REFERENCES ssh_route_grants(id) ON DELETE CASCADE ON UPDATE CASCADE,
        owner TEXT NOT NULL, session_id TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ssh_route_expiry ON ssh_route_sessions(expires);

      CREATE TABLE IF NOT EXISTS credentials (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id         INTEGER NOT NULL REFERENCES users(id),
        name            TEXT NOT NULL,
        kind            TEXT NOT NULL CHECK (kind IN ('password', 'publickey')),
        credential      TEXT NOT NULL,
        key_type        TEXT DEFAULT NULL,
        key_fingerprint TEXT DEFAULT NULL,
        has_certificate INTEGER NOT NULL DEFAULT 0,
        updated_version INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT DEFAULT (datetime('now')),
        updated_at      TEXT DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_servers_user ON servers(user_id);
      CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS user_themes (
        user_id     INTEGER PRIMARY KEY REFERENCES users(id),
        theme_data  TEXT NOT NULL,
        updated_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS user_mobile_shortcuts (
        user_id         INTEGER PRIMARY KEY REFERENCES users(id),
        shortcuts_data  TEXT NOT NULL,
        updated_at      TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS known_hosts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id),
        host        TEXT NOT NULL,
        port        INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        key_type    TEXT,
        created_at  TEXT DEFAULT (datetime('now')),
        updated_at  TEXT DEFAULT (datetime('now')),
        UNIQUE(user_id, host, port)
      );

      CREATE INDEX IF NOT EXISTS idx_known_hosts_user ON known_hosts(user_id);

      CREATE TABLE IF NOT EXISTS ai_configs (
        user_id        INTEGER PRIMARY KEY REFERENCES users(id),
        base_url       TEXT NOT NULL,
        model          TEXT NOT NULL,
        api_key_enc    TEXT NOT NULL,
        api_key_last4  TEXT,
        context_window INTEGER NOT NULL DEFAULT 128000,
        max_output_tokens INTEGER NOT NULL DEFAULT 8192,
        budget_source TEXT,
        updated_at     TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS command_snippets (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id),
        name        TEXT NOT NULL,
        command     TEXT NOT NULL,
        category    TEXT NOT NULL DEFAULT '',
        created_at  TEXT DEFAULT (datetime('now')),
        updated_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_command_snippets_user ON command_snippets(user_id);

      CREATE TABLE IF NOT EXISTS ssh_shares (
        id                  TEXT PRIMARY KEY,
        user_id             INTEGER NOT NULL REFERENCES users(id),
        -- 不与 servers 设外键：服务器删除后仍需保留已结束分享的审计索引。
        server_id           INTEGER NOT NULL,
        share_ref           TEXT NOT NULL,
        expires_at          INTEGER NOT NULL,
        max_session_seconds INTEGER NOT NULL,
        status              TEXT NOT NULL DEFAULT 'unused',
        claimed_at          INTEGER,
        active_at           INTEGER,
        closed_at           INTEGER,
        created_at          INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ssh_shares_user_server
        ON ssh_shares(user_id, server_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS server_work_logs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id),
        server_id   INTEGER NOT NULL,
        title       TEXT NOT NULL,
        summary     TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_server_work_logs_user_server
        ON server_work_logs(user_id, server_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS server_knowledge (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id     INTEGER NOT NULL REFERENCES users(id),
        server_id   INTEGER NOT NULL,
        category    TEXT NOT NULL,
        key         TEXT NOT NULL,
        value       TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        UNIQUE(user_id, server_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_server_knowledge_user_server
        ON server_knowledge(user_id, server_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS login_throttle (
        id            INTEGER PRIMARY KEY CHECK (id = 1),
        fail_count    INTEGER NOT NULL DEFAULT 0,
        locked_until  INTEGER NOT NULL DEFAULT 0,
        last_fail_at  INTEGER NOT NULL DEFAULT 0
      );
    `);

    const knownHostCols = this.query<{ name: string }>('PRAGMA table_info(known_hosts)');
    if (!knownHostCols.some(column => column.name === 'key_type')) {
      this.db.exec('ALTER TABLE known_hosts ADD COLUMN key_type TEXT');
    }

    const aiColumns = this.db.exec('PRAGMA table_info(ai_configs)').toArray();
    if (!aiColumns.some((column: any) => column.name === 'context_window')) {
      this.db.exec('ALTER TABLE ai_configs ADD COLUMN context_window INTEGER NOT NULL DEFAULT 64000');
    }
    if (!aiColumns.some((column: any) => column.name === 'max_output_tokens')) {
      this.db.exec('ALTER TABLE ai_configs ADD COLUMN max_output_tokens INTEGER NOT NULL DEFAULT 8192');
    }
    if (!aiColumns.some((column: any) => column.name === 'budget_source')) {
      this.db.exec('ALTER TABLE ai_configs ADD COLUMN budget_source TEXT');
    }

    // === Migration: 给既有 servers 表追加 region / inferred_hint 列（幂等） ===
    // SQLite 没有 ADD COLUMN IF NOT EXISTS，用 PRAGMA table_info 守卫
    const serverCols = this.db.exec('PRAGMA table_info(servers)').toArray();
    if (!serverCols.some((c: any) => c.name === 'region')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN region TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'inferred_hint')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN inferred_hint TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'tags')) {
      this.db.exec("ALTER TABLE servers ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
    }
    if (!serverCols.some((c: any) => c.name === 'os')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN os TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'jump_server_id')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN jump_server_id INTEGER DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'transport_type')) {
      this.db.exec("ALTER TABLE servers ADD COLUMN transport_type TEXT NOT NULL DEFAULT 'direct'");
    }
    if (!serverCols.some((c: any) => c.name === 'cf_tunnel_host')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN cf_tunnel_host TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'cf_access_client_id')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN cf_access_client_id TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'cf_access_client_secret')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN cf_access_client_secret TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'last_connected_at')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN last_connected_at INTEGER DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'cf_ssh_ca_team')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN cf_ssh_ca_team TEXT DEFAULT NULL');
    }
    if (!serverCols.some((c: any) => c.name === 'credential_id')) {
      this.db.exec('ALTER TABLE servers ADD COLUMN credential_id INTEGER DEFAULT NULL');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_servers_jump ON servers(jump_server_id)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_servers_credential ON servers(user_id, credential_id)');
    // Revoke in the same SQLite statement as the change, even if an earlier read went stale
    // during encryption. Grant deletion cascades to sessions and dial/measure tickets; an
    // enrollment (including one being verified) has no grant yet and must be removed too.
    const revokeForPin = `
      DELETE FROM ssh_route_attempts WHERE user_id=OLD.user_id AND server_id IN
        (SELECT id FROM servers WHERE user_id=OLD.user_id AND host=OLD.host AND port=OLD.port);
      DELETE FROM ssh_route_grants WHERE user_id=OLD.user_id AND server_id IN
        (SELECT id FROM servers WHERE user_id=OLD.user_id AND host=OLD.host AND port=OLD.port);`;
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_servers_last_connected ON servers(user_id, last_connected_at DESC);
      CREATE TRIGGER IF NOT EXISTS ssh_route_server_change
      AFTER UPDATE OF ${routeConnectionColumns.join(', ')} ON servers
      WHEN ${routeConnectionColumns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')}
      BEGIN
        DELETE FROM ssh_route_attempts WHERE user_id=OLD.user_id AND server_id=OLD.id;
        DELETE FROM ssh_route_grants WHERE user_id=OLD.user_id AND server_id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS ssh_route_credential_change
      AFTER UPDATE OF credential ON credentials WHEN OLD.credential IS NOT NEW.credential
      BEGIN
        DELETE FROM ssh_route_attempts WHERE user_id=OLD.user_id AND server_id IN
          (SELECT id FROM servers WHERE user_id=OLD.user_id AND credential_id=OLD.id);
        DELETE FROM ssh_route_grants WHERE user_id=OLD.user_id AND server_id IN
          (SELECT id FROM servers WHERE user_id=OLD.user_id AND credential_id=OLD.id);
      END;
      CREATE TRIGGER IF NOT EXISTS ssh_route_pin_change
      AFTER UPDATE OF fingerprint ON known_hosts WHEN OLD.fingerprint IS NOT NEW.fingerprint
      BEGIN ${revokeForPin} END;
      CREATE TRIGGER IF NOT EXISTS ssh_route_pin_delete AFTER DELETE ON known_hosts
      BEGIN ${revokeForPin} END;
    `);

    // === Migration: 给既有 ssh_shares 表追加审计清理留痕列（幂等） ===
    // SSHShareDO 清理审计后同步写入；管理端据此隐藏查看入口并集中展示清理记录
    const shareCols = this.db.exec('PRAGMA table_info(ssh_shares)').toArray();
    if (!shareCols.some((c: any) => c.name === 'audit_purged_at')) {
      this.db.exec('ALTER TABLE ssh_shares ADD COLUMN audit_purged_at INTEGER DEFAULT NULL');
    }
    if (!shareCols.some((c: any) => c.name === 'audit_purge_type')) {
      this.db.exec('ALTER TABLE ssh_shares ADD COLUMN audit_purge_type TEXT DEFAULT NULL');
    }

    // === Migration: 给既有 command_snippets 表追加 category 列（幂等） ===
    const snippetCols = this.db.exec('PRAGMA table_info(command_snippets)').toArray();
    if (!snippetCols.some((c: any) => c.name === 'category')) {
      this.db.exec("ALTER TABLE command_snippets ADD COLUMN category TEXT NOT NULL DEFAULT ''");
    }

    // === Migration: 彻底清理已废弃的旧版数据表（解除对 servers 的外键阻碍） ===
    this.db.exec('DROP TABLE IF EXISTS server_memories');
    this.db.exec('DROP TABLE IF EXISTS server_task_checkpoints');
  }

  // Only the resident RDP standby uses the Hibernation API. Its exact ping is handled by the runtime.
  webSocketMessage(ws: WebSocket): void { RdpDevices.unexpected(ws); }
  webSocketError(ws: WebSocket): void { RdpDevices.unexpected(ws); }
  webSocketClose(ws: WebSocket): void { try { ws.close(1000); } catch { /* already closed */ } }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (!this.initialized) {
        if (request.method !== 'POST' || !provisioningPaths.has(path)) return new Response(null, { status: 404 });
        this.initializeStores();
      }

      if (path.startsWith('/internal/rdp/')) {
        this.rdpStore ??= new RdpStore(
          this.db, callback => this.mcpState.storage.transactionSync(callback),
          (value, id) => this.encryptCredential(value, id),
          (value, id) => this.decryptCredential(value, id),
          this.mcpState,
          async (route, revision) => {
            if (route === '-1') return revision === '-' && !this.one(
              'SELECT value FROM system_config WHERE key=?', ADMIN_BINDING_KEY,
            );
            const binding = await readAdminBinding(this.env);
            return binding ? binding.revision === revision && String(binding.githubId) === route : revision === '-';
          },
          (token, userId) => this.findSessionUser(token)?.id === userId,
          this.expiryStore,
        );
        return await this.rdpStore.handle(request);
      }

      if ((path === '/internal/route' && request.method === 'POST') ||
          (path === '/internal/route-login' && request.method === 'GET')) {
        this.routes ??= new RouteStore(this.db, async (serverId, userId) => {
          const response = await this.handleConnectServer(serverId, { user_id: userId }, 'route');
          return response.ok ? response.json<SSHConnectionConfig>() : null;
        });
        return path === '/internal/route-login'
          ? await this.routes.login(request)
          : await this.routes.handle(request);
      }

      if (path === '/internal/mcp' && request.method === 'POST') {
        return await this.handleMcp(request);
      }

      // --- 用户管理 ---
      if (path === ADMIN_BINDING_PATH && request.method === 'POST') {
        let retired = false;
        const response = await handleAdminBindingStore(request, this.db,
          (callback) => this.mcpState.storage.transactionSync(callback),
          () => { this.retireStandaloneAdministrator(); retired = true; });
        if (retired && response.ok) {
          this.connectTokens.clear();
          this.routes = undefined;
          this.derivedKeyCache.clear();
          this.encryptionSecret = null;
        }
        return response;
      }
      if (path === '/internal/oauth-user' && request.method === 'GET') {
        const githubId = Number(url.searchParams.get('github_id'));
        const user = validGitHubId(githubId) ? this.one<UserRow>(
          'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?', githubId,
        ) : null;
        return user ? Response.json(user) : new Response(null, { status: 404 });
      }
      if (path === '/internal/oauth-user' && request.method === 'POST') {
        return await this.handleOAuthUser(request);
      }
      if (path === '/internal/access-user' && request.method === 'POST') {
        return await this.handleAccessUser(request);
      }

      // --- 单管理员密码认证（本地管理员 upsert + 登录节流，仅 Worker 内部链路可达） ---
      if (path === '/internal/local-admin-user' && request.method === 'POST') {
        if (this.one('SELECT value FROM system_config WHERE key=?', ADMIN_BINDING_KEY)) {
          return new Response(null, { status: 403 });
        }
        return this.handleLocalAdminUser();
      }
      if (path === '/internal/login-throttle' && request.method === 'POST') {
        return await this.handleLoginThrottle(request);
      }

      // --- Session 管理 ---
      if (path === '/internal/session/create' && request.method === 'POST') {
        return await this.handleSessionCreate(request);
      }
      if (path === '/internal/session/verify' && request.method === 'POST') {
        return await this.handleSessionVerify(request);
      }
      if (path === '/internal/session/delete' && request.method === 'POST') {
        return await this.handleSessionDelete(request);
      }

      // --- 服务器 CRUD ---
      if (path === '/internal/servers' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetServers(userId);
      }
      if (path === '/internal/servers' && request.method === 'POST') {
        // 必须 await：async 函数里直接 return 被拒绝的 Promise 不会进入下面的 catch，
        // Cloudflare 会把这次请求渲染成 Error 1101 页面。
        return await this.handleAddServer(request);
      }

      // /internal/servers/:id
      const serverMatch = path.match(/^\/internal\/servers\/(\d+)$/);
      if (serverMatch) {
        const serverId = parseInt(serverMatch[1], 10);
        if (request.method === 'PUT') return await this.handleUpdateServer(serverId, request);
        if (request.method === 'DELETE') return await this.handleDeleteServer(serverId, request);
      }

      // /internal/servers/:id/connect
      const connectMatch = path.match(/^\/internal\/servers\/(\d+)\/connect$/);
      if (connectMatch && request.method === 'POST') {
        return await this.handleConnectServer(Number(connectMatch[1]), await request.json<ServerConnectInput>());
      }

      // /internal/servers/:id/share-config —— 仅由 SSHShareDO 兑换一次性分享时调用
      const shareConfigMatch = path.match(/^\/internal\/servers\/(\d+)\/share-config$/);
      if (shareConfigMatch && request.method === 'POST') {
        return await this.handleShareConnectionConfig(parseInt(shareConfigMatch[1], 10), request);
      }

      // /internal/servers/:id/shares —— 分享元数据归所有者 UserDBDO 管理
      const serverSharesMatch = path.match(/^\/internal\/servers\/(\d+)\/shares$/);
      if (serverSharesMatch) {
        const serverId = parseInt(serverSharesMatch[1], 10);
        if (request.method === 'GET') {
          const userId = Number(url.searchParams.get('user_id'));
          return this.handleListShares(serverId, userId);
        }
        if (request.method === 'POST') return await this.handleCreateShare(serverId, request);
      }

      const shareMatch = path.match(/^\/internal\/shares\/([^/]+)$/);
      if (shareMatch && request.method === 'GET') {
        const userId = Number(url.searchParams.get('user_id'));
        return this.handleGetShare(shareMatch[1], userId);
      }
      const shareStatusMatch = path.match(/^\/internal\/shares\/([^/]+)\/status$/);
      if (shareStatusMatch && request.method === 'PUT') {
        return await this.handleUpdateShareStatus(shareStatusMatch[1], request);
      }
      // /internal/shares/:id/audit-purged —— 仅由 SSHShareDO 清理审计后调用
      const sharePurgedMatch = path.match(/^\/internal\/shares\/([^/]+)\/audit-purged$/);
      if (sharePurgedMatch && request.method === 'POST') {
        return await this.handleShareAuditPurged(sharePurgedMatch[1], request);
      }

      // /internal/servers/:id/os —— 仅由 SSHSession（可信会话）通过 DO stub 调用
      const osMatch = path.match(/^\/internal\/servers\/(\d+)\/os$/);
      if (osMatch && request.method === 'PUT') {
        return await this.handleUpdateServerOS(parseInt(osMatch[1], 10), request);
      }

      const agentMemoryMatch = path.match(/^\/internal\/servers\/(\d+)\/agent-memory$/);
      if (agentMemoryMatch && request.method === 'POST') {
        return await this.memoryStore.handle(Number(agentMemoryMatch[1]), 'task', request);
      }

      // /internal/servers/:id/memory
      const memoryMatch = path.match(/^\/internal\/servers\/(\d+)\/memory$/);
      if (memoryMatch && request.method === 'GET') {
        const serverId = parseInt(memoryMatch[1], 10);
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        return await this.memoryStore.handle(serverId, 'memory', request);
      }

      // /internal/servers/:id/work-logs/:logId
      const singleWorkLogMatch = path.match(/^\/internal\/servers\/(\d+)\/work-logs\/(\d+)$/);
      if (singleWorkLogMatch && request.method === 'DELETE') {
        const serverId = parseInt(singleWorkLogMatch[1], 10);
        const logId = parseInt(singleWorkLogMatch[2], 10);
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        return await this.memoryStore.handle(serverId, 'work-log', request, logId);
      }

      // /internal/servers/:id/work-logs
      const workLogsMatch = path.match(/^\/internal\/servers\/(\d+)\/work-logs$/);
      if (workLogsMatch && request.method === 'POST') {
        const serverId = parseInt(workLogsMatch[1], 10);
        return await this.memoryStore.handle(serverId, 'work-log', request);
      }

      // /internal/servers/:id/knowledge/batch
      const batchKnowledgeMatch = path.match(/^\/internal\/servers\/(\d+)\/knowledge\/batch$/);
      if (batchKnowledgeMatch && request.method === 'DELETE') {
        const serverId = parseInt(batchKnowledgeMatch[1], 10);
        return await this.memoryStore.handle(serverId, 'knowledge-batch', request);
      }

      // /internal/servers/:id/knowledge/:kId
      const singleKnowledgeMatch = path.match(/^\/internal\/servers\/(\d+)\/knowledge\/(\d+)$/);
      if (singleKnowledgeMatch && request.method === 'DELETE') {
        const serverId = parseInt(singleKnowledgeMatch[1], 10);
        const kId = parseInt(singleKnowledgeMatch[2], 10);
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        return await this.memoryStore.handle(serverId, 'knowledge', request, kId);
      }

      // /internal/servers/:id/knowledge
      const knowledgeMatch = path.match(/^\/internal\/servers\/(\d+)\/knowledge$/);
      if (knowledgeMatch && request.method === 'POST') {
        const serverId = parseInt(knowledgeMatch[1], 10);
        return await this.memoryStore.handle(serverId, 'knowledge', request);
      }

      // --- 用户自定义主题 ---
      if (path === '/internal/theme' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetTheme(userId);
      }
      if (path === '/internal/theme' && request.method === 'PUT') {
        return await this.handlePutTheme(request);
      }
      if (path === '/internal/theme' && request.method === 'DELETE') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleDeleteTheme(userId, url.searchParams.get('theme_id'));
      }

      // --- 移动端快捷键配置 ---
      if (path === '/internal/mobile-shortcuts' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetMobileShortcuts(userId);
      }
      if (path === '/internal/mobile-shortcuts' && request.method === 'PUT') {
        return await this.handlePutMobileShortcuts(request);
      }
      if (path === '/internal/mobile-shortcuts' && request.method === 'DELETE') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleDeleteMobileShortcuts(userId);
      }
      // --- One-time-token 消费 ---
      if (path === '/internal/connect-token/consume' && request.method === 'POST') {
        return await this.handleConsumeToken(request);
      }

      // --- known_hosts 管理 ---
      if (path === '/internal/known-hosts' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetKnownHosts(
          userId,
          url.searchParams.get('host'),
          url.searchParams.get('port')
        );
      }
      if (path === '/internal/known-hosts' && (request.method === 'POST' || request.method === 'PUT')) {
        return await this.handleUpsertKnownHost(request);
      }
      if (path === '/internal/known-hosts' && request.method === 'DELETE') {
        return await this.handleDeleteKnownHost(request);
      }

      // --- 凭据库管理 ---
      if (path === '/internal/credentials' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetCredentials(userId);
      }
      if (path === '/internal/credentials' && request.method === 'POST') {
        return await this.handleCreateCredential(request);
      }
      const credentialMatch = path.match(/^\/internal\/credentials\/(\d+)$/);
      if (credentialMatch) {
        const credentialId = parseInt(credentialMatch[1], 10);
        if (request.method === 'PUT') return await this.handleUpdateCredential(credentialId, request);
        if (request.method === 'DELETE') return await this.handleDeleteCredential(credentialId, request);
      }

      // --- 命令片段管理 ---
      if (path === '/internal/snippets' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetSnippets(userId);
      }
      if (path === '/internal/snippets' && request.method === 'POST') {
        return await this.handleCreateSnippet(request);
      }
      const snippetMatch = path.match(/^\/internal\/snippets\/(\d+)$/);
      if (snippetMatch) {
        const snippetId = parseInt(snippetMatch[1], 10);
        if (request.method === 'PUT') return await this.handleUpdateSnippet(snippetId, request);
        if (request.method === 'DELETE') return await this.handleDeleteSnippet(snippetId, request);
      }

      // --- AI 配置管理 ---
      if (path === '/internal/ai-config' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return this.handleGetAIConfig(userId);
      }
      if (path === '/internal/ai-config' && request.method === 'PUT') {
        return await this.handlePutAIConfig(request);
      }
      if (path === '/internal/ai-config/decrypt' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return await this.handleGetAIConfigDecrypted(userId);
      }

      // --- 服务器到期提醒配置 ---
      if (path === '/internal/expiry-reminders' && request.method === 'GET') {
        const userIdStr = url.searchParams.get('user_id');
        if (!userIdStr) return Response.json({ error: 'Missing user_id' }, { status: 400 });
        const userId = parseInt(userIdStr, 10);
        if (isNaN(userId)) return Response.json({ error: 'Invalid user_id' }, { status: 400 });
        return Response.json(this.expiryStore.getSettingsSummary(userId), {
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      if (path === '/internal/expiry-reminders' && request.method === 'PUT') {
        return await this.handlePutExpiryReminders(request);
      }
      if (path === '/internal/expiry-reminders/test' && request.method === 'POST') {
        return await this.handleTestExpiryReminders(request);
      }

      return Response.json({ error: 'Not Found' }, { status: 404 });
    } catch {
      console.error('[UserDB] request failed');
      return Response.json({ error: '服务器内部错误' }, { status: 500 });
    }
  }

  // ==================== 用户管理 ====================

  private retireStandaloneAdministrator(): void {
    // This runs in the -1 control shard, never in either GitHub user shard.
    if (this.one('SELECT id FROM users WHERE github_id != -1 LIMIT 1')) {
      throw new Error('Unexpected user in standalone administrator shard');
    }
    const local = this.one<{ id: number }>('SELECT id FROM users WHERE github_id=-1');
    if (!local) return;
    for (const table of [
      'rdp_device_challenges', 'rdp_device_enrollments', 'rdp_devices', 'rdp_tickets', 'rdp_leases',
      'rdp_card_metadata', 'rdp_profile_options', 'rdp_profiles',
      'agent_pending_distillations', 'agent_knowledge_meta', 'agent_memory_state',
      'mcp_activity', 'mcp_configs', 'mcp_tokens', 'sessions', 'server_work_logs', 'server_knowledge',
      'server_expiry', 'expiry_reminder_settings',
      'ssh_route_attempts', 'ssh_route_sessions', 'ssh_route_grants', 'ssh_shares', 'servers',
      'credentials', 'user_themes', 'user_mobile_shortcuts', 'known_hosts', 'ai_configs', 'command_snippets',
    ]) {
      if (this.one('SELECT name FROM sqlite_master WHERE type=\'table\' AND name=?', table)) {
        this.db.exec(`DELETE FROM ${table} WHERE user_id=?`, local.id);
      }
    }
    this.db.exec('DELETE FROM users WHERE id=? AND github_id=-1', local.id);
    this.db.exec("DELETE FROM system_config WHERE key IN ('encryption_secret', 'session_secret', 'ssh_route_signer_v1', 'ssh_route_path_key_v1')");
  }

  private async handleOAuthUser(request: Request): Promise<Response> {
    const { github_id, username, avatar_url } = await request.json<{
      github_id: number;
      username: string;
      avatar_url: string;
    }>();

    // Upsert 用户（行形状：users 的 id/github_id/username/avatar_url 列）
    const existing = this.query<UserRow>(
      'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?',
      github_id
    );

    if (existing.length > 0) {
      // 更新用户信息
      this.db.exec(
        "UPDATE users SET username = ?, avatar_url = ?, updated_at = datetime('now') WHERE github_id = ?",
        username,
        avatar_url,
        github_id
      );
      const user = existing[0];
      user.username = username;
      user.avatar_url = avatar_url;
      return Response.json(user);
    }

    // 新建用户
    this.db.exec(
      'INSERT INTO users (github_id, username, avatar_url) VALUES (?, ?, ?)',
      github_id,
      username,
      avatar_url
    );

    const newUser = this.query<UserRow>(
      'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?',
      github_id
    )[0];

    return Response.json(newUser);
  }

  // ==================== Cloudflare Access 邮箱用户 ====================

  /**
   * 幂等 upsert CF Access 用户行（github_id = -2，固定非碰撞哨兵；username = 规范化邮箱地址）。
   * 每个 CF Access 用户被路由到独立的 UserDBDO 实例，因此其 SQLite 内只有一条对应用户行。
   */
  private async handleAccessUser(request: Request): Promise<Response> {
    const { email } = await request.json<{ email: string }>();
    const cleanEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return Response.json({ error: 'Invalid email' }, { status: 400 });
    }

    const existing = this.query<UserRow>(
      'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?',
      CF_ACCESS_USER_GITHUB_ID
    );
    if (existing.length > 0) {
      if (existing[0].username !== cleanEmail) {
        return Response.json(
          { error: 'Access identity does not match this user database' },
          { status: 403 }
        );
      }
      return Response.json(existing[0]);
    }

    this.db.exec(
      'INSERT INTO users (github_id, username, avatar_url) VALUES (?, ?, NULL)',
      CF_ACCESS_USER_GITHUB_ID,
      cleanEmail
    );

    const newUser = this.query<UserRow>(
      'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?',
      CF_ACCESS_USER_GITHUB_ID
    )[0];

    return Response.json(newUser);
  }

  // ==================== 本地管理员（单管理员密码模式） ====================

  /**
   * 幂等 upsert 哨兵用户行（github_id = -1，GitHub ID 恒为正数无碰撞；username 固定 admin）。
   * 与 handleOAuthUser 同构；首次密码登录时由 Worker 调用，是密码模式下唯一的建用户入口。
   */
  private handleLocalAdminUser(): Response {
    const existing = this.query<UserRow>(
      'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?',
      LOCAL_ADMIN_GITHUB_ID
    );
    if (existing.length > 0) {
      return Response.json(existing[0]);
    }

    this.db.exec(
      'INSERT INTO users (github_id, username, avatar_url) VALUES (?, ?, NULL)',
      LOCAL_ADMIN_GITHUB_ID,
      'admin'
    );

    const newUser = this.query<UserRow>(
      'SELECT id, github_id, username, avatar_url FROM users WHERE github_id = ?',
      LOCAL_ADMIN_GITHUB_ID
    )[0];

    return Response.json(newUser);
  }

  /**
   * 登录节流状态机（单行表，id = 1）。
   * - check：返回当前是否锁定与剩余秒数
   * - fail：连败计数 +1，达到阈值后指数退避锁定（60s * 2^n，封顶 15 分钟）；
   *   距上次失败超过锁定封顶时长则视为新一轮（连败衰减）
   * - reset：登录成功后清零
   */
  private async handleLoginThrottle(request: Request): Promise<Response> {
    const body = await request.json<{ action: string; valid?: boolean }>();
    let action = body.action;
    const attempt = action === 'attempt';

    this.db.exec(
      'INSERT OR IGNORE INTO login_throttle (id, fail_count, locked_until, last_fail_at) VALUES (1, 0, 0, 0)'
    );

    if (attempt) {
      if (typeof body.valid !== 'boolean') {
        return Response.json({ error: 'Invalid login result' }, { status: 400 });
      }
      const row = this.query<LoginThrottleRow>(
        'SELECT fail_count, locked_until, last_fail_at FROM login_throttle WHERE id = 1'
      )[0];
      const remaining = (row?.locked_until ?? 0) - Date.now();
      if (remaining > 0) {
        return Response.json({ allowed: false, retryAfterSec: Math.ceil(remaining / 1000) });
      }
      // No await between the authoritative check and its fail/reset update.
      action = body.valid ? 'reset' : 'fail';
    }

    if (action === 'check') {
      const row = this.query<LoginThrottleRow>(
        'SELECT fail_count, locked_until, last_fail_at FROM login_throttle WHERE id = 1'
      )[0];
      const now = Date.now();
      const lockedUntil = row?.locked_until ?? 0;
      const locked = lockedUntil > now;
      return Response.json({
        locked,
        retryAfterSec: locked ? Math.ceil((lockedUntil - now) / 1000) : 0,
      });
    }

    if (action === 'fail') {
      const now = Date.now();
      const row = this.query<LoginThrottleRow>(
        'SELECT fail_count, locked_until, last_fail_at FROM login_throttle WHERE id = 1'
      )[0];
      // 连败衰减：距上次失败超过锁定封顶时长则重新计数
      const streakExpired = !row || now - row.last_fail_at > LOGIN_LOCKOUT_MAX_SEC * 1000;
      const failCount = streakExpired ? 1 : row.fail_count + 1;

      let lockedUntil = 0;
      if (failCount >= LOGIN_LOCKOUT_THRESHOLD) {
        const backoffSec = Math.min(
          LOGIN_LOCKOUT_BASE_SEC * 2 ** (failCount - LOGIN_LOCKOUT_THRESHOLD),
          LOGIN_LOCKOUT_MAX_SEC
        );
        lockedUntil = now + backoffSec * 1000;
      }
      this.db.exec(
        'UPDATE login_throttle SET fail_count = ?, locked_until = ?, last_fail_at = ? WHERE id = 1',
        failCount,
        lockedUntil,
        now
      );
      const locked = lockedUntil > now;
      return Response.json(attempt ? { allowed: true, retryAfterSec: 0 } : {
        locked,
        retryAfterSec: locked ? Math.ceil((lockedUntil - now) / 1000) : 0,
      });
    }

    if (action === 'reset') {
      this.db.exec(
        'UPDATE login_throttle SET fail_count = 0, locked_until = 0, last_fail_at = 0 WHERE id = 1'
      );
      return Response.json(attempt
        ? { allowed: true, retryAfterSec: 0 }
        : { locked: false, retryAfterSec: 0 });
    }

    return Response.json({ error: 'Invalid action' }, { status: 400 });
  }

  // ==================== Session 管理 ====================

  private async handleSessionCreate(request: Request): Promise<Response> {
    const body = await request.json<{ user_id: number; token?: string }>();
    const { user_id } = body;

    // 获取 github_id
    const userRows = this.db.exec('SELECT github_id FROM users WHERE id = ?', user_id).toArray();
    if (userRows.length === 0) {
      return Response.json({ error: 'User not found' }, { status: 404 });
    }
    const github_id = (userRows[0] as any).github_id;

    // Worker-issued bound sessions must belong to this exact account. Never downgrade a tagged token.
    const proposed = typeof body.token === 'string' ? body.token : '';
    const bound = /^[1-9]\d*:a1:[0-9a-f]{32}:(?:oauth|[0-9a-f]{64}):[0-9a-f]{64}$/.test(proposed) &&
      proposed.startsWith(`${github_id}:`);
    if (!bound && proposed.split(':')[1] === 'a1') return new Response(null, { status: 400 });
    let token: string;
    if (bound || (proposed.startsWith(`${github_id}:`) && /^[^:\s]+:[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/.test(proposed))) {
      token = proposed;
    } else {
      // 生成 token (github_id:randomHex)
      const tokenBytes = new Uint8Array(32);
      crypto.getRandomValues(tokenBytes);
      const randomHex = Array.from(tokenBytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      token = `${github_id}:${randomHex}`;
    }

    // 7 天过期
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    this.db.exec(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
      token,
      user_id,
      expiresAt
    );

    // 清理该用户的过期 session
    this.db.exec(
      "DELETE FROM sessions WHERE user_id = ? AND julianday(expires_at) <= julianday('now')",
      user_id
    );

    return Response.json({ token, expires_at: expiresAt });
  }

  private async handleSessionVerify(request: Request): Promise<Response> {
    const { token } = await request.json<{ token: string }>();
    const user = this.findSessionUser(token);
    return user ? Response.json(user) : Response.json({ error: 'Invalid or expired session' }, { status: 401 });
  }

  private findSessionUser(token: string): UserRow | null {
    return this.one<UserRow>(
      `SELECT u.id, u.github_id, u.username, u.avatar_url
       FROM sessions s JOIN users u ON s.user_id = u.id
       WHERE s.token = ? AND julianday(s.expires_at) > julianday('now')`,
      token
    );
  }

  private async handleSessionDelete(request: Request): Promise<Response> {
    const { token } = await request.json<{ token: string }>();
    this.db.exec('DELETE FROM sessions WHERE token = ?', token);
    return Response.json({ success: true });
  }

  // ==================== 服务器 CRUD ====================

  private readonly serverSelect = `SELECT s.id, s.user_id, s.name, s.host, s.port, s.username, s.auth_method,
      s.credential_id, c.name AS credential_name,
      (SELECT k.fingerprint FROM known_hosts k
         WHERE k.user_id=s.user_id AND k.host=s.host AND k.port=s.port) AS route_fingerprint,
      s.region, s.inferred_hint, s.tags, s.os, s.jump_server_id,
      s.transport_type, s.cf_tunnel_host, s.cf_access_client_id,
      (s.cf_access_client_secret IS NOT NULL AND s.cf_access_client_secret != '') AS has_cf_access_client_secret,
      s.cf_ssh_ca_team, s.last_connected_at, s.created_at, s.updated_at
      FROM servers s LEFT JOIN credentials c ON c.id = s.credential_id AND c.user_id = s.user_id`;

  private handleGetServers(userId: number): Response {
    const rows = this.query<ServerRow>(
      `${this.serverSelect}
       WHERE s.user_id = ?
       ORDER BY (s.last_connected_at IS NULL) ASC, s.last_connected_at DESC, s.updated_at DESC`,
      userId
    );
    const expiryMap = this.expiryStore.getMapForUser(userId, 'ssh');

    return Response.json(
      rows.map((row) => formatServerResponse(row, expiryMap.get(String(row.id)) ?? null)),
      {
        headers: { 'Cache-Control': 'private, no-store' },
      }
    );
  }

  private validateJumpChain(
    userId: number,
    targetServerId: number | null,
    jumpServerId: number | null
  ): string | null {
    if (jumpServerId === null) return null;
    if (!Number.isInteger(jumpServerId) || jumpServerId <= 0) return '无效的跳板服务器';

    const seen = new Set<number>();
    if (targetServerId !== null) seen.add(targetServerId);
    let currentId: number | null = jumpServerId;
    let depth = 0;

    while (currentId !== null) {
      if (seen.has(currentId)) return '跳板服务器关系不能形成循环';
      seen.add(currentId);
      depth++;
      if (depth > MAX_JUMP_HOSTS) return `最多允许 ${MAX_JUMP_HOSTS} 级 SSH 跳转`;

      const rows: JumpRow[] = this.query<JumpRow>(
        'SELECT user_id, jump_server_id, cf_ssh_ca_team FROM servers WHERE id = ?',
        currentId
      );
      if (rows.length === 0) return '所选跳板服务器不存在';
      const row = rows[0];
      if (row.user_id !== userId) return '不能使用其他用户的服务器作为跳板';
      if (row.cf_ssh_ca_team) return 'Cloudflare SSH CA 认证的服务器不支持作为跳板机';
      currentId = row.jump_server_id ?? null;
    }
    return null;
  }

  private validateCredentialReference(
    userId: number,
    credentialId: number | null,
    authMethod: string,
    isCfCa: boolean
  ): string | null {
    if (credentialId === null) return null;
    if (!Number.isSafeInteger(credentialId) || credentialId <= 0) {
      return '无效的凭据引用';
    }
    if (isCfCa) {
      return 'Cloudflare SSH CA 认证不支持引用凭据库';
    }
    if (authMethod === 'none') {
      return '无认证模式不支持引用凭据库';
    }
    const row = this.one<CredentialOwnerRow>(
      'SELECT id, user_id, kind, name FROM credentials WHERE id = ?',
      credentialId
    );
    if (!row || row.user_id !== userId) {
      return '所选凭据不存在';
    }
    if (row.kind !== authMethod) {
      return '所选凭据类型与认证方式不匹配';
    }
    return null;
  }

  private async handleAddServer(request: Request): Promise<Response> {
    try {
      return await this.insertServer(request);
    } catch {
      console.error('[UserDB] add server failed');
      return Response.json({ error: '保存服务器失败' }, { status: 500 });
    }
  }

  private async insertServer(request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      name: string;
      host: string;
      port: number;
      username: string;
      credential?: string;
      auth_method: string;
      credential_id?: number | null;
      region?: string;
      tags?: unknown;
      jump_server_id?: number | null;
      transport_type?: 'direct' | 'cf_tunnel';
      cf_tunnel_host?: string;
      cf_access_client_id?: string;
      cf_access_client_secret?: string;
      cf_ssh_ca_team?: string | null;
      expiry?: unknown;
    }>();

    let parsedExpiry: ServerExpiry | null | undefined;
    if (body.expiry !== undefined) {
      const expiryResult = parseServerExpiryInput(body.expiry);
      if (!expiryResult.ok) {
        return Response.json({ error: expiryResult.error }, { status: 400 });
      }
      parsedExpiry = expiryResult.value;
    }

    if (typeof body.credential === 'string' && new TextEncoder().encode(body.credential).length > CREDENTIAL_PRIVATE_KEY_MAX_BYTES) {
      return Response.json({ error: '认证凭据内容超出大小限制' }, { status: 400 });
    }

    let cleanCfSshCaTeam: string | null = null;
    if (typeof body.cf_ssh_ca_team === 'string' && body.cf_ssh_ca_team.trim().length > 0) {
      cleanCfSshCaTeam = sanitizeTeamName(body.cf_ssh_ca_team);
    }

    const port = body.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return Response.json({ error: '端口必须是 1-65535 之间的整数' }, { status: 400 });
    }
    if (!AUTH_METHODS.has(body.auth_method)) {
      return Response.json({ error: '不支持的认证方式' }, { status: 400 });
    }
    const isCfCa = Boolean(cleanCfSshCaTeam);
    const credentialId = body.credential_id === undefined ? null : body.credential_id;
    const credentialRefError = this.validateCredentialReference(
      body.user_id,
      credentialId,
      body.auth_method,
      isCfCa
    );
    if (credentialRefError) {
      return Response.json({ error: credentialRefError }, { status: 400 });
    }
    if (
      credentialId === null &&
      body.auth_method !== 'none' &&
      !isCfCa &&
      (typeof body.credential !== 'string' ||
        (body.auth_method === 'publickey' && body.credential.length === 0))
    ) {
      return Response.json({ error: '认证凭据不能为空' }, { status: 400 });
    }
    const jumpServerId = body.jump_server_id ?? null;
    const transportType = body.transport_type === 'cf_tunnel' ? 'cf_tunnel' : 'direct';

    if (transportType === 'cf_tunnel' && jumpServerId !== null) {
      return Response.json({ error: 'Cloudflare 隧道连接不支持跳板机' }, { status: 400 });
    }

    const jumpError = this.validateJumpChain(body.user_id, null, jumpServerId);
    if (jumpError) return Response.json({ error: jumpError }, { status: 400 });

    let cleanTunnelHost: string | null = null;
    let cfAccessClientId: string | null = null;
    let encCfAccessClientSecret: string | null = null;

    if (transportType === 'cf_tunnel') {
      const rawTunnelHost = (body.cf_tunnel_host || body.host || '').trim();
      cleanTunnelHost = rawTunnelHost
        .replace(/^(https?|wss?):\/\//i, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '');
      if (!cleanTunnelHost) {
        return Response.json({ error: 'Cloudflare 隧道域名不能为空' }, { status: 400 });
      }
      if (!isValidTunnelHostname(cleanTunnelHost)) {
        return Response.json(
          { error: 'Cloudflare 隧道域名格式不正确，必须为有效的公开域名（例如 ssh.example.com）' },
          { status: 400 }
        );
      }
      if (!body.host || body.host.trim() === '') {
        body.host = cleanTunnelHost;
      }
      if (typeof body.cf_access_client_id === 'string') {
        cfAccessClientId = body.cf_access_client_id.trim() || null;
      }
      if (
        typeof body.cf_access_client_secret === 'string' &&
        body.cf_access_client_secret.trim().length > 0
      ) {
        encCfAccessClientSecret = await this.encryptCredential(
          body.cf_access_client_secret.trim(),
          body.user_id
        );
      }
    }

    const requestedRegion = (ALLOWED_LOCATION_HINTS as readonly string[]).includes(
      body.region || ''
    )
      ? body.region || null
      : null;
    // 只有 Cloudflare 直接建立 TCP 连接的跳板链入口需要区域偏好。
    // 下游节点或隧道连接不需要推断区域。
    const region = jumpServerId === null ? requestedRegion : null;

    // 引用凭据库、none 或 cf_ca 模式均不保存服务器独立密文（单一真相源）。
    const credentialToEncrypt = typeof body.credential === 'string' ? body.credential : '';
    const encrypted =
      credentialId !== null || body.auth_method === 'none' || (isCfCa && !credentialToEncrypt)
        ? ''
        : await this.encryptCredential(credentialToEncrypt, body.user_id);

    // Auto 模式保存时一次性推断 locationHint，结果持久化入 inferred_hint 列
    // 手动区域已经能够直接决定调度，无需向 IPinfo 发送主机信息
    // 失败时返回 null，连接时退化为 Auto
    let inferredHint: string | null = null;
    let inferDebug: string[] = [];
    if (jumpServerId !== null) {
      inferDebug.push('[IP-GEO] 当前服务器通过跳板连接，区域由最外层入口决定，跳过推断');
    } else if (transportType === 'cf_tunnel') {
      inferDebug.push('[IP-GEO] 当前服务器使用 Cloudflare 隧道连接，跳过推断');
    } else if (region === null) {
      try {
        const result = await inferLocationHint(body.host);
        inferredHint = result.hint ?? null;
        inferDebug = result.debug;
      } catch (e) {
        inferDebug.push(`[IP-GEO] 异常: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      inferDebug.push('[IP-GEO] 已手动指定区域，跳过推断');
    }

    // Encryption and IP inference may yield; re-check the saved relation at
    // the write boundary to keep the maximum depth and credential invariants.
    const currentJumpError = this.validateJumpChain(body.user_id, null, jumpServerId);
    if (currentJumpError) return Response.json({ error: currentJumpError }, { status: 400 });
    const currentCredError = this.validateCredentialReference(
      body.user_id,
      credentialId,
      body.auth_method,
      isCfCa
    );
    if (currentCredError) return Response.json({ error: currentCredError }, { status: 400 });

    this.db.exec(
      `INSERT INTO servers (
        user_id, name, host, port, username, credential, auth_method,
        region, inferred_hint, tags, jump_server_id,
        transport_type, cf_tunnel_host, cf_access_client_id, cf_access_client_secret,
        cf_ssh_ca_team, credential_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      body.user_id,
      body.name,
      body.host,
      port,
      body.username,
      encrypted,
      body.auth_method,
      region,
      inferredHint, // 系统推断值（可 NULL）
      serializeServerTags(body.tags),
      jumpServerId,
      transportType,
      cleanTunnelHost,
      cfAccessClientId,
      encCfAccessClientSecret,
      cleanCfSshCaTeam,
      credentialId
    );

    // 获取新创建的记录
    const rows = this.query<ServerRow>(
      `${this.serverSelect} WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 1`,
      body.user_id
    );
    let savedExpiry: ServerExpiry | null = null;
    if (rows[0] && parsedExpiry !== undefined) {
      this.expiryStore.upsert(body.user_id, 'ssh', String(rows[0].id), parsedExpiry);
      savedExpiry = this.expiryStore.getOne(body.user_id, 'ssh', String(rows[0].id));
      await this.expiryStore.notifyScheduleChanged();
    }

    // DEBUG_MODE 开启时，在响应中附带调试信息
    const server = formatServerResponse(rows[0], savedExpiry);
    if (this.env.DEBUG_MODE === 'true') {
      return Response.json({ ...server, _debug: inferDebug }, { status: 201 });
    }
    return Response.json(server, { status: 201 });
  }

  private async handleUpdateServer(serverId: number, request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      name?: string;
      host?: string;
      port?: number;
      username?: string;
      credential?: string;
      auth_method?: string;
      credential_id?: number | null;
      region?: string;
      tags?: unknown;
      jump_server_id?: number | null;
      transport_type?: 'direct' | 'cf_tunnel';
      cf_tunnel_host?: string;
      cf_access_client_id?: string;
      cf_access_client_secret?: string | null;
      cf_ssh_ca_team?: string | null;
      expiry?: unknown;
    }>();

    let parsedExpiry: ServerExpiry | null | undefined;
    if (body.expiry !== undefined) {
      const expiryResult = parseServerExpiryInput(body.expiry);
      if (!expiryResult.ok) {
        return Response.json({ error: expiryResult.error }, { status: 400 });
      }
      parsedExpiry = expiryResult.value;
    }

    if (typeof body.credential === 'string' && new TextEncoder().encode(body.credential).length > CREDENTIAL_PRIVATE_KEY_MAX_BYTES) {
      return Response.json({ error: '认证凭据内容超出大小限制' }, { status: 400 });
    }

    // 验证服务器属于该用户
    const existing = this.query<StoredServerRow>(
      `SELECT user_id, ${sshConnectionColumns.join(', ')} FROM servers WHERE id = ?`,
      serverId
    );
    if (existing.length === 0) return Response.json({ error: 'Server not found' }, { status: 404 });
    const current = existing[0];
    if (current.user_id !== body.user_id)
      return Response.json({ error: 'Forbidden' }, { status: 403 });

    if (body.auth_method !== undefined && !AUTH_METHODS.has(body.auth_method)) {
      return Response.json({ error: '不支持的认证方式' }, { status: 400 });
    }
    const currentCredentialId = current.credential_id ?? null;
    const currentCfTeam = current.cf_ssh_ca_team ?? null;
    const nextAuthMethod = body.auth_method ?? current.auth_method;
    const explicitCfTeam =
      body.cf_ssh_ca_team !== undefined
        ? typeof body.cf_ssh_ca_team === 'string' && body.cf_ssh_ca_team.trim().length > 0
          ? sanitizeTeamName(body.cf_ssh_ca_team)
          : null
        : undefined;
    const requestedCredentialId = body.credential_id;
    const clearHiddenCfCaForCredRef =
      requestedCredentialId !== undefined &&
      requestedCredentialId !== null &&
      explicitCfTeam === undefined &&
      currentCfTeam !== null;
    const nextCfTeam =
      explicitCfTeam !== undefined
        ? explicitCfTeam
        : clearHiddenCfCaForCredRef
          ? null
          : currentCfTeam;
    const nextIsCfCa = Boolean(nextCfTeam);

    // Omitted means keep the stored credential; '' is an explicit empty password.
    const hasNewCredential =
      typeof body.credential === 'string' &&
      (nextAuthMethod === 'password' || body.credential.length > 0);
    if (nextAuthMethod !== 'none' && body.credential !== undefined && !hasNewCredential) {
      return Response.json({ error: '认证凭据不能为空' }, { status: 400 });
    }

    let nextCredentialId: number | null;
    if (nextAuthMethod === 'none' || nextIsCfCa) {
      if (requestedCredentialId !== undefined && requestedCredentialId !== null) {
        return Response.json(
          {
            error: nextIsCfCa
              ? 'Cloudflare SSH CA 认证不支持引用凭据库'
              : '无认证模式不支持引用凭据库',
          },
          { status: 400 }
        );
      }
      nextCredentialId = null;
    } else if (requestedCredentialId !== undefined && requestedCredentialId !== null) {
      const credRefError = this.validateCredentialReference(
        body.user_id,
        requestedCredentialId,
        nextAuthMethod,
        false
      );
      if (credRefError) return Response.json({ error: credRefError }, { status: 400 });
      nextCredentialId = requestedCredentialId;
    } else if (requestedCredentialId === null) {
      if (currentCredentialId !== null && !hasNewCredential) {
        return Response.json({ error: '切换为独立凭据时必须提供对应凭据' }, { status: 400 });
      }
      if (
        body.auth_method !== undefined &&
        body.auth_method !== current.auth_method &&
        !hasNewCredential
      ) {
        return Response.json({ error: '切换认证方式时必须同时提供对应凭据' }, { status: 400 });
      }
      nextCredentialId = null;
    } else if (hasNewCredential) {
      // 传入了新的独立凭据，自动解除原有凭据库引用，保证单一真相源。
      nextCredentialId = null;
    } else if (body.auth_method !== undefined && body.auth_method !== current.auth_method) {
      return Response.json({ error: '切换认证方式时必须同时提供对应凭据' }, { status: 400 });
    } else {
      nextCredentialId = currentCredentialId;
    }
    const nextJumpServerId =
      body.jump_server_id === undefined ? current.jump_server_id : body.jump_server_id;

    const nextTransportType =
      body.transport_type !== undefined
        ? body.transport_type === 'cf_tunnel'
          ? 'cf_tunnel'
          : 'direct'
        : current.transport_type === 'cf_tunnel'
          ? 'cf_tunnel'
          : 'direct';

    if (nextTransportType === 'cf_tunnel' && nextJumpServerId !== null) {
      return Response.json({ error: 'Cloudflare 隧道连接不支持跳板机' }, { status: 400 });
    }

    const jumpError = this.validateJumpChain(body.user_id, serverId, nextJumpServerId);
    if (jumpError) return Response.json({ error: jumpError }, { status: 400 });

    // 历史下游节点可能残留区域值；从跳板切回直连且请求未显式指定区域时，
    // 应回到 Auto，而不是复用一个此前从未参与连接调度的旧值。
    // 未提供且直连：沿用旧区域；跳板连接：清空；提供但非法：视为未提供（Auto）
    let requestedRegion: string | null = null;
    if (body.region !== undefined) {
      if ((ALLOWED_LOCATION_HINTS as readonly string[]).includes(body.region)) {
        requestedRegion = body.region;
      }
    } else if (current.jump_server_id === null) {
      requestedRegion = current.region;
    }
    const normalizedRegion = nextJumpServerId === null ? requestedRegion : null;
    const isDirect = nextJumpServerId === null && nextTransportType !== 'cf_tunnel';
    const becameDirect = current.jump_server_id !== null && isDirect;
    const hostChanged = body.host !== undefined && body.host !== current.host;
    const portChanged = body.port !== undefined && body.port !== current.port;
    const switchedToAuto =
      isDirect && body.region !== undefined && normalizedRegion === null && current.region !== null;

    // 构建更新语句
    const updates: string[] = [];
    const values: (string | number | null)[] = [];

    if (body.name !== undefined) {
      updates.push('name = ?');
      values.push(body.name);
    }
    if (body.host !== undefined) {
      updates.push('host = ?');
      values.push(body.host);
    }
    const shouldInfer =
      isDirect &&
      normalizedRegion === null &&
      (hostChanged || becameDirect || (switchedToAuto && current.inferred_hint === null));
    if (shouldInfer) {
      let newInferred: string | null = null;
      try {
        const result = await inferLocationHint(body.host ?? current.host);
        newInferred = result.hint ?? null;
      } catch {
        newInferred = null;
      }
      updates.push('inferred_hint = ?');
      values.push(newInferred);
    } else if (!isDirect && current.inferred_hint !== null) {
      // 切换为跳板连接或编辑历史下游节点时，顺带清理不再生效的推断值。
      updates.push('inferred_hint = ?');
      values.push(null);
    } else if (isDirect && normalizedRegion !== null && (hostChanged || becameDirect)) {
      // 主机变化或从跳板切回手动直连时，旧推断值不能继续代表当前入口。
      updates.push('inferred_hint = ?');
      values.push(null);
    }
    if (body.port !== undefined) {
      if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
        return Response.json({ error: '端口必须是 1-65535 之间的整数' }, { status: 400 });
      }
      updates.push('port = ?');
      values.push(body.port);
    }
    if (hostChanged || portChanged) {
      // MemoryStore detects the complete route change, marks old facts stale and invalidates recovery.
      // Keep user-owned assets/history rather than deleting them before this update is validated.
      updates.push('os = NULL');
    }
    if (body.username !== undefined) {
      updates.push('username = ?');
      values.push(body.username);
    }
    if (nextAuthMethod === 'none') {
      // 切换到 none 时删除旧凭据与凭据库引用，不能在以后切回密码/私钥时复用。
      updates.push('credential = ?');
      values.push('');
      if (currentCredentialId !== null) {
        updates.push('credential_id = ?');
        values.push(null);
      }
    } else if (nextCredentialId !== null) {
      // 引用凭据库时清空服务器独立密文，保持单一真相源。
      updates.push('credential = ?');
      values.push('');
      if (nextCredentialId !== currentCredentialId) {
        updates.push('credential_id = ?');
        values.push(nextCredentialId);
      }
    } else {
      if (currentCredentialId !== null) {
        updates.push('credential_id = ?');
        values.push(null);
      }
      if (hasNewCredential) {
        const encrypted = await this.encryptCredential(body.credential!, body.user_id);
        updates.push('credential = ?');
        values.push(encrypted);
      } else if (nextIsCfCa && currentCredentialId !== null) {
        updates.push('credential = ?');
        values.push('');
      }
    }
    if (body.auth_method !== undefined) {
      updates.push('auth_method = ?');
      values.push(body.auth_method);
    }
    if (nextJumpServerId !== null && current.region !== null) {
      updates.push('region = ?');
      values.push(null);
    } else if (body.region !== undefined || becameDirect) {
      // 空字符串视为 Auto；下游节点始终清空区域，由跳板链入口统一决定。
      updates.push('region = ?');
      values.push(normalizedRegion);
    }
    if (body.tags !== undefined) {
      updates.push('tags = ?');
      values.push(serializeServerTags(body.tags));
    }
    if (body.jump_server_id !== undefined) {
      updates.push('jump_server_id = ?');
      values.push(body.jump_server_id);
    }

    if (body.transport_type !== undefined) {
      updates.push('transport_type = ?');
      values.push(nextTransportType);
    }

    if (nextTransportType === 'cf_tunnel') {
      if (body.cf_tunnel_host !== undefined || body.host !== undefined || current.transport_type !== 'cf_tunnel') {
        const rawTunnelHost = (body.cf_tunnel_host ?? body.host ?? current.cf_tunnel_host ?? current.host ?? '').trim();
        const cleanTunnelHost = rawTunnelHost
          .replace(/^(https?|wss?):\/\//i, '')
          .replace(/\/.*$/, '')
          .replace(/:\d+$/, '');
        if (!cleanTunnelHost) {
          return Response.json({ error: 'Cloudflare 隧道域名不能为空' }, { status: 400 });
        }
        if (!isValidTunnelHostname(cleanTunnelHost)) {
          return Response.json(
            { error: 'Cloudflare 隧道域名格式不正确，必须为有效的公开域名（例如 ssh.example.com）' },
            { status: 400 }
          );
        }
        updates.push('cf_tunnel_host = ?');
        values.push(cleanTunnelHost);
      }
      if (body.cf_access_client_id !== undefined) {
        updates.push('cf_access_client_id = ?');
        values.push(body.cf_access_client_id?.trim() || null);
      }
      if (body.cf_access_client_secret !== undefined) {
        if (
          typeof body.cf_access_client_secret === 'string' &&
          body.cf_access_client_secret.trim().length > 0
        ) {
          const encSecret = await this.encryptCredential(
            body.cf_access_client_secret.trim(),
            body.user_id
          );
          updates.push('cf_access_client_secret = ?');
          values.push(encSecret);
        } else {
          updates.push('cf_access_client_secret = ?');
          values.push(null);
        }
      }
    } else if (body.transport_type === 'direct') {
      updates.push('cf_tunnel_host = ?');
      values.push(null);
      updates.push('cf_access_client_id = ?');
      values.push(null);
      updates.push('cf_access_client_secret = ?');
      values.push(null);
    }

    if (explicitCfTeam !== undefined || clearHiddenCfCaForCredRef) {
      const cleanTeam = explicitCfTeam ?? null;
      if (cleanTeam) {
        const referenced = this.query<{ id: number }>(
          'SELECT id FROM servers WHERE jump_server_id = ? LIMIT 1',
          serverId
        );
        if (referenced.length > 0) {
          return Response.json(
            { error: 'Cloudflare SSH CA 认证的服务器不支持作为跳板机' },
            { status: 400 }
          );
        }
      }
      updates.push('cf_ssh_ca_team = ?');
      values.push(cleanTeam);
    }

    let pool: ReturnType<McpStore['executionPool']> = null;
    if (updates.length > 0) {
      // Credential encryption and region inference may yield; validate again
      // immediately before the write so concurrent updates cannot create a cycle or dangling ref.
      const currentJumpError = this.validateJumpChain(body.user_id, serverId, nextJumpServerId);
      if (currentJumpError) return Response.json({ error: currentJumpError }, { status: 400 });
      if (nextCredentialId !== null) {
        const currentCredError = this.validateCredentialReference(
          body.user_id,
          nextCredentialId,
          nextAuthMethod,
          nextIsCfCa
        );
        if (currentCredError) return Response.json({ error: currentCredError }, { status: 400 });
      }
      updates.push("updated_at = datetime('now')");
      values.push(serverId, body.user_id);
      // SET 片段仅来自本函数硬编码白名单（列名 + '?' 或固定字面量），动态值全部经 values 参数绑定
      const updated = this.one<StoredServerRow>(
        `UPDATE servers SET ${updates.join(', ')} WHERE id = ? AND user_id = ? RETURNING ${sshConnectionColumns.join(', ')}`,
        ...values
      );
      if (!updated) return Response.json({ error: 'Server not found' }, { status: 404 });
      if (sshConnectionColumns.some((column) => updated[column] !== current[column])) {
        this.discardServerTickets(body.user_id, new Set([serverId]));
        pool = this.mcpStore.executionPool(body.user_id);
      }
    }

    if (parsedExpiry !== undefined) {
      this.expiryStore.upsert(body.user_id, 'ssh', String(serverId), parsedExpiry);
      if (updates.length === 0) {
        this.db.exec(
          "UPDATE servers SET updated_at = datetime('now') WHERE id = ? AND user_id = ?",
          serverId,
          body.user_id
        );
      }
      await this.expiryStore.notifyScheduleChanged();
    }

    const row = this.query<ServerRow>(`${this.serverSelect} WHERE s.id = ?`, serverId);
    const savedExpiry = this.expiryStore.getOne(body.user_id, 'ssh', String(serverId));
    if (pool) await this.invalidateMcpPool(pool, serverId);
    return Response.json(formatServerResponse(row[0], savedExpiry));
  }

  private async handleDeleteServer(serverId: number, request: Request): Promise<Response> {
    const body = await request.json<{ user_id: number }>();

    // 验证服务器属于该用户
    const existing = this.query<UserIdRow>('SELECT user_id FROM servers WHERE id = ?', serverId);
    if (existing.length === 0) return Response.json({ error: 'Server not found' }, { status: 404 });
    const ownerUserId = existing[0].user_id;
    if (ownerUserId !== body.user_id) return Response.json({ error: 'Forbidden' }, { status: 403 });

    const references = this.query<ServerNameRow>(
      'SELECT name FROM servers WHERE user_id = ? AND jump_server_id = ? ORDER BY name LIMIT 5',
      body.user_id,
      serverId
    );
    if (references.length > 0) {
      return Response.json(
        {
          error: `该服务器正被 ${references.map((row) => row.name).join('、')} 用作跳板，请先解除引用`,
        },
        { status: 409 }
      );
    }

    const activeShares = Number(
      (this.one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ssh_shares
       WHERE user_id = ? AND server_id = ? AND status IN ('unused', 'claimed', 'active')`,
        body.user_id,
        serverId
      ) ?? { count: 0 }).count
    );
    if (activeShares > 0) {
      return Response.json(
        { error: '该服务器仍有待使用或活动的分享，请先撤销分享' },
        { status: 409 }
      );
    }

    // No await between the ownership/share/jump checks and the commit. Retain route-scoped
    // known_hosts (other entries may use them) and terminal share audit metadata.
    const pool = this.mcpState.storage.transactionSync(() => {
      this.memoryStore.cleanup(serverId, ownerUserId);
      this.expiryStore.delete(ownerUserId, 'ssh', String(serverId));
      this.db.exec('DELETE FROM servers WHERE id = ? AND user_id = ?', serverId, ownerUserId);
      this.mcpStore.pruneMissingServers(ownerUserId);
      return this.mcpStore.executionPool(ownerUserId);
    });
    this.discardServerTickets(ownerUserId, new Set([serverId]));
    await this.expiryStore.notifyScheduleChanged();
    if (pool) await this.invalidateMcpPool(pool, serverId);
    return Response.json({ success: true });
  }

  /**
   * 更新服务器检测到的操作系统标识。
   * 仅由 SSHSession（已认证会话）通过 DO stub 调用，不对外暴露公开路由。
   */
  private async handleUpdateServerOS(serverId: number, request: Request): Promise<Response> {
    const body = await request.json<{ user_id: number; os: string }>();

    // 验证服务器属于该用户
    const existing = this.query<UserIdRow>('SELECT user_id FROM servers WHERE id = ?', serverId);
    if (existing.length === 0) return Response.json({ error: 'Server not found' }, { status: 404 });
    const ownerUserId = existing[0].user_id;
    if (ownerUserId !== body.user_id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!isDetectedOS(body.os)) {
      return Response.json({ error: 'Invalid os' }, { status: 400 });
    }

    this.db.exec('UPDATE servers SET os = ? WHERE id = ?', body.os, serverId);
    return Response.json({ success: true });
  }

  // ==================== 一次性 SSH 分享 ====================

  private handleListShares(serverId: number, userId: number): Response {
    if (!Number.isInteger(userId) || userId <= 0) {
      return Response.json({ error: 'Invalid user_id' }, { status: 400 });
    }
    const server = this.query<UserIdRow>('SELECT user_id FROM servers WHERE id = ?', serverId);
    if (server.length === 0) return Response.json({ error: 'Server not found' }, { status: 404 });
    const ownerUserId = server[0].user_id;
    if (ownerUserId !== userId) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    // 链接过期不等于会话结束：认领通知可能仍在途中，只有 SSHShareDO 可确认终态。
    const rows = this.db
      .exec(
        `SELECT id, server_id, expires_at, max_session_seconds, status,
              claimed_at, active_at, closed_at, created_at,
              audit_purged_at, audit_purge_type
       FROM ssh_shares WHERE user_id = ? AND server_id = ?
       ORDER BY created_at DESC LIMIT 50`,
        userId,
        serverId
      )
      .toArray();
    return Response.json(
      rows.map((row: Record<string, unknown>) => ({
        id: row.id,
        serverId: row.server_id,
        expiresAt: row.expires_at,
        maxSessionSeconds: row.max_session_seconds,
        status: row.status,
        claimedAt: row.claimed_at,
        activeAt: row.active_at,
        closedAt: row.closed_at,
        createdAt: row.created_at,
        auditPurgedAt: row.audit_purged_at ?? null,
        auditPurgeType: row.audit_purge_type ?? null,
      }))
    );
  }

  private async handleCreateShare(serverId: number, request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      share_id: string;
      share_ref: string;
      expires_at: number;
      max_session_seconds: number;
    }>();
    return this.createShareRecord(serverId, body);
  }

  private async createShareRecord(
    serverId: number,
    body: {
      user_id: number;
      share_id: string;
      share_ref: string;
      expires_at: number;
      max_session_seconds: number;
    }
  ): Promise<Response> {
    if (!Number.isInteger(body.user_id) || !body.share_id || !body.share_ref) {
      return Response.json({ error: 'Invalid share request' }, { status: 400 });
    }
    const now = Date.now();
    if (
      !Number.isFinite(body.expires_at) ||
      body.expires_at < now + 60_000 ||
      body.expires_at > now + 60 * 60_000
    ) {
      return Response.json({ error: '分享链接有效期必须在 1-60 分钟之间' }, { status: 400 });
    }
    if (
      !Number.isInteger(body.max_session_seconds) ||
      body.max_session_seconds < 300 ||
      body.max_session_seconds > 7200
    ) {
      return Response.json({ error: '分享会话时长必须在 5-120 分钟之间' }, { status: 400 });
    }
    const validation = this.validateShareableServer(serverId, body.user_id);
    if (validation instanceof Response) return validation;
    const activeCount = Number(
      (this.one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ssh_shares
       WHERE user_id = ? AND status IN ('unused', 'claimed', 'active') AND expires_at > ?`,
        body.user_id,
        now
      ) ?? { count: 0 }).count
    );
    if (activeCount >= 10) {
      return Response.json(
        { error: '待使用或活动分享数量已达上限，请先撤销旧分享' },
        { status: 429 }
      );
    }
    this.db.exec(
      `INSERT INTO ssh_shares (
        id, user_id, server_id, share_ref, expires_at,
        max_session_seconds, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'unused', ?)`,
      body.share_id,
      body.user_id,
      serverId,
      body.share_ref,
      body.expires_at,
      body.max_session_seconds,
      now
    );
    return Response.json(
      {
        id: body.share_id,
        shareRef: body.share_ref,
        serverName: validation.serverName,
        expiresAt: body.expires_at,
        maxSessionSeconds: body.max_session_seconds,
      },
      { status: 201 }
    );
  }

  private validateShareableServer(
    serverId: number,
    userId: number
  ): { serverName: string } | Response {
    const seen = new Set<number>();
    const reversed: StoredServerRow[] = [];
    let currentId: number | null = serverId;
    while (currentId !== null) {
      if (seen.has(currentId)) {
        return Response.json({ error: '跳板服务器关系存在循环' }, { status: 400 });
      }
      seen.add(currentId);
      const rows: StoredServerRow[] = this.query<StoredServerRow>('SELECT * FROM servers WHERE id = ?', currentId);
      if (rows.length === 0) return Response.json({ error: 'Server not found' }, { status: 404 });
      const row = rows[0];
      if (row.user_id !== userId) return Response.json({ error: 'Forbidden' }, { status: 403 });
      reversed.push(row);
      if (reversed.length > MAX_JUMP_HOSTS + 1) {
        return Response.json({ error: `最多允许 ${MAX_JUMP_HOSTS} 级 SSH 跳转` }, { status: 400 });
      }
      currentId = row.jump_server_id ?? null;
    }

    const chain = reversed.reverse();
    const pathSegments: string[] = [];
    for (let index = 0; index < chain.length; index++) {
      const server = chain[index];
      if (index < chain.length - 1 && server.cf_ssh_ca_team) {
        return Response.json(
          { error: 'Cloudflare SSH CA 认证的服务器不支持作为跳板机' },
          { status: 400 }
        );
      }
      const identity = index === 0 ? server.host : `jump:${pathSegments.join('>')}|${server.host}`;
      pathSegments.push(`${server.id}@${server.host}:${server.port}`);
      const known = this.db
        .exec(
          'SELECT fingerprint FROM known_hosts WHERE user_id = ? AND host = ? AND port = ?',
          userId,
          identity,
          server.port
        )
        .toArray();
      if (known.length === 0) {
        return Response.json(
          {
            error: '创建分享前，请先通过普通连接验证目标服务器及全部跳板节点的主机指纹',
          },
          { status: 409 }
        );
      }
    }
    const target = chain[chain.length - 1];
    if (target.cf_ssh_ca_team) {
      return Response.json(
        {
          error: 'Cloudflare SSH CA 认证的服务器不支持创建一次性分享（临时凭据由登录设备动态持有）',
        },
        { status: 400 }
      );
    }
    return { serverName: target.name };
  }

  private handleGetShare(shareId: string, userId: number): Response {
    if (!Number.isInteger(userId) || userId <= 0) {
      return Response.json({ error: 'Invalid user_id' }, { status: 400 });
    }
    const rows = this.db
      .exec(
        `SELECT id, user_id, server_id, share_ref, expires_at, max_session_seconds,
              status, claimed_at, active_at, closed_at, created_at
       FROM ssh_shares WHERE id = ?`,
        shareId
      )
      .toArray();
    if (rows.length === 0) return Response.json({ error: 'Share not found' }, { status: 404 });
    const row = rows[0] as Record<string, unknown>;
    if (Number(row.user_id) !== userId)
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    return Response.json({
      id: row.id,
      serverId: row.server_id,
      shareRef: row.share_ref,
      expiresAt: row.expires_at,
      maxSessionSeconds: row.max_session_seconds,
      status: row.status,
      claimedAt: row.claimed_at,
      activeAt: row.active_at,
      closedAt: row.closed_at,
      createdAt: row.created_at,
    });
  }

  private async handleUpdateShareStatus(shareId: string, request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      status: string;
      claimed_at?: number;
      active_at?: number;
      closed_at?: number;
    }>();
    const allowed = new Set(['unused', 'claimed', 'active', 'closed', 'revoked', 'expired']);
    if (!Number.isInteger(body.user_id) || !allowed.has(body.status)) {
      return Response.json({ error: 'Invalid share status update' }, { status: 400 });
    }
    const rows = this.query<UserIdRow>('SELECT user_id FROM ssh_shares WHERE id = ?', shareId);
    if (rows.length === 0) return Response.json({ error: 'Share not found' }, { status: 404 });
    const ownerUserId = rows[0].user_id;
    if (ownerUserId !== body.user_id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    this.db.exec(
      `UPDATE ssh_shares SET status = ?,
       claimed_at = COALESCE(claimed_at, ?),
       active_at = COALESCE(active_at, ?),
       closed_at = COALESCE(closed_at, ?)
       WHERE id = ? AND (
         status = 'unused' OR
         (status = 'claimed' AND ? IN ('active', 'closed', 'revoked', 'expired')) OR
         (status = 'active' AND ? IN ('closed', 'revoked', 'expired'))
       )`,
      body.status,
      body.claimed_at ?? null,
      body.active_at ?? null,
      body.closed_at ?? null,
      shareId,
      body.status,
      body.status
    );
    return Response.json({ success: true });
  }

  /** SSHShareDO 清理审计后同步留痕：记录清理时间与方式，供管理端集中展示。 */
  private async handleShareAuditPurged(shareId: string, request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      purged_at: number;
      purge_type: string;
    }>();
    if (
      !Number.isInteger(body.user_id) ||
      !Number.isFinite(body.purged_at) ||
      (body.purge_type !== 'manual' && body.purge_type !== 'auto')
    ) {
      return Response.json({ error: 'Invalid audit purge update' }, { status: 400 });
    }
    const rows = this.query<UserIdRow>('SELECT user_id FROM ssh_shares WHERE id = ?', shareId);
    if (rows.length === 0) return Response.json({ error: 'Share not found' }, { status: 404 });
    const ownerUserId = rows[0].user_id;
    if (ownerUserId !== body.user_id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    this.db.exec(
      'UPDATE ssh_shares SET audit_purged_at = ?, audit_purge_type = ? WHERE id = ?',
      body.purged_at,
      body.purge_type,
      shareId
    );
    return Response.json({ success: true });
  }

  private async handleShareConnectionConfig(serverId: number, request: Request): Promise<Response> {
    if (this.one('SELECT value FROM system_config WHERE key=?', ADMIN_BINDING_KEY)) {
      return new Response(null, { status: 403 }); // Standalone administrator data is retired.
    }
    const body = await request.json<{
      user_id: number;
      share_id: string;
      share_ref: string;
      session_expires_at: number;
    }>();
    if (!body.share_id || !body.share_ref || !Number.isFinite(body.session_expires_at)) {
      return Response.json({ error: 'Invalid share session policy' }, { status: 400 });
    }
    const metadata = this.query<ShareMetaRow>(
      `SELECT user_id, server_id, share_ref, status FROM ssh_shares WHERE id = ?`,
      body.share_id
    );
    if (metadata.length === 0) return Response.json({ error: 'Share not found' }, { status: 404 });
    const row = metadata[0];
    if (
      row.user_id !== body.user_id ||
      row.server_id !== serverId ||
      row.share_ref !== body.share_ref
    ) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (row.status !== 'claimed' && row.status !== 'active') {
      return Response.json({ error: 'Share is no longer active' }, { status: 409 });
    }

    const configResponse = await this.handleConnectServer(serverId, { user_id: body.user_id }, 'share');
    if (!configResponse.ok) return configResponse;
    const config = await configResponse.json<SSHConnectionConfig>();
    if (
      !config.expectedFingerprint ||
      (config.jumpHosts || []).some((hop) => !hop.expectedFingerprint)
    ) {
      return Response.json(
        {
          error: '分享会话要求目标服务器及全部跳板节点已有可信主机指纹',
        },
        { status: 409 }
      );
    }
    config.sessionPolicy = {
      source: 'share',
      shareId: body.share_id,
      shareRef: body.share_ref,
      allowAgent: false,
      allowSftp: true,
      allowMetadataMutation: false,
      allowHostKeyMutation: false,
      allowReconnect: false,
      sessionExpiresAt: body.session_expires_at,
    };
    return Response.json(config);
  }

  // ==================== 用户自定义主题 ====================

  private handleGetTheme(userId: number): Response {
    const rows = this.query<ThemeRow>('SELECT theme_data FROM user_themes WHERE user_id = ?', userId);

    if (rows.length === 0) {
      return Response.json({ theme: null, themes: [], activeId: null });
    }

    try {
      const parsed = JSON.parse(rows[0].theme_data);
      const normalized = normalizeUserThemePayload(parsed);
      if (!normalized) {
        return Response.json({ theme: null, themes: [], activeId: null });
      }
      const activeTheme =
        normalized.themes.find((t) => t.id === normalized.activeId) ?? normalized.themes[0] ?? null;
      return Response.json({
        theme: activeTheme ? activeTheme.data : null,
        themes: normalized.themes,
        activeId: normalized.activeId,
      });
    } catch {
      return Response.json({ theme: null, themes: [], activeId: null });
    }
  }

  private async handlePutTheme(request: Request): Promise<Response> {
    const { user_id, theme_data } = await request.json<{ user_id: number; theme_data: string }>();

    this.db.exec(
      `INSERT INTO user_themes (user_id, theme_data, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET theme_data = excluded.theme_data, updated_at = excluded.updated_at`,
      user_id,
      theme_data
    );

    return Response.json({ success: true });
  }

  /**
   * 删除用户云端自定义主题。
   * 支持传 themeId 删除单个主题；缺省时清空整槽。
   * 幂等：无行时同样返回成功，DELETE 语义不区分是否存在。
   */
  private handleDeleteTheme(userId: number, themeId?: string | null): Response {
    if (themeId) {
      const rows = this.query<ThemeRow>('SELECT theme_data FROM user_themes WHERE user_id = ?', userId);
      if (rows.length > 0) {
        try {
          const parsed = JSON.parse(rows[0].theme_data);
          const normalized = normalizeUserThemePayload(parsed);
          if (normalized) {
            const remaining = normalized.themes.filter((t) => t.id !== themeId);
            if (remaining.length === 0) {
              this.db.exec('DELETE FROM user_themes WHERE user_id = ?', userId);
              return Response.json({ success: true });
            }
            const activeId =
              normalized.activeId === themeId
                ? (remaining.length > 0 ? remaining[0].id : null)
                : normalized.activeId;
            const updatedPayload = { themes: remaining, activeId };
            this.db.exec(
              `UPDATE user_themes SET theme_data = ?, updated_at = datetime('now') WHERE user_id = ?`,
              JSON.stringify(updatedPayload),
              userId
            );
          }
        } catch {
          // ignore
        }
      }
      return Response.json({ success: true });
    }

    this.db.exec('DELETE FROM user_themes WHERE user_id = ?', userId);
    return Response.json({ success: true });
  }

  // ==================== 移动端快捷键配置 ====================

  private handleGetMobileShortcuts(userId: number): Response {
    type ShortcutRow = { shortcuts_data: string };
    const rows = this.query<ShortcutRow>(
      'SELECT shortcuts_data FROM user_mobile_shortcuts WHERE user_id = ?',
      userId
    );
    if (rows.length === 0) {
      return Response.json({ shortcuts: null });
    }
    try {
      const parsed = JSON.parse(rows[0].shortcuts_data);
      const normalized = normalizeMobileShortcutsPayload(parsed);
      if (!normalized) {
        return Response.json({ shortcuts: null });
      }
      return Response.json(normalized);
    } catch {
      return Response.json({ shortcuts: null });
    }
  }

  private async handlePutMobileShortcuts(request: Request): Promise<Response> {
    const { user_id, shortcuts_data } = await request.json<{
      user_id: number;
      shortcuts_data: string;
    }>();

    this.db.exec(
      `INSERT INTO user_mobile_shortcuts (user_id, shortcuts_data, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET shortcuts_data = excluded.shortcuts_data, updated_at = excluded.updated_at`,
      user_id,
      shortcuts_data
    );

    return Response.json({ success: true });
  }

  private handleDeleteMobileShortcuts(userId: number): Response {
    this.db.exec('DELETE FROM user_mobile_shortcuts WHERE user_id = ?', userId);
    return Response.json({ success: true });
  }

  // ==================== One-time-token 连接 ====================

  private async handleConnectServer(serverId: number, body: ServerConnectInput, purpose: 'terminal' | 'share' | 'mcp' | 'route' = 'terminal'): Promise<Response> {
    // Resolve the saved relation into one bounded, immutable outer-to-target chain.
    const reversed: StoredServerRow[] = [];
    const seen = new Set<number>();
    let currentId: number | null = serverId;
    while (currentId !== null) {
      if (seen.has(currentId)) {
        return Response.json({ error: '跳板服务器关系存在循环' }, { status: 400 });
      }
      seen.add(currentId);
      const rows: StoredServerRow[] = this.query<StoredServerRow>(
        `SELECT s.*,
                c.credential AS resolved_credential,
                c.kind AS resolved_credential_kind,
                c.updated_version AS resolved_credential_version
         FROM servers s
         LEFT JOIN credentials c ON c.id = s.credential_id AND c.user_id = s.user_id
         WHERE s.id = ?`,
        currentId
      );
      if (rows.length === 0) return Response.json({ error: 'Server not found' }, { status: 404 });
      const row = rows[0];
      const rowCredId = row.credential_id ?? null;
      if (row.user_id !== body.user_id)
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      if (rowCredId !== null && (!row.resolved_credential || !row.resolved_credential_kind)) {
        return Response.json(
          { error: '服务器引用的凭据不存在，请重新配置认证凭据' },
          { status: 409 }
        );
      }
      reversed.push({ ...row, credential_id: rowCredId });
      if (reversed.length > MAX_JUMP_HOSTS + 1) {
        return Response.json({ error: `最多允许 ${MAX_JUMP_HOSTS} 级 SSH 跳转` }, { status: 400 });
      }
      currentId = row.jump_server_id ?? null;
    }

    const chain = reversed.reverse();
    const target = chain[chain.length - 1];
    if (purpose === 'route' && (chain.length !== 1 || target.cf_ssh_ca_team || target.transport_type === 'cf_tunnel')) {
      return new Response(null, { status: 403 });
    }
    if (purpose === 'mcp' && chain.some(server => server.cf_ssh_ca_team)) {
      return Response.json({ error: 'interactive_auth_required' }, { status: 409 });
    }
    const pathSegments: string[] = [];
    const decryptedLibraryCache = new Map<number, Promise<string>>();
    const decryptServerSecret = (server: StoredServerRow): Promise<string> => {
      const effectiveMethod =
        server.credential_id !== null ? server.resolved_credential_kind! : server.auth_method;
      if (effectiveMethod === 'none') return Promise.resolve('');
      if (server.credential_id !== null) {
        const cached = decryptedLibraryCache.get(server.credential_id);
        if (cached) return cached;
        const decrypted = this.decryptCredential(server.resolved_credential!, body.user_id);
        decryptedLibraryCache.set(server.credential_id, decrypted);
        return decrypted;
      }
      if (!server.credential) return Promise.resolve('');
      return this.decryptCredential(server.credential, body.user_id);
    };
    const resolved = await Promise.all(
      chain.map(async (server, index) => {
        const identity =
          index === 0 ? server.host : `jump:${pathSegments.join('>')}|${server.host}`;
        pathSegments.push(`${server.id}@${server.host}:${server.port}`);
        const effectiveAuthMethod =
          server.credential_id !== null ? server.resolved_credential_kind! : server.auth_method;
        const credential = await decryptServerSecret(server);
        return { server, effectiveAuthMethod, identity, credential };
      })
    );

    const outermost = chain[0];
    const locationHint = outermost.region || outermost.inferred_hint || undefined;

    const userRows = this.db
      .exec('SELECT github_id FROM users WHERE id = ?', body.user_id)
      .toArray();
    if (userRows.length === 0) return Response.json({ error: 'User not found' }, { status: 404 });
    const github_id = (userRows[0] as any).github_id;

    // Derive Access routing from the stored owner, including share redemption without a browser routeKey.
    let tokenPrefix = String(github_id);
    if (github_id === CF_ACCESS_USER_GITHUB_ID) {
      const owner = this.one<{ username: string }>('SELECT username FROM users WHERE id = ?', body.user_id);
      if (!owner?.username || !owner.username.includes('@')) {
        return Response.json({ error: 'Invalid access user identity' }, { status: 403 });
      }
      tokenPrefix = await getAccessUserRouteKey(owner.username);
      if (body.routeKey !== undefined && body.routeKey !== tokenPrefix) {
        return Response.json({ error: 'Access route does not match the owner' }, { status: 403 });
      }
    }

    // 生成 one-time-token
    if (body.adminSessionDigest !== undefined && !/^[0-9a-f]{64}$/.test(body.adminSessionDigest)) {
      return Response.json({ error: 'Invalid administrator connection scope' }, { status: 400 });
    }
    const scope = body.adminSessionDigest ? `ag1.${body.adminSessionDigest}.` : '';
    const token = `${tokenPrefix}:${scope}${crypto.randomUUID()}`;
    const jumpHosts: SSHJumpHostConfig[] = resolved.slice(0, -1).map((node) => {
      const isPubkey = node.effectiveAuthMethod === 'publickey';
      const keyCert = isPubkey ? extractPrivateKeyAndCertificate(node.credential) : undefined;
      let hopAuthMethod: 'password' | 'publickey' | 'none' = 'password';
      if (node.effectiveAuthMethod === 'none') hopAuthMethod = 'none';
      else if (isPubkey) hopAuthMethod = 'publickey';
      return {
        serverId: node.server.id,
        name: node.server.name,
        host: node.server.host,
        port: node.server.port,
        username: node.server.username,
        password: node.effectiveAuthMethod === 'password' ? node.credential : '',
        authMethod: hopAuthMethod,
        privateKey: keyCert ? keyCert.privateKey : '',
        certificate: keyCert?.certificate,
        knownHostIdentity: node.identity,
      };
    });
    const targetNode = resolved[resolved.length - 1];
    const isTunnel = target.transport_type === 'cf_tunnel';
    let cfAccessClientSecret: string | undefined;
    if (isTunnel && target.cf_access_client_secret) {
      cfAccessClientSecret = await this.decryptCredential(
        target.cf_access_client_secret,
        body.user_id
      );
    }
    const targetKeyCert =
      targetNode.effectiveAuthMethod === 'publickey'
        ? extractPrivateKeyAndCertificate(
            target.cf_ssh_ca_team && body.ephemeralCredential && body.ephemeralCredential.trim().length > 0
              ? body.ephemeralCredential
              : targetNode.credential
          )
        : undefined;
    let targetAuthMethod: 'password' | 'publickey' | 'none' = 'password';
    if (targetNode.effectiveAuthMethod === 'none') targetAuthMethod = 'none';
    else if (targetNode.effectiveAuthMethod === 'publickey') targetAuthMethod = 'publickey';

    const config: SSHConnectionConfig = {
      host: target.host,
      port: target.port,
      username: target.username,
      password: targetNode.effectiveAuthMethod === 'password' ? targetNode.credential : '',
      authMethod: targetAuthMethod,
      privateKey: targetKeyCert ? targetKeyCert.privateKey : '',
      certificate: targetKeyCert?.certificate,
      knownHostIdentity: targetNode.identity,
      userId: String(body.user_id),
      githubId: String(github_id),
      userDbRouteKey: tokenPrefix,
      serverId: target.id,
      os: target.os,
      locationHint,
      jumpHosts,
      transportType: isTunnel ? 'cf_tunnel' : 'direct',
      cfTunnelHost: isTunnel ? (target.cf_tunnel_host || target.host) : undefined,
      cfAccessClientId: isTunnel ? (target.cf_access_client_id || undefined) : undefined,
      cfAccessClientSecret: isTunnel ? cfAccessClientSecret : undefined,
    };

    // Decryption and Access routing yielded above. A deletion or credential rotation during either
    // must not issue stale credentials/a browser ticket after invalidation already ran.
    for (const node of chain) {
      const liveServer = this.one<StoredServerRow>(
        `SELECT user_id, ${sshConnectionColumns.join(', ')} FROM servers WHERE id = ?`,
        node.id
      );
      if (liveServer?.user_id !== body.user_id) {
        return Response.json({ error: 'Server not found' }, { status: 404 });
      }
      if (sshConnectionColumns.some((column) => (liveServer[column] ?? null) !== (node[column] ?? null))) {
        return Response.json({ error: '连接配置已更新，请重新连接' }, { status: 409 });
      }
      if (node.credential_id !== null) {
        const liveCred = this.one<{ updated_version: number }>(
          'SELECT updated_version FROM credentials WHERE id = ? AND user_id = ?',
          node.credential_id,
          body.user_id
        );
        if (!liveCred || liveCred.updated_version !== node.resolved_credential_version) {
          return Response.json({ error: '凭据已更新，请重新连接' }, { status: 409 });
        }
      }
    }
    const nodes = [...jumpHosts, config];
    for (const node of nodes) {
      const pin = this.getKnownHost(body.user_id, node.knownHostIdentity || node.host, node.port);
      node.expectedFingerprint = pin?.fingerprint;
      node.expectedHostKeyType = normalizeHostKeyType(pin?.key_type);
    }
    if (purpose !== 'terminal') {
      if (purpose === 'mcp' && nodes.some(node => !node.expectedFingerprint)) {
        return Response.json({ error: 'host_verification_required' }, { status: 409 });
      }
      return Response.json(config);
    }

    const retry = body.legacyRsaRetry;
    if (retry) {
      const node = nodes.find(node => node.knownHostIdentity === retry.host && node.port === retry.port);
      if (!node || node.expectedFingerprint !== retry.fingerprint || node.expectedHostKeyType) {
        return Response.json({ error: 'Known host record changed' }, { status: 409 });
      }
      node.verifyLegacyRsa = true;
    }

    // 防止 token 数量无限增长
    if (this.connectTokens.size >= UserDBDO.MAX_CONNECT_TOKENS) {
      this.cleanExpiredTokens();
      if (this.connectTokens.size >= UserDBDO.MAX_CONNECT_TOKENS) {
        return Response.json({ error: 'Too many pending connections' }, { status: 429 });
      }
    }

    this.db.exec('UPDATE servers SET last_connected_at = ? WHERE id = ?', Date.now(), serverId);
    // 存入内存，60 秒过期
    this.connectTokens.set(token, {
      config,
      expiresAt: Date.now() + 60_000,
    });

    return Response.json({ token, verifyLegacyRsa: retry ? true : undefined });
  }

  private async invalidateMcpPool(pool: { routeKey: string; id: string }, serverId?: number): Promise<void> {
    const execution = this.env.MCP_EXECUTION;
    if (!execution) return;
    const path = serverId === undefined ? '/invalidate' : `/invalidate/${serverId}`;
    try {
      await execution.get(execution.idFromName(executionName(pool))).fetch(
        new Request(`https://internal${path}`, { method: 'POST', signal: AbortSignal.timeout(4000) })
      );
    } catch { /* Already committed; subsequent calls recheck the DB. Idle pools expire. */ }
  }

  private async handleMcp(request: Request): Promise<Response> {
    const body = await request.json<{ action: string; userId: number; routeKey: string; modeTag: string;
      token: string; expectedId: string; input: unknown; serverId: number; activity: McpActivity }>();
    const store = this.mcpStore;
    if (['settings', 'create', 'update', 'credentials', 'rotate'].includes(body.action)) {
      try {
        if (body.action === 'settings') return Response.json(store.get(body.userId, body.routeKey, body.modeTag));
        if (body.action === 'credentials') return Response.json(await store.credentials(body.userId, body.routeKey, body.modeTag));
        if (body.action === 'rotate') {
          const { id, previousId } = await store.rotate(body.userId, body.routeKey, body.modeTag, body.expectedId);
          // Never look up the current generation for cleanup: it may already be in use.
          this.mcpState.waitUntil(this.invalidateMcpPool({ routeKey: body.routeKey, id: previousId }));
          return Response.json({ id });
        }
        return Response.json(await store[body.action === 'create' ? 'create' : 'update'](body.userId, body.routeKey, body.modeTag, body.input));
      } catch (error) {
        if (error instanceof McpConfigError)
          return Response.json({ error: error.code }, { status: error.code === 'mcp_config_changed' ? 409 : 404 });
        return body.action === 'rotate'
          ? Response.json({ error: 'mcp_rotation_failed' }, { status: 500 })
          : Response.json({ error: 'invalid_mcp_configuration' }, { status: 400 });
      }
    }
    if (body.action === 'activity') return Response.json(store.activity(body.userId));
    if (body.action === 'owns_server') {
      const owned = this.one('SELECT id FROM servers WHERE id = ? AND user_id = ?', body.serverId, body.userId);
      return new Response(null, { status: owned ? 204 : 404 });
    }
    // This internal route is reachable only via a DO binding, never a public URL.
    if (body.action === 'record') {
      store.record(body.userId, body.activity);
      await this.scheduleMcpAlarm();
      return Response.json({ success: true });
    }
    const principal = await store.verify(body.token, body.modeTag);
    if (!principal) return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (body.action === 'authorize' && !store.consumeRequest(principal.id)) {
      return Response.json({ error: 'rate_limited' }, { status: 429 });
    }
    if (body.action === 'verify' || body.action === 'authorize') return Response.json(principal);
    if (body.action === 'servers') {
      // Read current grants and live, same-owner servers together; never list a grant snapshot.
      const rows = this.query<Pick<ServerRow, 'id' | 'name' | 'tags' | 'os' | 'cf_ssh_ca_team'>>(
        `SELECT s.id, s.name, s.tags, s.os, s.cf_ssh_ca_team FROM mcp_configs c
         JOIN json_each(c.grants) g JOIN servers s ON s.id = json_extract(g.value, '$.serverId') AND s.user_id = c.user_id
         WHERE c.user_id = ? AND c.id = ? AND c.mode_tag = ? AND c.route_key = ?
         ORDER BY (s.last_connected_at IS NULL) ASC, s.last_connected_at DESC, s.updated_at DESC`,
        principal.userId, principal.id, principal.modeTag, principal.routeKey
      );
      return Response.json(rows.map(({ id, name, tags, os, cf_ssh_ca_team }) =>
        ({ id, name, tags: parseStoredServerTags(tags), os, unattended: !cf_ssh_ca_team })));
    }
    if (body.action === 'config' && principal.serverIds.includes(body.serverId)) {
      return this.handleConnectServer(body.serverId, { user_id: principal.userId, routeKey: principal.routeKey }, 'mcp');
    }
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }

  private async handleConsumeToken(request: Request): Promise<Response> {
    const { token } = await request.json<{ token: string }>();

    const entry = this.connectTokens.get(token);
    if (!entry) return Response.json({ error: 'Invalid or expired token' }, { status: 404 });

    // 立即删除（一次性）
    this.connectTokens.delete(token);

    if (Date.now() > entry.expiresAt) {
      return Response.json({ error: 'Token expired' }, { status: 410 });
    }

    return Response.json(entry.config);
  }

  private discardServerTickets(userId: number, serverIds: ReadonlySet<number>): void {
    for (const [token, { config }] of this.connectTokens) {
      if (config.userId === String(userId) &&
          ((config.serverId !== undefined && serverIds.has(config.serverId)) ||
            config.jumpHosts?.some((hop) => serverIds.has(hop.serverId)))) {
        this.connectTokens.delete(token);
      }
    }
  }

  private cleanExpiredTokens(): void {
    const now = Date.now();
    for (const [key, value] of this.connectTokens) {
      if (now > value.expiresAt) {
        this.connectTokens.delete(key);
      }
    }
  }

  // ==================== 凭据加密 ====================

  /**
   * AES-256-GCM 加密凭据
   * 密钥派生：PBKDF2(自动密钥, salt="cloudssh:userdb:" + user_id)
   * 存储格式：base64(iv + ciphertext + tag)
   */
  private async encryptCredential(plaintext: string, userId: number): Promise<string> {
    const key = await this.deriveEncryptionKey(userId);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plaintext);

    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded)
    );

    // iv (12) + ciphertext+tag
    const combined = new Uint8Array(iv.length + ciphertext.length);
    combined.set(iv, 0);
    combined.set(ciphertext, iv.length);

    let binary = '';
    for (let offset = 0; offset < combined.length; offset += 0x8000) {
      binary += String.fromCharCode(...combined.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  private async decryptCredential(stored: string, userId: number): Promise<string> {
    const key = await this.deriveEncryptionKey(userId);
    const raw = Uint8Array.from(atob(stored), (c) => c.charCodeAt(0));
    const iv = raw.slice(0, 12);
    const ciphertext = raw.slice(12);

    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new TextDecoder().decode(decrypted);
  }

  private encryptionSecret: string | null = null;

  private async deriveEncryptionKey(userId: number): Promise<CryptoKey> {
    const cached = this.derivedKeyCache.get(userId);
    if (cached) return cached;

    if (!this.encryptionSecret) {
      const rows = this.db
        .exec("SELECT value FROM system_config WHERE key = 'encryption_secret'")
        .toArray();
      if (rows.length > 0) {
        this.encryptionSecret = rows[0].value as string;
      } else {
        // 兼容旧版：检查 session_secret 并迁移到 encryption_secret
        const oldRows = this.db
          .exec("SELECT value FROM system_config WHERE key = 'session_secret'")
          .toArray();
        if (oldRows.length > 0) {
          this.encryptionSecret = oldRows[0].value as string;
          this.db.exec(
            "INSERT INTO system_config (key, value) VALUES ('encryption_secret', ?)",
            this.encryptionSecret
          );
        } else {
          const bytes = new Uint8Array(32);
          crypto.getRandomValues(bytes);
          this.encryptionSecret = Array.from(bytes)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          this.db.exec(
            "INSERT INTO system_config (key, value) VALUES ('encryption_secret', ?)",
            this.encryptionSecret
          );
        }
      }
    }

    const salt = new TextEncoder().encode(`cloudssh:userdb:${userId}`);
    const keyMaterial = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(this.encryptionSecret),
      'PBKDF2',
      false,
      ['deriveKey']
    );

    const derivation = keyMaterial.then((material) => crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    ));
    this.derivedKeyCache.set(userId, derivation);
    try {
      return await derivation;
    } catch (error) {
      if (this.derivedKeyCache.get(userId) === derivation) this.derivedKeyCache.delete(userId);
      throw error;
    }
  }

  // ==================== known_hosts 管理 ====================

  private getKnownHost(userId: number, host: string, port: number): KnownHostRow | null {
    return this.one<KnownHostRow>(
      'SELECT fingerprint, key_type FROM known_hosts WHERE user_id = ? AND host = ? AND port = ?',
      userId,
      host,
      port
    );
  }

  private handleGetKnownHosts(userId: number, host: string | null, port: string | null): Response {
    if (host && port) {
      const pin = this.getKnownHost(userId, host, parseInt(port, 10));
      return Response.json({
        fingerprint: pin?.fingerprint ?? null,
        keyType: normalizeHostKeyType(pin?.key_type) ?? null,
      });
    }

    const rows = this.db
      .exec(
        'SELECT id, host, port, fingerprint, key_type, created_at, updated_at FROM known_hosts WHERE user_id = ? ORDER BY updated_at DESC',
        userId
      )
      .toArray();
    return Response.json(rows);
  }

  private async handleUpsertKnownHost(request: Request): Promise<Response> {
    const { user_id, host, port, fingerprint, keyType, previousFingerprint } = await request.json<{
      user_id: number;
      host: string;
      port: number;
      fingerprint: string;
      keyType?: string;
      previousFingerprint?: string | null;
    }>();
    const conditional = request.method === 'PUT';
    const type = normalizeHostKeyType(keyType);
    if (typeof host !== 'string' || !host || host.length > MAX_KNOWN_HOST_IDENTITY_LENGTH ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !isHostKeyFingerprint(fingerprint) ||
        (keyType !== undefined && !type) ||
        (conditional && (!type || (previousFingerprint !== null && !isHostKeyFingerprint(previousFingerprint))))) {
      return Response.json({ error: 'Invalid known host record' }, { status: 400 });
    }

    // No await between checking the pin and writing it. A legacy backfill cannot replace it.
    const stored = this.getKnownHost(user_id, host, port);
    if (conditional && (stored?.fingerprint ?? null) !== previousFingerprint) {
      return Response.json({ error: 'Known host record changed' }, { status: 409 });
    }
    const existingType = stored?.fingerprint === fingerprint ? normalizeHostKeyType(stored.key_type) : undefined;
    this.db.exec(
      `INSERT INTO known_hosts (user_id, host, port, fingerprint, key_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(user_id, host, port) DO UPDATE SET fingerprint = excluded.fingerprint,
         key_type = excluded.key_type, updated_at = datetime('now')`,
      user_id,
      host,
      port,
      fingerprint,
      existingType ?? type ?? null
    );

    return Response.json({ success: true });
  }

  private async handleDeleteKnownHost(request: Request): Promise<Response> {
    const { user_id, host, port } = await request.json<{
      user_id: number;
      host: string;
      port: number;
    }>();

    this.db.exec(
      'DELETE FROM known_hosts WHERE user_id = ? AND host = ? AND port = ?',
      user_id,
      host,
      port
    );

    return Response.json({ success: true });
  }

  // ==================== 凭据库管理 ====================

  private runTransaction<T>(callback: () => T): T {
    const storage = this.mcpState.storage as { transactionSync?: <R>(fn: () => R) => R };
    return typeof storage.transactionSync === 'function'
      ? storage.transactionSync(callback)
      : callback();
  }

  private getCredentialServerMap(userId: number): Map<number, CredentialServerRef[]> {
    const refs = this.query<CredentialRefRow>(
      `SELECT id, name, credential_id FROM servers
       WHERE user_id = ? AND credential_id IS NOT NULL
       ORDER BY name COLLATE NOCASE, id ASC`,
      userId
    );
    const map = new Map<number, CredentialServerRef[]>();
    for (const ref of refs) {
      let list = map.get(ref.credential_id);
      if (!list) {
        list = [];
        map.set(ref.credential_id, list);
      }
      list.push({ id: ref.id, name: ref.name });
    }
    return map;
  }

  private handleGetCredentials(userId: number): Response {
    const rows = this.query<CredentialRow>(
      `SELECT id, user_id, name, kind, key_type, key_fingerprint, has_certificate,
              updated_version, created_at, updated_at
       FROM credentials
       WHERE user_id = ?
       ORDER BY updated_at DESC, id DESC`,
      userId
    );
    const serverMap = this.getCredentialServerMap(userId);
    const result = rows.map((row) => formatCredentialResponse(row, serverMap.get(row.id) ?? []));
    return Response.json(result, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }

  private async handleCreateCredential(request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      name?: unknown;
      kind?: unknown;
      credential?: unknown;
    }>();
    const normalized = normalizeCredentialCreateInput(body);
    if (!normalized.ok) {
      return Response.json(
        { error: CREDENTIAL_VALIDATION_MESSAGES[normalized.error], code: normalized.error },
        { status: 400 }
      );
    }

    const currentCount = Number(
      (
        this.one<{ count: number }>(
          'SELECT COUNT(*) AS count FROM credentials WHERE user_id = ?',
          body.user_id
        ) ?? { count: 0 }
      ).count
    );
    if (currentCount >= CREDENTIAL_MAX_COUNT) {
      return Response.json(
        { error: `凭据数量已达上限（最多 ${CREDENTIAL_MAX_COUNT} 条）`, code: 'limitReached' },
        { status: 400 }
      );
    }

    let keyType: string | null = null;
    let keyFingerprint: string | null = null;
    let hasCertificate = 0;
    if (normalized.value.kind === 'publickey') {
      try {
        const meta = await SSHAuth.inspectPrivateKey(normalized.value.credential);
        keyType = meta.keyType;
        keyFingerprint = meta.fingerprint;
        hasCertificate = meta.hasCertificate ? 1 : 0;
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : '私钥格式无效', code: 'invalidKey' },
          { status: 400 }
        );
      }
    }

    const encrypted = await this.encryptCredential(normalized.value.credential, body.user_id);

    const created = this.runTransaction(() => {
      const count = Number(
        (
          this.one<{ count: number }>(
            'SELECT COUNT(*) AS count FROM credentials WHERE user_id = ?',
            body.user_id
          ) ?? { count: 0 }
        ).count
      );
      if (count >= CREDENTIAL_MAX_COUNT) return null;
      this.db.exec(
        `INSERT INTO credentials (
          user_id, name, kind, credential, key_type, key_fingerprint, has_certificate,
          updated_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))`,
        body.user_id,
        normalized.value.name,
        normalized.value.kind,
        encrypted,
        keyType,
        keyFingerprint,
        hasCertificate
      );
      return this.one<CredentialRow>(
        `SELECT id, user_id, name, kind, key_type, key_fingerprint, has_certificate,
                updated_version, created_at, updated_at
         FROM credentials WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
        body.user_id
      );
    });

    if (!created) {
      return Response.json(
        { error: `凭据数量已达上限（最多 ${CREDENTIAL_MAX_COUNT} 条）`, code: 'limitReached' },
        { status: 400 }
      );
    }
    return Response.json(formatCredentialResponse(created, []), {
      status: 201,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }

  private async handleUpdateCredential(credentialId: number, request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      name?: unknown;
      kind?: unknown;
      credential?: unknown;
    }>();

    const existing = this.one<CredentialRow>(
      `SELECT id, user_id, name, kind, key_type, key_fingerprint, has_certificate,
              updated_version, created_at, updated_at
       FROM credentials WHERE id = ?`,
      credentialId
    );
    if (!existing) return Response.json({ error: 'Credential not found' }, { status: 404 });
    if (existing.user_id !== body.user_id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (body.kind !== undefined && body.kind !== existing.kind) {
      return Response.json(
        { error: '不支持更改已有凭据的类型，请新建凭据', code: 'kindImmutable' },
        { status: 400 }
      );
    }

    const existingKind: CredentialKind = existing.kind === 'publickey' ? 'publickey' : 'password';
    const normalized = normalizeCredentialUpdateInput(existingKind, body);
    if (!normalized.ok) {
      return Response.json(
        { error: CREDENTIAL_VALIDATION_MESSAGES[normalized.error], code: normalized.error },
        { status: 400 }
      );
    }

    const secretRotated = normalized.value.credential !== undefined;
    let encrypted: string | null = null;
    let keyType: string | null = existing.key_type;
    let keyFingerprint: string | null = existing.key_fingerprint;
    let hasCertificate = existing.has_certificate;

    if (secretRotated) {
      if (existingKind === 'publickey') {
        try {
          const meta = await SSHAuth.inspectPrivateKey(normalized.value.credential!);
          keyType = meta.keyType;
          keyFingerprint = meta.fingerprint;
          hasCertificate = meta.hasCertificate ? 1 : 0;
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : '私钥格式无效', code: 'invalidKey' },
            { status: 400 }
          );
        }
      }
      encrypted = await this.encryptCredential(normalized.value.credential!, body.user_id);
    }

    const committed = this.runTransaction(() => {
      const live = this.one<CredentialRow>(
        `SELECT id, user_id, name, kind, key_type, key_fingerprint, has_certificate,
                updated_version, created_at, updated_at
         FROM credentials WHERE id = ? AND user_id = ?`,
        credentialId,
        body.user_id
      );
      if (!live) return null;

      const updates: string[] = [];
      const values: (string | number | null)[] = [];
      if (normalized.value.name !== undefined) {
        updates.push('name = ?');
        values.push(normalized.value.name);
      }
      if (secretRotated && encrypted !== null) {
        updates.push('credential = ?');
        values.push(encrypted);
        updates.push('key_type = ?');
        values.push(keyType);
        updates.push('key_fingerprint = ?');
        values.push(keyFingerprint);
        updates.push('has_certificate = ?');
        values.push(hasCertificate);
        updates.push('updated_version = updated_version + 1');
      }
      if (updates.length > 0) {
        updates.push("updated_at = datetime('now')");
        values.push(credentialId, body.user_id);
        this.db.exec(
          `UPDATE credentials SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`,
          ...values
        );
      }
      const updated = this.one<CredentialRow>(
        `SELECT id, user_id, name, kind, key_type, key_fingerprint, has_certificate,
                updated_version, created_at, updated_at
         FROM credentials WHERE id = ? AND user_id = ?`,
        credentialId,
        body.user_id
      );
      const refs = this.query<CredentialServerRef>(
        `SELECT id, name FROM servers
         WHERE user_id = ? AND credential_id = ?
         ORDER BY name COLLATE NOCASE, id ASC`,
        body.user_id,
        credentialId
      );
      const pool = secretRotated ? this.mcpStore.executionPool(body.user_id) : null;
      return updated ? { updated, refs, pool } : null;
    });

    if (!committed) return Response.json({ error: 'Credential not found' }, { status: 404 });

    if (secretRotated && committed.refs.length > 0) {
      this.discardServerTickets(body.user_id, new Set(committed.refs.map((ref) => ref.id)));
      if (committed.pool) {
        if (committed.refs.length <= 2) {
          await Promise.all(
            committed.refs.map((ref) => this.invalidateMcpPool(committed.pool!, ref.id))
          );
        } else {
          await this.invalidateMcpPool(committed.pool);
        }
      }
    }

    return Response.json(formatCredentialResponse(committed.updated, committed.refs), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }

  private async handleDeleteCredential(credentialId: number, request: Request): Promise<Response> {
    const body = await request.json<{ user_id: number }>();

    const outcome = this.runTransaction(():
      | { status: 'not_found' }
      | { status: 'forbidden' }
      | { status: 'in_use'; refs: CredentialServerRef[] }
      | { status: 'deleted' } => {
      const existing = this.one<UserIdRow>(
        'SELECT user_id FROM credentials WHERE id = ?',
        credentialId
      );
      if (!existing) return { status: 'not_found' };
      if (existing.user_id !== body.user_id) return { status: 'forbidden' };

      const refs = this.query<CredentialServerRef>(
        `SELECT id, name FROM servers
         WHERE user_id = ? AND credential_id = ?
         ORDER BY name COLLATE NOCASE, id ASC`,
        body.user_id,
        credentialId
      );
      if (refs.length > 0) return { status: 'in_use', refs };

      this.db.exec('DELETE FROM credentials WHERE id = ? AND user_id = ?', credentialId, body.user_id);
      return { status: 'deleted' };
    });

    if (outcome.status === 'not_found') {
      return Response.json({ error: 'Credential not found' }, { status: 404 });
    }
    if (outcome.status === 'forbidden') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (outcome.status === 'in_use') {
      const preview = outcome.refs
        .slice(0, 5)
        .map((ref) => ref.name)
        .join('、');
      const suffix = outcome.refs.length > 5 ? ` 等 ${outcome.refs.length} 台服务器` : '';
      return Response.json(
        {
          error: `该凭据正被 ${preview}${suffix} 引用，请先解除引用`,
          code: 'credentialInUse',
          usageCount: outcome.refs.length,
          servers: outcome.refs.slice(0, 5),
        },
        { status: 409 }
      );
    }

    return Response.json({ success: true });
  }

  // ==================== 命令片段管理 ====================

  private handleGetSnippets(userId: number): Response {
    const rows = this.db
      .exec(
        'SELECT id, name, command, category, created_at, updated_at FROM command_snippets WHERE user_id = ? ORDER BY id ASC',
        userId
      )
      .toArray();
    return Response.json(rows);
  }

  private async handleCreateSnippet(request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      name?: unknown;
      command?: unknown;
      category?: unknown;
    }>();
    const normalized = normalizeSnippetInput(body.name, body.command, body.category);
    if (!normalized.ok) {
      return Response.json({ error: normalized.error }, { status: 400 });
    }
    const countRows = this.db
      .exec('SELECT COUNT(*) AS count FROM command_snippets WHERE user_id = ?', body.user_id)
      .toArray();
    const count = Number((countRows[0] as { count?: unknown } | undefined)?.count ?? 0);
    if (count >= SNIPPET_MAX_COUNT) {
      return Response.json({ error: 'limitReached' }, { status: 400 });
    }
    this.db.exec(
      `INSERT INTO command_snippets (user_id, name, command, category, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
      body.user_id,
      normalized.value.name,
      normalized.value.command,
      normalized.value.category
    );
    const rows = this.db
      .exec(
        'SELECT id, name, command, category, created_at, updated_at FROM command_snippets WHERE user_id = ? ORDER BY id DESC LIMIT 1',
        body.user_id
      )
      .toArray();
    return Response.json(rows[0] ?? { success: true }, { status: 201 });
  }

  private async handleUpdateSnippet(snippetId: number, request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      name?: unknown;
      command?: unknown;
      category?: unknown;
    }>();
    const normalized = normalizeSnippetInput(body.name, body.command, body.category);
    if (!normalized.ok) {
      return Response.json({ error: normalized.error }, { status: 400 });
    }
    const existing = this.db
      .exec('SELECT id FROM command_snippets WHERE user_id = ? AND id = ?', body.user_id, snippetId)
      .toArray();
    if (existing.length === 0) {
      return Response.json({ error: 'notFound' }, { status: 404 });
    }
    this.db.exec(
      `UPDATE command_snippets SET name = ?, command = ?, category = ?, updated_at = datetime('now') WHERE user_id = ? AND id = ?`,
      normalized.value.name,
      normalized.value.command,
      normalized.value.category,
      body.user_id,
      snippetId
    );
    const rows = this.db
      .exec(
        'SELECT id, name, command, category, created_at, updated_at FROM command_snippets WHERE user_id = ? AND id = ?',
        body.user_id,
        snippetId
      )
      .toArray();
    return Response.json(rows[0] ?? { success: true });
  }

  private async handleDeleteSnippet(snippetId: number, request: Request): Promise<Response> {
    const { user_id } = await request.json<{ user_id: number }>();
    this.db.exec('DELETE FROM command_snippets WHERE user_id = ? AND id = ?', user_id, snippetId);
    return Response.json({ success: true });
  }

  // ==================== AI 配置管理 ====================

  private handleGetAIConfig(userId: number): Response {
    const rows = this.query<AIConfigRow>(
      'SELECT base_url, model, api_key_last4, updated_at, context_window, max_output_tokens, budget_source FROM ai_configs WHERE user_id = ?',
      userId
    );

    if (rows.length === 0) {
      return Response.json({ configured: false });
    }

    const row = rows[0];
    return Response.json({
      configured: true,
      base_url: row.base_url,
      model: row.model,
      api_key_last4: row.api_key_last4,
      updated_at: row.updated_at,
      context_window: row.context_window,
      max_output_tokens: row.max_output_tokens,
      budget_source: row.budget_source ?? 'model',
    });
  }

  private async handlePutAIConfig(request: Request): Promise<Response> {
    const body = await request.json<{
      user_id: number;
      base_url: string;
      model: string;
      api_key?: string;
      provider_context_window?: number | null;
      provider_max_output_tokens?: number | null;
    }>();

    if (!body.user_id || !body.base_url || !body.model) {
      return Response.json({ error: 'Missing user_id, base_url or model' }, { status: 400 });
    }

    try {
      body.base_url = normalizeAIBaseUrl(body.base_url);
    } catch {
      return Response.json({ error: 'Invalid Responses API address', code: 'responses_address' }, { status: 400 });
    }
    const existing = this.query<AIConfigSecretRow>(
      'SELECT base_url, model, api_key_enc, context_window, max_output_tokens, budget_source FROM ai_configs WHERE user_id = ?', body.user_id
    );
    const hasExistingKey = existing.length > 0 && !!existing[0].api_key_enc;
    if (!body.api_key && hasExistingKey) {
      let sameAddress = false;
      try { sameAddress = normalizeAIBaseUrl(existing[0].base_url) === body.base_url; } catch { /* Legacy addresses need explicit reconfiguration. */ }
      if (!sameAddress) return Response.json({ error: 'API address changed; provide a new key', code: 'responses_key_required' }, { status: 400 });
    }

    if (!body.api_key && !hasExistingKey) {
      return Response.json({ error: '首次配置必须填写 API Key' }, { status: 400 });
    }

    const keptProvider = existing[0]?.budget_source === 'provider' && existing[0]?.model === body.model
      ? { context_window: existing[0].context_window ?? undefined, max_output_tokens: existing[0].max_output_tokens ?? undefined }
      : undefined;
    const hinted = body.provider_context_window != null || body.provider_max_output_tokens != null
      ? { context_window: body.provider_context_window ?? undefined, max_output_tokens: body.provider_max_output_tokens ?? undefined }
      : keptProvider;
    const budgets = resolveModelBudget(body.model, hinted);
    const budgetSource = hinted?.context_window === budgets.context_window ? 'provider' : 'model';

    let encrypted: string | null = null;
    let last4: string | null = null;

    if (body.api_key) {
      encrypted = await this.encryptCredential(body.api_key, body.user_id);
      last4 = body.api_key.slice(-4);
    }

    if (encrypted === null) {
      this.db.exec(
        `INSERT INTO ai_configs (user_id, base_url, model, api_key_enc, api_key_last4, context_window, max_output_tokens, budget_source, updated_at)
         VALUES (?, ?, ?, '', '', ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET
           base_url = excluded.base_url,
           model = excluded.model,
           context_window = excluded.context_window,
           max_output_tokens = excluded.max_output_tokens,
           budget_source = excluded.budget_source,
           updated_at = excluded.updated_at`,
        body.user_id,
        body.base_url,
        body.model,
        budgets.context_window,
        budgets.max_output_tokens,
        budgetSource
      );
    } else {
      this.db.exec(
        `INSERT INTO ai_configs (user_id, base_url, model, api_key_enc, api_key_last4, context_window, max_output_tokens, budget_source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET
           base_url = excluded.base_url,
           model = excluded.model,
           api_key_enc = excluded.api_key_enc,
           api_key_last4 = excluded.api_key_last4,
           context_window = excluded.context_window,
           max_output_tokens = excluded.max_output_tokens,
           budget_source = excluded.budget_source,
           updated_at = excluded.updated_at`,
        body.user_id,
        body.base_url,
        body.model,
        encrypted,
        last4,
        budgets.context_window,
        budgets.max_output_tokens,
        budgetSource
      );
    }

    return Response.json({ success: true });
  }

  private async handleGetAIConfigDecrypted(userId: number): Promise<Response> {
    const rows = this.query<AIConfigSecretRow>(
      'SELECT base_url, model, api_key_enc, context_window, max_output_tokens, budget_source FROM ai_configs WHERE user_id = ?',
      userId
    );

    if (rows.length === 0) {
      return Response.json({ error: 'No AI config found' }, { status: 404 });
    }
    const row = rows[0];

    if (!row.api_key_enc) {
      return Response.json({ error: 'No API key configured' }, { status: 404 });
    }

    const decrypted = await this.decryptCredential(row.api_key_enc, userId);

    return Response.json({
      base_url: row.base_url,
      model: row.model,
      api_key: decrypted,
      context_window: row.context_window,
      max_output_tokens: row.max_output_tokens,
      budget_source: row.budget_source ?? 'model',
    });
  }

  private async handlePutExpiryReminders(request: Request): Promise<Response> {
    const body = await request.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return Response.json({ error: '无效的请求数据' }, { status: 400 });
    }
    const userId = Number(body.user_id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return Response.json({ error: 'Invalid user_id' }, { status: 400 });
    }
    const result = await this.expiryStore.updateSettings(userId, body);
    if (!result.ok) {
      return Response.json(
        { error: result.error },
        { status: result.status, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return Response.json(result.summary, { headers: { 'Cache-Control': 'no-store' } });
  }

  private async handleTestExpiryReminders(request: Request): Promise<Response> {
    const body = await request.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return Response.json({ error: '无效的请求数据' }, { status: 400 });
    }
    const userId = Number(body.user_id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return Response.json({ error: 'Invalid user_id' }, { status: 400 });
    }
    const result = await this.expiryStore.sendTest(userId, body);
    if (!result.ok) {
      const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
      if (result.retryAfterSec) headers['Retry-After'] = String(result.retryAfterSec);
      return Response.json(
        { error: result.error, ...(result.retryAfterSec ? { retryAfterSec: result.retryAfterSec } : {}) },
        { status: result.status, headers }
      );
    }
    return Response.json({ success: true, sentAt: result.sentAt }, { headers: { 'Cache-Control': 'no-store' } });
  }
}
