import { expect, test, type Page } from './fixtures';
import AxeBuilder from '@axe-core/playwright';
import { mcpCopies, mockMcpClipboard, revealMcpGrant } from './helpers';
const server = { id: 1, user_id: 1, name: 'Access test server', host: 'ssh.example.com', port: 22,
  username: 'deploy', auth_method: 'password', tags: [], os: null, created_at: '', updated_at: '' };
const token = 'SAVED-ACCOUNT-TOKEN'; const clientId = 'SERVICE-ID.access'; const secret = 'SERVICE-SECRET';
async function setup(page: Page, mode: 'cf_access' | 'password' = 'cf_access') {
  await page.route('**/api/config', route => route.request().method() === 'GET' ? route.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: false, githubAuthRequired: true, authMode: mode, cfAccessEmail: mode === 'cf_access' ? 'owner@example.com' : null,
  } }) : route.fallback());
  await page.route('**/api/auth/me', route => route.request().method() === 'GET' ? route.fulfill({ json: {
    id: 1, github_id: mode === 'cf_access' ? -2 : -1, username: 'owner@example.com', avatar_url: null,
  } }) : route.fallback());
  await page.route('**/api/servers', route => route.request().method() === 'GET' ? route.fulfill({ json: [server] }) : route.fallback());
  const state = { info: { configured: false, id: null as string | null, grants: [] as any[], hasAccessCredentials: false, legacy: false },
    access: null as null | { clientId: string; clientSecret: string }, writes: [] as any[], exports: 0 };
  await page.route('**/api/mcp/config', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: state.info });
    if (!['POST', 'PUT'].includes(route.request().method())) return route.fallback();
    const body = route.request().postDataJSON(); state.writes.push(body);
    if (body.access) state.access = body.access;
    state.info = { configured: true, id: 'singleton', grants: body.grants, hasAccessCredentials: !!state.access, legacy: false };
    return route.fulfill({ json: state.info });
  });
  await page.route('**/api/mcp/config/credentials', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    state.exports++; return route.fulfill({ json: { token, ...(state.access ? { access: state.access } : {}) } });
  });
  await page.route('**/api/mcp/activity', route => route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.fallback());
  await mockMcpClipboard(page);
  return state;
}
async function open(page: Page) {
  if (await page.locator('#user-space-more-btn').isVisible()) await page.locator('#user-space-more-btn').click();
  await page.locator('#user-space-header-actions [data-mcp-open]').click();
  await expect(page.locator('#mcp-config-form')).toBeVisible();
}
async function fillAccess(page: Page) {
  await page.locator('#mcp-access-client-id').fill(clientId); await page.locator('#mcp-access-client-secret').fill(secret);
  await page.locator('#mcp-access-policy-confirmed').check();
}

test('Access credentials are explicitly saved with the unique account configuration and can be exported again after reopening', async ({ page }) => {
  const state = await setup(page); await page.goto('/?lang=en-US'); await open(page);
  await expect(page.locator('#mcp-access-guide')).toHaveAttribute('open', '');
  await revealMcpGrant(page, 1);
  await page.locator('input[data-server-id="1"][value="read"]').check();
  await page.locator('#mcp-save-config').click(); expect(state.writes).toHaveLength(0);
  await page.locator('#mcp-access-client-id').fill(clientId); await page.locator('#mcp-access-client-secret').fill(secret);
  await page.locator('#mcp-save-config').click(); expect(state.writes).toHaveLength(0);
  await page.locator('#mcp-access-policy-confirmed').check(); await page.locator('#mcp-save-config').click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toEqual({ grants: [{ serverId: 1, scopes: ['read'] }], access: { clientId, clientSecret: secret } });
  await expect(page.locator('#mcp-access-client-secret')).toHaveValue('');
  await expect(page.locator('#mcp-access-guide')).not.toHaveAttribute('open', ''); expect(state.exports).toBe(0);
  await page.locator('#mcp-copy-config').click();
  await expect.poll(async () => (await mcpCopies(page)).length).toBe(1);
  const [text] = await mcpCopies(page);
  const config = JSON.parse(text);
  expect(config.mcpServers.cloudssh.headers).toEqual({ Authorization: `Bearer ${token}`, 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': secret });
  await page.locator('#mcp-dialog').getByRole('button', { name: 'Close', exact: true }).click(); await open(page);
  expect(state.exports).toBe(1);
  await expect(page.locator('#mcp-access-guide')).not.toHaveAttribute('open', '');
  await page.locator('#mcp-copy-config').click();
  await expect.poll(() => mcpCopies(page)).toEqual([text, text]);
  await revealMcpGrant(page, 1);
  await page.locator('input[data-server-id="1"][value="context"]').check(); await page.locator('#mcp-save-config').click();
  await expect.poll(() => state.writes.length).toBe(2);
  expect(state.writes[1]).toEqual({ grants: [{ serverId: 1, scopes: ['read', 'context'] }] });
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toMatch(/SERVICE-SECRET|SAVED-ACCOUNT-TOKEN/);
});

test('compact Access guide passes axe and fits narrow screens', async ({ page }) => {
  await setup(page); await page.goto('/?lang=en-US'); await open(page);
  await expect(page.locator('#mcp-title')).toHaveText('External AI assistant MCP settings');
  await expect(page.locator('#mcp-access-guide > summary')).toHaveText('Cloudflare Access connection');
  await expect(page.locator('#mcp-access-guide')).toContainText('Service Auth');
  for (const link of await page.locator('#mcp-access-guide a').all()) await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(await page.locator('#mcp-dialog').evaluate(node => node.scrollWidth > node.clientWidth + 1)).toBe(false);
  expect((await new AxeBuilder({ page }).include('#mcp-dialog').analyze()).violations).toEqual([]);
  await page.keyboard.press('Escape'); await expect(page.locator('#mcp-dialog')).toHaveCount(0);
});

test('Agent mobile back button switches cleanly between ultra-narrow, mobile and desktop', async ({ page }) => {
  await setup(page);
  await page.route('**/api/servers/1/memory', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { workLogs: [], knowledge: [] } }) : route.fallback());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?lang=en-US');
  await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async () => {
    const { AgentPanel } = await (window as any).eval("import('/src/agent/agent-panel.ts')");
    const panel = new AgentPanel(document.body, true, 1, 42);
    panel.render(); panel.show();
    (window as any).__mobileBackAgent = panel;
  });
  const button = page.locator('#agent-close-btn');
  const label = button.locator('.agent-back-label');
  await expect(button).toHaveAttribute('aria-label', 'Back to terminal');
  await expect(label).toBeVisible();
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(label).toBeHidden();
  await expect(button.locator('.agent-mobile-back.material-symbols-outlined')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(label).toBeHidden();
  await expect(button.locator('.agent-desktop-close')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await button.click();
  await expect(page.locator('#agent-panel')).toBeHidden();
});

test('Access replacements make the form dirty, but merely opening or confirming the saved settings does not', async ({ page }) => {
  const state = await setup(page); state.info = { ...state.info, configured: true, id: 'singleton', hasAccessCredentials: true };
  state.access = { clientId, clientSecret: secret };
  await page.goto('/?lang=en-US'); await open(page);
  const save = page.locator('#mcp-save-config');
  await expect(save).toBeDisabled(); await page.locator('#mcp-access-guide > summary').click();
  await expect(save).toBeDisabled(); await page.locator('#mcp-access-policy-confirmed').check();
  await expect(save).toBeDisabled();
  await page.locator('#mcp-access-client-id').fill('new.access'); await expect(save).toBeEnabled();
  await page.locator('#mcp-access-client-id').fill(''); await expect(save).toBeDisabled();
  await page.locator('#mcp-access-client-id').fill('new.access'); await page.locator('#mcp-access-client-secret').fill('new-secret');
  await save.click(); await expect.poll(() => state.writes.length).toBe(1); await expect(save).toBeDisabled();
});

test('ordinary sign-in does not show or require Access credentials', async ({ page }) => {
  await setup(page, 'password'); await page.goto('/?lang=en-US'); await open(page);
  await expect(page.locator('#mcp-access-guide')).toHaveCount(0);
  await expect(page.locator('#mcp-config-form')).not.toContainText('Service Auth');
});

test('mode changes discard locally visible secrets and pending responses cannot restore them', async ({ page }) => {
  await setup(page); await page.goto('/?lang=en-US'); await expect(page.locator('#app')).toBeVisible();
  await page.evaluate(async () => {
    const { McpManager } = await (window as any).eval("import('/src/mcp-manager.ts')");
    const manager = new McpManager(() => null); manager.setIdentity('owner', 'cf_access'); await manager.open();
    (document.getElementById('mcp-access-client-secret') as HTMLInputElement).value = 'LOCAL-ONLY-SECRET';
    manager.setIdentity('owner', 'password'); await manager.open(); (window as any).__manager = manager;
  });
  await expect(page.locator('#mcp-access-guide')).toHaveCount(0);
  await expect(page.locator('#mcp-dialog')).not.toContainText('LOCAL-ONLY-SECRET');
  await page.evaluate(() => (window as any).__manager.setIdentity(null)); await expect(page.locator('#mcp-dialog')).toHaveCount(0);
});
