import { expect, type Page, test } from './fixtures';
import { mockSocketURL } from './helpers';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (/iPhone|iPad|iPod/.test(navigator.userAgent) && navigator.maxTouchPoints === 0) {
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    }
    interface TestSocketState { url: string; sent: unknown[]; ready: boolean; }
    class TestWebSocket {
      static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
      readonly url: string; readyState = 0; binaryType = 'blob';
      onopen: ((e: Event) => void) | null = null;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onclose: ((e: CloseEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      private readonly state: TestSocketState;
      constructor(url: string | URL) {
        this.url = String(url);
        this.state = { url: this.url, sent: [], ready: false };
        if (this.url.includes('/api/ssh')) (window as any).__testSockets.push(this.state);
        setTimeout(() => { this.readyState = 1; this.onopen?.(new Event('open')); }, 0);
      }
      send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        let message: any = data;
        if (typeof data === 'string') { try { message = JSON.parse(data); } catch { /* terminal input */ } }
        this.state.sent.push(message);
        if (message?.type === 'ping') { setTimeout(() => this.emitJSON({ type: 'pong', id: message.id }), 0); return; }
        if (message?.type === 'resize' && !this.state.ready) {
          this.state.ready = true;
          setTimeout(() => {
            this.emitJSON({ type: 'status', event: 'auth_success', message: '认证成功' });
            this.emitJSON({ type: 'status', event: 'shell_ready', message: 'Shell 已就绪' });
          }, 0);
        }
      }
      close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        setTimeout(() => this.onclose?.(new CloseEvent('close', { code, reason, wasClean: code === 1000 })), 0);
      }
      emitJSON(message: unknown): void {
        if (this.readyState !== 1) return;
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
      }
    }
    (window as any).__testSockets = [];
    Object.defineProperty(window, 'WebSocket', { configurable: true, writable: true, value: TestWebSocket });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (window as any).__testVisibilityState ?? 'visible',
    });
  });

  await page.route('**/api/config', (route) => route.fulfill({ json: {
    turnstileEnabled: false, sitekey: '', githubAuthEnabled: true, githubAuthRequired: false,
  } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: '' } }));
  await page.route('**/api/servers', (route) => route.fulfill({ json: [{
    id: 7, user_id: 1, name: 'Mobile VPS', host: 'vps.example.com', port: 22, username: 'root',
    auth_method: 'password', tags: [], created_at: '2026-08-12T00:00:00Z', updated_at: '2026-08-12T00:00:00Z',
  }] }));
});

test.describe('桌面端页面切换与 Shell 就绪保护', () => {
  test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false });

  test('恢复签名期间关闭或替换终端不重连，无备用线路时通知断开', async ({ page }) => {
    await page.goto('/?lang=zh-CN');
    const result = await page.evaluate(async () => {
      const { SSHTerminal } = await (window as any).eval("import('/src/terminal.ts')");
      // Skip key storage but keep the asynchronous boundary before challenge completion.
      Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined });
      const root = document.createElement('div');
      root.id = 'resume-cancel';
      document.body.appendChild(root);
      const states: boolean[] = [];
      const makeTerminal = () => {
        const terminal = new SSHTerminal(root.id);
        terminal.setSessionClosedHandler((_: CloseEvent, retry: boolean) => states.push(retry));
        terminal.activeSessionId = 'fixture';
        terminal.activeResumeToken = 'old';
        return terminal;
      };
      const closed = makeTerminal();
      closed.scheduleReconnect();
      closed.dispose();
      const replaced = makeTerminal();
      replaced.scheduleReconnect();
      const next = new WebSocket('ws://localhost/api/ssh?replacement');
      replaced.connectWithWebSocket(next);
      await new Promise(resolve => setTimeout(resolve, 0));
      const unchanged = replaced.ws === next;
      replaced.dispose();
      const failed = makeTerminal();
      window.WebSocket = new Proxy(WebSocket, {
        construct() { throw new Error('socket unavailable'); },
      });
      failed.scheduleReconnect();
      await new Promise(resolve => setTimeout(resolve, 0));
      const pending = failed.reconnectTimeout !== null;
      failed.dispose();
      root.remove();
      return { sockets: (window as any).__testSockets.length, unchanged, pending, states };
    });
    expect(result).toEqual({ sockets: 1, unchanged: true, pending: false, states: [false] });
  });

  test('异步重连工厂在途期间触发 online 不会重复消耗次数或误判终止', async ({ page }) => {
    await page.goto('/?lang=zh-CN');
    const result = await page.evaluate(async () => {
      const { SSHTerminal } = await (window as any).eval("import('/src/terminal.ts')");
      const root = document.createElement('div');
      root.id = 'async-factory-race';
      document.body.appendChild(root);
      const closedEvents: boolean[] = [];
      let rejectFirst!: (err: Error) => void;
      let factoryCalls = 0;
      const terminal = new SSHTerminal(root.id) as any;
      terminal.setSessionClosedHandler((_: CloseEvent, retry: boolean) => closedEvents.push(retry));
      terminal.ws = { readyState: WebSocket.CLOSED, close: () => {} };
      terminal.canReconnect = true;
      terminal.reconnectAttempts = 3; // 本次为第 4 次，仍剩第 5 次机会
      terminal.reconnectWebSocketFactory = () => {
        factoryCalls++;
        if (factoryCalls === 1) {
          return new Promise((_, reject) => { rejectFirst = reject; });
        }
        return Promise.resolve(new WebSocket('ws://localhost/api/ssh?retry5'));
      };

      const origSetTimeout = window.setTimeout;
      const timers = new Map<number, () => unknown>();
      let nextId = 1;
      (window as any).setTimeout = (fn: () => unknown) => {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      };
      try {
        terminal.scheduleReconnect(); // attempt 4, queued
        const runAttempt4 = timers.get(terminal.reconnectTimeout)!;
        const inFlight = runAttempt4();
        // attempt 4 的 reconnectFactory 正在 await 时网络恢复触发 online
        terminal.verifyConnectionAfterResume();
        const attemptsDuringFlight = terminal.reconnectAttempts;
        rejectFirst(new Error('transient fail'));
        await inFlight;
        const attemptsAfterFail = terminal.reconnectAttempts;
        const hasNextTimer = terminal.reconnectTimeout !== null;
        terminal.dispose();
        root.remove();
        return { attemptsDuringFlight, attemptsAfterFail, hasNextTimer, closedEvents, factoryCalls };
      } finally {
        (window as any).setTimeout = origSetTimeout;
      }
    });
    expect(result).toEqual({
      attemptsDuringFlight: 4,
      attemptsAfterFail: 5,
      hasNextTimer: true,
      closedEvents: [],
      factoryCalls: 1,
    });
  });

  test('桌面端切前台不触发移动端恢复检查，且 Shell 未就绪前拒绝终端输入', async ({ page }) => {
    await page.goto('/?lang=zh-CN');
    const result = await page.evaluate(async () => {
      const terminalModule = await (window as any).eval("import('/src/terminal.ts')");
      const root = document.createElement('div');
      root.id = `resume-test-${crypto.randomUUID()}`;
      root.style.cssText = 'position:fixed;inset:0;width:390px;height:320px;';
      document.body.appendChild(root);
      const sent: unknown[] = [];
      const written: string[] = [];
      const terminal = new terminalModule.SSHTerminal(root.id) as any;
      terminal.mount();
      const origWriteln = terminal.terminal.writeln.bind(terminal.terminal);
      terminal.terminal.writeln = (d: string) => { written.push(d); origWriteln(d); };
      terminal.ws = { readyState: WebSocket.OPEN, send: (d: string) => { try { sent.push(JSON.parse(d)); } catch { sent.push(d); } }, close: () => {} };
      terminal.trzszFilter = { processTerminalInput: () => undefined };
      terminal.sessionReady = false;
      const beforeShell = terminal.sendInput('whoami\r');
      terminal.sessionReady = true;
      const afterShell = terminal.sendInput('whoami\r');

      (window as any).__testVisibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      (window as any).__testVisibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 50));
      terminal.dispose(); root.remove(); delete (window as any).__testVisibilityState;
      return { output: written.join('\n'), sent, beforeShell, afterShell };
    });
    expect(result.beforeShell).toBe(false);
    expect(result.afterShell).toBe(true);
    expect(result.output).not.toContain('页面已回到前台，正在检查 SSH 连接');
    expect(result.sent).not.toContainEqual(expect.objectContaining({ type: 'ping' }));
  });
});

test('手机回到前台后淘汰僵尸连接并为保存服务器刷新令牌', async ({ page }) => {
  let connectRequests = 0;
  await page.route('**/api/servers/7/connect', (route) => {
    connectRequests += 1;
    return route.fulfill({ json: { wsUrl: mockSocketURL(`/api/ssh?token=42:test-${connectRequests}`, route.request().url()) } });
  });
  await page.goto('/?lang=zh-CN');
  await page.locator('#connect-7').click();
  await expect(page.locator('#term-status')).toContainText('已连接');
  expect(connectRequests).toBe(1);

  const beforeRecovery = await page.evaluate(async () => {
    const module = await (window as any).eval("import('/src/main.ts')");
    const terminal = module.getTabManager().getActiveTab().terminal as any;
    terminal.recoverUnresponsiveConnection(terminal.ws);
    return { state: module.getTabManager().getActiveTab().state, socketCount: (window as any).__testSockets.length };
  });
  expect(beforeRecovery).toEqual({ state: 'connecting', socketCount: 1 });
  await expect(page.locator('#term-status')).toContainText('连接中');
  await expect.poll(() => connectRequests, { timeout: 5_000 }).toBe(2);
  await expect(page.locator('#term-status')).toContainText('已连接');
  const sockets = await page.evaluate(() => (window as any).__testSockets);
  expect(sockets).toHaveLength(2);
  expect(sockets[0].url).toContain('token=42:test-1');
  expect(sockets[1].url).toContain('token=42:test-2');
});

test('保存服务器能完成第五次重连', async ({ page }) => {
  await page.clock.install();
  let connectRequests = 0;
  await page.route('**/api/servers/7/connect', (route) => {
    connectRequests++;
    if (connectRequests > 1 && connectRequests < 6) return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    return route.fulfill({ json: { wsUrl: mockSocketURL(`/api/ssh?token=42:test-${connectRequests}`, route.request().url()) } });
  });
  await page.goto('/?lang=zh-CN');
  await page.locator('#connect-7').click();
  const status = page.locator('#term-status');
  await expect(status).toContainText('已连接');
  await page.evaluate(async () => {
    const { getTabManager } = await (window as any).eval("import('/src/main.ts')");
    getTabManager().getActiveTab().terminal.ws.close(1011);
  });
  await expect(status).toContainText('连接中');
  for (const [index, delay] of [2000, 4000, 8000, 16000, 30000].entries()) {
    await page.clock.fastForward(delay);
    await expect.poll(() => connectRequests).toBe(index + 2);
    if (index < 4) {
      await expect.poll(() => page.evaluate(async () => {
        const { getTabManager } = await (window as any).eval("import('/src/main.ts')");
        return getTabManager().getActiveTab().terminal.reconnectAttempts;
      })).toBe(index + 2);
    }
  }
  await expect(status).toContainText('已连接');
});

test('主机指纹变更确认更新精确路由，旧 RSA 指纹仅在主动验证后补写类型', async ({ page }) => {
  const oldFp = `SHA256:${'A'.repeat(43)}`;
  const newFp = `SHA256:${'B'.repeat(43)}`;
  const routeId = 'jump:7@bastion.example.com:22|vps.example.com';
  const connectBodies: unknown[] = [];
  const knownHostUpdates: Array<Record<string, unknown>> = [];

  await page.route('**/api/servers/7/connect', (route) => {
    const body = route.request().postDataJSON();
    connectBodies.push(body);
    return route.fulfill({ json: {
      wsUrl: mockSocketURL(`/api/ssh?token=42:hk-${connectBodies.length}`, route.request().url()),
      ...(body?.legacyRsaRetry ? { verifyLegacyRsa: true } : {}),
    } });
  });
  await page.route('**/api/known-hosts', async (route) => {
    if (route.request().method() === 'PUT') {
      knownHostUpdates.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/?lang=zh-CN');
  await page.locator('#connect-7').click();
  await expect(page.locator('#term-status')).toContainText('已连接');

  const emitChange = (extra: Record<string, unknown> = {}) => page.evaluate(({ oldFp, newFp, routeId, extra }) => {
    void (window as any).eval("import('/src/main.ts')").then((m: any) => {
      const terminal = m.getTabManager().getActiveTab().terminal as any;
      const socket = terminal.ws;
      if (extra.viaSocket) {
        socket.emitJSON({ type: 'host_key_changed', host: routeId, port: 22, displayHost: 'vps.example.com',
          fingerprint: newFp, expectedFingerprint: oldFp, keyType: 'ssh-ed25519', canRetryWithRsa: true });
      } else {
        void terminal.handleChangedHostKey(socket, {
          type: 'host_key_changed', fingerprint: newFp, expectedFingerprint: oldFp,
          keyType: 'ssh-ed25519', host: routeId, displayHost: 'vps.example.com', port: 22,
        });
      }
      socket.close(1000, 'Host key changed');
    });
  }, { oldFp, newFp, routeId, extra });

  // 1. Cancel keeps old known host & does not reconnect.
  await emitChange();
  const dialog = page.locator('.app-dialog');
  await expect(dialog).toContainText(oldFp);
  await expect(dialog).toContainText(newFp);
  await dialog.locator('.app-dialog__button--cancel').click();
  expect(knownHostUpdates).toEqual([]);
  expect(connectBodies).toHaveLength(1);

  // 2. Confirm updates exact route fingerprint and refreshes token.
  await emitChange();
  await dialog.locator('.app-dialog__button--confirm').click();
  await expect.poll(() => knownHostUpdates).toEqual([{
    host: routeId, port: 22, fingerprint: newFp, keyType: 'ssh-ed25519', previousFingerprint: oldFp,
  }]);
  await expect.poll(() => connectBodies.length).toBe(2);
  await expect(page.locator('#term-status')).toContainText('已连接');

  // 3. Legacy RSA retry button explicitly retries with legacyRsaRetry and only writes type on host_key_type_learned.
  knownHostUpdates.length = 0;
  await emitChange({ viaSocket: true });
  const retry = page.getByRole('button', { name: '用 RSA-SHA2 验证原指纹' });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect.poll(() => connectBodies.at(-1)).toEqual({ legacyRsaRetry: { host: routeId, port: 22, fingerprint: oldFp } });
  await expect(page.locator('#term-status')).toContainText('已连接');
  expect(knownHostUpdates).toEqual([]);

  await page.evaluate(async ({ routeId, oldFp }) => {
    const m = await (window as any).eval("import('/src/main.ts')");
    m.getTabManager().getActiveTab().terminal.ws.emitJSON({
      type: 'host_key_type_learned', firstSeen: false, host: routeId, port: 22, fingerprint: oldFp, keyType: 'ssh-rsa',
    });
  }, { routeId, oldFp });
  await expect.poll(() => knownHostUpdates).toEqual([
    { host: routeId, port: 22, fingerprint: oldFp, keyType: 'ssh-rsa', previousFingerprint: oldFp },
  ]);
});
