import assert from 'node:assert/strict';

// The temporary OpenSSH fixture only accepts keys. Exercise password persistence
// separately with a test-only worker so no local system account is changed.
export async function checkSavedPassword(page, url) {
  const login = 'fixture-password';
  const phrase = 'fixture local unlock phrase';
  const host = '192.168.1.99';
  // This runs last, after the real OpenSSH/SFTP checks, in a disposable page.
  await page.addInitScript(({ host, login }) => {
    const NativeWorker = window.Worker;
    window.Worker = class {
      constructor(path, options) {
        if (path !== '/assets/engine.js') return new NativeWorker(path, options);
        setTimeout(() => this.onmessage({ data: { kind: 'open', channel: 0 } }), 0);
      }
      postMessage(message) {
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
  const enter = async value => {
    await page.fill('#app-dialog-input', value);
    await page.press('#app-dialog-input', 'Enter');
  };
  const records = () => page.evaluate(async () => {
    const result = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await result(indexedDB.open('cloudssh-local-vault'));
    const rows = await result(db.transaction('devices').objectStore('devices').getAll());
    db.close();
    return rows.map(({ secret, ...rest }) => ({ ...rest, encrypted: secret.ciphertext.byteLength > 16 }));
  });
  for (const password of ['rejected', login]) {
    await page.goto(url);
    await page.fill('#host', host);
    await page.fill('#username', 'tester');
    await page.fill('#password', password);
    assert.equal(await page.isChecked('#remember-me'), false);
    await page.check('#remember-me');
    await page.click('#connect-btn');
    await enter(phrase);
    await enter(phrase);
    if (password === 'rejected') {
      await page.waitForSelector('.tab-dot-disconnected', { state: 'attached' });
      assert.deepEqual(await records(), []);
    } else {
      await page.waitForSelector('.local-saved-use', { state: 'attached' });
      const [saved] = await records();
      assert.equal(saved.encrypted, true);
      assert.equal(saved.authMethod, 'password');
      const local = JSON.stringify(saved) + await page.evaluate(() => JSON.stringify(localStorage));
      assert.equal(local.includes(login) || local.includes(phrase), false);
    }
  }
  await page.reload();
  await page.click('.local-saved-use');
  assert.equal(await page.inputValue('#password'), '');
  await page.fill('#port', '2222');
  assert.equal(await page.isVisible('#password'), true);
  await page.click('.local-saved-use');
  await page.click('#connect-btn');
  await enter(phrase);
  await page.waitForSelector('.tab-dot-connected', { state: 'attached' });
  await page.reload();
  await page.click('.local-saved-remove');
  await page.click('dialog[open] .app-dialog__button--confirm');
  await page.waitForSelector('.local-saved-use', { state: 'detached' });
  assert.deepEqual(await records(), []);
  console.log('chromium: password save only after shell_ready, endpoint change, unlock and deletion OK');
}
