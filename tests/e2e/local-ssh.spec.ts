import { expect, test } from './fixtures';
import { mockAnonymousSession } from './helpers';

test('local setup never probes loopback or forwards cloud credentials', async ({ page }) => {
  const loopback: string[] = [];
  page.on('request', req => {
    if (new URL(req.url()).port === '37629') loopback.push(req.url());
  });
  await mockAnonymousSession(page);
  await page.goto('/?local=1');
  await page.fill('#host', '192.168.20.45');
  await page.fill('#username', 'local-test');
  await page.fill('#password', 'not-a-real-secret');
  await page.click('#local-anonymous-btn');
  const dialog = page.locator('dialog[open][aria-labelledby="local-title"]');
  await expect(dialog).toBeVisible();
  const link = dialog.locator('a').first();
  await expect(link).toHaveAttribute('href', 'http://127.0.0.1:37629/');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(dialog.locator('select option')).toHaveCount(6);
  for (const target of ['windows-arm64', 'linux-amd64', 'darwin-arm64']) {
    await dialog.locator('select').selectOption(target);
    await expect(dialog.locator('a').nth(1)).toContainText('cloudssh-local-' + target);
    await expect(dialog.locator('a').nth(1)).toHaveAttribute('href', /^https:\/\/github\.com\/newbietan\/CloudSSH\/actions\//);
    await expect(dialog.locator('code')).toContainText(target.startsWith('windows') ? 'cloudssh-local.exe install' : 'chmod +x');
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(loopback).toEqual([]);
});

test('signed-in server toolbar also offers an isolated local workspace', async ({ page }) => {
  await mockAnonymousSession(page);
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { id: 1, github_id: 1, username: 'tester', avatar_url: '' },
  }));
  await page.route('**/api/servers', route => route.fulfill({ json: [] }));
  await page.goto('/');
  await page.click('#local-connect-btn');
  await expect(page.locator('dialog[open] #local-title')).toBeVisible();
  await expect(page.locator('#server-modal')).toBeHidden();
});
