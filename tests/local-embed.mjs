import assert from 'node:assert/strict';
import { resolve } from 'node:path';

// Two unrelated deployments load the same production build. Keep the browser
// context and companion alive across navigations; only the cloud APIs are mocked.
const sites = ['https://cloudssh.test', 'https://second.test:8443'];
export async function installCloudPage(page) {
  for (const origin of sites) {
    await page.context().grantPermissions(['local-network-access'], { origin });
  }
  await page.route(/^https:/, route => {
    const { origin, pathname } = new URL(route.request().url());
    if (!sites.includes(origin)) return route.abort();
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

export async function checkInventory(page) {
  // A shared installation does not imply sharing an encrypted vault across sites.
  await page.goto(sites[0] + '/');
  await page.click('#browser-local summary');
  const other = page.frameLocator('#browser-local iframe');
  await other.locator('[data-i18n="local.noDevices"]').waitFor();
  assert.equal(await other.locator('body').getByText('192.168.1.77', { exact: false }).count(), 0);
  await page.goto(sites[1] + '/');
  await page.waitForSelector('#browser-local summary');
  assert.equal(await page.locator('#browser-local iframe').count(), 0);
  await page.click('#browser-local summary');
  const panel = page.locator('#browser-local iframe');
  await panel.waitFor({ state: 'visible' });
  assert.equal(await panel.evaluate(node => node.contentDocument), null);
  const preview = panel.contentFrame();
  await preview.locator('#local-saved-list').getByText('192.168.1.77', { exact: false }).waitFor();
  assert.equal(await preview.locator('form, input, button, textarea').count(), 0);
  assert.equal(await page.evaluate(() => document.body.innerText.includes('192.168.1.77')), false);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('192.168.1.77')), false);
  await page.click('#browser-local summary');
  await panel.waitFor({ state: 'detached' });
}

export async function openEmbedded(page, index = 0) {
  await page.goto(sites[index] + '/');
  await page.click('#add-server-btn');
  await page.click('#modal-transport-tab-local');
  await page.waitForSelector('.local-device-frame:visible');
  assert.equal(await page.locator('.local-install').count(), 0);
  assert.equal(await page.locator('#server-host').isDisabled(), true);
  const frame = page.locator('.local-device-frame');
  assert.equal(await frame.evaluate(node => node.contentDocument), null);
  await frame.evaluate(node => {
    node.contentWindow.postMessage({
      type: 'cloudssh-local-display', host: '192.168.1.77', username: 'parent', connect: true,
    }, 'http://127.0.0.1:37629');
  });
  const device = page.frame({ url: 'http://127.0.0.1:37629/' });
  assert.ok(device);
  await device.waitForSelector('#host');
  assert.equal(await device.locator('label[for="remember-me"]').textContent(), 'Remember device');
  assert.equal(await device.locator('#auth-section').evaluate(el => getComputedStyle(el).animationName), 'none');
  assert.equal(await device.inputValue('#host'), '');
  assert.equal(await device.inputValue('#username'), '');
  assert.equal(await device.locator('dialog[open]').count(), 0);
  return device;
}
