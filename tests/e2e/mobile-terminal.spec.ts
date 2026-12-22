import { holdAnimationFrames } from './browser-timing';
import { expect, type Page, test } from './fixtures';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('窄屏表单无溢出、移动端终端紧凑布局与抽屉入口完整', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route((url) => url.pathname === '/api/known-hosts', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: null }) : route.fallback()
  );
  await page.routeWebSocket('**/api/ssh', (socket) => {
    socket.onMessage((message) => {
      if (typeof message !== 'string') return;
      const frame = JSON.parse(message);
      if (frame.host) socket.send(JSON.stringify({ type: 'status', event: 'shell_ready' }));
    });
  });
  await page.goto('/?lang=zh-CN');

  await expect(page.locator('#connection-form')).toBeVisible();
  const layout = await page.locator('#auth-section').evaluate((section) => {
    const hostInput = document.getElementById('host')!;
    const box = section.querySelector<HTMLElement>('.cyber-box')!;
    return {
      documentWidth: document.documentElement.scrollWidth,
      sectionWidth: section.scrollWidth,
      boxRight: Math.round(box.getBoundingClientRect().right),
      inputFontSize: getComputedStyle(hostInput).fontSize,
    };
  });
  expect(layout.documentWidth).toBe(320);
  expect(layout.sectionWidth).toBe(320);
  expect(layout.boxRight).toBeLessThanOrEqual(320);
  expect(layout.inputFontSize).toBe('16px');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#host').fill('example.test');
  await page.locator('#username').fill('fixture');
  await page.locator('#connect-btn').click();

  await expect(page.locator('body')).toHaveClass(/\bterminal-active\b/);
  await expect(page.locator('#mobile-terminal-toolbar')).toBeVisible();
  await expect(page.locator('#theme-selector')).toBeHidden();
  await expect(page.locator('.terminal-footer')).toBeHidden();
  await expect(page.locator('#terminal-drawer-segmented-bar')).toBeHidden();
  await expect(page.locator('[data-mobile-modifier="ctrl"]')).toBeVisible();
  await expect(page.locator('[data-terminal-key="escape"]')).toBeVisible();
  await expect(page.locator('#mobile-copy-btn')).toBeVisible();
  await expect(page.locator('#mobile-paste-btn')).toBeVisible();

  const primaryActions = await page.locator('#mobile-terminal-toolbar').evaluate((toolbar) => {
    const toolbarRect = toolbar.getBoundingClientRect();
    return ['mobile-copy-btn', 'mobile-paste-btn', 'mobile-keyboard-hide-btn'].map((id) => {
      const rect = document.getElementById(id)!.getBoundingClientRect();
      return {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        toolbarLeft: Math.round(toolbarRect.left),
        toolbarRight: Math.round(toolbarRect.right),
      };
    });
  });
  for (const action of primaryActions) {
    expect(action.left).toBeGreaterThanOrEqual(action.toolbarLeft);
    expect(action.right).toBeLessThanOrEqual(action.toolbarRight);
  }

  await page.locator('#mobile-more-btn').click();
  await expect(page.locator('#mobile-more-menu')).toBeVisible();
  await expect(page.locator('#mobile-sftp-btn')).toBeVisible();
  await expect(page.locator('#mobile-snippets-btn')).toBeVisible();
  await expect(page.locator('#mobile-agent-btn')).toBeHidden();
  await expect(page.locator('#agent-toggle-btn')).toHaveClass(/hidden/);
  await expect(page.locator('#mobile-landscape-btn')).toContainText('全屏横屏');
  await page.evaluate(() => {
    (window as any).__fullscreenTarget = '';
    Object.defineProperty(document.documentElement, 'requestFullscreen', {
      configurable: true,
      value: async function requestFullscreen(this: HTMLElement) {
        (window as any).__fullscreenTarget = this.tagName;
      },
    });
  });
  await page.locator('#mobile-landscape-btn').click();
  await expect.poll(() => page.evaluate(() => (window as any).__fullscreenTarget)).toBe('HTML');

  const terminalHeight = await page
    .locator('#terminal-section')
    .evaluate((element) => Math.round(element.getBoundingClientRect().height));
  expect(terminalHeight).toBeGreaterThan(0);
  expect(terminalHeight).toBeLessThanOrEqual(844);

  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator('#mobile-terminal-toolbar')).toBeVisible();
  await expect(page.locator('#theme-selector')).toBeHidden();

  // Touch device returning from background triggers SSH foreground ping check.
  const resumeCheck = await page.evaluate(async () => {
    if (/iPhone|iPad|iPod/.test(navigator.userAgent) && navigator.maxTouchPoints === 0) {
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    }
    let vis = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
    const { SSHTerminal } = await (window as any).eval("import('/src/terminal.ts')");
    const root = document.createElement('div');
    root.id = 'mobile-fg-check'; root.style.cssText = 'position:fixed;inset:0;width:390px;height:320px;';
    document.body.appendChild(root);
    const sent: unknown[] = []; const written: string[] = [];
    const term = new SSHTerminal(root.id) as any;
    term.mount();
    const orig = term.terminal.writeln.bind(term.terminal);
    term.terminal.writeln = (d: string) => { written.push(d); orig(d); };
    term.ws = { readyState: WebSocket.OPEN, send: (d: string) => { try { sent.push(JSON.parse(d)); } catch {} }, close: () => {} };
    vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange'));
    vis = 'visible'; document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 50));
    term.dispose(); root.remove();
    return { output: written.join('\n'), sent };
  });
  expect(resumeCheck.output).toContain('页面已回到前台，正在检查 SSH 连接');
  expect(resumeCheck.sent).toContainEqual(expect.objectContaining({ type: 'ping' }));
});

async function prepareViewportPage(page: Page): Promise<void> {
  const time = new Date('2026-01-01T00:00:00Z');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  await page.addInitScript(() => {
    class TestVisualViewport extends EventTarget {
      width = 390;
      height = 844;
      offsetLeft = 0;
      offsetTop = 0;
      pageLeft = 0;
      pageTop = 0;
      scale = 1;
    }
    const viewport = new TestVisualViewport();
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: viewport,
    });
    (window as any).__setTestVisualViewport = (height: number, offsetTop: number) => {
      viewport.height = height;
      viewport.offsetTop = offsetTop;
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
    };
  });
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#connection-form')).toBeVisible();
}

async function setViewport(page: Page, height: number, offsetTop = 0): Promise<void> {
  await page.evaluate(({ height, offsetTop }) => {
    (window as any).__setTestVisualViewport(height, offsetTop);
  }, { height, offsetTop });
}

async function viewportFitCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).__viewportFitCount);
}

test('软键盘动画使用可视视口并只在尺寸稳定后适配终端（含延迟帧防抖）', async ({ page }) => {
  await prepareViewportPage(page);
  await page.clock.runFor(200);
  await page.evaluate(async () => {
    await document.fonts.ready;
    document.getElementById('auth-section')?.classList.add('hidden');
    const section = document.getElementById('terminal-section')!;
    section.classList.remove('hidden');
    section.classList.add('flex');
    document.body.classList.add('terminal-active');

    const modulePath = '/src/main.ts';
    const { getTabManager } = await import(modulePath);
    const tab = getTabManager().createTab('Viewport test');
    const fit = tab.terminal.fit.bind(tab.terminal);
    (window as any).__viewportFitCount = 0;
    tab.terminal.fit = () => {
      (window as any).__viewportFitCount += 1;
      fit();
    };
  });
  await page.clock.runFor(200);
  expect(await viewportFitCount(page)).toBeGreaterThan(0);
  await page.evaluate(() => { (window as any).__viewportFitCount = 0; });

  // Continuous steps + delayed animation frame must wait until settled.
  await setViewport(page, 720, 4);
  await page.clock.runFor(96);
  expect(await viewportFitCount(page)).toBe(0);
  const releaseFrame = await holdAnimationFrames(page);
  await setViewport(page, 610, 8);
  await setViewport(page, 500, 12);
  await page.clock.runFor(200);
  expect(await viewportFitCount(page)).toBe(0);
  await releaseFrame();
  await page.clock.runFor(100);
  expect(await viewportFitCount(page)).toBe(0);
  await page.clock.runFor(40);
  expect(await viewportFitCount(page)).toBe(1);

  const result = await page.evaluate(() => {
    const root = document.documentElement;
    const rect = document.getElementById('terminal-section')!.getBoundingClientRect();
    return {
      viewportHeight: root.style.getPropertyValue('--visual-viewport-height'),
      viewportOffsetTop: root.style.getPropertyValue('--visual-viewport-offset-top'),
      keyboardOpen: root.classList.contains('mobile-keyboard-open'),
      statusHidden: getComputedStyle(document.querySelector('.terminal-status-bar')!).display,
      sectionTop: Math.round(rect.top),
      sectionHeight: Math.round(rect.height),
    };
  });
  expect(result).toEqual({
    viewportHeight: '500px', viewportOffsetTop: '12px', keyboardOpen: true,
    statusHidden: 'none', sectionTop: 12, sectionHeight: 500,
  });
  await setViewport(page, 844);
  await page.clock.runFor(160);
  await expect(page.locator('html')).not.toHaveClass(/mobile-keyboard-open/);
  await expect(page.locator('.terminal-status-bar')).toBeVisible();
});

test('首帧前的键盘变化保留初始高度，旋转后重新建立基线', async ({ page }) => {
  await prepareViewportPage(page);
  // No animation frame has run since startup. An immediate keyboard must not become the baseline.
  await setViewport(page, 500);
  await page.clock.runFor(16);
  await expect(page.locator('html')).toHaveClass(/mobile-keyboard-open/);
  await setViewport(page, 844);
  await page.clock.runFor(16);
  await expect(page.locator('html')).not.toHaveClass(/mobile-keyboard-open/);
  await setViewport(page, 390);
  await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
  await page.clock.runFor(16);
  await expect(page.locator('html')).not.toHaveClass(/mobile-keyboard-open/);
  await setViewport(page, 200);
  await page.clock.runFor(16);
  await expect(page.locator('html')).toHaveClass(/mobile-keyboard-open/);
});

test('移动端可单指滑动终端历史且调整尺寸后保留阅读位置', async ({ page }) => {
  await page.goto('/?lang=zh-CN');

  const result = await page.evaluate(async () => {
    const terminalModule = await (window as any).eval("import('/src/terminal.ts')");
    const root = document.createElement('div');
    root.id = 'mobile-scroll-test-root';
    root.style.cssText = 'position:fixed;left:0;top:0;width:390px;height:320px;';
    document.body.appendChild(root);
    const terminal = new terminalModule.SSHTerminal(root.id);
    terminal.mount();
    const xterm = (terminal as any).terminal;
    const lines = Array.from({ length: 120 }, (_, index) => `line ${index}\r\n`).join('');
    await new Promise<void>((resolve) => xterm.write(lines, resolve));
    xterm.scrollToBottom();

    const initial = {
      baseY: xterm.buffer.active.baseY,
      viewportY: xterm.buffer.active.viewportY,
    };
    root.style.height = '280px';
    terminal.fit();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bottomAfterFit = {
      baseY: xterm.buffer.active.baseY,
      viewportY: xterm.buffer.active.viewportY,
    };

    root.style.height = '320px';
    terminal.fit();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const screen = root.querySelector<HTMLElement>('.xterm-screen')!;
    const rect = screen.getBoundingClientRect();
    const pointerId = 74;
    const dispatchTouch = (target: EventTarget, type: string, x: number, y: number) => {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'touch',
          pointerId,
          clientX: x,
          clientY: y,
        })
      );
    };

    dispatchTouch(screen, 'pointerdown', rect.left + 100, rect.top + 80);
    dispatchTouch(screen, 'pointermove', rect.left + 101, rect.top + 155);
    dispatchTouch(window, 'pointerup', rect.left + 101, rect.top + 155);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const afterSwipe = {
      baseY: xterm.buffer.active.baseY,
      viewportY: xterm.buffer.active.viewportY,
    };

    const distanceBeforeFit = afterSwipe.baseY - afterSwipe.viewportY;
    root.style.height = '240px';
    terminal.fit();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const distanceAfterFit = xterm.buffer.active.baseY - xterm.buffer.active.viewportY;

    const beforeTap = xterm.buffer.active.viewportY;
    dispatchTouch(screen, 'pointerdown', rect.left + 100, rect.top + 80);
    dispatchTouch(window, 'pointerup', rect.left + 100, rect.top + 80);
    const afterTap = xterm.buffer.active.viewportY;

    terminal.dispose();
    root.remove();
    return {
      initial,
      afterSwipe,
      distanceBeforeFit,
      distanceAfterFit,
      beforeTap,
      afterTap,
      bottomAfterFit,
    };
  });

  expect(result.initial.baseY).toBeGreaterThan(0);
  expect(result.initial.viewportY).toBe(result.initial.baseY);
  expect(result.afterSwipe.viewportY).toBeLessThan(result.afterSwipe.baseY);
  expect(result.distanceAfterFit).toBe(result.distanceBeforeFit);
  expect(result.afterTap).toBe(result.beforeTap);
  expect(result.bottomAfterFit.viewportY).toBe(result.bottomAfterFit.baseY);
});

test('终端字号随手机、触屏平板和桌面宽度调整且不受文本自动放大影响', async ({ page }) => {
  await page.goto('/');

  const initial = await page.evaluate(async () => {
    const terminalModule = await (window as any).eval("import('/src/terminal.ts')");
    const root = document.createElement('div');
    root.id = 'responsive-font-test-root';
    root.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:320px;';
    document.getElementById('terminal-area')?.appendChild(root);
    const terminal = new terminalModule.SSHTerminal(root.id);
    terminal.mount();
    (window as any).__responsiveFontTerminal = terminal;
    const xterm = root.querySelector<HTMLElement>('.xterm')!;
    return {
      fontSize: (terminal as any).terminal.options.fontSize,
      supportsTextSizeAdjust: CSS.supports('text-size-adjust', '100%') || CSS.supports('-webkit-text-size-adjust', '100%'),
      textSizeAdjust:
        getComputedStyle(xterm).getPropertyValue('text-size-adjust') ||
        getComputedStyle(xterm).getPropertyValue('-webkit-text-size-adjust'),
    };
  });

  expect(initial.fontSize).toBe(12);
  // Playwright's desktop WebKit port does not implement iOS text autosizing, even in device emulation.
  // Keep real font-size/resize assertions on both engines; inspect this CSS property only when supported.
  if (initial.supportsTextSizeAdjust) expect(initial.textSizeAdjust).toBe('100%');

  await page.setViewportSize({ width: 844, height: 390 });
  await page.evaluate(() => (window as any).__responsiveFontTerminal.fit());
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__responsiveFontTerminal.terminal.options.fontSize)
    )
    .toBe(13);

  await page.setViewportSize({ width: 1200, height: 800 });
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__responsiveFontTerminal.terminal.options.fontSize)
    )
    .toBe(14);

  await page.evaluate(() => {
    (window as any).__responsiveFontTerminal.dispose();
    document.getElementById('responsive-font-test-root')?.remove();
  });
});

test('移动端 Agent 面板布局、建议芯片隐藏、窄屏返回按钮切换与 SFTP 占满区域', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#connection-form')).toBeVisible();

  const dimensions = await page.evaluate(async () => {
    document.getElementById('auth-section')?.classList.add('hidden');
    const terminalSection = document.getElementById('terminal-section')!;
    terminalSection.classList.remove('hidden');
    terminalSection.classList.add('flex');
    document.body.classList.add('terminal-active');

    const agentModule = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const agent = new agentModule.AgentPanel(document.getElementById('terminal-area')!, true);
    agent.render();
    agent.show();
    (window as any).__mobileAgentPanel = agent;

    const sftp = document.createElement('div');
    sftp.setAttribute('data-sftp-panel', '');
    sftp.style.cssText = 'position:fixed;top:0;right:0;';
    document.body.appendChild(sftp);

    const agentElement = document.getElementById('agent-panel')!;
    const agentRect = agentElement.getBoundingClientRect();
    const headerRect = agentElement.querySelector('.agent-panel-header')!.getBoundingClientRect();
    const sftpRect = sftp.getBoundingClientRect();
    return {
      agentWidth: Math.round(agentRect.width),
      agentHeight: Math.round(agentRect.height),
      agentTop: Math.round(agentRect.top),
      agentHeaderTop: Math.round(headerRect.top),
      sftpWidth: Math.round(sftpRect.width),
      sftpHeight: Math.round(sftpRect.height),
    };
  });

  expect(dimensions.agentWidth).toBe(390);
  expect(dimensions.agentHeight).toBeGreaterThan(0);
  expect(dimensions.agentTop).toBe(48);
  expect(dimensions.agentHeaderTop).toBe(48);
  expect(dimensions.sftpWidth).toBe(390);
  expect(dimensions.sftpHeight).toBeGreaterThan(0);
  await expect(page.locator('#mobile-terminal-toolbar')).toBeHidden();
  await page.locator('[data-sftp-panel]').evaluate((element) => element.remove());

  // Phone/tablet hide 4 suggestion chips while keeping resume chip; desktop restores them.
  const chips = page.locator('#agent-quick-chips');
  for (const width of [390, 900]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(chips.locator('[data-prompt-key]:visible')).toHaveCount(0);
    await expect(chips).toBeHidden();
  }
  await page.evaluate(() => (window as any).__mobileAgentPanel.renderResumeChip());
  await expect(page.locator('#agent-resume-task-chip')).toBeVisible();
  await page.evaluate(() => (window as any).__mobileAgentPanel.removeResumeChip());

  // Back button switches cleanly across 320px (icon-only), 390px (label), and 1280px (desktop close).
  const backButton = page.locator('#agent-close-btn');
  const label = backButton.locator('.agent-back-label');
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(label).toBeHidden();
  await expect(backButton.locator('.agent-mobile-back.material-symbols-outlined')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(chips.locator('[data-prompt-key]:visible')).toHaveCount(4);
  await expect(label).toBeHidden();
  await expect(backButton.locator('.agent-desktop-close')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(backButton).toContainText('返回终端');
  await expect(backButton).toHaveAttribute('aria-label', '返回终端');
  await backButton.click();
  await expect(page.locator('#agent-panel')).toBeHidden();
  await expect(page.locator('#terminal-wrapper')).toBeVisible();
  await expect(page.locator('#mobile-terminal-toolbar')).toBeVisible();
});

test('登录后移动端更多菜单同步解锁 Agent 与 MCP 且主题和字号不重叠', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/config', route => route.request().method() === 'GET' ? route.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github',
  } }) : route.fallback());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: '' } })
  );
  await page.route('**/api/servers', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/mcp/config', (route) => route.fulfill({ json: { configured: false, id: null, grants: [], hasAccessCredentials: false, legacy: false } }));
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#user-space-more-btn')).toBeVisible();
  await expect(page.locator('#agent-toggle-btn')).not.toHaveClass(/hidden/);
  await expect(page.locator('#mobile-agent-btn')).not.toHaveClass(/hidden/);

  await page.evaluate(async () => {
    const modulePath = '/src/main.ts';
    const { showTerminalWithNewTab } = await import(modulePath);
    showTerminalWithNewTab('Mobile menu');
  });
  await page.locator('#mobile-more-btn').click();
  const menu = page.locator('#mobile-more-menu');
  const mcp = menu.locator('[data-mcp-open]');
  await expect(mcp).not.toHaveClass(/hidden/);
  const layout = await menu.evaluate((el) => {
    const children = [...el.children].filter((child) => child.getClientRects().length > 0);
    const rects = children.map((child) => child.getBoundingClientRect());
    const theme = el.querySelector('.mobile-more-theme-row')!.getBoundingClientRect();
    const select = el.querySelector('#mobile-theme-selector')!.getBoundingClientRect();
    const font = el.querySelector('.mobile-font-controls')!.getBoundingClientRect();
    return {
      previous: el.querySelector('[data-mcp-open]')!.previousElementSibling?.id,
      overlap: rects.some((rect, i) => i > 0 && rect.top < rects[i - 1].bottom - 0.5),
      themeOverflow: select.bottom - theme.bottom,
      fontOverlap: select.bottom - font.top,
      scrollable: el.scrollHeight > el.clientHeight,
    };
  });
  expect(layout.previous).toBe('mobile-agent-btn');
  expect(layout.overlap).toBe(false);
  expect(layout.themeOverflow).toBeLessThanOrEqual(0);
  expect(layout.fontOverlap).toBeLessThanOrEqual(0);
  expect(layout.scrollable).toBe(true);
  await mcp.click();
  await expect(page.locator('#mcp-config-form')).toBeVisible();
  await expect(menu).toBeHidden();
});
