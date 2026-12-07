import { expect, test, type Page } from './fixtures';

const endpoint = '/api/auth/admin/github';
const config = {
  turnstileEnabled: false, sitekey: '', githubAuthRequired: true,
  passwordAuth: { kdf: 'pbkdf2-sha256', iterations: 1000, salt: 'AAAAAAAAAAAAAAAAAAAAAA' },
  adminGitHubBindingEnabled: true,
};
async function accountPage(page: Page, bound: boolean, candidate: null | { githubId: number; username: string } = null) {
  let signedIn = true;
  let linked = bound;
  let activeCandidate = candidate;
  const commits: object[] = [];
  await page.route('**/api/config', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { ...config, authMode: linked ? 'github' : 'password', githubAuthEnabled: linked,
      ...(linked ? { adminBoundPasswordEnabled: true } : {}) } }) : route.fallback());
  await page.route('**/api/auth/me', route => route.request().method() === 'GET'
    ? route.fulfill(signedIn ? { json: { id: 1, github_id: bound ? 42 : -1, username: bound ? 'alice' : 'local-admin', avatar_url: null } }
      : { status: 401, json: {} }) : route.fallback());
  await page.route('**/api/servers', route => route.request().method() === 'GET'
    ? route.fulfill({ json: [] }) : route.fallback());
  await page.route(`**${endpoint}`, async route => {
    switch (route.request().method()) {
      case 'GET': return route.fulfill({ json: { bound, current: bound ? 'alice' : 'local-admin', candidate: activeCandidate } });
      case 'DELETE': activeCandidate = null; return route.fulfill({ json: {} });
      case 'POST': commits.push(route.request().postDataJSON()); signedIn = false; linked = true;
        return route.fulfill({ json: { ok: true } });
      default: return route.fallback();
    }
  });
  return { commits, authorize: (value: typeof activeCandidate) => { activeCandidate = value; } };
}

test('starts a password-protected optional first link, then warns before replacing the local account', async ({ page }) => {
  const state = await accountPage(page, false);
  const proofs: object[] = [];
  await page.route(`**${endpoint}/start`, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    proofs.push(route.request().postDataJSON());
    state.authorize({ githubId: 42, username: 'alice' });
    return route.fulfill({ json: { authorizationUrl: 'https://github.com/login/oauth/authorize?client_id=test' } });
  });
  const response = await page.goto('/?lang=zh-CN');
  const site = new URL(response!.url()).origin;
  await page.route('https://github.com/login/oauth/authorize?*', route => route.fulfill({
    contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(`${site}/?lang=zh-CN#admin-github-confirm`)})</script>`,
  }));
  const more = page.locator('#user-space-more-btn');
  if (await more.isVisible()) await more.click();
  await page.locator('#admin-github-binding-btn').click();
  const dialog = page.locator('#admin-github-binding-dialog');
  await expect(dialog).toContainText('绑定是可选的');
  await dialog.locator('input[type=password]').fill('my local example password');
  await dialog.getByRole('button', { name: '前往 GitHub 授权' }).click();
  await expect(dialog).toContainText('将独立的本地管理员账户替换为 @alice');
  await expect(dialog).toContainText('删除独立的本地管理员账户及其站内数据');
  expect(proofs).toHaveLength(1);
  expect(proofs[0]).toEqual({ key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), turnstileToken: '' });
  expect(state.commits).toHaveLength(0);
  await dialog.getByRole('button', { name: '确认绑定并替换' }).click();
  await expect(page.locator('#admin-login-btn')).toBeVisible();
  await expect(page.locator('#github-login-btn')).toBeVisible();
  expect(state.commits).toEqual([{ githubId: 42, intent: 'replace' }]);
});

test('rebind confirmation describes account isolation and uses a distinct explicit operation', async ({ page }) => {
  const state = await accountPage(page, true, { githubId: 77, username: 'bob' });
  await page.goto('/?lang=en-US#admin-github-confirm');
  const dialog = page.locator('#admin-github-binding-dialog');
  await expect(dialog).toContainText('Switch administrator sign-in from @alice to @bob?');
  await expect(dialog).toContainText('Data stays in each GitHub account');
  await expect(dialog).not.toContainText('permanently removes');
  expect(state.commits).toEqual([]);
  await dialog.getByRole('button', { name: 'Switch GitHub account' }).click();
  await expect(page.locator('#github-login-btn')).toBeVisible();
  expect(state.commits).toEqual([{ githubId: 77, intent: 'rebind' }]);
});

test('cancelling after OAuth does not apply a link or remove standalone data', async ({ page }) => {
  const state = await accountPage(page, false, { githubId: 42, username: 'alice' });
  await page.goto('/?lang=en-US#admin-github-confirm');
  const dialog = page.locator('#admin-github-binding-dialog');
  await expect(dialog).toContainText('Replace the standalone administrator account');
  const cancelled = page.waitForRequest(request => new URL(request.url()).pathname === endpoint && request.method() === 'DELETE');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await cancelled;
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#user-space-section')).toBeVisible();
  expect(state.commits).toEqual([]);
});
