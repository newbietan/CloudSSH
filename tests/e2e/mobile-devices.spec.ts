import { expect, test, type Page } from './fixtures';

const base = '/api/mobile/v1/owner';
const id = 'UFFSU1RVVldYWVpbXF1eXw';
const deviceName = 'Phone <img src="invalid">';

async function account(page: Page, mobilePairingEnabled: boolean) {
  await page.route('**/api/config', (route) => route.request().method() === 'GET' ? route.fulfill({ json: {
    turnstileEnabled: false, githubAuthEnabled: true, githubAuthRequired: true,
    authMode: mobilePairingEnabled ? 'github' : 'cf_access', mobilePairingEnabled,
  } }) : route.fallback());
  await page.route('**/api/auth/me', (route) => route.request().method() === 'GET' ? route.fulfill({
    json: { id: 1, github_id: 41, username: 'fixture', avatar_url: null },
  }) : route.fallback());
  await page.route('**/api/servers', (route) => route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.fallback());
  await page.route('**/api/ai/config', (route) => route.request().method() === 'GET' ? route.fulfill({ json: { configured: false } }) : route.fallback());
}

async function open(page: Page) {
  const more = page.locator('#user-space-more-btn');
  if (await more.isVisible()) await more.click();
  await page.getByRole('button', { name: 'Mobile devices', exact: true }).click();
}

test('produces a local QR, approves the code shown on the phone, and revokes a listed device', async ({ page }) => {
  await account(page, true);
  let scanned = false;
  let paired = false;
  const expiresAtMS = Date.now() + 180_000;
  await page.route(`**${base}/**`, async (route) => {
    const { pathname, origin } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === `${base}/devices` && method === 'GET') {
      return route.fulfill({ json: { devices: paired ? [{ id, name: deviceName, boundAtMS: Date.now(), lastSeenAtMS: null, current: true }] : [] } });
    }
    if (pathname === `${base}/pairings` && method === 'POST') {
      const uri = `org.cloudssh.mobile.development://pair/v1?origin=${encodeURIComponent(origin)}&code=${'A'.repeat(43)}`;
      return route.fulfill({ status: 201, json: { id, uri, expiresAtMS } });
    }
    if (pathname === `${base}/pairings/${id}` && method === 'GET') {
      return route.fulfill({ json: { state: scanned ? 'scanned' : 'waiting', name: scanned ? deviceName : null, expiresAtMS } });
    }
    if (pathname === `${base}/pairings/${id}/approve` && method === 'POST') {
      const { confirmation } = route.request().postDataJSON();
      if (confirmation !== '123456') return route.fulfill({ status: 403, json: { code: 'wrong_confirmation' } });
      paired = true;
      return route.fulfill({ json: {} });
    }
    if (pathname === `${base}/devices/${id}` && method === 'DELETE') {
      paired = false;
      return route.fulfill({ json: {} });
    }
    return route.fallback();
  });

  await page.goto('/?lang=en-US');
  await open(page);
  const dialog = page.getByRole('dialog', { name: 'Mobile devices' });
  await expect(dialog.getByText('No devices paired.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Pair a device' }).click();
  const qr = dialog.getByRole('img', { name: 'One-time CloudSSH pairing QR code' });
  await expect(qr).toBeVisible();
  expect(await qr.evaluate((node: HTMLCanvasElement) => {
    const pixels = node.getContext('2d')!.getImageData(0, 0, node.width, node.height).data;
    return node.width >= 100 && pixels[0] === 255 && pixels.some((value, i) => i % 4 === 0 && value === 0);
  })).toBe(true);
  await expect(dialog.getByRole('link', { name: 'Open CloudSSH on this phone' })).toHaveAttribute('href', /^org\.cloudssh\.mobile\.development:\/\/pair\/v1\?/);
  scanned = true;
  const code = dialog.getByRole('textbox', { name: 'Code shown on the phone' });
  await expect(code).toBeVisible();
  await expect(qr).toBeHidden();
  await expect(dialog.getByText(deviceName)).toBeVisible();
  await expect(dialog.locator('img')).toHaveCount(0);
  await code.fill('999999');
  await dialog.getByRole('button', { name: 'Confirm pairing' }).click();
  await expect(dialog.getByRole('status')).toHaveText('The code did not match. Check the six digits on your phone.');
  await code.fill('123456');
  await dialog.getByRole('button', { name: 'Confirm pairing' }).click();
  await expect(dialog.getByText('Device paired. Return to the CloudSSH app.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Unpair', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unpair', exact: true }).getByRole('button', { name: 'Unpair', exact: true }).click();
  await expect(dialog.getByText('Device unpaired.')).toBeVisible();
  await expect(dialog.getByText('No devices paired.')).toBeVisible();
});

test('does not offer mobile enrollment if the site policy does not support it', async ({ page }) => {
  await account(page, false);
  await page.goto('/?lang=en-US');
  await expect(page.locator('#user-space-section')).toBeVisible();
  const more = page.locator('#user-space-more-btn');
  if (await more.isVisible()) await more.click();
  await expect(page.locator('#mobile-devices-btn')).toBeHidden();
});
