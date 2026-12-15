import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from './fixtures';
import { mockThemeLibrary, type CloudTheme } from './theme-mocks';

const server = {
  id: 1,
  user_id: 1,
  name: 'Theme Preview',
  host: 'preview.example.com',
  port: 22,
  username: 'tester',
  auth_method: 'publickey',
  region: null,
  inferred_hint: 'apac',
  tags: ['preview'],
  created_at: '',
  updated_at: '',
};

const remoteTheme: CloudTheme = {
  id: 'cth_remote',
  name: 'Cloud Theme',
  createdAt: 1,
  data: {
    schemaVersion: 4,
    name: 'Cloud Theme',
    baseTheme: 'cyberpunk',
    colorScheme: 'dark',
    ui: { '--accent': '#00ffaa' },
  },
};

test.beforeEach(async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 1, github_id: 1, username: 'tester', avatar_url: '' }),
    })
  );
  await page.route('**/api/servers', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([server]) })
  );
});

test('内置主题切换同步选择器与 Liquid Glass 属性并保持列表稳定', async ({ page }) => {
  await page.goto('/');

  const selector = page.locator('#user-theme-selector');
  const terminalSelector = page.locator('#theme-selector');
  const grid = page.locator('#server-grid');

  await expect(selector).toBeVisible();
  await expect(page.locator('.server-card')).toHaveCount(1);
  await expect(grid).toHaveClass(/grid-cols-1/);

  await selector.selectOption('cyberpunk');
  await expect(page.locator('html')).toHaveAttribute('data-ui-style', 'cyberpunk');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');

  await selector.selectOption('liquid-glass');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'liquid-glass');
  await expect(page.locator('html')).toHaveAttribute('data-ui-style', 'liquid');
  await expect(page.locator('html')).toHaveAttribute('data-ui-blur', 'strong');
  await expect(page.locator('html')).toHaveAttribute('data-bg-animation', 'drift');
  await expect(page.locator('html')).toHaveAttribute('data-fx-glow', 'on');
  await expect(terminalSelector).toHaveValue('liquid-glass');
});

test('云端主题恢复不阻塞首屏，且不覆盖加载期间的用户选择', async ({ page }) => {
  let releaseThemeRequest!: () => void;
  const themeRequestGate = new Promise<void>((resolve) => {
    releaseThemeRequest = resolve;
  });
  await page.route('**/api/user/theme', async (route) => {
    await themeRequestGate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        theme: {
          schemaVersion: 2,
          name: 'Delayed Theme',
          baseTheme: 'glacier',
          colorScheme: 'dark',
          ui: { '--accent': '#67e8f9' },
          appearance: { style: 'soft', shape: 'soft' },
        },
      }),
    });
  });

  await page.goto('/');
  await expect(page.locator('#user-theme-selector')).toBeVisible();
  await expect(page.locator('.server-card')).toHaveCount(1);
  await page.locator('#user-theme-selector').selectOption('standard-light');

  const themeResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/api/user/theme') && response.request().method() === 'GET'
  );
  releaseThemeRequest();
  await themeResponse;
  await expect(page.locator('#user-theme-selector')).toHaveValue('standard-light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'standard-light');
});

test('自定义主题管理弹窗支持上传、激活、云同步与删除回退', async ({ page }) => {
  const api = await mockThemeLibrary(page, { methods: ['GET', 'PUT', 'DELETE'] });
  await page.goto('/?lang=en-US');

  await expect(page.locator('[data-theme-import]')).toHaveCount(0);
  const customSegmentBtn = page.locator('#user-theme-segmented-container button[data-theme-id="__custom__"]');
  await expect(customSegmentBtn).toBeVisible();
  await expect(page.locator('#user-theme-segmented-container button[data-theme-id]')).toHaveCount(5);

  await customSegmentBtn.click();
  const themeModal = page.locator('#custom-theme-modal');
  await expect(themeModal).toBeVisible();

  await themeModal.locator('#custom-theme-file-input').setInputFiles({
    name: 'neon-horizon.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      schemaVersion: 4,
      name: 'Neon Horizon',
      baseTheme: 'cyberpunk',
      colorScheme: 'dark',
      ui: { '--accent': '#00ffaa', '--bg': '#0a0a12' },
      appearance: { style: 'cyberpunk' },
    })),
  });

  await expect(themeModal.locator('#custom-theme-items-container')).toContainText('Neon Horizon');
  await expect(themeModal.locator('#custom-theme-items-container')).toContainText('Active');
  await expect.poll(() => api.cloud.themes.length).toBe(1);
  const savedTheme = api.cloud.themes[0];
  expect(api.cloud.activeId).toBe(savedTheme.id);

  await themeModal.locator('#custom-theme-modal-close-btn').click();
  await expect(themeModal).toBeHidden();
  await expect(customSegmentBtn).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'custom');

  await customSegmentBtn.click();
  await expect(themeModal).toBeVisible();
  await themeModal.locator('#custom-theme-items-container button[title="Delete"]').click();
  await page.locator('.app-dialog__button--confirm').click();

  await expect(themeModal.locator('#custom-theme-items-container')).toContainText('No custom themes yet');
  await themeModal.locator('#custom-theme-modal-close-btn').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'cyberpunk');
  await expect(customSegmentBtn).toHaveAttribute('aria-selected', 'false');
  await expect.poll(() => api.cloud.themes.length).toBe(0);
  expect(api.requests.filter((request) => request.method === 'DELETE')).toEqual([
    expect.objectContaining({ id: savedTheme.id, status: 200 }),
  ]);
});

test('云端多主题库恢复、GET 异常保留本地选择及 PUT/DELETE 失败显式返回 false', async ({ page }) => {
  const api = await mockThemeLibrary(page, {
    methods: ['GET', 'PUT', 'DELETE'],
    themes: [remoteTheme],
    activeId: remoteTheme.id,
    failures: { PUT: 503, DELETE: 503 },
  });
  await page.goto('/?lang=en-US');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'custom');
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('cloudssh_active_custom_theme_id')))
    .toBe(remoteTheme.id);

  const syncResult = await page.evaluate(async (data) => {
    const { customThemeStore: store } = await (window as any).eval(
      "import('/src/custom-theme-manager.ts')"
    );
    const item = await store.addTheme('Local Unsynced Theme', data);
    const synced = await store.syncToCloud();
    const deleted = await store.deleteFromCloud('cth_remote');
    return { id: item.id, synced, deleted };
  }, remoteTheme.data);

  expect(syncResult.synced).toBe(false);
  expect(syncResult.deleted).toBe(false);
  expect(api.cloud.themes.map((theme) => theme.id)).toEqual([remoteTheme.id]);
});

test('GET 503 失败保留本地主题库与当前选择，页面继续可用', async ({ page }) => {
  const localTheme = { ...remoteTheme, id: 'cth_local', name: 'Local Theme' };
  await page.addInitScript((theme) => {
    localStorage.setItem('cloudssh_custom_themes', JSON.stringify([theme]));
    localStorage.setItem('cloudssh_active_custom_theme_id', theme.id);
    localStorage.setItem('cloudssh_theme_selection', 'standard-light');
  }, localTheme);
  const api = await mockThemeLibrary(page, { methods: ['GET'], failures: { GET: 503 } });
  await page.goto('/?lang=en-US');
  await expect(page.locator('#user-space-section')).toBeVisible();
  await expect.poll(() => api.requests.length).toBe(1);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'standard-light');
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_custom_themes'))).toContain(
    'Local Theme'
  );
});

test('Pages 编辑器拒绝超大文件和危险颜色，并在修正后恢复导出', async ({ page }) => {
  const requestedUrls: string[] = [];
  page.on('request', (request) => requestedUrls.push(request.url()));
  const editorUrl = pathToFileURL(resolve('docs/theme-editor/index.html')).href;

  await page.goto(editorUrl);

  const backgroundInput = page.locator('input[type="text"][data-var="--bg"]');
  const exportButton = page.locator('#btn-export');
  await backgroundInput.fill('url(https://tracker.example/pixel.png)');
  await expect(backgroundInput).toHaveAttribute('aria-invalid', 'true');
  await expect(exportButton).toBeDisabled();
  expect(requestedUrls).not.toContain('https://tracker.example/pixel.png');

  await backgroundInput.fill('#101820');
  await expect(backgroundInput).toHaveAttribute('aria-invalid', 'false');
  await expect(exportButton).toBeEnabled();

  await page.locator('#import-input').setInputFiles({
    name: 'oversized-theme.json',
    mimeType: 'application/json',
    buffer: Buffer.alloc(65 * 1024, 0x20),
  });
  await expect(page.locator('.editor-toast')).toContainText('64 KiB');
});
