import { expect, type Page, test } from './fixtures';
import { mockAnonymousSession } from './helpers';

const local = 'http://127.0.0.1:37629/';

async function openAddServer(page: Page): Promise<void> {
  await mockAnonymousSession(page);
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.goto('/');
  await page.click('#add-server-btn');
}

test('browser group is read-only across accounts and excludes ordinary recent entries', async ({ page }) => {
  await page.addInitScript(() => {
    const row = { host: 'saved.example', port: 2201, username: 'guest', authMethod: 'password' };
    localStorage.setItem('cloudssh_recent_connections', JSON.stringify([
      { ...row, encryptedCred: 'never-render-this' },
      { ...row, host: 'recent.example' },
      { ...row, host: 'ca.example', authMethod: 'cf_ca', encryptedCred: 'ignored' },
    ]));
  });
  const probes: string[] = [];
  await page.route(local, route => { probes.push(route.request().method()); return route.abort(); });
  await openAddServer(page);
  await page.click('#modal-close-btn');
  const list = page.locator('#browser-anonymous');
  await expect(list.locator('li')).toHaveCount(1);
  await expect(list).toContainText('guest@saved.example:2201');
  await expect(list).not.toContainText('never-render-this');
  await expect(list.locator('button, a, input')).toHaveCount(0);
  await expect(page.locator('#server-grid')).not.toContainText('saved.example');
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 2, github_id: 2, username: 'second', avatar_url: '' },
  }));
  await page.reload();
  await expect(list).toContainText('guest@saved.example:2201');
  expect(probes).toEqual([]);
  await page.click('#browser-local summary');
  await expect(page.locator('#browser-local [data-i18n="local.notDetected"]')).toBeVisible();
  expect(probes).toEqual(['HEAD']);
  await expect(page.locator('#browser-local a, #browser-local .local-install')).toHaveCount(0);
});

for (const source of ['direct', 'tunnel']) {
  test(`local switch from ${source} keeps its geometry until the frame is ready`, async ({ page }) => {
    let allowProbe!: () => void;
    const pending = new Promise<void>(resolve => { allowProbe = resolve; });
    await page.route(local, async route => {
      if (route.request().method() === 'HEAD') {
        await pending;
        return route.fulfill({ status: 204, headers: {
          'Access-Control-Allow-Origin': new URL(page.url()).origin,
          'Access-Control-Expose-Headers': 'X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features',
          'X-CloudSSH-Credentials': 'browser-key', 'X-CloudSSH-Features': 'early-pong',
          'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Session': 'single-use', 'X-CloudSSH-Vault': 'v1',
        } });
      }
      return route.fulfill({ contentType: 'text/html', body: `<script>
        onmessage = ({ data }) => {
          if (data?.type === 'cloudssh-local-display') document.body.id = 'synced';
        };
      </script><body></body>` });
    });
    await openAddServer(page);
    await page.click('#modal-transport-tab-' + source);
    const measure = () => page.evaluate(() => {
      const panel = document.querySelector('.server-modal-panel')!.getBoundingClientRect();
      const tab = document.querySelector('#modal-transport-tab-local')!.getBoundingClientRect();
      const fields = document.querySelector('.server-modal-fields')!.getBoundingClientRect();
      return { height: Math.round(panel.height), y: Math.round(tab.y), clipped: tab.bottom > fields.bottom };
    });
    const before = await measure();
    await page.click('#modal-transport-tab-local');
    const during = await measure();
    allowProbe();
    expect(during).toEqual(before);
    const frame = page.frameLocator('.local-device-frame');
    await frame.locator('body#synced').waitFor({ state: 'attached' });
    const element = page.locator('.local-device-frame');
    await expect(element).toBeHidden();
    expect(await element.evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(500);
    expect(await measure()).toEqual(before);
    await frame.locator('body').evaluate(() => {
      parent.postMessage({ type: 'cloudssh-local-layout', terminal: false, height: 280 },
        new URL(document.referrer).origin);
    });
    await expect(element).toBeVisible();
    await expect(element).toHaveCSS('height', '280px');
    await expect(page.locator('#server-local-content')).toHaveAttribute('aria-busy', 'false');
    await page.click('#modal-transport-tab-direct');
    await expect(element).toHaveCount(0);
    await expect(page.locator('#server-host')).toBeEnabled();
  });
}

test('cancelling an outstanding local check restores the draft without a late panel swap', async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(local, async route => {
    await pending;
    await route.abort();
  });
  await openAddServer(page);
  await page.fill('#server-host', 'draft.example');
  const probing = page.waitForRequest(request => request.url() === local);
  await page.click('#modal-transport-tab-local');
  await probing;
  await expect(page.locator('#server-local-content')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#server-submit-btn')).toBeDisabled();
  await page.click('#modal-transport-tab-tunnel');
  release();
  await expect(page.locator('#modal-transport-tab-tunnel')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#server-local-content')).toBeEmpty();
  await expect(page.locator('#server-local-device')).toBeHidden();
  await expect(page.locator('#server-modal')).not.toHaveClass(/local-device-/);
  await page.click('#modal-transport-tab-direct');
  await expect(page.locator('#server-host')).toHaveValue('draft.example');
});

test('only an explicit Local Devices selection probes loopback; setup has all six packages', async ({ page }) => {
  const methods: string[] = [];
  await page.route(local, route => { methods.push(route.request().method()); return route.abort(); });
  await openAddServer(page);
  await expect(page.locator('#local-connect-btn')).toHaveCount(0);
  await expect(page.locator('#modal-transport-tab-tunnel + #modal-transport-tab-local')).toBeVisible();
  await page.fill('#server-host', 'example.com');
  await page.fill('#server-password', 'not-a-real-secret');
  await page.click('#modal-transport-tab-tunnel');
  expect(methods).toEqual([]);
  await page.click('#modal-transport-tab-local');
  const setup = page.locator('#server-local-content');
  await expect(setup.locator('.local-install')).toBeVisible();
  expect(methods).toEqual(['HEAD']);
  await expect(page.locator('#server-host')).toBeDisabled();
  await expect(page.locator('#server-password')).toBeHidden();
  await expect(page.locator('#server-submit-btn')).toBeDisabled();
  await expect(page.locator('#server-submit-btn')).toBeHidden();
  await expect(setup.locator('select option')).toHaveCount(6);
  for (const target of ['windows-arm64', 'linux-amd64', 'darwin-arm64']) {
    await setup.locator('select').selectOption(target);
    const download = setup.locator('.local-install a').first();
    await expect(download).toContainText('cloudssh-local-' + target);
    await expect(download).toHaveAttribute('href', /^https:\/\/github\.com\/newbietan\/CloudSSH\/actions\//);
    await expect(setup.locator('code')).toHaveText(target.startsWith('windows') ?
      '.\\cloudssh-local.exe install' : 'chmod +x ./cloudssh-local\n./cloudssh-local install');
  }
  await expect(setup.locator('a')).toHaveCount(1);
  await expect(setup.locator('p, h3, .local-device-open')).toHaveCount(0);
  await page.click('#modal-transport-tab-direct');
  await expect(page.locator('#server-host')).toHaveValue('example.com');
  await expect(page.locator('#server-password')).toHaveValue('not-a-real-secret');
  await expect(page.locator('#server-submit-btn')).toBeVisible();
  await expect(setup.locator('iframe')).toHaveCount(0);
});

for (const missing of ['browser-key', 'early-pong']) {
  test(`a local component without ${missing} support prompts to update before connecting`, async ({ page }) => {
    await page.route(local, route => route.fulfill({ status: 204, headers: {
      'Access-Control-Allow-Origin': new URL(page.url()).origin,
      'Access-Control-Expose-Headers': 'X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features',
      'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Session': 'single-use', 'X-CloudSSH-Vault': 'v1',
      ...(missing === 'browser-key' ? { 'X-CloudSSH-Features': 'early-pong' } : { 'X-CloudSSH-Credentials': 'browser-key' }),
    } }));
    await openAddServer(page);
    await page.click('#modal-transport-tab-local');
    await expect(page.locator('#server-local-content [data-i18n="local.update"]')).toBeVisible();
    await expect(page.locator('#server-local-content iframe')).toHaveCount(0);
  });
}

test('a legacy component offers the unbound upgrade, never an old pairing form', async ({ page }) => {
  await page.route(local, route => route.fulfill({ status: 204, headers: {
    'Access-Control-Allow-Origin': new URL(page.url()).origin,
    'Access-Control-Expose-Headers': 'X-CloudSSH-Local',
    'X-CloudSSH-Local': 'standalone',
  } }));
  await openAddServer(page);
  await page.click('#modal-transport-tab-local');
  await expect(page.locator('#server-local-content [data-i18n="local.update"]')).toBeVisible();
  await expect(page.locator('.local-install')).toBeVisible();
  await expect(page.locator('#server-local-content p, .local-device-open')).toHaveCount(0);
  await expect(page.locator('#server-local-content iframe')).toHaveCount(0);
  await page.click('#modal-close-btn');
  await page.click('#add-server-btn');
  await expect(page.locator('#modal-transport-tab-direct')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#server-name')).toBeFocused();
});

test('anonymous deployments keep an opt-in setup without passing credentials or URL parameters', async ({ page }) => {
  const requests: string[] = [];
  await page.route(local, route => { requests.push(route.request().url()); return route.abort(); });
  await mockAnonymousSession(page);
  await page.goto('/?local=1');
  await page.fill('#host', '192.168.20.45');
  await page.fill('#username', 'local-test');
  await page.fill('#password', 'not-a-real-secret');
  expect(requests).toEqual([]);
  await page.click('#local-anonymous-btn');
  const dialog = page.locator('dialog[open][aria-labelledby="local-title"]');
  await expect(dialog.locator('.local-install')).toBeVisible();
  await expect(dialog.locator('a')).toHaveCount(1);
  await expect(dialog.locator('.local-device-open, .local-install p')).toHaveCount(0);
  expect(requests).toEqual([local]);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});
