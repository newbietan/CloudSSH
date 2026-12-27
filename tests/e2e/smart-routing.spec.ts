import { expect, test } from './fixtures';

test('服务器自动选路，不显示手动选择器，刷新后复用同一路径的测量', async ({ page }) => {
  // The isolated Vite harness is HTTP-only. Exercise the real list,
  // queue and storage, substituting only the desktop HTTPS factory and I/O.
  let resume!: () => void;
  let gate: Promise<void>;
  await page.route('**/api/config', route => route.fulfill({ json: {
    githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', turnstileEnabled: false,
  } }));
  await page.route('**/api/auth/me', async route => {
    await gate;
    await route.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: '' } });
  });
  await page.route('**/api/servers', route => route.fulfill({ json: [1, 2].map(id => ({
    id, user_id: 1, name: `SSH ${id}`, host: `server-${id}.example.com`, port: 22, username: 'ops',
    auth_method: 'password', tags: [], route_fingerprint: id === 1 ? `SHA256:${'A'.repeat(43)}` : null,
    created_at: '2026-08-12T00:00:00Z', updated_at: '2026-08-12T00:00:00Z',
  })) }));

  // Reloading a warm result must revalidate the edge, not remeasure or dial.
  const actions: string[] = [];
  await page.route('**/api/servers/1/route', async route => {
    const request = route.request();
    if (request.method() !== 'POST' || request.postDataJSON()?.action !== 'network') {
      return route.fallback();
    }
    actions.push(request.postDataJSON().action);
    await route.fulfill({ status: 204 });
  });

  async function load() {
    gate = new Promise<void>(resolve => { resume = resolve; });
    try {
      await page.goto('/?lang=zh-CN', { waitUntil: 'domcontentloaded' });
      await page.evaluate(async () => {
        const { SmartRouting } = await (window as any).eval("import('/src/smart-routing.ts')");
        SmartRouting.create = (...args: unknown[]) => {
          const routing = new SmartRouting(...args);
          routing.frame.open = async () => ({ permit: 'fixture', marker: 'fixture' });
          (window as any).measuredTargets = [];
          routing.measurePair = async (entry: { id: number }) => {
            (window as any).measuredTargets.push(entry.id);
            return { local: 62, worker: 160, timedOut: false };
          };
          return routing;
        };
      });
    } finally {
      resume();
    }
    await expect(page.locator('#card-1')).toBeVisible();
  }

  await load();
  await expect.poll(() => page.evaluate(() => (window as any).measuredTargets)).toEqual([1]);
  await expect(page.locator('#card-1, #card-2').getByRole('combobox')).toHaveCount(0);
  await expect(page.locator('[id^="route-picker-"]')).toHaveCount(0);
  await load();
  await expect.poll(() => actions).toEqual(['network']);
  expect(await page.evaluate(() => (window as any).measuredTargets)).toEqual([]);
});

test('浏览器未授权时提示站点设置，拒绝时复核不访问回环，关闭后可继续连接', async ({ page }) => {
  const requests: string[] = [];
  await page.route('http://127.0.0.1:37629/**', route => {
    requests.push(route.request().method());
    return route.abort();
  });
  await page.goto('/?lang=zh-CN');
  await page.evaluate(async () => {
    const { requestRouteAccess } = await (window as any).eval("import('/src/route-access.ts')");
    Object.defineProperty(navigator, 'permissions', {
      configurable: true, value: { query: async () => ({ state: 'denied' }) },
    });
    (window as any).routeAccessResult = requestRouteAccess('browser', new AbortController().signal);
  });
  const dialog = page.getByRole('dialog', { name: '允许本地直连？' });
  await expect(dialog).toContainText('站点设置');
  await dialog.getByRole('button', { name: '检查授权并连接' }).click();
  await expect(dialog).toContainText('回环网络访问');
  await expect(dialog.getByRole('link')).toHaveCount(0);
  await dialog.getByRole('button', { name: '暂不授权，继续连接' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).routeAccessResult)).toBe(false);
  expect(requests).toEqual([]);
});

test('站点确认链接只指向固定本机页面，授权后重新 HEAD 确认', async ({ page, request, baseURL }) => {
  // An isolated, synthetic HTTPS origin loads only Vite source modules. No
  // access to a real bridge or the network outside the fixture is needed.
  await page.route('https://routing.example.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
    if (!/^\/(src|@fs|@id|node_modules)\//.test(url.pathname)) return route.abort();
    const response = await request.get(new URL(url.pathname + url.search, baseURL).href);
    await route.fulfill({ response });
  });
  await page.goto('https://routing.example.test/?lang=zh-CN');
  await page.evaluate(async () => {
    const { requestRouteAccess } = await (window as any).eval("import('/src/route-access.ts')");
    Object.defineProperty(navigator, 'permissions', {
      configurable: true, value: { query: async () => ({ state: 'granted' }) },
    });
    const attempts: string[] = [];
    (window as any).routeAccessAttempts = attempts;
    window.fetch = async (url, init) => {
      attempts.push(`${init?.method} ${url} ${init?.credentials}`);
      return new Response(null, { status: 204, headers: {
        'X-CloudSSH-Local': 'embed-v1',
        'X-CloudSSH-Features': attempts.length === 1 ? 'site-trust-v1' : 'site-trust-v1 smart-route-v3',
        'X-CloudSSH-Site-Request': 'r'.repeat(43),
        'X-CloudSSH-Route-Permit': attempts.length === 1 ? '' : 'p'.repeat(43),
      } });
    };
    (window as any).routeAccessResult = requestRouteAccess('trust', new AbortController().signal);
  });
  const dialog = page.getByRole('dialog');
  const link = dialog.getByRole('link');
  await expect(link).toHaveAttribute('href', `http://127.0.0.1:37629/site-trust#${'r'.repeat(43)}.zh-CN`);
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(link).toHaveAttribute('target', '_blank');
  await dialog.getByRole('button', { name: '检查授权并连接' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).routeAccessResult)).toBe(true);
  expect(await page.evaluate(() => (window as any).routeAccessAttempts)).toEqual(
    Array(2).fill('HEAD http://127.0.0.1:37629/ omit')
  );
});

test('终端状态栏只显示实际线路，在两段延迟齐全后显示合计 RTT', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  const labels = await page.evaluate(async () => {
    const { TabManager } = await (window as any).eval("import('/src/tab-manager.ts')");
    const manager = Object.create(TabManager.prototype);
    const render = (direct: boolean, wsLatency?: number) => {
      manager.updateStatusBar({
        state: 'connected', cfLatency: 42, wsLatency,
        hostInfo: { host: 'ssh.example.com', port: 22, routeObserver: {} },
        terminal: { getLocalSocket: () => direct ? { smartRoute: {} } : null },
      });
      return document.getElementById('term-info')?.textContent;
    };
    return [render(false), render(false, 86), render(true), render(true, 0)];
  });
  expect(labels).toEqual(['Worker 中转', '⚡ Worker 中转 · 128ms', '本地直连', '⚡ 本地直连 · 42ms']);
});
