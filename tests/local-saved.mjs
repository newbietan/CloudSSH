import assert from 'node:assert/strict';

// The temporary OpenSSH fixture only accepts keys. Exercise password persistence
// separately with a test-only worker so no local system account is changed.
export async function checkSavedPassword(page, url) {
  const login = 'fixture-password';
  const host = '192.168.1.99';
  // This runs last, after the real OpenSSH/SFTP checks, in a disposable page.
  await page.addInitScript(({ host, login }) => {
    // Seed an old installation once in this disposable browser context.
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      const req = indexedDB.open('cloudssh-local-vault', 1);
      req.onupgradeneeded = () => {
        const rows = req.result.createObjectStore('devices', { keyPath: 'id' });
        rows.createIndex('site', 'site');
        rows.put({
          id: JSON.stringify([location.origin, host, 22, 'tester', 'password']),
          site: location.origin, host, port: 22, username: 'tester', authMethod: 'password',
          savedAt: 1, secret: { v: 1, ciphertext: new ArrayBuffer(32) },
        });
      };
      req.onsuccess = () => req.result.close();
    }
    window.probes = 0;
    const NativeWorker = window.Worker;
    window.Worker = class {
      constructor(path, options) {
        if (path !== '/assets/engine.js') return new NativeWorker(path, options);
        setTimeout(() => this.onmessage({ data: { kind: 'open', channel: 0 } }), 0);
      }
      postMessage(message) {
        if (message.kind === 'detect_os') {
          window.probes++;
          this.onmessage({ data: { kind: 'os_detected', os: 'alpine' } });
          return;
        }
        if (message.kind !== 'send' || typeof message.data !== 'string') return;
        const config = JSON.parse(message.data);
        if (!config.authMethod) return;
        const valid = config.authMethod === 'password' && config.host === host && config.password === login;
        const data = valid ? {
          kind: 'data', channel: 0,
          data: JSON.stringify({ type: 'status', event: 'shell_ready', message: 'Shell ready' }),
        } : { kind: 'close', channel: 0, code: 1000 };
        setTimeout(() => this.onmessage({ data }), 10);
      }
      terminate() {}
    };
  }, { host, login });

  const records = () => page.evaluate(async () => {
    const result = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await result(indexedDB.open('cloudssh-local-vault'));
    const rows = await result(db.transaction('devices').objectStore('devices').getAll());
    const keys = await result(db.transaction('deviceKeys').objectStore('deviceKeys').getAll());
    db.close();
    return {
      rows: rows.map(({ secret, ...rest }) => ({
        ...rest, encrypted: secret.ciphertext.byteLength > 16, version: secret.v,
      })),
      keys: keys.map(key => [key.type, key.algorithm.name, key.algorithm.length, key.extractable]),
    };
  });
  await page.goto(url);
  await page.waitForSelector('[data-i18n="local.needsSave"]');
  assert.equal(await page.locator('.local-saved-connect').count(), 0);
  await page.click('.local-saved-use');
  assert.equal(await page.inputValue('#host'), host);
  assert.equal(await page.inputValue('#password'), '');
  assert.equal(await page.isChecked('#remember-me'), false);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  const old = await records();
  assert.equal(old.rows[0].version, 1);
  assert.deepEqual(old.keys, []);
  for (const password of ['rejected', login]) {
    await page.fill('#password', password);
    await page.check('#remember-me');
    assert.equal(await page.isVisible('#local-remember-hint'), true);
    await page.click('#connect-btn');
    // Confirm replacement, not a password prompt.
    await page.waitForSelector('dialog[open] .app-dialog__button--confirm');
    assert.equal(await page.isVisible('#app-dialog-input'), false);
    await page.click('dialog[open] .app-dialog__button--confirm');
    if (password === 'rejected') {
      await page.waitForSelector('.tab-dot-disconnected', { state: 'attached' });
      assert.deepEqual(await records(), old);
      assert.equal(await page.evaluate(() => window.probes), 0);
      await page.reload();
      await page.click('.local-saved-use');
    }
  }
  await page.waitForSelector('.local-saved-connect', { state: 'attached' });
  const alpine = '#local-saved .server-os-icon[title="Alpine Linux"] svg[aria-label="Alpine Linux"]';
  await page.waitForSelector(alpine, { state: 'attached' });
  assert.equal(await page.evaluate(() => window.probes), 1);
  const saved = await records();
  assert.equal(saved.rows[0].os, 'alpine');
  assert.equal(saved.rows[0].version, 2);
  assert.equal(saved.rows[0].encrypted, true);
  assert.deepEqual(saved.keys, [['secret', 'AES-GCM', 256, false]]);
  const local = JSON.stringify(saved) + await page.evaluate(() => JSON.stringify(localStorage));
  assert.equal(local.includes(login), false);
  await page.reload();
  await page.click('.local-saved-edit');
  assert.equal(await page.inputValue('#device-edit-host'), host);
  assert.equal(await page.inputValue('#device-edit-port'), '22');
  assert.equal(await page.inputValue('#device-edit-username'), 'tester');
  assert.equal(await page.inputValue('#device-edit-password'), '');
  assert.equal(await page.locator('#device-edit-region').count(), 0);
  assert.equal(await page.isVisible('#device-edit-empty-password'), true);
  // Reject non-LAN host on the loopback origin.
  await page.fill('#device-edit-host', 'example.com');
  await page.click('#device-edit-dialog button[type="submit"]');
  assert.equal(await page.locator('#device-edit-dialog[open]').count(), 1);
  // Restore LAN host, edit name/tags and port while leaving password blank -> re-seals under fresh key.
  await page.fill('#device-edit-host', host);
  await page.fill('#device-edit-port', '2220');
  await page.fill('#device-edit-name', 'Password Box');
  await page.fill('#device-edit-tags', 'lan, pwd');
  await page.click('#device-edit-dialog button[type="submit"]');
  await page.locator('.server-card-title').getByText('Password Box', { exact: true }).waitFor();
  const edited = await records();
  assert.equal(edited.rows.length, 1);
  assert.equal(edited.rows[0].port, 2220);
  assert.equal(edited.rows[0].os, undefined);
  assert.equal(await page.locator(alpine).count(), 0);
  assert.equal(edited.keys.length, 1);
  await page.click('.local-saved-use');
  assert.equal(await page.inputValue('#password'), '');
  assert.equal(await page.inputValue('#port'), '2220');
  await page.fill('#port', '2222');
  assert.equal(await page.isVisible('#password'), true);
  await page.click('.local-saved-connect');
  await page.waitForSelector('.tab-dot-connected', { state: 'attached' });
  await page.waitForSelector(alpine, { state: 'attached' });
  await page.reload();
  await page.click('.local-saved-remove');
  assert.ok((await page.locator('dialog[open]').innerText()).includes('Password Box'));
  await page.click('dialog[open] .app-dialog__button--confirm');
  await page.waitForSelector('.local-saved-use', { state: 'detached' });
  assert.deepEqual(await records(), { rows: [], keys: [] });
  // A fresh save and subsequent manual use need no local unlock interaction.
  await page.fill('#host', host);
  await page.fill('#username', 'tester');
  await page.fill('#password', login);
  await page.check('#remember-me');
  await page.click('#connect-btn');
  await page.waitForSelector(alpine, { state: 'attached' });
  await page.reload();
  await page.click('.local-saved-use');
  await page.click('#connect-btn');
  await page.waitForSelector('.tab-dot-connected', { state: 'attached' });
  assert.equal(await page.evaluate(() => window.probes), 0, 'cached icon skips a new exec');
  await page.reload();
  await page.waitForSelector('.local-saved-connect');
  // Losing a browser key must not silently send an empty password.
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('cloudssh-local-vault');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('deviceKeys', 'readwrite');
    tx.objectStore('deviceKeys').clear();
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject; });
    db.close();
  });
  await page.click('.local-saved-connect');
  await page.waitForSelector('.app-toast__message');
  assert.equal(await page.isVisible('#password'), true);
  assert.equal(await page.locator('.tab-dot, dialog[open]').count(), 0);
  console.log('chromium: legacy re-save, no prompt, missing browser key and atomic deletion OK');
}
