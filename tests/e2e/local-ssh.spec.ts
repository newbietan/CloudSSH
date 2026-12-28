import { generateKeyPairSync } from 'node:crypto';
import { expect, type Page, test } from './fixtures';

const local = 'http://127.0.0.1:37629/';
const releases = 'https://github.com/newbietan/CloudSSH/releases';
const releasePage = `${releases}/tag/cloudssh-local`;
const releaseZip = (target: string) =>
  `${releases}/download/cloudssh-local/cloudssh-local-${target}.zip`;

async function openAddServer(page: Page): Promise<void> {
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.goto('/');
  await page.click('#add-server-btn');
}

test('compact anonymous connections use tab labels and support metadata and sorting in user space', async ({ page }) => {
  const probes: string[] = [];
  const logins: Record<string, unknown>[] = [];
  const cloudServers = [
    {
      id: 101, user_id: 1, name: 'Alpha Cloud', host: 'alpha.example', port: 22, username: 'ops',
      auth_method: 'password', region: null, inferred_hint: 'apac', tags: ['cloud'],
      last_connected_at: 1000, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
    },
  ];
  await page.route(local, route => { probes.push(route.request().method()); return route.abort(); });
  await page.route('**/api/known-hosts?**', route => route.fulfill({ status: 401, json: {} }));
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const config = JSON.parse(data);
      if (config.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: config.id }));
      if (!config.host) return;
      logins.push({ ...config, region: new URL(socket.url()).searchParams.get('region') });
      socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
    });
  });
  await page.goto('/?lang=zh-CN');
  // Anonymous sessions always use username@host, without saving unless requested.
  await expect(page.locator('#device-remember-name, #device-remember-tags, #local-anonymous-btn')).toHaveCount(0);
  await expect(page.locator('label[for="remember-me"]')).toContainText('保存设备');
  await page.fill('#host', 'temp.example');
  await page.fill('#username', 'alice');
  await page.fill('#password', 'temp-secret');
  await expect(page.locator('#remember-me')).not.toBeChecked();
  await expect(page.locator('#connect-btn [data-i18n]')).toHaveText('建立连接');
  await page.click('#connect-btn');
  await expect(page.locator('#tab-bar .tab-label')).toHaveText('alice@temp.example');
  await expect.poll(() => logins.length).toBe(1);
  await page.reload();
  await expect(page.locator('#recent-connections-section')).toBeHidden();

  await page.fill('#host', 'saved.example');
  await page.fill('#username', 'guest');
  await page.fill('#password', 'browser-test-password');
  await page.fill('#port', '2201');
  await page.selectOption('#anon-region', 'apac');
  await page.click('#auth-tab-key');
  await page.click('#auth-tab-password');
  await page.fill('#password', 'browser-test-password');
  await page.check('#remember-me');
  await expect(page.locator('#connect-btn [data-i18n]')).toHaveText('保存并连接');
  await expect(page.locator('#local-remember-hint')).toBeVisible();
  await expect(page.locator('#connection-form .device-fields')).toHaveCount(0);
  await page.uncheck('#remember-me');
  await expect(page.locator('#connect-btn [data-i18n]')).toHaveText('建立连接');
  await page.check('#remember-me');
  await page.click('#connect-btn');
  await expect.poll(() => logins.length).toBe(2);
  await expect(page.locator('#tab-bar .tab-label')).toHaveText('guest@saved.example');
  const recent = page.locator('#recent-connections-list');
  await expect(recent.locator('.recent-connection-label')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('#password')).toHaveValue('');
  await expect(page.locator('#recent-connections-section')).toBeVisible();
  await expect(recent.locator('.recent-connection-label')).toHaveText('guest@saved.example:2201');
  await expect(recent).toContainText('PWD');
  await expect(page.locator('#auth-section .device-card, #local-saved')).toHaveCount(0);
  await expect(recent).not.toContainText('browser-test-password');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('browser-test-password');

  const editDialog = page.locator('#device-edit-dialog[open]');

  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: cloudServers }));
  await page.goto('/?lang=zh-CN');
  const toggle = page.locator('#show-local-devices');
  const list = page.locator('#server-grid .device-card');
  const sort = page.locator('#server-sort');
  await expect(page.locator('#browser-devices')).toHaveCount(0);
  await expect(sort.locator('option')).toHaveCount(5);
  expect(await sort.locator('option').evaluateAll(els => els.map(el => (el as HTMLOptionElement).value))).toEqual([
    'recent', 'updated', 'created', 'expiry', 'name',
  ]);
  await expect(toggle).not.toBeChecked();
  await expect(list).toHaveCount(0);
  expect(probes).toEqual([]);
  const install = page.locator('dialog.local-install-dialog');
  await toggle.check();
  await expect(install).toHaveAccessibleName('安装本地组件');
  await install.locator('.app-modal__close').click();
  await expect(list.locator('.server-card-title')).toHaveText('guest@saved.example');
  await list.locator('.local-saved-edit').click();
  await expect(editDialog.locator('button[type="submit"]')).toBeDisabled();
  await page.fill('#device-edit-name', 'Zeta Bastion');
  await page.fill('#device-edit-tags', 'prod, ops');
  await expect(editDialog.locator('button[type="submit"]')).toBeEnabled();
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toHaveCount(0);
  await expect(list.locator('.server-card-title')).toHaveText('Zeta Bastion');
  await expect(list.locator('.device-badge')).toHaveText('本地设备');
  await expect(list.locator('.device-tags')).toContainText('#ops');
  await expect(list.locator('[id^="share-"], [id^="clone-"], [id^="edit-"]')).toHaveCount(0);
  await expect(page.locator('#server-local-cards')).toBeHidden();
  expect(probes).toEqual(['HEAD']);

  // Time and alphabetical sorts work across cloud and browser cards.
  await sort.selectOption('recent');
  await expect(page.locator('#server-grid .server-card .server-card-title').first()).toHaveText('Zeta Bastion');
  await sort.selectOption('name');
  await expect(page.locator('#server-grid .server-card .server-card-title').first()).toHaveText('Alpha Cloud');
  await sort.selectOption('created');
  await expect(page.locator('#server-grid .server-card .server-card-title').first()).toHaveText('Zeta Bastion');

  // Search and tag filter include browser device name, host, and tags.
  await page.selectOption('#server-tag-filter', 'ops');
  await expect(list).toHaveCount(1);
  await expect(page.locator('#card-101')).toHaveCount(0);
  await page.selectOption('#server-tag-filter', '');
  await page.fill('#server-search', 'other');
  await expect(list).toHaveCount(0);
  await page.fill('#server-search', 'Zeta');
  await expect(list).toHaveCount(1);
  await page.fill('#server-search', '');

  // Edit from user space, then connect across accounts with the unchanged encrypted credential.
  await list.locator('.local-saved-edit').click();
  await expect(editDialog.locator('.server-modal-header .app-modal__title')).toHaveText('编辑本地设备');
  await expect(editDialog.locator('.server-identity-fields input')).toHaveCount(2);
  await expect(editDialog.locator('.server-settings-columns > .server-settings-section')).toHaveCount(2);
  await expect(editDialog.locator('.server-choice-tabs .auth-tab')).toHaveCount(3);
  await expect(editDialog.locator('select, #device-edit-region')).toHaveCount(0);
  await expect(editDialog).not.toContainText(/网络连接|凭据库|凭证库|连接区域|跳板服务器|到期提醒/);
  await expect(editDialog.getByRole('button', { name: '保存设备', exact: true })).toBeDisabled();
  await page.fill('#device-edit-name', 'Renamed Jump');
  await page.click('#device-edit-dialog button[type="submit"]');
  await expect(list.locator('.server-card-title')).toHaveText('Renamed Jump');

  await toggle.uncheck();
  await expect(list).toHaveCount(0);
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 2, github_id: 2, username: 'second', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.reload();
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(probes).toEqual(['HEAD']);
  await toggle.check();
  await install.locator('.app-modal__close').click();
  await list.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(3);
  expect(logins[2]).toMatchObject({
    host: 'saved.example', port: 2201, username: 'guest', password: 'browser-test-password', region: 'apac',
  });
  await expect(page.locator('#tab-bar .tab-label')).toHaveText('Renamed Jump');
  await expect(page.locator('#terminal-section [data-mcp-open]:not(.hidden)')).toHaveCount(0);

  // Restoring the preference reloads the cards, never the SSH connection.
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(list.locator('.server-card-title')).toHaveText('Renamed Jump');
  await expect(page.getByRole('button', { name: '安装本地组件' })).toBeVisible();
  await expect(install).toHaveCount(0);
  expect(probes).toEqual(['HEAD', 'HEAD', 'HEAD']);
  expect(logins).toHaveLength(3);

  // The signed-in preference must not probe loopback when returning to the anonymous form.
  await page.route('**/api/auth/me', route => route.fulfill({ status: 401, json: {} }));
  await page.reload();
  await expect(recent.locator('.recent-connection-label')).toHaveText('guest@saved.example:2201');
  await expect(recent).not.toContainText('Renamed Jump');
  await recent.locator('.local-saved-edit').click();
  await expect(editDialog.locator('#device-edit-name, #device-edit-tags')).toHaveCount(0);
  await page.selectOption('#device-edit-region', 'eeur');
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toHaveCount(0);
  await recent.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(4);
  expect(logins[3]).toMatchObject({ password: 'browser-test-password', region: 'eeur' });
  await expect(page.locator('#tab-bar .tab-label')).toHaveText('guest@saved.example');
  expect(probes).toEqual(['HEAD', 'HEAD', 'HEAD']);

  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 2, github_id: 2, username: 'second', avatar_url: '' },
  }));
  await page.reload();
  await expect(list.locator('.server-card-title')).toHaveText('Renamed Jump');
  await expect(list.locator('.device-tags')).toContainText('#ops');

  // Cancel delete preserves the card; confirm deletes it permanently.
  await list.locator('.local-saved-remove').click();
  await expect(page.locator('dialog[open]')).toContainText('Renamed Jump');
  await page.click('dialog[open] .app-dialog__button--cancel');
  await expect(list).toHaveCount(1);
  await list.locator('.local-saved-remove').click();
  await page.click('dialog[open] .app-dialog__button--confirm');
  await expect(list).toHaveCount(0);
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(page.locator('#empty-state')).toBeVisible();
  await expect(list).toHaveCount(0);
});

test('invalid or blocked local device preferences stay opt-in and do not break the switch', async ({ page }) => {
  const probes: string[] = [];
  await page.route(local, route => { probes.push(route.request().method()); return route.abort(); });
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.addInitScript(() => {
    const key = 'cloudssh_show_local_devices';
    localStorage.setItem(key, 'invalid');
    if (!location.search.includes('blocked')) return;
    const { getItem, setItem } = Storage.prototype;
    Storage.prototype.getItem = function (name) {
      if (name === key) throw new DOMException('Blocked', 'SecurityError');
      return getItem.call(this, name);
    };
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException('Blocked', 'QuotaExceededError');
      setItem.call(this, name, value);
    };
  });
  const toggle = page.locator('#show-local-devices');
  for (const url of ['/', '/?blocked']) {
    await page.goto(url);
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    expect(probes).toEqual([]);
  }
  await toggle.check();
  await expect(page.locator('dialog[open] .local-install a').first()).toHaveAttribute('href', /\/releases\/download\/cloudssh-local\//);
  await page.keyboard.press('Escape');
  expect(probes).toEqual(['HEAD']);
  await toggle.uncheck();
  await expect(page.locator('#server-local-cards')).toBeHidden();
});

test('legacy remembered anonymous credentials migrate cleanly while unsaved history is dropped', async ({ page }) => {
  const logins: Record<string, unknown>[] = [];
  await page.route('**/api/known-hosts?**', route => route.fulfill({ status: 401, json: {} }));
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const config = JSON.parse(data);
      if (!config.host) return;
      logins.push({ ...config, region: new URL(socket.url()).searchParams.get('region') });
      socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
    });
  });
  await page.goto('/?lang=zh-CN');
  await page.evaluate(async () => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const raw = new TextEncoder().encode(window.location.origin + ':cloudssh');
    const baseKey = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']
    );
    const payload = JSON.stringify({
      host: 'legacy.example', port: '2222', username: 'migrated', password: 'legacy-secret', authMethod: 'password',
    });
    const enc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(payload)));
    const combined = new Uint8Array(salt.length + iv.length + enc.length);
    combined.set(salt, 0); combined.set(iv, 16); combined.set(enc, 28);
    let bin = '';
    for (let i = 0; i < combined.length; i++) bin += String.fromCharCode(combined[i]);
    localStorage.setItem('cloudssh_recent_connections', JSON.stringify([
      { host: 'legacy.example', port: 2222, username: 'migrated', authMethod: 'password', encryptedCred: btoa(bin) },
      { host: 'unsaved.example', port: 22, username: 'ignored', authMethod: 'password' },
    ]));
  });
  await page.reload();
  const recent = page.locator('#recent-connections-list');
  await expect(recent.locator('.recent-connection-label')).toHaveCount(1);
  await expect(recent).toContainText('migrated@legacy.example:2222');
  await expect(recent).not.toContainText('unsaved.example');
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_recent_connections'))).toBeNull();
  await recent.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(1);
  expect(logins[0]).toMatchObject({ host: 'legacy.example', port: 2222, username: 'migrated', password: 'legacy-secret' });
  await page.reload();
  await recent.locator('.delete-history-btn').click();
  await page.click('dialog[open] .app-dialog__button--confirm');
  await expect(page.locator('#recent-connections-section')).toBeHidden();
  await expect(recent.locator('.recent-connection-label')).toHaveCount(0);
});

test('LAN /devices iframe promotes dialogs and active sessions to viewport overlays in user space', async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.route(local, route => {
    if (route.request().method() === 'HEAD') {
      return route.fulfill({ status: 204, headers: {
        'Access-Control-Allow-Origin': new URL(page.url()).origin,
        'Access-Control-Expose-Headers': 'X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features',
        'X-CloudSSH-Credentials': 'browser-key', 'X-CloudSSH-Features': 'early-pong device-cards device-edit unified-tabs',
        'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Session': 'single-use', 'X-CloudSSH-Vault': 'v1',
      } });
    }
    return route.fallback();
  });
  await page.route(local + 'devices', route => route.fulfill({ contentType: 'text/html', body: `<script>
    onmessage = ({ data }) => {
      if (data?.type === 'cloudssh-local-display') {
        document.body.id = 'synced';
        document.body.dataset.count = String(Number(document.body.dataset.count || 0) + 1);
        document.body.dataset.columns = String(data.columns);
        parent.postMessage({ type: 'cloudssh-local-layout', terminal: false, dialog: false, height: 220, span: 1 },
          new URL(document.referrer).origin);
      }
    };
  </script><body></body>` }));
  await page.goto('/?lang=zh-CN');
  await page.check('#show-local-devices');
  const host = page.locator('#server-local-cards');
  const frame = page.frameLocator('#server-local-cards iframe');
  await frame.locator('body#synced').waitFor({ state: 'attached' });
  await page.reload();
  await expect(page.locator('#show-local-devices')).toBeChecked();
  await frame.locator('body#synced').waitFor({ state: 'attached' });
  await expect(host).not.toHaveClass(/local-device-(dialog|session)/);
  await expect(page.locator('#server-local-cards iframe')).toHaveCSS('min-height', '220px');
  const size = page.viewportSize()!;
  await page.evaluate(() => {
    for (let i = 0; i < 10; ++i) window.dispatchEvent(new Event('resize'));
  });
  await page.setViewportSize({ ...size, width: 920 });
  await expect(frame.locator('body')).toHaveAttribute('data-columns', '2');
  await expect(frame.locator('body')).toHaveAttribute('data-count', '2');
  await page.setViewportSize(size);
  const optionalUpdate = page.locator('.server-filters .local-update-button');
  await expect(optionalUpdate).toHaveText('有新版本可用');
  await optionalUpdate.click();
  const upgrade = page.locator('dialog.local-update-dialog');
  await expect(upgrade).toContainText('当前组件仍可正常使用，但建议升级，运行下方命令后刷新页面。');
  await expect(upgrade.locator('select option')).toHaveCount(6);
  await upgrade.locator('select').selectOption('windows-arm64');
  await expect(upgrade.locator('a').first()).toHaveAttribute('href', releaseZip('windows-arm64'));
  await expect(upgrade.locator('code')).toHaveText('.\\cloudssh-local.exe install');
  await page.keyboard.press('Escape');
  await expect(upgrade).toHaveCount(0);
  await expect(frame.locator('body#synced')).toHaveCount(1);
  await frame.locator('body').evaluate(() => {
    parent.postMessage({ type: 'cloudssh-local-layout', terminal: false, dialog: true, height: 430, span: 1 },
      new URL(document.referrer).origin);
  });
  await expect(host).toHaveClass(/local-device-dialog/);
  await expect(host).not.toHaveClass(/local-device-session/);
  await frame.locator('body').evaluate(() => {
    parent.postMessage({ type: 'cloudssh-local-layout', terminal: true, dialog: false, height: 600, span: 1 },
      new URL(document.referrer).origin);
  });
  await expect(host).toHaveClass(/local-device-session/);
  await expect(host).not.toHaveClass(/local-device-dialog/);
  await frame.locator('body').evaluate(() => {
    parent.postMessage({ type: 'cloudssh-local-layout', terminal: false, dialog: false, height: 220, span: 1 },
      new URL(document.referrer).origin);
  });
  await expect(host).not.toHaveClass(/local-device-(dialog|session)/);
  await page.uncheck('#show-local-devices');
  await expect(optionalUpdate).toHaveCount(0);
});

test('all server card types in a row share identical card and action-button heights', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop multi-column row alignment check');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route('**/api/known-hosts?**', route => route.fulfill({ status: 401, json: {} }));
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const config = JSON.parse(data);
      if (config.host) socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
    });
  });
  // Save one browser device so SSH + RDP + browser device render side-by-side in one row.
  await page.goto('/?lang=zh-CN');
  await page.fill('#host', 'saved.example');
  await page.fill('#username', 'guest');
  await page.fill('#password', 'secret');
  await page.check('#remember-me');
  await page.click('#connect-btn');
  await expect(page.locator('#recent-connections-list .recent-connection-label')).toHaveCount(1);

  await page.route('**/api/config', route => route.fulfill({ json: {
    authMode: 'github', githubAuthEnabled: true, githubAuthRequired: true, turnstileEnabled: false, rdpEnabled: true,
  } }));
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [{
    id: 1, user_id: 1, name: 'LXC-HK', host: '151.242.1.1', port: 45407, username: 'root',
    auth_method: 'password', region: null, inferred_hint: 'apac', tags: ['测试'],
    expiry: { expires_at: '2027-01-16', auto_renew: true, renew_cycle: 'monthly' },
    last_connected_at: Date.now() - 3600_000, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
  }] }));
  await page.route('**/api/rdp/profiles', route => route.fulfill({ json: { profiles: [{
    id: '12345678-1234-1234-1234-123456789abc', revision: 1, name: '测试服务器', host: '59.110.1.1',
    port: 3389, username: 'Administrator', route: 'direct', tags: ['测试'],
    hasLogin: true, hasAccessToken: false, fingerprint: null, last_connected_at: Date.now() - 7200_000,
  }] } }));
  await page.route(local, route => route.abort());
  await page.goto('/?lang=zh-CN');
  await page.check('#show-local-devices');
  const cards = page.locator('#server-grid .server-card');
  await expect(cards).toHaveCount(3);
  const metrics = await cards.evaluateAll(async els => {
    await document.fonts.ready;
    await Promise.all(els.flatMap(el => el.getAnimations().map(a => a.finished.catch(() => {}))));
    return els.map(el => {
      const r = el.getBoundingClientRect();
      const btn = el.querySelector('.server-connect-button')!.getBoundingClientRect();
      return { height: Math.round(r.height), bottom: Math.round(r.bottom), btnHeight: Math.round(btn.height) };
    });
  });
  expect(new Set(metrics.map(m => m.height)).size).toBe(1);
  expect(new Set(metrics.map(m => m.bottom)).size).toBe(1);
  expect(new Set(metrics.map(m => m.btnHeight)).size).toBe(1);
});

test('local switch keeps its geometry until the frame is ready', async ({ page }) => {
  let allowProbe!: () => void;
  const pending = new Promise<void>(resolve => { allowProbe = resolve; });
  await page.route(local, async route => {
    if (route.request().method() === 'HEAD') {
      await pending;
      return route.fulfill({ status: 204, headers: {
        'Access-Control-Allow-Origin': new URL(page.url()).origin,
        'Access-Control-Expose-Headers': 'X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features',
        'X-CloudSSH-Credentials': 'browser-key', 'X-CloudSSH-Features': 'early-pong device-cards device-edit unified-tabs',
        'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Session': 'single-use', 'X-CloudSSH-Vault': 'v1',
      } });
    }
    return route.fulfill({ contentType: 'text/html', body: `<script>
      onmessage = ({ data }) => {
        if (data?.type === 'cloudssh-local-display') {
          document.body.id = 'synced';
          document.body.dataset.hideSaved = String(data.hideSaved);
          document.body.dataset.hideDetails = String(data.hideDetails);
          document.body.dataset.unifiedTabs = String(data.unifiedTabs);
        }
      };
    </script><body></body>` });
  });
  await openAddServer(page);
  await page.click('#modal-transport-tab-tunnel');
  const measure = () => page.evaluate(() => {
    const panel = document.querySelector('.server-modal-panel')!.getBoundingClientRect();
    const tab = document.querySelector('#modal-transport-tab-local')!.getBoundingClientRect();
    const name = document.querySelector('#server-name')!.getBoundingClientRect();
    const fields = document.querySelector('.server-modal-fields')!.getBoundingClientRect();
    return {
      height: Math.round(panel.height), y: Math.round(tab.y),
      nameAboveTab: name.bottom < tab.top, clipped: tab.bottom > fields.bottom,
    };
  });
  const before = await measure();
  expect(before.nameAboveTab).toBe(true);
  await page.click('#modal-transport-tab-local');
  const during = await measure();
  allowProbe();
  expect(during).toEqual(before);
  const frame = page.frameLocator('.local-device-frame');
  await frame.locator('body#synced').waitFor({ state: 'attached' });
  await expect(frame.locator('body')).toHaveAttribute('data-hide-saved', 'true');
  await expect(frame.locator('body')).toHaveAttribute('data-hide-details', 'true');
  await expect(frame.locator('body')).toHaveAttribute('data-unified-tabs', 'true');
  await expect(page.locator('#server-name')).toBeVisible();
  await expect(page.locator('#server-tags')).toBeVisible();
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
  const optional = page.locator('#server-local-content .local-update-button');
  await expect(optional).toBeVisible();
  await page.fill('#server-name', 'Keep this draft');
  await frame.locator('body').evaluate(node => { node.dataset.untouched = 'yes'; });
  await optional.click();
  await expect(page.locator('dialog.local-update-dialog')).toBeVisible();
  await page.locator('dialog.local-update-dialog .app-modal__close').click();
  await expect(frame.locator('body')).toHaveAttribute('data-untouched', 'yes');
  await expect(page.locator('#server-name')).toHaveValue('Keep this draft');
  await frame.locator('body').evaluate(() => {
    parent.postMessage({ type: 'cloudssh-local-layout', terminal: true, height: 600 },
      new URL(document.referrer).origin);
  });
  await expect(page.locator('#server-modal .server-modal-header')).toBeHidden();
  await frame.locator('body').evaluate(() => {
    parent.postMessage({ type: 'cloudssh-local-layout', terminal: false, height: 280 },
      new URL(document.referrer).origin);
  });
  await expect(page.locator('#server-modal .server-modal-header')).toBeVisible();
  await page.click('#modal-transport-tab-direct');
  await expect(element).toHaveCount(0);
  await expect(page.locator('#server-host')).toBeEnabled();
});

test('background local handoff and remote exit cannot overwrite a cloud editor', async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [{
    id: 1, name: 'Cloud', host: 'example.test', port: 22, username: 'ops', auth_method: 'password',
  }] }));
  await page.route(local, route => route.request().method() === 'HEAD' ? route.fulfill({ status: 204, headers: {
    'Access-Control-Allow-Origin': new URL(page.url()).origin,
    'Access-Control-Expose-Headers': 'X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features',
    'X-CloudSSH-Credentials': 'browser-key', 'X-CloudSSH-Features': 'early-pong device-cards device-edit unified-tabs',
    'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Session': 'single-use', 'X-CloudSSH-Vault': 'v1',
  } }) : route.fulfill({ contentType: 'text/html', body: `<body><script>
    const origin = new URL(document.referrer).origin;
    onmessage = ({data}) => {
      if (data?.type === 'cloudssh-local-display') {
        parent.postMessage({type:'cloudssh-local-layout', terminal:false, height:300}, origin);
      }
    };
    function start(fail) {
      const ch = new MessageChannel();
      window.localPort = ch.port1;
      parent.postMessage({ type:'cloudssh-local-session', sessionId:'bridge', label:'LAN',
        host:'192.168.1.2', port:22, username:'ops' }, origin, [ch.port2]);
      if (fail) {
        ch.port1.postMessage({ kind:'failed', reason:'component' });
        ch.port1.close();
      } else {
        ch.port1.postMessage({ kind:'data', channel:0, data:JSON.stringify({type:'status', event:'shell_ready'}) });
      }
    }
  </script><button onclick="start(true)">Fail</button><button onclick="start(false)">Start</button></body>` }));
  await page.goto('/?lang=zh-CN');
  const iframe = page.locator('#server-local-content iframe');
  for (const action of ['Fail', 'Start']) {
    await page.click('#add-server-btn');
    await page.click('#modal-transport-tab-local');
    await iframe.contentFrame().getByText(action).click();
    if (action === 'Fail') {
      await expect(iframe).toHaveCount(0);
      await expect(page.locator('.tab-dot-disconnected')).toHaveCount(1);
      await page.locator('#tab-bar .tab-close').click();
    }
  }
  await expect(page.locator('.tab-dot-connected')).toHaveCount(1);
  await page.click('#new-tab-btn');
  await page.click('#edit-1');
  await page.fill('#server-name', 'Pending changes');
  const body = iframe.contentFrame().locator('body');
  await body.evaluate(() => parent.postMessage({
    type: 'cloudssh-local-layout', terminal: false, dialog: true, height: 660,
  }, new URL(document.referrer).origin));
  await expect.poll(() => iframe.evaluate(el => el.style.height)).toBe('');
  await expect(page.locator('#modal-title')).toHaveText('编辑服务器');
  await expect(page.locator('#server-modal')).not.toHaveClass(/local-device-dialog/);
  await body.evaluate(() => {
    const port: MessagePort = (window as any).localPort;
    port.postMessage({ kind: 'close', channel: 0, code: 1000 });
    port.close();
  });
  await expect(iframe).toHaveCount(0);
  await expect(page.locator('#modal-title')).toHaveText('编辑服务器');
  await expect(page.locator('#server-name')).toHaveValue('Pending changes');
});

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
  for (const target of ['windows-arm64', 'windows-amd64', 'linux-amd64', 'linux-arm64', 'darwin-arm64', 'darwin-amd64']) {
    await setup.locator('select').selectOption(target);
    const download = setup.locator('.local-install a').first();
    await expect(download).toContainText('cloudssh-local-' + target);
    await expect(download).toHaveAttribute('href', releaseZip(target));
    await expect(download).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(setup.locator('code')).toHaveText(target.startsWith('windows') ?
      '.\\cloudssh-local.exe install' : 'chmod +x ./cloudssh-local\n./cloudssh-local install');
  }
  await expect(setup.locator('a').nth(1)).toHaveAttribute('href', releasePage);
  if (!process.env.CLOUDSSH_LOCAL_ARTIFACTS || process.env.CLOUDSSH_LOCAL_PUBLISHED_BUILD) {
    await expect(setup.locator('a[href*="/actions/"]')).toHaveCount(0);
  }
  await expect(setup.locator('p, h3, .local-device-open, .local-site-trust')).toHaveCount(0);
  await page.click('#modal-transport-tab-direct');
  await expect(page.locator('#server-host')).toHaveValue('example.com');
  await expect(page.locator('#server-password')).toHaveValue('not-a-real-secret');
  await expect(page.locator('#server-submit-btn')).toBeVisible();
  await expect(setup.locator('iframe')).toHaveCount(0);
});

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
  await expect(page.locator('#server-local-content p, .local-device-open, .local-site-trust')).toHaveCount(0);
  await expect(page.locator('#server-local-content iframe')).toHaveCount(0);
  await page.click('#modal-close-btn');
  await page.click('#add-server-btn');
  await expect(page.locator('#modal-transport-tab-direct')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#server-name')).toBeFocused();
});

test('full device editing supports endpoint, credentials, auth switches and collision confirmation', async ({ page }) => {
  const logins: Record<string, unknown>[] = [];
  await page.route('**/api/known-hosts?**', route => route.fulfill({ status: 401, json: {} }));
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const config = JSON.parse(data);
      if (config.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: config.id }));
      if (!config.host) return;
      logins.push({ ...config, region: new URL(socket.url()).searchParams.get('region') });
      socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
    });
  });

  await page.goto('/?lang=zh-CN');
  // Save Device A (password) and Device B (none).
  await page.fill('#host', 'alpha-edit.example');
  await page.fill('#port', '2201');
  await page.fill('#username', 'alice');
  await page.selectOption('#anon-region', 'apac');
  await page.fill('#password', 'pw-old');
  await page.check('#remember-me');
  await page.fill('#port', '80');
  await page.click('#connect-btn');
  await expect(page.locator('#port')).toBeFocused();
  await expect(page.locator('#password')).toHaveValue('pw-old');
  await page.fill('#port', '2201');
  await page.click('#connect-btn');
  const recent = page.locator('#recent-connections-list > div');
  await expect(recent).toHaveCount(1);

  await page.reload();
  await page.fill('#host', 'beta-edit.example');
  await page.fill('#port', '2202');
  await page.fill('#username', 'bob');
  await page.click('#auth-tab-none');
  await page.check('#remember-me');
  await page.click('#connect-btn');
  await expect(recent).toHaveCount(2);
  await page.reload();

  const alphaCard = recent.filter({ hasText: '@alpha-' });
  const editDialog = page.locator('#device-edit-dialog[open]');

  // 1. Endpoint & region change with blank password preserves and re-seals original password.
  await alphaCard.locator('.local-saved-edit').click();
  await expect(editDialog).toBeVisible();
  await expect(editDialog.locator('#device-edit-name, #device-edit-tags')).toHaveCount(0);
  await expect(page.locator('#device-edit-host')).toHaveValue('alpha-edit.example');
  await expect(page.locator('#device-edit-port')).toHaveValue('2201');
  await expect(page.locator('#device-edit-username')).toHaveValue('alice');
  await expect(page.locator('#device-edit-region')).toHaveValue('apac');
  await expect(page.locator('#device-edit-password')).toHaveValue('');
  await expect(page.locator('#device-edit-empty-password')).toBeVisible();
  await expect(editDialog.locator('button[type="submit"]')).toBeDisabled();
  await page.fill('#device-edit-host', 'alpha-moved.example');
  await page.fill('#device-edit-port', '80');
  await editDialog.locator('button[type="submit"]').click();
  await expect(page.locator('#device-edit-port')).toBeFocused();
  await page.fill('#device-edit-port', '2222');
  await page.fill('#device-edit-username', 'alice2');
  await page.selectOption('#device-edit-region', 'eeur');
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toHaveCount(0);
  await alphaCard.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(3);
  expect(logins[2]).toMatchObject({
    host: 'alpha-moved.example', port: 2222, username: 'alice2', authMethod: 'password', password: 'pw-old', region: 'eeur',
  });

  // 2. Replace password with a new password.
  await page.reload();
  await alphaCard.locator('.local-saved-edit').click();
  await page.fill('#device-edit-password', 'pw-new');
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toHaveCount(0);
  await alphaCard.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(4);
  expect(logins[3]).toMatchObject({
    host: 'alpha-moved.example', port: 2222, username: 'alice2', authMethod: 'password', password: 'pw-new',
  });

  // 3. Explicit empty password disables password input and sends ''.
  await page.reload();
  await alphaCard.locator('.local-saved-edit').click();
  await page.check('#device-edit-empty-password');
  await expect(page.locator('#device-edit-password')).toBeDisabled();
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toHaveCount(0);
  await alphaCard.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(5);
  expect(logins[4]).toMatchObject({
    host: 'alpha-moved.example', port: 2222, username: 'alice2', authMethod: 'password', password: '',
  });

  // 4. Switch password -> publickey: hides empty-password checkbox, requires key, then saves key.
  await page.reload();
  await alphaCard.locator('.local-saved-edit').click();
  await page.click('#device-edit-auth-publickey');
  await expect(page.locator('#device-edit-empty-password')).toBeHidden();
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toBeVisible();
  const dummyKey = generateKeyPairSync('ed25519').privateKey
    .export({ type: 'pkcs8', format: 'pem' }).toString().trim();
  await page.fill('#device-edit-key', dummyKey);
  await editDialog.locator('button[type="submit"]').click();
  await expect(editDialog).toHaveCount(0);
  await alphaCard.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(6);
  expect(logins[5]).toMatchObject({
    host: 'alpha-moved.example', port: 2222, username: 'alice2', authMethod: 'publickey', privateKey: dummyKey,
  });

  // 5. Switch to none and collide with Device B -> cancel keeps both, confirm replaces.
  await page.reload();
  await alphaCard.locator('.local-saved-edit').click();
  await page.click('#device-edit-auth-none');
  await expect(page.locator('#device-edit-empty-password')).toBeHidden();
  await page.fill('#device-edit-host', 'beta-edit.example');
  await page.fill('#device-edit-port', '2202');
  await page.fill('#device-edit-username', 'bob');
  await editDialog.locator('button[type="submit"]').click();
  const confirmDialog = page.locator('dialog.app-dialog[open]');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.locator('.app-dialog__button--cancel').click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(editDialog).toBeVisible();
  await expect(recent).toHaveCount(2);
  await editDialog.locator('button[type="submit"]').click();
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.locator('.app-dialog__button--confirm').click();
  await expect(editDialog).toHaveCount(0);
  await expect(recent).toHaveCount(1);
  await expect(recent.locator('.recent-connection-label')).toHaveText('bob@beta-edit.example:2202');
  await recent.locator('.local-saved-connect').click();
  await expect.poll(() => logins.length).toBe(7);
  expect(logins[6]).toMatchObject({
    host: 'beta-edit.example', port: 2202, username: 'bob', authMethod: 'none',
  });
});

test('unified tab bar hosts cloud and local devices together and runs cloud AI Agent on local tabs', async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [{
    id: 101, user_id: 1, name: 'Cloud Prod', host: 'prod.example', port: 22, username: 'ops',
    auth_method: 'password', region: null, inferred_hint: 'apac', tags: [],
    last_connected_at: 1000, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
  }] }));
  await page.route('**/api/servers/101/connect', route => route.fulfill({
    json: { wsUrl: new URL('/api/ssh?token=t101', page.url()).toString().replace(/^http/, 'ws') },
  }));
  await page.route('**/api/known-hosts?**', route => route.fulfill({ status: 404, json: {} }));
  await page.routeWebSocket('**/api/ssh*', socket => {
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: msg.id, colo: 'HKG' }));
    });
    socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
  });

  const agentMessages: any[] = [];
  let agentWsClosed = false;
  let closeAgent!: (code: number) => Promise<void>;
  await page.routeWebSocket('**/api/agent/local*', socket => {
    agentWsClosed = false;
    closeAgent = code => socket.close({ code });
    socket.onClose(() => { agentWsClosed = true; });
    socket.onMessage(data => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      agentMessages.push(msg);
      if (msg.type === 'agent_start') {
        socket.send(JSON.stringify({ type: 'agent_frame', subType: 'run_start', runId: 1 }));
        if (msg.message === 'ask for approval') {
          socket.send(JSON.stringify({ type: 'agent_frame', subType: 'confirm_required',
            confirmationId: 'AAAAAAAAAAAAAAAA', command: 'rm file', reason: 'delete' }));
          return;
        }
        socket.send(JSON.stringify({ type: 'agent_tool_exec', execId: 'exec-1', command: 'uname -a', timeout: 5000 }));
      } else if (msg.type === 'agent_tool_result' && msg.execId === 'exec-1') {
        socket.send(JSON.stringify({ type: 'agent_frame', subType: 'stream_chunk', content: `Kernel: ${msg.stdout.trim()}` }));
        socket.send(JSON.stringify({ type: 'agent_frame', subType: 'stream_end', content: `Kernel: ${msg.stdout.trim()}` }));
        socket.send(JSON.stringify({ type: 'agent_frame', subType: 'run_end', outcome: 'completed' }));
      }
    });
  });

  await page.route(local, route => {
    if (route.request().method() === 'HEAD') {
      return route.fulfill({ status: 204, headers: {
        'Access-Control-Allow-Origin': new URL(page.url()).origin,
        'Access-Control-Expose-Headers': 'X-CloudSSH-Local, X-CloudSSH-Session, X-CloudSSH-Vault, X-CloudSSH-Credentials, X-CloudSSH-Features',
        'X-CloudSSH-Credentials': 'browser-key', 'X-CloudSSH-Features': 'early-pong device-cards device-edit unified-tabs',
        'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Session': 'single-use', 'X-CloudSSH-Vault': 'v1',
      } });
    }
    return route.fallback();
  });
  await page.route(local + 'devices', route => route.fulfill({ contentType: 'text/html', body: `<script>
    window.__execs = [];
    window.__closed = false;
    onmessage = ({ data }) => {
      if (data?.type === 'cloudssh-local-display') {
        document.body.id = 'synced';
        parent.postMessage({ type: 'cloudssh-local-layout', terminal: false, dialog: false, height: 220, span: 1 },
          new URL(document.referrer).origin);
      }
    };
    function launch() {
      const ch = new MessageChannel();
      ch.port1.onmessage = ({ data }) => {
        if (data.kind === 'ready') {
          ch.port1.postMessage({ kind: 'data', channel: 0, data: JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }) });
          ch.port1.postMessage({ kind: 'data', channel: 0, data: 'lan-box$ ready\\r\\n' });
        } else if (data.kind === 'agent_exec') {
          window.__execs.push(data);
          ch.port1.postMessage({ kind: 'agent_exec_result', execId: data.execId, stdout: 'Linux lan-box 6.8\\n', stderr: '', exitCode: 0 });
        } else if (data.kind === 'close' && data.channel === 0) {
          window.__closed = true;
          parent.postMessage({ type: 'cloudssh-local-session-closed', sessionId: 'lan-1' }, new URL(document.referrer).origin);
        }
      };
      ch.port1.start();
      parent.postMessage({
        type: 'cloudssh-local-session', sessionId: 'lan-1', label: 'LAN Box',
        host: '192.168.1.50', port: 22, username: 'admin',
      }, new URL(document.referrer).origin, [ch.port2]);
    }
  </script><body><button id="mock-lan-connect" onclick="launch()">Connect LAN</button></body>` }));

  await page.goto('/?lang=zh-CN');
  // 1. Open Cloud Server tab first.
  await page.click('#card-101 .server-connect-button');
  await expect(page.locator('#tab-bar .tab-item')).toHaveCount(1);
  await expect(page.locator('#tab-bar .tab-item .tab-dot-connected')).toHaveCount(1);

  const terminalMcp = page.locator('#terminal-section [data-mcp-open]');
  const desktopMcp = page.locator('#terminal-section .desktop-terminal-action[data-mcp-open]');
  await expect(terminalMcp).toHaveCount(2);
  await expect(desktopMcp).toBeVisible();

  // 2. Click + to return to Server List, enable local devices, and launch a LAN tab.
  await page.click('#new-tab-btn');
  await page.check('#show-local-devices');
  const frame = page.frameLocator('#server-local-cards iframe');
  await frame.locator('body#synced').waitFor({ state: 'attached' });
  await frame.locator('#mock-lan-connect').click();

  // 3. Both Cloud and Local tabs coexist in the exact same #tab-bar and switch freely!
  const tabs = page.locator('#tab-bar .tab-item');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(0)).toContainText('Cloud Prod');
  await expect(tabs.nth(1)).toContainText('LAN Box');
  await expect(tabs.nth(1)).toHaveAttribute('data-local', 'true');
  await expect(tabs.nth(1).locator('.tab-dot-connected')).toHaveCount(1);
  expect(agentMessages).toEqual([]); // Lazy: no cloud AI connection before user opens & sends!

  // Both terminal entry points follow the active tab; account settings stay available.
  await expect(page.locator('#terminal-section [data-mcp-open]:not(.hidden)')).toHaveCount(0);
  await page.click('#new-tab-btn');
  await expect(page.locator('#user-space-header-actions [data-mcp-open]')).toBeVisible();
  await page.click('#back-to-terminal-btn');
  await expect(desktopMcp).toBeHidden();
  await tabs.nth(0).click();
  await expect(tabs.nth(0)).toHaveClass(/active/);
  await expect(desktopMcp).toBeVisible();
  await expect(page.locator('#terminal-section [data-mcp-open]:not(.hidden)')).toHaveCount(2);
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveClass(/active/);
  await expect(desktopMcp).toBeHidden();

  // 4. Local AI keeps the same chat surface without a notice or cloud memory.
  await page.click('#agent-toggle-btn');
  await expect(page.locator('#agent-local-notice')).toHaveCount(0);
  await expect(page.locator('#agent-memory-btn')).toBeHidden();
  await page.fill('#agent-input', 'check kernel');
  await page.click('#agent-send-btn');
  await expect(page.locator('#agent-messages')).toContainText('Kernel: Linux lan-box 6.8');
  expect(agentMessages[0]).toMatchObject({ type: 'agent_start', message: 'check kernel' });
  expect(agentMessages[0].terminalSnapshot).toContain('lan-box$ ready');
  expect(agentMessages[1]).toMatchObject({ type: 'agent_tool_result', execId: 'exec-1', exitCode: 0 });
  expect(await frame.locator('body').evaluate(() => (window as any).__execs[0]?.command)).toBe('uname -a');

  // A normal idle close has no error, but the next DO needs the previous context.
  await closeAgent(1000);
  await expect(page.locator('#agent-messages [data-restored-user="true"]')).toHaveCount(1);
  await expect(page.locator('#agent-messages')).not.toContainText('云端 AI 助手连接已断开');
  await page.fill('#agent-input', 'ask for approval');
  await page.click('#agent-send-btn');
  await expect(page.locator('.agent-confirm')).toBeVisible();
  expect(agentMessages[2].resumeContext).toContain('Linux lan-box 6.8');
  await closeAgent(1011);
  await expect(page.locator('.agent-confirm')).toHaveCount(0);
  await expect(page.locator('#agent-input')).toBeEnabled();
  await expect(page.locator('#agent-messages')).toContainText('云端 AI 助手连接已断开');
  await page.fill('#agent-input', 'try again');
  await page.click('#agent-send-btn');
  await expect.poll(() => agentMessages.length).toBe(5);
  expect(agentMessages[3]).toMatchObject({ type: 'agent_start', message: 'try again' });
  expect(agentMessages[3].resumeContext).toContain('ask for approval');

  // 5. Close Local tab -> closes /api/agent/local and local MessageChannel while Cloud tab stays active!
  await tabs.nth(1).locator('.tab-close').click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.nth(0)).toContainText('Cloud Prod');
  await expect(desktopMcp).toBeVisible();
  await expect.poll(() => agentWsClosed).toBe(true);
  await expect.poll(() => frame.locator('body').evaluate(() => (window as any).__closed)).toBe(true);
});

test('anonymous deployments never offer LAN setup or probe a remembered loopback preference', async ({ page }) => {
  const requests: string[] = [];
  await page.route(local + '**', route => { requests.push(route.request().url()); return route.abort(); });
  await page.addInitScript(() => localStorage.setItem('cloudssh_show_local_devices', 'true'));
  await page.goto('/?local=1');
  await page.fill('#host', '192.168.20.45');
  await page.fill('#username', 'local-test');
  await page.fill('#password', 'not-a-real-secret');
  await page.check('#remember-me');
  await expect(page.locator('#local-anonymous-btn, #device-remember-name, #device-remember-tags')).toHaveCount(0);
  await expect(page.locator('#auth-section .local-install, iframe[src^="http://127.0.0.1:37629"]')).toHaveCount(0);
  expect(requests).toEqual([]);
});
