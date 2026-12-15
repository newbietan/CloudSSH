import {
  DEFAULT_REMINDER_HOUR,
  DEFAULT_REMINDER_TIMEZONE,
  DEFAULT_REMIND_DAYS_BEFORE,
  type ExpiryLocale,
  type ExpiryNotifyChannel,
  type ExpiryReminderSettingsSummary,
  type ExpiryTargetKind,
  type RemindDaysBefore,
  type RenewCycle,
  type ServerExpiry,
  addDaysIso,
  addMonthsAnchored,
  cycleMonths,
  defaultReminderSummary,
  diffIsoDays,
  isValidIsoDate,
  isValidNotifyChannel,
  isValidRemindDaysBefore,
  isValidRenewCycle,
  localDateTimeToUtcMs,
  maskFeishuWebhookUrl,
  maskSecretLast4,
  normalizeExpiryLocale,
  normalizeTimeZone,
  resolveEffectiveExpiry,
  todayIsoInTimezone,
  validateFeishuSecret,
  validateFeishuWebhookUrl,
  validateTelegramBotToken,
  validateTelegramChatId,
} from '../server-expiry-schema';
import {
  type ExpiryNotificationItem,
  type ExpiryNotificationTarget,
  sendExpiryReminderNotification,
  sendExpiryTestNotification,
} from './expiry-notify';

interface ExpiryRow {
  user_id: number;
  target_kind: ExpiryTargetKind;
  target_id: string;
  expires_at: string;
  auto_renew: number;
  renew_cycle: string | null;
  anchor_day: number;
  reminded_for_date: string | null;
  updated_at: number;
}

interface SettingsRow {
  user_id: number;
  channel: ExpiryNotifyChannel;
  remind_days_before: number;
  timezone: string;
  locale: string;
  secret_config_enc: string | null;
  token_hint: string | null;
  chat_id: string | null;
  webhook_hint: string | null;
  has_secret: number;
  last_sent_at: number | null;
  last_error: string | null;
  retry_count: number;
  retry_after: number | null;
  retry_day: string;
  test_last_sent_at: number;
  test_day: string;
  test_day_count: number;
  updated_at: string | null;
}

interface EncryptedChannelSecret {
  telegram_bot_token?: string;
  feishu_webhook_url?: string;
  feishu_secret?: string;
}

const RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const MAX_RETRY_COUNT = RETRY_BACKOFF_MS.length;
const TEST_COOLDOWN_MS = 60_000;
const TEST_MAX_PER_DAY = 10;

function rowToServerExpiry(row: ExpiryRow): ServerExpiry {
  const autoRenew = row.auto_renew === 1;
  const renewCycle: RenewCycle | null =
    autoRenew && isValidRenewCycle(row.renew_cycle) ? row.renew_cycle : null;
  return {
    expires_at: row.expires_at,
    auto_renew: autoRenew,
    renew_cycle: renewCycle,
    anchor_day: row.anchor_day,
  };
}

function rowToSummary(row: SettingsRow | null): ExpiryReminderSettingsSummary {
  if (!row) return defaultReminderSummary();
  const remindDays: RemindDaysBefore = isValidRemindDaysBefore(row.remind_days_before)
    ? row.remind_days_before
    : DEFAULT_REMIND_DAYS_BEFORE;
  return {
    channel: isValidNotifyChannel(row.channel) ? row.channel : 'none',
    remind_days_before: remindDays,
    timezone: normalizeTimeZone(row.timezone),
    locale: normalizeExpiryLocale(row.locale),
    telegram_bot_token_last4: row.channel === 'telegram' ? row.token_hint : null,
    telegram_chat_id: row.channel === 'telegram' ? row.chat_id : null,
    feishu_webhook_hint: row.channel === 'feishu' ? row.webhook_hint : null,
    feishu_has_secret: row.channel === 'feishu' && row.has_secret === 1,
    last_sent_at: row.last_sent_at ?? null,
    last_error: row.last_error ?? null,
    updated_at: row.updated_at ?? null,
  };
}

/**
 * Unified expiry & reminder storage inside UserDBDO.
 * Covers both Linux (SSH) servers and Windows Server (RDP) profiles through a single schema
 * and drives periodic delivery through UserDBDO's shared Alarm scheduler.
 */
export class ExpiryStore {
  constructor(
    private readonly db: { exec: (sql: string, ...params: unknown[]) => { toArray: () => unknown[] } },
    private readonly transaction: <T>(callback: () => T) => T,
    private readonly encrypt: (value: string, userId: number) => Promise<string>,
    private readonly decrypt: (value: string, userId: number) => Promise<string>,
    private readonly onScheduleChanged?: () => Promise<void> | void
  ) {
    this.initSchema();
  }

  private query<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.exec(sql, ...params).toArray() as T[];
  }

  private one<T>(sql: string, ...params: unknown[]): T | null {
    const rows = this.query<T>(sql, ...params);
    return rows.length > 0 ? rows[0] : null;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS server_expiry (
        user_id           INTEGER NOT NULL,
        target_kind       TEXT NOT NULL CHECK (target_kind IN ('ssh', 'rdp')),
        target_id         TEXT NOT NULL,
        expires_at        TEXT NOT NULL,
        auto_renew        INTEGER NOT NULL DEFAULT 0,
        renew_cycle       TEXT DEFAULT NULL,
        anchor_day        INTEGER NOT NULL,
        reminded_for_date TEXT DEFAULT NULL,
        updated_at        INTEGER NOT NULL,
        PRIMARY KEY (user_id, target_kind, target_id)
      )
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_server_expiry_user
        ON server_expiry(user_id, expires_at)
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS expiry_reminder_settings (
        user_id            INTEGER PRIMARY KEY,
        channel            TEXT NOT NULL DEFAULT 'none' CHECK (channel IN ('none', 'telegram', 'feishu')),
        remind_days_before INTEGER NOT NULL DEFAULT 1,
        timezone           TEXT NOT NULL DEFAULT 'UTC',
        locale             TEXT NOT NULL DEFAULT 'zh-CN',
        secret_config_enc  TEXT DEFAULT NULL,
        token_hint         TEXT DEFAULT NULL,
        chat_id            TEXT DEFAULT NULL,
        webhook_hint       TEXT DEFAULT NULL,
        has_secret         INTEGER NOT NULL DEFAULT 0,
        last_sent_at       INTEGER DEFAULT NULL,
        last_error         TEXT DEFAULT NULL,
        retry_count        INTEGER NOT NULL DEFAULT 0,
        retry_after        INTEGER DEFAULT NULL,
        retry_day          TEXT NOT NULL DEFAULT '',
        test_last_sent_at  INTEGER NOT NULL DEFAULT 0,
        test_day           TEXT NOT NULL DEFAULT '',
        test_day_count     INTEGER NOT NULL DEFAULT 0,
        updated_at         TEXT DEFAULT (datetime('now'))
      )
    `);
  }

  private userTimezone(userId: number): string {
    const row = this.one<{ timezone: string }>(
      'SELECT timezone FROM expiry_reminder_settings WHERE user_id = ?',
      userId
    );
    return normalizeTimeZone(row?.timezone ?? DEFAULT_REMINDER_TIMEZONE);
  }

  private settingsRow(userId: number): SettingsRow | null {
    return this.one<SettingsRow>(
      'SELECT * FROM expiry_reminder_settings WHERE user_id = ?',
      userId
    );
  }

  private rollRowIfNeeded(row: ExpiryRow, todayIso: string): ServerExpiry {
    const base = rowToServerExpiry(row);
    const resolved = resolveEffectiveExpiry(base, todayIso);
    if (resolved.rolled) {
      const nextReminded = row.reminded_for_date === resolved.expires_at ? row.reminded_for_date : null;
      this.db.exec(
        `UPDATE server_expiry
         SET expires_at = ?, reminded_for_date = ?, updated_at = ?
         WHERE user_id = ? AND target_kind = ? AND target_id = ?`,
        resolved.expires_at,
        nextReminded,
        Date.now(),
        row.user_id,
        row.target_kind,
        row.target_id
      );
    }
    return {
      expires_at: resolved.expires_at,
      auto_renew: resolved.auto_renew,
      renew_cycle: resolved.renew_cycle,
      anchor_day: resolved.anchor_day,
    };
  }

  getMapForUser(userId: number, kind: ExpiryTargetKind, nowMs = Date.now()): Map<string, ServerExpiry> {
    const rows = this.query<ExpiryRow>(
      'SELECT * FROM server_expiry WHERE user_id = ? AND target_kind = ?',
      userId,
      kind
    );
    const map = new Map<string, ServerExpiry>();
    if (rows.length === 0) return map;
    const todayIso = todayIsoInTimezone(this.userTimezone(userId), nowMs);
    for (const row of rows) {
      if (!isValidIsoDate(row.expires_at)) continue;
      map.set(row.target_id, this.rollRowIfNeeded(row, todayIso));
    }
    return map;
  }

  getOne(
    userId: number,
    kind: ExpiryTargetKind,
    targetId: string,
    nowMs = Date.now()
  ): ServerExpiry | null {
    const row = this.one<ExpiryRow>(
      'SELECT * FROM server_expiry WHERE user_id = ? AND target_kind = ? AND target_id = ?',
      userId,
      kind,
      targetId
    );
    if (!row || !isValidIsoDate(row.expires_at)) return null;
    const todayIso = todayIsoInTimezone(this.userTimezone(userId), nowMs);
    return this.rollRowIfNeeded(row, todayIso);
  }

  /**
   * Persist or clear a server's expiry configuration.
   * Caller may invoke inside a transaction and then call `scheduleAlarm()` afterwards.
   */
  upsert(
    userId: number,
    kind: ExpiryTargetKind,
    targetId: string,
    expiry: ServerExpiry | null,
    nowMs = Date.now()
  ): void {
    if (expiry === null) {
      this.db.exec(
        'DELETE FROM server_expiry WHERE user_id = ? AND target_kind = ? AND target_id = ?',
        userId,
        kind,
        targetId
      );
      return;
    }

    const existing = this.one<{ expires_at: string; reminded_for_date: string | null }>(
      'SELECT expires_at, reminded_for_date FROM server_expiry WHERE user_id = ? AND target_kind = ? AND target_id = ?',
      userId,
      kind,
      targetId
    );
    const preservedReminded =
      existing && existing.expires_at === expiry.expires_at ? existing.reminded_for_date : null;

    this.db.exec(
      `INSERT INTO server_expiry (
        user_id, target_kind, target_id, expires_at, auto_renew, renew_cycle, anchor_day, reminded_for_date, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, target_kind, target_id) DO UPDATE SET
        expires_at = excluded.expires_at,
        auto_renew = excluded.auto_renew,
        renew_cycle = excluded.renew_cycle,
        anchor_day = excluded.anchor_day,
        reminded_for_date = excluded.reminded_for_date,
        updated_at = excluded.updated_at`,
      userId,
      kind,
      targetId,
      expiry.expires_at,
      expiry.auto_renew ? 1 : 0,
      expiry.auto_renew ? expiry.renew_cycle : null,
      expiry.anchor_day,
      preservedReminded,
      nowMs
    );

    if (!existing || existing.expires_at !== expiry.expires_at) {
      this.db.exec(
        `UPDATE expiry_reminder_settings
         SET retry_count = 0, retry_after = NULL, retry_day = ''
         WHERE user_id = ?`,
        userId
      );
    }
  }

  delete(userId: number, kind: ExpiryTargetKind, targetId: string): void {
    this.db.exec(
      'DELETE FROM server_expiry WHERE user_id = ? AND target_kind = ? AND target_id = ?',
      userId,
      kind,
      targetId
    );
  }

  async notifyScheduleChanged(): Promise<void> {
    await this.onScheduleChanged?.();
  }

  getSettingsSummary(userId: number): ExpiryReminderSettingsSummary {
    return rowToSummary(this.settingsRow(userId));
  }

  private async decryptSecret(row: SettingsRow): Promise<EncryptedChannelSecret | null> {
    if (!row.secret_config_enc) return null;
    try {
      const parsed: unknown = JSON.parse(await this.decrypt(row.secret_config_enc, row.user_id));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as EncryptedChannelSecret;
    } catch {
      return null;
    }
  }

  async updateSettings(
    userId: number,
    raw: unknown
  ): Promise<
    { ok: true; summary: ExpiryReminderSettingsSummary } | { ok: false; status: number; error: string }
  > {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, status: 400, error: '无效的提醒配置格式' };
    }
    const body = raw as Record<string, unknown>;
    if (!isValidNotifyChannel(body.channel)) {
      return { ok: false, status: 400, error: '不支持的提醒渠道' };
    }
    const existing = this.settingsRow(userId);
    const existingSecret = existing ? await this.decryptSecret(existing) : null;

    const remindDays: RemindDaysBefore =
      body.remind_days_before === undefined
        ? (isValidRemindDaysBefore(existing?.remind_days_before)
            ? existing!.remind_days_before
            : DEFAULT_REMIND_DAYS_BEFORE)
        : isValidRemindDaysBefore(body.remind_days_before)
          ? body.remind_days_before
          : DEFAULT_REMIND_DAYS_BEFORE;
    if (body.remind_days_before !== undefined && !isValidRemindDaysBefore(body.remind_days_before)) {
      return { ok: false, status: 400, error: '提前提醒天数仅支持 1、3 或 7 天' };
    }

    const timezone =
      body.timezone !== undefined
        ? normalizeTimeZone(body.timezone)
        : normalizeTimeZone(existing?.timezone);
    const locale: ExpiryLocale =
      body.locale !== undefined
        ? normalizeExpiryLocale(body.locale)
        : normalizeExpiryLocale(existing?.locale);

    let secretEnc: string | null = null;
    let tokenHint: string | null = null;
    let chatId: string | null = null;
    let webhookHint: string | null = null;
    let hasSecret = 0;

    if (body.channel === 'telegram') {
      const providedToken =
        typeof body.telegram_bot_token === 'string' ? body.telegram_bot_token.trim() : '';
      const rawToken =
        providedToken ||
        (existing?.channel === 'telegram' ? existingSecret?.telegram_bot_token ?? '' : '');
      const validToken = validateTelegramBotToken(rawToken);
      if (!validToken) {
        return { ok: false, status: 400, error: 'Telegram Bot Token 格式无效' };
      }
      const rawChat =
        typeof body.telegram_chat_id === 'string'
          ? body.telegram_chat_id.trim()
          : existing?.channel === 'telegram'
            ? existing.chat_id ?? ''
            : '';
      const validChat = validateTelegramChatId(rawChat);
      if (!validChat) {
        return { ok: false, status: 400, error: 'Telegram Chat ID 格式无效' };
      }
      secretEnc = await this.encrypt(JSON.stringify({ telegram_bot_token: validToken }), userId);
      tokenHint = maskSecretLast4(validToken);
      chatId = validChat;
    } else if (body.channel === 'feishu') {
      const providedUrl =
        typeof body.feishu_webhook_url === 'string' ? body.feishu_webhook_url.trim() : '';
      const rawUrl =
        providedUrl ||
        (existing?.channel === 'feishu' ? existingSecret?.feishu_webhook_url ?? '' : '');
      const validUrl = validateFeishuWebhookUrl(rawUrl);
      if (!validUrl) {
        return {
          ok: false,
          status: 400,
          error: '飞书 Webhook URL 无效，仅支持官方 open.feishu.cn 或 open.larksuite.com 机器人地址',
        };
      }
      let nextSecret: string | undefined;
      if (body.feishu_secret === null || body.feishu_secret === '') {
        nextSecret = undefined;
      } else if (typeof body.feishu_secret === 'string') {
        const cleanSecret = validateFeishuSecret(body.feishu_secret);
        if (!cleanSecret) {
          return { ok: false, status: 400, error: '飞书签名密钥格式无效' };
        }
        nextSecret = cleanSecret;
      } else if (
        existing?.channel === 'feishu' &&
        (!providedUrl || existingSecret?.feishu_webhook_url === validUrl)
      ) {
        // Preserve stored signing secret only when keeping the same Feishu webhook URL.
        nextSecret = existingSecret?.feishu_secret;
      }
      const payload: EncryptedChannelSecret = {
        feishu_webhook_url: validUrl,
        ...(nextSecret ? { feishu_secret: nextSecret } : {}),
      };
      secretEnc = await this.encrypt(JSON.stringify(payload), userId);
      webhookHint = maskFeishuWebhookUrl(validUrl);
      hasSecret = nextSecret ? 1 : 0;
    }

    this.transaction(() => {
      this.db.exec(
        `INSERT INTO expiry_reminder_settings (
          user_id, channel, remind_days_before, timezone, locale,
          secret_config_enc, token_hint, chat_id, webhook_hint, has_secret,
          last_error, retry_count, retry_after, retry_day, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, '', datetime('now'))
        ON CONFLICT(user_id) DO UPDATE SET
          channel = excluded.channel,
          remind_days_before = excluded.remind_days_before,
          timezone = excluded.timezone,
          locale = excluded.locale,
          secret_config_enc = excluded.secret_config_enc,
          token_hint = excluded.token_hint,
          chat_id = excluded.chat_id,
          webhook_hint = excluded.webhook_hint,
          has_secret = excluded.has_secret,
          last_error = NULL,
          retry_count = 0,
          retry_after = NULL,
          retry_day = '',
          updated_at = datetime('now')`,
        userId,
        body.channel,
        remindDays,
        timezone,
        locale,
        secretEnc,
        tokenHint,
        chatId,
        webhookHint,
        hasSecret
      );
    });

    await this.notifyScheduleChanged();
    return { ok: true, summary: this.getSettingsSummary(userId) };
  }

  async sendTest(
    userId: number,
    raw: unknown,
    fetchFn: typeof fetch = fetch,
    nowMs = Date.now()
  ): Promise<
    | { ok: true; sentAt: number }
    | { ok: false; status: number; error: string; retryAfterSec?: number }
  > {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, status: 400, error: '无效的测试请求' };
    }
    const body = raw as Record<string, unknown>;
    if (body.channel !== 'telegram' && body.channel !== 'feishu') {
      return { ok: false, status: 400, error: '请选择 Telegram 或飞书渠道后再发送测试' };
    }

    const existing = this.settingsRow(userId);
    const todayUtc = todayIsoInTimezone('UTC', nowMs);

    // Rate-limit check before decrypting or sending.
    if (existing) {
      const sinceLast = nowMs - (existing.test_last_sent_at || 0);
      if (sinceLast >= 0 && sinceLast < TEST_COOLDOWN_MS) {
        const retryAfterSec = Math.max(1, Math.ceil((TEST_COOLDOWN_MS - sinceLast) / 1000));
        return {
          ok: false,
          status: 429,
          error: `测试发送过于频繁，请 ${retryAfterSec} 秒后重试`,
          retryAfterSec,
        };
      }
      if (existing.test_day === todayUtc && existing.test_day_count >= TEST_MAX_PER_DAY) {
        return {
          ok: false,
          status: 429,
          error: `今日测试发送次数已达上限（${TEST_MAX_PER_DAY} 次），请明天再试`,
        };
      }
    }

    const existingSecret = existing ? await this.decryptSecret(existing) : null;
    const locale = normalizeExpiryLocale(body.locale ?? existing?.locale);

    let target: ExpiryNotificationTarget;
    if (body.channel === 'telegram') {
      const providedToken =
        typeof body.telegram_bot_token === 'string' ? body.telegram_bot_token.trim() : '';
      const rawToken =
        providedToken ||
        (existing?.channel === 'telegram' ? existingSecret?.telegram_bot_token ?? '' : '');
      const validToken = validateTelegramBotToken(rawToken);
      if (!validToken) {
        return { ok: false, status: 400, error: 'Telegram Bot Token 格式无效' };
      }
      const rawChat =
        typeof body.telegram_chat_id === 'string'
          ? body.telegram_chat_id.trim()
          : existing?.channel === 'telegram'
            ? existing.chat_id ?? ''
            : '';
      const validChat = validateTelegramChatId(rawChat);
      if (!validChat) {
        return { ok: false, status: 400, error: 'Telegram Chat ID 格式无效' };
      }
      target = { channel: 'telegram', botToken: validToken, chatId: validChat };
    } else {
      const providedUrl =
        typeof body.feishu_webhook_url === 'string' ? body.feishu_webhook_url.trim() : '';
      const rawUrl =
        providedUrl ||
        (existing?.channel === 'feishu' ? existingSecret?.feishu_webhook_url ?? '' : '');
      const validUrl = validateFeishuWebhookUrl(rawUrl);
      if (!validUrl) {
        return {
          ok: false,
          status: 400,
          error: '飞书 Webhook URL 无效，仅支持官方 open.feishu.cn 或 open.larksuite.com 机器人地址',
        };
      }
      let secret: string | undefined;
      if (body.feishu_secret === null || body.feishu_secret === '') {
        secret = undefined;
      } else if (typeof body.feishu_secret === 'string') {
        const cleanSecret = validateFeishuSecret(body.feishu_secret);
        if (!cleanSecret) return { ok: false, status: 400, error: '飞书签名密钥格式无效' };
        secret = cleanSecret;
      } else if (
        existing?.channel === 'feishu' &&
        (!providedUrl || existingSecret?.feishu_webhook_url === validUrl)
      ) {
        secret = existingSecret?.feishu_secret;
      }
      target = { channel: 'feishu', webhookUrl: validUrl, secret };
    }

    // Consume quota before outbound fetch to prevent concurrent bypasses.
    const nextDayCount = existing && existing.test_day === todayUtc ? existing.test_day_count + 1 : 1;
    this.db.exec(
      `INSERT INTO expiry_reminder_settings (
        user_id, channel, remind_days_before, timezone, locale,
        test_last_sent_at, test_day, test_day_count, updated_at
      ) VALUES (?, 'none', 1, 'UTC', ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        test_last_sent_at = excluded.test_last_sent_at,
        test_day = excluded.test_day,
        test_day_count = excluded.test_day_count`,
      userId,
      locale,
      nowMs,
      todayUtc,
      nextDayCount
    );

    const result = await sendExpiryTestNotification(target, locale, fetchFn, nowMs);
    if (!result.ok) {
      return { ok: false, status: 502, error: result.error || '发送测试通知失败' };
    }
    return { ok: true, sentAt: nowMs };
  }

  private liveExpiryRows(userId: number): Array<ExpiryRow & { server_name: string }> {
    const sshRows = this.query<ExpiryRow & { server_name: string }>(
      `SELECT e.*, s.name AS server_name
       FROM server_expiry e
       JOIN servers s ON e.target_kind = 'ssh' AND CAST(s.id AS TEXT) = e.target_id AND s.user_id = e.user_id
       WHERE e.user_id = ?`,
      userId
    );
    const hasRdp = this.one<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rdp_profiles'"
    );
    const rdpRows = hasRdp
      ? this.query<ExpiryRow & { server_name: string }>(
          `SELECT e.*, p.name AS server_name
           FROM server_expiry e
           JOIN rdp_profiles p ON e.target_kind = 'rdp' AND p.id = e.target_id AND p.user_id = e.user_id
           WHERE e.user_id = ?`,
          userId
        )
      : [];
    return [...sshRows, ...rdpRows];
  }

  /**
   * Compute the earliest UTC epoch ms at which any user in this shard needs an expiry reminder alarm.
   * Returns null when no active external reminder channel needs scheduling.
   */
  nextAlarmAt(nowMs = Date.now()): number | null {
    const activeSettings = this.query<SettingsRow>(
      "SELECT * FROM expiry_reminder_settings WHERE channel IN ('telegram', 'feishu') AND secret_config_enc IS NOT NULL"
    );
    let earliest: number | null = null;
    const consider = (ts: number) => {
      if (earliest === null || ts < earliest) earliest = ts;
    };

    for (const settings of activeSettings) {
      const tz = normalizeTimeZone(settings.timezone);
      const todayIso = todayIsoInTimezone(tz, nowMs);
      const remindDays: RemindDaysBefore = isValidRemindDaysBefore(settings.remind_days_before)
        ? settings.remind_days_before
        : DEFAULT_REMIND_DAYS_BEFORE;

      if (settings.retry_after != null && settings.retry_count < MAX_RETRY_COUNT) {
        consider(Math.max(nowMs + 1000, settings.retry_after));
      }

      const exhaustedToday =
        settings.retry_count >= MAX_RETRY_COUNT && settings.retry_day === todayIso;
      if (exhaustedToday) {
        const tomorrowIso = addDaysIso(todayIso, 1);
        consider(localDateTimeToUtcMs(tomorrowIso, DEFAULT_REMINDER_HOUR, 0, tz));
        continue;
      }

      const rows = this.liveExpiryRows(settings.user_id);
      for (const row of rows) {
        if (!isValidIsoDate(row.expires_at)) continue;
        const resolved = resolveEffectiveExpiry(rowToServerExpiry(row), todayIso);
        const alreadyReminded = row.reminded_for_date === resolved.expires_at;

        let targetExpiryDate: string | null = null;
        if (alreadyReminded) {
          if (resolved.auto_renew && resolved.renew_cycle) {
            targetExpiryDate = addMonthsAnchored(
              resolved.expires_at,
              cycleMonths(resolved.renew_cycle),
              resolved.anchor_day
            );
          }
        } else {
          const daysLeft = diffIsoDays(todayIso, resolved.expires_at);
          if (!resolved.auto_renew && daysLeft < -1) {
            continue;
          }
          targetExpiryDate = resolved.expires_at;
        }

        if (!targetExpiryDate) continue;
        const remindDateIso = addDaysIso(targetExpiryDate, -remindDays);
        const triggerMs = localDateTimeToUtcMs(remindDateIso, DEFAULT_REMINDER_HOUR, 0, tz);
        consider(Math.max(nowMs + 1000, triggerMs));
      }
    }

    return earliest;
  }

  /**
   * Executed from UserDBDO.alarm(): rolls over past auto-renew entries and sends one grouped
   * reminder per user for all Linux + Windows servers currently entering their reminder window.
   */
  async processDueReminders(nowMs = Date.now(), fetchFn: typeof fetch = fetch): Promise<void> {
    const activeSettings = this.query<SettingsRow>(
      "SELECT * FROM expiry_reminder_settings WHERE channel IN ('telegram', 'feishu') AND secret_config_enc IS NOT NULL"
    );

    for (const settings of activeSettings) {
      const tz = normalizeTimeZone(settings.timezone);
      const locale = normalizeExpiryLocale(settings.locale);
      const todayIso = todayIsoInTimezone(tz, nowMs);
      const remindDays: RemindDaysBefore = isValidRemindDaysBefore(settings.remind_days_before)
        ? settings.remind_days_before
        : DEFAULT_REMIND_DAYS_BEFORE;

      if (settings.retry_after != null && nowMs < settings.retry_after) continue;
      if (settings.retry_count >= MAX_RETRY_COUNT && settings.retry_day === todayIso) continue;

      const liveRows = this.liveExpiryRows(settings.user_id);
      const dueItems: Array<{ row: ExpiryRow; effective: ServerExpiry; item: ExpiryNotificationItem }> = [];

      for (const row of liveRows) {
        if (!isValidIsoDate(row.expires_at)) continue;
        const effective = this.rollRowIfNeeded(row, todayIso);
        const latestReminded =
          effective.expires_at === row.expires_at ? row.reminded_for_date : null;
        if (latestReminded === effective.expires_at) continue;

        const daysLeft = diffIsoDays(todayIso, effective.expires_at);
        const withinWindow = effective.auto_renew
          ? daysLeft >= 0 && daysLeft <= remindDays
          : daysLeft >= -1 && daysLeft <= remindDays;
        if (!withinWindow) continue;

        const remindDateIso = addDaysIso(effective.expires_at, -remindDays);
        const triggerMs = localDateTimeToUtcMs(remindDateIso, DEFAULT_REMINDER_HOUR, 0, tz);
        if (nowMs < triggerMs) continue;

        dueItems.push({
          row,
          effective,
          item: {
            kind: row.target_kind,
            name: row.server_name,
            expires_at: effective.expires_at,
            daysLeft,
            auto_renew: effective.auto_renew,
            renew_cycle: effective.renew_cycle,
          },
        });
      }

      if (dueItems.length === 0) continue;

      const secret = await this.decryptSecret(settings);
      let target: ExpiryNotificationTarget | null = null;
      if (settings.channel === 'telegram' && secret?.telegram_bot_token && settings.chat_id) {
        target = {
          channel: 'telegram',
          botToken: secret.telegram_bot_token,
          chatId: settings.chat_id,
        };
      } else if (settings.channel === 'feishu' && secret?.feishu_webhook_url) {
        target = {
          channel: 'feishu',
          webhookUrl: secret.feishu_webhook_url,
          secret: secret.feishu_secret,
        };
      }

      if (!target) {
        this.db.exec(
          `UPDATE expiry_reminder_settings
           SET last_error = ?, retry_count = ?, retry_after = NULL, retry_day = ?
           WHERE user_id = ?`,
          'Reminder credentials unavailable',
          MAX_RETRY_COUNT,
          todayIso,
          settings.user_id
        );
        continue;
      }

      const result = await sendExpiryReminderNotification(
        target,
        dueItems.map((entry) => entry.item),
        locale,
        fetchFn,
        nowMs
      );

      if (result.ok) {
        this.transaction(() => {
          for (const entry of dueItems) {
            this.db.exec(
              `UPDATE server_expiry
               SET reminded_for_date = ?
               WHERE user_id = ? AND target_kind = ? AND target_id = ? AND expires_at = ?`,
              entry.effective.expires_at,
              entry.row.user_id,
              entry.row.target_kind,
              entry.row.target_id,
              entry.effective.expires_at
            );
          }
          this.db.exec(
            `UPDATE expiry_reminder_settings
             SET last_sent_at = ?, last_error = NULL, retry_count = 0, retry_after = NULL, retry_day = ''
             WHERE user_id = ?`,
            nowMs,
            settings.user_id
          );
        });
      } else {
        const prevCount = settings.retry_day === todayIso ? settings.retry_count : 0;
        const nextCount = prevCount + 1;
        const backoff = nextCount <= MAX_RETRY_COUNT ? RETRY_BACKOFF_MS[nextCount - 1] : null;
        const nextRetryAfter = nextCount < MAX_RETRY_COUNT && backoff !== null ? nowMs + backoff : null;
        this.db.exec(
          `UPDATE expiry_reminder_settings
           SET last_error = ?, retry_count = ?, retry_after = ?, retry_day = ?
           WHERE user_id = ?`,
          (result.error || 'Reminder delivery failed').slice(0, 200),
          nextCount,
          nextRetryAfter,
          todayIso,
          settings.user_id
        );
      }
    }
  }
}
