import { createServer } from 'node:http';
import { E2E_UNMOCKED_API_HEADER, isApiUrl } from '../../frontend/e2e-server';
import { HTML, PWA_ASSETS } from '../../src/worker/html';
import { DEFAULT_GET_RESPONSES } from './api-mocks';
import { expect, test } from './fixtures';

const apple = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const android = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/136.0.0.0 Mobile Safari/537.36';
test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, userAgent: apple });

test('iPhone home screen guide works before and after sign-in without a native app', async ({ page }) => {
  await page.goto('/?lang=zh-CN');
  const install = page.locator('#auth-section [data-pwa-install]');
  await expect(install).toBeVisible();
  await expect(page.locator('link[rel=manifest]')).toHaveAttribute('href', '/manifest.webmanifest');
  await expect(page.locator('link[rel=apple-touch-icon]')).toHaveAttribute('href', '/pwa/apple-touch-icon.png');
  await install.click();
  const guide = page.getByRole('dialog', { name: '安装 CloudSSH' });
  await expect(guide).toContainText('添加到主屏幕');
  await expect(guide).toContainText('作为网页 App 打开');
  await expect(guide.locator('li')).toHaveCount(3);
  expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await guide.getByRole('button').click();
  await expect(guide).toHaveCount(0);

  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: null },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.goto('/?lang=zh-TW');
  await expect(page.locator('#mobile-devices-btn')).toHaveCount(0);
  await page.locator('#user-space-more-btn').click();
  await page.locator('#user-space-header-actions [data-pwa-install]').click();
  await expect(page.getByRole('dialog')).toContainText('加入主畫面');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('#user-space-more-btn')).toBeFocused();
});

test('standalone windows and share recipients do not get install controls', async ({ page }) => {
  await page.goto('/#/share/' + 'a'.repeat(43));
  await expect(page.locator('#share-landing-card')).toBeVisible();
  await expect(page.locator('[data-pwa-install]:not([hidden])')).toHaveCount(0);
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
  await page.goto('/?lang=en-US');
  await expect(page.locator('#auth-section')).toBeVisible();
  await expect(page.locator('[data-pwa-install]:not([hidden])')).toHaveCount(0);
});

test.describe('desktop browsers', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'Desktop PWA behavior runs on Chromium');
  test.use({
    viewport: { width: 1280, height: 800 }, hasTouch: false,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36',
  });
  test('never show the in-app install control and leave the native prompt to the browser', async ({ page }) => {
    await page.goto('/?lang=en-US');
    await expect(page.locator('#auth-section')).toBeVisible();
    const prevented = await page.evaluate(() => {
      const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: async () => {}, userChoice: Promise.resolve({ outcome: 'dismissed' }),
      });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(prevented).toBe(false);
    await expect(page.locator('[data-pwa-install]:not([hidden])')).toHaveCount(0);
  });
});

test.describe('Android installation', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'Android PWA prompt flow runs on Chromium');
  test.use({ userAgent: android });
  test('user action consumes each prompt once, falls back to manual steps and hides after install', async ({ page }) => {
    await page.goto('/?lang=en-US');
    const install = page.locator('#auth-section [data-pwa-install]');
    await expect(install).toBeVisible();
    const prevented = await page.evaluate(() => {
      const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: async () => { document.body.dataset.prompted = 'yes'; },
        userChoice: Promise.resolve({ outcome: 'dismissed' }),
      });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(prevented).toBe(true);
    await expect(page.locator('body')).not.toHaveAttribute('data-prompted', 'yes');
    await install.click();
    await expect(page.locator('body')).toHaveAttribute('data-prompted', 'yes');
    await install.click();
    await expect(page.getByRole('dialog')).toContainText('Install app');
    await page.getByRole('dialog').getByRole('button').click();
    await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    await expect(install).toBeHidden();
  });
});

// WebKit can bypass Playwright routing under service worker control and its
// offline switch can cancel navigation entirely. Serve the production assets
// on an isolated loopback port and drop the actual document connection.
const offlineTest = test.extend<{ site: { url: string; offline: boolean } }>({
  site: async ({}, use) => {
    const site = { url: '', offline: false };
    const server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const path = url.pathname;
      if (isApiUrl(url)) {
        const mock = req.method === 'GET' && DEFAULT_GET_RESPONSES[path];
        if (!mock) {
          return res.writeHead(501, { [E2E_UNMOCKED_API_HEADER]: 'true', Connection: 'close' }).end();
        }
        return res.writeHead(mock.status, {
          'Content-Type': 'application/json',
          Connection: 'close',
        }).end(JSON.stringify(mock.json));
      }
      if (path === '/') {
        if (site.offline) return res.destroy();
        return res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "script-src 'self' 'unsafe-inline'",
          'Cache-Control': 'no-store',
          Connection: 'close',
        }).end(HTML);
      }
      if (!Object.hasOwn(PWA_ASSETS, path)) return res.writeHead(404, { Connection: 'close' }).end();
      const { type, data } = PWA_ASSETS[path];
      res.writeHead(200, { 'Content-Type': type, Connection: 'close' }).end(
        data,
        type === 'image/png' ? 'base64' : 'utf8',
      );
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback address');
      site.url = `http://127.0.0.1:${address.port}/`;
      await use(site);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },
});

offlineTest.describe('offline launch', () => {
  offlineTest.use({ serviceWorkers: 'allow', locale: 'en-US' });
  offlineTest('only a static retry page is available offline and the next online navigation reboots', async ({ browserName, page, site }) => {
    await page.goto(site.url);
    await expect(page.locator('#auth-section')).toBeVisible();
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    expect(scope).toBe(site.url);
    site.offline = true;
    const response = await page.reload({ waitUntil: 'domcontentloaded' });
    if (browserName === 'chromium') expect(response?.fromServiceWorker()).toBe(true);
    expect(response?.status()).toBe(503);
    await expect(page.getByText(/CloudSSH is unreachable/)).toBeVisible();
    await expect(page.locator('input, #app, script')).toHaveCount(0);
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    site.offline = false;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('#auth-section')).toBeVisible();

    // A fragment is invisible to the worker. The browser must keep it for an online retry.
    await page.goto('about:blank');
    site.offline = true;
    const token = 'a'.repeat(43);
    const offlineShare = await page.goto(site.url + '#/share/' + token, { waitUntil: 'domcontentloaded' });
    expect(offlineShare?.status()).toBe(503);
    await expect(page.getByText(/CloudSSH is unreachable/)).toBeVisible();
    expect(await page.content()).not.toContain(token);
    site.offline = false;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('#share-landing-card')).toBeVisible();
    expect(new URL(page.url()).hash).toBe('');
  });
});
