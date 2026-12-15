import { describe, expect, it } from 'vitest';
import {
  addDaysIso,
  addMonthsAnchored,
  diffIsoDays,
  evaluateExpiryStatus,
  isValidIsoDate,
  localDateTimeToUtcMs,
  maskFeishuWebhookUrl,
  parseServerExpiryInput,
  resolveEffectiveExpiry,
  todayIsoInTimezone,
  validateFeishuWebhookUrl,
  validateTelegramBotToken,
  validateTelegramChatId,
} from '../src/server-expiry-schema';

describe('server-expiry-schema calendar & rollover engine', () => {
  it('validates real ISO calendar dates including leap years', () => {
    expect(isValidIsoDate('2024-02-29')).toBe(true);
    expect(isValidIsoDate('2025-02-29')).toBe(false);
    expect(isValidIsoDate('2026-04-31')).toBe(false);
    expect(isValidIsoDate('2026-12-31')).toBe(true);
    expect(isValidIsoDate('1969-12-31')).toBe(false);
    expect(isValidIsoDate('2026-1-5')).toBe(false);
    expect(isValidIsoDate('not-a-date')).toBe(false);
  });

  it('preserves billing anchor day across short months and leap years', () => {
    // Monthly on the 31st must never permanently drift to the 28th.
    expect(addMonthsAnchored('2026-01-31', 1, 31)).toBe('2026-02-28');
    expect(addMonthsAnchored('2026-02-28', 1, 31)).toBe('2026-03-31');
    expect(addMonthsAnchored('2026-03-31', 1, 31)).toBe('2026-04-30');
    expect(addMonthsAnchored('2026-04-30', 1, 31)).toBe('2026-05-31');

    // Leap-day yearly anchor recovers on the next leap year.
    expect(addMonthsAnchored('2028-02-29', 12, 29)).toBe('2029-02-28');
    expect(addMonthsAnchored('2028-02-29', 48, 29)).toBe('2032-02-29');

    expect(addDaysIso('2026-03-01', -1)).toBe('2026-02-28');
    expect(diffIsoDays('2026-12-15', '2026-12-16')).toBe(1);
    expect(diffIsoDays('2026-12-16', '2026-12-15')).toBe(-1);
  });

  it('keeps auto-renew visible on renewal day and rolls forward strictly the next day', () => {
    const monthly = {
      expires_at: '2026-01-31',
      auto_renew: true,
      renew_cycle: 'monthly' as const,
      anchor_day: 31,
    };

    // On renewal day itself: no rollover yet, status is auto_renew_soon (0 days left).
    const onDay = resolveEffectiveExpiry(monthly, '2026-01-31');
    expect(onDay.rolled).toBe(false);
    expect(onDay.expires_at).toBe('2026-01-31');

    // Next day: rolls to Feb 28 preserving anchor_day=31.
    const dayAfter = resolveEffectiveExpiry(monthly, '2026-02-01');
    expect(dayAfter.rolled).toBe(true);
    expect(dayAfter.expires_at).toBe('2026-02-28');
    expect(dayAfter.anchor_day).toBe(31);

    // Multi-month offline catchup jumps cleanly to May 31 without drifting to 28th.
    const longOffline = resolveEffectiveExpiry(monthly, '2026-05-05');
    expect(longOffline.rolled).toBe(true);
    expect(longOffline.expires_at).toBe('2026-05-31');

    // Manual renewal never auto-rolls.
    const manual = {
      expires_at: '2026-01-31',
      auto_renew: false,
      renew_cycle: null,
      anchor_day: 31,
    };
    expect(resolveEffectiveExpiry(manual, '2026-03-10').rolled).toBe(false);
  });

  it('evaluates urgency levels distinctly for manual expiry vs auto-renew', () => {
    const manualTomorrow = evaluateExpiryStatus(
      { expires_at: '2026-12-16', auto_renew: false, renew_cycle: null, anchor_day: 16 },
      '2026-12-15',
      1
    );
    expect(manualTomorrow).toMatchObject({ daysLeft: 1, urgency: 'due_soon', needsAttention: true });

    const manualExpired = evaluateExpiryStatus(
      { expires_at: '2026-12-13', auto_renew: false, renew_cycle: null, anchor_day: 13 },
      '2026-12-15',
      1
    );
    expect(manualExpired).toMatchObject({ daysLeft: -2, urgency: 'expired', needsAttention: true });

    const autoTomorrow = evaluateExpiryStatus(
      { expires_at: '2026-12-16', auto_renew: true, renew_cycle: 'monthly', anchor_day: 16 },
      '2026-12-15',
      1
    );
    expect(autoTomorrow).toMatchObject({ daysLeft: 1, urgency: 'auto_renew_soon', needsAttention: true });

    const autoThreeDays = evaluateExpiryStatus(
      { expires_at: '2026-12-18', auto_renew: true, renew_cycle: 'yearly', anchor_day: 18 },
      '2026-12-15',
      1
    );
    expect(autoThreeDays).toMatchObject({ daysLeft: 3, urgency: 'normal', needsAttention: false });

    const autoThreeDaysWithLead3 = evaluateExpiryStatus(
      { expires_at: '2026-12-18', auto_renew: true, renew_cycle: 'yearly', anchor_day: 18 },
      '2026-12-15',
      3
    );
    expect(autoThreeDaysWithLead3).toMatchObject({
      daysLeft: 3,
      urgency: 'auto_renew_soon',
      needsAttention: true,
    });
  });

  it('converts local wall-clock 09:00 accurately across timezones and DST', () => {
    // 2026-12-15 09:00 Asia/Shanghai (UTC+8) === 2026-12-15T01:00:00Z
    expect(localDateTimeToUtcMs('2026-12-15', 9, 0, 'Asia/Shanghai')).toBe(
      Date.parse('2026-12-15T01:00:00Z')
    );
    // 2026-12-15 09:00 America/New_York (EST, UTC-5) === 2026-12-15T14:00:00Z
    expect(localDateTimeToUtcMs('2026-12-15', 9, 0, 'America/New_York')).toBe(
      Date.parse('2026-12-15T14:00:00Z')
    );
    // 2026-07-15 09:00 America/New_York (EDT, UTC-4) === 2026-07-15T13:00:00Z
    expect(localDateTimeToUtcMs('2026-07-15', 9, 0, 'America/New_York')).toBe(
      Date.parse('2026-07-15T13:00:00Z')
    );
    expect(todayIsoInTimezone('Asia/Shanghai', Date.parse('2026-12-15T17:00:00Z'))).toBe('2026-12-16');
  });

  it('parses server expiry inputs and rejects invalid payloads', () => {
    expect(parseServerExpiryInput(null)).toEqual({ ok: true, value: null });
    expect(parseServerExpiryInput({ expires_at: '' })).toEqual({ ok: true, value: null });
    expect(
      parseServerExpiryInput({ expires_at: '2026-08-31', auto_renew: true, renew_cycle: 'quarterly' })
    ).toEqual({
      ok: true,
      value: { expires_at: '2026-08-31', auto_renew: true, renew_cycle: 'quarterly', anchor_day: 31 },
    });
    expect(parseServerExpiryInput({ expires_at: '2026-02-30' }).ok).toBe(false);
    expect(parseServerExpiryInput({ expires_at: '2026-08-31', extra: 1 }).ok).toBe(false);
    expect(
      parseServerExpiryInput({ expires_at: '2026-08-31', auto_renew: true, renew_cycle: 'weekly' }).ok
    ).toBe(false);
  });

  it('strictly validates Telegram and official Feishu/Lark credentials', () => {
    expect(validateTelegramBotToken('123456789:AAH_valid-Token_1234567890')).toBe(
      '123456789:AAH_valid-Token_1234567890'
    );
    expect(validateTelegramBotToken('123:short')).toBeNull();
    expect(validateTelegramBotToken('123456789:../../evil/path1234567890')).toBeNull();

    expect(validateTelegramChatId('-1001234567890')).toBe('-1001234567890');
    expect(validateTelegramChatId('@ops_alerts')).toBe('@ops_alerts');
    expect(validateTelegramChatId('not a chat')).toBeNull();

    const validFeishu = 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd-ef01-2345-6789abcdef01';
    const validLark = 'https://open.larksuite.com/open-apis/bot/v2/hook/12345678-abcd-ef01-2345-6789abcdef01';
    expect(validateFeishuWebhookUrl(validFeishu)).toBe(validFeishu);
    expect(validateFeishuWebhookUrl(validLark)).toBe(validLark);
    expect(maskFeishuWebhookUrl(validFeishu)).toBe('https://open.feishu.cn/.../••••ef01');

    // Reject non-HTTPS, non-official hosts, custom ports, query params, credentials, and wrong paths.
    for (const bad of [
      'http://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd',
      'https://evil.example.com/open-apis/bot/v2/hook/12345678-abcd',
      'https://open.feishu.cn:8443/open-apis/bot/v2/hook/12345678-abcd',
      'https://user:pass@open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd',
      'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd?foo=bar',
      'https://open.feishu.cn/open-apis/other/12345678-abcd',
      'https://127.0.0.1/open-apis/bot/v2/hook/12345678-abcd',
    ]) {
      expect(validateFeishuWebhookUrl(bad)).toBeNull();
    }
  });
});
