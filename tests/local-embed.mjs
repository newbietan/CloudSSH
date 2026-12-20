import assert from 'node:assert/strict';
import { resolve } from 'node:path';

// Simulate an isolated deployment using the real production build. The companion,
// device proof and SSH connection are real, with no extra network permissions in production.
const site = 'https://cloudssh.test';
export async function installCloudPage(page) {
  await page.context().grantPermissions(['local-network-access'], { origin: site });
  await page.route(/^https:/, route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== site) return route.abort();
    if (route.request().method() !== 'GET') throw new Error('Unexpected cloud write');
    if (pathname === '/') return route.fulfill({
      path: resolve('frontend/dist/index.html'),
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    });
    if (/^\/assets\/[a-z0-9_-]+\.(?:js|css)$/i.test(pathname)) {
      return route.fulfill({ path: resolve('frontend/dist' + pathname) });
    }
    if (pathname === '/api/config') return route.fulfill({ json: {
      githubAuthEnabled: true, githubAuthRequired: true, turnstileEnabled: false, rdpEnabled: true,
    } });
    if (pathname === '/api/auth/me') return route.fulfill({ json: { id: 1, github_id: 1, username: 'test', avatar_url: null } });
    if (pathname.startsWith('/api/ssh') || route.request().url().includes('192.168.1.77')) {
      throw new Error('Unexpected cloud SSH request');
    }
    if (pathname.startsWith('/api/')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404 });
  });
}

export async function openEmbedded(page) {
  await page.goto(site + '/');
  await page.click('#add-server-btn');
  await page.click('#modal-transport-tab-local');
  await page.waitForSelector('.local-device-frame:visible');
  assert.equal(await page.locator('.local-install').count(), 0);
  assert.equal(await page.locator('#server-host').isDisabled(), true);
  const device = page.frame({ url: 'http://127.0.0.1:37629/' });
  assert.ok(device);
  return device;
}
