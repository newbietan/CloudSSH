import { expect, test, type Page } from './fixtures';

test('only the latest directory request updates the view, including errors and CR names', async ({ page }) => {
  await mountList(page);
  const result = await page.evaluate(() => {
    const { __listPanel: panel, __listSentFrames: sent, __listEntries: entries } = window as any;
    panel.navigate('/older');
    panel.navigate('/newer');
    const [older, newer] = sent;
    const name = 'left\rright.txt';
    panel.handleMessage({ ...newer, type: 'sftp_list_result',
      entries: [{ ...entries[0], name }] });
    panel.handleMessage({ ...older, type: 'sftp_list_result', entries: [] });
    panel.handleMessage({ type: 'sftp_error', operation: 'list', requestId: older.requestId });
    return { current: panel.currentPath, ready: panel.listReady, exact: panel.entryRows.has(name) };
  });
  expect(result).toEqual({ current: '/newer', ready: true, exact: true });
});

test('hiding an unused or connecting panel never dials or revives a stale socket', async ({ page }) => {
  await page.goto('/?lang=en-US');
  const result = await page.evaluate(async () => {
    const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
    const sockets: any[] = [];
    const panel = new SFTPPanel(() => () => {
      const socket = { readyState: WebSocket.CONNECTING, close() {} };
      sockets.push(socket);
      return socket;
    });
    panel.hide();
    const unused = sockets.length;
    let heartbeats = 0;
    panel.startHeartbeat = () => { heartbeats++; };
    panel.sendJSON({ type: 'sftp_init' });
    panel.hide();
    sockets[0].onopen();
    panel.dispose();
    return { unused, sockets: sockets.length, heartbeats };
  });
  expect(result).toEqual({ unused: 0, sockets: 1, heartbeats: 0 });
});

async function mountList(page: Page, count = 6, path = '/var/log/nginx') {
  await page.goto('/?lang=en-US');
  await page.evaluate(async ({ count, path }) => {
    const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
    const panel = new SFTPPanel(() => null);
    panel.bindEvents();
    panel.visible = true;
    panel.sftpReady = true;
    panel.container.style.transform = 'translateX(0)';
    const entries = Array.from({ length: count }, (_, index) => ({
      name: `file-${String(index).padStart(4, '0')}.txt`, type: 'file',
      size: index + 1, sizeFormatted: `${index + 1} B`, permissions: '-rw-r--r--',
      permissionsRaw: 0o100644, modifiedTime: index, isDir: false, isLink: false,
    }));
    const opened: string[] = [];
    const sentFrames: Array<Record<string, unknown>> = [];
    panel.openEntry = async (entry: { name: string }) => { opened.push(entry.name); };
    panel.sendJSON = (frame: Record<string, unknown>) => { sentFrames.push(frame); };
    panel.handleMessage({ type: 'sftp_list_result', path, entries });
    (window as any).__listPanel = panel;
    (window as any).__listEntries = entries;
    (window as any).__listOpened = opened;
    (window as any).__listSentFrames = sentFrames;
  }, { count, path });
}

async function selectedNames(page: Page) {
  const names = await page.locator('[data-sftp-entries] [aria-selected="true"]').evaluateAll(
    (rows) => rows.map((row) => (row as HTMLElement).dataset.name).sort()
  );
  const highlighted = await page.locator('[data-sftp-entries] .bg-surface-variant').evaluateAll(
    (rows) => rows.map((row) => (row as HTMLElement).dataset.name).sort()
  );
  expect(highlighted).toEqual(names);
  return names;
}

const row = (page: Page, index: number) =>
  page.locator(`[data-sftp-entries] [data-name="file-${String(index).padStart(4, '0')}.txt"]`);

test('row selection, Shift text guard, context menu, sort/refresh, breadcrumbs, new-file, and dispose cleanup', async ({ page }) => {
  await mountList(page);

  // 1. Shift-click on filename selects rows without browser text selection; Ctrl/Cmd & right-click selection.
  const firstName = row(page, 0).locator('span[title]');
  const lastName = row(page, 2).locator('span[title]');
  await firstName.click({ position: { x: 16, y: 7 } });
  await lastName.click({ position: { x: 38, y: 7 }, modifiers: ['Shift'] });
  expect(await selectedNames(page)).toEqual(['file-0000.txt', 'file-0001.txt', 'file-0002.txt']);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('');
  expect(await lastName.evaluate((el) => getComputedStyle(el).userSelect)).not.toBe('none');
  await row(page, 1).dispatchEvent('click', { ctrlKey: true });
  expect(await selectedNames(page)).toEqual(['file-0000.txt', 'file-0002.txt']);
  await row(page, 3).click({ modifiers: ['Meta'] });
  expect(await selectedNames(page)).toEqual(['file-0000.txt', 'file-0002.txt', 'file-0003.txt']);
  await row(page, 0).locator('span').first().click({ button: 'right' });
  expect(await selectedNames(page)).toEqual(['file-0000.txt', 'file-0002.txt', 'file-0003.txt']);
  await page.evaluate(() => (window as any).__listPanel.hideContextMenu());
  await row(page, 5).locator('span').nth(1).click({ button: 'right' });
  expect(await selectedNames(page)).toEqual(['file-0005.txt']);
  await page.locator('[data-sftp-context-menu] > button').first().click();
  expect(await page.evaluate(() => (window as any).__listOpened)).toEqual(['file-0005.txt']);

  // Keyboard context menu (Shift+F10) focus management.
  await row(page, 1).focus();
  await page.keyboard.press('Shift+F10');
  const contextMenu = page.getByRole('menu');
  const items = contextMenu.getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(contextMenu).toHaveCount(0);
  await expect(row(page, 1)).toBeFocused();

  // 2. Sort and repeated refreshes preserve highlight and single-fire dblclick.
  await row(page, 2).click();
  await page.locator('[data-sftp-sort-size]').click();
  expect(await selectedNames(page)).toEqual(['file-0002.txt']);
  await page.locator('[data-sftp-entries] .sftp-entry').first().locator('span').nth(1).dblclick();
  expect(await page.evaluate(() => (window as any).__listOpened)).toEqual(['file-0005.txt', 'file-0005.txt']);
  await page.evaluate(() => {
    const panel = (window as any).__listPanel;
    for (let i = 0; i < 3; i++) panel.handleMessage({ type: 'sftp_list_result', path: '/var/log/nginx', entries: (window as any).__listEntries });
  });
  await page.locator('[data-sftp-entries] .sftp-entry').last().locator('span').first().dblclick();
  expect(await page.evaluate(() => (window as any).__listOpened)).toEqual(['file-0005.txt', 'file-0005.txt', 'file-0000.txt']);

  // 3. Breadcrumbs & new-file dialog.
  await expect(page.locator('[data-sftp-breadcrumbs] .sftp-crumb-item')).toHaveCount(4);
  await page.locator('[data-sftp-breadcrumbs] .sftp-crumb-item[data-path="/var"]').click();
  expect(await page.evaluate(() => (window as any).__listSentFrames))
    .toContainEqual(expect.objectContaining({ type: 'sftp_list', path: '/var' }));
  await page.evaluate(() => (window as any).__listPanel.handleMessage({ type: 'sftp_list_result', path: '/files', entries: (window as any).__listEntries }));
  await page.click('[data-sftp-new-file-btn]');
  await expect(page.locator('dialog.app-dialog')).toBeVisible();
  await page.locator('dialog.app-dialog .app-dialog__button--cancel').click();
  await expect(page.locator('dialog.app-dialog')).toBeHidden();

  // 4. Select-all, Escape, empty refresh, and dispose cleanup.
  await row(page, 0).click();
  await page.keyboard.press('ControlOrMeta+A');
  expect(await selectedNames(page)).toHaveLength(6);
  await page.keyboard.press('Escape');
  expect(await selectedNames(page)).toEqual([]);
  await page.evaluate(() => (window as any).__listPanel.handleMessage({ type: 'sftp_list_result', path: '/empty', entries: [] }));
  await page.keyboard.press('ControlOrMeta+A');
  await expect(page.locator('[data-sftp-download-btn]')).toBeDisabled();
  await page.evaluate(() => {
    const oldPanel = (window as any).__listPanel;
    const entries = (window as any).__listEntries;
    oldPanel.handleMessage({ type: 'sftp_list_result', path: '/files', entries });
    oldPanel.clearSelection();
    oldPanel.dispose();
    (window as any).__oldListPanel = oldPanel;
    const panel = new oldPanel.constructor(() => null);
    panel.bindEvents();
    panel.visible = true;
    panel.sftpReady = true;
    panel.container.style.transform = 'translateX(0)';
    panel.handleMessage({ type: 'sftp_list_result', path: '/new', entries: entries.slice(0, 2) });
    (window as any).__listPanel = panel;
  });
  await page.keyboard.press('ControlOrMeta+A');
  expect(await selectedNames(page)).toHaveLength(2);
  expect(await page.evaluate(() => {
    const old = (window as any).__oldListPanel;
    return [old.selectedEntries.size, old.entryRows.size, old.highlightedNames.size];
  })).toEqual([0, 0, 0]);
});

test('large-list event delegation registers fixed host listeners and updates ARIA deltas only', async ({ page }) => {
  await page.goto('/?lang=en-US');
  const metrics = await page.evaluate(async () => {
    const { SFTPPanel } = await (window as any).eval("import('/src/sftp-panel.ts')");
    let rowRegistrations = 0, hostRegistrations = 0, ariaWrites = 0;
    const originalAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (this instanceof Element && ['click', 'dblclick', 'contextmenu'].includes(type)) {
        if (this.classList.contains('sftp-entry')) rowRegistrations++;
        if (this.hasAttribute('data-sftp-entries')) hostRegistrations++;
      }
      return originalAdd.call(this, type, listener, options);
    };
    const panel = new SFTPPanel(() => null);
    panel.bindEvents();
    const entries = Array.from({ length: 2000 }, (_, index) => ({
      name: `file-${String(index).padStart(4, '0')}.txt`, type: 'file',
      size: index, sizeFormatted: `${index} B`, permissions: '-rw-r--r--',
      permissionsRaw: 0o100644, modifiedTime: index, isDir: false, isLink: false,
    }));
    const refresh = () => panel.handleMessage({ type: 'sftp_list_result', path: '/large', entries });
    refresh();
    const registrationsPerRender = rowRegistrations;
    refresh();
    const registrationsOnRefresh = rowRegistrations - registrationsPerRender;
    EventTarget.prototype.addEventListener = originalAdd;
    const list = document.querySelector('[data-sftp-entries]')!;
    const originalSet = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if (name === 'aria-selected' && this.classList.contains('sftp-entry')) ariaWrites++;
      return originalSet.call(this, name, value);
    };
    const click = (index: number) => list.children[index].firstElementChild!.dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    click(0); const writesFirstClick = ariaWrites;
    ariaWrites = 0; click(1); const writesNextClick = ariaWrites;
    ariaWrites = 0; click(1); const writesUnchangedClick = ariaWrites;
    Element.prototype.setAttribute = originalSet;
    panel.dispose();
    return {
      rows: list.children.length, registrationsPerRender, registrationsOnRefresh,
      hostRegistrations, writesFirstClick, writesNextClick, writesUnchangedClick,
    };
  });
  expect(metrics).toEqual({
    rows: 2000, registrationsPerRender: 0, registrationsOnRefresh: 0,
    hostRegistrations: 3, writesFirstClick: 1, writesNextClick: 2, writesUnchangedClick: 0,
  });
});
