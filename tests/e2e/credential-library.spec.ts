import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures';
import { blockOptionalThirdPartyAssets } from './helpers';

const FIXTURES_DIR = join(__dirname, '..', 'ssh', 'fixtures');
const ED25519_KEY = readFileSync(join(FIXTURES_DIR, 'id_ed25519'), 'utf8').trim();
const RSA_KEY = readFileSync(join(FIXTURES_DIR, 'id_rsa_2048'), 'utf8').trim();

interface MockCredential {
  id: number;
  name: string;
  kind: 'password' | 'publickey';
  key_type: string | null;
  key_fingerprint: string | null;
  has_certificate: boolean;
  updated_version: number;
  usage_count: number;
  servers: Array<{ id: number; name: string }>;
  created_at: string;
  updated_at: string;
}

interface MockServer {
  id: number;
  user_id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  auth_method: 'password' | 'publickey' | 'none';
  credential_id: number | null;
  credential_name: string | null;
  region: string | null;
  inferred_hint: string | null;
  tags: string[];
  os: string | null;
  jump_server_id: number | null;
  created_at: string;
  updated_at: string;
}

test('creates shared credential, links/clones server, confirms rotation, and blocks deleting in-use credential', async ({
  page,
}) => {
  await blockOptionalThirdPartyAssets(page);

  const credentials: MockCredential[] = [];
  const servers: MockServer[] = [];
  let nextCredId = 1;
  let nextServerId = 1;
  const payloads: {
    saved: Record<string, unknown> | null;
    rotated: { name?: string; credential?: string } | null;
  } = { saved: null, rotated: null };

  const syncUsage = () => {
    for (const cred of credentials) {
      const linked = servers
        .filter((s) => s.credential_id === cred.id)
        .map((s) => ({ id: s.id, name: s.name }));
      cred.usage_count = linked.length;
      cred.servers = linked;
    }
    for (const srv of servers) {
      const cred = credentials.find((c) => c.id === srv.credential_id);
      srv.credential_name = cred ? cred.name : null;
    }
  };

  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 200,
      json: { id: 1, github_id: 42, username: 'tester', avatar_url: null },
    })
  );

  await page.route('**/api/credentials', async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      syncUsage();
      return route.fulfill({ status: 200, json: credentials });
    }
    if (method === 'POST') {
      const body = route.request().postDataJSON() as {
        name: string;
        kind: 'password' | 'publickey';
        credential: string;
      };
      const item: MockCredential = {
        id: nextCredId++,
        name: body.name,
        kind: body.kind,
        key_type: body.kind === 'publickey' ? 'ssh-ed25519' : null,
        key_fingerprint:
          body.kind === 'publickey'
            ? 'SHA256:abcdefghijklmnopqrstuvwxyz1234567890ABCDEFG'
            : null,
        has_certificate: false,
        updated_version: 1,
        usage_count: 0,
        servers: [],
        created_at: '2026-12-07 00:00:00',
        updated_at: '2026-12-07 00:00:00',
      };
      credentials.push(item);
      return route.fulfill({ status: 201, json: item });
    }
    return route.fallback();
  });

  await page.route('**/api/credentials/*', async (route) => {
    const method = route.request().method();
    const id = Number(new URL(route.request().url()).pathname.split('/').pop());
    const idx = credentials.findIndex((c) => c.id === id);
    if (idx < 0) return route.fulfill({ status: 404, json: { error: 'Not found' } });

    if (method === 'PUT') {
      const body = route.request().postDataJSON() as { name?: string; credential?: string };
      payloads.rotated = body;
      if (body.name) credentials[idx].name = body.name;
      if (body.credential) {
        credentials[idx].updated_version += 1;
        credentials[idx].key_fingerprint =
          'SHA256:ROTATEDfingerprint0123456789012345678901234';
      }
      syncUsage();
      return route.fulfill({ status: 200, json: credentials[idx] });
    }
    if (method === 'DELETE') {
      syncUsage();
      if (credentials[idx].usage_count > 0) {
        return route.fulfill({
          status: 409,
          json: { error: 'Credential in use', usageCount: credentials[idx].usage_count },
        });
      }
      credentials.splice(idx, 1);
      return route.fulfill({ status: 200, json: { success: true } });
    }
    return route.fallback();
  });

  await page.route('**/api/servers', async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      syncUsage();
      return route.fulfill({ status: 200, json: servers });
    }
    if (method === 'POST') {
      const body = route.request().postDataJSON() as Record<string, any>;
      payloads.saved = body;
      const cred = credentials.find((c) => c.id === body.credential_id) ?? null;
      const item: MockServer = {
        id: nextServerId++,
        user_id: 1,
        name: body.name,
        host: body.host,
        port: body.port ?? 22,
        username: body.username,
        auth_method: body.auth_method,
        credential_id: cred ? cred.id : null,
        credential_name: cred ? cred.name : null,
        region: null,
        inferred_hint: 'apac',
        tags: body.tags ?? [],
        os: null,
        jump_server_id: null,
        created_at: '2026-12-07 00:00:00',
        updated_at: '2026-12-07 00:00:00',
      };
      servers.push(item);
      syncUsage();
      return route.fulfill({ status: 201, json: item });
    }
    return route.fallback();
  });

  await page.goto('/?lang=en-US');

  // 1. Open Credential Library and create a shared private key
  await page.locator('#credentials-btn').click();
  await expect(page.locator('#credential-manager-modal')).toBeVisible();
  await page.locator('#cred-add-btn').click();
  await page.locator('#cred-name-input').fill('prod-ed25519');
  await page.locator('#cred-secret-key').fill(ED25519_KEY);
  await page.locator('#cred-form-submit').click();

  await expect(page.locator('#cred-card-1')).toContainText('prod-ed25519');
  await expect(page.locator('#cred-card-1')).toContainText('ED25519');
  await page.locator('#cred-close-btn').click();

  // 2. Add a server referencing the shared key
  await page.locator('#add-server-btn').click();
  await page.locator('#server-name').fill('Prod Web 01');
  await page.locator('#server-host').fill('10.0.1.10');
  await page.locator('#server-username').fill('ubuntu');
  await page.locator('#modal-auth-tab-key').click();
  await expect(page.locator('#server-credential-source')).toBeVisible();
  await page.locator('#server-credential-source').selectOption('1');
  await expect(page.locator('#modal-key-section')).toBeHidden();
  await expect(page.locator('#server-credential-ref-card')).toContainText('prod-ed25519');
  await page.locator('#server-submit-btn').click();

  expect(payloads.saved).toMatchObject({
    name: 'Prod Web 01',
    auth_method: 'publickey',
    credential_id: 1,
  });
  expect(payloads.saved?.credential).toBeUndefined();
  await expect(page.locator('#card-1')).toBeVisible();

  // 3. Clone preserves the shared credential reference without re-entering private key
  await page.locator('#clone-1').click();
  await expect(page.locator('#server-credential-source')).toHaveValue('1');
  await expect(page.locator('#modal-key-section')).toBeHidden();
  await page.locator('#server-name').fill('Prod Web 02');
  await page.locator('#server-host').fill('10.0.1.11');
  await page.locator('#server-submit-btn').click();
  await expect(page.locator('#card-2')).toBeVisible();

  // 4. Open Credential Library -> see "Used by 2 server(s)", delete is blocked, rotate requires confirm
  await page.locator('#credentials-btn').click();
  await expect(page.locator('#cred-card-1')).toContainText('Used by 2 server(s)');

  await page.locator('#cred-delete-1').click();
  await expect(page.locator('#cred-card-1')).toBeVisible();

  // Expand referencing servers and verify server names appear
  await page.locator('#cred-usage-toggle-1').click();
  await expect(page.locator('#cred-card-1')).toContainText('Prod Web 01');
  await expect(page.locator('#cred-card-1')).toContainText('Prod Web 02');

  // Rotate key -> triggers confirmation dialog mentioning 2 servers
  await page.locator('#cred-edit-1').click();
  await page.locator('#cred-secret-key').fill(RSA_KEY);
  await page.locator('#cred-form-submit').click();

  const confirmDialog = page.locator('dialog[open]');
  await expect(confirmDialog).toContainText('2');
  await confirmDialog.getByRole('button', { name: 'Update' }).click();

  await expect(page.locator('#cred-card-1')).toBeVisible();
  expect(payloads.rotated?.credential).toBe(RSA_KEY);

  // Filter servers from Credential Library
  await page.locator('#cred-filter-servers-1').click();
  await expect(page.locator('#credential-manager-modal')).toBeHidden();
  await expect(page.locator('#server-search')).toHaveValue('prod-ed25519');
});
