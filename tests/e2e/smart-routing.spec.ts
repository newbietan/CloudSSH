import { expect, test } from './fixtures';

test('服务器卡片展示测量值并按目标记住线路偏好，不给未固定指纹的目标提供直连', async ({ page }) => {
  // The isolated Vite harness is HTTP-only. Exercise the real list, picker,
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
          routing.measurePair = async () => ({ local: 62, worker: 160, timedOut: false });
          return routing;
        };
      });
    } finally {
      resume();
    }
    await expect(page.locator('#card-1')).toBeVisible();
  }

  await load();
  const picker = page.locator('#route-picker-1');
  const select = picker.getByRole('combobox', { name: 'SSH 线路' });
  await expect(select).toHaveValue('auto');
  await expect(picker).toContainText('本地 62 · Worker 160 ms');
  await expect(page.locator('#route-picker-2')).toBeHidden();
  await select.selectOption('local');
  await load();
  await expect(select).toHaveValue('local');
  await expect.poll(() => actions.length).toBe(1);
  await select.selectOption('worker');
  await expect(picker).toContainText('不测速');
  await load();
  await expect(select).toHaveValue('worker');
  expect(actions).toEqual(['network']);
  await select.selectOption('auto');
  await expect(select).toHaveValue('auto');
});
