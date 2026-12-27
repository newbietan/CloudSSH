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
