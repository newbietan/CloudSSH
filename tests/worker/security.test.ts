import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import { APP_VERSION } from '../../src/version';

// =====================================================================
// security.test.ts
// ---------------------------------------------------------------
// CloudSSH worker 外层接缝的安全回归测试。聚焦"关键安全领域"，
// 不追求全分支覆盖——有状态组件走人工测试。
//
// 用例覆盖六类高危漏洞/访问控制边界：
//   1. CSRF        — OAuth 回调 state 校验
//   2. GitHub 策略 — 登录白名单、强制登录及 token 归属
//   3. IDOR/越权   — handler 强制覆盖 body.user_id、DO 层二次归属校验
//   4. SSRF 接缝   — AI base_url 经 validateBaseUrl 在路由层拦截
//   5. 签名伪造    — cf_verified cookie HMAC 完整性
//   6. CSWSH       — 跨站 WebSocket 劫持（Origin 校验）
//   附：一次性 token 防重放、SFTP attach 鉴权、速率限制
//
// 全部走 default export 的 fetch 入口，不导出内部函数，最接近真实
// 攻击路径。DO stub 与 global.fetch 用 vi.fn() mock。
// =====================================================================

import { withUnboundAdmin } from './fixtures/unbound-admin';
import { githubSessionCookie } from './github-session-fixture';

// 动态 import worker default，避免在 mock 设置前触发模块顶层副作用
async function loadWorker() {
  const mod = await import('../../src/worker/index');
  return withUnboundAdmin(mod.default);
}

// ---------- mock helpers ----------

/** 伪造一个 DurableObjectStub：fetch 返回预设 Response */
function makeDOStub(responder: (req: Request) => Response | Promise<Response>) {
  return {
    fetch: vi.fn((req: Request) => responder(req)),
  };
}

/** 构造一个 env，USER_DB / SSH_SESSION 的 stub 可自定义 */
function makeEnv(
  overrides: Partial<Env> & { userDbStub?: any; sshSessionStub?: any; sshShareStub?: any } = {}
): Env {
  const { userDbStub, sshSessionStub, sshShareStub, ...rest } = overrides;
  const defaultStub = makeDOStub(() => new Response('{"error":"not mocked"}', { status: 500 }));
  return {
    SSH_SESSION: { idFromName: vi.fn(() => 'do-ssh'), get: () => sshSessionStub ?? defaultStub } as any,
    USER_DB: { idFromName: vi.fn(() => 'do-userdb'), get: () => userDbStub ?? defaultStub } as any,
    SSH_SHARE: { idFromName: () => 'do-share', get: () => sshShareStub ?? defaultStub } as any,
    ...rest,
  } as Env;
}

const githubBindings = { GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret' };
const githubSession = (id: number) => githubSessionCookie(id, githubBindings.GITHUB_CLIENT_SECRET).slice('session='.length);
const sftpSession = 'session:1700000000000:571672ea-d71b-4b5f-a984-df361f49270a';
const sftpToken = '685a28c7-3513-4e83-9f83-9c374e15c42c';
const connectNonce = '0ddf781d-bf71-41f8-97ce-443b2a5a8675';
const resumeToken = 'ad'.repeat(32);
const resumePath = `/api/ssh?session=${sftpSession}&resume_token=${resumeToken}`;
const sftpAttachPath = `/api/ssh/sftp?session=${sftpSession}&token=${sftpToken}`;

function makeRequest(
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: any;
    cookies?: Record<string, string>;
  } = {}
): Request {
  const url = new URL(`https://cloudssh.test${path}`);
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookies) {
    headers['Cookie'] = Object.entries(opts.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  const init: RequestInit = { method: opts.method ?? 'GET', headers };
  if (opts.body !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  return new Request(url.toString(), init);
}

// ---------- 集中 mock global.fetch（OAuth / Turnstile / LLM 代理都用它） ----------

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as any).fetch = fetchMock;
});
afterEach(() => {
  (globalThis as any).fetch = undefined as any;
});

// =====================================================================
// 1. auth.ts — OAuth 回调 CSRF 防护
// =====================================================================

describe('Cookie API 写请求的同源边界', () => {
  it.each([
    ['POST', '/api/servers'], ['PUT', '/api/servers/7'], ['DELETE', '/api/servers/7'],
    ['POST', '/api/known-hosts'], ['PUT', '/api/known-hosts'], ['POST', '/api/snippets'],
    ['PUT', '/api/user/theme'], ['PUT', '/api/user/mobile-shortcuts'], ['PUT', '/api/user/expiry-reminders'],
    ['POST', '/api/ai/models'], ['POST', '/api/auth/logout'],
  ])('rejects same-site cross-origin %s %s before using a session', async (method, path) => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() => Response.json({ id: 1, github_id: 42 }));
    const response = await worker.fetch(makeRequest(path, {
      method,
      headers: { Origin: 'https://other.cloudssh.test', 'Content-Type': 'text/plain' },
      cookies: { session: githubSession(42) },
      body: { name: 'server', host: 'ssh.example.com', port: 22, username: 'alice', auth_method: 'none' },
    }), makeEnv({ ...githubBindings, userDbStub }));
    expect(response.status).toBe(403);
    expect(userDbStub.fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, 'https://cloudssh.test'])('preserves API writes with Origin=%s', async (origin) => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() => Response.json({ id: 1, github_id: 42 }));
    const response = await worker.fetch(makeRequest('/api/servers', {
      method: 'POST', headers: origin ? { Origin: origin } : {},
      cookies: { session: githubSession(42) }, body: { name: 'server' },
    }), makeEnv({ ...githubBindings, userDbStub }));
    expect(response.status).toBe(200);
    expect(userDbStub.fetch).toHaveBeenCalledTimes(2);
  });
});

describe('敏感响应与公开请求体边界', () => {
  it.each(['/api/servers/7/memory', '/api/credentials', '/api/auth/me', '/api/config'])(
    '%s 返回 no-store', async path => {
      const worker = await loadWorker();
      const userDbStub = makeDOStub(() => Response.json({ id: 1, github_id: 42 }));
      const response = await worker.fetch(makeRequest(path, { cookies: { session: githubSession(42) } }),
        makeEnv({ ...githubBindings, userDbStub }));
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
  );

  it.each(['/api/verify', '/api/share/claim'])('%s 无 Content-Length 时按流拒绝超限请求', async path => {
    const worker = await loadWorker();
    const share = makeDOStub(() => new Response(null, { status: 503 }));
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ token: 't'.repeat(43) })));
        controller.enqueue(new TextEncoder().encode(' '.repeat(8192)));
        controller.enqueue(new TextEncoder().encode(' '));
        controller.close();
      },
      cancel,
    });
    const request = new Request(`https://cloudssh.test${path}`, { method: 'POST', body, duplex: 'half' } as RequestInit);
    const response = await worker.fetch(request, makeEnv({ TURNSTILE_SECRET: 'secret', sshShareStub: share }));
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(share.fetch).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Session 路由验证', () => {
  it.each([
    ['匿名模式忽略会话', {}, githubSession(42)],
    ['GitHub 模式拒绝其他部署签发的会话', githubBindings, githubSessionCookie(42, 'other').slice('session='.length)],
    ['开放 GitHub 模式要求签名', githubBindings, `42:${'ab'.repeat(32)}`],
  ] as const)('%s，且登出清除本地 Cookie', async (_scenario, bindings, token) => {
    const worker = await loadWorker();
    const env = makeEnv(bindings);
    const cookies = { session: token };

    const identity = await worker.fetch(makeRequest('/api/auth/me', { cookies }), env);
    expect(identity.status).toBe(401);
    const logout = await worker.fetch(makeRequest('/api/auth/logout', { method: 'POST', cookies }), env);
    expect(logout.status).toBe(200);
    expect(logout.headers.get('Set-Cookie')).toMatch(/^session=;.*Max-Age=0/);
    expect(env.USER_DB.idFromName).not.toHaveBeenCalled();
  });

  it('已验证会话的登出只删除该账号中的会话', async () => {
    const worker = await loadWorker();
    const token = githubSession(42);
    const userDbStub = makeDOStub(async (request) => {
      expect(new URL(request.url).pathname).toBe('/internal/session/delete');
      expect(await request.json()).toEqual({ token });
      return Response.json({ success: true });
    });
    const env = makeEnv({ ...githubBindings, userDbStub });

    const logout = await worker.fetch(makeRequest('/api/auth/logout', { method: 'POST', cookies: { session: token } }), env);
    expect(logout.status).toBe(200);
    expect(logout.headers.get('Set-Cookie')).toMatch(/^session=;.*Max-Age=0/);
    expect(env.USER_DB.idFromName).toHaveBeenCalledExactlyOnceWith('42');
    expect(userDbStub.fetch).toHaveBeenCalledOnce();
  });

  it('登出后端请求失败时仍清除浏览器会话', async () => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() => new Response(null, { status: 503 }));
    const request = makeRequest('/api/auth/logout', { method: 'POST', cookies: { session: githubSession(42) } });
    const response = await worker.fetch(request, makeEnv({ ...githubBindings, userDbStub }));
    expect(response.status).toBe(503);
    expect(response.headers.get('Set-Cookie')).toMatch(/^session=;.*Max-Age=0/);
  });

  it('未初始化分片在登出返回 404 时视同已完成注销，返回 200 并清除 Cookie', async () => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() => new Response(null, { status: 404 }));
    const request = makeRequest('/api/auth/logout', { method: 'POST', cookies: { session: githubSession(42) } });
    const response = await worker.fetch(request, makeEnv({ ...githubBindings, userDbStub }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(response.headers.get('Set-Cookie')).toMatch(/^session=;.*Max-Age=0/);
  });
});

describe('内部 SSH 头部只能由 Worker 权威注入', () => {
  it.each([
    '/api/ssh',
    `/api/ssh?token=123:${connectNonce}`,
    resumePath,
    sftpAttachPath,
  ])('清除 %s 上客户端传入的设备公钥', async path => {
    const worker = await loadWorker();
    let forwarded: Request | undefined;
    const sshSessionStub = makeDOStub(request => {
      forwarded = request;
      return new Response('forwarded');
    });
    const userDbStub = makeDOStub(req => req.url.endsWith('/session/verify')
      ? Response.json({ id: 1, github_id: 123 })
      : Response.json({ host: 'ssh.example.com', port: 22, username: 'alice', githubId: '123' }));
    const result = await worker.fetch(makeRequest(path, { headers: {
      Upgrade: 'websocket', Origin: 'https://cloudssh.test', 'x-share-device-key': 'attacker-key',
    }, cookies: { session: githubSession(123) } }), makeEnv({ ...githubBindings, sshSessionStub, userDbStub }));
    expect(result.status).toBe(200);
    expect(forwarded!.headers.get('x-share-device-key')).toBeNull();
  });

  it.each([null, 'authoritative-device-key'])(
    '分享设备绑定以 ShareDO 返回的 %s 为准，缺省绝不继承外部头部', async devicePubKey => {
      const worker = await loadWorker();
      const shareRef = 'r'.repeat(43);
      let forwarded: Request | undefined;
      const sshSessionStub = makeDOStub(request => {
        forwarded = request;
        return { status: 101, webSocket: {} } as Response;
      });
      const sshShareStub = makeDOStub(() => Response.json({
        config: { host: 'ssh.example.com', port: 22, username: 'alice', githubId: '123',
          sessionPolicy: { source: 'share', shareRef } }, devicePubKey,
      }));
      const result = await worker.fetch(makeRequest(
        `/api/ssh?share_ref=${shareRef}&share_ticket=${'t'.repeat(43)}`, { headers: {
          Upgrade: 'websocket', Origin: 'https://cloudssh.test', 'x-share-device-key': 'attacker-key',
        } }
      ), makeEnv({ sshSessionStub, sshShareStub }));
      expect(result.status).toBe(101);
      expect(sshShareStub.fetch).toHaveBeenCalledOnce();
      expect(forwarded!.headers.get('x-share-device-key')).toBe(devicePubKey);
    }
  );
});

describe('安全 — OAuth 回调 CSRF 防护', () => {
  it('state 与 cookie 中 oauth_state 不匹配 → 403', async () => {
    // 攻击者诱导用户点击构造链接：query.state=attacker_state，但用户浏览器里 cookie 是合法 state
    const worker = await loadWorker();
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csec',
    });
    const req = makeRequest('/api/auth/callback?code=legit_code&state=attacker_state', {
      cookies: { oauth_state: 'legit_state' },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/state/i);
    // 攻击码不应到达 GitHub token 兑换
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('state 正确但 code 缺失 → 400，不调用 GitHub API', async () => {
    const worker = await loadWorker();
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csec',
    });
    const req = makeRequest('/api/auth/callback?state=legit_state', {
      cookies: { oauth_state: 'legit_state' },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// =====================================================================
// 2. GitHub 访问策略（OAuth 白名单 + 强制登录）
// =====================================================================

describe('安全 — GitHub 用户白名单', () => {
  function mockOAuthUser(githubId: number, login = 'alice') {
    fetchMock
      .mockResolvedValueOnce(Response.json({ access_token: 'oauth-token' }))
      .mockResolvedValueOnce(
        Response.json({
          id: githubId,
          login,
          avatar_url: 'https://avatars.example/alice.png',
        })
      );
  }

  function makeOAuthUserDbStub(githubId: number) {
    let issuedToken: string | undefined;
    return makeDOStub(async (request) => {
      if (request.url.includes('/internal/oauth-user')) {
        return Response.json({ id: 12, github_id: githubId, username: 'alice', avatar_url: '' });
      }
      if (request.url.includes('/internal/session/create')) {
        const { token } = await request.json() as { token: string };
        issuedToken = token;
        return Response.json({ token });
      }
      if (request.url.includes('/internal/session/verify')) {
        const { token } = await request.json() as { token: string };
        if (token !== issuedToken) return Response.json({ error: 'Invalid session' }, { status: 401 });
        return Response.json({ id: 12, github_id: githubId, username: 'alice', avatar_url: '' });
      }
      return Response.json({ error: 'not mocked' }, { status: 500 });
    });
  }

  it.each([
    ['未配置白名单', undefined],
    ['GitHub ID 在白名单中', '42, 100'],
  ])('%s时允许 OAuth 登录', async (_name, allowedIds) => {
    const worker = await loadWorker();
    const userDbStub = makeOAuthUserDbStub(42);
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csec',
      GITHUB_ALLOWED_USER_IDS: allowedIds,
      userDbStub,
    });
    mockOAuthUser(42);

    const res = await worker.fetch(
      makeRequest('/api/auth/callback?code=code&state=state', {
        cookies: { oauth_state: 'state' },
      }),
      env
    );

    expect(res.status).toBe(302);
    const cookie = res.headers.get('set-cookie')?.split(';', 1)[0];
    expect(cookie).toMatch(/^session=42:[a-f0-9]{128}$/);
    expect(userDbStub.fetch).toHaveBeenCalledTimes(2);
    const me = await worker.fetch(makeRequest('/api/auth/me', { headers: { Cookie: cookie! } }), env);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ github_id: 42 });
  });

  it('GitHub ID 不在白名单中时拒绝登录且不写入用户数据', async () => {
    const worker = await loadWorker();
    const userDbStub = makeOAuthUserDbStub(42);
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csec',
      GITHUB_ALLOWED_USER_IDS: '7,8',
      userDbStub,
    });
    mockOAuthUser(42);

    const res = await worker.fetch(
      makeRequest('/api/auth/callback?code=code&state=state', {
        cookies: { oauth_state: 'state' },
      }),
      env
    );

    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/not allowed/i);
    expect(res.headers.get('set-cookie')).toContain('oauth_state=;');
    expect(userDbStub.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['空白名单', ''],
    ['包含非法值', '42,alice'],
  ])('%s采用 fail-closed', async (_name, allowedIds) => {
    const worker = await loadWorker();
    const userDbStub = makeOAuthUserDbStub(42);
    const env = makeEnv({
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csec',
      GITHUB_ALLOWED_USER_IDS: allowedIds,
      userDbStub,
    });
    mockOAuthUser(42);

    const res = await worker.fetch(
      makeRequest('/api/auth/callback?code=code&state=state', {
        cookies: { oauth_state: 'state' },
      }),
      env
    );

    expect([403, 503]).toContain(res.status);
    expect(userDbStub.fetch).not.toHaveBeenCalled();
  });

  it('白名单变更后既有 session 立即失效', async () => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() =>
      Response.json({
        id: 12,
        github_id: 42,
        username: 'alice',
        avatar_url: '',
      })
    );
    const makeSessionRequest = () =>
      makeRequest('/api/auth/me', {
        cookies: { session: githubSession(42) },
      });

    const allowed = await worker.fetch(
      makeSessionRequest(),
      makeEnv({
        ...githubBindings,
        GITHUB_ALLOWED_USER_IDS: '42',
        userDbStub,
      })
    );
    expect(allowed.status).toBe(200);

    const denied = await worker.fetch(
      makeSessionRequest(),
      makeEnv({
        ...githubBindings,
        GITHUB_ALLOWED_USER_IDS: '7',
        userDbStub,
      })
    );
    expect(denied.status).toBe(401);
  });
});

describe('安全 — 强制登录模式', () => {
  it.each([
    [undefined, false],
    ['false', false],
    ['true', true],
    ['ture', true],
    [' FALSE ', false],
    ['', false],
  ])('REQUIRE_AUTH=%s 时 /api/config 返回 %s', async (value, expected) => {
    const worker = await loadWorker();
    const res = await worker.fetch(
      makeRequest('/api/config'),
      makeEnv({
        REQUIRE_AUTH: value,
      })
    );
    expect(
      ((await res.json()) as { githubAuthRequired?: boolean }).githubAuthRequired
    ).toBe(expected);
  });

  it('强制登录时拒绝匿名 SSH WebSocket', async () => {
    const worker = await loadWorker();
    const sshSessionStub = makeDOStub(() => new Response('forwarded'));
    const env = makeEnv({ REQUIRE_AUTH: 'true', sshSessionStub });
    const req = makeRequest('/api/ssh', {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(401);
    expect(sshSessionStub.fetch).not.toHaveBeenCalled();
  });

  it('强制登录时允许白名单内的有效 session 建立 SSH WebSocket', async () => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() =>
      Response.json({
        id: 12,
        github_id: 42,
        username: 'alice',
        avatar_url: '',
      })
    );
    const sshSessionStub = makeDOStub(() => new Response('forwarded'));
    const env = makeEnv({
      ...githubBindings,
      REQUIRE_AUTH: 'true',
      GITHUB_ALLOWED_USER_IDS: '42',
      userDbStub,
      sshSessionStub,
    });
    const req = makeRequest('/api/ssh', {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: { session: githubSession(42) },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(200);
    expect(sshSessionStub.fetch).toHaveBeenCalledOnce();
  });

  it('未开启强制登录时保持匿名 SSH 可用', async () => {
    const worker = await loadWorker();
    const sshSessionStub = makeDOStub(() => new Response('forwarded'));
    const env = makeEnv({ sshSessionStub });
    const req = makeRequest('/api/ssh', {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(200);
    expect(sshSessionStub.fetch).toHaveBeenCalledOnce();
  });
});

// =====================================================================
// 3. index.ts — IDOR / 越权防护（handler 覆盖 body.user_id + DO 二次校验）
// =====================================================================

describe('安全 — 越权防护（IDOR）', () => {
  it('POST /api/servers 时 body 注入 user_id=999 应被 handler 覆盖为真实 user.id', async () => {
    const worker = await loadWorker();
    // 用户真实 id=1，攻击者在 body 里塞 user_id=999 想把服务器存到别人名下
    let capturedBody: any;
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub(async (req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 1, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        if (req.url.endsWith('/internal/servers') && req.method === 'POST') {
          capturedBody = await req.json();
          return new Response(JSON.stringify({ id: 1, user_id: 1 }), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 500 });
      }),
    });

    const req = makeRequest('/api/servers', {
      method: 'POST',
      cookies: { session: githubSession(1) },
      body: { name: 'evil-server', user_id: 999, host: '1.2.3.4' },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(200);
    // 关键断言：落到 DO 的 user_id 必须是 session 真实用户 1，而非 body 注入的 999
    expect(capturedBody.user_id).toBe(1);
    expect(capturedBody.user_id).not.toBe(999);
  });

  it('PUT /api/servers/:id 覆盖请求体 user_id 后再由 DO 校验归属（返回 403）', async () => {
    const worker = await loadWorker();
    let capturedBody: any = null;
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub(async (req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 1, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        if (req.url.match(/\/internal\/servers\/\d+$/) && req.method === 'PUT') {
          capturedBody = await req.json();
          return new Response(JSON.stringify({ error: 'Server does not belong to user' }), {
            status: 403,
          });
        }
        return new Response('{}', { status: 500 });
      }),
    });

    const req = makeRequest('/api/servers/42', {
      method: 'PUT',
      cookies: { session: githubSession(1) },
      body: { name: 'hijacked', user_id: 999 },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403);
    expect(capturedBody?.user_id).toBe(1);
    expect(capturedBody?.user_id).not.toBe(999);
  });
});

describe('安全 — 自定义主题接口边界', () => {
  function makeAuthenticatedThemeEnv(
    onThemeRequest: (request: Request) => Response | Promise<Response> = () =>
      Response.json({ success: true })
  ): Env {
    return makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub((request) => {
        if (request.url.includes('/internal/session/verify')) {
          return Response.json({ id: 12, github_id: 987, username: 'alice', avatar_url: '' });
        }
        if (request.url.includes('/internal/theme')) return onThemeRequest(request);
        return Response.json({ error: 'not mocked' }, { status: 500 });
      }),
    });
  }

  it('未登录请求主题接口 → 401', async () => {
    const worker = await loadWorker();
    const res = await worker.fetch(makeRequest('/api/user/theme'), makeEnv());

    expect(res.status).toBe(401);
  });

  it('读取主题时只使用认证用户 ID', async () => {
    const worker = await loadWorker();
    let forwardedUrl = '';
    const env = makeAuthenticatedThemeEnv((request) => {
      forwardedUrl = request.url;
      return Response.json({ theme: null });
    });
    const res = await worker.fetch(
      makeRequest('/api/user/theme', {
        cookies: { session: githubSession(987) },
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(forwardedUrl).toContain('/internal/theme?user_id=12');
  });

  it('不受支持的方法 → 405', async () => {
    const worker = await loadWorker();
    const env = makeAuthenticatedThemeEnv();
    const res = await worker.fetch(
      makeRequest('/api/user/theme', {
        method: 'POST',
        cookies: { session: githubSession(987) },
        body: {},
      }),
      env
    );

    expect(res.status).toBe(405);
  });

  it('无法解析的 JSON 请求体 → 400', async () => {
    const worker = await loadWorker();
    const onThemeRequest = vi.fn(() => Response.json({ success: true }));
    const env = makeAuthenticatedThemeEnv(onThemeRequest);
    const res = await worker.fetch(
      makeRequest('/api/user/theme', {
        method: 'PUT',
        cookies: { session: githubSession(987) },
        body: '{"theme_data":',
      }),
      env
    );

    expect(res.status).toBe(400);
    expect(onThemeRequest).not.toHaveBeenCalled();
  });

  it('无有效主题字段或非法颜色 → 400 且不写入', async () => {
    const worker = await loadWorker();
    const onThemeRequest = vi.fn(() => Response.json({ success: true }));
    const env = makeAuthenticatedThemeEnv(onThemeRequest);
    const res = await worker.fetch(
      makeRequest('/api/user/theme', {
        method: 'PUT',
        cookies: { session: githubSession(987) },
        body: {
          theme_data: {
            ui: {
              '--unknown': '#ffffff',
              '--bg': 'url(https://example.com/tracker.png)',
            },
          },
        },
      }),
      env
    );

    expect(res.status).toBe(400);
    expect(onThemeRequest).not.toHaveBeenCalled();
  });

  it('超过 64 KiB 的主题请求 → 413 且不写入', async () => {
    const worker = await loadWorker();
    const onThemeRequest = vi.fn(() => Response.json({ success: true }));
    const env = makeAuthenticatedThemeEnv(onThemeRequest);
    const res = await worker.fetch(
      makeRequest('/api/user/theme', {
        method: 'PUT',
        cookies: { session: githubSession(987) },
        body: {
          theme_data: {
            name: 'x'.repeat(70 * 1024),
            ui: { '--accent': '#abcdef' },
          },
        },
      }),
      env
    );

    expect(res.status).toBe(413);
    expect(onThemeRequest).not.toHaveBeenCalled();
  });

  it('合法主题会规范化后使用认证用户 ID 写入自己的分片', async () => {
    const worker = await loadWorker();
    let forwardedBody: { user_id: number; theme_data: string } | undefined;
    const env = makeAuthenticatedThemeEnv(async (request) => {
      forwardedBody = await request.json();
      return Response.json({ success: true });
    });
    const res = await worker.fetch(
      makeRequest('/api/user/theme', {
        method: 'PUT',
        cookies: { session: githubSession(987) },
        body: {
          theme_data: {
            schemaVersion: 999,
            name: '  Shared Theme  ',
            user_id: 999,
            ui: {
              '--accent': '#abcdef',
              '--unknown': '#ffffff',
            },
            appearance: {
              style: 'soft',
              motion: 'invalid',
            },
          },
        },
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(forwardedBody?.user_id).toBe(12);
    expect(JSON.parse(forwardedBody?.theme_data ?? '{}')).toEqual({
      schemaVersion: 4,
      name: 'Shared Theme',
      colorScheme: 'dark',
      ui: { '--accent': '#abcdef' },
      appearance: { style: 'soft' },
    });
  });
});

// =====================================================================
// 4. SSRF 接缝 — AI base_url 在路由层经 validateBaseUrl 拦截
// =====================================================================

describe('安全 — SSRF 接缝（AI base_url）', () => {
  it('PUT /api/ai/config base_url=内网地址 → 400', async () => {
    const worker = await loadWorker();
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub(async (req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 1, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        return new Response('{}', { status: 500 });
      }),
    });

    const req = makeRequest('/api/ai/config', {
      method: 'PUT',
      cookies: { session: githubSession(1) },
      body: { base_url: 'http://192.168.1.1/v1', model: 'gpt-4' },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(400);
    const data = await res.json();
    expect((data as { error?: string }).error).toBeTruthy(); // validateBaseUrl 返回的中文 reason
    // 不应到达 DO 持久化
    expect(env.USER_DB.get({} as any).fetch).not.toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringContaining('/internal/ai-config') })
    );
  });

  it('POST /api/ai/models 拒绝 Provider 重定向', async () => {
    const worker = await loadWorker();
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub((req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 42, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        return new Response('{}', { status: 500 });
      }),
    });
    // DoH responses for validateBaseUrlWithDNS (api.example.com → public IP)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), {
        headers: { 'Content-Type': 'application/dns-json' },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ Status: 0, Answer: [] }), {
        headers: { 'Content-Type': 'application/dns-json' },
      })
    );
    // Models endpoint returns redirect (should be blocked by redirect: 'manual')
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'http://127.0.0.1/models' },
      })
    );

    const req = makeRequest('/api/ai/models', {
      method: 'POST',
      cookies: { session: githubSession(42) },
      body: { base_url: 'https://api.example.com/v1', api_key: 'test-key' },
    });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/v1/models',
      expect.objectContaining({
        redirect: 'manual',
        headers: { Authorization: 'Bearer test-key', 'User-Agent': `CloudSSH/${APP_VERSION}` },
      })
    );
  });

  it('POST /api/ai/models 未传 api_key 时回退到已保存的 API 密钥', async () => {
    const worker = await loadWorker();
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub((req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 42, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        if (req.url.includes('/internal/ai-config/decrypt')) {
          return new Response(
            JSON.stringify({
              base_url: 'https://api.example.com/v1',
              model: 'gpt-4o',
              api_key: 'saved-secret-key',
            }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        return new Response('{}', { status: 500 });
      }),
    });

    // Mock DoH and /models endpoint
    fetchMock.mockImplementation(async (input) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (urlStr.includes('cloudflare-dns.com')) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), {
          headers: { 'Content-Type': 'application/dns-json' },
        });
      }
      if (urlStr.includes('/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'model-a' }, { id: 'model-b' }],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response('{}', { status: 200 });
    });

    const req = makeRequest('/api/ai/models', {
      method: 'POST',
      cookies: { session: githubSession(42) },
      body: { base_url: 'https://api.example.com/v1' },
    });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(200);
    const data = (await res.json()) as { models: Array<{ id: string }> };
    expect(data.models).toEqual([{ id: 'model-a' }, { id: 'model-b' }]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/v1/models',
      expect.objectContaining({
        headers: {
          Authorization: 'Bearer saved-secret-key',
          'User-Agent': `CloudSSH/${APP_VERSION}`,
        },
      })
    );
  });

  it('POST /api/ai/models 未传 api_key 且无已保存密钥 → 400', async () => {
    const worker = await loadWorker();
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub((req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 42, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        if (req.url.includes('/internal/ai-config/decrypt')) {
          return new Response(JSON.stringify({ error: 'No AI config found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 500 });
      }),
    });

    const req = makeRequest('/api/ai/models', {
      method: 'POST',
      cookies: { session: githubSession(42) },
      body: { base_url: 'https://api.example.com/v1' },
    });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: string };
    expect(data.error).toBe('Missing base_url or api_key');
  });

  it('POST /api/ai/models 请求与已存 base_url 不一致且未传 key → 拒绝使用旧密钥并返回 400（防凭据外带）', async () => {
    const worker = await loadWorker();
    const env = makeEnv({
      ...githubBindings,
      userDbStub: makeDOStub((req) => {
        if (req.url.includes('/internal/session/verify')) {
          return new Response(
            JSON.stringify({ id: 1, github_id: 42, username: 'alice', avatar_url: '' }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        if (req.url.includes('/internal/ai-config/decrypt')) {
          return new Response(
            JSON.stringify({
              base_url: 'https://api.openai.com/v1',
              model: 'gpt-4o',
              api_key: 'super-secret-openai-key',
            }),
            {
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        return new Response('{}', { status: 500 });
      }),
    });

    // 攻击者或更换服务商的请求试图将请求定向到另一个地址，但不带 api_key
    const req = makeRequest('/api/ai/models', {
      method: 'POST',
      cookies: { session: githubSession(42) },
      body: { base_url: 'https://attacker-logger.com/v1' },
    });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain('接口地址与已保存配置不一致');
    // 绝不能向该恶意或不同地址发出带有用户旧密钥的请求
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('attacker-logger.com'),
      expect.anything()
    );
  });
});

// =====================================================================
// 5. 签名伪造 — cf_verified cookie HMAC 完整性
// =====================================================================

describe('安全 — cf_verified 签名伪造', () => {
  it('Turnstile 验证保留凭证字符并给上游请求设置超时', async () => {
    const worker = await loadWorker();
    const token = 'opaque+response/value=';
    const secret = 'example+secret';
    const remoteip = '2001:db8::42';
    fetchMock.mockResolvedValueOnce(Response.json({ success: true }));

    const response = await worker.fetch(makeRequest('/api/verify', {
      method: 'POST', body: { token }, headers: { 'CF-Connecting-IP': remoteip },
    }), makeEnv({ TURNSTILE_SECRET: secret }));

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0];
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({ secret, response: token, remoteip });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('篡改签名（expires 不变，签名换 1 字节）→ HMAC verify 失败', async () => {
    const worker = await loadWorker();
    const env = makeEnv({ TURNSTILE_SECRET: 'supersecret' });

    // 先生成合法 token：手工走 generateVerifiedToken 的逻辑
    const secret = 'supersecret';
    const expires = String(Date.now() + 3600000); // 1h valid
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(expires));
    const sigHex = Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    // 根据原字符选择必然不同的十六进制字符，确保每次都真正破坏签名。
    const tamperedSig = (sigHex[0] === '0' ? '1' : '0') + sigHex.slice(1);
    expect(tamperedSig).not.toBe(sigHex);
    const tamperedToken = `${expires}:${tamperedSig}`;

    // 需要直接调内部函数测——通过路由间接测：
    // 用篡改的 cookie 访问 /api/ssh，HMAC 应失败，走 turnstile 分支
    const req = makeRequest('/api/ssh?turnstile_token=bogus', {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: { cf_verified: tamperedToken },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403); // 篡改签名 → 走 turnstile → turnstile 无效 → 403
  });

  it.each([
    [
      '签名长度错误',
      (expires: string, signature: string) => `${expires}:${signature.slice(0, -2)}`,
    ],
    [
      '签名包含非十六进制字符',
      (expires: string, signature: string) => `${expires}:z${signature.slice(1)}`,
    ],
    ['缺少分隔符', (expires: string, signature: string) => `${expires}${signature}`],
  ])('%s → 安全降级到 Turnstile 验证并返回 403', async (_name, makeToken) => {
    const worker = await loadWorker();
    const env = makeEnv({ TURNSTILE_SECRET: 'supersecret' });
    const expires = String(Date.now() + 3600000);
    const validLengthSignature = 'a'.repeat(64);
    const malformedToken = makeToken(expires, validLengthSignature);

    const req = makeRequest('/api/ssh?turnstile_token=bogus', {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: { cf_verified: malformedToken },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('已登录同源用户通过 /api/ssh 连接浏览器保存设备可跳过 Turnstile，跨源仍返回 403', async () => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(() =>
      Response.json({ id: 1, github_id: 42, username: 'alice', avatar_url: null })
    );
    const sshSessionStub = makeDOStub(() => new Response('ok', { status: 200 }));
    const env = makeEnv({
      ...githubBindings,
      TURNSTILE_SECRET: 'supersecret',
      userDbStub,
      sshSessionStub,
    });
    const session = githubSession(42);

    const sameOriginRes = await worker.fetch(
      makeRequest('/api/ssh', {
        headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
        cookies: { session },
      }),
      env
    );
    expect(sameOriginRes.status).toBe(200);
    expect(sshSessionStub.fetch).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    const crossOriginRes = await worker.fetch(
      makeRequest('/api/ssh', {
        headers: { Upgrade: 'websocket', Origin: 'https://evil.attacker.com' },
        cookies: { session },
      }),
      env
    );
    expect(crossOriginRes.status).toBe(403);
  });
});

// =====================================================================
// 6. CSWSH — 跨站 WebSocket 劫持（Origin 校验）
// =====================================================================

describe('安全 — 跨站 WebSocket 劫持（CSWSH）', () => {
  it.each([
    ['匿名 SSH 跨域', '/api/ssh', 'https://evil.attacker.com'],
    ['匿名 SSH 缺少 Origin', '/api/ssh', undefined],
    ['一次性 token SSH 缺少 Origin', `/api/ssh?token=987:${connectNonce}`, undefined],
    ['SFTP attach 缺少 Origin', sftpAttachPath, undefined],
  ])('%s → 403 Forbidden', async (_name, path, origin) => {
    const worker = await loadWorker();
    const req = makeRequest(path, {
      headers: { Upgrade: 'websocket', ...(origin ? { Origin: origin } : {}) },
    });
    const res = await worker.fetch(req, makeEnv());
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
  });
});

// =====================================================================
// 附：一次性 token 防重放 / SFTP attach 鉴权 / 速率限制
// =====================================================================

describe('安全 — 一次性 token 与接缝鉴权', () => {
  it.each([
    [`?session=${sftpSession}`, 400],
    [`?resume_token=${resumeToken}`, 400],
    [`?session=invalid&resume_token=${resumeToken}`, 400],
    [`?session=${sftpSession}&resume_token=${'g'.repeat(64)}`, 400],
    [`?session=${sftpSession}&resume_token=${resumeToken.slice(1)}`, 400],
    [`?session=${sftpSession}&resume_token=${resumeToken}&session=other`, 400],
    [`?session=${sftpSession}&resume_token=${resumeToken}&token=123:${connectNonce}`, 400],
    [`?session=${sftpSession}&resume_token=${resumeToken}`, 401],
  ] as const)('拒绝无效或未授权的普通恢复请求 %s', async (query, status) => {
    const worker = await loadWorker();
    const env = makeEnv({ REQUIRE_AUTH: 'true' });
    const req = makeRequest(`/api/ssh${query}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
    });
    expect((await worker.fetch(req, env)).status).toBe(status);
    expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it.each([['GET', undefined], ['POST', 'websocket']] as const)(
    '恢复入口必须使用 GET WebSocket 升级 (%s, %s)', async (method, upgrade) => {
      const worker = await loadWorker();
      const env = makeEnv();
      const req = makeRequest(resumePath, {
        method, headers: { Origin: 'https://cloudssh.test', ...(upgrade && { Upgrade: upgrade }) },
      });
      expect((await worker.fetch(req, env)).status).toBe(426);
      expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();
    }
  );

  it('connect token 使用 githubId 前缀定位 UserDBDO 分片', async () => {
    const worker = await loadWorker();
    const idFromName = vi.fn(() => 'do-userdb');
    const userDbStub = makeDOStub(req => req.url.endsWith('/session/verify')
      ? Response.json({ id: 12, github_id: 987 })
      : Response.json({
        host: 'ssh.example.com',
        port: 22,
        username: 'alice',
        password: 'secret',
        userId: '12',
        githubId: '987',
      })
    );
    let forwardedConfig: any;
    const sshSessionStub = makeDOStub((req) => {
      const header = req.headers.get('x-ssh-config');
      forwardedConfig = header ? JSON.parse(decodeURIComponent(header)) : null;
      return new Response('forwarded');
    });
    const env = makeEnv({ ...githubBindings, sshSessionStub });
    env.USER_DB = { idFromName, get: () => userDbStub } as any;

    const req = makeRequest(`/api/ssh?token=987:${connectNonce}`, {
      cookies: { session: githubSession(987) },
      headers: {
        'CF-Connecting-IP': '203.0.113.20',
        Upgrade: 'websocket',
        Origin: 'https://cloudssh.test',
      },
    });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(200);
    expect(idFromName).toHaveBeenCalledWith('987');
    expect(forwardedConfig).toEqual(
      expect.objectContaining({
        userId: '12',
        githubId: '987',
      })
    );
  });

  it.each([
    ['强制登录', { ...githubBindings, REQUIRE_AUTH: 'true' }, undefined, 401],
    ['可选登录', githubBindings, undefined, 401],
    ['白名单变更', { ...githubBindings, GITHUB_ALLOWED_USER_IDS: '42' }, githubSession(987), 401],
    ['匿名模式', {}, githubSession(987), 403],
  ] as const)('%s 时无有效登录不能消费服务器票据', async (_, bindings, session, status) => {
    const worker = await loadWorker();
    const env = makeEnv(bindings);
    const req = makeRequest(`/api/ssh?token=987:${connectNonce}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: session ? { session } : undefined,
    });
    expect((await worker.fetch(req, env)).status).toBe(status);
    expect(env.USER_DB.idFromName).not.toHaveBeenCalled();
    expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it.each(['true', 'false'])('REQUIRE_AUTH=%s 时票据必须属于当前 GitHub 用户', async required => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub((request) => {
      if (request.url.includes('/internal/session/verify')) {
        return Response.json({
          id: 12,
          github_id: 42,
          username: 'alice',
          avatar_url: '',
        });
      }
      if (request.url.includes('/internal/connect-token/consume')) {
        return Response.json({
          host: 'ssh.example.com',
          port: 22,
          username: 'bob',
          password: 'secret',
          userId: '99',
          githubId: '987',
        });
      }
      return Response.json({ error: 'not mocked' }, { status: 500 });
    });
    const sshSessionStub = makeDOStub(() => new Response('forwarded'));
    const env = makeEnv({
      ...githubBindings,
      REQUIRE_AUTH: required,
      userDbStub,
      sshSessionStub,
    });
    const req = makeRequest(`/api/ssh?token=987:${connectNonce}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: { session: githubSession(42) },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403);
    expect(userDbStub.fetch).toHaveBeenCalledTimes(1);
    expect(sshSessionStub.fetch).not.toHaveBeenCalled();
  });

  it.each([
    '', 'forged_token_xyz', '123:forged_token_xyz', `123:ag1.short.${connectNonce}`,
    `9007199254740992:${connectNonce}`, `123:${connectNonce}&token=other`,
  ])('拒绝格式错误的 connect token %s 且不访问账号或会话对象', async token => {
    const worker = await loadWorker();
    const env = makeEnv(githubBindings);
    const req = makeRequest(`/api/ssh?token=${token}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: { session: githubSession(123) },
    });
    expect((await worker.fetch(req, env)).status).toBe(400);
    expect(env.USER_DB.idFromName).not.toHaveBeenCalled();
    expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it('同账号有效登录仍须成功消费一次性票据', async () => {
    const worker = await loadWorker();
    const userDbStub = makeDOStub(req => req.url.endsWith('/session/verify')
      ? Response.json({ id: 12, github_id: 123 })
      : new Response(null, { status: 403 }));
    const env = makeEnv({ ...githubBindings, userDbStub });
    const req = makeRequest(`/api/ssh?token=123:${connectNonce}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      cookies: { session: githubSession(123) },
    });
    expect((await worker.fetch(req, env)).status).toBe(403);
    expect(userDbStub.fetch).toHaveBeenCalledTimes(2);
    expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it.each([
    '/api/ssh/sftp',
    `/api/ssh/sftp?session=unknown&token=${sftpToken}`,
    `/api/ssh/sftp?session=${sftpSession}&token=unknown`,
  ])('SFTP attach 缺失或参数无效时不访问会话对象 (%s)', async (path) => {
    const worker = await loadWorker();
    const env = makeEnv();

    const req = makeRequest(path, {
      headers: {
        Upgrade: 'websocket',
        Origin: 'https://cloudssh.test',
      },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(403);
    const data = await res.json();
    expect((data as { error?: string }).error).toMatch(/token/i);
    expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it('Access 模式的 SFTP attach 要求可信身份', async () => {
    const worker = await loadWorker();
    const sshSessionStub = makeDOStub(() => new Response('forwarded'));
    const env = makeEnv({ CF_ACCESS: 'true', sshSessionStub });
    const attach = () => makeRequest(sftpAttachPath, {
      headers: { Origin: 'https://cloudssh.test', Upgrade: 'websocket' },
    });

    expect((await worker.fetch(attach(), env)).status).toBe(401);
    expect(env.SSH_SESSION.idFromName).not.toHaveBeenCalled();

    const response = await worker.fetch(attach(), env, { access: {
      aud: 'test-app', getIdentity: async () => ({ email: 'alice@example.com' }) as CloudflareAccessIdentity,
    } });
    expect(response.status).toBe(200);
    expect(env.SSH_SESSION.idFromName).toHaveBeenCalledExactlyOnceWith(sftpSession);
  });
});

describe('安全 — 一次性 SSH 分享边界', () => {
  it('分享始终可用，但未登录者不能创建或管理分享', async () => {
    const worker = await loadWorker();
    const env = makeEnv();
    const config = await worker.fetch(makeRequest('/api/config'), env);
    expect(await config.json()).toMatchObject({ sshSharingEnabled: true });
    for (const [path, method] of [['/api/servers/1/shares', 'POST'], ['/api/shares/1', 'DELETE']]) {
      const response = await worker.fetch(makeRequest(path, { method }), env);
      expect(response.status).toBe(401);
    }
  });

  it('公开领取接口对非法 JSON 和非 URL-safe 凭证返回 400', async () => {
    const worker = await loadWorker();
    const env = makeEnv();
    const malformed = await worker.fetch(
      makeRequest('/api/share/claim', {
        method: 'POST',
        body: '{',
      }),
      env
    );
    const invalidToken = await worker.fetch(
      makeRequest('/api/share/claim', {
        method: 'POST',
        body: { token: '非'.repeat(40) },
      }),
      env
    );

    expect(malformed.status).toBe(400);
    expect(invalidToken.status).toBe(400);
  });

  it('领取接口只返回短期 WebSocket 票据，不把原始分享凭证放入连接 URL', async () => {
    const worker = await loadWorker();
    const token = 'a'.repeat(43);
    const shareStub = makeDOStub(async (request) => {
      expect(request.url).toContain('/internal/claim');
      expect(await request.json()).toMatchObject({ authMode: 'github', token });
      return Response.json({
        ticket: 'b'.repeat(43),
        serverName: 'production',
        sessionExpiresAt: Date.now() + 60_000,
      });
    });
    const idFromName = vi.fn(() => 'share-do');
    const env = makeEnv({ ...githubBindings, sshShareStub: shareStub });
    env.SSH_SHARE = { idFromName, get: () => shareStub } as any;

    const response = await worker.fetch(
      makeRequest('/api/share/claim', {
        method: 'POST',
        body: { token },
      }),
      env
    );
    const payload = (await response.json()) as { wsUrl: string };

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(payload.wsUrl).toContain('share_ticket=');
    expect(payload.wsUrl).toContain('share_ref=');
    expect(payload.wsUrl).not.toContain(token);
    expect(idFromName).toHaveBeenCalledTimes(1);
  });

  it('创建链接时只向 ShareDO 传递凭证哈希和服务器索引', async () => {
    const worker = await loadWorker();
    let metadataBody: Record<string, unknown> | undefined;
    let initBody: Record<string, unknown> | undefined;
    const userDbStub = makeDOStub(async (request) => {
      if (request.url.includes('/internal/session/verify')) {
        return Response.json({ id: 12, github_id: 987, username: 'alice', avatar_url: '' });
      }
      if (request.url.includes('/internal/servers/7/shares') && request.method === 'POST') {
        metadataBody = await request.json<Record<string, unknown>>();
        return Response.json(
          {
            serverName: 'production',
            expiresAt: metadataBody.expires_at,
            maxSessionSeconds: metadataBody.max_session_seconds,
          },
          { status: 201 }
        );
      }
      return Response.json({ error: 'not mocked' }, { status: 500 });
    });
    const shareStub = makeDOStub(async (request) => {
      initBody = await request.json<Record<string, unknown>>();
      return Response.json({ success: true });
    });
    const env = makeEnv({ ...githubBindings, userDbStub, sshShareStub: shareStub });

    const response = await worker.fetch(
      makeRequest('/api/servers/7/shares', {
        method: 'POST',
        cookies: { session: githubSession(987) },
        body: { expiresInMinutes: 15, maxSessionMinutes: 60 },
      }),
      env
    );
    const payload = (await response.json()) as { url: string; id: string };
    const token = payload.url.split('/#/share/')[1];

    expect(response.status).toBe(201);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(metadataBody).toEqual(
      expect.objectContaining({
        user_id: 12,
        share_id: payload.id,
        max_session_seconds: 3600,
      })
    );
    expect(initBody).toEqual(
      expect.objectContaining({
        shareId: payload.id,
        ownerUserId: 12,
        ownerGithubId: '987',
        serverId: 7,
        serverName: 'production',
        maxSessionSeconds: 3600,
      })
    );
    expect(initBody?.tokenHash).toBe(metadataBody?.share_ref);
    expect(initBody?.tokenHash).not.toBe(token);
    expect(JSON.stringify(initBody)).not.toContain('password');
    expect(JSON.stringify(initBody)).not.toContain('privateKey');
    expect(JSON.stringify(initBody)).not.toContain('ssh.example.com');
  });

  it('分享 WebSocket 必须同源，并只接受 ShareDO 签发的内部会话策略', async () => {
    const worker = await loadWorker();
    const shareRef = 'r'.repeat(43);
    const ticket = 't'.repeat(43);
    const shareStub = makeDOStub(() =>
      Response.json({
        serverName: 'production',
        config: {
          host: 'ssh.example.com',
          port: 22,
          username: 'alice',
          password: 'secret',
          githubId: '987',
          expectedFingerprint: 'SHA256:known',
          sessionPolicy: {
            source: 'share',
            shareId: 'share-1',
            shareRef,
            allowAgent: false,
            allowSftp: true,
            allowMetadataMutation: false,
            allowHostKeyMutation: false,
            allowReconnect: false,
            sessionExpiresAt: Date.now() + 60_000,
          },
        },
      })
    );
    let forwardedConfig: any;
    const upgraded = { status: 101, webSocket: {} } as Response;
    const sessionStub = makeDOStub((request) => {
      forwardedConfig = JSON.parse(decodeURIComponent(request.headers.get('x-ssh-config')!));
      return upgraded;
    });
    const env = makeEnv({
      REQUIRE_AUTH: 'true',
      sshShareStub: shareStub,
      sshSessionStub: sessionStub,
    });

    const missingOrigin = await worker.fetch(
      makeRequest(`/api/ssh?share_ref=${shareRef}&share_ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );
    expect(missingOrigin.status).toBe(403);

    const accepted = await worker.fetch(
      makeRequest(`/api/ssh?share_ref=${shareRef}&share_ticket=${ticket}`, {
        headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      }),
      env
    );
    expect(accepted).toBe(upgraded);
    expect(shareStub.fetch).toHaveBeenCalledOnce();
    expect(forwardedConfig.sessionPolicy).toEqual(
      expect.objectContaining({
        source: 'share',
        allowAgent: false,
        allowSftp: true,
      })
    );
  });

  it.each([
    ['响应丢失', 500], ['响应无法解析', 500], ['策略不匹配', 500],
    ['所有者准入失效', 403], ['转发异常', 500], ['升级被拒', 503],
  ] as const)('分享消费后%s，仅按本次消费的会话名终结', async (failure, status) => {
    const worker = await loadWorker();
    const shareRef = 'r'.repeat(43);
    const sshShareStub = makeDOStub(request => {
      if (request.url.endsWith('/session/closed')) return Response.json({ success: true });
      if (failure === '响应丢失') throw new Error('DO_NOT_LEAK');
      if (failure === '响应无法解析') return new Response('{DO_NOT_LEAK');
      return Response.json({ config: {
        githubId: '123', password: 'DO_NOT_LEAK',
        sessionPolicy: { source: 'share', shareRef: failure === '策略不匹配' ? 'wrong' : shareRef },
      } });
    });
    const sshSessionStub = makeDOStub(() => {
      if (failure === '转发异常') throw new Error('DO_NOT_LEAK');
      return new Response(null, { status: 503 });
    });
    const result = await worker.fetch(makeRequest(
      `/api/ssh?share_ref=${shareRef}&share_ticket=${'t'.repeat(43)}`,
      { headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' } }
    ), makeEnv({ sshShareStub, sshSessionStub,
      GITHUB_ALLOWED_USER_IDS: failure === '所有者准入失效' ? '456' : '123' }));
    expect(result.status).toBe(status);
    expect(await result.text()).not.toContain('DO_NOT_LEAK');
    expect(sshShareStub.fetch).toHaveBeenCalledTimes(2);
    const [[consume], [close]] = sshShareStub.fetch.mock.calls;
    const { sessionName } = await consume.json<{ sessionName: string }>();
    expect(sessionName).toMatch(/^share-session:/);
    expect(new URL(close.url).pathname).toBe('/internal/session/closed');
    expect(await close.json()).toEqual({ normal: false, sessionName, phase: 'forward' });
  });

  it('分享常开仍须经 ShareDO 核验凭证，拒绝时不启动 SSH 会话', async () => {
    const worker = await loadWorker();
    const sshShareStub = makeDOStub(() => new Response(null, { status: 404 }));
    const sshSessionStub = makeDOStub(() => new Response());
    const env = makeEnv({ sshShareStub, sshSessionStub });
    const claim = await worker.fetch(
      makeRequest('/api/share/claim', {
        method: 'POST',
        body: { token: 'a'.repeat(43) },
      }),
      env
    );
    expect(claim.status).toBe(404);

    const socket = await worker.fetch(
      makeRequest(`/api/ssh?share_ref=${'r'.repeat(43)}&share_ticket=${'t'.repeat(43)}`, {
        headers: { Upgrade: 'websocket', Origin: 'https://cloudssh.test' },
      }),
      env
    );
    expect(socket.status).toBe(404);
    expect(sshShareStub.fetch.mock.calls.map(([req]) => new URL(req.url).pathname)).toEqual([
      '/internal/claim', '/internal/connect/consume',
    ]);
    expect(sshSessionStub.fetch).not.toHaveBeenCalled();
  });
});

describe('安全 — 速率限制', () => {
  it('单 IP 触发限流 → 429 Too Many Requests', async () => {
    const worker = await loadWorker();
    const env = makeEnv({});

    const req = new Request('https://cloudssh.test/api/ssh', {
      headers: {
        'CF-Connecting-IP': '203.0.113.1',
        Upgrade: 'websocket',
        Origin: 'https://cloudssh.test',
      },
    });

    // RATE_LIMIT_MAX = 10, 发送 10 次不会 429，第 11 次会 429
    for (let i = 0; i < 10; i++) {
      await worker.fetch(req, env);
    }

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('不同 IP 使用独立计数桶', async () => {
    const worker = await loadWorker();
    const env = makeEnv();
    const requestFor = (ip: string) =>
      makeRequest('/api/ssh', {
        headers: {
          'CF-Connecting-IP': ip,
          Upgrade: 'websocket',
          Origin: 'https://evil.attacker.com',
        },
      });

    for (let i = 0; i < 10; i++) {
      await worker.fetch(requestFor('203.0.113.30'), env);
    }

    expect((await worker.fetch(requestFor('203.0.113.30'), env)).status).toBe(429);
    expect((await worker.fetch(requestFor('203.0.113.31'), env)).status).toBe(403);
  });

  it('限流窗口过期后允许重新请求', async () => {
    const now = vi.spyOn(Date, 'now');
    const startedAt = 1_800_000_000_000;
    now.mockReturnValue(startedAt);
    const worker = await loadWorker();
    const env = makeEnv();
    const request = makeRequest('/api/ssh', {
      headers: {
        'CF-Connecting-IP': '203.0.113.32',
        Upgrade: 'websocket',
        Origin: 'https://evil.attacker.com',
      },
    });

    for (let i = 0; i < 10; i++) {
      await worker.fetch(request, env);
    }
    expect((await worker.fetch(request, env)).status).toBe(429);

    now.mockReturnValue(startedAt + 60_000);
    expect((await worker.fetch(request, env)).status).toBe(403);
    now.mockRestore();
  });

  it('缺少 CF-Connecting-IP 时不共享 unknown 限流桶', async () => {
    const worker = await loadWorker();
    const env = makeEnv();

    for (let i = 0; i < 11; i++) {
      const res = await worker.fetch(
        makeRequest('/api/ssh', {
          headers: { Upgrade: 'websocket', Origin: 'https://evil.attacker.com' },
        }),
        env
      );
      expect(res.status).toBe(403);
    }
  });
});

describe('安全 — SSH 身份字段信任边界', () => {
  it('Agent 使用 githubId 定位分片并用 userId 查询配置', async () => {
    const { SSHSession } = await import('../../src/worker/ssh-session');
    const idFromName = vi.fn(() => 'do-userdb-987');
    let requestedUrl = '';
    const userDbStub = makeDOStub((req) => {
      requestedUrl = req.url;
      return Response.json({
        base_url: 'https://api.example.com/v1',
        model: 'test-model',
        api_key: 'test-key',
      });
    });
    const env = makeEnv();
    env.USER_DB = { idFromName, get: () => userDbStub } as any;
    const session = new SSHSession(
      {} as WebSocket,
      {} as any,
      { host: 'ssh.example.com', port: 22, username: 'alice', password: 'secret' },
      false,
      undefined,
      env,
      '12',
      '987'
    );

    const config = await (session as any).fetchAgentAIConfig('12', '987');

    expect(idFromName).toHaveBeenCalledWith('987');
    expect(requestedUrl).toContain('/internal/ai-config/decrypt?user_id=12');
    expect(config?.model).toBe('test-model');
  });
});
