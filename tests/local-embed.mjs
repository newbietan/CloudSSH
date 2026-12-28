import assert from 'node:assert/strict';
import { resolve } from 'node:path';

// Two unrelated deployments load the same production build. Keep the browser
// context and companion alive across navigations; only the cloud APIs are mocked.
const sites = ['https://cloudssh.test', 'https://second.test:8443'];
export async function installCloudPage(page) {
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem('cloudssh_theme_selection', 'liquid-glass');
  });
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

export async function checkInventory(page, phrase) {
  await page.goto(sites[0] + '/');
  await page.check('#show-local-devices');
  const emptyGrid = page.locator('#server-local-cards[hidden] iframe:not([inert])');
  await emptyGrid.waitFor({ state: 'attached' });
  assert.equal(await emptyGrid.contentFrame().locator('#local-saved').textContent(), '');
  await page.goto(sites[1] + '/');
  await page.waitForSelector('#show-local-devices');
  assert.equal(await page.locator('#server-local-cards iframe').count(), 0);
  await page.check('#show-local-devices');
  const panel = page.locator('#server-local-cards iframe');
  await panel.waitFor({ state: 'visible' });
  assert.equal(await panel.evaluate(node => node.contentDocument), null);
  const preview = panel.contentFrame();
  assert.equal(await page.locator('.server-filters .local-update-button').isVisible(), false);
  await preview.locator('.device-card').getByText('Lab Node', { exact: false }).first().waitFor();
  await preview.locator('.device-card .device-tags').getByText('#lan', { exact: true }).waitFor();
  const osIcon = preview.locator('.device-card .server-os-icon svg[aria-label]');
  await osIcon.waitFor();
  const system = await osIcon.getAttribute('aria-label');
  assert.ok(system);
  assert.equal(await page.locator('#server-local-cards .server-os-icon').count(), 0);
  assert.equal(await preview.locator('#connection-form').isVisible(), false);
  assert.equal(await preview.locator('.device-card .local-saved-connect').count(), 1);
  assert.equal(await page.evaluate(() => document.body.innerText.includes('192.168.1.77')), false);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('192.168.1.77')), false);
  // Full edit dialog in /devices promotes to viewport dialog overlay and preserves key decryption.
  await preview.locator('.device-card .local-saved-edit').click();
  await page.locator('#server-local-cards.local-device-dialog').waitFor({ state: 'attached' });
  const editor = preview.locator('#device-edit-dialog[open]');
  const submit = editor.locator('.server-modal-actions > button[type="submit"]');
  assert.equal(await editor.locator('.server-modal-header .app-modal__close').isVisible(), true);
  assert.equal(await editor.locator('.server-identity-fields input').count(), 2);
  assert.equal(await editor.locator('.server-settings-columns > .server-settings-section').count(), 2);
  assert.equal(await editor.locator('.server-choice-tabs .auth-tab').count(), 3);
  assert.equal(await editor.locator('select, #device-edit-region').count(), 0);
  assert.equal(await editor.locator('#device-edit-key').inputValue(), '');
  assert.equal(await submit.isDisabled(), true);
  // The same full-viewport iframe must adapt from the wide two-column editor
  // to a narrow window with only the field area scrolling.
  const originalSize = page.viewportSize();
  const frame = await (await panel.elementHandle()).contentFrame();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 500 : 720 });
    await frame.waitForFunction(size => innerWidth === size.width && innerHeight === size.height,
      page.viewportSize());
    const layout = await editor.evaluate(dialog => {
      const fields = dialog.querySelector('.server-modal-fields');
      const [left, right] = fields.querySelectorAll('.server-settings-section');
      const save = dialog.querySelector('button[type="submit"]');
      return {
        width: dialog.offsetWidth,
        horizontalOverflow: fields.scrollWidth > fields.clientWidth,
        verticalScroll: fields.scrollHeight > fields.clientHeight,
        twoColumns: left.offsetTop === right.offsetTop,
        headerAndSaveVisible: dialog.getBoundingClientRect().top >= 0 &&
          save.getBoundingClientRect().bottom <= innerHeight,
      };
    });
    assert.equal(layout.horizontalOverflow, false);
    assert.equal(layout.headerAndSaveVisible, true);
    assert.equal(layout.twoColumns, width === 1280);
    if (width === 1280) assert.equal(layout.width, 1024);
    else assert.equal(layout.verticalScroll, true);
  }
  await page.setViewportSize(originalSize);
  assert.equal(await preview.locator('#device-edit-host').inputValue(), '192.168.1.77');
  assert.equal(await preview.locator('#device-edit-port').inputValue(), '22');
  assert.equal(await preview.locator('#device-edit-auth-publickey').getAttribute('aria-pressed'), 'true');
  assert.equal(await preview.locator('#device-edit-empty-password').isVisible(), false);
  await preview.locator('#device-edit-name').fill('Lab Renamed');
  await preview.locator('#device-edit-tags').fill('lan, edited');
  await preview.locator('#device-edit-dialog button[type="submit"]').click();
  await preview.locator('.device-card .server-card-title').getByText('Lab Renamed', { exact: true }).waitFor();
  await preview.locator('.device-card .device-tags').getByText('#edited', { exact: true }).waitFor();
  assert.equal(await osIcon.getAttribute('aria-label'), system);
  // A card starts showing progress before key unlock. Only an accepted form submission may dial.
  const connect = preview.locator('.device-card .local-saved-connect');
  await connect.click();
  await page.locator('#server-local-cards.local-device-dialog').waitFor({ state: 'attached' });
  assert.equal(await connect.getAttribute('aria-busy'), 'true');
  assert.equal(await connect.isDisabled(), true);
  assert.equal(await connect.textContent(), 'Connecting…');
  assert.equal(await connect.locator('.app-loading-spinner').count(), 1);
  await preview.locator('#app-dialog-input').fill('incorrect passphrase');
  await preview.locator('#app-dialog-input').press('Enter');
  await preview.locator('[role="alert"] .app-toast__message').waitFor({ state: 'visible' });
  await preview.locator('.local-saved-connect[aria-busy="false"]:enabled').waitFor();
  assert.equal(await preview.getByRole('button', { name: 'Connect', exact: true }).isEnabled(), true);

  const changePort = async port => {
    await preview.locator('.local-saved-edit').click();
    await preview.locator('#device-edit-port').fill(port);
    await preview.locator('#device-edit-dialog button[type="submit"]').click();
    await preview.locator('.server-host-badge').filter({ hasText: new RegExp(':' + port + '$') }).waitFor();
  };
  for (const [port, message] of [['2222', 'Connection timed out'], ['2223', 'Connection refused']]) {
    await changePort(port);
    await connect.click();
    await preview.locator('#app-dialog-input').fill(phrase);
    await preview.locator('#app-dialog-input').press('Enter');
    await preview.locator('[role="alert"] .app-toast__message').filter({ hasText: message }).waitFor();
    await preview.locator('.local-saved-connect[aria-busy="false"]:enabled').waitFor();
    assert.equal(await page.locator('#tab-bar .tab-item').count(), 0);
    assert.equal(await page.evaluate(() => document.body.innerText.includes('192.168.1.77')), false);
  }
  await changePort('22');
  assert.equal(await osIcon.count(), 0);
  await connect.click();
  await page.locator('#server-local-cards.local-device-dialog').waitFor({ state: 'attached' });
  await preview.locator('#app-dialog-input').fill(phrase);
  await preview.locator('#app-dialog-input').press('Enter');
  await page.locator('#tab-bar .tab-item[data-local="true"] .tab-dot-connected').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#server-local-cards.local-device-session').count(), 0);
  await osIcon.waitFor({ state: 'attached' });
  assert.equal(await osIcon.getAttribute('aria-label'), system);
  await page.locator('#disconnect-btn').click();
  await page.locator('#user-space-section').waitFor({ state: 'visible' });
  await preview.locator('.device-card .local-saved-remove').click();
  await page.locator('#server-local-cards.local-device-dialog').waitFor({ state: 'attached' });
  await preview.locator('dialog[open] .app-dialog__button--confirm').click();
  await emptyGrid.waitFor({ state: 'attached' });
  await page.uncheck('#show-local-devices');
  await panel.waitFor({ state: 'detached' });
}

export async function checkLocalSetup(page, device) {
  const label = device.locator('label[for="remember-me"]');
  const remember = device.locator('#remember-me');
  const submit = device.locator('#connect-btn [data-i18n]');
  // In Add Server -> Local Devices, parent #server-name/#server-tags sit above Network Connection
  // and the duplicate iframe inputs stay hidden.
  assert.equal(await page.locator('#server-name').isVisible(), true);
  assert.equal(await page.locator('#server-tags').isVisible(), true);
  assert.equal(await device.locator('html[data-ui-style="liquid"] .app-background').isVisible(), false);
  assert.equal(await device.locator('#auth-section main > .cyber-box').evaluate(el =>
    getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
  assert.equal(await device.locator('#device-remember-name').isVisible(), false);
  for (const mode of ['password', 'key', 'none']) {
    await device.click('#auth-tab-' + mode);
    assert.equal(await remember.isChecked(), false);
    assert.equal(await submit.getAttribute('data-i18n'), 'auth.execute');
    await label.click();
    assert.equal(await remember.isChecked(), true);
    assert.equal(await submit.getAttribute('data-i18n'), 'local.saveAndConnect');
    assert.equal(await label.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
  await remember.uncheck();
  assert.equal(await submit.getAttribute('data-i18n'), 'auth.execute');

  // First use is inline. Only the separate top-level confirmation can grant trust.
  const guide = page.locator('.local-trust-guide');
  const link = page.locator('.local-site-trust');
  assert.equal(await guide.locator('.local-site-trust').innerText(), 'Trust this site');
  assert.equal(await guide.getByRole('button', { name: 'Not now' }).isVisible(), true);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  const pending = page.context().waitForEvent('page');
  await link.click();
  const local = await pending;
  const confirm = local.locator('#trust-site-confirm');
  await confirm.waitFor();
  assert.equal(local.url(), 'http://127.0.0.1:37629/site-trust');
  assert.equal(await local.locator('code').innerText(), sites[0]);
  assert.equal(await local.evaluate(() => window === window.top && window.opener === null), true);
  const closed = local.waitForEvent('close');
  await confirm.click();
  await closed;
  await page.bringToFront();
  await page.locator('.local-site-trust[href$="#manage.en-US"]').waitFor();
  const management = await link.getAttribute('href');
  assert.equal(await guide.count(), 0);
  await openEmbedded(page);
  assert.equal(await guide.count(), 0);
  assert.equal(await link.innerText(), 'Manage trusted sites');

  // The second deployment needs an upgrade. After the instructed refresh, use
  // the real companion but do not opt into cards or open a modal on the list.
  await page.goto(`${sites[1]}/`);
  await page.route('http://127.0.0.1:37629/', route => route.fulfill({ status: 204, headers: {
    'Access-Control-Allow-Origin': sites[1], 'Access-Control-Expose-Headers': 'X-CloudSSH-Local',
    'X-CloudSSH-Local': 'standalone',
  } }), { times: 1 });
  await page.click('#add-server-btn');
  await page.click('#modal-transport-tab-local');
  await page.locator('#server-local-content .local-install').waitFor();
  assert.equal(await guide.count(), 0);
  await page.reload();
  await guide.waitFor();
  assert.equal(await page.locator('#show-local-devices').isChecked(), false);
  assert.equal(await page.locator('dialog[open], .local-device-frame').count(), 0);
  await guide.getByRole('button', { name: 'Not now' }).click();
  assert.equal(await guide.count(), 0);
  await openEmbedded(page, 1);
  assert.equal(await guide.count(), 0);
  assert.equal(await link.innerText(), 'Trust this site');
  await page.goto(management);
  await page.locator('.local-site-revoke').waitFor();
  assert.deepEqual(await page.locator('code').allTextContents(), [sites[0]]);
  await page.locator('.local-site-revoke').click();
  await page.locator('.local-site-revoke').waitFor({ state: 'detached' });
  await page.reload();
  await page.getByText('No sites are trusted on this device.', { exact: true }).waitFor();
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
  // The CI cloud build contains run-specific download links; they must not change the offline ID.
  await page.locator('#server-local-content [data-i18n="local.ready"]').waitFor();
  assert.equal(await page.locator('#server-local-content .local-update-button').isVisible(), false);
  assert.equal(await device.locator('label[for="remember-me"]').innerText(), 'Save device');
  assert.equal(await device.locator('#auth-section').evaluate(el => getComputedStyle(el).animationName), 'none');
  assert.equal(await device.inputValue('#host'), '');
  assert.equal(await device.inputValue('#username'), '');
  assert.equal(await device.locator('dialog[open]').count(), 0);
  return device;
}
