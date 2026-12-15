import { expect, test } from './fixtures';
import { addDaysIso, todayIsoInTimezone } from '../../src/server-expiry-schema';

function browserTodayIso(): string {
  try {
    return todayIsoInTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return todayIsoInTimezone('UTC');
  }
}

test('Linux 与 Windows 服务器到期高亮、汇总筛选、按到期排序与开关自动续期配置', async ({ page }) => {
  const today = browserTodayIso();
  const tomorrow = addDaysIso(today, 1);
  const inThreeDays = addDaysIso(today, 3);
  const expiredYesterday = addDaysIso(today, -1);
  const rdpId = '12345678-1234-1234-1234-123456789abc';

  let sshRows = [
    {
      id: 1,
      user_id: 1,
      name: 'Alpha-Manual-Soon',
      host: '203.0.113.10',
      port: 22,
      username: 'root',
      auth_method: 'password',
      tags: ['prod'],
      expiry: { expires_at: tomorrow, auto_renew: false, renew_cycle: null, anchor_day: Number(tomorrow.slice(8)) },
      created_at: '',
      updated_at: '',
    },
    {
      id: 2,
      user_id: 1,
      name: 'Beta-Expired',
      host: '203.0.113.11',
      port: 22,
      username: 'root',
      auth_method: 'password',
      tags: [],
      expiry: { expires_at: expiredYesterday, auto_renew: false, renew_cycle: null, anchor_day: Number(expiredYesterday.slice(8)) },
      created_at: '',
      updated_at: '',
    },
    {
      id: 3,
      user_id: 1,
      name: 'Gamma-Normal',
      host: '203.0.113.12',
      port: 22,
      username: 'root',
      auth_method: 'password',
      tags: [],
      expiry: { expires_at: inThreeDays, auto_renew: false, renew_cycle: null, anchor_day: Number(inThreeDays.slice(8)) },
      created_at: '',
      updated_at: '',
    },
  ];

  let rdpRows = [
    {
      id: rdpId,
      revision: 1,
      name: 'Win-AutoRenew',
      host: '93.184.215.14',
      port: 3389,
      route: 'direct',
      tags: [],
      username: 'Administrator',
      hasLogin: true,
      hasAccessToken: false,
      fingerprint: null,
      last_connected_at: null,
      created_at: 1,
      updated_at: 1,
      expiry: { expires_at: tomorrow, auto_renew: true, renew_cycle: 'monthly', anchor_day: Number(tomorrow.slice(8)) },
    },
  ];

  let reminderSettings: Record<string, unknown> = {
    channel: 'none',
    remind_days_before: 1,
    timezone: 'UTC',
    locale: 'zh-CN',
    telegram_bot_token_last4: null,
    telegram_chat_id: null,
    feishu_webhook_hint: null,
    feishu_has_secret: false,
    last_sent_at: null,
    last_error: null,
    updated_at: null,
  };

  const sshUpdates: Array<Record<string, unknown>> = [];
  const rdpUpdates: Array<Record<string, unknown>> = [];
  const reminderPuts: Array<Record<string, unknown>> = [];
  const reminderTests: Array<Record<string, unknown>> = [];

  await page.route('**/api/config', (route) =>
    route.fulfill({
      json: {
        authMode: 'github',
        githubAuthEnabled: true,
        githubAuthRequired: true,
        turnstileEnabled: false,
        rdpEnabled: true,
      },
    })
  );
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: null } })
  );
  await page.route('**/api/servers', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: sshRows });
    return route.fallback();
  });
  await page.route('**/api/servers/1', (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sshUpdates.push(body);
    sshRows = sshRows.map((row) =>
      row.id === 1 ? { ...row, expiry: body.expiry as typeof row.expiry } : row
    );
    return route.fulfill({ json: sshRows[0] });
  });
  await page.route('**/api/rdp/profiles', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { profiles: rdpRows } });
    return route.fallback();
  });
  await page.route(`**/api/rdp/profiles/${rdpId}/login-identity`, (route) =>
    route.fulfill({ json: { revision: 1, username: 'Administrator', domain: '' } })
  );
  await page.route(`**/api/rdp/profiles/${rdpId}`, (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    rdpUpdates.push(body);
    rdpRows = rdpRows.map((row) =>
      row.id === rdpId ? { ...row, expiry: body.expiry as typeof row.expiry } : row
    );
    return route.fulfill({ json: rdpRows[0] });
  });
  await page.route('**/api/user/expiry-reminders', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: reminderSettings });
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    reminderPuts.push(body);
    reminderSettings = {
      ...reminderSettings,
      channel: body.channel,
      remind_days_before: body.remind_days_before ?? 1,
      timezone: body.timezone ?? 'UTC',
      locale: body.locale ?? 'zh-CN',
      telegram_bot_token_last4: body.channel === 'telegram' ? '7890' : null,
      telegram_chat_id: body.channel === 'telegram' ? body.telegram_chat_id : null,
      feishu_webhook_hint: body.channel === 'feishu' ? 'https://open.feishu.cn/.../••••ef01' : null,
      feishu_has_secret: body.channel === 'feishu' && Boolean(body.feishu_secret),
    };
    return route.fulfill({ json: reminderSettings });
  });
  await page.route('**/api/user/expiry-reminders/test', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    reminderTests.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { success: true, sentAt: Date.now() } });
  });

  await page.goto('/?lang=zh-CN');

  // 3 servers need attention at default 1-day threshold: Beta-Expired, Alpha-Manual-Soon, Win-AutoRenew.
  const banner = page.locator('#server-expiry-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('3');
  await expect(banner.locator('button')).toHaveCount(1);
  await expect(banner.locator('#server-expiry-banner-filter')).toHaveText('查看');

  // Distinct highlight classes on Linux and Windows cards.
  await expect(page.locator('#card-1')).toHaveClass(/server-card--expiry-soon/);
  await expect(page.locator('#card-1')).toContainText('明日到期');
  await expect(page.locator('#card-2')).toHaveClass(/server-card--expiry-expired/);
  await expect(page.locator('#card-2')).toContainText('已过期 1 天');
  await expect(page.locator('#card-3')).not.toHaveClass(/server-card--expiry-/);
  await expect(page.locator(`#rdp-card-${rdpId}`)).toHaveClass(/server-card--expiry-auto/);
  await expect(page.locator(`#rdp-card-${rdpId}`)).toContainText('明日自动续费');

  // Banner filter toggles to show only alert cards (hiding Gamma-Normal).
  await page.locator('#server-expiry-banner-filter').click();
  await expect(page.locator('#card-3')).toHaveCount(0);
  await expect(page.locator('#card-1')).toBeVisible();
  await expect(page.locator(`#rdp-card-${rdpId}`)).toBeVisible();
  await page.locator('#server-expiry-banner-filter').click();
  await expect(page.locator('#card-3')).toBeVisible();

  // Sort by expiry puts expired card first.
  await page.locator('#server-sort').selectOption('expiry');
  const firstCardId = await page.locator('#server-grid > .server-card').first().getAttribute('id');
  expect(firstCardId).toBe('card-2');

  // Edit Linux server: switch on "是否自动续期" horizontally -> cycle selector appears immediately without manual +1 buttons.
  await page.locator('#edit-1').click();
  await expect(page.locator('#server-ssh-expiry-date')).toHaveValue(tomorrow);
  await expect(page.locator('#server-ssh-expiry-section')).not.toContainText('快捷顺延');
  const sshSwitch = page.locator('#server-ssh-expiry-section').getByRole('switch', { name: '是否自动续期' });
  await expect(sshSwitch).toBeVisible();
  await expect(sshSwitch).not.toBeChecked();
  await expect(page.locator('#server-ssh-expiry-cycle-quarterly')).toBeHidden();
  // Horizontal layout on desktop: date input and auto-renew switch sit on the same row.
  const [dateBox, switchBox] = await Promise.all([
    page.locator('#server-ssh-expiry-date').boundingBox(),
    sshSwitch.boundingBox(),
  ]);
  expect(Math.abs((dateBox?.y ?? 0) - (switchBox?.y ?? 0))).toBeLessThan(20);
  await sshSwitch.click();
  await expect(sshSwitch).toBeChecked();
  await expect(page.locator('#server-ssh-expiry-cycle-quarterly')).toBeVisible();
  await page.locator('#server-ssh-expiry-cycle-quarterly').click();
  await expect(page.locator('#server-submit-btn')).toBeEnabled();
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => sshUpdates.length).toBe(1);
  expect(sshUpdates[0].expiry).toEqual({
    expires_at: tomorrow,
    auto_renew: true,
    renew_cycle: 'quarterly',
  });

  // Edit Windows Server expiry ONLY -> "ends active sessions" warning stays hidden and saves expiry cleanly.
  await page.locator(`#rdp-edit-${rdpId}`).click();
  await expect(page.locator('#server-rdp-expiry-date')).toHaveValue(tomorrow);
  await page.locator('#server-rdp-expiry-cycle-yearly').click();
  await expect(page.locator('#server-submit-btn')).toBeEnabled();
  await expect(page.locator('#server-rdp-fields').getByText('保存修改会断开')).toBeHidden();
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => rdpUpdates.length).toBe(1);
  expect(rdpUpdates[0].expiry).toEqual({
    expires_at: tomorrow,
    auto_renew: true,
    renew_cycle: 'yearly',
    anchor_day: Number(tomorrow.slice(8)),
  });

  // Open Reminder Settings modal, verify simplified copy, configure Telegram with 3-day lead, test send, and save.
  await page.locator('#expiry-reminder-btn').click();
  const modal = page.locator('#expiry-reminder-modal');
  await expect(modal).toBeVisible();
  await expect(modal).not.toContainText('AES-256-GCM');
  await expect(modal).not.toContainText('站内高亮默认开启');
  await expect(modal.locator('#expiry-reminder-timezone')).not.toContainText('09:00');
  await modal.locator('#expiry-reminder-channel').selectOption('feishu');
  await expect(modal.locator('#expiry-reminder-feishu-fields')).toContainText('仅支持飞书/Lark 官方自定义机器人地址');
  await expect(modal.locator('#expiry-reminder-feishu-fields')).not.toContainText('open.larksuite.com');
  await modal.locator('#expiry-reminder-channel').selectOption('telegram');
  await modal.locator('#expiry-reminder-lead-days').selectOption('3');
  await modal.locator('#expiry-tg-token').fill('123456789:AAH_valid-Token_1234567890');
  await modal.locator('#expiry-tg-chat-id').fill('987654321');
  await modal.locator('#expiry-reminder-test-btn').click();
  await expect.poll(() => reminderTests.length).toBe(1);
  await expect(modal.locator('#expiry-reminder-feedback')).toContainText('测试通知已发送');

  await modal.locator('#expiry-reminder-save-btn').click();
  await expect.poll(() => reminderPuts.length).toBe(1);
  expect(reminderPuts[0]).toMatchObject({
    channel: 'telegram',
    remind_days_before: 3,
    telegram_chat_id: '987654321',
  });
  await modal.locator('.app-modal__close').click();
  await expect(modal).toBeHidden();

  // With 3-day threshold now saved, Gamma-Normal (3 days out) becomes highlighted!
  await expect(page.locator('#card-3')).toHaveClass(/server-card--expiry-soon/);
  await expect(page.locator('#card-3')).toContainText('3 天后到期');
});
