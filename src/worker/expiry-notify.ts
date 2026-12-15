import {
  type ExpiryLocale,
  type ExpiryTargetKind,
  type RenewCycle,
  validateFeishuSecret,
  validateFeishuWebhookUrl,
  validateTelegramBotToken,
  validateTelegramChatId,
} from '../server-expiry-schema';

export interface ExpiryNotificationItem {
  kind: ExpiryTargetKind;
  name: string;
  expires_at: string;
  daysLeft: number;
  auto_renew: boolean;
  renew_cycle: RenewCycle | null;
}

export type ExpiryNotificationTarget =
  | {
      channel: 'telegram';
      botToken: string;
      chatId: string;
    }
  | {
      channel: 'feishu';
      webhookUrl: string;
      secret?: string;
    };

export interface ExpirySendResult {
  ok: boolean;
  error?: string;
}

const NOTIFY_TIMEOUT_MS = 10_000;

interface CopyPack {
  reminderTitle: (count: number) => string;
  manualHeading: (count: number) => string;
  autoRenewHeading: (count: number) => string;
  kindLabel: (kind: ExpiryTargetKind) => string;
  cycleLabel: (cycle: RenewCycle) => string;
  manualStatus: (daysLeft: number) => string;
  autoRenewStatus: (daysLeft: number) => string;
  testTitle: string;
  testBody: string;
  footerNote: string;
}

const COPY: Record<ExpiryLocale, CopyPack> = {
  'zh-CN': {
    reminderTitle: (count) => `CloudSSH 服务器到期提醒（${count} 台）`,
    manualHeading: (count) => `⚠️ 即将到期 · 需手动续费（${count}）`,
    autoRenewHeading: (count) => `🔄 即将自动续费 · 扣费提醒（${count}）`,
    kindLabel: (kind) => (kind === 'rdp' ? 'Windows Server' : 'Linux'),
    cycleLabel: (cycle) => (cycle === 'yearly' ? '按年' : cycle === 'quarterly' ? '按季' : '按月'),
    manualStatus: (days) =>
      days < 0 ? `已过期 ${Math.abs(days)} 天` : days === 0 ? '今日到期' : days === 1 ? '明日到期' : `${days} 天后到期`,
    autoRenewStatus: (days) =>
      days === 0 ? '今日自动续费' : days === 1 ? '明日自动续费' : `${days} 天后自动续费`,
    testTitle: 'CloudSSH 到期提醒测试',
    testBody: '你的服务器到期提醒通道已连通。后续有服务器临近到期或自动续费时，将通过此渠道发送汇总通知。',
    footerNote: '为保护隐私，本通知不包含服务器地址与登录凭据。',
  },
  'zh-TW': {
    reminderTitle: (count) => `CloudSSH 伺服器到期提醒（${count} 台）`,
    manualHeading: (count) => `⚠️ 即將到期 · 需手動續費（${count}）`,
    autoRenewHeading: (count) => `🔄 即將自動續期 · 扣款提醒（${count}）`,
    kindLabel: (kind) => (kind === 'rdp' ? 'Windows Server' : 'Linux'),
    cycleLabel: (cycle) => (cycle === 'yearly' ? '按年' : cycle === 'quarterly' ? '按季' : '按月'),
    manualStatus: (days) =>
      days < 0 ? `已過期 ${Math.abs(days)} 天` : days === 0 ? '今日到期' : days === 1 ? '明日到期' : `${days} 天後到期`,
    autoRenewStatus: (days) =>
      days === 0 ? '今日自動續期' : days === 1 ? '明日自動續期' : `${days} 天後自動續期`,
    testTitle: 'CloudSSH 到期提醒測試',
    testBody: '你的伺服器到期提醒通道已連通。後續有伺服器臨近到期或自動續期時，將透過此管道發送彙總通知。',
    footerNote: '為保護隱私，本通知不包含伺服器位址與登入憑證。',
  },
  'en-US': {
    reminderTitle: (count) => `CloudSSH Server Expiry Reminder (${count})`,
    manualHeading: (count) => `⚠️ Expiring Soon · Manual Renewal (${count})`,
    autoRenewHeading: (count) => `🔄 Auto-Renewing Soon · Billing Alert (${count})`,
    kindLabel: (kind) => (kind === 'rdp' ? 'Windows Server' : 'Linux'),
    cycleLabel: (cycle) => (cycle === 'yearly' ? 'Yearly' : cycle === 'quarterly' ? 'Quarterly' : 'Monthly'),
    manualStatus: (days) =>
      days < 0
        ? `Expired ${Math.abs(days)}d ago`
        : days === 0
          ? 'Expires today'
          : days === 1
            ? 'Expires tomorrow'
            : `Expires in ${days}d`,
    autoRenewStatus: (days) =>
      days === 0
        ? 'Auto-renews today'
        : days === 1
          ? 'Auto-renews tomorrow'
          : `Auto-renews in ${days}d`,
    testTitle: 'CloudSSH Expiry Reminder Test',
    testBody:
      'Your server expiry notification channel is connected. Upcoming expiry and auto-renewal summaries will be delivered here.',
    footerNote: 'Host addresses and credentials are omitted for privacy.',
  },
};

function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeFeishuMarkdown(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/([\\*_~`[\]()<>#])/g, '\\$1');
}

function sanitizeSecretText(message: string, secrets: string[]): string {
  let clean = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      clean = clean.replaceAll(secret, '***');
    }
  }
  return clean.slice(0, 200);
}

function sortItems(items: readonly ExpiryNotificationItem[]): {
  manual: ExpiryNotificationItem[];
  autoRenew: ExpiryNotificationItem[];
} {
  const manual = items
    .filter((item) => !item.auto_renew)
    .sort((a, b) => a.daysLeft - b.daysLeft || a.name.localeCompare(b.name));
  const autoRenew = items
    .filter((item) => item.auto_renew)
    .sort((a, b) => a.daysLeft - b.daysLeft || a.name.localeCompare(b.name));
  return { manual, autoRenew };
}

export function formatTelegramReminderMessage(
  items: readonly ExpiryNotificationItem[],
  locale: ExpiryLocale
): string {
  const copy = COPY[locale];
  const { manual, autoRenew } = sortItems(items);
  const lines: string[] = [`<b>${escapeTelegramHtml(copy.reminderTitle(items.length))}</b>`];

  if (manual.length > 0) {
    lines.push('', `<b>${escapeTelegramHtml(copy.manualHeading(manual.length))}</b>`);
    for (const item of manual) {
      const status = copy.manualStatus(item.daysLeft);
      lines.push(
        `• <b>${escapeTelegramHtml(item.name)}</b> (${escapeTelegramHtml(copy.kindLabel(item.kind))}) — ${escapeTelegramHtml(status)} (${item.expires_at})`
      );
    }
  }

  if (autoRenew.length > 0) {
    lines.push('', `<b>${escapeTelegramHtml(copy.autoRenewHeading(autoRenew.length))}</b>`);
    for (const item of autoRenew) {
      const status = copy.autoRenewStatus(item.daysLeft);
      const cycle = item.renew_cycle ? ` · ${copy.cycleLabel(item.renew_cycle)}` : '';
      lines.push(
        `• <b>${escapeTelegramHtml(item.name)}</b> (${escapeTelegramHtml(copy.kindLabel(item.kind))}) — ${escapeTelegramHtml(status)} (${item.expires_at}${escapeTelegramHtml(cycle)})`
      );
    }
  }

  lines.push('', `<i>${escapeTelegramHtml(copy.footerNote)}</i>`);
  return lines.join('\n');
}

export function formatFeishuReminderCard(
  items: readonly ExpiryNotificationItem[],
  locale: ExpiryLocale
): Record<string, unknown> {
  const copy = COPY[locale];
  const { manual, autoRenew } = sortItems(items);
  const sections: string[] = [];

  if (manual.length > 0) {
    const lines = [`**${copy.manualHeading(manual.length)}**`];
    for (const item of manual) {
      const status = copy.manualStatus(item.daysLeft);
      lines.push(
        `- **${escapeFeishuMarkdown(item.name)}** (${copy.kindLabel(item.kind)}) · ${status} (${item.expires_at})`
      );
    }
    sections.push(lines.join('\n'));
  }

  if (autoRenew.length > 0) {
    const lines = [`**${copy.autoRenewHeading(autoRenew.length)}**`];
    for (const item of autoRenew) {
      const status = copy.autoRenewStatus(item.daysLeft);
      const cycle = item.renew_cycle ? ` · ${copy.cycleLabel(item.renew_cycle)}` : '';
      lines.push(
        `- **${escapeFeishuMarkdown(item.name)}** (${copy.kindLabel(item.kind)}) · ${status} (${item.expires_at}${cycle})`
      );
    }
    sections.push(lines.join('\n'));
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: manual.length > 0 ? 'orange' : 'blue',
      title: {
        tag: 'plain_text',
        content: copy.reminderTitle(items.length),
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: sections.join('\n\n'),
      },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: copy.footerNote }],
      },
    ],
  };
}

/**
 * Compute official Feishu custom bot webhook signature:
 * HMAC-SHA256 with key = `${timestamp}\n${secret}` over an empty message, Base64-encoded.
 */
export async function computeFeishuSignature(
  secret: string,
  nowMs = Date.now()
): Promise<{ timestamp: string; sign: string }> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const keyBytes = new TextEncoder().encode(`${timestamp}\n${secret}`);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, new Uint8Array(0));
  let binary = '';
  for (const byte of new Uint8Array(signature)) {
    binary += String.fromCharCode(byte);
  }
  return { timestamp, sign: btoa(binary) };
}

async function sendTelegramHtml(
  botToken: string,
  chatId: string,
  htmlText: string,
  fetchFn: typeof fetch
): Promise<ExpirySendResult> {
  const validToken = validateTelegramBotToken(botToken);
  const validChat = validateTelegramChatId(chatId);
  if (!validToken || !validChat) {
    return { ok: false, error: 'Invalid Telegram Bot Token or Chat ID' };
  }

  const endpoint = `https://api.telegram.org/bot${validToken}/sendMessage`;
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: validChat,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      return { ok: false, error: 'Telegram endpoint redirected unexpectedly' };
    }

    const body = (await response.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
    } | null;

    if (!response.ok || body?.ok !== true) {
      const detail = body?.description || `HTTP ${response.status}`;
      return { ok: false, error: sanitizeSecretText(`Telegram error: ${detail}`, [validToken]) };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeSecretText(`Telegram request failed: ${msg}`, [validToken]) };
  }
}

async function sendFeishuCard(
  webhookUrl: string,
  card: Record<string, unknown>,
  secret: string | undefined,
  fetchFn: typeof fetch,
  nowMs = Date.now()
): Promise<ExpirySendResult> {
  const validUrl = validateFeishuWebhookUrl(webhookUrl);
  if (!validUrl) {
    return { ok: false, error: 'Invalid Feishu Webhook URL' };
  }
  const cleanSecret = secret ? validateFeishuSecret(secret) : null;
  if (secret && !cleanSecret) {
    return { ok: false, error: 'Invalid Feishu signing secret' };
  }

  const payload: Record<string, unknown> = {
    msg_type: 'interactive',
    card,
  };
  if (cleanSecret) {
    const { timestamp, sign } = await computeFeishuSignature(cleanSecret, nowMs);
    payload.timestamp = timestamp;
    payload.sign = sign;
  }

  const secretsToScrub = [validUrl, validUrl.split('/').pop() ?? '', cleanSecret ?? ''];
  try {
    const response = await fetchFn(validUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      return { ok: false, error: 'Feishu endpoint redirected unexpectedly' };
    }

    const body = (await response.json().catch(() => null)) as {
      code?: number;
      msg?: string;
      StatusCode?: number;
      StatusMessage?: string;
    } | null;

    const code = body?.code ?? body?.StatusCode;
    if (!response.ok || (code !== undefined && code !== 0)) {
      const detail = body?.msg || body?.StatusMessage || `HTTP ${response.status}`;
      return { ok: false, error: sanitizeSecretText(`Feishu error: ${detail}`, secretsToScrub) };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeSecretText(`Feishu request failed: ${msg}`, secretsToScrub) };
  }
}

export async function sendExpiryReminderNotification(
  target: ExpiryNotificationTarget,
  items: readonly ExpiryNotificationItem[],
  locale: ExpiryLocale,
  fetchFn: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<ExpirySendResult> {
  if (items.length === 0) return { ok: true };
  if (target.channel === 'telegram') {
    const text = formatTelegramReminderMessage(items, locale);
    return sendTelegramHtml(target.botToken, target.chatId, text, fetchFn);
  }
  const card = formatFeishuReminderCard(items, locale);
  return sendFeishuCard(target.webhookUrl, card, target.secret, fetchFn, nowMs);
}

export async function sendExpiryTestNotification(
  target: ExpiryNotificationTarget,
  locale: ExpiryLocale,
  fetchFn: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<ExpirySendResult> {
  const copy = COPY[locale];
  if (target.channel === 'telegram') {
    const text = `<b>${escapeTelegramHtml(copy.testTitle)}</b>\n\n${escapeTelegramHtml(copy.testBody)}`;
    return sendTelegramHtml(target.botToken, target.chatId, text, fetchFn);
  }
  const card = {
    config: { wide_screen_mode: true },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: copy.testTitle },
    },
    elements: [{ tag: 'markdown', content: copy.testBody }],
  };
  return sendFeishuCard(target.webhookUrl, card, target.secret, fetchFn, nowMs);
}
