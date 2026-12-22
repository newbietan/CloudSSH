import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures';

const fixture = (name: string) => readFileSync(join(__dirname, '../ssh/fixtures', name), 'utf8');
const passphrase = 'cloudssh-fixture-passphrase';

test('匿名连接在浏览器解锁 OpenSSH/PKCS8 私钥，取消不连且不记忆口令或解锁私钥', async ({ page }) => {
  await page.route('**/api/known-hosts?**', (route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 401, json: { error: 'unauthorized' } }) : route.fallback());
  const configs: Array<Record<string, unknown>> = [];
  await page.routeWebSocket('**/api/ssh*', (socket) => {
    socket.onMessage((data) => {
      if (typeof data !== 'string') return;
      const config = JSON.parse(data);
      if (!config.host) return;
      configs.push(config);
      socket.send(JSON.stringify({ type: 'status', event: 'shell_ready', message: '' }));
    });
  });
  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#auth-password-hint')).toHaveCount(0);
  await expect(page.locator('#copyright-year').locator('..')).toHaveText(`© ${new Date().getFullYear()} CLOUDSSH`);
  await page.locator('#host').fill('ssh.example.com');
  await page.locator('#username').fill('test-user');
  await page.locator('#auth-tab-key').click();
  await page.getByLabel('选择密钥文件').setInputFiles(join(__dirname, '../ssh/fixtures/id_ed25519_encrypted'));
  await expect(page.locator('#anon-key-picker [role=status]')).toHaveText('id_ed25519_encrypted');
  await expect(page.locator('#private-key')).toHaveValue(fixture('id_ed25519_encrypted'));

  // 取消解锁不建立连接，并清空密码框
  await page.locator('#connect-btn').click();
  const input = page.locator('#app-dialog-input');
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill('cancelled-secret');
  await page.locator('.app-dialog__button--cancel').click();
  await expect(input).toHaveValue('');
  await expect(page.locator('#connect-btn')).toBeEnabled();
  expect(configs).toHaveLength(0);

  // 正常解锁 OpenSSH 加密私钥并记住加密原文（不记口令）
  await page.locator('#remember-me').check();
  await page.locator('#connect-btn').click();
  await input.fill(passphrase);
  await input.press('Enter');
  await expect.poll(() => configs.length).toBe(1);
  expect(configs[0]).toMatchObject({ authMethod: 'publickey' });
  expect(JSON.stringify(configs)).not.toContain(passphrase);
  expect(configs[0]).not.toHaveProperty('passphrase');
  expect(configs[0].privateKey).not.toContain('ENCRYPTED PRIVATE KEY');
  await expect(input).toHaveValue('');
  await expect(page.locator('#recent-connections-list .local-saved-connect')).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem('cloudssh_recent_connections'))).toBeNull();

  // 刷新后复用已记住设备仍需重新输口令
  await page.reload();
  await page.click('.local-saved-connect');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(page.locator('#private-key')).toHaveValue('');
  await input.fill(passphrase);
  await input.press('Enter');
  await expect.poll(() => configs.length).toBe(2);
  expect(configs[1].privateKey).toBe(configs[0].privateKey);

  // PKCS8 AES-256 加密 PEM 同样在浏览器解锁且不泄露口令
  await page.reload();
  await page.locator('#host').fill('pkcs8.example.com');
  await page.locator('#username').fill('test-user');
  await page.locator('#auth-tab-key').click();
  await page.locator('#private-key').fill(fixture('id_rsa_pkcs8_aes256_encrypted.pem'));
  await page.locator('#connect-btn').click();
  await input.fill(passphrase);
  await input.press('Enter');
  await expect.poll(() => configs.length).toBe(3);
  expect(configs[2]).toMatchObject({ authMethod: 'publickey' });
  expect(configs[2].privateKey).not.toContain('ENCRYPTED PRIVATE KEY');
  expect(JSON.stringify(configs)).not.toContain(passphrase);
});

test('服务器编辑器自动聚焦不会抢走后续字段的输入焦点', async ({ page }) => {
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: {
    id: 1, github_id: 1, username: 'test-user', avatar_url: '',
  } }));
  await page.route('**/api/servers', (route) => route.request().method() === 'GET'
    ? route.fulfill({ json: [] }) : route.fallback());
  await page.goto('/?lang=en-US');
  await expect(page.locator('#add-server-btn')).toBeVisible();
  await page.clock.install();
  // Open and move focus in the same browser task, before any old 100ms timer can fire.
  await page.evaluate(() => {
    document.getElementById('add-server-btn')!.click();
    document.getElementById('server-username')!.focus();
  });
  await page.clock.runFor(150);
  await expect(page.locator('#server-username')).toBeFocused();
});

test('保存服务器私钥校验文件大小、迟到读取/解密防护与 KMS 解锁同意', async ({ page }) => {
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: {
    id: 1, github_id: 1, username: 'test-user', avatar_url: '',
  } }));
  const saves: Array<Record<string, unknown>> = [];
  await page.route('**/api/servers', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [] });
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    saves.push(body);
    return route.fulfill({ status: 201, json: { ...body, id: 1, inferred_hint: 'apac' } });
  });
  await page.goto('/?lang=en-US');
  await page.locator('#add-server-btn').click();
  await expect(page.locator('#server-password-hint')).toBeHidden();
  await expect(page.locator('#user-copyright-year').locator('..')).toHaveText(`© ${new Date().getFullYear()} CLOUDSSH`);
  await page.locator('#modal-auth-tab-key').click();
  const key = page.locator('#server-private-key'), file = page.locator('#server-private-key-file');

  // 文件过大与弹窗重开后迟到读取不覆盖当前草稿
  await key.fill('original draft');
  await file.setInputFiles({ name: 'too-big', mimeType: 'text/plain', buffer: Buffer.alloc(128 * 1024 + 1) });
  await expect(key).toHaveJSProperty('validationMessage', 'The private key file must not exceed 128 KiB.');
  await expect(key).toHaveValue('original draft');
  await page.evaluate(() => {
    (window as any).__origFileText = File.prototype.text;
    File.prototype.text = () => new Promise<string>(resolve => { (window as any).finishKeyRead = resolve; });
  });
  await file.setInputFiles({ name: 'id_ed25519', mimeType: 'text/plain', buffer: Buffer.from('test') });
  await expect(key).toHaveJSProperty('validationMessage', 'Reading the private key file. Please wait.');
  await page.locator('#modal-close-btn').click();
  await page.locator('#add-server-btn').click();
  await page.locator('#modal-auth-tab-key').click();
  await key.fill('new draft');
  await page.evaluate(() => {
    (window as any).finishKeyRead('old key');
    File.prototype.text = (window as any).__origFileText;
  });
  await expect(key).toHaveValue('new draft');
  await expect(page.locator('#server-key-picker [role=status]')).toBeEmpty();

  // 保存加密私钥需单独同意，拒绝不提交，同意并解锁后不泄露口令
  await page.locator('#server-name').fill('Encrypted key');
  await page.locator('#server-host').fill('ssh.example.com');
  await page.locator('#server-username').fill('test-user');
  const picker = page.getByLabel('Choose key file');
  await picker.setInputFiles(join(__dirname, '../ssh/fixtures/id_ed25519_encrypted'));
  await expect(key).toHaveValue(fixture('id_ed25519_encrypted'));
  await expect(page.locator('#server-key-picker [role=status]')).toHaveText('id_ed25519_encrypted');
  await page.locator('#server-submit-btn').click();
  await expect(page.locator('#app-dialog-message')).toContainText('not independent KMS');
  await page.locator('.app-dialog__button--cancel').click();
  await expect(page.locator('#server-submit-btn')).toBeEnabled();
  expect(saves).toHaveLength(0);

  await page.locator('#server-submit-btn').click();
  await page.locator('.app-dialog__button--confirm').click();
  const input = page.locator('#app-dialog-input');
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill(passphrase);
  await input.press('Enter');
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].auth_method).toBe('publickey');
  expect(saves[0].credential).toContain('BEGIN OPENSSH PRIVATE KEY');
  expect(JSON.stringify(saves)).not.toContain(passphrase);
  await expect(input).toHaveValue('');
  await expect(page.locator('#server-modal')).toBeHidden();
  await expect(key).toHaveValue('');
  await expect(page.locator('#server-key-picker [role=status]')).toBeEmpty();

  // 关闭编辑器后才完成的解密不得提交到新弹窗
  await page.evaluate(() => {
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    (crypto.subtle as any).decrypt = async (...args: any[]) => {
      const result = await (decrypt as any)(...args);
      await new Promise<void>((resolve) => { (window as any).__releaseKeyDecrypt = resolve; });
      return result;
    };
  });
  await page.locator('#add-server-btn').click();
  await page.locator('#server-name').fill('Cancelled pending unlock');
  await page.locator('#server-host').fill('ssh.example.com');
  await page.locator('#server-username').fill('test-user');
  await page.locator('#modal-auth-tab-key').click();
  await key.fill(fixture('id_ed25519_encrypted'));
  await page.locator('#server-submit-btn').click();
  await page.locator('.app-dialog__button--confirm').click();
  await input.fill(passphrase);
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => Boolean((window as any).__releaseKeyDecrypt))).toBe(true);
  await page.locator('#modal-close-btn').click();
  await page.locator('#add-server-btn').click();
  await page.locator('#server-name').fill('Different editor');
  await page.evaluate(async () => {
    (window as any).__releaseKeyDecrypt();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(saves).toHaveLength(1);
  await expect(page.locator('#server-name')).toHaveValue('Different editor');
  await expect(page.locator('#server-submit-btn')).toBeEnabled();
});
