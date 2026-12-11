import { BUILT_IN_THEME_NAMES } from '../../src/theme-schema';
import { expect, test, type Page } from './fixtures';
import { blockOptionalThirdPartyAssets, mockSocketURL } from './helpers';

/**
 * 终端顶栏抽屉分段切换器回归：
 *
 * 1. PC 端不得泄露移动端“更多操作”按钮（`#mobile-more-btn`）。
 *    历史缺陷：`html[data-ui-style="liquid"] .terminal-header-actions > button` 的
 *    `display: inline-flex` 特异性高于 `.mobile-only { display: none }`，
 *    导致该按钮在桌面端被强制显示。选择器必须保留 `:not(.mobile-only)`。
 * 2. 抽屉分段胶囊需要可辨识的边缘（描边 + 凹槽阴影），否则在浅色玻璃底上完全糊在一起。
 * 3. SFTP / 自定义命令 / AI Agent 三个抽屉必须共用同一宽度来源
 *    （此前各自内联声明 420–600px 与 440–680px，同屏下宽度明显不一致）。
 */

async function openTerminalTab(page: Page, baseURL: string | undefined): Promise<void> {
  await blockOptionalThirdPartyAssets(page);
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{}' })
  );
  const wsUrl = encodeURIComponent(mockSocketURL('/fake', baseURL));
  await page.goto(`/?wsUrl=${wsUrl}&name=DrawerPreview&host=127.0.0.1&port=22&lang=zh-CN`);
  // 顶栏在桌面端与移动端都存在；分段条本身是 desktop-only，不能作为等待条件
  await expect(page.locator('.terminal-app-header')).toBeVisible();
}

test('命令片段编辑无改动不保存，改回原文本置灰', async ({ page }) => {
  let row = { id: '1', name: 'Disk space', command: 'df -h', category: 'Tools' };
  const writes: unknown[] = [];
  await page.route('**/api/snippets', route => route.request().method() === 'GET'
    ? route.fulfill({ json: [row] }) : route.fallback());
  await page.route('**/api/snippets/1', route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON();
    writes.push(body);
    row = { ...row, ...body };
    return route.fulfill({ json: row });
  });
  await page.goto('/?lang=en-US');
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async () => {
    const path = '/src/snippet-manager.ts';
    const { SnippetManager } = await import(path);
    await new SnippetManager({ isAuthenticated: () => true, getTerminal: () => null }).open();
  });
  const panel = page.locator('#snippet-panel');
  const edit = panel.locator('[data-snippet-id="1"] [data-action="edit"]');
  const save = panel.locator('#snippet-save-btn');
  await edit.click();
  await expect(save).toBeDisabled();
  const command = panel.locator('#snippet-command-input');
  await command.fill('df -h /');
  await expect(save).toBeEnabled();
  await command.fill(' df -h ');
  await expect(save).toBeDisabled();
  await save.evaluate(button => (button as HTMLButtonElement).form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await panel.locator('#snippet-category-input').fill('Monitoring');
  await save.click();
  await expect(save).toBeHidden();
  await expect(panel.locator('[data-snippet-id="1"]')).toContainText('Monitoring');
  expect(writes).toEqual([{ name: 'Disk space', command: 'df -h', category: 'Monitoring' }]);
  await edit.click();
  await expect(save).toBeDisabled();
});

test.describe('桌面视口', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('PC 端不显示移动端更多操作按钮', async ({ page, baseURL }) => {
    await openTerminalTab(page, baseURL);

    await expect(page.locator('#mobile-more-btn')).toBeHidden();
    await expect(page.locator('#mobile-more-menu')).toBeHidden();
    // 同屏的桌面端操作按钮必须照常可见，避免“一刀切隐藏”式的假通过
    await expect(page.locator('#search-btn')).toBeVisible();
    await expect(page.locator('#export-btn')).toBeVisible();
    await expect(page.locator('#disconnect-btn')).toBeVisible();
  });

  test('抽屉分段胶囊具备可见边缘与明确标签', async ({ page, baseURL }) => {
    await openTerminalTab(page, baseURL);

    const bar = page.locator('#terminal-drawer-segmented-bar');
    await expect(bar).toBeVisible();

    const shape = await bar.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        radius: style.borderRadius,
        borderWidth: style.borderTopWidth,
        borderColor: style.borderTopColor,
        shadow: style.boxShadow,
      };
    });

    expect(shape.radius).toBe('9999px');
    expect(shape.borderWidth).toBe('1px');
    // 边缘必须真实可见：边框不能是透明，且至少有一层投影/描边
    expect(shape.borderColor).not.toMatch(/rgba?\(0,\s*0,\s*0,\s*0\)|transparent/);
    expect(shape.shadow).not.toBe('none');

    // 标签必须浅显易懂，不能再用含糊的“片段”
    const snippetLabel = page.locator('#snippet-toggle-btn .drawer-btn-label');
    await expect(snippetLabel).toHaveAttribute('data-i18n', 'terminal.drawer.snippets');
    await expect(snippetLabel).toHaveText('自定义命令');
    await expect(page.locator('#sftp-toggle-btn .drawer-btn-label')).toHaveText('SFTP');
    await expect(page.locator('#agent-toggle-btn .drawer-btn-label')).toHaveText('Agent');

    // 匿名终端模式下：AI Agent 功能不可用，按钮必须在视觉上完全隐藏（display: none）
    await expect(page.locator('#agent-toggle-btn')).toBeHidden();
    await expect(page.locator('#sftp-toggle-btn')).toBeVisible();
    await expect(page.locator('#snippet-toggle-btn')).toBeVisible();
  });

  test('登录状态下 Agent 图标与标签在四主题下居中对齐', async ({ page }) => {
    await blockOptionalThirdPartyAssets(page);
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
    await page.goto('/?lang=zh-CN');
    await expect(page.locator('#user-space-section')).toBeVisible();

    // 登录后解除 hidden
    await expect(page.locator('#agent-toggle-btn')).not.toHaveClass(/hidden/);

    // 切到终端视图后，分段条内 AI Agent 按钮真实可见
    await page.evaluate(async () => {
      const main = await (window as any).eval("import('/src/main.ts')");
      main.showTerminalWithNewTab('TestServer');
    });

    const bar = page.locator('#terminal-drawer-segmented-bar');
    await expect(bar).toBeVisible();
    await expect(page.locator('#sftp-toggle-btn')).toBeVisible();
    await expect(page.locator('#snippet-toggle-btn')).toBeVisible();
    const agent = page.locator('#agent-toggle-btn');
    await expect(agent).toBeVisible();
    for (const theme of BUILT_IN_THEME_NAMES) {
      await page.mouse.move(0, 0);
      await page.evaluate(async (name) => {
        const modulePath = '/src/theme.ts';
        const { applyBuiltInTheme } = await import(modulePath);
        applyBuiltInTheme(name);
        await document.fonts.ready;
      }, theme);
      for (const hovered of [false, true]) {
        if (hovered) await agent.hover();
        const geometry = await agent.evaluate((button) => {
          const box = button.getBoundingClientRect();
          const icon = button.querySelector('.drawer-btn-icon')!.getBoundingClientRect();
          const svg = button.querySelector('svg')!.getBoundingClientRect();
          const label = button.querySelector('.drawer-btn-label')!.getBoundingClientRect();
          const centerY = (rect: DOMRect) => rect.top + rect.height / 2;
          return {
            wrapperOffset: centerY(icon) - centerY(box),
            glyphOffset: centerY(svg) - centerY(label),
            glyphOverflow: svg.bottom - icon.bottom,
            glyphWidthDifference: svg.width - icon.width,
            gap: label.left - icon.right,
          };
        });
        if (!hovered) {
          await test.info().attach(`drawer-${theme}`, {
            body: await bar.screenshot({ path: test.info().outputPath(`drawer-${theme}.png`) }),
            contentType: 'image/png',
          });
        }
        expect(Math.abs(geometry.wrapperOffset), `${theme}: wrapper center`).toBeLessThan(0.5);
        expect(Math.abs(geometry.glyphOffset), `${theme}: SVG/label center`).toBeLessThan(0.5);
        expect(geometry.glyphOverflow, `${theme}: SVG overflow`).toBeLessThan(0.5);
        expect(Math.abs(geometry.glyphWidthDifference)).toBeLessThan(0.5);
        expect(geometry.gap).toBeGreaterThan(2);
      }
    }
  });

  test('三个侧边抽屉共用同一宽度来源', async ({ page, baseURL }) => {
    await openTerminalTab(page, baseURL);

    const widths = await page.evaluate(async () => {
      const agentModule = await (window as any).eval("import('/src/agent/agent-panel.ts')");
      const sftpModule = await (window as any).eval("import('/src/sftp-panel.ts')");
      const snippetModule = await (window as any).eval("import('/src/snippet-manager.ts')");

      const agent = new agentModule.AgentPanel(document.getElementById('terminal-area')!, true);
      agent.show();

      const sftp = new sftpModule.SFTPPanel(() => null);
      sftp.visible = true;

      const snippets = new snippetModule.SnippetManager({
        getTerminal: () => null,
        isAuthenticated: () => false,
      });
      await snippets.open();

      const widthOf = (selector: string): number =>
        Math.round(document.querySelector(selector)!.getBoundingClientRect().width);

      return {
        agent: widthOf('#agent-panel'),
        sftp: widthOf('[data-sftp-panel]'),
        snippet: widthOf('#snippet-panel'),
      };
    });

    // 1280 视口：min(clamp(420px, 40vw, 600px), 100vw) === 512px
    expect(widths).toEqual({ agent: 512, sftp: 512, snippet: 512 });
  });

  test('点击抽屉按钮时液态透镜滑块出现，收起时泊位', async ({ page, baseURL }) => {
    await openTerminalTab(page, baseURL);

    const snippetBtn = page.locator('#snippet-toggle-btn');
    const lens = page.locator('.drawer-segmented-lens');

    // 初始未打开任何抽屉：透镜隐藏
    await expect(snippetBtn).toHaveAttribute('aria-selected', 'false');
    expect(await lens.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');

    await snippetBtn.click();

    // 透镜需真实出现且具有非零宽度（= 弹簧已驱动到目标位置）
    await expect(snippetBtn).toHaveAttribute('aria-selected', 'true');
    await expect.poll(async () => lens.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    await expect
      .poll(async () =>
        lens.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 8 && el.style.transform.startsWith('translateX');
        })
      )
      .toBe(true);

    // 再次点击当前激活按钮：抽屉与透镜一起泊位
    await snippetBtn.click();
    await expect(snippetBtn).toHaveAttribute('aria-selected', 'false');
    await expect.poll(async () => lens.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
  });

  test('使用 AI Agent 时点击标签新建连接按钮，AI Agent 窗口主动收起', async ({ page }) => {
    await blockOptionalThirdPartyAssets(page);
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
    await page.route('**/api/servers/*/memory', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ workLogs: [], knowledge: [] }),
      })
    );
    await page.goto('/?lang=zh-CN');
    await expect(page.locator('#user-space-section')).toBeVisible();

    // 在终端视图中创建一个标签页并挂载
    await page.evaluate(async () => {
      const main = await (window as any).eval("import('/src/main.ts')");
      const { terminal } = main.showTerminalWithNewTab('Server-1', {
        host: '127.0.0.1',
        port: 22,
        serverId: 101,
      });
      terminal.mount();
      const tm = main.getTabManager();
      // 模拟 SSH 就绪，初始化 Agent 面板并展开
      const activeTab = tm.getActiveTab();
      if (activeTab) {
        const agentModule = await (window as any).eval("import('/src/agent/agent-panel.ts')");
        activeTab.agentPanel = new agentModule.AgentPanel(document.body, true, 101);
        activeTab.agentPanel.render();
        activeTab.agentPanel.show();
      }
    });

    const agentPanel = page.locator('#agent-panel');
    await expect(agentPanel).toBeVisible();
    await expect(page.locator('body')).toHaveClass(/agent-panel-open/);

    // 点击标签栏上的“新建连接”按钮 (+)
    const newTabBtn = page.locator('#new-tab-btn');
    await expect(newTabBtn).toBeVisible();
    await newTabBtn.click();

    // 页面应切换至服务器列表区域
    await expect(page.locator('#user-space-section')).toBeVisible();
    await expect(page.locator('#terminal-section')).toBeHidden();

    // AI Agent 窗口必须主动收起，body 移除 agent-panel-open 类
    await expect(agentPanel).toBeHidden();
    await expect(page.locator('body')).not.toHaveClass(/agent-panel-open/);
  });
});

test.describe('移动端视口', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('窄屏触控设备保留更多操作入口且隐藏桌面分段条', async ({ page, baseURL }) => {
    await openTerminalTab(page, baseURL);

    await expect(page.locator('#mobile-more-btn')).toBeVisible();
    await expect(page.locator('#terminal-drawer-segmented-bar')).toBeHidden();
  });
});
