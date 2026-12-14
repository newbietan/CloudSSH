/// <reference lib="es2022" />
import { expect, type Page, test } from './fixtures';
import { blockOptionalThirdPartyAssets } from './helpers';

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
  await blockOptionalThirdPartyAssets(page);
  await page.route('**/api/user/theme', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"theme":null}' })
  );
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

  test('账号核验暂时不可用时隐藏旧列表，离线和 503 后均可在原页面重试', async ({ page }) => {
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

test('移动端用户空间保持单行顶栏并通过菜单访问次要操作', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  await expect(page.locator('#user-space-section')).toBeVisible();
  await expect(page.locator('.server-card')).toHaveCount(3);
  await expect(page.locator('#user-space-header-actions')).toBeHidden();

  const layout = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.user-space-header')!;
    const main = document.querySelector<HTMLElement>('.user-space-main')!;
    const section = document.getElementById('user-space-section')!;
    const headerRect = header.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    return {
      headerHeight: Math.round(headerRect.height),
      headerScrollHeight: header.scrollHeight,
      mainTop: Math.round(mainRect.top),
      headerBottom: Math.round(headerRect.bottom),
      sectionHeight: Math.round(section.getBoundingClientRect().height),
      mainScrollable: main.scrollHeight > main.clientHeight,
      documentWidth: document.documentElement.scrollWidth,
    };
  });

  expect(layout.headerHeight).toBeLessThanOrEqual(53);
  expect(layout.headerScrollHeight).toBeLessThanOrEqual(53);
  expect(layout.mainTop).toBeGreaterThanOrEqual(layout.headerBottom);
  expect(layout.sectionHeight).toBe(568);
  expect(layout.mainScrollable).toBe(true);
  expect(layout.documentWidth).toBe(320);

  await page.locator('#user-space-more-btn').click();
  await expect(page.locator('#user-space-more-btn')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#user-space-header-actions')).toBeVisible();
  await expect(page.locator('#user-space-header-actions .language-toggle')).toBeVisible();

  await page.locator('.user-space-main').click({ position: { x: 4, y: 4 } });
  await expect(page.locator('#user-space-header-actions')).toBeHidden();
  await expect(page.locator('#user-space-more-btn')).toHaveAttribute('aria-expanded', 'false');
});

test('服务器分页在手机、触屏平板和桌面宽度间自动切换', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('.server-card')).toHaveCount(3);

  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(page.locator('.server-card')).toHaveCount(6);

  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(page.locator('.server-card')).toHaveCount(6);
});

test.describe('响应式断点边界', () => {
  test.use({ viewport: { width: 768, height: 800 }, hasTouch: false });

  test('768px 精细指针设备统一使用桌面布局和分页', async ({ page }) => {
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

test('移动端服务器卡片不会被长文本撑宽且表单弹窗在视口内滚动', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('.server-card')).toHaveCount(3);
  await expect
    .poll(() =>
      page
        .locator('#card-1 .server-card-title')
        .evaluate((title) => getComputedStyle(title).overflow)
    )
    .toBe('hidden');

  const cardLayout = await page.locator('#card-1').evaluate((card) => {
    const title = card.querySelector<HTMLElement>('.server-card-title')!;
    return {
      cardClientWidth: card.clientWidth,
      cardScrollWidth: card.scrollWidth,
      titleOverflow: getComputedStyle(title).overflow,
      documentWidth: document.documentElement.scrollWidth,
    };
  });
  expect(cardLayout.cardScrollWidth).toBeLessThanOrEqual(cardLayout.cardClientWidth);
  expect(cardLayout.titleOverflow).toBe('hidden');
  expect(cardLayout.documentWidth).toBe(320);

  await page.locator('#add-server-btn').click();
  await expect(page.locator('#server-modal')).toBeVisible();

  const modalLayout = await page
    .locator('#server-modal .responsive-modal-panel')
    .evaluate((panel) => {
      const rect = panel.getBoundingClientRect();
      const input = document.getElementById('server-name')!;
      const fields = panel.querySelector<HTMLElement>('.server-modal-fields')!;
      return {
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        clientHeight: fields.clientHeight,
        scrollHeight: fields.scrollHeight,
        overflowY: getComputedStyle(fields).overflowY,
        panelOverflowY: getComputedStyle(panel).overflowY,
        inputFontSize: getComputedStyle(input).fontSize,
      };
    });

  expect(modalLayout.top).toBeGreaterThanOrEqual(0);
  expect(modalLayout.bottom).toBeLessThanOrEqual(568);
  expect(modalLayout.scrollHeight).toBeGreaterThan(modalLayout.clientHeight);
  expect(modalLayout.overflowY).toBe('auto');
  expect(modalLayout.panelOverflowY).toBe('hidden');
  expect(modalLayout.inputFontSize).toBe('16px');
  await page.locator('#server-modal .server-modal-fields').evaluate((fields) => {
    fields.scrollTop = fields.scrollHeight;
  });
  expect(await page.locator('#server-modal .server-modal-fields').evaluate((fields) => fields.scrollTop)).toBeGreaterThan(0);
  await expect(page.locator('#server-region')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#modal-close-btn')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#server-submit-btn')).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 568, height: 320 });
  await expect
    .poll(() =>
      page.locator('#server-modal .responsive-modal-panel').evaluate((panel) => {
        const rect = panel.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= window.innerHeight;
      })
    )
    .toBe(true);

  await page.locator('#server-submit-btn').scrollIntoViewIfNeeded();
  await expect(page.locator('#server-submit-btn')).toBeVisible();
  await page.locator('#server-submit-btn').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('#server-modal')).toBeHidden();
});

test('移动端 AI 设置弹窗完整位于可视区域内', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await page.locator('#user-space-more-btn').click();
  await page.locator('#ai-config-btn').click();

  const panel = page.locator('#ai-config-modal .responsive-modal-panel');
  await expect(panel).toBeVisible();
  const layout = await panel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      overflowY: getComputedStyle(element).overflowY,
      inputFontSize: getComputedStyle(document.getElementById('ai-base-url')!).fontSize,
    };
  });

  expect(layout.top).toBeGreaterThanOrEqual(0);
  expect(layout.bottom).toBeLessThanOrEqual(568);
  expect(layout.overflowY).toBe('auto');
  expect(layout.inputFontSize).toBe('16px');
});

test('移动端用户空间提供自定义快捷键入口且桌面端隐藏', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  // 1. 移动端视口（375x667）下，点击用户空间更多菜单可看到自定义快捷键入口
  await page.setViewportSize({ width: 375, height: 667 });
  await page.locator('#user-space-more-btn').click();
  const mobileShortcutBtn = page.locator('#mobile-shortcuts-config-btn');
  await expect(mobileShortcutBtn).toBeVisible();

  // 点击打开弹窗
  await mobileShortcutBtn.click();
  const modal = page.locator('#mobile-shortcuts-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#mobile-shortcuts-presets')).toBeVisible();

  // 自定义按键的名称与发送内容输入框均应完整可见，文案为“按键名称”/“发送内容”，小字号 11px，且内容输入框不被挤扁
  const labelInput = page.locator('#mobile-shortcut-custom-label');
  const valueInput = page.locator('#mobile-shortcut-custom-value');
  await expect(labelInput).toBeVisible();
  await expect(valueInput).toBeVisible();
  await expect(labelInput).toHaveAttribute('placeholder', '按键名称');
  await expect(valueInput).toHaveAttribute('placeholder', '发送内容');
  const labelBox = await labelInput.boundingBox();
  const valueBox = await valueInput.boundingBox();
  expect(labelBox?.width).toBeCloseTo(96, 1);
  expect(valueBox?.width).toBeGreaterThan(80);
  const labelFontSize = await labelInput.evaluate((el) => getComputedStyle(el).fontSize);
  const valueFontSize = await valueInput.evaluate((el) => getComputedStyle(el).fontSize);
  expect(labelFontSize).toBe('11px');
  expect(valueFontSize).toBe('11px');

  // 关闭弹窗
  await modal.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(modal).toBeHidden();

  // 2. 切换到桌面端视口（1280x800），该按钮必须被严格隐藏
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(mobileShortcutBtn).toBeHidden();
});

test('移动快捷键仅在实际修改顺序或内容后允许保存', async ({ page }) => {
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
  await page.locator('#user-space-more-btn').click();
  await page.locator('#mobile-shortcuts-config-btn').click();
  const modal = page.locator('#mobile-shortcuts-modal');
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
  await page.locator('#user-space-more-btn').click();
  await page.locator('#mobile-shortcuts-config-btn').click();
  await expect(save).toBeDisabled();
});
