import { expect, type Page, test } from './fixtures';

// Hold the login response until the HTTP Vite harness has a desktop routing factory.
async function mockRoutingList(page: Page) {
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

  return async (setup: () => Promise<void>) => {
    let resume!: () => void;
    gate = new Promise<void>(resolve => { resume = resolve; });
    try {
      await page.goto('/?lang=zh-CN', { waitUntil: 'domcontentloaded' });
      await page.evaluate(setup);
    } finally {
      resume();
    }
    await expect(page.locator('#card-1')).toBeVisible();
  };
}

test('服务器自动选路，不显示手动选择器，刷新后复用同一路径的测量', async ({ page }) => {
  const loadList = await mockRoutingList(page);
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

  const load = () => loadList(async () => {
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

  await load();
  await expect.poll(() => page.evaluate(() => (window as any).measuredTargets)).toEqual([1]);
  await expect(page.locator('#card-1, #card-2').getByRole('combobox')).toHaveCount(0);
  await expect(page.locator('[id^="route-picker-"]')).toHaveCount(0);
  await load();
  await expect.poll(() => actions).toEqual(['network']);
  expect(await page.evaluate(() => (window as any).measuredTargets)).toEqual([]);
});

for (const action of ['未检测到组件', '手动重试', '停用'] as const) test(`智能路由：${action}后继续原目标`, async ({ page }) => {
  const load = await mockRoutingList(page);
  let worker = 0;
  await page.route('**/api/servers/1/connect', route => {
    worker++;
    return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  await load(async () => {
    const { SmartRouting } = await (window as any).eval("import('/src/smart-routing.ts')");
    const seen = (window as any).seen = { windows: 0, heads: 0, pairs: 0, state: 'prompt' };
    window.open = () => { seen.windows++; return null; };
    Object.defineProperty(navigator, 'permissions', {
      configurable: true, value: { query: async () => ({ state: seen.state }) },
    });
    const fetch = window.fetch;
    window.fetch = async (url, init) => {
      if (url !== 'http://127.0.0.1:37629/') return fetch(url, init);
      if (init?.method !== 'HEAD' || init.credentials !== 'omit' || init.redirect !== 'error')
        throw new Error('Unexpected loopback request');
      seen.heads++;
      if (seen.state !== 'granted') throw new TypeError('Failed to fetch');
      return new Response(null, { status: 204, headers: {
        'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'smart-route-v3',
        'X-CloudSSH-Route-Permit': String(seen.heads).repeat(43),
      } });
    };
    SmartRouting.create = (...args: unknown[]) => {
      const routing = new SmartRouting(...args);
      routing.frame.frame = { isConnected: true, remove() {} };
      routing.measurePair = async (entry: { id: number }, permit: string) => {
        if (entry.id === 1 && permit === '3'.repeat(43)) seen.pairs++;
        return { local: 140, worker: 80, timedOut: false };
      };
      return routing;
    };
  });
  const seen = () => page.evaluate(() => (window as any).seen);
  const dialog = page.getByRole('dialog', { name: '是否授权启用智能路由？' });
  await expect(dialog).toHaveCount(0);
  if (action !== '未检测到组件') {
    await page.evaluate(async () => {
      const { localDeviceReady } = await (window as any).eval("import('/src/local-access.ts')");
      localDeviceReady('connect');
    });
  }
  await page.locator('#connect-1').click();
  if (action === '未检测到组件') {
    await expect.poll(() => worker).toBe(1);
    await expect(dialog).toHaveCount(0);
    expect(await seen()).toMatchObject({ heads: 0, pairs: 0, windows: 0 });
    expect(await page.evaluate(() => localStorage.getItem('cloudssh_smart_routing_disabled'))).toBeNull();
    return;
  }
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(node => node.matches('dialog.app-modal:modal'))).toBe(true);
  if (action === '停用') {
    await dialog.getByRole('button', { name: '暂不授权，继续连接' }).click();
    await expect.poll(() => worker).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem('cloudssh_smart_routing_disabled'))).toBe('true');
    await expect(page.locator('#connect-1')).toBeEnabled();
    await page.locator('#connect-1').click();
    await expect.poll(() => worker).toBe(2);
    await expect(dialog).toHaveCount(0);
    expect(await seen()).toMatchObject({ heads: 0, pairs: 0, windows: 0 });
    return;
  }
  const ask = dialog.getByRole('button', { name: '请求授权' });
  await ask.evaluate(node => (node as HTMLButtonElement).click());
  expect(await seen()).toMatchObject({ heads: 0, pairs: 0, windows: 0 });
  await ask.click();
  await expect(dialog).toContainText('浏览器阻止弹窗，请确保一下：');
  await expect(dialog).toContainText('本地组件正常运行中');
  const check = dialog.getByRole('button', { name: '重试' });
  await check.click();
  await expect(dialog).toContainText('浏览器站点权限中允许访问本地网络/回环网络');
  await expect(dialog).toContainText('上述任务完成后请重试～');
  expect(await seen()).toMatchObject({ heads: 1, pairs: 0, windows: 0 });
  expect(worker).toBe(0);
  await page.evaluate(() => { (window as any).seen.state = 'granted'; });
  await check.click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => worker).toBe(1);
  expect(await seen()).toMatchObject({ heads: 3, pairs: 1, windows: 0 });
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
  const dialog = page.getByRole('dialog', { name: '是否授权启用智能路由？' });
  await expect(dialog).toContainText('浏览器站点权限');
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog).toContainText('本地网络/回环网络');
  await expect(dialog.getByRole('link')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).routeAccessResult)).toBe('continue');
  expect(requests).toEqual([]);
});

for (const trusted of [true, false]) test(`允许回环后不再弹引导，本站信任仍独立校验 (trusted=${trusted})`, async ({ page, request, baseURL }) => {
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
  await page.evaluate(async hasTrust => {
    const { requestRouteAccess } = await (window as any).eval("import('/src/route-access.ts')");
    let state = 'prompt';
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: async ({ name }: { name: string }) => ({ state: name === 'loopback-network' ? state : 'denied' }) },
    });
    const attempts: string[] = [];
    (window as any).routeAccessAttempts = attempts;
    window.fetch = async (url, init) => {
      const probe = new Request(url, init);
      attempts.push(`${probe.method} ${probe.url} ${probe.credentials}`);
      if (!navigator.userActivation.isActive) throw new Error('No user gesture');
      if ('targetAddressSpace' in probe && probe.targetAddressSpace !== 'loopback')
        throw new Error('Missing loopback hint');
      state = 'granted';
      return new Response(null, { status: 204, headers: {
        'X-CloudSSH-Local': 'embed-v1',
        'X-CloudSSH-Features': hasTrust ? 'site-trust-v1 smart-route-v3' : 'site-trust-v1',
        'X-CloudSSH-Site-Request': 'r'.repeat(43),
        'X-CloudSSH-Route-Permit': hasTrust ? 'p'.repeat(43) : '',
      } });
    };
    (window as any).routeAccessResult = requestRouteAccess('prompt', new AbortController().signal);
  }, trusted);
  const dialog = page.getByRole('dialog');
  expect(await page.evaluate(() => (window as any).routeAccessAttempts)).toEqual([]);
  await dialog.getByRole('button', { name: '请求授权' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).routeAccessResult)).toBe(trusted ? 'ready' : 'continue');
  expect(await page.evaluate(() => (window as any).routeAccessAttempts)).toEqual(
    ['HEAD http://127.0.0.1:37629/ omit']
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
