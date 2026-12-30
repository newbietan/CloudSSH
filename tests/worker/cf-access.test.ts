import { describe, expect, it, vi } from 'vitest';
import type { Env, UserInfo } from '../../src/types';
import {
  CF_ACCESS_USER_GITHUB_ID,
  initializeAccessIdentity,
  hasVerifiedAccessContext,
  isConnectTokenRouteAllowed,
  connectTokenRouteKey,
  getAccessUserRouteKey,
  getAuthenticatedUser,
  isSshIdentityAllowed,
  userDbRouteKey,
  getCFAccessEmail,
  handleLogout,
  resolveAuthMode,
} from '../../src/worker/auth';
import { UserDBDO } from '../../src/worker/user-db';
import app from '../../src/worker/index';
import { withUnboundAdmin } from './fixtures/unbound-admin';
const worker = withUnboundAdmin(app);

class FakeAccessSql {
  users: Array<{ id: number; github_id: number; username: string; avatar_url: string | null }> = [];
  nextId = 1;

  exec(query: string, ...values: unknown[]) {
    if (query.startsWith('INSERT INTO users')) {
      const u = {
        id: this.nextId++,
        github_id: values[0] as number,
        username: values[1] as string,
        avatar_url: (values[2] as string | null) ?? null,
      };
      this.users.push(u);
      return { toArray: () => [] };
    }
    if (query.includes('FROM users WHERE github_id = ?')) {
      const gid = values[0] as number;
      return { toArray: () => this.users.filter((u) => u.github_id === gid) };
    }
    return { toArray: () => [] };
  }
}

function makeDOStub(responder: (req: Request) => Response | Promise<Response>) {
  return {
    fetch: vi.fn((req: Request) => responder(req)),
  };
}

function makeEnv(overrides: Partial<Env> & { userDbStub?: any } = {}): Env {
  const { userDbStub, ...rest } = overrides;
  const defaultStub = makeDOStub(() => new Response('{"error":"not mocked"}', { status: 500 }));
  return {
    SSH_SESSION: { idFromName: () => 'do-ssh', get: () => defaultStub } as any,
    USER_DB: { idFromName: () => 'do-userdb', get: () => userDbStub ?? defaultStub } as any,
    SSH_SHARE: { idFromName: () => 'do-share', get: () => defaultStub } as any,
    ...rest,
  } as Env;
}

function accessContext(email = 'user@example.com'): Pick<ExecutionContext, 'access'> {
  return { access: { aud: 'test-app', getIdentity: async () => ({ email }) as CloudflareAccessIdentity } };
}

describe('Cloudflare Access (Zero Trust) Authentication', () => {
  describe('getCFAccessEmail', () => {
    it('trusts the runtime identity, never a conflicting request header, and rejects blank/invalid runtime emails', async () => {
      const req = new Request('https://cloudssh.local/', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'attacker@example.com' },
      });
      expect(getCFAccessEmail(req)).toBeNull();
      await initializeAccessIdentity(req, accessContext('User@Example.COM'));
      expect(getCFAccessEmail(req)).toBe('user@example.com');

      for (const badEmail of ['   ', 'notanemail']) {
        const badReq = new Request('https://cloudssh.local/');
        await initializeAccessIdentity(badReq, accessContext(badEmail));
        expect(getCFAccessEmail(badReq)).toBeNull();
      }
    });
  });

  describe('native admission versus browser identity', () => {
    it.each(['undefined', 'throws', 'never'])('skips user-profile lookup on exact /mcp (%s)', async result => {
      const getIdentity = vi.fn(async () => {
        if (result === 'throws') throw new Error('private-upstream-error');
        if (result === 'never') return new Promise<CloudflareAccessIdentity>(() => {});
        return undefined;
      });
      const req = new Request('https://cloudssh.local/mcp?transport=http');
      await initializeAccessIdentity(req, { access: { aud: 'test-app', getIdentity } });
      expect(hasVerifiedAccessContext(req)).toBe(true);
      expect(getIdentity).not.toHaveBeenCalled();
      expect(getCFAccessEmail(req)).toBeNull();
      expect(resolveAuthMode({} as Env, req)).toBe('cf_access');
      expect(await getAuthenticatedUser(req, makeEnv())).toBeNull();
    });

    it.each(['/mcp/', '/mcp-other', '/api/mcp/config', '/api/mcp/config/credentials', '/api/auth/me', '/api/cf-ssh-ca/sign'])(
      'still resolves browser identity on %s', async path => {
        const getIdentity = vi.fn(async () => ({ email: 'owner@example.com' }));
        const req = new Request(`https://cloudssh.local${path}`);
        await initializeAccessIdentity(req, { access: { aud: 'test-app', getIdentity } });
        expect(getIdentity).toHaveBeenCalledOnce();
        expect(getCFAccessEmail(req)).toBe('owner@example.com');
        expect(hasVerifiedAccessContext(req)).toBe(true);
      }
    );

    it.each([undefined, null, '', ' ', 'aud\n', 0, 'a'.repeat(257)])('rejects a malformed runtime audience (%j)', async aud => {
      const getIdentity = vi.fn(async () => ({ email: 'owner@example.com' }));
      const req = new Request('https://cloudssh.local/api/auth/me');
      await initializeAccessIdentity(req, { access: { aud, getIdentity } } as never);
      expect(hasVerifiedAccessContext(req)).toBe(false);
      expect(getIdentity).not.toHaveBeenCalled();
      expect(getCFAccessEmail(req)).toBeNull();
      expect(resolveAuthMode({} as Env, req)).toBe('cf_access');
      expect(await getAuthenticatedUser(req, makeEnv())).toBeNull();
    });

    it('never transfers or retains admission across requests or reinitialization', async () => {
      const req = new Request('https://cloudssh.local/api/auth/me');
      await initializeAccessIdentity(req, accessContext());
      expect(hasVerifiedAccessContext(req)).toBe(true);
      expect(hasVerifiedAccessContext(req.clone())).toBe(false);
      expect(getCFAccessEmail(req.clone())).toBeNull();
      await initializeAccessIdentity(req);
      expect(hasVerifiedAccessContext(req)).toBe(false);
      expect(getCFAccessEmail(req)).toBeNull();
      expect(resolveAuthMode({} as Env, req)).toBe('anonymous');
    });

    it.each(['undefined', 'throws'])('native admission alone cannot log a browser in (%s)', async result => {
      const getIdentity = vi.fn(async () => {
        if (result === 'throws') throw new Error('private-upstream-error');
        return undefined;
      });
      const ctx = { access: { aud: 'test-app', getIdentity } };
      const env = makeEnv({ GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', MCP_EXECUTION: {} as never });
      for (const path of ['/api/auth/me', '/api/mcp/config', '/api/mcp/config/credentials', '/api/cf-ssh-ca/sign']) {
        const req = new Request(`https://cloudssh.local${path}`, {
          method: path.endsWith('credentials') || path.endsWith('sign') ? 'POST' : 'GET',
          headers: { Origin: 'https://cloudssh.local' },
        });
        const res = await worker.fetch(req, env, ctx);
        expect(res.status).toBe(401);
        expect(hasVerifiedAccessContext(req)).toBe(true);
        expect(getCFAccessEmail(req)).toBeNull();
        expect(resolveAuthMode(env, req)).toBe('cf_access');
      }
    });
  });

  describe('getAccessUserRouteKey', () => {
    it('generates a stable, case-insensitive route key without embedding the email', async () => {
      const key1 = await getAccessUserRouteKey('Alice@Example.COM');
      const key2 = await getAccessUserRouteKey('alice@example.com');
      expect(key1).toBe(key2);
      expect(key1).toMatch(/^cf-[0-9a-f]{32}$/);
      expect(key1.includes(':')).toBe(false);
    });

    it('does not collide emails that only differ inside the same length', async () => {
      const keyA = await getAccessUserRouteKey('alice@example.com');
      const keyB = await getAccessUserRouteKey('alica@example.com');
      expect(keyA).not.toBe(keyB);
      expect('alice@example.com'.length).toBe('alica@example.com'.length);
    });
  });

  describe('resolveAuthMode (Access priority)', () => {
    it('enforces ADMIN_PASSWORD_HASH > CF_ACCESS / verified ctx.access', async () => {
      expect(resolveAuthMode({ ADMIN_PASSWORD_HASH: 'pbkdf2$sha256$1000$s$v', CF_ACCESS: 'true' } as Env)).toBe('password');
      expect(resolveAuthMode({ CF_ACCESS: 'true' } as Env)).toBe('cf_access');
      const req = new Request('https://cloudssh.local/', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'user@example.com' },
      });
      expect(resolveAuthMode({} as Env, req)).toBe('anonymous');
      await initializeAccessIdentity(req, accessContext());
      expect(resolveAuthMode({} as Env, req)).toBe('cf_access');
    });
  });

  describe('getAuthenticatedUser under CF Access', () => {
    it('authenticates user via CF Access header and routes to UserDBDO access-user', async () => {
      let requestedBody: any = null;
      let requestedPath = '';
      const userDbStub = makeDOStub(async (req) => {
        requestedPath = new URL(req.url).pathname;
        requestedBody = await req.json();
        return Response.json({
          id: 1,
          github_id: CF_ACCESS_USER_GITHUB_ID,
          username: 'user@example.com',
          avatar_url: null,
        });
      });

      const env = makeEnv({ userDbStub });
      const req = new Request('https://cloudssh.local/api/servers', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'user@example.com' },
      });

      await initializeAccessIdentity(req, accessContext());
      const user = await getAuthenticatedUser(req, env);
      expect(user).not.toBeNull();
      expect(user?.username).toBe('user@example.com');
      expect(user?.email).toBe('user@example.com');
      expect(user?.github_id).toBe(CF_ACCESS_USER_GITHUB_ID);
      expect(requestedPath).toBe('/internal/access-user');
      expect(requestedBody).toEqual({ email: 'user@example.com' });
    });

    it('routes later API calls to the email database instead of github_id -2', async () => {
      const names: string[] = [];
      const env = makeEnv();
      (env.USER_DB as any).idFromName = (name: string) => {
        names.push(name);
        return name;
      };
      (env.USER_DB as any).get = () => ({
        fetch: async (req: Request) => {
          const path = new URL(req.url).pathname;
          if (path === '/internal/access-user') {
            return Response.json({
              id: 7,
              github_id: CF_ACCESS_USER_GITHUB_ID,
              username: 'user@example.com',
              avatar_url: null,
            });
          }
          if (path === '/internal/servers' && req.method === 'POST') {
            const body = (await req.json()) as { user_id?: number };
            return Response.json({ id: 1, user_id: body.user_id }, { status: 201 });
          }
          return new Response(`unexpected ${path}`, { status: 500 });
        },
      });

      const res = await worker.fetch(
        new Request('https://cloudssh.local/api/servers', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'user@example.com',
          },
          body: JSON.stringify({
            name: 'n',
            host: 'ssh.example.com',
            port: 22,
            username: 'root',
            auth_method: 'publickey',
            cf_ssh_ca_team: 'my-team',
          }),
        }),
        env,
        accessContext()
      );

      expect(res.status).toBe(201);
      const route = await getAccessUserRouteKey('user@example.com');
      expect(names).toContain(route);
      expect(names).not.toContain('-2');
      expect(await userDbRouteKey({
        id: 7,
        github_id: CF_ACCESS_USER_GITHUB_ID,
        username: 'user@example.com',
        avatar_url: null,
        email: 'user@example.com',
      })).toBe(route);
      const token = `${route}:${crypto.randomUUID()}`;
      expect(connectTokenRouteKey(token)).toBe(route);
      expect(connectTokenRouteKey('-2:abc')).toBeNull();
      expect(connectTokenRouteKey('cf:userexamplecom-0123456789abcdef:abc')).toBeNull();
      expect(
        isSshIdentityAllowed(
          { GITHUB_ALLOWED_USER_IDS: '12345' } as Env,
          CF_ACCESS_USER_GITHUB_ID
        )
      ).toBe(true);
      expect(isSshIdentityAllowed({ GITHUB_ALLOWED_USER_IDS: '12345' } as Env, 999)).toBe(false);
    });

    it('returns null if request has no access email header in cf_access mode', async () => {
      const env = makeEnv({ CF_ACCESS: 'true' });
      const req = new Request('https://cloudssh.local/api/servers');
      const user = await getAuthenticatedUser(req, env);
      expect(user).toBeNull();
    });
  });

  describe('handleLogout under CF Access', () => {
    it('returns logoutUrl pointing to /cdn-cgi/access/logout', async () => {
      const env = makeEnv();
      const req = new Request('https://cloudssh.local/api/auth/logout', {
        method: 'POST',
        headers: { 'Cf-Access-Authenticated-User-Email': 'user@example.com' },
      });

      await initializeAccessIdentity(req, accessContext());
      const res = await handleLogout(req, env);
      const data = (await res.json()) as any;
      expect(data.success).toBe(true);
      expect(data.authMode).toBe('cf_access');
      expect(data.logoutUrl).toBe('/cdn-cgi/access/logout');
      expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0');
    });
  });

  describe('Worker integration: /api/config and /api/auth/me', () => {
    it('returns cf_access authMode and email in /api/config', async () => {
      const env = makeEnv();
      const req = new Request('https://cloudssh.local/api/config', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'alice@example.com' },
      });

      const res = await worker.fetch(req, env, accessContext('alice@example.com'));
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.authMode).toBe('cf_access');
      expect(data.cfAccessEmail).toBe('alice@example.com');
      expect(data.githubAuthEnabled).toBe(false);
      expect(data.githubAuthRequired).toBe(true);
    });

    it('returns user info in /api/auth/me for CF Access requests', async () => {
      const userDbStub = makeDOStub(async () =>
        Response.json({
          id: 1,
          github_id: CF_ACCESS_USER_GITHUB_ID,
          username: 'bob@example.com',
          avatar_url: null,
        })
      );
      const env = makeEnv({ userDbStub });
      const req = new Request('https://cloudssh.local/api/auth/me', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'bob@example.com' },
      });

      const res = await worker.fetch(req, env, accessContext('bob@example.com'));
      expect(res.status).toBe(200);
      const data = (await res.json()) as UserInfo;
      expect(data.username).toBe('bob@example.com');
      expect(data.email).toBe('bob@example.com');
    });
  });

  describe('Access boundary regressions', () => {
    it('does not authenticate a forged header against a GitHub instance', async () => {
      const stub = makeDOStub(() => Response.json({ id: 1, github_id: -2 }));
      const env = makeEnv({ GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', userDbStub: stub });
      const res = await worker.fetch(new Request('https://cloudssh.local/api/servers', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'owner@example.com' },
      }), env);
      expect(res.status).toBe(401);
      expect(stub.fetch).not.toHaveBeenCalled();
    });

    it('bounds identity lookup timeout to 4000ms without falling back to anonymous', async () => {
      vi.useFakeTimers();
      try {
        const req = new Request('https://cloudssh.local/');
        const pending = initializeAccessIdentity(req, { access: { aud: 'app', getIdentity: () => new Promise(() => {}) } });
        await vi.advanceTimersByTimeAsync(4000);
        await pending;
        expect(getCFAccessEmail(req)).toBeNull();
        expect(resolveAuthMode({} as Env, req)).toBe('cf_access');
      } finally { vi.useRealTimers(); }
    });

    it('disables both OAuth endpoints under runtime-detected Access', async () => {
      const env = makeEnv({ GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret' });
      for (const path of ['/api/auth/github', '/api/auth/callback?code=legacy']) {
        const res = await worker.fetch(new Request(`https://cloudssh.local${path}`), env, accessContext());
        expect(res.status).toBe(501);
      }
    });

    it('rejects a pending Access token after switching away from Access, before consumption', async () => {
      const stub = makeDOStub(() => Response.json({ githubId: '-2' }));
      const route = await getAccessUserRouteKey('user@example.com');
      const env = makeEnv({ GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', userDbStub: stub });
      const res = await worker.fetch(new Request(`https://cloudssh.local/api/ssh?token=${route}:${crypto.randomUUID()}`, {
        headers: { Origin: 'https://cloudssh.local', Upgrade: 'websocket' },
      }), env);
      expect(res.status).toBe(403);
      expect(stub.fetch).not.toHaveBeenCalled();
    });

    it('uses only the edge observation for same-origin, authenticated network checks', async () => {
      const site = 'https://cloudssh.local';
      const request = (origin = site) => Object.assign(new Request(`${site}/api/servers/42/route`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.20' },
        body: JSON.stringify({ action: 'network', ingress: { ip: '203.0.113.33', colo: 'SIN' } }),
      }), { cf: { colo: 'HKG' } });
      const tag = 'n'.repeat(43);
      const stub = makeDOStub(async req => {
        if (new URL(req.url).pathname === '/internal/access-user') {
          return Response.json({ id: 1, github_id: -2, username: 'user@example.com' });
        }
        expect(new URL(req.url).pathname).toBe('/internal/route');
        expect(await req.json()).toMatchObject({
          serverId: 42, userId: 1, site, ingress: { ip: '203.0.113.20', colo: 'HKG' },
        });
        return new Response(null, { status: 204, headers: { 'X-CloudSSH-Network': tag } });
      });
      const env = makeEnv({ CF_ACCESS: 'true', userDbStub: stub });
      expect((await worker.fetch(request('https://other.example'), env, accessContext())).status).toBe(403);
      expect((await worker.fetch(request(), env)).status).toBe(401);
      expect(stub.fetch).not.toHaveBeenCalled();
      const response = await worker.fetch(request(), env, accessContext());
      expect(response.status).toBe(204);
      expect(response.headers.get('X-CloudSSH-Network')).toBe(tag);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.text()).toBe('');
    });

    it('does not consume another Access account token', async () => {
      const route = await getAccessUserRouteKey('bob@example.com');
      const stub = makeDOStub(req => {
        expect(new URL(req.url).pathname).toBe('/internal/access-user');
        return Response.json({ id: 1, github_id: -2, username: 'alice@example.com' });
      });
      const res = await worker.fetch(new Request(`https://cloudssh.local/api/ssh?token=${route}:${crypto.randomUUID()}`, {
        headers: { Origin: 'https://cloudssh.local', Upgrade: 'websocket' },
      }), makeEnv({ userDbStub: stub }), accessContext('alice@example.com'));
      expect(res.status).toBe(403);
      expect(stub.fetch).toHaveBeenCalledTimes(1);
    });

    it('fails closed for direct and resume SSH when Access is required but not verified', async () => {
      for (const query of ['', `?session=session:1:${crypto.randomUUID()}&resume_token=${'a'.repeat(64)}`]) {
        const res = await worker.fetch(new Request(`https://cloudssh.local/api/ssh${query}`, {
          headers: { Origin: 'https://cloudssh.local', Upgrade: 'websocket' },
        }), makeEnv({ CF_ACCESS: 'true' }));
        expect(res.status).toBe(401);
      }
    });

    it.each(['false', 'true'])('never exposes unexpected server errors (DEBUG_MODE=%s)', async debug => {
      const secret = 'internal-token-and-schema';
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const env = makeEnv({ DEBUG_MODE: debug, userDbStub: makeDOStub(() => { throw new Error(secret); }) });
        const res = await worker.fetch(new Request('https://cloudssh.local/api/servers'), env, accessContext());
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
        expect(log.mock.calls.flat().join(' ')).not.toContain(secret);
      } finally { log.mockRestore(); }
    });

    it('gates CA signing on verified Access identity, not JWT/email headers alone', async () => {
      const req = () => new Request('https://cloudssh.local/api/cf-ssh-ca/sign', {
        method: 'POST',
        headers: { Origin: 'https://cloudssh.local', 'Content-Type': 'application/json',
          'Cf-Access-Authenticated-User-Email': 'owner@example.com', 'Cf-Access-Jwt-Assertion': 'unverified' },
        body: '{}',
      });
      expect((await worker.fetch(req(), makeEnv())).status).toBe(401);
      // A trusted identity reaches the handler, which then rejects the missing public key.
      expect((await worker.fetch(req(), makeEnv(), accessContext())).status).toBe(400);
      expect((await worker.fetch(req(), makeEnv({ ADMIN_PASSWORD_HASH: 'configured' }), accessContext())).status).toBe(401);
    });

    it('distinguishes all connection-token identity families', async () => {
      const route = await getAccessUserRouteKey('alice@example.com');
      expect(isConnectTokenRouteAllowed('cf_access', route)).toBe(true);
      expect(isConnectTokenRouteAllowed('cf_access', '123')).toBe(false);
      expect(isConnectTokenRouteAllowed('password', '-1')).toBe(true);
      expect(isConnectTokenRouteAllowed('password', route)).toBe(false);
      expect(isConnectTokenRouteAllowed('github', '123')).toBe(true);
      expect(isConnectTokenRouteAllowed('github', route)).toBe(false);
      expect(isConnectTokenRouteAllowed('anonymous', '-1')).toBe(false);
      expect(isConnectTokenRouteAllowed('anonymous', '123')).toBe(false);
      expect(connectTokenRouteKey(`123:ag1.${'a'.repeat(64)}.${crypto.randomUUID()}`)).toBe('123');
      expect(connectTokenRouteKey('arbitrary:token')).toBeNull();
      expect(connectTokenRouteKey('123:token:extra')).toBeNull();
    });
  });

  describe('UserDBDO: /internal/access-user', () => {
    it('creates new user with github_id = -2 and returns user row', async () => {
      const sql = new FakeAccessSql();
      const userDb = new UserDBDO(
        { storage: { sql } } as never,
        {} as never
      );

      const res = await userDb.fetch(
        new Request('http://internal/internal/access-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'newUser@example.com' }),
        })
      );

      expect(res.status).toBe(200);
      const user = (await res.json()) as UserInfo;
      expect(user.id).toBe(1);
      expect(user.github_id).toBe(CF_ACCESS_USER_GITHUB_ID);
      expect(user.username).toBe('newuser@example.com');
      expect(sql.users.length).toBe(1);
    });

    it('returns existing user idempotently on repeat requests', async () => {
      const sql = new FakeAccessSql();
      const userDb = new UserDBDO(
        { storage: { sql } } as never,
        {} as never
      );

      await userDb.fetch(
        new Request('http://internal/internal/access-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'alice@example.com' }),
        })
      );
      expect(sql.users.length).toBe(1);

      const res2 = await userDb.fetch(
        new Request('http://internal/internal/access-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'Alice@example.com' }),
        })
      );
      expect(res2.status).toBe(200);
      const user2 = (await res2.json()) as UserInfo;
      expect(user2.id).toBe(1);
      expect(sql.users.length).toBe(1);
    });

    it('returns 400 for missing or invalid email', async () => {
      const sql = new FakeAccessSql();
      const userDb = new UserDBDO(
        { storage: { sql } } as never,
        {} as never
      );

      const res = await userDb.fetch(
        new Request('http://internal/internal/access-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'invalid-email' }),
        })
      );
      expect(res.status).toBe(400);
    });
  });
});
