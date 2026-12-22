import { expect, test } from './fixtures';

test('终端标签页支持内联重命名、IME 组合键保护、空值恢复与右键上下文菜单', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#connection-form')).toBeVisible();

  await page.evaluate(async () => {
    document.getElementById('terminal-section')?.classList.remove('hidden');
    document.getElementById('terminal-section')?.classList.add('flex');
    const tabModule = await (window as any).eval("import('/src/tab-manager.ts')");
    const manager = new tabModule.TabManager('tab-bar', 'terminal-area');
    manager.createTab('Server-Alpha', { host: '192.168.1.10', port: 22 });
    manager.createTab('Server-Beta', { host: '10.0.0.2', port: 22 });
    manager.renderTabBar();
    (window as any).__testTabManager = manager;
  });

  const label = page.locator('#tab-bar .tab-label').first();
  await expect(label).toHaveText('Server-Alpha');

  // 双击重命名
  await label.dblclick();
  const input = page.locator('#tab-bar .tab-rename-input');
  await expect(input).toBeVisible();
  await input.fill('Production-DB');
  await input.press('Enter');
  await expect(label).toHaveText('Production-DB');

  // IME 组词期间 Enter/Escape 不提交或退出
  await label.dblclick();
  const imeResult = await input.evaluate((el: HTMLInputElement) => {
    const key = (key: string, keyCode: number) => el.dispatchEvent(new KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key, keyCode,
    }));
    el.value = 'shujuku';
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    key('Enter', 13);
    key('Escape', 27);
    const during = el.isConnected;
    el.value = '数据库';
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '数据库' }));
    key('Enter', 229);
    const afterConfirm = el.isConnected;
    key('Enter', 13);
    return { during, afterConfirm };
  });
  expect(imeResult).toEqual({ during: true, afterConfirm: true });
  await expect(label).toHaveText('数据库');

  // 提交纯空格或失焦空字符串均恢复原标签名
  await label.dblclick();
  await input.fill('   ');
  await input.press('Enter');
  await expect(input).toHaveCount(0);
  await expect(label).toHaveText('数据库');

  await label.dblclick();
  await input.fill('');
  await page.locator('#terminal-area').click();
  await expect(input).toHaveCount(0);
  await expect(label).toHaveText('数据库');

  // 右键菜单、外部点击关闭、菜单触发重命名及关闭其他标签页
  const tabItem = page.locator('#tab-bar .tab-item').first();
  const menu = page.locator('#tab-context-menu');
  await tabItem.click({ button: 'right' });
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('重命名标签页');
  await expect(menu).toContainText('克隆会话');
  await expect(menu).toContainText('关闭其他标签页');

  await page.locator('#terminal-area').click();
  await expect(menu).toHaveCount(0);

  await tabItem.click({ button: 'right' });
  await menu.getByText('重命名标签页').click();
  await expect(menu).toHaveCount(0);
  await expect(input).toBeVisible();
  await input.press('Escape');
  await expect(input).toHaveCount(0);

  await tabItem.click({ button: 'right' });
  await menu.getByText('关闭其他标签页').click();
  await expect(page.locator('#tab-bar .tab-item')).toHaveCount(1);
  await expect(page.locator('#tab-bar .tab-label')).toHaveText('数据库');
});
