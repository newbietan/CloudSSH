import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import { UserDBDO } from '../../src/worker/user-db';
import { provisionFixtureUser } from './fixtures/provision-user-db';
import { createSqliteDoFixture } from './fixtures/sqlite-do';

const { inferLocationHintMock } = vi.hoisted(() => ({
  inferLocationHintMock: vi.fn(),
}));

vi.mock('../../src/worker/ip-geo', () => ({
  inferLocationHint: inferLocationHintMock,
}));

beforeEach(() => inferLocationHintMock.mockReset());

async function createUserDB() {
  const fixture = createSqliteDoFixture();
  const userDB = new UserDBDO(fixture.state, { DEBUG_MODE: 'false' } as unknown as Env);
  const userId = await provisionFixtureUser(userDB, 12345, 'tester');
  return { userDB, userId };
}

describe('UserDBDO - Cloudflare 隧道支持', () => {
  it('校验跳板限制、规范化隧道域名并拒绝非法域名，且不调用 IPinfo 推断', async () => {
    const { userDB, userId } = await createUserDB();

    const post = (body: Record<string, unknown>) =>
      userDB.fetch(
        new Request('http://internal/internal/servers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: userId,
            name: 'Tunnel',
            port: 22,
            username: 'root',
            credential: 'password123',
            auth_method: 'password',
            transport_type: 'cf_tunnel',
            ...body,
          }),
        })
      );

    const rejectJump = await post({ host: 'ssh.example.com', jump_server_id: 99 });
    expect(rejectJump.status).toBe(400);
    expect(((await rejectJump.json()) as { error: string }).error).toContain('Cloudflare 隧道连接不支持跳板机');

    for (const badHost of ['  ', '192.168.1.1', 'localhost']) {
      const res = await post({ host: badHost });
      expect(res.status, badHost).toBe(400);
    }

    const createRes = await post({
      name: 'My Homelab Tunnel',
      host: 'https://ssh.homelab.example.com/',
      username: 'ubuntu',
      cf_access_client_id: 'cf-client-id-123',
      cf_access_client_secret: 'cf-secret-xyz',
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Record<string, unknown>;
    expect(created).toMatchObject({
      transport_type: 'cf_tunnel',
      cf_tunnel_host: 'ssh.homelab.example.com',
      cf_access_client_id: 'cf-client-id-123',
      has_cf_access_client_secret: true,
    });
    expect(created.cf_access_client_secret).toBeUndefined();
    expect(inferLocationHintMock).not.toHaveBeenCalled();
  });

  it('生成连接令牌携带解密隧道凭据与手动 region，切换回直连模式真实清空隧道字段', async () => {
    const { userDB, userId } = await createUserDB();

    const createRes = await userDB.fetch(
      new Request('http://internal/internal/servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: userId,
          name: 'Tunnel Target',
          host: 'ssh.target.com',
          port: 22,
          username: 'root',
          credential: 'my-password',
          auth_method: 'password',
          transport_type: 'cf_tunnel',
          region: 'apac',
          cf_access_client_id: 'token-client-id',
          cf_access_client_secret: 'token-client-secret-999',
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: number; region: string };
    expect(created.region).toBe('apac');
    expect(inferLocationHintMock).not.toHaveBeenCalled();

    const tokenRes = await userDB.fetch(
      new Request(`http://internal/internal/servers/${created.id}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: userId }),
      })
    );
    expect(tokenRes.status).toBe(200);
    const { token } = (await tokenRes.json()) as { token: string };

    const consumeRes = await userDB.fetch(
      new Request('http://internal/internal/connect-token/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
    );
    expect(consumeRes.status).toBe(200);
    expect(await consumeRes.json()).toMatchObject({
      transportType: 'cf_tunnel',
      cfTunnelHost: 'ssh.target.com',
      cfAccessClientId: 'token-client-id',
      cfAccessClientSecret: 'token-client-secret-999',
      locationHint: 'apac',
    });

    // Switch back to direct mode on real SQLite and verify tunnel columns are genuinely cleared
    const updateRes = await userDB.fetch(
      new Request(`http://internal/internal/servers/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: userId, transport_type: 'direct' }),
      })
    );
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toMatchObject({
      transport_type: 'direct',
      cf_tunnel_host: null,
      cf_access_client_id: null,
      has_cf_access_client_secret: false,
    });
  });
});
