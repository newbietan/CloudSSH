import { expect, test, type Locator, type Page } from './fixtures';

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
  await page.locator('#mobile-devices-btn').click();
}

test('produces a local QR, approves the code shown on the phone, and revokes a listed device', async ({ page, isMobile }) => {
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
  const samePhone = dialog.getByRole('link', { name: 'Open CloudSSH on this phone' });
  if (isMobile) {
    await expect(samePhone).toBeVisible();
    await expect(samePhone).toHaveAttribute('href', /^org\.cloudssh\.mobile\.development:\/\/pair\/v1\?/);
  } else {
    await expect(dialog.locator('[data-i18n="mobileDevices.openApp"]')).toHaveCount(0);
  }
  scanned = true;
  const code = dialog.getByRole('textbox', { name: 'Code shown on the phone' });
  await expect(code).toBeVisible();
  await expect(qr).toBeHidden();
  await expect(samePhone).toBeHidden();
  await expect(dialog.getByText(deviceName)).toBeVisible();
  await expect(dialog.locator('img')).toHaveCount(0);
  await code.fill('999999');
  await dialog.getByRole('button', { name: 'Confirm pairing' }).click();
  await expect(dialog.getByRole('status')).toHaveText('The code did not match. Check the six digits on your phone.');
  await code.fill('123456');
  await expect(dialog.getByRole('button', { name: 'Confirm pairing' })).toBeVisible();
  await code.press('Enter');
  await expect(dialog.getByText('Device paired. Return to the CloudSSH app.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Unpair', exact: true }).click();
  await page.getByRole('dialog', { name: 'Unpair', exact: true }).getByRole('button', { name: 'Unpair', exact: true }).click();
  await expect(dialog.getByText('Device unpaired.')).toBeVisible();
  await expect(dialog.getByText('No devices paired.')).toBeVisible();
});

function buttonStyle(button: Locator) {
  return button.evaluate((node) => {
    const probe = document.createElement('i');
    probe.hidden = true;
    node.parentElement!.append(probe);
    const resolve = (name: string) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const css = getComputedStyle(node);
    const result = {
      background: css.backgroundColor, foreground: css.color, border: css.borderTopStyle,
      height: node.getBoundingClientRect().height,
      accent: resolve('--accent'), onAccent: resolve('--on-accent'), danger: resolve('--error'),
    };
    probe.remove();
    return result;
  });
}

test('keeps themed actions visible and groups pairing and bound devices at narrow widths', async ({ page, isMobile }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await account(page, true);
  const label = 'iPhoneWithAnExtraLongUnbrokenDeviceName2026';
  const date = Date.UTC(2026, 11, 1, 10, 10);
  let canceled = 0;
  await page.route(`**${base}/**`, async (route) => {
    const { pathname, origin } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === `${base}/devices` && method === 'GET') {
      return route.fulfill({ json: { devices: [{ id, name: label, boundAtMS: date, lastSeenAtMS: date, current: true }] } });
    }
    if (pathname === `${base}/pairings` && method === 'POST') {
      const uri = `org.cloudssh.mobile.development://pair/v1?origin=${encodeURIComponent(origin)}&code=${'A'.repeat(43)}`;
      return route.fulfill({ status: 201, json: { id, uri, expiresAtMS: Date.now() + 180_000 } });
    }
    if (pathname === `${base}/pairings/${id}` && method === 'GET') {
      return route.fulfill({ json: { state: 'waiting', name: null } });
    }
    if (pathname === `${base}/pairings/${id}` && method === 'DELETE') {
      canceled++;
      return route.fulfill({ json: {} });
    }
    return route.fallback();
  });

  await page.goto('/?lang=zh-CN');
  await expect(page.locator('#user-space-section')).toBeVisible();
  for (const [theme, narrow] of [['cyberpunk', false], ['standard-light', false], ['liquid-glass', true], ['cyberpunk', true]] as const) {
    await page.setViewportSize(narrow ? { width: 320, height: 520 } : { width: 1080, height: 730 });
    await page.evaluate(async (name) => {
      const path = '/src/theme.ts';
      const { applyBuiltInTheme } = await import(path);
      applyBuiltInTheme(name);
    }, theme);
    await open(page);
    const dialog = page.getByRole('dialog', { name: '移动设备' });
    const pairButton = dialog.getByRole('button', { name: '绑定设备', exact: true });
    const unpairButton = dialog.getByRole('button', { name: '解除绑定', exact: true });
    await expect(dialog.locator('#mobile-devices-description')).toHaveText('绑定的设备可以访问本账号的云端数据，包括已保存的连接凭据。');
    await expect(dialog.getByText(label, { exact: true })).toBeVisible();
    const primary = await buttonStyle(pairButton);
    const danger = await buttonStyle(unpairButton);
    expect(primary.background).toBe(primary.accent);
    expect(primary.foreground).toBe(primary.onAccent);
    expect(primary.border).toBe('solid');
    expect(danger.foreground).toBe(danger.danger);
    expect(danger.background).not.toBe('rgba(0, 0, 0, 0)');
    expect(danger.border).toBe('solid');
    expect(Math.min(primary.height, danger.height)).toBeGreaterThanOrEqual(44);
    const body = dialog.locator('.mobile-devices__body');
    expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    if (theme === 'cyberpunk' && !narrow) {
      await testInfo.attach('mobile-devices-cyberpunk', { body: await dialog.screenshot(), contentType: 'image/png' });
    }
    if (theme === 'cyberpunk' && narrow) {
      await pairButton.click();
      await expect(dialog.getByRole('img')).toBeVisible();
      await expect(pairButton).toBeHidden();
      const samePhone = dialog.getByRole('link', { name: '在本机打开 CloudSSH' });
      if (isMobile) {
        await expect(samePhone).toBeVisible();
        expect((await buttonStyle(samePhone)).border).toBe('solid');
      } else {
        await expect(dialog.locator('[data-i18n="mobileDevices.openApp"]')).toHaveCount(0);
      }
      await expect(dialog.getByRole('heading', { name: '移动设备', exact: true })).toBeVisible();
      expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      if (isMobile) {
        await page.setViewportSize({ width: 844, height: 390 });
        await expect(samePhone).toBeVisible();
      }
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await expect.poll(() => canceled).toBe(1);
      await expect(pairButton).toBeFocused();
      await expect(dialog.getByRole('img')).toBeHidden();
    }
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  }
});

test('does not offer mobile enrollment if the site policy does not support it', async ({ page }) => {
  await account(page, false);
  await page.goto('/?lang=en-US');
  await expect(page.locator('#user-space-section')).toBeVisible();
  const more = page.locator('#user-space-more-btn');
  if (await more.isVisible()) await more.click();
  await expect(page.locator('#mobile-devices-btn')).toBeHidden();
});
