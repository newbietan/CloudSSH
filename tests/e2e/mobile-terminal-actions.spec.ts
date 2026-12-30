import { expect, test, type Page } from './fixtures';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function mount(page: Page) {
  await page.goto('/?lang=en-US');
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async () => {
    const { getTabManager } = await (window as any).eval("import('/src/main.ts')");
    document.getElementById('auth-section')!.classList.add('hidden');
    document.getElementById('terminal-section')!.classList.remove('hidden');
    document.getElementById('terminal-section')!.classList.add('flex');
    document.body.classList.add('terminal-active');
    const tm = getTabManager();
    const first = tm.createTab('First'); const second = tm.createTab('Second');
    tm.switchTab(first.id);
    const terminal = first.terminal;
    const sent: string[] = [];
    const socket = {
      readyState: WebSocket.OPEN as number,
      send: (data: string) => sent.push(data),
      close() { this.readyState = WebSocket.CLOSED; },
    };
    terminal.ws = socket;
    terminal.setupWebSocketHandlers();
    terminal.sessionReady = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => { throw new Error('denied'); } },
    });
    (window as any).__actions = { tm, first, second, terminal, sent, socket };
  });
}

async function pasteFallback(page: Page) {
  await page.evaluate(() => { void (window as any).__actions.terminal.pasteFromClipboard(); });
  await expect(page.locator('.terminal-paste-dialog')).toBeVisible();
}

test('manual paste enforces shell readiness, bounds, bracketed paste, single dialog and lifecycle guards', async ({ page }) => {
  await mount(page);
  expect(await page.evaluate(async () => {
    const { terminal } = (window as any).__actions;
    terminal.sessionReady = false;
    return terminal.pasteFromClipboard();
  })).toBe(false);
  await expect(page.locator('.terminal-paste-dialog')).toHaveCount(0);

  await page.evaluate(async () => {
    const { terminal } = (window as any).__actions;
    terminal.sessionReady = true;
    await new Promise<void>(resolve => terminal.terminal.write('\x1b[?2004h', resolve));
  });
  await pasteFallback(page);
  const input = page.locator('.terminal-paste-dialog textarea');
  await input.fill('one\ntwo\n');
  await input.press('Enter');
  expect(await page.evaluate(() => (window as any).__actions.sent)).toEqual([]);
  await input.fill('x'.repeat(65537));
  await expect(page.locator('.terminal-paste-dialog button[type=submit]')).toBeDisabled();
  await expect(page.locator('.terminal-paste-dialog [role=alert]')).toContainText('65,536');
  await input.fill('one\ntwo\n');
  await page.locator('.terminal-paste-dialog button[type=submit]').tap();
  await expect(page.locator('.terminal-paste-dialog')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__actions.sent)).toEqual(['\x1b[200~one\rtwo\r\x1b[201~']);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => /paste/i.test(key)))).toEqual([]);

  // Repeated paste does not stack; cancel, tab switch, socket replacement and disconnect discard drafts.
  await page.evaluate(() => { (window as any).__actions.sent.length = 0; });
  await pasteFallback(page);
  await page.locator('.terminal-paste-dialog textarea').fill('secret draft');
  await page.evaluate(() => { void (window as any).__actions.terminal.pasteFromClipboard(); });
  await expect(page.locator('.terminal-paste-dialog')).toHaveCount(1);
  await page.locator('.terminal-paste-dialog .app-dialog__button--cancel').tap();
  await expect(page.locator('.terminal-paste-dialog')).toHaveCount(0);

  await pasteFallback(page);
  await page.locator('.terminal-paste-dialog textarea').fill('tab switch draft');
  await page.evaluate(() => {
    const { tm, second } = (window as any).__actions;
    tm.switchTab(second.id);
  });
  await expect(page.locator('.terminal-paste-dialog')).toHaveCount(0);

  await page.evaluate(() => {
    const state = (window as any).__actions;
    state.tm.switchTab(state.first.id);
    navigator.clipboard.readText = () => new Promise<string>(resolve => { state.resolveRead = resolve; });
    state.pendingPaste = state.terminal.pasteFromClipboard();
    state.terminal.ws = { ...state.socket };
    state.resolveRead('late secret');
  });
  expect(await page.evaluate(() => (window as any).__actions.pendingPaste)).toBe(false);

  await page.evaluate(() => {
    const state = (window as any).__actions;
    state.terminal.ws = state.socket;
    navigator.clipboard.readText = async () => { throw new Error('denied'); };
  });
  await pasteFallback(page);
  await page.locator('.terminal-paste-dialog textarea').fill('do not send');
  await page.evaluate(() => (window as any).__actions.socket.onclose({ code: 1000 }));
  await expect(page.locator('.terminal-paste-dialog')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__actions.sent)).toEqual([]);
});

test('mobile menu keeps tab actions in viewport and supports rename, saved-server duplicate and close-other', async ({ page }) => {
  await mount(page);
  const connections: string[] = [];
  await page.route('**/api/servers/7/connect', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const url = new URL(page.url());
    const wsUrl = `ws://${url.host}/api/ssh?token=mobile-clone-${connections.length + 1}`;
    connections.push(wsUrl);
    await route.fulfill({ json: { wsUrl } });
  });
  await page.routeWebSocket('**/api/ssh?token=mobile-clone-*', socket => {
    socket.onMessage(() => {});
  });

  // Check the edge during the spring overshoot independent of CI frame timing.
  const animationFrame = await page.addStyleTag({
    content: '#tab-context-menu { animation-play-state: paused; animation-delay: calc(var(--motion-fast) * -0.7); }',
  });
  await page.locator('#mobile-more-btn').tap();
  await page.locator('#mobile-tab-actions-btn').tap();
  const menu = page.locator('#tab-context-menu');
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  await animationFrame.evaluate(node => { node.parentNode?.removeChild(node); });

  await menu.getByRole('button', { name: 'Rename' }).tap();
  await page.locator('.tab-rename-input').fill('Renamed');
  await page.locator('.tab-rename-input').press('Enter');
  expect(await page.evaluate(() => (window as any).__actions.tm.getActiveTab().label)).toBe('Renamed');

  // Switch to a saved-server tab and duplicate twice for independent connections.
  await page.evaluate(() => {
    const state = (window as any).__actions;
    state.tm.setUser(42);
    state.tm.createTab('Saved', { serverId: 7, host: 'example.com', port: 22 });
    document.getElementById('auth-section')!.classList.add('hidden');
    document.getElementById('terminal-section')!.classList.remove('hidden');
    document.getElementById('terminal-section')!.classList.add('flex');
    document.body.classList.add('terminal-active');
  });
  const baseCount = await page.evaluate(() => (window as any).__actions.tm.getTabCount());
  for (let index = 0; index < 2; index++) {
    await page.locator('#mobile-more-btn').tap();
    await page.locator('#mobile-tab-actions-btn').tap();
    await menu.getByRole('button', { name: 'Duplicate session' }).tap();
    await expect.poll(() => page.evaluate(() => (window as any).__actions.tm.getTabCount())).toBe(baseCount + index + 1);
  }
  expect(connections).toHaveLength(2);
  expect(new Set(connections).size).toBe(2);

  await page.locator('#mobile-more-btn').tap();
  await page.locator('#mobile-tab-actions-btn').tap();
  await menu.getByRole('button', { name: 'Close other tabs' }).tap();
  expect(await page.evaluate(() => (window as any).__actions.tm.getTabCount())).toBe(1);
});
