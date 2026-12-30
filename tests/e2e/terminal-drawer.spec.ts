import { expect, test, type Page } from './fixtures';
import { mockSocketURL } from './helpers';

async function openTerminalTab(page: Page, baseURL: string | undefined): Promise<void> {
  const wsUrl = encodeURIComponent(mockSocketURL('/api/ssh?token=drawer-preview', baseURL));
  await page.routeWebSocket('**/api/ssh?token=drawer-preview', socket => {
    socket.onMessage(() => {});
  });
  await page.goto(`/?wsUrl=${wsUrl}&name=DrawerPreview&host=127.0.0.1&port=22&lang=zh-CN`);
  await expect(page.locator('.terminal-app-header')).toBeVisible();
}

test('独立终端拒绝同源非 SSH 终端路径且不打开套接字', async ({ page, baseURL }) => {
  let opened = false;
  await page.routeWebSocket('**/api/ssh/sftp*', () => {
    opened = true;
  });
  const wsUrl = mockSocketURL('/api/ssh/sftp?token=fixture', baseURL);
  await page.goto('/?' + new URLSearchParams({ wsUrl, lang: 'en-US' }));
  await expect(page.getByText('Error: Invalid or untrusted WebSocket URL.')).toBeVisible();
  expect(opened).toBe(false);
});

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

  test('PC 端隐藏移动更多入口，匿名隐藏 Agent，点击抽屉触发分段滑块并共用宽度', async ({ page, baseURL }) => {
    await openTerminalTab(page, baseURL);

    await expect(page.locator('#mobile-more-btn')).toBeHidden();
    await expect(page.locator('#search-btn')).toBeVisible();
    await expect(page.locator('#terminal-drawer-segmented-bar')).toBeVisible();
    await expect(page.locator('#agent-toggle-btn')).toBeHidden();
    await expect(page.locator('#sftp-toggle-btn')).toBeVisible();
    await expect(page.locator('#snippet-toggle-btn')).toBeVisible();

    const snippetBtn = page.locator('#snippet-toggle-btn');
    const lens = page.locator('.drawer-segmented-lens');
    await expect(snippetBtn).toHaveAttribute('aria-selected', 'false');
    await snippetBtn.click();
    await expect(snippetBtn).toHaveAttribute('aria-selected', 'true');
    await expect.poll(async () => lens.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    await snippetBtn.click();
    await expect(snippetBtn).toHaveAttribute('aria-selected', 'false');
    await expect.poll(async () => lens.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
  });

  test('登录后解锁 Agent 按钮，点击新建连接按钮时主动收起 Agent 面板', async ({ page }) => {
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
    await expect(page.locator('#agent-toggle-btn')).not.toHaveClass(/hidden/);

    await page.evaluate(async () => {
      const main = await (window as any).eval("import('/src/main.ts')");
      const { terminal } = main.showTerminalWithNewTab('Server-1', {
        host: '127.0.0.1',
        port: 22,
        serverId: 101,
      });
      terminal.mount();
      const activeTab = main.getTabManager().getActiveTab();
      if (activeTab) {
        const agentModule = await (window as any).eval("import('/src/agent/agent-panel.ts')");
        activeTab.agentPanel = new agentModule.AgentPanel(document.body, true, 101);
        activeTab.agentPanel.render();
        activeTab.agentPanel.show();
      }
    });

    await expect(page.locator('#agent-toggle-btn')).toBeVisible();
    const agentPanel = page.locator('#agent-panel');
    await expect(agentPanel).toBeVisible();
    await expect(page.locator('body')).toHaveClass(/agent-panel-open/);

    await page.locator('#new-tab-btn').click();
    await expect(page.locator('#user-space-section')).toBeVisible();
    await expect(agentPanel).toBeHidden();
    await expect(page.locator('body')).not.toHaveClass(/agent-panel-open/);
  });
});
