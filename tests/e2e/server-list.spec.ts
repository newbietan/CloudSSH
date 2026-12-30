import { expect, test } from './fixtures';

const servers = Array.from({ length: 30 }, (_, index) => ({
  id: index + 1,
  user_id: 1,
  name: `Server ${String(index + 1).padStart(2, '0')}`,
  host: index === 0 ? '203.0.113.42' : `host-${index + 1}.example.com`,
  port: 22,
  username: 'deploy',
  auth_method: 'publickey',
  region: null,
  inferred_hint: 'apac',
  os: index === 0 ? 'ubuntu' : null,
  tags: index === 0 ? ['production', 'apac', 'Canary "Blue"'] :
    index === 2 ? [] : index % 2 === 0 ? ['production', 'apac'] : ['staging'],
  created_at: '',
  updated_at: '',
}));

test.beforeEach(async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 1, github_id: 1, username: 'tester', avatar_url: '' }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(servers) })
  );
});

test('SSH new-tab picker excludes Windows without losing the first shell or changing normal User Space', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const windows = {
    id: '12345678-1234-1234-1234-123456789abc', revision: 1, name: 'A Windows desk', host: 'win.example',
    route: 'direct', tags: ['desktop-only'], hasLogin: true, hasAccessToken: false, fingerprint: null,
    expiry: { expires_at: '2025-01-01', auto_renew: false, renew_cycle: null, anchor_day: 1 },
  };
  let profileReads = 0;
  await page.route('**/api/config', route => route.fulfill({ json: {
    authMode: 'github', githubAuthEnabled: true, githubAuthRequired: true, turnstileEnabled: false, rdpEnabled: true,
  } }));
  await page.route('**/api/servers', route => route.fulfill({ json: servers.slice(0, 6) }));
  await page.route('**/api/rdp/profiles', route => {
    profileReads++;
    return route.fulfill({ json: { profiles: [windows] } });
  });
  await page.route('**/api/servers/*/connect', route => route.fulfill({
    json: { wsUrl: new URL('/api/ssh?token=test', page.url()).toString().replace(/^http/, 'ws') },
  }));
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: msg.id }));
    });
    socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
  });
  await page.goto('/?lang=en-US');
  await page.selectOption('#server-sort', 'name');
  const desktop = page.locator('#rdp-card-' + windows.id);
  const desktopTag = page.locator('#server-tag-filter option[value="desktop-only"]');
  const tabs = page.locator('#tab-bar .tab-item');
  await expect(desktop).toBeVisible();
  await expect(desktopTag).toHaveCount(1);
  await expect(page.locator('#server-expiry-banner')).toBeVisible();
  await expect(page.locator('#server-pagination')).toBeVisible();
  await page.click('#card-1 .server-connect-button');
  await expect(tabs.first().locator('.tab-dot-connected')).toBeAttached();
  const original = await tabs.first().getAttribute('data-tab-id');
  const initialReads = profileReads;
  await page.click('#new-tab-btn');
  await expect(desktop).toHaveCount(0);
  await expect(desktopTag).toHaveCount(0);
  await expect(page.locator('#server-expiry-banner')).toBeHidden();
  await expect(page.locator('#server-pagination')).toBeHidden();
  await expect(page.locator('#card-6')).toBeVisible();
  await page.fill('#server-search', 'Windows');
  await expect(page.locator('#server-search-empty')).toBeVisible();
  await page.fill('#server-search', '');
  await page.click('#add-server-btn');
  await expect(page.locator('#server-kind-windows')).toBeHidden();
  await page.click('#modal-close-btn');
  await page.click('#back-to-terminal-btn');
  await expect(tabs.first()).toHaveAttribute('data-tab-id', original!);
  await page.click('#new-tab-btn');
  await page.click('#card-2 .server-connect-button');
  await expect(tabs.locator('.tab-dot-connected')).toHaveCount(2);
  expect(profileReads).toBe(initialReads);
  await tabs.last().locator('.tab-close').click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs).toHaveAttribute('data-tab-id', original!);
  await tabs.locator('.tab-close').click();
  await expect(desktop).toBeVisible();
  await expect(desktopTag).toHaveCount(1);
  await expect(page.locator('#server-expiry-banner')).toBeVisible();
  await page.click('#add-server-btn');
  await expect(page.locator('#server-kind-windows')).toBeVisible();
});

test('list retries distinguish missing and stale data; authorization failure clears both card types', async ({ page }) => {
  let sshStatus = 503, windowsStatus = 503, sshGets = 0;
  const windows = { id: '12345678-1234-1234-1234-123456789abc', revision: 1, name: 'Windows desk', host: '8.8.8.8',
    route: 'direct', tags: [], hasLogin: true, hasAccessToken: false, fingerprint: null };
  await page.route('**/api/config', r => r.request().method() === 'GET' ? r.fulfill({ json: {
    authMode: 'github', githubAuthEnabled: true, githubAuthRequired: true, turnstileEnabled: false, rdpEnabled: true,
  } }) : r.fallback());
  await page.route('**/api/servers', r => {
    if (r.request().method() !== 'GET') return r.fallback();
    sshGets++;
    return r.fulfill({ status: sshStatus, json: sshStatus === 200 ? [servers[0]] : {} });
  });
  await page.route('**/api/rdp/profiles', r => r.request().method() === 'GET'
    ? r.fulfill({ status: windowsStatus, json: { profiles: [windows] } }) : r.fallback());
  await page.route('**/api/servers/1', r => r.request().method() === 'PUT' ? r.fulfill({ json: servers[0] }) : r.fallback());
  await page.goto('/?lang=en-US');
  const note = page.locator('#server-list-notice'), retry = page.locator('#server-list-retry');
  await expect(note).toContainText('Could not load the SSH list');
  await expect(note).toContainText('Could not load the Windows list');
  await expect(page.locator('#empty-state')).toBeHidden();
  sshStatus = 200;
  await retry.click();
  await expect(page.locator('#card-1')).toBeVisible();
  await expect(note).not.toContainText('SSH');
  windowsStatus = 200;
  const validSshGets = sshGets;
  await retry.click();
  await expect(note).toBeHidden();
  expect(sshGets).toBe(validSshGets);
  const desktop = page.locator('#rdp-card-' + windows.id);
  await expect(desktop).toBeVisible();

  // Saving an SSH edit refreshes the real combined server list.
  sshStatus = windowsStatus = 503;
  await page.locator('#edit-1').click();
  await page.locator('#server-name').fill('Edited before refresh failure');
  await page.locator('#server-submit-btn').click();
  await expect(note).toContainText('Could not refresh SSH. Showing the last list.');
  await expect(note).toContainText('Could not refresh Windows. Showing the last list.');
  await expect(page.locator('#card-1')).toBeVisible();
  await expect(desktop).toBeVisible();
  sshStatus = 401;
  windowsStatus = 200;
  await retry.click();
  await expect(note).toContainText('Access could not be verified');
  await expect(desktop).toHaveCount(0);
  await expect(page.locator('#card-1')).toHaveCount(0);
  await expect(page.locator('#empty-state')).toBeHidden();
});

test('none 与空密码可保存，编辑留空保留旧密码，显式勾选才能清空', async ({ page }) => {
  let rows = [servers[0]];
  const added: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  await page.route('**/api/servers', (route) => {
    const method = route.request().method();
    if (method === 'GET') return route.fulfill({ json: rows });
    if (method !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    added.push(body);
    const server = { ...servers[0], ...body, id: rows.length + 1 };
    rows.push(server);
    return route.fulfill({ status: 201, json: server });
  });
  await page.route('**/api/servers/1', (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON();
    updated.push(body);
    rows = rows.map((server) => server.id === 1 ? { ...server, auth_method: body.auth_method } : server);
    return route.fulfill({ json: rows[0] });
  });
  await page.goto('/?lang=zh-CN');
  await page.locator('#add-server-btn').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#modal-auth-tab-password')).toHaveClass(/auth-tab-active/);
  await page.locator('#server-name').fill('Username only');
  await page.locator('#server-host').fill('ssh.example.com');
  await page.locator('#server-username').fill('token-user');
  await page.locator('#server-password').fill('must-not-save');
  await page.locator('#modal-auth-tab-none').click();
  await expect(page.locator('#server-password')).toBeHidden();
  await expect(page.locator('#server-private-key')).toBeHidden();
  await expect(page.locator('#modal-none-section')).toBeVisible();
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => added.length).toBe(1);
  expect(added[0].auth_method).toBe('none');
  expect(added[0]).not.toHaveProperty('credential');
  await expect(page.locator('#card-2')).toContainText('NONE');

  await page.locator('#clone-2').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#modal-auth-tab-none')).toHaveClass(/auth-tab-active/);
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => added.length).toBe(2);
  expect(added[1].auth_method).toBe('none');
  expect(added[1]).not.toHaveProperty('credential');

  await page.locator('#edit-1').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#modal-auth-tab-key')).toHaveClass(/auth-tab-active/);
  await page.locator('#modal-auth-tab-none').click();
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => updated.length).toBe(1);
  expect(updated[0].auth_method).toBe('none');
  expect(updated[0]).not.toHaveProperty('credential');
  await expect(page.locator('#server-modal')).toBeHidden();

  await page.locator('#edit-1').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#modal-auth-tab-none')).toHaveClass(/auth-tab-active/);
  await page.locator('#modal-auth-tab-password').click();
  await expect(page.locator('#server-empty-password-option')).toBeHidden();
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => updated.length).toBe(2);
  expect(updated[1]).toMatchObject({ auth_method: 'password', credential: '' });
  await expect(page.locator('#server-modal')).toBeHidden();

  await page.locator('#edit-1').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#server-empty-password-option')).toBeVisible();
  await expect(page.locator('#server-password-hint')).toContainText('留空保留');
  await page.locator('#server-password').fill('fresh-secret');
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => updated.length).toBe(3);
  expect(updated[2]).toMatchObject({ auth_method: 'password', credential: 'fresh-secret' });
  await expect(page.locator('#server-modal')).toBeHidden();

  await page.locator('#edit-1').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#server-password')).toHaveValue('');
  await expect(page.locator('#server-submit-btn')).toBeDisabled();
  await page.locator('#server-name').fill('Rename without changing the password');
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => updated.length).toBe(4);
  expect(updated[3].auth_method).toBe('password');
  expect(updated[3]).not.toHaveProperty('credential');
  await expect(page.locator('#server-modal')).toBeHidden();

  await page.locator('#edit-1').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await page.locator('#server-empty-password').check();
  await expect(page.locator('#server-password')).toBeDisabled();
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => updated.length).toBe(5);
  expect(updated[4]).toMatchObject({ auth_method: 'password', credential: '' });
  await expect(page.locator('#server-modal')).toBeHidden();

  await page.locator('#edit-1').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#server-empty-password')).not.toBeChecked();
  await expect(page.locator('#server-password')).toBeEnabled();
  await page.locator('#modal-auth-tab-key').click();
  await page.locator('#server-submit-btn').click();
  await expect(page.locator('.app-toast').filter({ hasText: '切换认证方式后' })).toBeVisible();
  expect(updated).toHaveLength(5);
  await page.locator('#modal-close-btn').click();

  await page.locator('#add-server-btn').click();
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#server-password')).toBeEnabled();
  await expect(page.locator('#server-empty-password-option')).toBeHidden();
  await page.locator('#server-name').fill('Empty password');
  await page.locator('#server-host').fill('ssh.example.com');
  await page.locator('#server-username').fill('alice');
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => added.length).toBe(3);
  expect(added[2]).toMatchObject({ auth_method: 'password', credential: '' });
});

test('服务器网格：OS 图标、按钮底对齐、键盘复制掩码 IP、克隆预填以及筛选分页', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { (window as any).__copiedServerIP = text; } },
    });
  });
  await page.goto('/?lang=zh-CN');

  // 1. Paginated count + row action alignment across tagged and untagged cards.
  const visibleCards = page.locator('.server-card').filter({ visible: true });
  await expect(visibleCards).toHaveCount(6);
  await expect(page.locator('#server-page-info')).toContainText('30');
  const positions = await page
    .locator('.server-card:nth-child(-n+3) .server-card-actions')
    .evaluateAll(async (elements) => {
      await document.fonts.ready;
      await Promise.all(elements.flatMap((el) => el.closest('.server-card')!.getAnimations().map((a) => a.finished.catch(() => {}))));
      return elements.map((el) => {
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
      });
    });
  expect(new Set(positions.map(({ top }) => top)).size).toBe(1);
  expect(new Set(positions.map(({ bottom }) => bottom)).size).toBe(1);

  // 2. OS icon vs fallback icon.
  await expect(page.locator('.server-card').nth(0).locator('.server-os-icon')).toHaveAttribute('title', 'Ubuntu');
  await expect(page.locator('.server-card').nth(0).locator('.server-os-icon svg')).toHaveAttribute('aria-label', 'Ubuntu');
  await expect(page.locator('.server-card').nth(1).locator('.server-os-icon')).toHaveCount(0);
  await expect(page.locator('.server-card').nth(1).locator('.material-symbols-outlined').first()).toHaveText('dns');

  // 3. Keyboard copy full IP from masked button.
  const badge = page.locator('#host-badge-1');
  await expect(badge).toHaveJSProperty('tagName', 'BUTTON');
  await expect(badge).toHaveText('203.0.*.*:22');
  await badge.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__copiedServerIP)).toBe('203.0.113.42');
  await expect(page.locator('.app-toast')).toContainText('已复制服务器 IP');

  // 4. Clone prefills form with copy suffix.
  await page.locator('#clone-1').click();
  await expect(page.locator('#modal-title')).toContainText('克隆服务器');
  await expect(page.locator('#server-name')).toHaveValue('Server 01 (复制)');
  await expect(page.locator('#server-host')).toHaveValue('203.0.113.42');
  await expect(page.locator('#server-port')).toHaveValue('22');
  await expect(page.locator('#server-username')).toHaveValue('deploy');
  await page.locator('#modal-close-btn').click();

  // 5. Pagination + tag/search filtering resets page cleanly.
  await page.locator('#server-page-next').click();
  await expect(page.locator('#server-page-info')).toContainText('2');
  await page.locator('#server-tag-filter').selectOption('production');
  await expect(page.locator('.server-card')).toHaveCount(6);
  await page.locator('#server-search').fill('Server 01');
  await expect(page.locator('.server-card')).toHaveCount(1);
  await expect(page.locator('.server-card')).toContainText('#production');
  await page.locator('#server-search').clear();
  await page.locator('#server-tag-filter').selectOption('Canary "Blue"');
  await expect(page.locator('.server-card')).toHaveCount(1);
  await expect(page.locator('.server-card')).toContainText('Canary "Blue"');
});

test('分享弹窗：关闭或切换服务器清除旧链接，且转义危险分享 ID 防止模板注入', async ({ page }) => {
  await page.route('**/api/config', (route) => route.fulfill({ json: {
    authMode: 'github', githubAuthEnabled: true, githubAuthRequired: true,
    turnstileEnabled: false, sshSharingEnabled: true,
  } }));
  const url = 'https://example.test/#fixture';
  const weirdId = 'id" onclick="window.__shareXss=1" data-x=\'1';
  await page.route('**/api/servers/*/shares', (route) => route.fulfill({
    json: route.request().method() === 'POST'
      ? { url }
      : [{ id: weirdId, status: 'active', createdAt: Date.now(), expiresAt: Date.now() + 60_000, maxDurationSeconds: 3600 }],
  }));

  await page.goto('/?lang=en-US');
  await page.locator('#share-1').click();
  const row = page.locator('#share-list [data-share-id]');
  await expect(row).toHaveAttribute('data-share-id', weirdId);
  expect(await row.evaluate(el => el.hasAttribute('onclick'))).toBe(false);
  expect(await page.evaluate(() => (window as any).__shareXss)).toBeUndefined();
  await page.locator('#share-create-btn').click();
  await expect(page.locator('#share-created-url')).toHaveValue(url);
  await page.keyboard.press('Escape');
  await expect(page.locator('#share-created-url')).toHaveCount(0);
  await page.locator('#share-2').click();
  await expect(page.locator('#share-manager-server')).toHaveText('Server 02');
  await expect(page.locator('#share-created-link')).toBeHidden();
});

test('分享审计：跨事件 OSC 在首个 ST 或 BEL 结束，不吞掉两段控制序列间的输出', async ({ page }) => {
  await page.route('**/api/config', (route) => route.fulfill({ json: {
    authMode: 'github', githubAuthEnabled: true, githubAuthRequired: true,
    turnstileEnabled: false, sshSharingEnabled: true,
  } }));
  const share = { id: 'audit-1', status: 'closed', createdAt: 1, expiresAt: 2, auditBytes: 100 };
  await page.route('**/api/servers/*/shares', (route) => route.fulfill({ json: [share] }));
  await page.route('**/api/shares/audit-1/audit?*', (route) => route.fulfill({ json: {
    share, events: ['A\x1b]0;title\x1b', '\\B\x1b]8;;url\x1b\\C\x1b]8;;\x07D'].map((text) => ({
      eventType: 'terminal.output', details: { text },
    })),
  } }));
  await page.goto('/?lang=en-US');
  await page.locator('#share-1').click();
  await page.locator('[data-share-audit="audit-1"]').click();
  await expect(page.locator('#share-audit-content pre')).toHaveText('ABCD');
});

test('分享恢复：首次并发创建的设备密钥与回读结果一致，私钥不可导出', async ({ page }) => {
  await page.goto('/?lang=en-US');
  const result = await page.evaluate(async () => {
    const { loadOrCreateKeyPair } = await (window as any).eval("import('/src/device-identity.ts')");
    const load = async () => {
      const pair: CryptoKeyPair = await loadOrCreateKeyPair();
      const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
      return { publicKey: Array.from(new Uint8Array(spki)), extractable: pair.privateKey.extractable };
    };
    const concurrent = await Promise.all([load(), load(), load(), load()]);
    return { concurrent, saved: await load() };
  });
  expect(result.saved.extractable).toBe(false);
  for (const pair of result.concurrent) expect(pair).toEqual(result.saved);
});

test('展示多级跳转路径并在编辑时排除自身跳板', async ({ page }) => {
  await page.unroute('**/api/servers');
  const jumpServers = servers.map((server) => ({
    ...server,
    jump_server_id: server.id === 2 ? 1 : server.id === 3 ? 2 : null,
  }));
  await page.route('**/api/servers', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(jumpServers),
    })
  );
  await page.goto('/?lang=zh-CN');

  await expect(page.locator('#card-3')).toContainText('Server 01 → Server 02');
  await expect(page.locator('#card-3')).toContainText('由跳板入口决定');
  await expect(page.locator('#card-3')).toContainText('随跳板');
  await page.locator('#edit-3').click();
  const jumpSelect = page.locator('#server-jump-host');
  const regionSelect = page.locator('#server-region');
  await expect(jumpSelect).toHaveValue('2');
  await expect(jumpSelect.locator('option[value="3"]')).toHaveCount(0);
  await expect(jumpSelect.locator('option[value="2"]')).toHaveText('Server 02');
  await expect(regionSelect).toBeDisabled();
  await expect(page.locator('#server-region-inferred')).toContainText('不会查询当前内网主机');

  await jumpSelect.selectOption('');
  await expect(regionSelect).toBeEnabled();
  await expect(regionSelect).toHaveValue('');
});

test('CF 隧道模式：表单隐藏端口字段、卡片仅展示域名、保存回落端口 22', async ({ page }) => {
  const tunnelServers = [
    {
      id: 101,
      user_id: 1,
      name: 'Home Lab',
      host: 'ssh.example.com',
      port: 22,
      username: 'root',
      auth_method: 'password',
      region: null,
      inferred_hint: null,
      os: null,
      tags: [],
      transport_type: 'cf_tunnel',
      cf_tunnel_host: 'ssh.example.com',
      cf_access_client_id: null,
      has_cf_access_client_secret: false,
      jump_server_id: null,
      created_at: '',
      updated_at: '',
    },
    {
      id: 102,
      user_id: 1,
      name: 'Direct Box',
      host: '203.0.113.7',
      port: 2222,
      username: 'deploy',
      auth_method: 'password',
      region: null,
      inferred_hint: null,
      os: null,
      tags: [],
      transport_type: 'direct',
      cf_tunnel_host: null,
      cf_access_client_id: null,
      has_cf_access_client_secret: false,
      jump_server_id: null,
      created_at: '',
      updated_at: '',
    },
  ];

  // 后注册的 route 优先命中，覆盖 beforeEach 的默认服务器列表
  const submittedBodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/servers', (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      submittedBodies.push(body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...body, id: 103 }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(tunnelServers),
    });
  });

  await page.goto('/?lang=zh-CN');

  // 卡片：隧道连接只看域名（保留默认 22 存储值也不展示），直连仍显示 host:port（IP 为隐私掩码形态）
  await expect(page.locator('#host-badge-101')).toHaveText('ssh.example.com');
  await expect(page.locator('#host-badge-102')).toHaveText('203.0.*.*:2222');

  // 新建：默认直连显示端口字段；切到隧道后隐藏，切回直连恢复
  await page.locator('#add-server-btn').click();
  // Wait for the modal's deferred initial focus before sequential fills can race it.
  await expect(page.locator('#server-name')).toBeFocused();
  await expect(page.locator('#server-port-field')).toBeVisible();
  await page.locator('#modal-transport-tab-tunnel').click();
  await expect(page.locator('#server-port-field')).toBeHidden();
  await page.locator('#modal-transport-tab-direct').click();
  await expect(page.locator('#server-port-field')).toBeVisible();

  // 先在直连态清空端口，再切隧道提交：保存时应回落 22（仅作存储记录，不参与连接寻址）
  await page.locator('#server-port').fill('');
  await page.locator('#modal-transport-tab-tunnel').click();
  await page.locator('#server-name').fill('Tunnel Save');
  await page.locator('#server-host').fill('ssh.homelab.example.com');
  await page.locator('#server-username').fill('root');
  await page.locator('#server-password').fill('secret');
  await page.locator('#server-submit-btn').click();
  await expect.poll(() => submittedBodies[0]?.port).toBe(22);
  expect(submittedBodies[0]?.transport_type).toBe('cf_tunnel');
  expect(submittedBodies[0]?.cf_tunnel_host).toBe('ssh.homelab.example.com');

  // 编辑既有隧道服务器：折叠凭据面板不算修改，填入凭据再清空恢复初始状态。
  await page.locator('#edit-101').click();
  await expect(page.locator('#server-modal')).toBeVisible();
  await expect(page.locator('#server-port-field')).toBeHidden();
  const update = page.locator('#server-submit-btn');
  await expect(update).toBeDisabled();
  await page.locator('#server-cf-access-toggle').click();
  await expect(update).toBeDisabled();
  await page.locator('#server-cf-client-secret').fill('replacement');
  await expect(update).toBeEnabled();
  await page.locator('#server-cf-client-secret').fill('');
  await expect(update).toBeDisabled();
});

test('中英文模式下 SSH 与 RDP 卡片的最近连接行单行对齐、无多余空白且不截断', async ({ page }) => {
  const yesterday = Date.now() - 86_400_000;
  const rdpId = '12345678-1234-1234-1234-123456789abc';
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
  await page.route('**/api/servers', (route) =>
    route.fulfill({
      json: [
        { ...servers[0], name: 'LXC-HK', host: '151.242.1.2', port: 45407, last_connected_at: yesterday },
      ],
    })
  );
  await page.route('**/api/rdp/profiles', (route) =>
    route.fulfill({
      json: {
        profiles: [
          {
            id: rdpId,
            revision: 1,
            name: '测试服务器',
            host: '59.110.1.2',
            port: 3389,
            username: 'Administrator',
            route: 'direct',
            tags: ['测试'],
            hasLogin: true,
            fingerprint: 'ab'.repeat(32),
            last_connected_at: yesterday,
          },
        ],
      },
    })
  );

  for (const [lang, expectedLabel, expectedPrefix] of [
    ['en-US', 'Last connected', 'Yesterday '],
    ['zh-CN', '最近连接', '昨天 '],
  ] as const) {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto(`/?lang=${lang}`);
    await expect(page.locator('#card-1')).toBeVisible();
    await expect(page.locator(`#rdp-card-${rdpId}`)).toBeVisible();

    for (const cardId of ['#card-1', `#rdp-card-${rdpId}`]) {
      const row = page
        .locator(`${cardId} .server-card-meta-row`)
        .filter({ hasText: expectedLabel });
      await expect(row).toHaveCount(1);
      const metrics = await row.evaluate(async (el) => {
        await document.fonts.ready;
        const [label, value] = Array.from(el.children) as HTMLElement[];
        const labelRect = label.getBoundingClientRect();
        const valueRect = value.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(label).lineHeight) || 16;
        return {
          labelHeight: labelRect.height,
          lineHeight,
          gap: Math.round(valueRect.left - labelRect.right),
          valueText: value.textContent ?? '',
          valueTitle: value.getAttribute('title') ?? '',
          valueTruncated: value.scrollWidth > value.clientWidth + 1,
        };
      });
      expect(metrics.labelHeight).toBeLessThanOrEqual(metrics.lineHeight * 1.4);
      expect(metrics.gap).toBeGreaterThanOrEqual(6);
      expect(metrics.gap).toBeLessThanOrEqual(12);
      expect(metrics.valueText).toContain(expectedPrefix);
      expect(metrics.valueTitle).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(/);
      expect(metrics.valueTruncated).toBe(false);
    }
  }
});
