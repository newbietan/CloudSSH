/// <reference lib="es2022" />
import { expect, type Page, test } from './fixtures';

const servers = Array.from({ length: 10 }, (_, index) => ({
  id: index + 1,
  user_id: 1,
  name:
    index === 0 ? '这是一台名称很长但不应撑破移动端卡片的生产服务器' : `移动端服务器 ${index + 1}`,
  host:
    index === 0
      ? 'a-very-long-host-name-that-must-not-overflow.example.com'
      : `server-${index + 1}.example.com`,
  port: 22,
  username: index === 0 ? 'long-mobile-deployment-username' : 'deploy',
  auth_method: 'publickey',
  region: null,
  inferred_hint: 'apac',
  tags: index === 0 ? ['production', 'database'] : [],
  created_at: '',
  updated_at: '',
}));

test.use({ viewport: { width: 320, height: 568 }, hasTouch: true });

test.beforeEach(async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 1,
        github_id: 1,
        username: 'mobile-layout-tester-with-a-long-name',
        avatar_url: '',
      }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(servers) })
  );
  await page.route('**/api/ai/config', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"configured":false}' })
  );
});

test('移动端隐藏本地设备，且不尝试探测回环服务', async ({ page }) => {
  const requests: string[] = [];
  await page.route('http://127.0.0.1:37629/**', route => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto('/?lang=zh-CN');
  const toggle = page.locator('#show-local-devices');
  await toggle.check();
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(page.locator('#server-local-cards')).toBeHidden();
  await page.click('#add-server-btn');
  await expect(page.locator('#modal-transport-tab-tunnel')).toBeVisible();
  await expect(page.locator('#modal-transport-tab-local')).toBeHidden();
  await expect(page.locator('#browser-local')).toHaveCount(0);
  await expect(page.locator('#local-anonymous-btn')).toHaveCount(0);
  await page.locator('#modal-transport-tab-local').dispatchEvent('click');
  await expect(page.locator('#server-local-device')).toBeHidden();
  await expect(page.locator('#server-submit-btn')).toBeVisible();
  await page.route('**/api/auth/me', route => route.fulfill({ status: 401, json: {} }));
  await page.reload();
  await expect(page.locator('#connection-form')).toBeVisible();
  await page.check('#remember-me');
  await expect(page.locator('#local-anonymous-btn, #device-remember-name, #device-remember-tags')).toHaveCount(0);
  await expect(page.locator('#recent-connections-section')).toBeHidden();
  expect(requests).toEqual([]);
});

async function resumeList(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
}

test('回到前台仅为当前账号刷新一次 SSH 和 Windows 清单，保留搜索条件', async ({ page }) => {
  await page.route('**/api/config', route => route.fulfill({ json: {
    authMode: 'github', turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, rdpEnabled: true,
  } }));
  const desktop = { id: '12345678-1234-1234-1234-123456789abc', name: 'Windows', host: '8.8.8.8', tags: [], route: 'direct' };
  await page.route('**/api/rdp/profiles', route => route.fulfill({ json: { profiles: [] } }));
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#card-1')).toBeVisible();
  await page.locator('#server-search').fill('生产');
  const requests: string[] = [];
  await page.route('**/api/auth/me', route => { requests.push('me'); return route.fallback(); });
  await page.route('**/api/servers', route => {
    requests.push('ssh');
    return route.fulfill({ json: [{ ...servers[0], name: '生产 SSH' }] });
  });
  await page.route('**/api/rdp/profiles', route => {
    requests.push('rdp');
    return route.fulfill({ json: { profiles: [{ ...desktop, name: '生产 Windows' }] } });
  });
  await resumeList(page);
  await expect(page.locator('#card-1')).toContainText('生产 SSH');
  await expect(page.locator('#rdp-card-' + desktop.id)).toContainText('生产 Windows');
  await expect(page.locator('#server-search')).toHaveValue('生产');
  expect(requests[0]).toBe('me');
  expect(requests.sort()).toEqual(['me', 'rdp', 'ssh']);
});

test('回到前台跳过正在编辑的表单，账号变更时清空列表且不再读取服务器', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await page.locator('#edit-1').click();
  await page.locator('#server-name').fill('正在编辑');
  const requests: string[] = [];
  await page.route('**/api/auth/me', route => {
    requests.push('me');
    return route.fulfill({ json: { id: 1, github_id: 2, username: 'other', avatar_url: '' } });
  });
  await page.route('**/api/servers', route => { requests.push('ssh'); return route.fallback(); });
  await resumeList(page);
  await expect(page.locator('#server-name')).toHaveValue('正在编辑');
  await page.locator('#modal-close-btn').click();
  expect(requests).toEqual([]);
  await resumeList(page);
  await expect(page.locator('#server-list-notice')).toContainText('无法确认访问权限');
  await expect(page.locator('.server-card')).toHaveCount(0);
  await expect(page.locator('#empty-state')).toBeHidden();
  await expect(page.locator('#user-info')).toBeEmpty();
  await expect(page.locator('#add-server-btn')).toBeDisabled();
  await expect(page.locator('#credentials-btn')).toBeDisabled();
  await expect(page.locator('#ai-config-btn')).toBeDisabled();
  expect(requests).toEqual(['me']);
});

test('连续短间隔切前台每次都会核验账号，且请求期间切回后台不丢弃已确认的换号结果', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#card-1')).toBeVisible();
  let checks = 0;
  let releaseSecondCheck!: () => void;
  const secondCheckGate = new Promise<void>(resolve => { releaseSecondCheck = resolve; });
  await page.route('**/api/auth/me', async route => {
    checks++;
    if (checks === 1) {
      return route.fulfill({ json: { id: 1, github_id: 1, username: 'mobile-layout-tester-with-a-long-name', avatar_url: '' } });
    }
    await secondCheckGate;
    return route.fulfill({ json: { id: 2, github_id: 2, username: 'switched-user', avatar_url: '' } });
  });
  await resumeList(page);
  await expect.poll(() => checks).toBe(1);
  // Second resume happens immediately (<10s) and goes back to background while /api/auth/me is in flight.
  const secondResume = page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await secondResume;
  await expect.poll(() => checks).toBe(2);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  releaseSecondCheck();
  await expect(page.locator('#server-list-notice')).toContainText('无法确认访问权限');
  await expect(page.locator('.server-card')).toHaveCount(0);
  await expect(page.locator('#add-server-btn')).toBeDisabled();
  await expect(page.locator('#user-info')).toBeEmpty();
});

test.describe('独立窗口恢复', () => {
  test.use({ hasTouch: false, viewport: { width: 1200, height: 800 } });

  test('账号核验暂时不可用时隐藏旧列表，离线和 503 后均可在原页面重试', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'webkit-mobile', 'Desktop standalone check');
    await page.addInitScript(() => {
      const match = window.matchMedia.bind(window);
      window.matchMedia = query => match(query === '(display-mode: standalone)' ? 'all' : query);
    });
    await page.goto('/?lang=zh-CN');
    await expect(page.locator('#card-1')).toBeVisible();
    let checks = 0, reads = 0;
    await page.route('**/api/auth/me', route => {
      if (++checks === 1) return route.abort('internetdisconnected');
      if (checks === 2) return route.fulfill({ status: 503, json: {} });
      return route.fallback();
    });
    await page.route('**/api/servers', route => {
      reads++;
      return route.fulfill({ json: [{ ...servers[0], name: '重新上线' }] });
    });
    await resumeList(page);
    await expect(page.locator('#server-list-notice')).toContainText('未能加载 SSH 列表');
    await expect(page.locator('.server-card')).toHaveCount(0);
    expect(reads).toBe(0);
    const retry = page.locator('#server-list-retry');
    const unavailable = page.waitForResponse(response => response.status() === 503);
    await retry.click();
    await unavailable;
    await expect(page.locator('#server-list-notice')).toContainText('未能加载 SSH 列表');
    expect(reads).toBe(0);
    await retry.click();
    await expect(page.locator('#card-1')).toContainText('重新上线');
    await expect(page.locator('#server-list-notice')).toBeHidden();
    expect(checks).toBe(3);
    expect(reads).toBe(1);
  });
});

test('移动端用户空间单行顶栏、菜单开关、长文本卡片无溢出且分页随宽度切换', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  await expect(page.locator('#user-space-section')).toBeVisible();
  await expect(page.locator('.server-card')).toHaveCount(3);
  await expect(page.locator('#user-space-header-actions')).toBeHidden();

  const layout = await page.evaluate(() => {
    const card = document.getElementById('card-1')!;
    return {
      cardOverflow: card.scrollWidth > card.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
    };
  });
  expect(layout.cardOverflow).toBe(false);
  expect(layout.documentWidth).toBe(320);

  await page.locator('#user-space-more-btn').click();
  await expect(page.locator('#user-space-more-btn')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#user-space-header-actions')).toBeVisible();
  await expect(page.locator('#user-space-header-actions .language-toggle')).toBeVisible();

  await page.locator('.user-space-main').click({ position: { x: 4, y: 4 } });
  await expect(page.locator('#user-space-header-actions')).toBeHidden();
  await expect(page.locator('#user-space-more-btn')).toHaveAttribute('aria-expanded', 'false');

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(page.locator('.server-card')).toHaveCount(6);
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(page.locator('.server-card')).toHaveCount(6);
});

test.describe('响应式断点边界', () => {
  test.use({ viewport: { width: 768, height: 800 }, hasTouch: false });

  test('768px 精细指针设备统一使用桌面布局和分页', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'webkit-mobile', 'Desktop fine-pointer check');
    await page.goto('/?lang=zh-CN');

    await expect(page.locator('.server-card')).toHaveCount(6);
    await expect(page.locator('#user-space-header-actions')).toBeVisible();
    await expect(page.locator('#user-space-more-btn')).toBeHidden();
  });
});

test.describe('768px 触屏液态玻璃菜单隔离', () => {
  test.use({ viewport: { width: 768, height: 1024 }, hasTouch: true });

  test('768px 粗指针设备在液态玻璃主题下保留折叠菜单而非叠加桌面灵动岛', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('cloudssh_theme_selection', 'liquid-glass'));
    await page.goto('/?lang=zh-CN');

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'liquid-glass');
    await expect(page.locator('#user-space-more-btn')).toBeVisible();
    await expect(page.locator('#user-space-header-actions')).toBeHidden();

    await page.locator('#user-space-more-btn').click();
    await expect(page.locator('#user-space-header-actions')).toBeVisible();
    await expect(page.locator('#user-theme-selector')).toBeVisible();
    await expect(page.locator('#user-theme-selector')).toHaveCSS('pointer-events', 'auto');
  });
});

test('移动快捷键入口随视口切换、仅在实际修改后允许保存、点击预设后仍可用 Escape 关闭', async ({ page }) => {
  const shortcuts = [{ id: 'escape', type: 'key', label: 'Esc' }, { id: 'delete', type: 'key', label: 'Del' }];
  const writes: unknown[] = [];
  await page.route('**/api/user/mobile-shortcuts', route => {
    const method = route.request().method();
    if (method === 'GET') return route.fulfill({ json: { shortcuts } });
    if (method !== 'PUT') return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  const loaded = page.waitForResponse(response => response.url().endsWith('/api/user/mobile-shortcuts'));
  await page.goto('/?lang=zh-CN');
  await loaded;
  await page.setViewportSize({ width: 375, height: 667 });
  await page.locator('#user-space-more-btn').click();
  const mobileShortcutBtn = page.locator('#mobile-shortcuts-config-btn');
  await expect(mobileShortcutBtn).toBeVisible();
  await mobileShortcutBtn.click();
  const modal = page.locator('#mobile-shortcuts-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#mobile-shortcuts-presets')).toBeVisible();
  await expect(page.locator('#mobile-shortcut-custom-label')).toBeVisible();
  await expect(page.locator('#mobile-shortcut-custom-value')).toBeVisible();

  const chips = modal.locator('.mobile-shortcut-active-chip');
  const moveFirstRight = chips.first().locator('.mobile-shortcut-chip-controls button').nth(1);
  const save = modal.locator('#mobile-shortcuts-save-btn');
  await expect(chips).toHaveCount(2);
  await expect(save).toBeDisabled();
  await moveFirstRight.click();
  await expect(save).toBeEnabled();
  await moveFirstRight.click();
  await expect(save).toBeDisabled();
  await modal.locator('#mobile-shortcut-custom-label').fill('Tmp');
  await expect(save).toBeDisabled();
  expect(writes).toEqual([]);
  await moveFirstRight.click();
  await save.click();
  await expect(modal).toBeHidden();
  expect(writes).toEqual([{ shortcuts: [...shortcuts].reverse() }]);

  // Reopen, click preset (re-renders DOM), and confirm Escape still closes modal.
  await page.locator('#user-space-more-btn').click();
  await mobileShortcutBtn.click();
  await expect(save).toBeDisabled();
  await modal.locator('.mobile-shortcut-preset-btn').first().click();
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(mobileShortcutBtn).toBeHidden();
});

test('移动端 MCP 折叠面板在视口缩放间保留草稿并支持完全撤销', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const writes: unknown[] = [];
  const info = { configured: true, id: '12345678-1234-4234-8234-123456789abc', grants: [{ serverId: 1, scopes: ['read'] }], hasAccessCredentials: false, legacy: false };
  await page.route('**/api/config', route => route.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github',
  } }));
  await page.route('**/api/mcp/config', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: info });
    const body = route.request().postDataJSON();
    writes.push(body);
    info.grants = body.grants;
    return route.fulfill({ json: info });
  });
  await page.goto('/?lang=zh-CN');
  await page.locator('#user-space-more-btn').click();
  await page.locator('#user-space-header-actions [data-mcp-open]').click();
  const editor = page.locator('#mcp-permissions');
  const save = page.locator('#mcp-save-config');
  await editor.locator(':scope > summary').click();
  const row = editor.locator('details[data-grant-id="1"]');
  await expect(row.locator('summary')).toContainText('读取');
  await expect(editor.getByRole('checkbox')).toHaveCount(0);
  await row.locator('summary').click();
  const read = editor.getByRole('checkbox', { name: '这是一台名称很长但不应撑破移动端卡片的生产服务器 · 读取', exact: true });
  await read.uncheck();
  await expect(row.locator('summary')).toContainText('未授权');
  await expect(save).toHaveText('保存修改（1 台）');
  expect(await page.locator('#mcp-dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await row.locator('label').first().evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await page.setViewportSize({ width: 1280, height: 800 }); await expect(editor.getByRole('table')).toBeVisible();
  await expect(read).not.toBeChecked(); await read.check(); await expect(save).toBeDisabled();
  await read.uncheck(); await page.setViewportSize({ width: 390, height: 844 });
  await expect(row.locator('summary')).toContainText('未授权');
  await save.click(); await expect(save).toBeDisabled();
  expect(writes).toEqual([{ grants: [] }]);
});
