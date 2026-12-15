import { expect, test } from './fixtures';

test('AI 配置首次点击立即显示，配置数据异步加载', async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 1, github_id: 1, username: 'tester', avatar_url: '' }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );

  let releaseConfig!: () => void;
  const configGate = new Promise<void>((resolve) => {
    releaseConfig = resolve;
  });
  await page.route('**/api/ai/config', async (route) => {
    await configGate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        configured: true,
        base_url: 'https://api.example.com/v1',
        model: 'example-model',
        api_key_last4: '1234',
      }),
    });
  });

  await page.goto('/');
  await page.locator('#ai-config-btn').click();

  await expect(page.locator('#ai-config-modal')).toBeVisible();
  await expect(page.locator('#ai-base-url')).toHaveValue('');

  releaseConfig();
  await expect(page.locator('#ai-base-url')).toHaveValue('https://api.example.com/v1');
  await expect(page.locator('#ai-model')).toHaveValue('example-model');
});

test('AI 模型选择下拉框：免重复输入 token 获取模型列表，且展示完整模型并支持切换与清空', async ({
  page,
}) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 1, github_id: 42, username: 'testuser', avatar_url: '' }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );
  await page.route('**/api/ai/config', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        configured: true,
        base_url: 'https://api.example.com/v1',
        model: 'model-a',
        api_key_last4: '9999',
      }),
    })
  );

  let capturedRequestBody: any = null;
  await page.route('**/api/ai/models', async (route) => {
    capturedRequestBody = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        models: [
          { id: 'model-a' },
          { id: 'model-b' },
          { id: 'model-c' },
        ],
        fallback: false,
      }),
    });
  });

  await page.goto('/');
  await page.locator('#ai-config-btn').click();
  await expect(page.locator('#ai-config-modal')).toBeVisible();

  // 验证 API 密钥输入框为空，但显示了掩码提示
  await expect(page.locator('#ai-api-key')).toHaveValue('');
  await expect(page.locator('#ai-key-hint')).toHaveText(/\*{4}9999$/);
  await page.locator('#ai-base-url').fill('https://different.example/v1');
  await expect(page.locator('#ai-key-hint')).not.toContainText('9999');
  await page.locator('#ai-base-url').fill('https://api.example.com/v1');
  await expect(page.locator('#ai-key-hint')).toHaveText(/\*{4}9999$/);

  // 用户第二次修改模型时：无需输入 token，直接点击“获取模型列表”
  await page.locator('#ai-fetch-models-btn').click();

  // 验证请求体：无需传 api_key，后端将自动使用已存储的密钥
  expect(capturedRequestBody).toEqual({ base_url: 'https://api.example.com/v1' });

  // 获取成功后，自定义下拉菜单自动展开并展示所有 3 个模型
  const menu = page.locator('#ai-model-menu');
  await expect(menu).toBeVisible();
  const options = menu.locator('#ai-model-options > div');
  await expect(options).toHaveCount(3);

  // 检查 model-b 和 model-c 都在列表中，而不是只显示当前选中的 1 个模型
  await expect(options.nth(0)).toContainText('model-a');
  await expect(options.nth(1)).toContainText('model-b');
  await expect(options.nth(2)).toContainText('model-c');

  // 点击选择 model-b
  await options.nth(1).click();
  await expect(menu).toBeHidden();
  await expect(page.locator('#ai-model')).toHaveValue('model-b');

  // 点击清空按钮
  await page.locator('#ai-model-clear-btn').click();
  await expect(page.locator('#ai-model')).toHaveValue('');
  // 清空后下拉菜单重新展开完整模型列表
  await expect(menu).toBeVisible();
  await expect(options).toHaveCount(3);

  // 点击下拉箭头按钮切换折叠
  await page.locator('#ai-model-dropdown-btn').click();
  await expect(menu).toBeHidden();
});

test('Turnstile 跟随 Standard Light 和后续主题切换', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cloudssh_theme_selection', 'standard-light');

    const state = {
      renders: [] as Array<{ id: string; theme: string | undefined }>,
      removals: [] as string[],
    };
    (window as any).__turnstileTest = state;
    (window as any).turnstile = {
      render(container: HTMLElement, options: { theme?: string }) {
        const id = `widget-${state.renders.length + 1}`;
        state.renders.push({ id, theme: options.theme });
        container.replaceChildren(document.createTextNode(id));
        return id;
      },
      remove(widgetId: string) {
        state.removals.push(widgetId);
      },
      reset() {},
      getResponse() {
        return undefined;
      },
    };
  });
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: '{"error":"unauthorized"}',
    })
  );
  await page.route('**/api/config', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        turnstileEnabled: true,
        sitekey: 'test-site-key',
        githubAuthEnabled: false,
        githubAuthRequired: false,
      }),
    })
  );

  await page.goto('/');

  await expect
    .poll(() => page.evaluate(() => (window as any).__turnstileTest.renders))
    .toEqual([{ id: 'widget-1', theme: 'light' }]);

  await page.evaluate(() => {
    const themeSelector = document.getElementById('theme-selector');
    if (!(themeSelector instanceof HTMLSelectElement)) {
      throw new Error('theme-selector not found');
    }
    themeSelector.value = 'standard-dark';
    themeSelector.dispatchEvent(new Event('change', { bubbles: true }));
  });

  await expect
    .poll(() => page.evaluate(() => (window as any).__turnstileTest))
    .toEqual({
      renders: [
        { id: 'widget-1', theme: 'light' },
        { id: 'widget-2', theme: 'dark' },
      ],
      removals: ['widget-1'],
    });
});

test('Liquid Glass 主题下 AI 模型下拉与设置面板保持可滚动、可选且无横向溢出', async ({
  page,
}) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 1, github_id: 42, username: 'testuser', avatar_url: '' }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );
  await page.route('**/api/ai/config', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        configured: true,
        base_url: 'https://api.example.com/v1',
        model: 'model-0',
        api_key_last4: '9999',
      }),
    })
  );
  // 模型数量必须足以超出 max-h-52（208px）才会暴露不可滚动的问题
  await page.route('**/api/ai/models', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        models: Array.from({ length: 60 }, (_, i) => ({ id: `model-${i}` })),
        fallback: false,
      }),
    })
  );

  await page.addInitScript(() => localStorage.setItem('cloudssh_theme_selection', 'liquid-glass'));
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('html')).toHaveAttribute('data-ui-style', 'liquid');

  await page.locator('#ai-config-btn').click();
  await expect(page.locator('#ai-config-modal')).toBeVisible();
  await page.locator('#ai-fetch-models-btn').click();

  const menu = page.locator('#ai-model-menu');
  await expect(menu).toBeVisible();
  const options = menu.locator('#ai-model-options > div');
  await expect(options).toHaveCount(60);

  // 意图锁定：必须保留 Tailwind 的 overflow-y-auto（曾被简写改成 hidden）
  expect(await menu.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
  // 面板本身同样依赖 overflow-y-auto 在矮视口下滚动
  expect(
    await page
      .locator('#ai-config-modal .responsive-modal-panel')
      .evaluate((el) => getComputedStyle(el).overflowY)
  ).toBe('auto');

  // 用户级验证：滚轮悬停在列表上必须真的滚动
  const menuBox = (await menu.boundingBox())!;
  await page.mouse.move(menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2);
  await page.mouse.wheel(0, 600);
  await expect.poll(async () => menu.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  // 滚动到靠后位置后，必须能真正点选并写回输入框
  const target = options.nth(40);
  await target.scrollIntoViewIfNeeded();
  await target.click();
  await expect(menu).toBeHidden();
  await expect(page.locator('#ai-model')).toHaveValue('model-40');

  const hOverflow = await page.evaluate(() => {
    const panel = document.querySelector('#ai-config-modal .responsive-modal-panel') as HTMLElement;
    return panel.scrollWidth > panel.clientWidth;
  });
  expect(hOverflow).toBe(false);
});

test('MobileShortcutsManager 点击预设触发重绘后仍可用 Escape 关闭弹窗', async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 1, github_id: 42, username: 'tester', avatar_url: '' }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
  );
  await page.route('**/api/user/mobile-shortcuts', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shortcuts: [] }) })
  );

  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#user-space-section')).toBeVisible();

  await page.evaluate(async () => {
    const mod = await (window as any).eval("import('/src/mobile-shortcuts-manager.ts')");
    const mgr = new mod.MobileShortcutsManager();
    mgr.setLoggedIn(true);
    mgr.showModal();
  });

  const modal = page.locator('#mobile-shortcuts-modal');
  await expect(modal).toBeVisible();
  // Clicking a preset triggers renderDraftState() -> replaceChildren(), removing the focused node.
  await modal.locator('.mobile-shortcut-preset-btn').first().click();
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
});

test('ShareManager 属性与内容转义引号防止模板注入，且 RDP 剪贴板自动同步对同图去重', async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'unauthorized' }) })
  );
  const weirdId = 'id" onclick="window.__shareXss=1" data-x=\'1';
  await page.route('**/api/servers/1/shares', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          id: weirdId,
          status: 'active',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          maxDurationSeconds: 3600,
        },
      ]),
    })
  );
  await page.goto('/?lang=en-US');

  const result = await page.evaluate(async (shareId) => {
    const { ShareManager } = await (window as any).eval("import('/src/share-manager.ts')");
    const { createRdpClipboardControl } = await (window as any).eval("import('/src/rdp-clipboard.ts')");
    const mgr = new ShareManager();
    await mgr.open(1, 'Prod "Edge\' Node');
    const row = document.querySelector('#share-list [data-share-id]');
    const escapedOk = row?.getAttribute('data-share-id') === shareId &&
      !row.hasAttribute('onclick') &&
      (window as any).__shareXss === undefined;
    mgr.close();

    // Test RDP clipboard image deduplication via mocked Clipboard API
    const makePngBlob = async (fillStyle: string) => {
      const c = document.createElement('canvas');
      c.width = 4; c.height = 4;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = fillStyle;
      ctx.fillRect(0, 0, 4, 4);
      return await new Promise<Blob>((resolve) => c.toBlob((b) => resolve(b!), 'image/png'));
    };
    let currentBlob = await makePngBlob('#ff0000');
    const distinctBlob = await makePngBlob('#00ff00');
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: async () => ({ state: 'granted' }) },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        read: async () => [{ types: ['image/png'], getType: async () => currentBlob }],
      },
    });
    const sends: unknown[] = [];
    const clip = createRdpClipboardControl({
      onSend: (p: unknown) => sends.push(p),
      onToggle: () => {},
      onOpen: () => {},
      onDone: () => {},
    });
    document.body.appendChild(clip.element);
    if (!clip.isEnabled()) (clip.element.querySelector('input[type="checkbox"]') as HTMLInputElement | null)?.click();
    clip.syncFromBrowser();
    for (let i = 0; i < 40 && sends.length < 1; i++) await new Promise((r) => setTimeout(r, 15));
    const afterFirst = sends.length;
    clip.syncFromBrowser();
    await new Promise((r) => setTimeout(r, 120));
    const afterDuplicate = sends.length;
    currentBlob = distinctBlob;
    clip.syncFromBrowser();
    for (let i = 0; i < 40 && sends.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
    const afterDistinct = sends.length;
    clip.element.remove();
    return { escapedOk, afterFirst, afterDuplicate, afterDistinct };
  }, weirdId);

  expect(result.escapedOk).toBe(true);
  expect(result.afterFirst).toBe(1);
  expect(result.afterDuplicate).toBe(1);
  expect(result.afterDistinct).toBe(2);
});
