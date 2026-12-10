import {
  isMcpFailureReason,
  mcpHash,
  mcpTokenRoute,
  parseMcpConfigInput,
  type McpActivity,
  type McpConfigInfo,
  type McpGrant,
  type McpPrincipal,
  type McpSavedCredentials,
} from '../mcp-schema';
type SQL = { exec(query: string, ...values: unknown[]): { toArray(): Record<string, unknown>[] } };
type ConfigRow = {
  user_id: number;
  id: string;
  route_key: string;
  mode_tag: string;
  token_hash: string;
  credentials_enc: string;
  grants: string;
  has_access: number;
  created_at: number;
};
type Crypt = (value: string, userId: number) => Promise<string>;

export class McpConfigError extends Error {
  constructor(readonly code: 'mcp_config_changed' | 'mcp_not_configured') {
    super(code);
  }
}

function newMcpToken(routeKey: string): string {
  const secret = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const token = `mcp_${routeKey}:${secret}`;
  if (!mcpTokenRoute(token)) throw new Error('invalid_identity');
  return token;
}

/** One encrypted configuration per owner; operation summaries never contain payloads. */
export class McpStore {
  private creating = new Map<number, Promise<McpConfigInfo>>();
  private updating = false;
  constructor(
    private sql: SQL,
    private encrypt: Crypt,
    private decrypt: Crypt
  ) {
    // Legacy digests cannot be recovered. They are never accepted by the new verifier.
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_tokens (
      id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL,
      name TEXT NOT NULL, server_ids TEXT NOT NULL, scopes TEXT NOT NULL, route_key TEXT NOT NULL,
      mode_tag TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      window_start INTEGER NOT NULL DEFAULT 0, request_count INTEGER NOT NULL DEFAULT 0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_configs (
      user_id INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, route_key TEXT NOT NULL, mode_tag TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL, credentials_enc TEXT NOT NULL, grants TEXT NOT NULL,
      has_access INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      window_start INTEGER NOT NULL DEFAULT 0, request_count INTEGER NOT NULL DEFAULT 0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS mcp_activity (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, client TEXT NOT NULL, server_id INTEGER NOT NULL,
      tool TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
      failure_reason TEXT)`);
    if (!sql.exec('PRAGMA table_info(mcp_activity)').toArray().some((row) => row.name === 'failure_reason')) {
      sql.exec('ALTER TABLE mcp_activity ADD COLUMN failure_reason TEXT');
    }
    sql.exec('CREATE INDEX IF NOT EXISTS mcp_activity_user_time ON mcp_activity (user_id, started_at DESC)');
    sql.exec('CREATE INDEX IF NOT EXISTS mcp_activity_time ON mcp_activity (started_at)');
    // Older versions filtered deleted servers on read, but never removed the stored references.
    this.pruneMissingServers();
  }

  /** Idempotent on cold start; on DELETE run inside the server transaction, for that owner only. */
  pruneMissingServers(userId?: number): void {
    const owner = userId === undefined ? '' : 'user_id = ? AND ';
    const params = userId === undefined ? [] : [userId];
    for (const [table, column, id, value] of [
      ['mcp_configs', 'grants', "CASE WHEN entry.type = 'object' THEN json_extract(entry.value, '$.serverId') END", 'json(entry.value)'],
      ['mcp_tokens', 'server_ids', "CASE WHEN entry.type = 'integer' THEN entry.value END", 'entry.value'],
    ]) {
      // All identifiers/expressions above are fixed. Keep other grants, token bindings and
      // encrypted credentials byte-for-byte untouched; an empty grant array is valid.
      // A damaged historic row must not stop the whole UserDB from opening. Never infer
      // access from a non-array; json_each(NULL) has no rows.
      const array = `CASE WHEN json_valid(${column}) THEN CASE WHEN json_type(${column}) = 'array' THEN ${column} END END`;
      const entries = `json_each(${array}) entry`;
      const live = `EXISTS (SELECT 1 FROM servers s WHERE s.id = ${id} AND s.user_id = ${table}.user_id)`;
      this.sql.exec(`UPDATE ${table} SET ${column} = (
        SELECT json_group_array(${value}) FROM ${entries} WHERE ${live})
        WHERE ${owner}(${array} IS NULL OR EXISTS (SELECT 1 FROM ${entries} WHERE NOT ${live}))`, ...params);
    }
    this.sql.exec(`DELETE FROM mcp_activity WHERE ${owner}NOT EXISTS (
      SELECT 1 FROM servers s WHERE s.id = mcp_activity.server_id AND s.user_id = mcp_activity.user_id)`, ...params);
  }

  executionPool(userId: number): Pick<McpPrincipal, 'id' | 'routeKey'> | null {
    const row = this.sql.exec('SELECT id, route_key FROM mcp_configs WHERE user_id = ?', userId).toArray()[0];
    return row ? { id: String(row.id), routeKey: String(row.route_key) } : null;
  }

  private row(userId: number): ConfigRow | undefined {
    return this.sql
      .exec('SELECT * FROM mcp_configs WHERE user_id = ?', userId)
      .toArray()[0] as unknown as ConfigRow | undefined;
  }
  private owned(grants: McpGrant[], userId: number): void {
    if (this.liveGrants(grants, userId).length !== grants.length) throw new Error('server_not_found');
  }

  private liveGrants(grants: McpGrant[], userId: number): McpGrant[] {
    if (!grants.length) return [];
    const ids = JSON.stringify(grants.map((grant) => grant.serverId));
    const rows = this.sql.exec('SELECT id FROM servers WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))', userId, ids);
    const owned = new Set(rows.toArray().map((row) => Number(row.id)));
    return grants.filter((grant) => owned.has(grant.serverId));
  }
  get(userId: number, routeKey: string, _modeTag: string): McpConfigInfo {
    const row = this.row(userId);
    if (!row)
      return {
        configured: false,
        id: null,
        grants: [],
        hasAccessCredentials: false,
        legacy:
          this.sql.exec('SELECT id FROM mcp_tokens WHERE user_id = ? LIMIT 1', userId).toArray()
            .length > 0,
      };
    if (row.route_key !== routeKey) throw new Error('invalid_identity');
    const grants = this.liveGrants(JSON.parse(row.grants) as McpGrant[], userId);
    return {
      configured: true,
      id: row.id,
      grants,
      hasAccessCredentials: !!row.has_access,
      legacy: false,
    };
  }
  async create(
    userId: number,
    routeKey: string,
    modeTag: string,
    input: unknown
  ): Promise<McpConfigInfo> {
    if (this.row(userId)) return this.get(userId, routeKey, modeTag);
    const pending = this.creating.get(userId);
    if (pending) {
      await pending;
      return this.get(userId, routeKey, modeTag);
    }
    const task = this.createOnce(userId, routeKey, modeTag, input);
    this.creating.set(userId, task);
    try {
      return await task;
    } finally {
      this.creating.delete(userId);
    }
  }
  private async createOnce(
    userId: number,
    routeKey: string,
    modeTag: string,
    input: unknown
  ): Promise<McpConfigInfo> {
    const value = parseMcpConfigInput(input);
    this.owned(value.grants, userId);
    if (modeTag === 'cf_access' && !value.access) throw new Error('access_required');
    if (modeTag !== 'cf_access' && value.access) throw new Error('invalid_access');
    const token = newMcpToken(routeKey);
    const credentials: McpSavedCredentials = {
      token,
      ...(value.access ? { access: value.access } : {}),
    };
    const [digest, encrypted] = await Promise.all([
      mcpHash(token),
      this.encrypt(JSON.stringify(credentials), userId),
    ]);
    this.owned(value.grants, userId);
    this.sql.exec(
      `INSERT INTO mcp_configs (user_id, id, route_key, mode_tag, token_hash, credentials_enc, grants, has_access, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId,
      crypto.randomUUID(),
      routeKey,
      modeTag,
      digest,
      encrypted,
      JSON.stringify(value.grants),
      value.access ? 1 : 0,
      Date.now()
    );
    this.sql.exec('DELETE FROM mcp_tokens WHERE user_id = ?', userId);
    return this.get(userId, routeKey, modeTag);
  }
  async update(
    userId: number,
    routeKey: string,
    modeTag: string,
    input: unknown
  ): Promise<McpConfigInfo> {
    if (this.updating) throw new Error('busy');
    this.updating = true;
    try {
      const value = parseMcpConfigInput(input);
      const info = this.get(userId, routeKey, modeTag);
      const row = this.row(userId);
      if (!row) throw new Error('not_configured');
      this.owned(value.grants, userId);
      if (modeTag === 'cf_access' && !info.hasAccessCredentials && !value.access)
        throw new Error('access_required');
      if (modeTag !== 'cf_access' && value.access) throw new Error('invalid_access');
      let encrypted = row.credentials_enc;
      if (value.access) {
        const credentials = JSON.parse(
          await this.decrypt(encrypted, userId)
        ) as McpSavedCredentials;
        encrypted = await this.encrypt(
          JSON.stringify({ token: credentials.token, access: value.access }),
          userId
        );
      }
      this.owned(value.grants, userId);
      const updated = this.sql.exec(
        `UPDATE mcp_configs SET grants = ?, credentials_enc = ?, has_access = ?, mode_tag = ?
         WHERE user_id = ? AND route_key = ? AND id = ? AND credentials_enc = ? AND mode_tag = ?
         RETURNING id`,
        JSON.stringify(value.grants),
        encrypted,
        value.access ? 1 : row.has_access,
        modeTag,
        userId,
        routeKey,
        row.id,
        row.credentials_enc,
        row.mode_tag
      ).toArray();
      // Async Access encryption must not restore the token from an older generation.
      if (!updated.length) throw new McpConfigError('mcp_config_changed');
      return this.get(userId, routeKey, modeTag);
    } finally {
      this.updating = false;
    }
  }
  async rotate(
    userId: number,
    routeKey: string,
    modeTag: string,
    expectedId: string
  ): Promise<{ id: string; previousId: string }> {
    const row = this.row(userId);
    if (!row) throw new McpConfigError('mcp_not_configured');
    if (row.route_key !== routeKey) throw new Error('invalid_identity');
    if (row.id !== expectedId) throw new McpConfigError('mcp_config_changed');
    const { access } = JSON.parse(await this.decrypt(row.credentials_enc, userId)) as McpSavedCredentials;
    if (modeTag === 'cf_access' && !access) throw new Error('access_required');
    const token = newMcpToken(routeKey);
    const [digest, encrypted] = await Promise.all([
      mcpHash(token),
      this.encrypt(JSON.stringify({ token, ...(access ? { access } : {}) }), userId),
    ]);
    if (digest === row.token_hash) throw new Error('token_collision');
    const id = crypto.randomUUID();
    // Switch authentication and execution-pool generation together. Match the original
    // ciphertext as well: a concurrent Access credential edit doesn't change the ID.
    const updated = this.sql.exec(
      `UPDATE mcp_configs SET id = ?, token_hash = ?, credentials_enc = ?, mode_tag = ?
       WHERE user_id = ? AND route_key = ? AND id = ? AND credentials_enc = ? AND mode_tag = ?
       RETURNING id`,
      id,
      digest,
      encrypted,
      modeTag,
      userId,
      routeKey,
      row.id,
      row.credentials_enc,
      row.mode_tag
    ).toArray();
    if (!updated.length) throw new McpConfigError('mcp_config_changed');
    return { id, previousId: row.id };
  }
  async credentials(
    userId: number,
    routeKey: string,
    modeTag: string
  ): Promise<McpSavedCredentials> {
    this.get(userId, routeKey, modeTag);
    const row = this.row(userId);
    if (!row) throw new Error('not_configured');
    const value = JSON.parse(
      await this.decrypt(row.credentials_enc, userId)
    ) as McpSavedCredentials;
    const current = this.row(userId);
    if (
      !current || current.route_key !== routeKey || current.id !== row.id ||
      current.credentials_enc !== row.credentials_enc ||
      (current.mode_tag !== row.mode_tag && current.mode_tag !== modeTag)
    ) throw new McpConfigError('mcp_config_changed');
    // Explicit authenticated POST copy can rebind after password rotation; GET never mutates.
    if (current.mode_tag !== modeTag)
      this.sql.exec('UPDATE mcp_configs SET mode_tag = ? WHERE user_id = ? AND id = ?', modeTag, userId, row.id);
    return {
      token: value.token,
      ...(modeTag === 'cf_access' && value.access ? { access: value.access } : {}),
    };
  }
  async verify(token: string, modeTag: string): Promise<McpPrincipal | null> {
    const routeKey = mcpTokenRoute(token);
    if (!routeKey) return null;
    const row = this.sql
      .exec('SELECT * FROM mcp_configs WHERE token_hash = ?', await mcpHash(token))
      .toArray()[0] as unknown as ConfigRow | undefined;
    if (!row || row.route_key !== routeKey || row.mode_tag !== modeTag) return null;
    const grants = this.liveGrants(JSON.parse(row.grants) as McpGrant[], row.user_id);
    return {
      id: row.id,
      userId: row.user_id,
      routeKey,
      modeTag,
      grants,
      serverIds: grants.map((g) => g.serverId),
      scopes: [...new Set(grants.flatMap((g) => g.scopes))],
      name: 'MCP',
      expiresAt: Number.MAX_SAFE_INTEGER,
      createdAt: row.created_at,
    };
  }
  consumeRequest(id: string): boolean {
    const row = this.sql
      .exec('SELECT window_start, request_count FROM mcp_configs WHERE id = ?', id)
      .toArray()[0];
    if (!row) return false;
    const fresh = Date.now() - Number(row.window_start) >= 60_000;
    if (!fresh && Number(row.request_count) >= 120) return false;
    this.sql.exec(
      'UPDATE mcp_configs SET window_start = ?, request_count = ? WHERE id = ?',
      fresh ? Date.now() : row.window_start,
      fresh ? 1 : Number(row.request_count) + 1,
      id
    );
    return true;
  }
  cleanup(): number | null {
    this.sql.exec('DELETE FROM mcp_activity WHERE started_at <= ?', Date.now() - 86_400_000);
    const row = this.sql.exec('SELECT MIN(started_at) AS oldest FROM mcp_activity').toArray()[0];
    return row?.oldest == null ? null : Number(row.oldest) + 86_400_000;
  }
  activity(userId: number): McpActivity[] {
    this.cleanup();
    return this.sql
      .exec(
        'SELECT * FROM mcp_activity WHERE user_id = ? ORDER BY started_at DESC LIMIT 100',
        userId
      )
      .toArray()
      .map((row) => ({
        id: String(row.id),
        client: String(row.client),
        serverId: Number(row.server_id),
        tool: String(row.tool),
        status:
          row.status === 'running' && Number(row.started_at) < Date.now() - 120_000
            ? 'unknown'
            : (row.status as McpActivity['status']),
        ...((row.status === 'error' || row.status === 'unknown') && isMcpFailureReason(row.failure_reason)
          ? { failureReason: row.failure_reason }
          : {}),
        startedAt: Number(row.started_at),
        finishedAt: row.finished_at === null ? null : Number(row.finished_at),
      }));
  }
  record(userId: number, activity: McpActivity): void {
    this.sql.exec(
      `INSERT INTO mcp_activity (id, user_id, client, server_id, tool, status, started_at, finished_at, failure_reason)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM servers WHERE id = ? AND user_id = ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, finished_at = excluded.finished_at,
        failure_reason = excluded.failure_reason
      WHERE mcp_activity.user_id = excluded.user_id AND mcp_activity.server_id = excluded.server_id
      AND mcp_activity.status = 'running'`,
      activity.id,
      userId,
      activity.client,
      activity.serverId,
      activity.tool,
      activity.status,
      activity.startedAt,
      activity.finishedAt,
      (activity.status === 'error' || activity.status === 'unknown') && isMcpFailureReason(activity.failureReason)
        ? activity.failureReason
        : null,
      activity.serverId,
      userId
    );
    this.sql.exec(
      `DELETE FROM mcp_activity WHERE user_id = ? AND id NOT IN
      (SELECT id FROM mcp_activity WHERE user_id = ? ORDER BY started_at DESC LIMIT 100)`,
      userId,
      userId
    );
    this.cleanup();
  }
}
