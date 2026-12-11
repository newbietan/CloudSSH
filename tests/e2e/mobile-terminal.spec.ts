import { holdAnimationFrames } from './browser-timing';
import { expect, type Page, test } from './fixtures';
import { blockOptionalThirdPartyAssets, mockAnonymousSession, mockSocketURL } from './helpers';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('窄屏匿名连接表单不横向溢出且输入框避免 iOS 自动缩放', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await mockAnonymousSession(page);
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
});

test('移动端终端使用紧凑布局并提供完整快捷键入口', async ({ page }) => {
  await mockAnonymousSession(page);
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
  await page.locator('#host').fill('example.test');
  await page.locator('#username').fill('fixture');
  await page.locator('#connect-btn').click();

  await expect(page.locator('body')).toHaveClass(/\bterminal-active\b/);
  await expect(page.locator('#mobile-terminal-toolbar')).toBeVisible();
  await expect(page.locator('#theme-selector')).toBeHidden();
  await expect(page.locator('.terminal-footer')).toBeHidden();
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
  await mockAnonymousSession(page);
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

for (const delayedFrame of [false, true]) {
  test(`软键盘动画使用可视视口并只在尺寸稳定后适配终端：延迟帧=${delayedFrame}`, async ({ page }) => {
    await prepareViewportPage(page);
    await page.clock.runFor(200);
    await page.evaluate(async () => {
      await document.fonts.ready;
      document.getElementById('auth-section')?.classList.add('hidden');
      const section = document.getElementById('terminal-section')!;
      section.classList.remove('hidden');
      section.classList.add('flex');
      document.body.classList.add('terminal-active');

      // Exercise the existing app controller, not a second instance sharing the root DOM.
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

    await setViewport(page, 720, 4);
    await page.clock.runFor(16);
    await page.clock.runFor(80);
    expect(await viewportFitCount(page)).toBe(0);
    if (delayedFrame) {
      const releaseFrame = await holdAnimationFrames(page);
      await setViewport(page, 610, 8);
      await setViewport(page, 500, 12);
      // Timers progress but painting stalls: an obsolete fit must not escape the debounce.
      await page.clock.runFor(200);
      expect(await viewportFitCount(page)).toBe(0);
      await releaseFrame();
    } else {
      await setViewport(page, 610, 8);
      await page.clock.runFor(16);
      await page.clock.runFor(80);
      expect(await viewportFitCount(page)).toBe(0);
      await setViewport(page, 500, 12);
      await page.clock.runFor(16);
    }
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
}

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
  await mockAnonymousSession(page);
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
  await mockAnonymousSession(page);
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

test('移动端 Agent 可返回终端且 SFTP 面板占满可用区域', async ({ page }) => {
  await mockAnonymousSession(page);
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

  // 移动端打开 Agent 面板时，底部的终端快捷键工具栏应自动隐藏，防止遮挡输入框
  await expect(page.locator('#mobile-terminal-toolbar')).toBeHidden();

  const backButton = page.locator('#agent-close-btn');
  await expect(backButton).toBeVisible();
  await expect(backButton).toContainText('返回终端');
  await expect(backButton).toHaveAttribute('title', '返回终端');
  await expect(backButton).toHaveAttribute('aria-label', '返回终端');
  await page.locator('[data-sftp-panel]').evaluate((element) => element.remove());
  await backButton.click();
  await expect(page.locator('#agent-panel')).toBeHidden();
  await expect(page.locator('#terminal-wrapper')).toBeVisible();

  // 返回终端后，终端快捷键工具栏应重新显示
  await expect(page.locator('#mobile-terminal-toolbar')).toBeVisible();
});

/**
 * 移动端抽屉入口回归：
 *
 * e406aa4 把 SFTP / 自定义命令 / AI Agent 三个抽屉按钮收进
 * #terminal-drawer-segmented-bar，并给该容器加了 .desktop-terminal-action
 * （移动端 display: none !important）。但当时没有在 #mobile-more-menu 里补平行入口，
 * 于是移动端用户彻底失去了 SFTP 与 AI Agent 的打开方式（分段条整体被隐藏）。
 *
 * 本用例锁定两条不变式：
 * 1. 移动端分段条隐藏时，菜单里必须存在 SFTP 与 AI Agent 的平行入口；
 * 2. 登录后 #mobile-agent-btn 的解锁状态必须与桌面 #agent-toggle-btn 同步。
 */
test('移动端保留 SFTP 与 AI Agent 抽屉入口，分段条为桌面专属', async ({ page, baseURL }) => {
  await mockAnonymousSession(page);
  await page.goto(
    `/?wsUrl=${encodeURIComponent(mockSocketURL('/fake', baseURL))}&name=Drawer&host=127.0.0.1&port=22&lang=zh-CN`
  );
  await expect(page.locator('.terminal-app-header')).toBeVisible();

  // 分段切换器在移动端整体隐藏，因此入口必须来自移动端菜单
  await expect(page.locator('#terminal-drawer-segmented-bar')).toBeHidden();

  await page.locator('#mobile-more-btn').click();
  await expect(page.locator('#mobile-more-menu')).toBeVisible();
  await expect(page.locator('#mobile-sftp-btn')).toBeVisible();
  await expect(page.locator('#mobile-snippets-btn')).toBeVisible();
  // 匿名模式不提供 AI Agent（与桌面 #agent-toggle-btn 初始 hidden 一致）
  await expect(page.locator('#mobile-agent-btn')).toBeHidden();
  await expect(page.locator('#agent-toggle-btn')).toHaveClass(/hidden/);
  await expect(page.locator('#agent-toggle-btn')).toBeHidden();
});

test('登录后移动端 AI Agent 入口与桌面按钮同步解锁', async ({ page }) => {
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
  await expect(page.locator('#user-space-more-btn')).toBeVisible();

  await expect(page.locator('#agent-toggle-btn')).not.toHaveClass(/hidden/);
  await expect(page.locator('#mobile-agent-btn')).not.toHaveClass(/hidden/);
});
