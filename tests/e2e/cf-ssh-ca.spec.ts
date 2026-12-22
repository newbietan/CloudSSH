import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

test('非 Access 隐藏 Cloudflare CA，Access 模式下显示徽章并阻止空表单签发', async ({ page }) => {
  let authMode: 'anonymous' | 'cf_access' = 'anonymous';
  await page.route('**/api/config', (route) => route.fulfill({ json: {
    turnstileEnabled: false, sitekey: '', githubAuthEnabled: true, githubAuthRequired: false,
    sshSharingEnabled: false, authMode, cfAccessEmail: 'alice@company.com',
  } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401, json: { error: 'Unauthorized' } }));

  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#auth-tab-cf-ca')).toBeHidden();
  await expect(page.locator('#auth-cf-ca-section')).toBeHidden();

  authMode = 'cf_access';
  await page.reload();
  await page.click('#auth-tab-cf-ca');
  await expect(page.locator('#auth-cf-ca-section')).toBeVisible();
  await expect(page.locator('#auth-password-section')).toBeHidden();
  await expect(page.locator('#auth-key-section')).toBeHidden();
  const teamInput = page.locator('#cf-ca-team');
  await expect(teamInput).toHaveValue('');
  await teamInput.fill('my-org');
  await expect(page.locator('#cf-ca-access-badge')).toContainText('alice@company.com');

  let signCalled = false;
  await page.route('**/api/cf-ssh-ca/sign', () => { signCalled = true; });
  await page.click('#connect-btn');
  expect(signCalled).toBe(false);
});

test('服务器列表：支持配置与保存 Cloudflare SSH CA 认证模式并展示 CF CA 徽章', async ({ page }) => {
  await page.route('**/api/config', (route) => route.fulfill({ json: {
    turnstileEnabled: false, sitekey: '', githubAuthEnabled: true, githubAuthRequired: false,
    sshSharingEnabled: false, authMode: 'cf_access',
  } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: {
    id: 1, github_id: 1, username: 'alice', avatar_url: '',
  } }));
  await page.route('**/api/servers', (route) => route.request().method() === 'GET' ? route.fulfill({ json: [{
    id: 1, user_id: 1, name: 'Production Node', host: 'node1.example.com', port: 22, username: 'root',
    auth_method: 'publickey', cf_ssh_ca_team: 'my-org', tags: ['prod'], region: null, inferred_hint: null,
    created_at: '', updated_at: '',
  }] }) : route.fallback());

  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#user-space-section')).toBeVisible();
  const card = page.locator('#card-1');
  await expect(card).toContainText('CF CA');
  await card.locator('#edit-1').click();
  await expect(page.locator('#server-modal')).toBeVisible();
  await expect(page.locator('#modal-auth-tab-cf-ca')).toHaveClass(/auth-tab-active/);
  await expect(page.locator('#modal-cf-ca-section')).toBeVisible();
  await expect(page.locator('#server-cf-ca-team')).toHaveValue('my-org');
});

async function openCaForm(page: Page): Promise<void> {
  await page.route('**/api/config', route => route.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: false, githubAuthRequired: false, authMode: 'cf_access',
  } }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 401, json: { error: 'Unauthorized' } }));
  await page.route('**/api/known-hosts?**', route => route.request().method() === 'GET'
    ? route.fulfill({ status: 401, json: { error: 'Unauthorized' } }) : route.fallback());
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#auth-tab-cf-ca')).toBeVisible();
  await page.locator('#host').fill('ssh.example.com');
  await page.locator('#username').fill('developer');
  await page.locator('#auth-tab-cf-ca').click();
  await page.locator('#cf-ca-team').fill('my-org');
}

test('CA 签发禁止重复提交，修改主机/模式丢弃迟到证书，正常签发只开一连接且不写历史', async ({ page }) => {
  let release: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  let cert = 'late-certificate';
  let signRequests = 0;
  const configs: Array<Record<string, unknown>> = [];
  await page.route('**/api/cf-ssh-ca/sign', async route => {
    expect(route.request().method()).toBe('POST');
    signRequests++;
    if (gate) await gate;
    await route.fulfill({ json: { certificate: cert } });
  });
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const message = JSON.parse(data);
      if (message.host) {
        configs.push(message);
        socket.send(JSON.stringify({ type: 'status', event: 'auth_success', message: '' }));
        socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
      }
    });
  });

  await openCaForm(page);
  await expect(page.locator('#remember-me')).toBeHidden();

  for (const changed of ['host', 'mode'] as const) {
    gate = new Promise<void>(resolve => { release = resolve; });
    const prevSigns = signRequests;
    await page.locator('#connect-btn').click();
    await expect.poll(() => signRequests).toBe(prevSigns + 1);
    await expect(page.locator('#connect-btn')).toBeDisabled();
    await page.locator('#connection-form').evaluate(form => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    if (changed === 'mode') {
      await page.locator('#auth-tab-password').click();
      await page.locator('#auth-tab-cf-ca').click();
    } else {
      await page.locator('#host').fill('changed.example.com');
    }
    const response = page.waitForResponse('**/api/cf-ssh-ca/sign');
    release!();
    await response;
    await expect(page.locator('#connect-btn')).toBeEnabled();
    await expect(page.locator('#auth-section')).toBeVisible();
    expect(signRequests).toBe(prevSigns + 1);
    expect(configs).toHaveLength(0);
  }

  // Normal issue opens one connection and never writes history or local-saved entries.
  gate = null;
  cert = 'short-lived-certificate';
  await page.locator('#host').fill('ssh.example.com');
  await page.locator('#connect-btn').click();
  await expect.poll(() => configs.length).toBe(1);
  expect(signRequests).toBe(3);
  expect(configs[0]).toMatchObject({ authMethod: 'publickey', certificate: 'short-lived-certificate' });
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_recent_connections'))).toBeNull();
  await expect(page.locator('#recent-connections-section')).toBeHidden();
});
