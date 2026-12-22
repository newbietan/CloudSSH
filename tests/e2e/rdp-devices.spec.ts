import { readFileSync } from 'node:fs';
import { expect, test, type Page } from './fixtures';
import { RDP_CONNECT_KEY_HEADER, RDP_CONNECT_REVISION } from '../../src/rdp-schema';
import { testRdpGrant } from '../fixtures/rdp-connect';

const id = '12345678-1234-1234-1234-123456789abc';
const id2 = '12345678-1234-1234-1234-123456789abd';
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
const rdpAsset = (name: string) => readFileSync(`${__dirname}/../../src/worker/rdp-client/${name}.rdp-text`, 'utf8');
const syntheticLogin = { username: 'Administrator', domain: '', password: 'synthetic' };
const keyHeader = RDP_CONNECT_KEY_HEADER.toLowerCase();

async function mockRdpFrameRoutes(page: Page, options: {
  rdpSocketJs: string;
  freerdpJs: string;
  peerJs?: string;
  standaloneHost?: boolean;
}) {
  if (options.standaloneHost) {
    await page.route(`**/rdp/${id}`, r => r.fulfill({ contentType: 'text/html', body: `<iframe src="/rdp/${id}/client" data-connect-saved="true"></iframe>` }));
  } else {
    await page.route('**/?lang=en-US', async r => {
      const response = await r.fetch();
      return r.fulfill({ response, headers: { ...response.headers(), ...isolation } });
    });
  }
  await page.route(`**/rdp/${id}/client`, r => r.fulfill({ contentType: 'text/html', headers: isolation, body: rdpAsset('index') }));
  await page.route('**/rdp/assets/desktop.js', r => r.fulfill({ contentType: 'text/javascript', body: rdpAsset('desktop') }));
  if (options.peerJs) await page.route('**/rdp/assets/rdp-peer.js', r => r.fulfill({ contentType: 'text/javascript', body: options.peerJs }));
  await page.route('**/rdp/assets/rdp-socket.js', r => r.fulfill({ contentType: 'text/javascript', body: options.rdpSocketJs }));
  await page.route('**/rdp/assets/sdl-freerdp.wasm', r => r.fulfill({ contentType: 'application/wasm', body: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]) }));
  await page.route('**/rdp/assets/sdl-freerdp.js', r => r.fulfill({ contentType: 'text/javascript', body: options.freerdpJs }));
}
function connectReply(request: { headers(): Record<string, string>; url(): string }, ticket: string, revision: number, login = syntheticLogin) {
  const headers = request.headers();
  expect(headers['x-cloudssh-rdp-client']).toBe(String(RDP_CONNECT_REVISION));
  return testRdpGrant(headers[keyHeader], { origin: new URL(request.url()).origin, profile: id, revision,
    transport: headers['x-cloudssh-rdp-transport'] === 'device' ? 'device' : 'relay', ticket }, login);
}
const ssh = {
  id: 1, user_id: 1, name: 'Linux workstation', host: 'ssh.example.com', port: 22,
  username: 'deploy', auth_method: 'password', tags: [], created_at: '', updated_at: '',
};

/** Check the visible canvas, not just the element around the embedded document. */
async function expectFullscreenFit(page: Page, checkHits = false) {
  const viewport = page.locator('.rdp-shell:fullscreen .rdp-viewport');
  await expect.poll(() => viewport.evaluate(e => {
    const frame = e.querySelector('iframe')!;
    const canvas = frame.contentDocument!.querySelector('canvas')!.getBoundingClientRect();
    const area = e.getBoundingClientRect(), rect = frame.getBoundingClientRect();
    const sx = rect.width / frame.clientWidth, sy = rect.height / frame.clientHeight;
    return Math.max(Math.abs(rect.left + canvas.left * sx - area.left), Math.abs(rect.left + canvas.right * sx - area.right),
      Math.abs(rect.top + canvas.top * sy - area.top), Math.abs(rect.top + canvas.bottom * sy - area.bottom));
  })).toBeLessThan(1);
  if (!checkHits) return;
  const canvas = page.frameLocator('.rdp-viewport iframe').locator('#canvas');
  const box = (await viewport.boundingBox())!;
  for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1], [.5, .5]]) {
    await canvas.evaluate((e: HTMLCanvasElement) => {
      delete e.dataset.hit;
      e.addEventListener('pointerdown', event => {
        const r = e.getBoundingClientRect();
        e.dataset.hit = JSON.stringify([(event.clientX - r.x) / r.width, (event.clientY - r.y) / r.height]);
      }, { once: true });
    });
    await page.mouse.click(box.x + 2 + (box.width - 4) * x, box.y + 2 + (box.height - 4) * y);
    const [u, v] = JSON.parse(await canvas.getAttribute('data-hit') ?? '[]') as number[];
    expect(Math.abs(u - x)).toBeLessThan(.02);
    expect(Math.abs(v - y)).toBeLessThan(.02);
  }
}

for (const [route, routeLabel, host, portValue] of [
  ['connector', 'Connector', '', null],
  ['direct', 'Public direct (TCP)', '93.184.215.14', '53389'],
] as const) test(`Windows ${route} (${portValue || 'default port'}) supports automatic WebRTC binding and an in-column setup button`, async ({ page }) => {
  const fp = 'a'.repeat(64);
  let downloads = 0;
  let unlinks = 0;
  if (route === 'connector') await page.clock.install();
  let state: Record<string, unknown> = { state: 'unbound' };
  let profile: Record<string, unknown> | undefined;
  const preview = route === 'direct';
  await page.route('**/api/config', r => r.request().method() === 'GET' ? r.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true, rdpConnectorEnabled: true, rdpConnectorPreview: preview,
  } }) : r.fallback());
  await page.route('**/api/auth/me', r => r.request().method() === 'GET' ? r.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: null } }) : r.fallback());
  await page.route('**/api/servers', r => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : r.fallback());
  await page.route('**/api/rdp/profiles', r => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { profiles: profile ? [{ ...profile, connector: state }] : [] } });
    if (r.request().method() !== 'POST') return r.fallback();
    const body = r.request().postDataJSON();
    expect(body).toEqual({ name: 'Windows device', host, route, tags: [], ...(route === 'direct' ? { port: Number(portValue || '3389') } : {}),
      login: { username: 'Administrator', domain: '', password: 'synthetic' } });
    profile = { id, name: body.name, host: body.host, route: body.route, port: body.port, tags: [], revision: 1, fingerprint: null, hasLogin: true, hasAccessToken: false };
    return r.fulfill({ status: 201, json: profile });
  });
  await page.route(`**/api/rdp/profiles/${id}/connector`, r => {
    if (r.request().method() === 'GET') return r.fulfill({ json: state });
    if (r.request().method() !== 'DELETE') return r.fallback();
    unlinks++;
    state = { state: 'unbound' };
    return r.fulfill({ json: { ok: true } });
  });
  await page.route(`**/api/rdp/profiles/${id}/login-identity`, r => r.request().method() === 'POST'
    ? r.fulfill({ json: { revision: 1, username: 'Administrator', domain: '' } }) : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}/connector-setup`, r => {
    if (r.request().method() !== 'POST') return r.fallback();
    expect(r.request().postDataJSON()).toEqual({ revision: 1 });
    downloads++;
    state = { state: 'waiting', expires: Date.now() + 60_000 };
    return r.fulfill({ contentType: 'application/zip', headers: { 'Content-Length': '4096' }, body: Buffer.alloc(4096) });
  });
  await page.goto('/?lang=en-US');
  await page.locator('#add-server-btn').click();
  const modal = page.locator('#server-modal');
  await modal.getByRole('button', { name: 'Windows Server' }).click();
  const routes = modal.getByLabel('Connection route');
  await expect(routes).toHaveValue('connector');
  await expect(routes.getByRole('option', { name: 'Connector', exact: true })).toHaveCount(1);
  await routes.selectOption({ label: routeLabel });
  const address = modal.locator('#server-rdp-host');
  const port = modal.locator('#server-rdp-port');
  if (route === 'connector') await expect(address).toBeHidden();
  else await address.fill(host);
  await expect(modal.locator('#server-rdp-connector-port')).toHaveCount(0);
  if (portValue !== null) await port.fill(portValue);
  else await expect(port).toBeHidden();
  await modal.locator('#server-rdp-name').fill('Windows device');
  await modal.locator('#server-rdp-password').fill('synthetic');
  await modal.locator('#server-submit-btn').click();
  const setup = page.getByRole('dialog', { name: 'WebRTC direct settings' });
  await expect(setup).toBeVisible();
  const instruction = setup.getByText(/extract the entire ZIP and run the installer/);
  const status = setup.locator('[role="status"]');
  const details = setup.getByText('Setup details', { exact: true });
  const expiry = setup.getByText(/expires in 15 minutes/);
  const warning = setup.getByText(/Unsigned test build/);
  await expect(instruction).toBeVisible();
  await expect(status).toBeEmpty();
  await expect(expiry).toBeHidden();
  if (preview) await expect(warning).toBeVisible();
  else await expect(warning).toBeHidden();
  await details.click();
  await expect(expiry).toBeVisible();
  if (preview) await expect(setup.getByText(/included SHA-256/)).toBeVisible();
  await details.click();
  expect(downloads).toBe(0);
  const installerEvent = page.waitForEvent('download');
  await setup.getByRole('button', { name: 'Download and link this device' }).click();
  expect((await installerEvent).suggestedFilename()).toBe('cloudssh-windows-setup-12345678.zip');
  await expect(status).toHaveText('Waiting for the connector…');
  await expect(setup.getByRole('button', { name: 'Download again' })).toBeVisible();
  await expect(setup.getByRole('button', { name: /Confirm device|binding file/ })).toHaveCount(0);
  state = { state: 'online', label: 'WIN-TEST', fingerprint: fp };
  await expect(status).toHaveText('Connector online');
  await expect(instruction).toBeHidden();
  await expect(details).toBeHidden();
  await expect(warning).toBeHidden();
  await expect(setup.getByRole('button', { name: 'Open desktop' })).toBeVisible();
  expect(downloads).toBe(1);
  await setup.getByRole('button', { name: 'Close', exact: true }).click();
  const card = page.locator(`#rdp-card-${id}`);
  await expect(card.getByRole('button', { name: 'Open desktop', exact: true })).toHaveCount(1);
  await expect(card.locator('button[id^=rdp-peer-]')).toHaveCount(0);
  await card.getByRole('button', { name: 'Edit device' }).click();
  await expect(routes).toHaveValue(route);
  const configure = modal.getByRole('button', { name: 'WebRTC direct settings' });
  if (route === 'connector') {
    await expect(modal.locator('.rdp-connector-details').getByRole('button', { name: 'WebRTC direct settings' })).toBeVisible();
  } else {
    const group = modal.locator('.rdp-host-group');
    await expect(group.getByRole('button', { name: 'WebRTC direct settings' })).toBeVisible();
    const [field, shortcut] = await Promise.all([address.boundingBox(), configure.boundingBox()]);
    expect(shortcut!.y).toBeGreaterThanOrEqual(field!.y + field!.height - 1);
    expect(shortcut!.x + shortcut!.width).toBeLessThanOrEqual(field!.x + field!.width + 1);
    await address.fill('changed.example.com');
    await expect(configure).toBeDisabled();
    await address.fill(host);
    await expect(configure).toBeEnabled();
  }
  await configure.click();
  await expect(setup.getByText('Connector online')).toBeVisible();
  expect(downloads).toBe(1);
  if (route === 'connector') {
    const unlink = setup.getByRole('button', { name: 'Unlink connector' });
    const confirmation = page.getByRole('dialog', { name: 'Unlink connector' });
    await unlink.click();
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(unlinks).toBe(0);
    const stale = state;
    let releasePoll: (() => Promise<void>) | undefined;
    await page.route(`**/api/rdp/profiles/${id}/connector`, r => {
      releasePoll = () => r.fulfill({ json: stale });
    }, { times: 1 });
    await page.clock.fastForward(5100);
    await expect.poll(() => Boolean(releasePoll)).toBe(true);
    await unlink.click();
    await confirmation.getByRole('button', { name: 'Unlink connector' }).click();
    await expect(instruction).toBeVisible();
    await expect(expiry).toBeHidden();
    expect(unlinks).toBe(1);
    await releasePoll!();
    await page.clock.runFor(100);
    await expect(instruction).toBeVisible();
    await expect(unlink).toBeHidden();
  }
});

async function openWindowsEditor(page: Page) {
  const profile = {
    id, revision: 1, name: 'Office', tags: [], route: 'tunnel', host: 'office.example.com',
    hasAccessToken: true, hasLogin: true, fingerprint: null,
  };
  await page.route('**/api/config', r => r.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github',
    rdpEnabled: true, rdpConnectorEnabled: true, rdpConnectorPreview: true,
  } }));
  await page.route('**/api/auth/me', r => r.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: null } }));
  await page.route('**/api/servers', r => r.fulfill({ json: [] }));
  await page.route('**/api/rdp/profiles', r => r.request().method() === 'GET'
    ? r.fulfill({ json: { profiles: [{ ...profile, connector: { state: 'online', label: 'WIN', fingerprint: 'a'.repeat(64) } }] } })
    : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}/login-identity`, r => r.request().method() === 'POST'
    ? r.fulfill({ json: { revision: profile.revision, username: 'Administrator', domain: '' } }) : r.fallback());
  const edits: Record<string, unknown>[] = [];
  await page.route(`**/api/rdp/profiles/${id}`, r => {
    if (r.request().method() !== 'PUT') return r.fallback();
    const body = r.request().postDataJSON();
    edits.push(body);
    const { login, accessId, accessSecret: _secret, ...fields } = body;
    // Expiry alone leaves revision at 1, but a name or credential edit increments it.
    const changed = login || accessId !== undefined || fields.name !== profile.name || JSON.stringify(fields.tags) !== JSON.stringify(profile.tags);
    Object.assign(profile, fields, { revision: profile.revision + (changed ? 1 : 0) });
    return r.fulfill({ json: profile }); // PUT has no connector presence snapshot.
  });
  await page.goto('/?lang=en-US');
  const card = page.locator(`#rdp-card-${id}`);
  const modal = page.locator('#server-modal');
  const edit = async () => {
    await card.getByRole('button', { name: 'Edit device' }).click();
    await expect(modal.locator('#server-rdp-user')).toHaveValue('Administrator');
  };
  await edit();
  return { card, modal, edits, edit, submit: modal.locator('#server-submit-btn'), setup: page.locator('.rdp-connector-dialog') };
}

test('Windows card edits return to the list; replacing login waits for live presence without flashing setup', async ({ page }) => {
  let release!: () => void;
  const presence = new Promise<void>(resolve => { release = resolve; });
  let checks = 0;
  await page.route(`**/api/rdp/profiles/${id}/connector`, async r => {
    if (r.request().method() !== 'GET') return r.fallback();
    checks++;
    await presence;
    await r.fulfill({ json: { state: 'online', label: 'WIN', fingerprint: 'a'.repeat(64) } });
  });
  const { card, modal, edits, edit, submit, setup } = await openWindowsEditor(page);
  await modal.locator('#server-rdp-expiry-date').fill('2099-11-23');
  await submit.click();
  await expect(modal).toBeHidden();
  await expect(setup).toHaveCount(0);
  await edit();
  await expect(modal.locator('#server-rdp-expiry-date')).toHaveValue('2099-11-23');
  await modal.locator('#server-rdp-name').fill('Studio');
  await modal.locator('#server-rdp-tags').fill('Design');
  await modal.locator('#server-rdp-host').fill(' OFFICE.example.com ');
  await expect(modal.getByText(/disconnect active CloudSSH desktops/)).toBeHidden();
  await submit.click();
  await expect(card).toContainText('Studio');
  await expect(card).toContainText('Design');
  await expect(setup).toHaveCount(0);
  expect(checks).toBe(0);
  expect(edits).toHaveLength(2);
  for (const edit of edits) expect(edit).not.toHaveProperty('login');

  await edit();
  await modal.locator('#server-rdp-password').fill('new-password');
  await submit.click();
  await expect(setup.getByRole('status')).toHaveText('Checking connector status…');
  await expect(setup.locator('.app-loading-spinner')).toBeVisible();
  await expect(setup.locator('.rdp-connector-actions, .rdp-connector-preview, .rdp-connector-help')).toHaveCount(0);
  await expect(setup.getByText(/extract the entire ZIP/)).toHaveCount(0);
  expect(edits[2]).toMatchObject({ revision: 2, login: { password: 'new-password' } });
  const original = await setup.elementHandle();
  release();
  await expect(setup.getByRole('status')).toHaveText('Connector online');
  await expect(setup.getByRole('button', { name: 'Open desktop' })).toBeVisible();
  await expect(setup.getByRole('button', { name: /Download/ })).toHaveCount(0);
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
});

test('Windows token changes never guess unbound on a failed status check; retry can reveal setup', async ({ page }) => {
  let checks = 0;
  await page.route(`**/api/rdp/profiles/${id}/connector`, r => {
    if (r.request().method() !== 'GET') return r.fallback();
    if (++checks === 1) return r.fulfill({ status: 503, json: { error: 'unavailable' } });
    if (checks === 2) return r.fulfill({ json: { state: 'unknown' } });
    return r.fulfill({ json: { state: 'unbound' } });
  });
  const { modal, edits, submit, setup } = await openWindowsEditor(page);
  await modal.getByLabel('Clear saved token').check();
  await submit.click();
  for (const count of [1, 2]) {
    await expect.poll(() => checks).toBe(count);
    await expect(setup.getByRole('alert')).toContainText('Could not check connector status');
    await expect(setup.getByRole('button', { name: /Download|Open desktop|Unlink/ })).toHaveCount(0);
    await setup.getByRole('button', { name: 'Retry' }).click();
  }
  await expect(setup.getByRole('button', { name: 'Download and link this device' })).toBeVisible();
  await expect(setup.getByRole('alert')).toBeEmpty();
  expect(edits).toHaveLength(1);
  expect(edits[0]).toMatchObject({ accessId: '', accessSecret: '' });
  expect(edits[0]).not.toHaveProperty('login');
});

test('Windows uses the shared add-server dialog and the main server grid', async ({ page }) => {
  await page.route('**/api/config', route => route.request().method() === 'GET' ? route.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true,
  } }) : route.fallback());
  await page.route('**/api/auth/me', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: null } }) : route.fallback());
  await page.route('**/api/servers', route => route.request().method() === 'GET' ? route.fulfill({ json: [ssh] }) : route.fallback());
  let profiles: Record<string, unknown>[] = [];
  let saved: Record<string, unknown> | undefined;
  let portEdit: Record<string, unknown> | undefined;
  await page.route('**/api/rdp/profiles', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { profiles } });
    if (route.request().method() === 'POST') {
      saved = route.request().postDataJSON() as Record<string, unknown>;
      const { login: _login, ...metadata } = saved;
      profiles = [{ ...metadata, id, revision: 1, hasAccessToken: false, hasLogin: true }];
      return route.fulfill({ status: 201, json: profiles[0] });
    }
    return route.fallback();
  });
  await page.route(`**/api/rdp/profiles/${id}/login-identity`, r => r.request().method() === 'POST' ? r.fulfill({ json: { revision: 1, username: 'custom-user', domain: 'WORK' } }) : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}`, route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      if (body.port === 54321) {
        portEdit = body;
        profiles = [{ ...profiles[0], port: body.port, revision: 2 }];
        return route.fulfill({ json: profiles[0] });
      }
      expect(body).toMatchObject({ name: 'Renamed device', port: 53389, revision: 1 });
      expect(body).not.toHaveProperty('login');
      return route.fulfill({ status: 409, json: { code: 'profile_changed', detail: 'never render this detail' } });
    }
    if (route.request().method() !== 'DELETE') return route.fallback();
    profiles = [];
    return route.fulfill({ json: { success: true } });
  });
  await page.goto('/?lang=en-US');
  await expect(page.locator('#server-grid')).toContainText('Linux workstation');
  await expect(page.getByRole('button', { name: 'Add remote desktop' })).toHaveCount(0);
  await page.locator('#add-server-btn').click();
  const modal = page.locator('#server-modal');
  const linux = modal.getByRole('button', { name: 'Linux', exact: true });
  const windows = modal.getByRole('button', { name: 'Windows Server' });
  await expect(linux).toHaveAttribute('aria-pressed', 'true');
  const switcherWidth = (await modal.locator('#server-kind-switch').boundingBox())!.width;
  const fieldsWidth = (await modal.locator('.server-modal-fields').boundingBox())!.width;
  expect(switcherWidth / fieldsWidth).toBeGreaterThan(0.97);
  expect((await linux.boundingBox())!.width).toBeCloseTo((await windows.boundingBox())!.width, 0);
  await expect(modal.locator('#server-rdp-fields')).toBeHidden();
  await modal.locator('#server-name').fill('SSH draft');
  await windows.click();
  await expect(windows).toHaveAttribute('aria-pressed', 'true');
  await expect(modal.locator('#server-ssh-fields')).toBeHidden();
  await expect(modal.locator('#server-name')).toBeDisabled();
  const rdp = modal.locator('#server-rdp-fields');
  const port = rdp.getByRole('spinbutton', { name: 'Port', exact: true });
  const portInput = rdp.locator('#server-rdp-port');
  await expect(port).toHaveValue('3389');
  await expect(port).toHaveAttribute('min', '1');
  await expect(port).toHaveAttribute('max', '65535');
  for (const [field, glyph, label] of [['name', 'label', 'Device name'], ['user', 'person', 'Username'], ['password', 'key', 'Password']]) {
    const icon = rdp.locator(`label[for="server-rdp-${field}"] .material-symbols-outlined[aria-hidden="true"]`);
    await expect(icon).toBeVisible();
    await expect(icon).toHaveText(glyph);
    await expect(icon).toHaveCSS('font-size', '16px');
    await expect(rdp.locator(`#server-rdp-${field}`)).toHaveAccessibleName(label);
  }
  const hostBox = (await rdp.locator('#server-rdp-host').boundingBox())!;
  const portBox = (await port.boundingBox())!;
  if (await page.evaluate(() => matchMedia('(min-width:480px)').matches)) expect(portBox.x).toBeGreaterThan(hostBox.x + hostBox.width);
  else expect(portBox.y).toBeGreaterThan(hostBox.y + hostBox.height);
  await port.fill('53389');
  await modal.getByLabel('Device name').fill('Windows workstation');
  await modal.getByLabel('Connection route').selectOption('tunnel');
  await expect(portInput).toBeHidden();
  await expect(portInput).toBeDisabled();
  await expect(portInput).not.toHaveAttribute('required');
  await expect(rdp.locator('.rdp-host-group')).toHaveClass(/ssh-host-field-wide/);
  const clientSecret = modal.getByLabel('Client Secret', { exact: true });
  await expect(clientSecret).toBeVisible();
  await modal.getByLabel('Connection route').selectOption('direct');
  await expect(clientSecret).toBeHidden();
  await expect(port).toHaveValue('53389'); // Switching routes keeps the direct draft, not a Tunnel port.
  await linux.click();
  await expect(portInput).toBeDisabled();
  await expect(modal.locator('#server-port')).toHaveValue('22');
  await expect(modal.locator('#server-name')).toHaveValue('SSH draft');
  await windows.click();
  await expect(modal.getByLabel('Device name')).toHaveValue('Windows workstation');
  await modal.getByLabel('IP address or hostname').fill('93.184.215.14');
  await expect(modal.getByText('On your first connection, check and confirm the Windows certificate.')).toHaveCount(0);
  await modal.locator('#server-rdp-tags').fill('Office, Office, Windows');
  await expect(modal.getByLabel(/fingerprint/i)).toHaveCount(0);
  await expect(modal.locator('#server-rdp-remember')).toHaveCount(0);
  await expect(modal.locator('#server-rdp-user')).toHaveValue('Administrator');
  await modal.locator('#server-submit-btn').click();
  expect(saved).toBeUndefined();
  await modal.locator('#server-rdp-user').fill('custom-user');
  await modal.locator('#server-rdp-domain').fill('WORK');
  await modal.locator('#server-rdp-password').fill('synthetic');
  for (const invalid of ['0', '65536', '3389.5', '443']) {
    await port.fill(invalid);
    expect(await port.evaluate((el: HTMLInputElement) => el.validity.valid)).toBe(false);
    await modal.locator('#server-submit-btn').click();
    expect(saved).toBeUndefined();
  }
  await port.fill('53389');
  await modal.locator('#server-submit-btn').click();
  const card = page.locator(`#server-grid #rdp-card-${id}`);
  await expect(card.getByRole('button', { name: 'Open desktop' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Click to copy full IP address' })).toHaveText('93.184.*.*:53389');
  expect(saved).toEqual({ name: 'Windows workstation', route: 'direct', host: '93.184.215.14', port: 53389, tags: ['Office', 'Windows'], login: { username: 'custom-user', domain: 'WORK', password: 'synthetic' } });
  await expect(card).toContainText('Office');
  await page.locator('#server-tag-filter').selectOption('Office');
  await expect(card).toBeVisible();
  await expect(page.locator('#server-grid')).not.toContainText('Linux workstation');
  await card.getByRole('button', { name: 'Edit device' }).click();
  await expect(modal.getByLabel('Device name')).toHaveValue('Windows workstation');
  await expect(modal.locator('#server-rdp-user')).toHaveValue('custom-user');
  await expect(modal.locator('#server-rdp-domain')).toHaveValue('WORK');
  await expect(port).toHaveValue('53389');
  await expect(modal.locator('#server-rdp-password')).toHaveValue('');
  await expect(modal.locator('#server-rdp-password')).not.toHaveAttribute('required');
  const submit = modal.locator('#server-submit-btn');
  await expect(submit).toBeDisabled();
  await modal.getByLabel('Device name').fill('Windows workstation ');
  await modal.locator('#server-rdp-tags').fill('Office， Windows, Office');
  await expect(submit).toBeDisabled();
  await page.locator('#server-form').evaluate(form => (form as HTMLFormElement).requestSubmit());
  await expect(modal).toBeVisible();
  await modal.getByLabel('Device name').fill('Renamed device');
  await expect(submit).toBeEnabled();
  await expect(modal.getByText(/disconnect active CloudSSH desktops/)).toBeHidden();
  await submit.click();
  await expect(page.getByText(/Device settings changed/)).toBeVisible();
  await expect(page.getByText('never render this detail')).toHaveCount(0);
  // On a narrow screen the dismissible notification overlaps the next save action.
  await page.getByRole('alert').filter({ hasText: /Device settings changed/ }).getByRole('button').click();
  await modal.getByLabel('Device name').fill('Windows workstation');
  await modal.locator('#server-rdp-password').fill('replacement');
  await expect(modal.getByText(/disconnect active CloudSSH desktops/)).toBeVisible();
  await expect(submit).toBeEnabled();
  await modal.locator('#server-rdp-password').fill('');
  await expect(submit).toBeDisabled();
  await modal.locator('#server-rdp-user').fill('different-user');
  await expect(modal.locator('#server-rdp-password')).toHaveAttribute('required');
  await expect(windows).toBeHidden();
  await modal.locator('#server-rdp-user').fill('custom-user');
  await port.fill('54321');
  await expect(modal.locator('#server-rdp-password')).toHaveAttribute('required');
  await submit.click();
  expect(portEdit).toBeUndefined();
  await port.fill('53389');
  await expect(submit).toBeDisabled();
  await expect(modal.locator('#server-rdp-password')).not.toHaveAttribute('required');
  await port.fill('54321');
  await modal.locator('#server-rdp-password').fill('new-endpoint');
  await submit.click();
  await expect(card.getByRole('button', { name: 'Click to copy full IP address' })).toHaveText('93.184.*.*:54321');
  expect(portEdit).toMatchObject({ port: 54321, revision: 1, login: { password: 'new-endpoint' } });
  await card.getByRole('button', { name: 'Delete device' }).click();
  await page.getByRole('dialog', { name: 'Delete device' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.locator('#add-server-btn').click();
  await expect(linux).toHaveAttribute('aria-pressed', 'true');
  await windows.click();
  await expect(port).toHaveValue('3389');
  await port.fill('65536'); // A stale invalid direct draft must not block or enter a Tunnel save.
  await rdp.getByLabel('Connection route').selectOption('tunnel');
  await rdp.getByLabel('Device name').fill('Tunnel');
  await rdp.locator('#server-rdp-host').fill('rdp.example.com');
  await rdp.locator('#server-rdp-password').fill('tunnel-example');
  await submit.click();
  await expect(card.getByRole('button', { name: 'Click to copy full hostname' })).toHaveText('rdp.example.com');
  expect(saved).toMatchObject({ route: 'tunnel', host: 'rdp.example.com' });
  expect(saved).not.toHaveProperty('port');
});

test('Windows supports canonical public direct hostname and IPv6 endpoints', async ({ page }) => {
  await page.route('**/api/config', r => r.request().method() === 'GET' ? r.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true,
  } }) : r.fallback());
  await page.route('**/api/auth/me', r => r.request().method() === 'GET' ? r.fulfill({ json: {
    id: 1, github_id: 42, username: 'tester', avatar_url: null,
  } }) : r.fallback());
  await page.route('**/api/servers', r => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : r.fallback());
  let saved: Record<string, unknown> | undefined;
  const profiles: Record<string, unknown>[] = [];
  const ids = [id, id2];
  await page.route('**/api/rdp/profiles', r => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { profiles } });
    if (r.request().method() !== 'POST') return r.fallback();
    saved = r.request().postDataJSON();
    const { login: _login, ...metadata } = saved!;
    const created = { ...metadata, id: ids[profiles.length], revision: 1, hasAccessToken: false, hasLogin: true };
    profiles.push(created);
    return r.fulfill({ status: 201, json: created });
  });
  for (const cid of ids) {
    await page.route(`**/api/rdp/profiles/${cid}/login-identity`, r => r.request().method() === 'POST'
      ? r.fulfill({ json: { revision: 1, username: 'Administrator', domain: '' } }) : r.fallback());
  }
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { document.body.dataset.copiedHost = text; } } });
  });
  await page.goto('/?lang=en-US');
  const modal = page.locator('#server-modal');
  const address = modal.getByRole('textbox', { name: 'IP address or hostname' });
  const password = modal.locator('#server-rdp-password');
  const submit = modal.locator('#server-submit-btn');

  for (const [idx, item] of ([
    { input: ' RDP.Example.COM. ', host: 'rdp.example.com', alternate: 'Rdp.Example.Com', badge: 'rdp.example.com:53389', copyLabel: 'Click to copy full hostname' },
    { input: '[2600:0001:ABCD::1]', host: '2600:1:abcd::1', alternate: '2600:1:ABCD:0:0:0:0:1', badge: '[2600:1:…]:53389', copyLabel: 'Click to copy full IP address' },
  ] as const).entries()) {
    saved = undefined;
    await page.locator('#add-server-btn').click();
    await modal.getByRole('button', { name: 'Windows Server' }).click();
    await modal.getByLabel('Device name').fill(`Dual-stack ${idx + 1}`);
    await password.fill('synthetic');
    await modal.getByRole('spinbutton', { name: 'Port', exact: true }).fill('53389');
    if (idx === 0) {
      for (const invalid of ['127.0.0.1', 'fd00::1', 'rdp.example.com:3389']) {
        await address.fill(invalid);
        expect(await address.evaluate((el: HTMLInputElement) => el.validationMessage)).toContain('Enter a public IPv4 address');
        await submit.click();
        expect(saved).toBeUndefined();
      }
    }
    await address.fill(item.input);
    await submit.click();
    const card = page.locator(`#rdp-card-${ids[idx]}`);
    const copy = card.getByRole('button', { name: item.copyLabel });
    await expect(copy).toHaveText(item.badge);
    expect(saved).toMatchObject({ host: item.host, port: 53389, route: 'direct' });
    await copy.click();
    await expect(page.locator('body')).toHaveAttribute('data-copied-host', item.host);
    await card.getByRole('button', { name: 'Edit device' }).click();
    await expect(address).toHaveValue(item.host);
    await expect(modal.locator('#server-rdp-user')).toHaveValue('Administrator');
    await address.fill(item.alternate);
    await expect(submit).toBeDisabled();
    await expect(password).not.toHaveAttribute('required');
    await address.fill('another.example.net');
    await expect(submit).toBeEnabled();
    await expect(password).toHaveAttribute('required');
    await page.locator('#modal-close-btn').click();
  }
});

test('the themed workspace stays in the current tab and a saved login is released only on connect', async ({ page, context, browserName }) => {
  const profile = { id, name: 'Office Windows', revision: 4, tags: [], host: '8.8.8.8', route: 'direct', hasLogin: true, fingerprint: 'ab'.repeat(32) };
  const get = (path: string, json: unknown) => page.route(path, r => r.request().method() === 'GET' ? r.fulfill({ json }) : r.fallback());
  await get('**/api/config', { turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true });
  await get('**/api/auth/me', { id: 1, github_id: 42, username: 'tester', avatar_url: null });
  let released = 0;
  const now = Date.now();
  const username = 'Ops <User>';
  await get('**/api/servers', [{ ...ssh, last_connected_at: now - 60000 }]);
  await page.route('**/api/rdp/profiles', r => r.request().method() === 'GET' ? r.fulfill({ json: { profiles: [
    { ...profile, username, last_connected_at: released ? now : null },
    { ...profile, id: '12345678-1234-1234-1234-123456789abd', name: 'Legacy', route: 'tunnel', host: 'office.example.com', hasLogin: false, username: null, last_connected_at: null },
  ] } }) : r.fallback());
  await get(`**/api/rdp/profiles/${id}`, profile);
  const asset = (name: string) => readFileSync(`${__dirname}/../../src/worker/rdp-client/${name}.rdp-text`, 'utf8');
  const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
  await page.route('**/?lang=en-US', async r => {
    const response = await r.fetch();
    return r.fulfill({ response, headers: { ...response.headers(), ...isolation } });
  });
  await page.route(`**/rdp/${id}/client`, r => r.fulfill({ contentType: 'text/html', headers: isolation, body: asset('index') }));
  await page.route('**/rdp/assets/desktop.js', r => r.fulfill({ contentType: 'text/javascript', body: asset('desktop') }));
  await page.route('**/rdp/assets/rdp-socket.js', r => r.fulfill({ contentType: 'text/javascript', body: `window.createCloudSshRdpSocket = () => ({ probe() { this.onRelayRtt(24); }, takeReceiveBacklog() { return 8192; }, reportDesktopReady() { this.onDesktopRecorded(); }, close() { sessionStorage.setItem('test-rdp-closed', 'yes'); } })` }));
  await page.route('**/rdp/assets/sdl-freerdp.wasm', r => r.fulfill({ contentType: 'application/wasm', body: Buffer.from([0,97,115,109,1,0,0,0]) }));
  await page.route('**/rdp/assets/sdl-freerdp.js', r => r.fulfill({ contentType: 'text/javascript', body: `
    const m = window.Module;
    m.FS = { mkdirTree() {}, writeFile() {} };
    m.callMain = args => {
      document.documentElement.dataset.loginOk = String(args.includes('/u:test-user') && m.takeWindowsPassword() === 'synthetic' && !m.takeWindowsPassword());
      document.documentElement.dataset.targets = args.filter(a => a.startsWith('/v:') || a.startsWith('/server-name:')).join(' ');
      const stage = document.getElementById('stage');
      document.documentElement.dataset.initialViewport = '/size:' + (stage.clientWidth & ~1) + 'x' + (stage.clientHeight & ~1);
      document.documentElement.dataset.size = args.find(a => a.startsWith('/size:'));
      document.documentElement.dataset.dynamic = String(args.includes('/dynamic-resolution'));
      window.addEventListener('resize', () => {
        document.documentElement.dataset.requestedWidth = stage.style.getPropertyValue('--desktop-width');
        document.documentElement.dataset.requestedHeight = stage.style.getPropertyValue('--desktop-height');
      });
      m.createRdpSocket(m.websocket.url);
      m._cloudssh_take_rdp_rtt = () => 83;
      m.onWindowsFirstFrame();
    }; m.onRuntimeInitialized();` }));
  await page.route(`**/api/rdp/profiles/${id}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    expect(r.request().headers()['x-cloudssh-rdp-saved-revision']).toBe('4');
    released++;
    return r.fulfill({ json: await connectReply(r.request(), '1'.repeat(64), 4, { ...syntheticLogin, username: 'test-user' }) });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { document.body.dataset.copiedHost = value; },
    } });
    // This case uses a stub WASM. Mobile WebKit's HTTP test context can lack SAB even with real COOP/COEP.
    if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
  });
  await page.goto('/?lang=en-US');
  const card = page.getByRole('button', { name: 'Open desktop' });
  await expect(card).toBeVisible();
  const firstCard = page.locator('#server-grid .server-card-title').first();
  await expect(firstCard).toHaveText('Linux workstation');
  const windowsCard = page.locator(`#rdp-card-${id}`);
  const direct = windowsCard.getByRole('button', { name: 'Click to copy full IP address' });
  await expect(windowsCard.locator('.server-card-meta-row').first()).toContainText('Host');
  await expect(direct).toHaveText('8.8.*.*:3389');
  await direct.click();
  await expect(page.locator('body')).toHaveAttribute('data-copied-host', '8.8.8.8');
  const tunnel = page.locator('.server-card').filter({ hasText: 'Legacy' }).getByRole('button', { name: 'Click to copy full hostname' });
  await expect(tunnel).toHaveText('office.example.com');
  await tunnel.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-copied-host', 'office.example.com');
  expect(released).toBe(0);
  const search = page.locator('#server-search');
  await search.fill('ops <user>');
  await expect(firstCard).toHaveText('Office Windows');
  await expect(page.locator(`#rdp-card-${id}`)).toContainText(username);
  await expect(page.locator(`#rdp-card-${id}`)).toContainText('No record yet');
  await search.fill('');
  await page.getByRole('button', { name: 'Complete setup' }).click();
  await expect(page.locator('#server-modal #server-rdp-user')).toHaveValue('Administrator');
  await expect(page.locator('#server-modal #server-rdp-password')).toHaveAttribute('required');
  await page.locator('#modal-close-btn').click();
  expect(released).toBe(0);
  // Keep an offline SSH tab behind the workspace so its global Esc shortcut would be active.
  await page.evaluate(async () => {
    const path = '/src/main.ts';
    (await import(path)).getTabManager().createTab('Background SSH');
  });
  const redundant: string[] = [];
  page.on('request', req => {
    if (/\/api\/(?:config|servers)$/.test(req.url()) || (req.isNavigationRequest() && req.frame() === page.mainFrame())) redundant.push(req.url());
  });
  await search.fill('ops <user>');
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  await card.click(); // Keep the original authenticated page and its DOM alive.
  await expect(page).toHaveURL(new RegExp(`/rdp/${id}$`));
  const workspace = page.locator('.rdp-workspace[open]');
  const frame = workspace.frameLocator('iframe');
  await expect.poll(() => frame.locator('html').evaluate(() => [window.crossOriginIsolated, window.isSecureContext])).toEqual([true, true]);
  await expect(frame.locator('html')).toHaveAttribute('data-login-ok', 'true');
  await expect(frame.locator('html')).toHaveAttribute('data-targets', '/v:127.0.0.1:3389 /server-name:8.8.8.8');
  await expect(page.locator('#app-loading')).toHaveCount(0);
  expect(redundant).toEqual([]);
  await expect(frame.locator('html')).toHaveAttribute('data-dynamic', 'true');
  const stage = frame.locator('#stage');
  // Measure the initial viewport at callMain, not after the status line changes on first paint.
  await expect(frame.locator('html')).toHaveAttribute('data-size', (await frame.locator('html').getAttribute('data-initial-viewport'))!);
  await expect(frame.locator('form,input,#connect')).toHaveCount(0);
  const meter = workspace.locator('.rdp-latency > summary');
  const metrics = workspace.locator('.rdp-latency-panel');
  await expect(meter).toHaveText('Relay 24 ms');
  await expect(metrics).toBeHidden();
  await expect(frame.locator('.status-row')).toHaveCount(0);
  expect(await frame.locator('html').evaluate(e => e.style.getPropertyValue('--accent').trim())).toBe(await page.locator('body').evaluate(e => getComputedStyle(e).getPropertyValue('--accent').trim()));
  await page.setViewportSize({ width: 960, height: 700 });
  await expect.poll(() => stage.evaluate(e => e.clientWidth)).toBe(960);
  const toolbar = workspace.locator('header');
  const resolution = toolbar.getByRole('combobox', { name: 'Full-screen desktop resolution', includeHidden: true });
  await expect(resolution).toBeHidden();
  await expect(toolbar.getByRole('heading')).toHaveText('Remote Desktop · Office Windows');
  await expect(toolbar.locator(':scope > button')).toHaveText(['Full screen', 'Back']);
  // The certificate prompt has a heading; the desktop frame still has no toolbar of its own.
  await expect(frame.locator('header:not(#certificate header)')).toHaveCount(0);
  const full = toolbar.getByRole('button', { name: 'Full screen' });
  const inFullscreen = () => page.evaluate(() => document.fullscreenElement !== null);
  expect(await inFullscreen()).toBe(false);
  const canvas = frame.locator('#canvas');
  await test.step('first frame takes keyboard input without an activation click', async () => {
    await expect(canvas).toBeFocused();
    await canvas.evaluate((el: HTMLCanvasElement) => {
      for (const type of ['keydown', 'keyup'] as const) el.addEventListener(type, e => {
        el.dataset.keys = (el.dataset.keys ?? '') + `${type}:${e.code};`;
      });
    });
    await page.keyboard.press('Enter');
    await page.keyboard.down('ShiftRight');
    await page.keyboard.press('KeyD');
    await page.keyboard.up('ShiftRight');
    await expect(canvas).toHaveAttribute('data-keys', 'keydown:Enter;keyup:Enter;keydown:ShiftRight;keydown:KeyD;keyup:KeyD;keyup:ShiftRight;');
    await expect(workspace).toBeVisible();
  });
  await test.step('latency details stay accessible on narrow screens without resizing the desktop', async () => {
    await page.setViewportSize({ width: 320, height: 700 });
    // Wait for the client frame's debounced viewport layout so #canvas stops shrinking mid-click.
    await expect.poll(() => stage.evaluate(e => getComputedStyle(e).getPropertyValue('--desktop-width').trim())).toBe('320px');
    const viewport = workspace.locator('.rdp-viewport');
    const before = (await viewport.boundingBox())!;
    await meter.press('Enter');
    await expect(metrics).toBeVisible();
    await expect(metrics.locator('[data-metric="channel"] dd')).toHaveText('24 ms');
    await expect(metrics.locator('[data-metric="rdp"] dd')).toHaveText('83 ms');
    await expect(metrics.locator('[data-metric="link"]')).toBeHidden();
    await expect(metrics.locator('[data-metric="receive"] dd')).toHaveText('8 KiB');
    const panel = (await metrics.boundingBox())!;
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width).toBeLessThanOrEqual(320);
    expect(await viewport.boundingBox()).toEqual(before);
    await meter.press('Escape');
    await expect(metrics).toBeHidden();
    await meter.click();
    await expect(metrics).toBeVisible();
    const canvasBox = (await canvas.boundingBox())!;
    const clickOffsetY = Math.max(1, Math.floor(canvasBox.height - 12));
    expect(canvasBox.y + clickOffsetY).toBeGreaterThan(panel.y + panel.height);
    await canvas.click({ position: { x: 12, y: clickOffsetY } });
    await expect(metrics).toBeHidden();
    await page.setViewportSize({ width: 960, height: 700 });
    await expect.poll(() => stage.evaluate(e => e.clientWidth)).toBe(960);
  });
  await test.step('a desktop right-click cancels only the browser menu', async () => {
    await canvas.evaluate((el: HTMLCanvasElement) => {
      el.dataset.rightButtons = '';
      for (const type of ['mousedown', 'mouseup'] as const) {
        el.addEventListener(type, e => { if (e.button === 2) el.dataset.rightButtons += `${type};`; });
      }
      el.addEventListener('contextmenu', e => { el.dataset.menuCanceled = String(e.defaultPrevented); }, { once: true });
    });
    await canvas.click({ button: 'right' });
    await expect(canvas).toHaveAttribute('data-right-buttons', 'mousedown;mouseup;');
    await expect(canvas).toHaveAttribute('data-menu-canceled', 'true');
    // Fingerprint text is inside the same iframe but must keep its normal copy/context menu.
    expect(await frame.locator('#certificate-fingerprint').evaluate(el =>
      el.dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })),
    )).toBe(true);
  });
  await test.step('side buttons keep their remote input without navigating browser history', async () => {
    // Check the scope even on engines without trusted X1/X2 injection.
    const mouseups = await canvas.evaluate(el => [0, 1, 2, 3, 4].map(button =>
      el.dispatchEvent(new MouseEvent('mouseup', { button, bubbles: true, cancelable: true })),
    ));
    expect(mouseups).toEqual([true, true, true, false, false]);
    expect(await toolbar.evaluate(el => el.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true })))).toBe(true);
    if (browserName !== 'chromium') return;
    await canvas.evaluate((el: HTMLCanvasElement) => {
      for (const type of ['pointerdown', 'pointerup'] as const) el.addEventListener(type, e => {
        el.dataset.sideButtons = (el.dataset.sideButtons ?? '') + `${type}:${e.button};`;
      });
    });
    const cdp = await context.newCDPSession(page);
    try {
      const box = (await canvas.boundingBox())!;
      for (const button of ['back', 'forward'] as const) {
        const pos = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2), button, clickCount: 1 };
        await cdp.send('Input.dispatchMouseEvent', { ...pos, type: 'mousePressed', buttons: button === 'back' ? 8 : 16 });
        await cdp.send('Input.dispatchMouseEvent', { ...pos, type: 'mouseReleased', buttons: 0 });
      }
    } finally { await cdp.detach(); }
    await expect(canvas).toHaveAttribute('data-side-buttons', 'pointerdown:3;pointerup:3;pointerdown:4;pointerup:4;');
    await expect(page).toHaveURL(new RegExp(`/rdp/${id}$`));
  });
  // The local toolbar must not give the global SSH shortcut access to the background view.
  await toolbar.getByRole('button', { name: 'Back' }).press('Escape');
  await expect(workspace).toBeVisible();
  await expect(page.locator('#terminal-section')).toBeHidden();
  await canvas.click(); // Activating the desktop is not opting in to display fullscreen.
  expect(await inFullscreen()).toBe(false);
  const frameSize = () => stage.evaluate(e => [innerWidth, innerHeight, e.clientWidth, e.clientHeight]);
  const initialSize = await frameSize();
  const fullscreenSupported = await page.evaluate(() => !!document.fullscreenEnabled);
  if (fullscreenSupported) {
    await expect(full).toBeEnabled();
    expect(await stage.evaluate(() => !!document.fullscreenEnabled)).toBe(false); // WASM cannot request it.
    const exit = toolbar.getByRole('button', { name: 'Exit full screen' });
    for (const how of ['button', 'browser', 'back']) {
      await full.click();
      await expect.poll(() => workspace.locator('.rdp-shell').evaluate(e => document.fullscreenElement === e)).toBe(true);
      await expect(exit).toBeVisible();
      await expect(canvas).toBeFocused();
      await page.keyboard.press('Enter'); // Input for Windows, not a second toolbar toggle.
      expect(await inFullscreen()).toBe(true);
      expect(await frameSize()).toEqual(initialSize);
      await expect(workspace.locator('header .rdp-latency')).toBeVisible();
      expect(await stage.evaluate(e => e.getBoundingClientRect().top)).toBe(0);
      const headerRect = (await toolbar.boundingBox())!;
      const viewport = workspace.locator('.rdp-viewport');
      expect(Math.abs((await viewport.boundingBox())!.y - headerRect.y - headerRect.height)).toBeLessThan(2);
      await expectFullscreenFit(page);
      expect(headerRect.height).toBeLessThanOrEqual(await page.evaluate(() => matchMedia('(pointer: fine)').matches ? 34 : 48));
      if (how === 'back') break; // Back must end the live session even from fullscreen.
      if (how === 'button') {
        await meter.click();
        await expect(metrics).toBeVisible();
        expect(await frameSize()).toEqual(initialSize);
        await meter.click();
        await expect(metrics).toBeHidden();
        // CDP cannot resize a fullscreen OS window. Simulate wide and tall display areas inside it.
        // Also model a fixed-resolution canvas already letterboxed inside its document.
        const canvas = frame.locator('#canvas');
        await canvas.evaluate(e => { e.style.setProperty('width', '70%', 'important'); e.style.setProperty('height', '62%', 'important'); });
        for (const [width, height] of [['62%', '80%'], ['96%', '52%']]) {
          await viewport.evaluate((e, [w, h]) => { e.style.flex = 'none'; e.style.width = w; e.style.height = h; }, [width, height]);
          await expectFullscreenFit(page, true);
          expect(await frameSize()).toEqual(initialSize);
        }
        await canvas.evaluate(e => { e.style.removeProperty('width'); e.style.removeProperty('height'); });
        await viewport.evaluate(e => { e.style.removeProperty('flex'); e.style.removeProperty('width'); e.style.removeProperty('height'); });
        await expect(resolution).toBeHidden(); // No requests or selector until DISP is negotiated.
        await expect(frame.locator('html')).not.toHaveAttribute('data-requested-width');
        await stage.evaluate(() => (window as unknown as { Module: { onWindowsDisplayControl(): void } }).Module.onWindowsDisplayControl());
        await expect(resolution).toHaveValue('local');
        await expect(frame.locator('html')).toHaveAttribute('data-requested-width', '960px');
        await resolution.selectOption('fit');
        const setArea = (w: number, h: number) => viewport.evaluate((e, [width, height]) => {
          e.style.flex = 'none'; e.style.width = `${width}px`; e.style.height = `${height}px`;
        }, [w, h]);
        for (const [w, h] of [[701, 401], [801, 451]]) {
          await setArea(w, h);
          await expect(frame.locator('html')).toHaveAttribute('data-requested-width', `${w - 1}px`);
          await expect(frame.locator('html')).toHaveAttribute('data-requested-height', `${h - 1}px`);
          await expectFullscreenFit(page, true);
        }
        await resolution.selectOption('720p');
        await expect(frame.locator('html')).toHaveAttribute('data-requested-width', '1280px');
        await expect(frame.locator('html')).toHaveAttribute('data-requested-height', '720px');
        await expectFullscreenFit(page, true);
        await resolution.selectOption('local');
        await expect(frame.locator('html')).toHaveAttribute('data-requested-width', '960px');
        await viewport.evaluate(e => { e.style.removeProperty('flex'); e.style.removeProperty('width'); e.style.removeProperty('height'); });
        await exit.click();
      } else {
        await expect(resolution).toHaveValue('local');
        await resolution.selectOption('1080p');
        await expect(frame.locator('html')).toHaveAttribute('data-requested-width', '1920px');
        await expect(frame.locator('html')).toHaveAttribute('data-requested-height', '1080px');
        await page.keyboard.press('Escape');
        // Headless engines need not bind a synthetic key to the OS fullscreen command.
        if (await inFullscreen()) await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
      }
      await expect(full).toBeVisible();
      await expect.poll(inFullscreen).toBe(false);
      await expect(resolution).toBeHidden();
      await expect(canvas).toBeFocused();
      await expect.poll(frameSize).toEqual(initialSize);
      await expect(frame.locator('html')).toHaveAttribute('data-requested-width', '960px');
      await expect(full).toBeEnabled();
      await expect.poll(() => workspace.locator('iframe').evaluate(e => e.style.getPropertyValue('--rdp-fill-transform'))).toBe('');
    }
  } else await expect(full).toBeDisabled();
  expect(context.pages()).toHaveLength(1);
  expect(released).toBe(1);
  await workspace.getByRole('button', { name: 'Back' }).click();
  await expect(workspace).toHaveCount(0);
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('test-rdp-closed'))).toBe('yes');
  expect(await inFullscreen()).toBe(false);
  await expect(page).toHaveURL(/\/\?lang=en-US$/);
  await expect(search).toHaveValue('ops <user>');
  expect(redundant).toEqual([]); // Neither entry nor return refetched config/list or navigated a document.
  await expect(firstCard).toHaveText('Office Windows');
  await expect(page.locator(`#rdp-card-${id}`)).not.toContainText('No record yet');
  await page.keyboard.press('Escape'); // The normal SSH shortcut works again after RDP closes.
  await expect(page.locator('#terminal-section')).toBeVisible();
  await page.goto(`/rdp/${id}`); // A pasted URL is not a second user-authorized connect action.
  await expect(card).toBeVisible();
  await expect(workspace).toHaveCount(0);
  expect(released).toBe(1);
});

test('browser Back closes the frame before checking ownership and cannot restore a different Access account', async ({ page }) => {
  let owner = 'first@example.test';
  let checks = 0, resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await page.route('**/api/config', r => r.request().method() === 'GET' ? r.fulfill({ json: { turnstileEnabled: false, githubAuthEnabled: false, githubAuthRequired: true, authMode: 'cf_access', rdpEnabled: true } }) : r.fallback());
  await page.route('**/api/auth/me', async r => {
    if (r.request().method() !== 'GET') return r.fallback();
    if (++checks === 2) await gate;
    return r.fulfill({ json: { id: 1, github_id: -2, username: owner, avatar_url: null } });
  });
  await page.route('**/api/servers', r => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : r.fallback());
  await page.route('**/api/rdp/profiles', r => r.request().method() === 'GET' ? r.fulfill({ json: { profiles: [{ id, name: owner, revision: 1, route: 'direct', host: '8.8.8.8', tags: [], hasLogin: true }] } }) : r.fallback());
  await page.route(`**/rdp/${id}/client`, r => r.fulfill({ contentType: 'text/html', body: '<p>Starting…</p><canvas id="canvas" tabindex="0"></canvas>' }));
  await page.addInitScript(() => Object.defineProperty(window, 'crossOriginIsolated', { value: true }));
  await page.goto('/?lang=en-US');
  await page.getByRole('button', { name: 'Open desktop' }).click();
  const runtime = page.locator('.rdp-workspace iframe');
  await expect(runtime).toBeVisible();
  const back = page.locator('.rdp-workspace').getByRole('button', { name: 'Back' });
  await back.focus();
  await runtime.evaluate(el => el.dispatchEvent(new Event('cloudssh-rdp-ready')));
  await expect(back).toBeFocused(); // Do not override a deliberate keyboard choice on first frame.
  owner = 'second@example.test'; // Same numeric sentinels; must check the full identity.
  await page.evaluate(() => history.back());
  try {
    await expect(page.locator('.rdp-workspace:modal')).toContainText('Returning to your servers');
    await expect(page.locator('.rdp-workspace iframe')).toHaveCount(0);
    expect(checks).toBe(2);
  } finally { resume(); }
  await expect(page.locator('.server-card-title')).toHaveText(owner);
  expect(checks).toBe(3); // Fresh bootstrap, never reveal the old account list.
});

test('isolated desktop entry hides the home loader before JS; Back also works before first frame', async ({ page }) => {
  const path = `/rdp/${id}`;
  await page.goto('/?lang=en-US');
  await page.evaluate(device => sessionStorage.setItem('cloudssh_rdp_open_once', JSON.stringify({ id: device, until: Date.now() + 30000 })), id);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await page.route('**/src/main.ts', async r => { await gate; await r.fallback(); });
  await page.route(`**${path}/client`, r => r.fulfill({ contentType: 'text/html', body: '<p>Waiting for desktop…</p>' }));
  await page.goto(path, { waitUntil: 'commit' });
  try {
    await expect(page.locator('html')).toHaveAttribute('data-rdp-entry', '');
    await expect(page.locator('#app-loading')).toBeAttached();
    await expect(page.locator('#app-loading')).toBeHidden();
    await expect(page.locator('#app')).toBeHidden();
  } finally { resume(); }
  const workspace = page.locator('.rdp-workspace[open]');
  await expect(workspace.frameLocator('iframe').getByText('Waiting for desktop…')).toBeVisible();
  await expect(workspace.getByRole('button', { name: 'Full screen' })).toBeDisabled();
  await expect(workspace.getByRole('heading')).toBeFocused();
  await page.keyboard.press('Enter'); // Loading should not default to activating Back.
  await expect(workspace).toBeVisible();
  await workspace.getByRole('button', { name: 'Back' }).press('Enter'); // Deliberate Back still works before the first frame.
  await expect(page).toHaveURL(/\/$/);
  await expect(workspace).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('cloudssh_rdp_open_once'))).toBeNull();
});

for (const scenario of ['accept', 'saved match', 'rotate', 'rotate conflict', 'rotate stale reply'] as const) {
  test(`Windows connection: ${scenario}`, async ({ page }) => {
    const fingerprint = 'ab'.repeat(32);
    const other = 'cd'.repeat(32);
    const rotate = scenario.startsWith('rotate');
    const direct = scenario === 'rotate';
    if (scenario === 'accept') await page.clock.install();
    const saved = scenario === 'saved match' ? fingerprint : rotate ? other : null;
    const path = `/api/rdp/profiles/${id}`;
    let attempts = 0;
    await mockRdpFrameRoutes(page, {
      standaloneHost: true,
      peerJs: direct ? `
        window.prepareCloudSshPeerCarrier = async () => ({
          activate() { queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: 'ready', lease: '${id}' }) })); },
          send(data) { (window.peerControls ??= []).push(JSON.parse(data).type); }, close() {}
        });
      ` : undefined,
      rdpSocketJs: direct ? rdpAsset('rdp-socket') : `
        window.createCloudSshRdpSocket = () => ({ lease: '${id}', close() { this.lease = undefined; } });
      `,
      freerdpJs: `
        const m = window.Module;
        m.FS = { mkdirTree() {}, writeFile() {} };
        window.certificateResult = 'not checked';
        m.callMain = args => {
          document.documentElement.dataset.policyOk = String(['/v:127.0.0.1:3389', '/timeout:45000', '-multitransport', '/sec:nla', '/cert:deny', '-auto-reconnect'].every(a => args.includes(a)) && !args.some(a => a.startsWith('/server-name:')));
          const socket = m.createRdpSocket(m.websocket.url);
          socket.beginBindingWrite = () => true;
          const check = () => { window.certificateResult = m.onWindowsCertificate('${fingerprint}'); };
          if (${direct}) socket.onopen = check; else check();
        };
        m.onRuntimeInitialized();
      `,
    });
    await page.route(`**${path}`, route => route.request().method() === 'GET'
      ? route.fulfill({ json: { id, name: 'Windows workstation', revision: 1, hasLogin: true, fingerprint: saved,
        ...(direct ? { route: 'direct', host: 'rdp.example.net', connector: { state: 'online' } } : { route: 'tunnel', host: 'ingress.example.net' }) } }) : route.fallback());
    await page.route(`**${path}/connect`, async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      expect(route.request().headers()['x-cloudssh-rdp-transport']).toBe(direct ? 'device' : undefined);
      return route.fulfill({ json: await connectReply(route.request(), '1'.repeat(64), 1, { ...syntheticLogin, username: 'test-user' }) });
    });
    await page.route(`**${path}/trust`, route => {
      if (route.request().method() !== 'PUT') return route.fallback();
      attempts++;
      expect(route.request().postDataJSON()).toEqual({ fingerprint, lease: id, revision: 1, ...(rotate ? { previousFingerprint: other } : {}) });
      return route.fulfill({ status: scenario === 'rotate conflict' ? 409 : 200,
        json: { fingerprint, ...(rotate && scenario !== 'rotate stale reply' ? { revision: 2 } : {}) } });
    });
    await page.addInitScript(() => {
      localStorage.setItem('cloudssh_locale', 'en-US');
      if (!crossOriginIsolated) Object.defineProperty(window, 'crossOriginIsolated', { value: true });
      if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
    });
    test.setTimeout(12_000);
    await page.goto(`/rdp/${id}`);
    const runner = page.frameLocator('iframe');
    const result = () => runner.locator('html').evaluate(() => Reflect.get(window, 'certificateResult'));
    const decision = () => runner.locator('html').evaluate(() => Reflect.get(window, 'Module').onWindowsCertificate(null));
    const dialog = runner.locator('#certificate');
    if (scenario === 'saved match') {
      await expect.poll(result).toBe(1);
      await expect(dialog).toBeHidden();
    } else {
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('#certificate-fingerprint')).toHaveText(Array(32).fill('AB').join(':'));
      await expect.poll(result).toBe(0);
      const accept = dialog.locator('#certificate-accept');
      if (rotate) {
        await expect(dialog.locator('#certificate-saved')).toHaveText(Array(32).fill('CD').join(':'));
        await expect(dialog.locator('#certificate-cancel')).toBeFocused();
        await expect(accept).toHaveText('Update fingerprint and connect');
        await expect(dialog.locator('input')).toHaveCount(0);
      }
      if (scenario === 'accept') await page.clock.fastForward(40_000);
      await expect(accept).toBeEnabled();
      await expect.poll(decision).toBe(0);
      expect(attempts).toBe(0);
      await accept.click();
      await expect(dialog).toBeHidden();
      await expect.poll(decision).toBe(scenario === 'accept' || scenario === 'rotate' ? 1 : -1);
    }
    await expect(runner.locator('html')).toHaveAttribute('data-policy-ok', 'true');
    expect(await runner.locator('html').evaluate(() => Reflect.get(window, 'Module').onWindowsBindingStep(0))).toBe(false);
    if (scenario === 'accept') {
      await page.clock.fastForward(40_000);
      await expect.poll(decision).toBe(1);
      await runner.locator('html').evaluate(() => Reflect.get(window, 'Module').onWindowsFirstFrame());
      await page.clock.fastForward(21_000);
      await expect(runner.locator('#status')).toContainText('Desktop ready');
    }
    if (direct) expect(await runner.locator('html').evaluate(() => Reflect.get(window, 'peerControls'))).toEqual(['cert_wait', 'cert_done']);
    expect(attempts).toBe(scenario === 'saved match' ? 0 : 1);
  });
}

test('Windows connection: cancel, rotate cancelled, ticket limit, unknown error, and idle timeout', async ({ page }) => {
  const fingerprint = 'ab'.repeat(32);
  const other = 'cd'.repeat(32);
  const path = `/api/rdp/profiles/${id}`;
  let mode: 'cancel' | 'rotate cancelled' | 'ticket limit' | 'unknown error' | 'idle timeout' = 'cancel';
  let trustCalls = 0;
  await mockRdpFrameRoutes(page, {
    standaloneHost: true,
    rdpSocketJs: `window.createCloudSshRdpSocket = () => ({ lease: '${id}', close() { this.lease = undefined; } });`,
    freerdpJs: `
      const m = window.Module;
      m.FS = { mkdirTree() {}, writeFile() {} };
      m.callMain = () => {
        const socket = m.createRdpSocket(m.websocket.url);
        if (location.hash === '#idle') { socket.onRelayClose('idle_timeout'); return; }
        window.certificateResult = m.onWindowsCertificate('${fingerprint}');
      };
      m.onRuntimeInitialized();
    `,
  });
  await page.route(`**${path}`, route => route.request().method() === 'GET'
    ? route.fulfill({ json: { id, name: 'Windows workstation', revision: 1, hasLogin: true,
      fingerprint: mode === 'rotate cancelled' ? other : null, route: 'tunnel', host: 'ingress.example.net' } }) : route.fallback());
  await page.route(`**${path}/connect`, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (mode === 'ticket limit' || mode === 'unknown error') return route.fulfill({ status: 429,
      json: { code: mode === 'ticket limit' ? 'ticket_limit' : 'unrecognized', detail: 'private upstream detail' } });
    return route.fulfill({ json: await connectReply(route.request(), '1'.repeat(64), 1, { ...syntheticLogin, username: 'test-user' }) });
  });
  await page.route(`**${path}/trust`, route => { trustCalls++; return route.fulfill({ status: 200, json: { fingerprint } }); });
  await page.addInitScript(() => {
    localStorage.setItem('cloudssh_locale', 'en-US');
    if (!crossOriginIsolated) Object.defineProperty(window, 'crossOriginIsolated', { value: true });
    if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
  });

  const runner = page.frameLocator('iframe');
  for (const next of ['cancel', 'rotate cancelled'] as const) {
    mode = next;
    await page.goto(`/rdp/${id}`);
    const dialog = runner.locator('#certificate');
    await expect(dialog).toBeVisible();
    await dialog.locator('#certificate-cancel').press('Escape');
    await expect(dialog).toBeHidden();
    await expect.poll(() => runner.locator('html').evaluate(() => Reflect.get(window, 'Module').onWindowsCertificate(null))).toBe(-1);
  }
  for (const [next, expected, hash] of [
    ['ticket limit', 'Too many connection attempts', ''],
    ['unknown error', 'Could not start the desktop', ''],
    ['idle timeout', 'Disconnected after inactivity', '#idle'],
  ] as const) {
    mode = next;
    await page.route(`**/rdp/${id}`, r => r.fulfill({ contentType: 'text/html', body: `<iframe src="/rdp/${id}/client${hash}" data-connect-saved="true"></iframe>` }));
    await page.goto(`/rdp/${id}`);
    await expect(runner.locator('#status')).toContainText(expected);
    await expect(runner.locator('#status')).not.toContainText('private upstream detail');
  }
  expect(trustCalls).toBe(0);
});

for (const scenario of ['reconnect', 'rotate reconnect', 'rotate TLS changed again', 'confirmation timeout'] as const) test(`certificate recovery: ${scenario}`, async ({ page }) => {
  const fingerprint = 'ef'.repeat(32);
  const previousFingerprint = scenario.startsWith('rotate') ? 'ab'.repeat(32) : undefined;
  let savedFingerprint: string | null = previousFingerprint ?? null;
  let revision = 1;
  let connectCount = 0;
  let trustCount = 0, listsAfterRotation = 0;
  const clientKeys = new Set<string>();
  if (scenario === 'confirmation timeout') await page.clock.install();
  await page.route('**/api/config', r => r.request().method() === 'GET' ? r.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true,
  } }) : r.fallback());
  await page.route('**/api/auth/me', r => r.request().method() === 'GET'
    ? r.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: null } }) : r.fallback());
  await page.route('**/api/servers', r => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : r.fallback());
  await page.route('**/api/rdp/profiles', r => {
    if (r.request().method() !== 'GET') return r.fallback();
    if (trustCount && previousFingerprint) listsAfterRotation++;
    return r.fulfill({ json: { profiles: [
      { id, name: 'Domain Win', revision, tags: [], route: 'direct', host: 'rdp.example.com', port: 53389, hasLogin: true, fingerprint: savedFingerprint, username: 'Administrator', last_connected_at: null, created_at: null, updated_at: null },
    ] } });
  });
  await page.route(`**/api/rdp/profiles/${id}`, r => r.request().method() === 'GET'
    ? r.fulfill({ json: { id, name: 'Domain Win', revision, route: 'direct', host: 'rdp.example.com', port: 53389, hasLogin: true, fingerprint: savedFingerprint } }) : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    expect(r.request().headers()['x-cloudssh-rdp-saved-revision']).toBe(String(revision));
    connectCount++;
    clientKeys.add(r.request().headers()[keyHeader]);
    return r.fulfill({ json: await connectReply(r.request(), String(connectCount).repeat(64), revision) });
  });
  await page.route(`**/api/rdp/profiles/${id}/trust`, r => {
    if (r.request().method() !== 'PUT') return r.fallback();
    expect(r.request().postDataJSON()).toEqual({ fingerprint, revision: 1, lease: id, ...(previousFingerprint ? { previousFingerprint } : {}) });
    trustCount++;
    if (previousFingerprint) revision++;
    savedFingerprint = fingerprint;
    return r.fulfill({ json: previousFingerprint ? { fingerprint, revision } : { fingerprint } });
  });
  await mockRdpFrameRoutes(page, {
    rdpSocketJs: `
      window.WebSocket = class {
        constructor(_url, protocol) {
          this.protocol = protocol;
          queueMicrotask(() => this.onopen?.());
        }
        control(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
        send(data) {
          if (typeof data !== 'string') return;
          const msg = JSON.parse(data);
          if (msg.type === 'ticket') {
            window.__lastTicket = msg.ticket;
            queueMicrotask(() => this.control({ type: 'ready', lease: '${id}', desktopReport: true }));
          } else if (msg.type === 'cert_wait') {
            queueMicrotask(() => { this.control({ type: 'cert_hold' }); window.__certWaitSent = true; });
          } else if (msg.type === 'cert_done') {
            queueMicrotask(() => this.onclose?.({ reason: 'cert_reconnect' }));
          }
        }
        close() {}
      };
      ${rdpAsset('rdp-socket')}
    `,
    freerdpJs: `
      const m = window.Module;
      m.FS = { mkdirTree() {}, writeFile() {} };
      m.callMain = () => {
        const socket = m.createRdpSocket(m.websocket.url);
        socket.onopen = () => {
          const leaf = '${scenario}' === 'rotate TLS changed again' && window.__lastTicket.startsWith('2') ? '${'dd'.repeat(32)}' : '${fingerprint}';
          if (m.onWindowsCertificate(leaf) === 1) { m.onWindowsDisplayControl(); m.onWindowsFirstFrame(); }
        };
      };
      m.onRuntimeInitialized();
    `,
  });
  await page.addInitScript(() => {
    localStorage.setItem('cloudssh_locale', 'en-US');
    if (!crossOriginIsolated) Object.defineProperty(window, 'crossOriginIsolated', { value: true });
    if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
  });
  await page.goto('/?lang=en-US');
  await page.getByRole('button', { name: 'Open desktop' }).click();
  const iframe = page.locator('.rdp-workspace[open] iframe');
  const frame = iframe.contentFrame();
  const dialog = frame.locator('#certificate');
  const status = frame.locator('#status');
  const fromFrame = (key: string) => frame.locator('html').evaluate((_, name) => Reflect.get(window, name), key);
  await expect.poll(() => fromFrame('__certWaitSent')).toBe(true);
  await expect(dialog).toBeVisible();
  if (scenario === 'confirmation timeout') {
    await page.clock.fastForward(85_000);
    await expect(status).toContainText('Certificate confirmation timed out');
    await expect(dialog).toBeHidden();
    expect(trustCount).toBe(0);
    expect(connectCount).toBe(1);
    return;
  }
  await dialog.locator('#certificate-accept').click();
  if (scenario === 'reconnect' || scenario === 'rotate reconnect') {
    await expect(status).toContainText('Desktop ready');
    expect(await fromFrame('__lastTicket')).toBe('2'.repeat(64));
    const launchedAgain = await iframe.evaluate((node, fp) => {
      const f = node as HTMLIFrameElement;
      f.dispatchEvent(new CustomEvent('cloudssh-rdp-reconnect', { detail: { revision: 1, fingerprint: fp } }));
      return f.dataset.connectSaved;
    }, fingerprint);
    expect(launchedAgain).toBeUndefined();
  } else {
    await expect(status).toHaveText('Certificate was not accepted.');
  }
  await expect(dialog).toBeHidden();
  expect(trustCount).toBe(1);
  if (previousFingerprint) await expect.poll(() => listsAfterRotation).toBe(1);
  expect(connectCount).toBe(2);
  expect(clientKeys.size).toBe(2);
});

test('certificate recovery rejects revision change, ended lease, and upstream write failure', async ({ page }) => {
  const fingerprint = 'ef'.repeat(32);
  let mode: 'revision changed' | 'lease ended' | 'upstream write failed' = 'revision changed';
  let revision = 1, connectCount = 0, trustCount = 0;
  await page.route('**/api/config', r => r.request().method() === 'GET' ? r.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true,
  } }) : r.fallback());
  await page.route('**/api/auth/me', r => r.request().method() === 'GET'
    ? r.fulfill({ json: { id: 1, github_id: 42, username: 'tester', avatar_url: null } }) : r.fallback());
  await page.route('**/api/servers', r => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : r.fallback());
  await page.route('**/api/rdp/profiles', r => r.request().method() === 'GET' ? r.fulfill({ json: { profiles: [
    { id, name: 'Domain Win', revision, tags: [], route: 'direct', host: 'rdp.example.com', port: 53389, hasLogin: true, fingerprint: null, username: 'Administrator', last_connected_at: null, created_at: null, updated_at: null },
  ] } }) : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}`, r => r.request().method() === 'GET'
    ? r.fulfill({ json: { id, name: 'Domain Win', revision, route: 'direct', host: 'rdp.example.com', port: 53389, hasLogin: true, fingerprint: null } }) : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    connectCount++;
    return r.fulfill({ json: await connectReply(r.request(), String(connectCount).repeat(64), revision) });
  });
  await page.route(`**/api/rdp/profiles/${id}/trust`, r => {
    if (r.request().method() !== 'PUT') return r.fallback();
    trustCount++;
    if (mode === 'revision changed') revision++;
    return r.fulfill({ json: { fingerprint } });
  });
  await page.addInitScript(() => {
    localStorage.setItem('cloudssh_locale', 'en-US');
    if (!crossOriginIsolated) Object.defineProperty(window, 'crossOriginIsolated', { value: true });
    if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
  });

  for (const [next, closeReason, sendHold, expected] of [
    ['revision changed', 'cert_reconnect', true, 'Device settings changed'],
    ['lease ended', 'lease_ended', true, 'This desktop session is no longer valid'],
    ['upstream write failed', 'upstream_write_failed', false, 'The connection to Windows ended before the desktop appeared'],
  ] as const) {
    mode = next;
    revision = 1;
    connectCount = 0;
    trustCount = 0;
    await mockRdpFrameRoutes(page, {
      rdpSocketJs: `
        window.WebSocket = class {
          constructor(_url, protocol) { this.protocol = protocol; queueMicrotask(() => this.onopen?.()); }
          control(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
          send(data) {
            if (typeof data !== 'string') return;
            const msg = JSON.parse(data);
            if (msg.type === 'ticket') queueMicrotask(() => this.control({ type: 'ready', lease: '${id}', desktopReport: true }));
            else if (msg.type === 'cert_wait') queueMicrotask(() => { if (${sendHold}) this.control({ type: 'cert_hold' }); window.__certWaitSent = true; });
            else if (msg.type === 'cert_done') queueMicrotask(() => this.onclose?.({ reason: '${closeReason}' }));
          }
          close() {}
        };
        ${rdpAsset('rdp-socket')}
      `,
      freerdpJs: `
        const m = window.Module; m.FS = { mkdirTree() {}, writeFile() {} };
        m.callMain = () => { const s = m.createRdpSocket(m.websocket.url); s.onopen = () => { m.onWindowsCertificate('${fingerprint}'); }; };
        m.onRuntimeInitialized();
      `,
    });
    await page.goto('/?lang=en-US');
    await page.getByRole('button', { name: 'Open desktop' }).click();
    const frame = page.locator('.rdp-workspace[open] iframe').contentFrame();
    await expect.poll(() => frame.locator('html').evaluate(() => Reflect.get(window, '__certWaitSent'))).toBe(true);
    await frame.locator('#certificate-accept').click();
    await expect(frame.locator('#status')).toContainText(expected);
    await expect(frame.locator('#certificate')).toBeHidden();
    expect(trustCount).toBe(1);
    expect(connectCount).toBe(1);
  }
});

test('reports distinct safe error messages for auth, binding cutoff, upstream close, and tampered envelope', async ({ page }) => {
  let errCode = 'ERRCONNECT_AUTHENTICATION_FAILED';
  let attempts = 0;
  await page.route(`**/api/rdp/profiles/${id}`, r => r.request().method() === 'GET'
    ? r.fulfill({ json: { id, name: 'Win', route: 'direct', host: '93.184.215.14', revision: 1, hasLogin: true, fingerprint: 'ab'.repeat(32) } }) : r.fallback());
  await page.route(`**/api/rdp/profiles/${id}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    attempts++;
    const grant = await connectReply(r.request(), '1'.repeat(64), 1);
    if (errCode === 'tampered envelope') {
      const bytes = Buffer.from(grant.loginEnvelope.ciphertext, 'base64url');
      bytes[0] ^= 1;
      grant.loginEnvelope.ciphertext = bytes.toString('base64url');
    }
    return r.fulfill({ json: grant });
  });
  await page.addInitScript(() => {
    localStorage.setItem('cloudssh_locale', 'en-US');
    if (!crossOriginIsolated) Object.defineProperty(window, 'crossOriginIsolated', { value: true });
    if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
  });

  for (const [code, expected] of [
    ['ERRCONNECT_AUTHENTICATION_FAILED', 'Windows rejected the sign-in credentials'],
    ['binding cutoff', 'FreeRDP state at timeout: NLA / PUB_KEY_AUTH. Binding request — relay TCP write ACK: not observed; new inbound bytes after send: not observed; FreeRDP decoded a complete CredSSP reply: not observed.'],
    ['upstream_closed', 'The TCP relay read end of stream (EOF). Last FreeRDP state: NLA / PUB_KEY_AUTH.'],
    ['tampered envelope', 'Could not securely load Windows sign-in details'],
  ] as const) {
    errCode = code;
    attempts = 0;
    await mockRdpFrameRoutes(page, {
      standaloneHost: true,
      rdpSocketJs: `window.createCloudSshRdpSocket = () => ({ lease: '${id}', receivedBytes: 512, close() { this.lease = undefined; } });`,
      freerdpJs: `
        const m = window.Module; m.FS = { mkdirTree() {}, writeFile() {} };
        const events = {}; m.websocket.on = (name, fn) => { events[name] = fn; };
        m.callMain = () => {
          const socket = m.createRdpSocket(m.websocket.url); events.open();
          document.documentElement.dataset.rdpStarted = 'true';
          if ('${code}' === 'binding cutoff') {
            let late = false; socket.beginBindingWrite = () => true; socket.bindingProgress = () => ({ write: late, rx: late });
            if (m.onWindowsBindingStep(0)) throw new Error('binding before trust');
            m.onWindowsCertificate('${'ab'.repeat(32)}'); m._cloudssh_read_rdp_state = () => 0x0203;
            m.onWindowsBindingStep(0); m.onWindowsBindingStep(1);
            m.onWindowsActivationTimeout('CONNECTION_STATE_NLA', 'NLA_STATE_PUB_KEY_AUTH');
            late = true; m.onWindowsBindingStep(3); events.close(); return;
          }
          if ('${code}' === 'upstream_closed') {
            m.onWindowsCertificate('${'ab'.repeat(32)}'); m._cloudssh_read_rdp_state = () => 0x0203;
            socket.onRelayClose('upstream_closed'); events.close(); return;
          }
          m.printErr('[ERROR][com.freerdp.core] - ${code} [0x00020000] private-host-secret'); m.onExit(0);
        };
        m.onRuntimeInitialized();
      `,
    });
    await page.goto(`/rdp/${id}`);
    const frame = page.frameLocator('iframe');
    const status = frame.locator('#status');
    await expect(status).toContainText(expected);
    if (!expected.includes('FreeRDP state at timeout')) await expect(status).not.toContainText('FreeRDP state at timeout');
    await expect(status).not.toContainText(' / FINAL');
    await expect(status).not.toContainText('private-host-secret');
    if (code === 'tampered envelope') await expect(frame.locator('html')).not.toHaveAttribute('data-rdp-started', 'true');
    expect(attempts).toBe(1);
  }
});

for (const [errCode, expected] of [
  ['activation timeout in NLA', 'FreeRDP state at timeout: NLA / EARLY_USER_AUTH.'],
  ['timeout before certificate', 'FreeRDP did not verify a Windows certificate'],
] as const) {
  test(`reports safe timeout diagnostic for ${errCode}`, async ({ page }) => {
    const nativeTimeout = errCode === 'activation timeout in NLA';
    await page.clock.install();
    let attempts = 0;
    await mockRdpFrameRoutes(page, {
      standaloneHost: true,
      rdpSocketJs: `window.createCloudSshRdpSocket = () => ({ lease: '${id}', receivedBytes: 512, close() { this.lease = undefined; } });`,
      freerdpJs: `
        const m = window.Module; m.FS = { mkdirTree() {}, writeFile() {} };
        const events = {}; m.websocket.on = (name, fn) => { events[name] = fn; };
        m.callMain = args => {
          m.createRdpSocket(m.websocket.url); events.open();
          document.documentElement.dataset.rdpStarted = 'true';
          if (${nativeTimeout}) {
            m.onWindowsCertificate('${'ab'.repeat(32)}');
            const ms = Number(args.find(a => a.startsWith('/timeout:')).split(':')[1]);
            setTimeout(() => {
              m.onWindowsActivationTimeout('CONNECTION_STATE_NLA', 'NLA_STATE_EARLY_USER_AUTH');
              m.onWindowsActivationTimeout('CONNECTION_STATE_ACTIVE', null);
              m.printErr('ERRCONNECT_ACTIVATION_TIMEOUT private-host-secret');
              m.printErr('ERRCONNECT_CONNECT_TRANSPORT_FAILED');
              m.onExit(1);
            }, ms);
          }
        };
        m.onRuntimeInitialized();
      `,
    });
    await page.route(`**/api/rdp/profiles/${id}`, r => r.request().method() === 'GET'
      ? r.fulfill({ json: { id, name: 'Win', route: 'direct', host: '93.184.215.14', revision: 1, hasLogin: true, fingerprint: 'ab'.repeat(32) } }) : r.fallback());
    await page.route(`**/api/rdp/profiles/${id}/connect`, async r => {
      if (r.request().method() !== 'POST') return r.fallback();
      attempts++;
      return r.fulfill({ json: await connectReply(r.request(), '1'.repeat(64), 1) });
    });
    await page.addInitScript(() => {
      localStorage.setItem('cloudssh_locale', 'en-US');
      if (!crossOriginIsolated) Object.defineProperty(window, 'crossOriginIsolated', { value: true });
      if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
    });
    await page.goto(`/rdp/${id}`);
    const frame = page.frameLocator('iframe');
    const status = frame.locator('#status');
    await expect(frame.locator('html')).toHaveAttribute('data-rdp-started', 'true');
    await page.clock.fastForward(30_000);
    if (nativeTimeout) {
      await expect(status).toContainText('Checking the Windows certificate and signing in');
      await frame.locator('html').evaluate((_, fp) => Reflect.get(window, 'Module').onWindowsCertificate(fp), 'ab'.repeat(32));
      await page.clock.fastForward(15_000);
    }
    await expect(status).toContainText(expected);
    if (nativeTimeout) await expect(status).toContainText('ERRCONNECT_ACTIVATION_TIMEOUT');
    await expect(status).not.toContainText('private-host-secret');
    expect(attempts).toBe(1);
  });
}

test('the RDP workspace provides clipboard, shared-drive file transfer, shortcuts, and audio controls', async ({ page, browserName }) => {
  const profile = { id, name: 'Office Windows', revision: 1, tags: [], host: '8.8.8.8', route: 'direct', hasLogin: true, fingerprint: 'ab'.repeat(32) };
  const get = (path: string, json: unknown) => page.route(path, r => r.request().method() === 'GET' ? r.fulfill({ json }) : r.fallback());
  await get('**/api/config', { turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true, authMode: 'github', rdpEnabled: true });
  await get('**/api/auth/me', { id: 1, github_id: 42, username: 'tester', avatar_url: null });
  await get('**/api/servers', []);
  await get('**/api/rdp/profiles', { profiles: [profile] });
  await get(`**/api/rdp/profiles/${id}`, profile);
  const asset = (name: string) => readFileSync(`${__dirname}/../../src/worker/rdp-client/${name}.rdp-text`, 'utf8');
  const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
  await page.route('**/?lang=en-US', async r => {
    const response = await r.fetch();
    return r.fulfill({ response, headers: { ...response.headers(), ...isolation } });
  });
  await page.route(`**/rdp/${id}/client`, r => r.fulfill({ contentType: 'text/html', headers: isolation, body: asset('index') }));
  await page.route('**/rdp/assets/desktop.js', r => r.fulfill({ contentType: 'text/javascript', body: asset('desktop') }));
  await page.route('**/rdp/assets/rdp-socket.js', r => r.fulfill({ contentType: 'text/javascript', body: `
    window.createCloudSshRdpSocket = () => ({ probe() {}, takeReceiveBacklog() { return 0; }, reportDesktopReady() {}, activity() {}, close() {} });
  ` }));
  await page.route('**/rdp/assets/sdl-freerdp.wasm', r => r.fulfill({ contentType: 'application/wasm', body: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]) }));
  await page.route('**/rdp/assets/sdl-freerdp.js', r => r.fulfill({ contentType: 'text/javascript', body: `
    const m = window.Module;
    const files = new Map();
    const isDir = mode => mode === 16895;
    const isFile = mode => mode === 33206;
    m.FS = {
      ErrnoError: class ErrnoError extends Error { constructor(errno) { super('E' + errno); this.errno = errno; } },
      mkdirTree() {},
      isDir,
      isFile,
      readdir(dir) {
        if (dir !== '/cloudssh-share') return ['.', '..'];
        return ['.', '..', ...files.keys()];
      },
      stat(path) {
        if (path === '/cloudssh-share') return { mode: 16895, size: 0, mtime: Date.now() };
        const key = path.replace('/cloudssh-share/', '');
        const entry = files.get(key);
        if (!entry) throw new Error('ENOENT');
        return { mode: 33206, size: entry.data.byteLength, mtime: entry.mtime };
      },
      analyzePath(path) {
        const key = path.replace('/cloudssh-share/', '');
        return { exists: files.has(key) };
      },
      writeFile(path, data) {
        if (path.startsWith('/cloudssh-share/')) {
          files.set(path.slice('/cloudssh-share/'.length), { data: new Uint8Array(data), mtime: Date.now() });
        }
      },
      readFile(path) {
        const key = path.replace('/cloudssh-share/', '');
        return files.get(key).data;
      },
      unlink(path) {
        if (path.startsWith('/cloudssh-share/')) files.delete(path.slice('/cloudssh-share/'.length));
      },
      write(stream, buffer, offset, length) {
        const key = stream.path.slice('/cloudssh-share/'.length);
        files.set(key, { data: new Uint8Array(buffer.slice(offset, offset + length)), mtime: Date.now() });
        return length;
      },
      close() {},
      rename() {},
      rmdir() {},
    };
    m.offerClipboard = (text) => { document.documentElement.dataset.offeredClipboard = text || ''; return 1; };
    m.callMain = args => {
      document.documentElement.dataset.rdpArgs = args.join(' ');
      m.createRdpSocket(m.websocket.url);
      m.onWindowsFirstFrame();
    };
    m.onRuntimeInitialized();
  ` }));
  await page.route(`**/api/rdp/profiles/${id}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    return r.fulfill({ json: await connectReply(r.request(), '1'.repeat(64), 1) });
  });
  await page.addInitScript(() => {
    if (typeof SharedArrayBuffer !== 'function') Object.defineProperty(window, 'SharedArrayBuffer', { value: ArrayBuffer });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => { document.body.dataset.copiedLocal = value; },
      },
    });
  });

  await page.goto('/?lang=en-US');
  await page.getByRole('button', { name: 'Open desktop' }).click();
  const workspace = page.locator('.rdp-workspace[open]');
  const frame = workspace.frameLocator('iframe');
  const canvas = frame.locator('#canvas');
  await expect(frame.locator('html')).toHaveAttribute('data-rdp-args', /\+clipboard/);
  await expect(frame.locator('html')).toHaveAttribute('data-rdp-args', /\/drive:CloudSSH,\/cloudssh-share/);
  await expect(frame.locator('html')).toHaveAttribute('data-rdp-args', /\/audio-mode:0/);

  const tools = workspace.locator('.rdp-tools');
  await expect(tools).toBeVisible();

  await test.step('shortcut menu dispatches Ctrl+Alt+Del to the desktop canvas', async () => {
    await canvas.evaluate((el: HTMLCanvasElement) => {
      el.dataset.shortcuts = '';
      for (const type of ['keydown', 'keyup'] as const) {
        el.addEventListener(type, e => { el.dataset.shortcuts += `${type}:${e.code};`; });
      }
    });
    await tools.locator('.rdp-shortcuts > summary').click();
    await tools.locator('[data-shortcut="ctrl-alt-del"]').click();
    await expect(canvas).toHaveAttribute(
      'data-shortcuts',
      'keydown:ControlLeft;keydown:AltLeft;keydown:Delete;keyup:Delete;keyup:AltLeft;keyup:ControlLeft;',
    );
  });

  await test.step('audio button toggles mute state on the FreeRDP runtime', async () => {
    const audioBtn = tools.locator('.rdp-audio-btn');
    await expect(audioBtn).toHaveText('Audio');
    await expect(audioBtn).toHaveAttribute('aria-pressed', 'true');
    await audioBtn.click();
    await expect(audioBtn).toHaveText('Muted');
    await expect(audioBtn).toHaveAttribute('aria-pressed', 'false');
    expect(await frame.locator('html').evaluate(() => Reflect.get(window, 'Module').freerdpAudioMuted)).toBe(true);
    await audioBtn.click();
    await expect(audioBtn).toHaveText('Audio');
    expect(await frame.locator('html').evaluate(() => Reflect.get(window, 'Module').freerdpAudioMuted)).toBe(false);
    expect(await frame.locator('html').evaluate(() => Reflect.get(window, 'Module').freerdpAudioContext instanceof AudioContext)).toBe(true);
  });

  await test.step('clipboard panel sends text to Windows and receives text from Windows', async () => {
    await tools.locator('.rdp-clipboard > summary').click();
    await tools.locator('.rdp-clipboard-input').fill('hello windows');
    await tools.getByRole('button', { name: 'Send to Windows' }).click();
    await expect(frame.locator('html')).toHaveAttribute('data-offered-clipboard', 'hello windows');

    await frame.locator('html').evaluate(() => {
      Reflect.get(window, 'Module').freerdpClipboardWrite('from windows');
    });
    await expect(tools.locator('.rdp-clipboard-preview')).toHaveText('from windows');
    await expect(page.locator('body')).toHaveAttribute('data-copied-local', 'from windows');

    // Auto-sync clipboard deduplicates identical PNG blobs and sends when the image changes.
    const dedup = await page.evaluate(async () => {
      const { createRdpClipboardControl } = await (window as any).eval("import('/src/rdp-clipboard.ts')");
      const makePng = async (fill: string) => {
        const c = document.createElement('canvas'); c.width = 4; c.height = 4;
        const ctx = c.getContext('2d')!; ctx.fillStyle = fill; ctx.fillRect(0, 0, 4, 4);
        return await new Promise<Blob>(r => c.toBlob(b => r(b!), 'image/png'));
      };
      let current = await makePng('#ff0000');
      const distinct = await makePng('#00ff00');
      Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: 'granted' }) } });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { read: async () => [{ types: ['image/png'], getType: async () => current }] } });
      const sends: unknown[] = [];
      const clip = createRdpClipboardControl({ onSend: (p: unknown) => sends.push(p), onToggle: () => {}, onOpen: () => {}, onDone: () => {} });
      document.body.appendChild(clip.element);
      if (!clip.isEnabled()) (clip.element.querySelector('input[type="checkbox"]') as HTMLInputElement | null)?.click();
      clip.syncFromBrowser();
      for (let i = 0; i < 40 && sends.length < 1; i++) await new Promise(r => setTimeout(r, 15));
      const afterFirst = sends.length;
      clip.syncFromBrowser();
      await new Promise(r => setTimeout(r, 100));
      const afterDup = sends.length;
      current = distinct;
      clip.syncFromBrowser();
      for (let i = 0; i < 40 && sends.length < 2; i++) await new Promise(r => setTimeout(r, 15));
      const afterDistinct = sends.length;
      clip.element.remove();
      return { afterFirst, afterDup, afterDistinct };
    });
    expect(dedup).toEqual({ afterFirst: 1, afterDup: 1, afterDistinct: 2 });
  });

  await test.step('files panel uploads to CloudSSH drive, receives remote files, downloads, and deletes', async () => {
    await tools.locator('.rdp-files > summary').click();
    await tools.locator('.rdp-files input[type="file"]').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('local upload content'),
    });
    await expect(tools.locator('.rdp-files-list')).toContainText('notes.txt');
    await expect(tools.locator('.rdp-files-list')).toContainText('Uploaded');

    // Simulate Windows writing a new file into \\tsclient\CloudSSH and closing it.
    await frame.locator('html').evaluate(() => {
      const fs = Reflect.get(window, 'Module').FS;
      const bytes = new TextEncoder().encode('remote file content');
      const stream = { path: '/cloudssh-share/report.log', flags: 1, position: 0, node: { usedBytes: 0 } };
      fs.write(stream, bytes, 0, bytes.length, 0);
      fs.close(stream);
    });
    await expect(tools.locator('.rdp-files-list')).toContainText('report.log');
    await expect(tools.locator('.rdp-files-list')).toContainText('From Windows');

    const downloadPromise = page.waitForEvent('download');
    await tools.locator('.rdp-files-item').filter({ hasText: 'report.log' }).getByRole('button', { name: 'Download' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('report.log');

    await tools.locator('.rdp-files-item').filter({ hasText: 'notes.txt' }).getByRole('button', { name: 'Delete' }).click();
    await expect(tools.locator('.rdp-files-list')).not.toContainText('notes.txt');
    await tools.getByRole('button', { name: 'Clear all' }).click();
    await expect(tools.locator('.rdp-files-empty')).toBeVisible();
  });

  await test.step('canvas file drops reach the shared drive before the SDL listener', async () => {
    await canvas.evaluate(el => {
      el.addEventListener('drop', () => { el.dataset.nativeDrop = 'yes'; }, { once: true });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['dropped content'], 'dropped.txt'));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    await expect(tools.locator('.rdp-files-list')).toContainText('dropped.txt');
    await expect(canvas).not.toHaveAttribute('data-native-drop', 'yes');
  });

  if (browserName === 'chromium') await test.step('the toolbar keeps both exit controls reachable on a narrow fullscreen viewport', async () => {
    await page.setViewportSize({ width: 320, height: 600 });
    await workspace.getByRole('button', { name: 'Full screen', exact: true }).click();
    const exit = workspace.getByRole('button', { name: 'Exit full screen' });
    await expect(exit).toBeInViewport({ ratio: 1 });
    await expect(workspace.getByRole('button', { name: 'Back', exact: true })).toBeInViewport({ ratio: 1 });
    await exit.click();
  });
});
