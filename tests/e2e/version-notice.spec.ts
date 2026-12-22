import { APP_VERSION, VERSION_CHANGELOG_URL } from '../../src/version';
import { VERSION_CACHE_KEY } from '../../frontend/src/version-notice';
import { expect, type Page, test } from './fixtures';

const nextVersion = `${Number(APP_VERSION.split('.')[0]) + 1}.0.0`;
const laterVersion = `${Number(APP_VERSION.split('.')[0]) + 1}.0.1`;
const authNotice = (page: Page) => page.locator('#auth-section [data-version-notice]');

async function mockUpdate(page: Page, latestVersion: unknown): Promise<void> {
  await page.route('**/api/version', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: { latestVersion } });
  });
}

test('检测不阻塞表单、不抢焦点，缓存结果并在三语切换时实时翻译', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let checks = 0;
  await page.route('**/api/version', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    checks++;
    await gate;
    await route.fulfill({ json: { latestVersion: nextVersion } });
  });
  await page.goto('/?lang=zh-CN');
  await page.locator('#host').fill('ssh.example.com');
  await expect(page.locator('#host')).toBeFocused();
  await expect(authNotice(page)).toContainText(`v${APP_VERSION}`);
  release();
  const link = authNotice(page).locator('a');
  await expect(link).toHaveText(`新版 v${nextVersion}`);
  await expect(link).toHaveAttribute('href', VERSION_CHANGELOG_URL);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.locator('#host')).toBeFocused();
  await expect(page.locator('.app-toast')).toHaveCount(0);
  expect(checks).toBe(1);

  await page.locator('#auth-section [data-language-toggle]').click();
  await expect(link).toHaveAttribute('title', /升級可選/);
  await page.locator('#auth-section [data-language-toggle]').click();
  await expect(link).toHaveText(`New v${nextVersion}`);
  await expect(authNotice(page).getByRole('button')).toHaveAccessibleName('Ignore this version update');

  await page.reload();
  await expect(authNotice(page).locator('a')).toBeVisible();
  expect(checks).toBe(1);
});

test('忽略仅针对当前新版并跨标签同步，下一新版再次提示，畸形版本静默降级', async ({ page, context }) => {
  let latestVersion: unknown = nextVersion;
  await page.route('**/api/version', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: { latestVersion } });
  });
  await page.goto('/?lang=zh-CN');
  await expect(authNotice(page).locator('a')).toBeVisible();
  const other = await context.newPage();
  await other.goto('/?lang=zh-CN');
  await expect(authNotice(other).locator('a')).toBeVisible();
  await page.bringToFront();
  await authNotice(page).getByRole('button', { name: '忽略此版本更新' }).click();
  await expect(authNotice(page).locator('a')).toHaveCount(0);
  await expect(authNotice(other).locator('a')).toHaveCount(0);
  await other.close();

  latestVersion = laterVersion;
  await page.evaluate((key) => localStorage.removeItem(key), VERSION_CACHE_KEY);
  await page.reload();
  await expect(authNotice(page).locator('a')).toContainText(laterVersion);

  latestVersion = '<img src=x onerror=alert(1)>';
  await page.evaluate((key) => localStorage.removeItem(key), VERSION_CACHE_KEY);
  await page.reload();
  await expect(page.locator('#host')).toBeVisible();
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), VERSION_CACHE_KEY)).not.toBeNull();
  await expect(authNotice(page)).toHaveText(`v${APP_VERSION}`);
  await expect(page.locator('.version-notice__link')).toHaveCount(0);
});

test('移动终端提示在更多菜单中，忽略不中断连接或输入', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockUpdate(page, nextVersion);
  await page.route('**/api/known-hosts?**', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
  });
  let connections = 0;
  const inputs: string[] = [];
  await page.routeWebSocket('**/api/ssh*', (socket) => {
    connections++;
    socket.onMessage((data) => {
      if (typeof data !== 'string' || !data.startsWith('{')) {
        inputs.push(data.toString());
        return;
      }
      const message = JSON.parse(data);
      if (message.host) {
        socket.send(JSON.stringify({ type: 'status', event: 'shell_ready' }));
      } else if (message.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', id: message.id }));
      }
    });
  });
  await page.goto('/?lang=zh-CN');
  await page.locator('#host').fill('ssh.example.com');
  await page.locator('#username').fill('test');
  await page.locator('#auth-tab-none').click();
  await page.locator('#connect-btn').click();
  await expect(page.locator('#terminal-section')).toBeVisible();
  await expect(page.locator('.terminal-footer')).toBeHidden();
  await page.locator('#mobile-more-btn').click();
  const notice = page.locator('#mobile-more-menu [data-version-notice]');
  await expect(notice.locator('a')).toContainText(nextVersion);
  await notice.getByRole('button').click();
  await expect(notice.locator('a')).toHaveCount(0);
  await page.locator('.xterm-helper-textarea').press('x');
  await expect.poll(() => inputs.join('')).toContain('x');
  expect(connections).toBe(1);
});
