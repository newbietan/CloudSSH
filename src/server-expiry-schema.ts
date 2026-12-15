export type ExpiryTargetKind = 'ssh' | 'rdp';
export type RenewCycle = 'monthly' | 'quarterly' | 'yearly';
export type ExpiryNotifyChannel = 'none' | 'telegram' | 'feishu';
export type RemindDaysBefore = 1 | 3 | 7;
export type ExpiryLocale = 'zh-CN' | 'zh-TW' | 'en-US';
export type ExpiryUrgency = 'expired' | 'due_soon' | 'auto_renew_soon' | 'normal';

export const RENEW_CYCLES: readonly RenewCycle[] = ['monthly', 'quarterly', 'yearly'] as const;
export const REMIND_DAYS_OPTIONS: readonly RemindDaysBefore[] = [1, 3, 7] as const;
export const EXPIRY_NOTIFY_CHANNELS: readonly ExpiryNotifyChannel[] = [
  'none',
  'telegram',
  'feishu',
] as const;
export const DEFAULT_REMIND_DAYS_BEFORE: RemindDaysBefore = 1;
export const DEFAULT_REMINDER_HOUR = 9;
export const DEFAULT_REMINDER_TIMEZONE = 'UTC';

export interface ServerExpiry {
  /** ISO calendar date YYYY-MM-DD (current effective cycle expiry / next renewal date) */
  expires_at: string;
  auto_renew: boolean;
  renew_cycle: RenewCycle | null;
  /** Original billing anchor day-of-month (1..31), preserves 31st across short months */
  anchor_day: number;
}

export interface ServerExpiryInput {
  expires_at: string;
  auto_renew?: boolean;
  renew_cycle?: RenewCycle | null;
}

export interface EvaluatedExpiry {
  effective: ServerExpiry;
  daysLeft: number;
  urgency: ExpiryUrgency;
  needsAttention: boolean;
}

export interface ExpiryReminderSettingsSummary {
  channel: ExpiryNotifyChannel;
  remind_days_before: RemindDaysBefore;
  timezone: string;
  locale: ExpiryLocale;
  telegram_bot_token_last4: string | null;
  telegram_chat_id: string | null;
  feishu_webhook_hint: string | null;
  feishu_has_secret: boolean;
  last_sent_at: number | null;
  last_error: string | null;
  updated_at: string | null;
}

export interface ExpiryReminderUpdatePayload {
  channel: ExpiryNotifyChannel;
  remind_days_before?: RemindDaysBefore;
  timezone?: string;
  locale?: ExpiryLocale;
  telegram_bot_token?: string;
  telegram_chat_id?: string;
  feishu_webhook_url?: string;
  feishu_secret?: string | null;
}

export interface ExpiryReminderTestPayload {
  channel: 'telegram' | 'feishu';
  locale?: ExpiryLocale;
  telegram_bot_token?: string;
  telegram_chat_id?: string;
  feishu_webhook_url?: string;
  feishu_secret?: string | null;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2199 || month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

export function parseIsoDate(iso: string): { year: number; month: number; day: number } {
  return {
    year: Number(iso.slice(0, 4)),
    month: Number(iso.slice(5, 7)),
    day: Number(iso.slice(8, 10)),
  };
}

export function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function cycleMonths(cycle: RenewCycle): 1 | 3 | 12 {
  if (cycle === 'yearly') return 12;
  if (cycle === 'quarterly') return 3;
  return 1;
}

export function addMonthsAnchored(iso: string, monthsToAdd: number, anchorDay?: number): string {
  const { year, month, day } = parseIsoDate(iso);
  const effectiveAnchor =
    typeof anchorDay === 'number' && Number.isInteger(anchorDay) && anchorDay >= 1 && anchorDay <= 31
      ? anchorDay
      : day;
  const zeroBasedMonth = year * 12 + (month - 1) + monthsToAdd;
  const nextYear = Math.floor(zeroBasedMonth / 12);
  const nextMonth = (zeroBasedMonth % 12 + 12) % 12 + 1;
  const clampedDay = Math.min(effectiveAnchor, daysInMonth(nextYear, nextMonth));
  return formatIsoDate(nextYear, nextMonth, clampedDay);
}

export function addDaysIso(iso: string, deltaDays: number): string {
  const { year, month, day } = parseIsoDate(iso);
  const next = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatIsoDate(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

export function diffIsoDays(fromIso: string, toIso: string): number {
  const a = parseIsoDate(fromIso);
  const b = parseIsoDate(toIso);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / 86_400_000);
}

export function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (isValidIanaTimeZone(trimmed)) return trimmed;
  }
  return DEFAULT_REMINDER_TIMEZONE;
}

export function normalizeExpiryLocale(value: unknown): ExpiryLocale {
  if (value === 'zh-TW' || value === 'en-US' || value === 'zh-CN') return value;
  return 'zh-CN';
}

export function isValidRenewCycle(value: unknown): value is RenewCycle {
  return value === 'monthly' || value === 'quarterly' || value === 'yearly';
}

export function isValidRemindDaysBefore(value: unknown): value is RemindDaysBefore {
  return value === 1 || value === 3 || value === 7;
}

export function isValidNotifyChannel(value: unknown): value is ExpiryNotifyChannel {
  return value === 'none' || value === 'telegram' || value === 'feishu';
}

export function todayIsoInTimezone(timeZone: string, nowMs = Date.now()): string {
  const safeTz = normalizeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? 1970);
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? 1);
  const day = Number(parts.find((p) => p.type === 'day')?.value ?? 1);
  return formatIsoDate(year, month, day);
}

function timezoneWallClockParts(
  utcMs: number,
  timeZone: string
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcMs));
  const num = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const hour = num('hour') % 24;
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour,
    minute: num('minute'),
    second: num('second'),
  };
}

/**
 * Convert a local wall-clock date/time in an IANA timezone into UTC epoch ms.
 * Uses two-pass offset convergence to stay accurate across DST transitions.
 */
export function localDateTimeToUtcMs(
  isoDate: string,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const safeTz = normalizeTimeZone(timeZone);
  const { year, month, day } = parseIsoDate(isoDate);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i++) {
    const actual = timezoneWallClockParts(guess, safeTz);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second
    );
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/**
 * Compute the effective expiry date for a server as of `todayIso`.
 * Auto-renewing servers roll forward strictly AFTER their renewal date (`expires_at < todayIso`),
 * keeping "renews today" visible throughout the renewal day itself.
 */
export function resolveEffectiveExpiry(
  expiry: ServerExpiry,
  todayIso: string
): ServerExpiry & { rolled: boolean } {
  const anchorDay =
    Number.isInteger(expiry.anchor_day) && expiry.anchor_day >= 1 && expiry.anchor_day <= 31
      ? expiry.anchor_day
      : parseIsoDate(expiry.expires_at).day;

  if (!expiry.auto_renew || !expiry.renew_cycle || expiry.expires_at >= todayIso) {
    return { ...expiry, anchor_day: anchorDay, rolled: false };
  }

  const step = cycleMonths(expiry.renew_cycle);
  const start = parseIsoDate(expiry.expires_at);
  const today = parseIsoDate(todayIso);
  const monthDiff = (today.year - start.year) * 12 + (today.month - start.month);
  let cycles = Math.max(1, Math.floor(monthDiff / step));
  let candidate = addMonthsAnchored(expiry.expires_at, cycles * step, anchorDay);
  while (candidate < todayIso) {
    cycles++;
    candidate = addMonthsAnchored(expiry.expires_at, cycles * step, anchorDay);
  }
  return {
    expires_at: candidate,
    auto_renew: true,
    renew_cycle: expiry.renew_cycle,
    anchor_day: anchorDay,
    rolled: true,
  };
}

export function evaluateExpiryStatus(
  expiry: ServerExpiry | null | undefined,
  todayIso: string,
  remindDaysBefore: number = DEFAULT_REMIND_DAYS_BEFORE
): EvaluatedExpiry | null {
  if (!expiry || !isValidIsoDate(expiry.expires_at)) return null;
  const resolved = resolveEffectiveExpiry(expiry, todayIso);
  const effective: ServerExpiry = {
    expires_at: resolved.expires_at,
    auto_renew: resolved.auto_renew,
    renew_cycle: resolved.renew_cycle,
    anchor_day: resolved.anchor_day,
  };
  const daysLeft = diffIsoDays(todayIso, effective.expires_at);
  if (effective.auto_renew) {
    const urgency: ExpiryUrgency =
      daysLeft >= 0 && daysLeft <= remindDaysBefore ? 'auto_renew_soon' : 'normal';
    return { effective, daysLeft, urgency, needsAttention: urgency !== 'normal' };
  }
  let urgency: ExpiryUrgency = 'normal';
  if (daysLeft < 0) urgency = 'expired';
  else if (daysLeft <= remindDaysBefore) urgency = 'due_soon';
  return { effective, daysLeft, urgency, needsAttention: urgency !== 'normal' };
}

export type ParseExpiryResult =
  | { ok: true; value: ServerExpiry | null }
  | { ok: false; error: string };

export function parseServerExpiryInput(value: unknown): ParseExpiryResult {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: '无效的到期配置格式' };
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(['expires_at', 'auto_renew', 'renew_cycle', 'anchor_day']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) {
    return { ok: false, error: '到期配置包含不支持的字段' };
  }
  const rawDate = typeof obj.expires_at === 'string' ? obj.expires_at.trim() : '';
  if (!rawDate) {
    return { ok: true, value: null };
  }
  if (!isValidIsoDate(rawDate)) {
    return { ok: false, error: '到期日期格式无效，请使用 YYYY-MM-DD' };
  }
  const autoRenew = obj.auto_renew === true;
  let renewCycle: RenewCycle | null = null;
  if (autoRenew) {
    if (obj.renew_cycle === undefined || obj.renew_cycle === null || obj.renew_cycle === '') {
      renewCycle = 'monthly';
    } else if (isValidRenewCycle(obj.renew_cycle)) {
      renewCycle = obj.renew_cycle;
    } else {
      return { ok: false, error: '自动续期周期无效' };
    }
  } else if (obj.renew_cycle !== undefined && obj.renew_cycle !== null && obj.renew_cycle !== '') {
    if (!isValidRenewCycle(obj.renew_cycle)) {
      return { ok: false, error: '自动续期周期无效' };
    }
  }
  const parsedDate = parseIsoDate(rawDate);
  return {
    ok: true,
    value: {
      expires_at: rawDate,
      auto_renew: autoRenew,
      renew_cycle: renewCycle,
      anchor_day: parsedDate.day,
    },
  };
}

/**
 * Validate Telegram Bot API token format. Strict character class prevents path injection
 * into `https://api.telegram.org/bot<token>/sendMessage`.
 */
export function validateTelegramBotToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{5,16}:[A-Za-z0-9_-]{20,128}$/.test(trimmed)) return null;
  return trimmed;
}

export function validateTelegramChatId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/.test(trimmed)) return null;
  return trimmed;
}

const FEISHU_ALLOWED_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const FEISHU_HOOK_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{8,128}$/;

/**
 * Strictly validate an official Feishu / Lark custom bot webhook URL.
 * Rejects non-HTTPS, non-official hosts, custom ports, credentials, query strings, and fragments.
 */
export function validateFeishuWebhookUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    if (!FEISHU_ALLOWED_HOSTS.has(host)) return null;
    if (!FEISHU_HOOK_PATH_RE.test(parsed.pathname)) return null;
    if (parsed.search || parsed.hash) return null;
    return `https://${host}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function validateFeishuSecret(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

export function maskSecretLast4(value: string): string {
  return value.length >= 4 ? value.slice(-4) : value;
}

export function maskFeishuWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const key = parsed.pathname.split('/').pop() ?? '';
    const tail = key.length >= 4 ? key.slice(-4) : key;
    return `https://${parsed.hostname.toLowerCase()}/.../••••${tail}`;
  } catch {
    return '••••';
  }
}

export function defaultReminderSummary(): ExpiryReminderSettingsSummary {
  return {
    channel: 'none',
    remind_days_before: DEFAULT_REMIND_DAYS_BEFORE,
    timezone: DEFAULT_REMINDER_TIMEZONE,
    locale: 'zh-CN',
    telegram_bot_token_last4: null,
    telegram_chat_id: null,
    feishu_webhook_hint: null,
    feishu_has_secret: false,
    last_sent_at: null,
    last_error: null,
    updated_at: null,
  };
}
