// Explicit browser interop: pnpm run build:frontend && node scripts/build-local.mjs --web && node tests/local-ssh.mjs
// No login item is installed. Both listeners and the generated OpenSSH account keys are temporary.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, webkit } from '@playwright/test';
import { checkInventory, checkRememberLabel, installCloudPage, openEmbedded } from './local-embed.mjs';
import { checkSavedPassword } from './local-saved.mjs';

const temp = mkdtempSync(join(tmpdir(), 'cloudssh-local-'));
const url = 'http://127.0.0.1:37629';
const username = userInfo().username;
const go = resolve('tools/cloudssh-local');
const sshd = process.env.CLOUDSSH_SSHD_BINARY ?? '/usr/sbin/sshd';
const port = await new Promise((resolvePort, reject) => {
  const server = createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const value = server.address().port;
    server.close(() => resolvePort(value));
  });
});
let server;
let fixture;
let browser;
try {
  assert.match(username, /^[a-zA-Z0-9_.-]+\$?$/);
  for (const name of ['host', 'client']) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(temp, name)]);
  }
  const phrase = 'ephemeral test passphrase';
  const encrypted = join(temp, 'encrypted');
  writeFileSync(encrypted, readFileSync(join(temp, 'client')), { mode: 0o600 });
  execFileSync('ssh-keygen', ['-q', '-p', '-a', '8', '-P', '', '-N', phrase, '-f', encrypted]);
  writeFileSync(join(temp, 'local-ssh-proof.txt'), 'CloudSSH local SFTP interop\n');
  writeFileSync(join(temp, 'sshd_config'), [
    `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${temp}/host`, `PidFile ${temp}/pid`,
    `AuthorizedKeysFile ${temp}/client.pub`, `AllowUsers ${username}`, 'StrictModes no', 'UsePAM no',
    'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'AuthenticationMethods publickey',
    'DisableForwarding yes', `Subsystem sftp internal-sftp -d ${temp}`, 'LogLevel ERROR',
  ].join('\n') + '\n');
  execFileSync('go', ['test', '-c', '-o', join(temp, 'fixture')], { cwd: go });
  server = spawn(sshd, ['-D', '-e', '-f', join(temp, 'sshd_config')], { stdio: 'ignore' });
  const cases = [[chromium, false], [chromium, true]];
  if (process.argv.includes('--webkit')) cases.push([webkit, false]);
  for (const [engine, embedded] of cases) {
    fixture = spawn(join(temp, 'fixture'), ['-test.v', '-test.run=^TestBrowserFixture$'], {
      env: { ...process.env, CLOUDSSH_LOCAL_TEST_PORT: String(port) },
    });
    await new Promise((ready, reject) => {
      const timer = setTimeout(() => reject(Error('Fixture timed out')), 5000);
      fixture.on('exit', () => { clearTimeout(timer); reject(Error('Fixture unavailable; stop any local service first')); });
      fixture.stdout.on('data', b => { if (b.toString().includes('fixture-listening')) { clearTimeout(timer); ready(); } });
    });
    browser = await engine.launch();
    const root = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
    if (embedded) await installCloudPage(root);
    let page = root;
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const endpoints = new Set();
    let approvals = 0;
    page.on('request', req => {
      if (req.url() === url + '/authorize' && req.method() === 'POST') approvals++;
      if (!embedded || req.url().startsWith('http:')) endpoints.add(req.url().split('?')[0]);
    });
    page.on('websocket', ws => endpoints.add(ws.url()));
    try {
      if (embedded) page = await openEmbedded(root);
      else await page.goto(url);
      await page.waitForSelector('#host');
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.equal([...endpoints].some(path => /\/(pair|check|authorize)$/.test(path)), false);
      if (embedded) {
        await checkRememberLabel(root, page);
        page = await openEmbedded(root);
      } else await page.reload();
      await page.fill('#host', '127.0.0.1');
      await page.fill('#username', username);
      await page.fill('#password', 'not-a-real-password');
      await page.click('#connect-btn');
      await page.waitForSelector('.app-toast__message');
      assert.equal([...endpoints].some(path => path.startsWith('ws:')), false);
      await page.fill('#host', '192.168.1.77');
      await page.fill('#username', username);
      await page.click('#auth-tab-key');
      await page.fill('#private-key', readFileSync(join(temp, 'client'), 'utf8'));
      // An existing, different key must still stop both connection paths before login.
      const previousKey = execFileSync('ssh-keygen', ['-lf', join(temp, 'client.pub')], { encoding: 'utf8' }).split(' ')[1];
      await page.evaluate(old => {
        localStorage.setItem('cloudssh_known_hosts', JSON.stringify({ '192.168.1.77:22': old }));
      }, previousKey);
      if (embedded) await root.fill('#server-name', 'Draft before verification');
      await page.click('#connect-btn');
      await page.waitForSelector('dialog[open] .app-dialog__button--confirm');
      const fingerprint = execFileSync('ssh-keygen', ['-lf', join(temp, 'host.pub')], { encoding: 'utf8' }).split(' ')[1];
      const change = await page.locator('dialog[open]').innerText();
      assert.ok(change.includes(previousKey) && change.includes(fingerprint));
      if (embedded) {
        // Before handoff the dialog belongs to the frame. The surrounding form must
        // yield its scrollport so both trust actions are reachable without forcing clicks.
        await root.locator('#server-modal.local-device-dialog').waitFor();
        assert.equal(await root.isVisible('#server-name'), false);
      }
      await page.click('dialog[open] .app-dialog__button--cancel');
      if (embedded) {
        await page.waitForSelector('dialog[open]', { state: 'detached' });
        await root.locator('#server-name').waitFor();
        assert.equal(await root.inputValue('#server-name'), 'Draft before verification');
        assert.equal(await page.inputValue('#host'), '192.168.1.77');
        assert.ok((await page.inputValue('#private-key')).length > 0, 'cancel preserves the original input');
        assert.equal(await root.locator('#tab-bar .tab-item').count(), 0);
      } else {
        await page.waitForSelector('.tab-dot-disconnected', { state: 'attached' });
      }
      assert.equal(approvals, 1);
      const pin = () => page.evaluate(() =>
        JSON.parse(localStorage.getItem('cloudssh_known_hosts'))['192.168.1.77:22']);
      assert.equal(await pin(), previousKey);
      // Start the first-contact case with no pin in the isolated loopback origin.
      await page.evaluate(() => localStorage.removeItem('cloudssh_known_hosts'));
      if (embedded) page = await openEmbedded(root, 1);
      else await page.reload();
      await page.fill('#host', '192.168.1.77');
      await page.fill('#username', username);
      await page.click('#auth-tab-key');
      await page.fill('#private-key', readFileSync(embedded ? encrypted : join(temp, 'client'), 'utf8'));
      await page.check('#remember-me');
      if (embedded) {
        await root.fill('#server-name', 'Lab Node');
        await root.fill('#server-tags', 'lan, ssh');
      } else {
        await page.fill('#device-remember-name', 'Lab Node');
        await page.fill('#device-remember-tags', 'lan, ssh');
      }
      await page.click('#connect-btn');
      const enter = async value => {
        await page.fill('#app-dialog-input', value);
        await page.press('#app-dialog-input', 'Enter');
      };
      if (embedded) await enter(phrase); // Only the original encrypted SSH file asks for a passphrase.
      const term = embedded ? root : page;
      await term.waitForSelector('.tab-dot-connected', { state: 'attached' });
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.equal(await pin(), fingerprint);
      if (embedded) assert.equal(await root.evaluate(() => localStorage.getItem('cloudssh_known_hosts')), null);
      if (embedded) {
        assert.equal(await page.inputValue('#private-key'), '');
        await root.locator('.app-toast__message').filter({ hasText: 'Saved in this browser' }).waitFor();
        // Cross the 10s foreground probe deadline and the first 2s retry.
        // A fresh authenticated shell can look identical; count actual dials.
        await delay(13_000);
        assert.equal(approvals, 2, 'the first heartbeat must not restart a healthy local shell');
        assert.equal(await root.locator('#tab-bar .tab-item[data-local="true"] .tab-dot-connected').count(), 1);
      }
      await term.click('#sftp-toggle-btn');
      await term.waitForSelector('[data-name="local-ssh-proof.txt"]');
      await term.dblclick('[data-name="local-ssh-proof.txt"]');
      await term.getByText('CloudSSH local SFTP interop', { exact: true }).first().waitFor();
      await term.locator('.cm-content').click();
      await root.keyboard.press('ControlOrMeta+a');
      await root.keyboard.insertText('CloudSSH local write OK');
      await term.click('.remote-editor__button--save');
      // The file can reach the disk before the SFTP close/verification reply. Escape is
      // deliberately ignored while saving; wait for the editor to finish before closing.
      await term.locator('.remote-editor__status').filter({ hasText: 'No unsaved changes' }).waitFor();
      await term.locator('.remote-editor__button--save').filter({ hasText: /^Save$/ }).waitFor();
      assert.match(readFileSync(join(temp, 'local-ssh-proof.txt'), 'utf8'), /write OK/);
      writeFileSync(join(temp, 'local-ssh-proof.txt'), 'CloudSSH local SFTP interop\n');
      assert.equal(approvals, 2);
      {
        await page.waitForSelector('#local-saved .local-saved-use', { state: 'attached' });
        if (embedded) {
          // Close the SFTP remote file editor modal before switching views via #new-tab-btn.
          await root.keyboard.press('Escape');
          await root.locator('dialog.remote-editor[open]').waitFor({ state: 'detached' });
          // Clicking + returns to Server List while keeping the local tab alive in parent TabManager.
          await root.click('#new-tab-btn');
          await root.locator('#back-to-terminal-btn').waitFor({ state: 'visible' });
          await root.click('#back-to-terminal-btn');
          await root.click('#disconnect-btn');
          // Re-opening Add Server -> Local Devices keeps saved cards hidden; User Space switch owns them.
          page = await openEmbedded(root, 1);
          assert.equal(await page.locator('#local-saved').isVisible(), false);
          await checkInventory(root, phrase);
          assert.equal(approvals, 5); // Two known dial failures, then the original saved endpoint.
          page = await openEmbedded(root, 1);
          assert.equal(await page.locator('#local-saved').isVisible(), false);
        } else {
          await page.reload();
          await page.click('#local-saved .local-saved-use');
          assert.equal(await page.inputValue('#private-key'), '');
          await page.click('.local-saved-connect');
          await page.waitForSelector('.tab-dot-connected', { state: 'attached' });
          assert.equal(approvals, 3);
          await page.reload();
          if (engine === chromium) {
            // Simulate a different machine previously occupying this LAN address.
            // Using a remembered credential must not bypass a changed host pin.
            const previous = previousKey;
            assert.equal(await pin(), fingerprint);
            await page.evaluate(old => {
              localStorage.setItem('cloudssh_known_hosts', JSON.stringify({ '192.168.1.77:22': old }));
            }, previous);
            await page.click('.local-saved-connect');
            const warning = await page.locator('dialog[open]').innerText();
            assert.ok(warning.includes(previous) && warning.includes(fingerprint));
            await page.click('dialog[open] .app-dialog__button--cancel');
            await page.waitForSelector('.tab-dot-disconnected', { state: 'attached' });
            assert.equal(await pin(), previous);
            // Restore the test machine's verified pin before the separate authentication-rejection case.
            await page.evaluate(fp => {
              localStorage.setItem('cloudssh_known_hosts', JSON.stringify({ '192.168.1.77:22': fp }));
            }, fingerprint);
            await page.reload();
          }
          await page.click('.local-saved-remove');
          await page.click('dialog[open] .app-dialog__button--confirm');
          await page.waitForSelector('.local-saved-use', { state: 'detached' });
          // The test SSH daemon only accepts a key. This rejection is not a dial error.
          await page.fill('#host', '192.168.1.77');
          await page.fill('#username', username);
          await page.click('#auth-tab-none');
          await page.click('#connect-btn');
          await page.locator('[role="alert"] .app-toast__message').filter({ hasText: 'rejected none authentication' }).waitFor();
          assert.equal(await page.locator('.tab-dot-connected').count(), 0);
        }
        assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('PRIVATE KEY')), false);
      }
      if (engine === chromium && !embedded) {
        const testPage = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
        testPage.setDefaultTimeout(10000);
        await checkSavedPassword(testPage, url);
        await testPage.close();
      }
      assert.deepEqual(errors, []);
      assert.equal([...endpoints].some(path => /\/(pair|check)$/.test(path)), false);
      for (const endpoint of endpoints) assert.ok(endpoint.startsWith(url + '/') && !endpoint.includes('/api/') || endpoint === 'ws://127.0.0.1:37629/ssh', 'Unexpected network endpoint');
      assert.equal(await page.evaluate(() => localStorage.getItem('cloudssh_recent_connections')), null);
      console.log(`${engine.name()}${embedded ? ' embedded (two sites)' : ''}: no manual setup, reload, private-only routing, changed host blocked, automatic first pin, shell, SFTP read/write OK`);
    } catch (error) {
      console.error({ errors, endpoints: [...endpoints].map(endpoint => new URL(endpoint).pathname),
        ui: await page.locator('.app-toast__message, [data-sftp-status-text], #status-text, #app-loading-error:visible').allTextContents().catch(() => ['frame detached']) });
      throw error;
    }
    await browser.close();
    await new Promise(exit => { fixture.once('exit', exit); fixture.kill(); });
  }
} finally {
  await browser?.close();
  fixture?.kill();
  server?.kill();
  rmSync(temp, { recursive: true, force: true });
}
