import { expect, test, type Page } from './fixtures';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function mount(page: Page, withTabs = false) {
  await page.goto('/?lang=en-US');
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async (withTabs) => {
    const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new SFTPPanel(() => null);
    panel.bindEvents(); panel.visible = true; panel.sftpReady = true;
    panel.container.style.transform = 'translateX(0)';
    const messages: any[] = [];
    panel.sendJSON = (data: any) => messages.push(data);
    panel.handleMessage({
      type: 'sftp_list_result', path: '/files', entries: Array.from({ length: 5 }, (_, i) => ({
        name: `file-${i}.txt`, type: i === 0 ? 'dir' : 'file', isDir: i === 0, isLink: false,
        size: 1, sizeFormatted: '1 B', permissions: '-rw-r--r--', permissionsRaw: 0o100644, modifiedTime: 1,
      })),
    });
    const state: any = { panel, messages };
    if (withTabs) {
      const { getTabManager } = await (window as any).eval("import('/src/main.ts')");
      const tm = getTabManager();
      const first = tm.createTab('First'); const second = tm.createTab('Second');
      tm.switchTab(first.id); first.sftpPanel = panel;
      document.getElementById('auth-section')!.classList.add('hidden');
      document.getElementById('terminal-section')!.classList.remove('hidden');
      document.getElementById('terminal-section')!.classList.add('flex');
      document.body.classList.add('terminal-active');
      Object.assign(state, { tm, first, second });
    }
    (window as any).__sftpTouch = state;
  }, withTabs);
}

const selected = (page: Page) => page.locator('[data-sftp-entries] [aria-selected="true"]').count();

test('工具栏左侧固定操作区不随右侧滚动区域位移或透出文字', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mount(page);
  const bar = page.locator('.sftp-panel-actions');
  await page.evaluate(async () => {
    const { applyBuiltInTheme } = await (window as any).eval("import('/src/theme.ts')");
    const { setLocale } = await (window as any).eval("import('/src/i18n/index.ts')");
    applyBuiltInTheme('liquid-glass');
    setLocale('zh-CN');
    await document.fonts.ready;
  });
  for (const multi of [false, true]) {
    if (multi) {
      await page.locator('[data-sftp-multi-btn]').tap();
      await expect(page.locator('[data-sftp-multi-btn]')).toHaveAttribute('aria-pressed', 'true');
    }
    const geometry = await bar.evaluate((node, multi) => {
      const fixed = node.querySelector('.sftp-touch-actions')!;
      const scroller = node.querySelector('.sftp-actions-scroll')!;
      scroller.scrollLeft = 0;
      const before = fixed.getBoundingClientRect();
      const scrollerBox = scroller.getBoundingClientRect();
      scroller.scrollLeft = multi ? scroller.scrollWidth : 40;
      const after = fixed.getBoundingClientRect();
      return {
        scrollLeft: scroller.scrollLeft,
        fixedShift: after.left - before.left,
        noOverlap: scrollerBox.left >= after.right - 1,
        overflowX: getComputedStyle(scroller).overflowX,
      };
    }, multi);
    expect(geometry.scrollLeft).toBeGreaterThan(0);
    expect(Math.abs(geometry.fixedShift)).toBeLessThan(0.5);
    expect(geometry.noOverlap).toBe(true);
    expect(geometry.overflowX).toBe('auto');
  }
});

test('pure touch multi-select handles disjoint toggle, select-all, dblclick guard, batch delete and explicit open', async ({ page }) => {
  await mount(page);
  await page.locator('[data-sftp-multi-btn]').tap();
  await page.evaluate(() => {
    const state = (window as any).__sftpTouch;
    state.origOpenEntry = state.panel.openEntry.bind(state.panel);
    state.panel.openEntry = () => { throw new Error('must not open in multi-select'); };
  });
  await page.locator('.sftp-entry').nth(1).dispatchEvent('dblclick');
  await page.locator('.sftp-entry').nth(1).tap();
  await page.locator('.sftp-entry').nth(3).tap();
  expect(await selected(page)).toBe(2);
  await expect(page.locator('[data-sftp-open-btn]')).toBeDisabled();
  await page.locator('.sftp-entry').nth(1).locator('input').tap();
  expect(await selected(page)).toBe(1);
  await page.locator('[data-sftp-select-all-btn]').tap();
  expect(await selected(page)).toBe(5);
  await page.locator('[data-sftp-clear-selection-btn]').tap();
  expect(await selected(page)).toBe(0);

  await page.locator('.sftp-entry').nth(1).tap();
  await page.locator('.sftp-entry').nth(3).tap();
  await page.locator('[data-sftp-delete-btn]').tap();
  await page.locator('.app-dialog__button--confirm').tap();
  await expect.poll(() => page.evaluate(() => (window as any).__sftpTouch.messages.filter((m: any) => m.type === 'sftp_delete').length)).toBe(2);

  await page.evaluate(() => {
    const state = (window as any).__sftpTouch;
    state.panel.openEntry = state.origOpenEntry;
  });
  await page.locator('[data-sftp-clear-selection-btn]').tap();
  await page.locator('[data-sftp-multi-btn]').tap();
  await page.locator('.sftp-entry').first().tap();
  await page.locator('[data-sftp-open-btn]').tap();
  expect(await page.evaluate(() => (window as any).__sftpTouch.messages)).toContainEqual({
    type: 'sftp_list', path: '/files/file-0.txt', requestId: expect.stringMatching(/^list-\d+$/),
  });
  await expect(page.locator('[data-sftp-multi-btn]')).toHaveAttribute('aria-pressed', 'false');
});

test('active transfer confirmation guards close, connection-page, drawer, tab switch and disposal', async ({ page }) => {
  await mount(page, true);
  await page.evaluate(() => {
    const { panel, messages } = (window as any).__sftpTouch;
    panel.downloadActive = true;
    panel.ws = { readyState: WebSocket.OPEN, send: (data: string) => messages.push(JSON.parse(data)), close() {} };
  });

  // Duplicate close prompts ask once; cancel keeps panel open without closing SFTP.
  await page.locator('[data-sftp-close-btn]').tap();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.evaluate(() => (window as any).__sftpTouch.panel.requestHide());
  await page.locator('.app-dialog__button--cancel').tap();
  expect(await page.evaluate(() => (window as any).__sftpTouch.panel.isVisible())).toBe(true);
  expect(await page.evaluate(() => (window as any).__sftpTouch.messages)).toEqual([]);

  // Connection-page navigation & drawer switch preserve active transfer on cancel.
  await page.evaluate(async () => {
    const { showConnectionPage } = await (window as any).eval("import('/src/main.ts')");
    showConnectionPage();
  });
  await page.locator('.app-dialog__button--cancel').tap();
  await expect(page.locator('#terminal-section')).toBeVisible();
  await page.evaluate(() => document.getElementById('mobile-snippets-btn')!.click());
  await page.locator('.app-dialog__button--cancel').tap();
  expect(await page.evaluate(() => (window as any).__sftpTouch.panel.isVisible())).toBe(true);

  // Confirming close performs normal cleanup.
  await page.locator('[data-sftp-close-btn]').tap();
  await page.locator('.app-dialog__button--confirm').tap();
  await expect.poll(() => page.evaluate(() => (window as any).__sftpTouch.panel.isVisible())).toBe(false);
  expect(await page.evaluate(() => (window as any).__sftpTouch.messages)).toContainEqual({ type: 'sftp_close' });

  // Tab switch cancel stays on current tab; forced disposal invalidates late approval.
  await page.evaluate(() => {
    const { panel, second } = (window as any).__sftpTouch;
    panel.visible = true;
    panel.container.style.transform = 'translateX(0)';
    panel.uploadActive = true;
    (document.querySelector(`[data-tab-id="${second.id}"]`) as HTMLElement).click();
  });
  await page.locator('.app-dialog__button--cancel').tap();
  expect(await page.evaluate(() => (window as any).__sftpTouch.tm.getActiveTab().label)).toBe('First');
  await page.evaluate(() => {
    const { tm, panel } = (window as any).__sftpTouch;
    tm.runAfterTransferConfirmation(() => { throw new Error('late approval must not navigate'); });
    panel.dispose();
  });
  await page.locator('.app-dialog__button--confirm').tap();
  expect(await page.evaluate(() => (window as any).__sftpTouch.tm.getActiveTab().label)).toBe('First');
});
