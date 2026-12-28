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
  // The mock records its call before the asynchronous IndexedDB write.
  // Navigate only after the pair is readable from a separate transaction.
  await expect.poll(() => page.evaluate(async () => {
    const db = (await indexedDB.databases()).find(item => item.name?.startsWith('cloudssh-route-quality:'));
    if (!db?.name) return 0;
    const name = db.name;
    return new Promise<number>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const read = open.result.transaction('metrics').objectStore('metrics').getAll();
        read.onsuccess = () => resolve(read.result[0]?.pairs?.length ?? 0);
        read.onerror = () => reject(read.error);
        open.result.close();
      };
    });
  })).toBe(1);
  await expect(page.locator('#card-1, #card-2').getByRole('combobox')).toHaveCount(0);
  await expect(page.locator('[id^="route-picker-"]')).toHaveCount(0);
  await load();
  await expect.poll(() => actions).toEqual(['network']);
  expect(await page.evaluate(() => (window as any).measuredTargets)).toEqual([]);
});

for (const action of ['未检测到组件', '直通启用', '手动刷新', '停用'] as const) test(`智能路由：${action}后继续原目标`, async ({ page }) => {
  const load = await mockRoutingList(page);
  let worker = 0;
  await page.route('**/api/servers/1/connect', route => {
    worker++;
    return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  const openList = () => load(async () => {
    const { SmartRouting } = await (window as any).eval("import('/src/smart-routing.ts')");
    const seen = (window as any).seen = {
      windows: 0, heads: 0, pairs: 0, state: (window as any).permissionAfterReload ?? 'prompt',
      passthrough: (window as any).passthrough === true,
    };
    window.open = () => { seen.windows++; return null; };
    Object.defineProperty(navigator, 'permissions', {
      // The combined permission can say granted while Apps on device still asks.
      configurable: true, value: { query: async ({ name }: { name: string }) =>
        ({ state: name === 'loopback-network' ? seen.state : 'granted' }) },
    });
    const fetch = window.fetch;
    window.fetch = async (url, init) => {
      if (url !== 'http://127.0.0.1:37629/') return fetch(url, init);
      if (init?.method !== 'HEAD' || init.credentials !== 'omit' || init.redirect !== 'error')
        throw new Error('Unexpected loopback request');
      seen.heads++;
      if (seen.state !== 'granted' && !seen.passthrough) throw new TypeError('Failed to fetch');
      return new Response(null, { status: 204, headers: {
        'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'smart-route-v3',
        'X-CloudSSH-Route-Permit': String(seen.heads).repeat(43),
      } });
    };
    SmartRouting.create = (...args: unknown[]) => {
      const routing = new SmartRouting(...args);
      routing.frame.frame = { isConnected: true, remove() {} };
      routing.measurePair = async (entry: { id: number }, permit: string) => {
        if (entry.id === 1 && /^[\w-]{43}$/.test(permit)) seen.pairs++;
        return { local: 140, worker: 80, timedOut: false };
      };
      return routing;
    };
  });
  if (action === '直通启用') await page.addInitScript(() => { (window as any).passthrough = true; });
  await openList();
  const seen = () => page.evaluate(() => (window as any).seen);
  const dialog = page.getByRole('dialog', { name: '是否授权启用智能路由？' });
  await expect(dialog).toHaveCount(0);
  if (action !== '未检测到组件') {
    await page.evaluate(() => localStorage.setItem('cloudssh_local_present', 'true'));
  }
  await page.locator('#connect-1').click();
  if (action === '未检测到组件') {
    await expect.poll(() => worker).toBe(1);
    await expect(dialog).toHaveCount(0);
    expect(await seen()).toMatchObject({ heads: 0, pairs: 0, windows: 0 });
    expect(await page.evaluate(() => localStorage.getItem('cloudssh_smart_routing_disabled'))).toBeNull();
    return;
  }
  if (action === '直通启用') {
    // Non-blocking browser (all permissions stay 'prompt' while 127.0.0.1 responds 204): enables silently with zero modals.
    await expect.poll(() => worker).toBe(1);
    await expect(dialog).toHaveCount(0);
    expect(await seen()).toMatchObject({ heads: 2, pairs: 1, windows: 0 });
    expect(await page.evaluate(() => localStorage.getItem('cloudssh_local_present'))).toBe('true');
    return;
  }
  // Native prompt was suppressed (HEAD failed while still 'prompt') -> show in-page guidance directly.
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
    expect(await seen()).toMatchObject({ heads: 1, pairs: 0, windows: 0 });
    // Re-enabling restarts routing in place without a reload once permission is available.
    await page.evaluate(async () => {
      const { enableSmartRouting } = await (window as any).eval("import('/src/local-access.ts')");
      (window as any).seen.state = 'granted';
      enableSmartRouting();
    });
    expect(await page.evaluate(() => localStorage.getItem('cloudssh_smart_routing_disabled'))).toBeNull();
    await expect.poll(seen).toMatchObject({ heads: 2, pairs: 1, windows: 0 });
    return;
  }
  await expect(dialog).toContainText('设置完成后，请刷新页面');
  await expect(dialog).toContainText('CloudSSH Local 正在运行');
  await expect(dialog).toContainText('允许「设备上的应用」');
  await expect(dialog).toContainText('若只有「本地网络」或「本地网络访问」');
  await expect(dialog.getByRole('button', { name: /重试|请求授权/ })).toHaveCount(0);
  await expect(dialog).not.toContainText('阻止弹窗');
  expect(await seen()).toMatchObject({ heads: 1, pairs: 0, windows: 0 });
  expect(worker).toBe(0);
  // Only a new document sees the grant. The application must not reload itself.
  await page.addInitScript(() => { (window as any).permissionAfterReload = 'granted'; });
  await openList();
  await expect.poll(seen).toMatchObject({ heads: 1, pairs: 1, windows: 0 });
  await page.locator('#connect-1').click();
  await expect.poll(() => worker).toBe(1);
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_smart_routing_disabled'))).toBeNull();
});

test('Firefox 回退站内指引时显示设备访问权限名称并提示刷新，关闭后可继续连接', async ({ page }) => {
  const requests: string[] = [];
  await page.route('http://127.0.0.1:37629/**', route => {
    requests.push(route.request().method());
    return route.abort();
  });
  await page.goto('/?lang=zh-CN');
  await page.evaluate(async () => {
    const { requestRouteAccess } = await (window as any).eval("import('/src/route-access.ts')");
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 Firefox/153.0' });
    (window as any).routeAccessResult = requestRouteAccess(new AbortController().signal);
  });
  const dialog = page.getByRole('dialog', { name: '是否授权启用智能路由？' });
  await expect(dialog).toContainText('允许「访问此设备」');
  await expect(dialog).toContainText('设备应用和服务');
  await expect(dialog).toContainText('请刷新页面');
  await expect(dialog.getByRole('button', { name: /重试|请求授权/ })).toHaveCount(0);
  await expect(dialog.getByRole('link')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).routeAccessResult)).toBe('continue');
  expect(requests).toEqual([]);
});

test('HTTPS 本地设备状态栏在停用智能路由时提供重新启用按钮并点击恢复', async ({ page, request, baseURL }) => {
  await page.route('https://routing.example.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><div id="modal"><div id="host"></div></div></body>' });
    }
    if (!/^\/(src|@fs|@id|node_modules)\//.test(url.pathname)) return route.abort();
    const response = await request.get(new URL(url.pathname + url.search, baseURL).href);
    await route.fulfill({ response });
  });
  await page.route('http://127.0.0.1:37629/**', route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><script>window.addEventListener("message",()=>window.parent.postMessage({type:"cloudssh-local-layout",terminal:false,height:320},"*"));</script>',
    })
  );
  await page.goto('https://routing.example.test/?lang=zh-CN');
  await page.evaluate(async () => {
    Object.assign(window, { __LOCAL_BUILD__: null, __LOCAL_ARTIFACTS__: '', __CLOUDSSH_LOCAL__: false });
    const fetch = window.fetch;
    window.fetch = async (url, init) => {
      if (url !== 'http://127.0.0.1:37629/') return fetch(url, init);
      return new Response(null, {
        status: 204,
        headers: {
          'X-CloudSSH-Local': 'embed-v1',
          'X-CloudSSH-Session': 'single-use',
          'X-CloudSSH-Vault': 'v1',
          'X-CloudSSH-Credentials': 'browser-key',
          'X-CloudSSH-Features': 'early-pong device-cards device-edit unified-tabs site-trust-v1 smart-route-v3',
        },
      });
    };
    const { initI18n } = await (window as any).eval("import('/src/i18n/index.ts')");
    const { mountLocalDevice, registerLocalSessionHandler } = await (window as any).eval("import('/src/local-setup.ts')");
    initI18n();
    localStorage.setItem('cloudssh_smart_routing_disabled', 'true');
    (window as any).reenabledEvents = 0;
    window.addEventListener('cloudssh:smart-routing-enabled', () => { (window as any).reenabledEvents++; });
    registerLocalSessionHandler(() => {});
    mountLocalDevice(document.getElementById('host')!, document.getElementById('modal')!, 'add');
  });
  const btn = page.locator('.local-routing-reenable');
  await expect(btn).toBeVisible();
  await expect(btn).toHaveText('重新启用智能路由');
  await btn.click();
  await expect(btn).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_smart_routing_disabled'))).toBeNull();
  expect(await page.evaluate(() => (window as any).reenabledEvents)).toBe(1);
});

for (const trusted of [true, false]) test(`允许回环后不再弹引导，本站信任仍独立校验 (trusted=${trusted})`, async ({ page, request, baseURL }) => {
  // An isolated, synthetic HTTPS origin loads only Vite source modules. No
  // access to a real bridge or the network outside the fixture is needed.
  await page.route('https://routing.example.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><button id="connect" type="button">Connect</button></body>' });
    if (!/^\/(src|@fs|@id|node_modules)\//.test(url.pathname)) return route.abort();
    const response = await request.get(new URL(url.pathname + url.search, baseURL).href);
    await route.fulfill({ response });
  });
  await page.goto('https://routing.example.test/?lang=zh-CN');
  await page.evaluate(async hasTrust => {
    const { checkRouteAccess } = await (window as any).eval("import('/src/route-access.ts')");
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
    document.getElementById('connect')!.addEventListener('click', event => {
      (window as any).routeAccessResult = checkRouteAccess(new AbortController().signal, event);
    });
  }, trusted);
  expect(await page.evaluate(() => (window as any).routeAccessAttempts)).toEqual([]);
  await page.locator('#connect').click();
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
