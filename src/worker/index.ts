import { normalizeAIBaseUrl } from '../ai-endpoint';
import { readProviderModelLimits } from '../ai-model-policy';
import { getAIRequestHeaders } from './agent/ai-request-headers';
import { type LegacyRsaRetry, parseLegacyRsaRetry } from '../known-hosts-schema';
import {
  normalizeMobileShortcutsPayload,
  SHORTCUTS_MAX_BYTES,
} from '../mobile-shortcuts-schema';
import {
  MAX_CUSTOM_THEMES,
  normalizeThemeData,
  normalizeUserThemePayload,
  THEME_MAX_BYTES,
} from '../theme-schema';
import { ALLOWED_LOCATION_HINTS, type Env, type SSHConnectionConfig, type UserInfo } from '../types';
import {
  getAuthenticatedUser,
  getCFAccessEmail,
  initializeAccessIdentity,
  isConnectTokenRouteAllowed,
  handleGetMe,
  handleGitHubAuth,
  handleGitHubCallback,
  handleLogout,
  handlePasswordLogin,
  isAuthRequired,
  isSshIdentityAllowed,
  getPasswordAuthParams,
  parseAdminPasswordHash,
  resolveAuthMode,
  verifyTurnstile,
  userDbRouteKey,
  connectTokenRouteKey,
  parseCookies,
  hasNativeAccessContext,
} from './auth';
import { bindingAllows, bindingDigest, currentAdminBinding, loadAdminBinding } from './admin-binding-state';
import { ADMIN_BINDING_ROUTE, canBindAdminGitHub, handleAdminBinding, handleAdminBindingCallback, isAdminBindingCallback } from './admin-binding';
import { createHtmlResponse } from './html-cache';
import { servePwaAsset } from './pwa';
import { parseIdleTimeout } from './idle-timeout';
import { measureWorkerRoute } from './route-measure';
import { handleVersionCheck } from './version-check';
import { handleCloudflareSshCaSign } from './cf-ssh-ca';
import { handleRdp, isRdpRoute, type RdpAssets } from './rdp-routes';
export { MCPExecutionDO } from './mcp-execution';

export { SSHSessionDO } from './durable-object';
export { SSHShareDO } from './share-do';
export { UserDBDO } from './user-db';

const RATE_LIMIT_MAX = 10; // max requests per window
const RATE_LIMIT_WINDOW = 60000; // 1 minute window
const RATE_LIMIT_MAX_ENTRIES = 10000;
const RATE_LIMIT_CLEANUP_INTERVAL = 256;

// Worker 实例级削峰；Turnstile 和一次性 token 仍负责实际连接鉴权。
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
let rateLimitChecks = 0;

function cleanExpiredRateLimits(now: number): void {
  for (const [ip, record] of rateLimitMap) {
    if (now >= record.resetAt) {
      rateLimitMap.delete(ip);
    }
  }
}

function getRateLimitRetryAfter(ip: string | null): number | null {
  if (!ip) return null;

  const now = Date.now();
  rateLimitChecks++;
  if (rateLimitChecks % RATE_LIMIT_CLEANUP_INTERVAL === 0) {
    cleanExpiredRateLimits(now);
  }

  let record = rateLimitMap.get(ip);

  if (!record || now >= record.resetAt) {
    if (!record && rateLimitMap.size >= RATE_LIMIT_MAX_ENTRIES) {
      const oldestIP = rateLimitMap.keys().next().value;
      if (oldestIP !== undefined) rateLimitMap.delete(oldestIP);
    }
    record = { count: 1, resetAt: now + RATE_LIMIT_WINDOW };
    rateLimitMap.set(ip, record);
    return null;
  }

  if (record.count >= RATE_LIMIT_MAX) {
    return Math.max(1, Math.ceil((record.resetAt - now) / 1000));
  }

  record.count++;
  return null;
}

// --- Simple token-based verification for session-level ---
const VERIFIED_TOKEN_TTL = 24 * 60 * 60 * 1000; // 24 hours (fallback for token validation)

async function generateVerifiedToken(secret: string): Promise<string> {
  const expires = Date.now() + VERIFIED_TOKEN_TTL;
  const payload = `${expires}`;

  // 使用 HMAC-SHA256 进行签名
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));

  // 转换为十六进制字符串
  const signatureHex = Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return `${payload}:${signatureHex}`;
}

async function isVerifiedTokenValid(token: string, secret: string): Promise<boolean> {
  try {
    const parts = token.split(':');
    if (parts.length !== 2) return false;

    const [expiresStr, signature] = parts;
    if (!/^\d+$/.test(expiresStr) || !/^[0-9a-f]{64}$/i.test(signature)) return false;

    const expires = Number(expiresStr);
    if (!Number.isSafeInteger(expires) || Date.now() > expires) return false;

    // 使用 HMAC-SHA256 验证签名
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    // 将十六进制签名转换回字节数组
    const signatureBytes = new Uint8Array(
      signature.match(/.{2}/g)!.map((byte) => parseInt(byte, 16))
    );

    return await crypto.subtle.verify(
      'HMAC',
      key,
      signatureBytes,
      new TextEncoder().encode(expiresStr)
    );
  } catch {
    return false;
  }
}

// --- UserDBDO helper ---
function getUserDBStub(env: Env, githubId: string | number): DurableObjectStub {
  const id = env.USER_DB.idFromName(githubId.toString());
  return env.USER_DB.get(id);
}

async function hashShareToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createShareToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * 校验 locationHint 值是否在 Cloudflare DO 允许的列表内（白名单）。
 * 返回符合规范的 hint 字符串；非法/空值返回 undefined（DO get() 退化为默认调度）。
 */
function validateRegion(v: string | null | undefined): string | undefined {
  if (!v) return undefined;
  return (ALLOWED_LOCATION_HINTS as readonly string[]).includes(v) ? v : undefined;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx?: Pick<ExecutionContext, 'access'> & Partial<Pick<ExecutionContext, 'waitUntil'>>,
    rdpAssets?: RdpAssets,
  ): Promise<Response> {
    try {
      await initializeAccessIdentity(request, ctx);
      const url = new URL(request.url);
      const asset = servePwaAsset(request, url.pathname);
      if (asset) return asset;

      // SameSite cookies also reach sibling origins. Reject browser-originated
      // cross-origin writes, while retaining existing non-browser API clients.
      if (url.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
        const origin = request.headers.get('Origin');
        if (origin !== null && origin !== url.origin) {
          return Response.json({ error: 'Forbidden' }, { status: 403 });
        }
      }

      // Retired native clients must never receive the SPA fallback or reach account storage.
      if (url.pathname === '/api/mobile' || url.pathname.startsWith('/api/mobile/')) {
        return Response.json({ error: 'mobile_api_retired' }, { status: 410, headers: { 'Cache-Control': 'no-store' } });
      }
      const publicMetadata = ['/api/health', '/api/version', '/api/verify'].includes(url.pathname);
      if (!publicMetadata && (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || isRdpRoute(url.pathname) ||
          (rdpAssets && url.pathname === '/')) &&
          (env.ADMIN_PASSWORD_HASH?.trim() || (!hasNativeAccessContext(request) && env.CF_ACCESS !== 'true'))) {
        await loadAdminBinding(request, env);
      }
      if (isRdpRoute(url.pathname)) return await handleRdp(request, url, env, rdpAssets, ctx);
      if (url.pathname === '/__rdp-preview' || url.pathname.startsWith('/__rdp-preview/')) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      if (url.pathname === '/mcp') return await (await import('./mcp')).handleMcp(request, env);
      if (url.pathname.startsWith('/api/mcp/')) {
        const response = await (await import('./mcp')).handleMcpManagement(request, env);
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', 'no-store');
        return new Response(response.body, { status: response.status, headers });
      }

      // ==================== Auth Routes ====================

      if (url.pathname === '/api/auth/github') {
        return await handleGitHubAuth(request, env);
      }

      if (url.pathname === '/api/auth/callback') {
        return isAdminBindingCallback(url)
          ? await handleAdminBindingCallback(request, env)
          : await handleGitHubCallback(request, env);
      }

      if (url.pathname === ADMIN_BINDING_ROUTE || url.pathname.startsWith(`${ADMIN_BINDING_ROUTE}/`)) {
        return await handleAdminBinding(request, env);
      }

      if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
        return await handleLogout(request, env);
      }

      // ==================== 单管理员密码登录 ====================

      if (url.pathname === '/api/auth/password/login' && request.method === 'POST') {
        return await handlePasswordLogin(request, env);
      }

      if (url.pathname === '/api/auth/me') {
        return await handleGetMe(request, env);
      }

      // ==================== 一次性 SSH 分享公开兑换 ====================

      if (url.pathname === '/api/share/claim' && request.method === 'POST') {
        return await handleShareClaim(request, url, env);
      }

      // ==================== 分享管理与审计（需认证） ====================

      if (url.pathname.startsWith('/api/shares/')) {
        return await handleShareOwnerRoute(request, url, env);
      }

      // ==================== Servers Routes (需认证) ====================

      if (url.pathname === '/api/servers' || url.pathname.startsWith('/api/servers/')) {
        // await 后 DO 抛出的异常才能被本函数的 catch 转成 JSON，而不是边缘的 1101 页面。
        return await handleServersRoute(request, url, env);
      }

      // ==================== Theme Routes（登录用户跨环境同步） ====================

      if (url.pathname === '/api/user/theme') {
        return await handleThemeRoute(request, env);
      }

      // ==================== 移动端快捷键配置 Routes (需认证) ====================

      if (url.pathname === '/api/user/mobile-shortcuts') {
        return await handleMobileShortcutsRoute(request, env);
      }

      // ==================== 服务器到期提醒配置 Routes (需认证) ====================

      if (
        url.pathname === '/api/user/expiry-reminders' ||
        url.pathname === '/api/user/expiry-reminders/test'
      ) {
        return await handleExpiryRemindersRoute(request, url, env);
      }

      // ==================== known_hosts Routes (需认证) ====================

      if (url.pathname === '/api/known-hosts' || url.pathname.startsWith('/api/known-hosts/')) {
        return await handleKnownHostsRoute(request, url, env);
      }

      // ==================== 命令片段 Routes (需认证) ====================

      if (url.pathname === '/api/snippets' || url.pathname.startsWith('/api/snippets/')) {
        return await handleSnippetsRoute(request, url, env);
      }

      // ==================== 凭据库 Routes (需认证) ====================

      if (url.pathname === '/api/credentials' || url.pathname.startsWith('/api/credentials/')) {
        return await handleCredentialsRoute(request, url, env);
      }

      // ==================== AI Config Routes (需认证) ====================

      if (url.pathname === '/api/ai/config' || url.pathname === '/api/ai/models') {
        return await handleAIRoute(request, url, env);
      }

      // ==================== Turnstile Verify ====================

      if (url.pathname === '/api/verify' && request.method === 'POST') {
        if (!env.TURNSTILE_SECRET) {
          return Response.json({ success: true });
        }

        const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
        const body = await request.json<{ token: string }>();

        if (!body.token) {
          return Response.json({ success: false, error: 'Missing token' }, { status: 400 });
        }

        const isValid = await verifyTurnstile(body.token, env.TURNSTILE_SECRET, clientIP);
        if (!isValid) {
          return Response.json({ success: false, error: 'Invalid token' }, { status: 403 });
        }

        // Issue a verified token as a session cookie (no Max-Age = session cookie, expires when browser closes)
        const verifiedToken = await generateVerifiedToken(env.TURNSTILE_SECRET);
        return new Response(JSON.stringify({ success: true }), {
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': `cf_verified=${verifiedToken}; Path=/; HttpOnly; Secure; SameSite=Strict`,
          },
        });
      }

      // ==================== SSH WebSocket ====================

      if (url.pathname === '/api/agent/local') {
        return await handleLocalAgentConnection(request, env);
      }

      if (url.pathname === '/api/ssh/sftp') {
        return await handleSFTPAttachConnection(request, env);
      }

      if (url.pathname === '/api/ssh') {
        const clientIP = request.headers.get('CF-Connecting-IP');
        const retryAfter = getRateLimitRetryAfter(clientIP);
        if (retryAfter !== null) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': String(retryAfter) },
          });
        }

        // Check for resume-token (session re-attach)
        const resumeToken = url.searchParams.get('resume_token');
        const resumeSession = url.searchParams.get('session');
        if (resumeToken && resumeSession) {
          return await handleResumeSSHConnection(request, env, resumeSession, resumeToken);
        }

        // Check for one-time-token (from server management connect)
        const connectToken = url.searchParams.get('token');
        if (connectToken) {
          return await handleTokenSSHConnection(request, env, connectToken);
        }
        const shareRef = url.searchParams.get('share_ref');
        const shareTicket = url.searchParams.get('share_ticket');
        if (shareRef || shareTicket) {
          if (!shareRef || !shareTicket) {
            return Response.json({ error: 'Missing share connection ticket' }, { status: 403 });
          }
          return await handleShareSSHConnection(request, env, shareRef, shareTicket);
        }

        // Verify Turnstile if secret is configured (authenticated same-origin users already passed login)
        let verifiedUser: Awaited<ReturnType<typeof getAuthenticatedUser>> | undefined;
        if (env.TURNSTILE_SECRET) {
          // Check if user has a valid verification cookie
          const cookies = request.headers.get('Cookie') || '';
          const verifiedCookie = cookies
            .split(';')
            .find((c) => c.trim().startsWith('cf_verified='));
          const verifiedToken = verifiedCookie?.split('=')[1];

          if (
            !verifiedToken ||
            !(await isVerifiedTokenValid(verifiedToken, env.TURNSTILE_SECRET))
          ) {
            if (hasSameWebSocketOrigin(request, url)) {
              verifiedUser = await getAuthenticatedUser(request, env);
            }
            if (!verifiedUser) {
              // No valid cookie or user session, check Turnstile token
              const turnstileToken = url.searchParams.get('turnstile_token');
              if (!turnstileToken) {
                return Response.json({ error: 'Missing Turnstile token' }, { status: 403 });
              }
              const isValid = await verifyTurnstile(
                turnstileToken,
                env.TURNSTILE_SECRET,
                clientIP || ''
              );
              if (!isValid) {
                return Response.json({ error: 'Turnstile verification failed' }, { status: 403 });
              }
            }
          }
        }

        return await handleSSHConnection(request, env, verifiedUser);
      }

      if (url.pathname === '/api/health') {
        return Response.json({ status: 'ok', timestamp: Date.now() });
      }

      // Public, cached metadata only; never tied to sessions or user credentials.
      if (url.pathname === '/api/version') {
        return await handleVersionCheck(request);
      }

      // ==================== Cloudflare SSH CA 签发代理 ====================

      if (url.pathname === '/api/cf-ssh-ca/sign' && request.method === 'POST') {
        if (!hasSameWebSocketOrigin(request, url)) {
          return new Response('Forbidden', { status: 403 });
        }
        if (resolveAuthMode(env, request) !== 'cf_access' || !getCFAccessEmail(request)) {
          return Response.json({ error: 'Cloudflare Access authentication required' }, { status: 401 });
        }
        return await handleCloudflareSshCaSign(request);
      }

      // Return config info (includes GitHub auth availability)
      if (url.pathname === '/api/config') {
        const authMode = resolveAuthMode(env, request);
        const cfAccessEmail = getCFAccessEmail(request);
        const bound = !!currentAdminBinding(request) && authMode === 'github';
        return Response.json({
          turnstileEnabled: !!env.TURNSTILE_SECRET,
          sitekey: env.TURNSTILE_SITEKEY || '',
          // 密码模式/CF Access 模式下 GitHub 入口被禁用
          githubAuthEnabled: authMode === 'github' && !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
          // 保留现有 /api/config 字段名以兼容已加载的前端。
          githubAuthRequired: isAuthRequired(env) || authMode === 'cf_access',
          sshSharingEnabled: true,
          ...(env.DEBUG_MODE === 'true' ? { routeDebug: true } : {}),
          ...(rdpAssets && url.protocol === 'https:' ? { rdpEnabled: true } : {}),
          ...(rdpAssets?.peer && url.protocol === 'https:' && authMode !== 'anonymous' && env.RDP_AUTHORITY
            ? { rdpConnectorEnabled: true, ...(rdpAssets.connectorPreview ? { rdpConnectorPreview: true } : {}) } : {}),
          authMode,
          cfAccessEmail,
          // 浏览器预拉伸公开参数（盐非机密）；坏哈希时为 null
          passwordAuth: authMode === 'password' || bound ? getPasswordAuthParams(env) : null,
          ...(bound && getPasswordAuthParams(env) ? { adminBoundPasswordEnabled: true } : {}),
          ...(canBindAdminGitHub(request, env) ? { adminGitHubBindingEnabled: true } : {}),
          passwordHashInvalid:
            authMode === 'password' && parseAdminPasswordHash(env.ADMIN_PASSWORD_HASH) === 'invalid',
        });
      }

      if (rdpAssets && url.protocol === 'https:' && request.method === 'GET' &&
          url.pathname === '/' && [...url.searchParams.keys()].every(key => key === 'lang')) {
        // Keep the list and RDP frame in the same document. Never isolate the login flow on
        // the strength of a cookie alone. Bootstrap and every RDP resource still recheck access.
        const owner = await getAuthenticatedUser(request, env).catch(() => null);
        return createHtmlResponse(request, owner ? 'account' : 'public');
      }
      return createHtmlResponse(request);
    } catch {
      console.error('Worker request failed');
      return Response.json({ error: 'Internal Server Error' }, { status: 500 });
    }
  },
};

// ==================== Server management routes ====================

async function handleServersRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const receivedAt = Date.now();
  // 认证检查
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const stub = getUserDBStub(env, await userDbRouteKey(user));

  const login = /^\/api\/servers\/([1-9]\d*)\/route-login$/.exec(url.pathname);
  if (login && request.method === 'GET') {
    const token = /^cloudssh-login-v2,\s*route\.([\w-]{43})$/.exec(
      request.headers.get('Sec-WebSocket-Protocol') ?? ''
    )?.[1];
    if (!token || url.search || url.protocol !== 'https:' || !hasSameWebSocketOrigin(request, url) ||
        request.headers.get('Upgrade') !== 'websocket') return new Response(null, { status: 403 });
    if (getRateLimitRetryAfter(request.headers.get('CF-Connecting-IP')) !== null) {
      return new Response(null, { status: 429 });
    }
    // No browser-supplied identity headers, cookies, URLs or bearer subprotocol in the upgrade.
    return stub.fetch(new Request('https://internal/internal/route-login', { headers: {
      Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'cloudssh-login-v2',
      'x-route-user': String(user.id), 'x-route-site': url.origin, 'x-route-server': login[1],
      'x-route-owner': await routeOwner(request, user, env), 'x-route-login': token,
    } }));
  }
  const route = /^\/api\/servers\/([1-9]\d*)\/route$/.exec(url.pathname);
  if (route && request.method === 'POST') {
    if (url.protocol !== 'https:' || request.headers.get('Origin') !== url.origin ||
        request.headers.get('Content-Type') !== 'application/json') return new Response(null, { status: 403 });
    const input = await readRouteBody(request);
    if (!input || !['dial', 'authenticate', 'measure', 'measurePair', 'network', 'release'].includes(input.action)) {
      return new Response(null, { status: 400 });
    }
    const client = request.headers.get('CF-Connecting-IP');
    const ipRetry = client ? getRateLimitRetryAfter(`route:${input.action}:${client}`) : null;
    if (ipRetry !== null) {
      return new Response(null, { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(ipRetry) } });
    }
    const owner = await routeOwner(request, user, env);
    // The browser cannot supply the edge observation. Do not forward arbitrary
    // headers, any client-supplied path identifier or IPs to the local bridge.
    const observe = ['network', 'measure', 'measurePair', 'dial'].includes(input.action);
    const ingress = observe && client && /^[a-fA-F0-9:.]{2,45}$/.test(client)
      ? { ip: client, colo: request.cf?.colo } : undefined;
    const result = await stub.fetch(new Request('https://internal/internal/route', {
      method: 'POST', body: JSON.stringify({ site: url.origin, owner, userId: user.id, serverId: Number(route[1]), input, ingress }),
    }));
    const headers = new Headers({ 'Cache-Control': 'no-store' });
    if (!result.ok) {
      const retryAfter = result.status === 429 ? result.headers.get('Retry-After') : null;
      if (retryAfter && /^[1-9]\d{0,2}$/.test(retryAfter)) headers.set('Retry-After', retryAfter);
      return new Response(null, { status: result.status, headers });
    }
    const tag = result.headers.get('X-CloudSSH-Network');
    if (observe && tag && /^[\w-]{43}$/.test(tag)) headers.set('X-CloudSSH-Network', tag);
    if (input.action === 'network') return new Response(null, { status: 204, headers });
    if (input.action === 'measurePair') {
      const target = await result.json<{host:string;port:number;locationHint?:string}>();
      const measured = await measureWorkerRoute(env, target);
      const timing = measured === 'timeout' ? { sample: null, timedOut: true } : { sample: measured };
      return Response.json({ ...timing, processingMs: Date.now() - receivedAt }, { headers });
    }
    const value = await result.json<Record<string, unknown>>();
    if (input.action === 'dial') value.idleMs = parseIdleTimeout(env.IDLE_TIMEOUT);
    return Response.json(value, { headers });
  }

  // GET /api/servers
  if (url.pathname === '/api/servers' && request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/servers?user_id=${user.id}`, {
        method: 'GET',
      })
    );
  }

  // POST /api/servers
  if (url.pathname === '/api/servers' && request.method === 'POST') {
    const body = await request.json<Record<string, unknown>>();
    body.user_id = user.id;
    return stub.fetch(
      new Request('http://internal/internal/servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  // /api/servers/:id/connect
  const sharesMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/shares$/);
  if (sharesMatch) {
    const serverId = sharesMatch[1];
    if (request.method === 'GET') {
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}/shares?user_id=${user.id}`, {
          method: 'GET',
        })
      );
    }
    if (request.method === 'POST') {
      const body = await request.json<{
        expiresInMinutes?: number;
        maxSessionMinutes?: number;
        auditRetentionDays?: number;
      }>();
      const expiresInMinutes = Number(body.expiresInMinutes);
      const maxSessionMinutes = Number(body.maxSessionMinutes);
      // 审计保留天数：缺省 90；白名单与前端选项一致
      const auditRetentionDays =
        body.auditRetentionDays === undefined ? 90 : Number(body.auditRetentionDays);
      if (![5, 15, 30, 60].includes(expiresInMinutes)) {
        return Response.json({ error: 'Invalid share expiry' }, { status: 400 });
      }
      if (![15, 30, 60, 120].includes(maxSessionMinutes)) {
        return Response.json({ error: 'Invalid maximum session duration' }, { status: 400 });
      }
      if (![7, 30, 90, 180, 365].includes(auditRetentionDays)) {
        return Response.json({ error: 'Invalid audit retention' }, { status: 400 });
      }

      const token = createShareToken();
      const shareRef = await hashShareToken(token);
      const shareId = crypto.randomUUID();
      const expiresAt = Date.now() + expiresInMinutes * 60_000;
      const metadataResponse = await stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}/shares`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: user.id,
            share_id: shareId,
            share_ref: shareRef,
            expires_at: expiresAt,
            max_session_seconds: maxSessionMinutes * 60,
          }),
        })
      );
      if (!metadataResponse.ok) return metadataResponse;
      const metadata = await metadataResponse.json<{
        serverName: string;
        expiresAt: number;
        maxSessionSeconds: number;
      }>();

      const shareStub = env.SSH_SHARE.get(env.SSH_SHARE.idFromName(shareRef));
      const initResponse = await shareStub.fetch(
        new Request('http://internal/internal/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shareId,
            tokenHash: shareRef,
            ownerUserId: user.id,
            ownerGithubId: await userDbRouteKey(user),
            serverId: Number(serverId),
            serverName: metadata.serverName,
            expiresAt,
            maxSessionSeconds: maxSessionMinutes * 60,
            auditRetentionDays,
          }),
        })
      );
      if (!initResponse.ok) {
        await stub
          .fetch(
            new Request(`http://internal/internal/shares/${shareId}/status`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ user_id: user.id, status: 'revoked', closed_at: Date.now() }),
            })
          )
          .catch(() => null);
        return Response.json({ error: 'Failed to initialize share link' }, { status: 500 });
      }
      return Response.json(
        {
          id: shareId,
          url: `${url.origin}/#/share/${token}`,
          expiresAt,
          maxSessionSeconds: maxSessionMinutes * 60,
        },
        { status: 201 }
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/memory
  const memoryMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/memory$/);
  if (memoryMatch) {
    const serverId = memoryMatch[1];
    if (request.method === 'GET') {
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}/memory?user_id=${user.id}`, {
          method: 'GET',
        })
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/work-logs/:logId
  const singleWorkLogMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/work-logs\/(\d+)$/);
  if (singleWorkLogMatch) {
    const serverId = singleWorkLogMatch[1];
    const logId = singleWorkLogMatch[2];
    if (request.method === 'DELETE') {
      return stub.fetch(
        new Request(
          `http://internal/internal/servers/${serverId}/work-logs/${logId}?user_id=${user.id}`,
          {
            method: 'DELETE',
          }
        )
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/work-logs
  const workLogsMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/work-logs$/);
  if (workLogsMatch) {
    const serverId = workLogsMatch[1];
    if (request.method === 'POST') {
      const body = await request.json<Record<string, unknown>>();
      body.user_id = user.id;
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}/work-logs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/knowledge/batch
  const batchKnowledgeMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/knowledge\/batch$/);
  if (batchKnowledgeMatch) {
    const serverId = batchKnowledgeMatch[1];
    if (request.method === 'DELETE') {
      const body = await request.json<Record<string, unknown>>();
      body.user_id = user.id;
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}/knowledge/batch`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/knowledge/:kId
  const singleKnowledgeMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/knowledge\/(\d+)$/);
  if (singleKnowledgeMatch) {
    const serverId = singleKnowledgeMatch[1];
    const kId = singleKnowledgeMatch[2];
    if (request.method === 'DELETE') {
      return stub.fetch(
        new Request(
          `http://internal/internal/servers/${serverId}/knowledge/${kId}?user_id=${user.id}`,
          {
            method: 'DELETE',
          }
        )
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/knowledge
  const knowledgeMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/knowledge$/);
  if (knowledgeMatch) {
    const serverId = knowledgeMatch[1];
    if (request.method === 'POST') {
      const body = await request.json<Record<string, unknown>>();
      body.user_id = user.id;
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}/knowledge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
    }
    return new Response('Method Not Allowed', { status: 405 });
  }

  // /api/servers/:id/connect
  const connectMatch = url.pathname.match(/^\/api\/servers\/(\d+)\/connect$/);
  if (connectMatch && request.method === 'POST') {
    const serverId = connectMatch[1];
    let ephemeralCredential: string | undefined;
    let legacyRsaRetry: LegacyRsaRetry | undefined;
    try {
      const connectBody = await request.json<{ ephemeralCredential?: string; legacyRsaRetry?: unknown }>();
      if (typeof connectBody?.ephemeralCredential === 'string' && connectBody.ephemeralCredential.length <= 64 * 1024) {
        ephemeralCredential = connectBody.ephemeralCredential;
      }
      if (connectBody?.legacyRsaRetry !== undefined) {
        const retry = parseLegacyRsaRetry(connectBody.legacyRsaRetry);
        if (!retry) return Response.json({ error: 'Invalid RSA verification request' }, { status: 400 });
        legacyRsaRetry = retry;
      }
    } catch {
      /* 请求不带 JSON 正文属正常常规连接 */
    }

    const tokenRes = await stub.fetch(
      new Request(`http://internal/internal/servers/${serverId}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: user.id,
          ephemeralCredential,
          legacyRsaRetry,
          routeKey: await userDbRouteKey(user),
          ...(currentAdminBinding(request) && resolveAuthMode(env, request) !== 'cf_access'
            ? { adminSessionDigest: await bindingDigest(parseCookies(request).session) } : {}),
        }),
      })
    );

    if (!tokenRes.ok) return tokenRes;

    const { token, verifyLegacyRsa } = await tokenRes.json<{ token: string; verifyLegacyRsa?: boolean }>();
    if (legacyRsaRetry && verifyLegacyRsa !== true) {
      return Response.json({ error: 'RSA verification unavailable' }, { status: 409 });
    }
    const wsUrl = `wss://${url.host}/api/ssh?token=${token}`;

    return Response.json({ wsUrl, verifyLegacyRsa });
  }

  // /api/servers/:id
  const serverMatch = url.pathname.match(/^\/api\/servers\/(\d+)$/);
  if (serverMatch) {
    const serverId = serverMatch[1];

    // PUT /api/servers/:id
    if (request.method === 'PUT') {
      const body = await request.json<Record<string, unknown>>();
      body.user_id = user.id;
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
    }

    // DELETE /api/servers/:id
    if (request.method === 'DELETE') {
      return stub.fetch(
        new Request(`http://internal/internal/servers/${serverId}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: user.id }),
        })
      );
    }
  }

  return Response.json({ error: 'Not Found' }, { status: 404 });
}

// ==================== Theme routes ====================

async function handleThemeRoute(request: Request, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const stub = getUserDBStub(env, await userDbRouteKey(user));

  if (request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/theme?user_id=${user.id}`, {
        method: 'GET',
      })
    );
  }

  if (request.method === 'PUT') {
    let body: Record<string, unknown>;
    try {
      body = await request.json<Record<string, unknown>>();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // 支持多套主题 payload：{ themes: [...], active_id: ... }
    if (Array.isArray(body.themes)) {
      if (body.themes.length > MAX_CUSTOM_THEMES) {
        return Response.json({ error: 'Too many custom themes' }, { status: 400 });
      }
      const rawSerialized = JSON.stringify(body);
      if (new TextEncoder().encode(rawSerialized).byteLength > MAX_CUSTOM_THEMES * THEME_MAX_BYTES) {
        return Response.json({ error: 'Themes payload is too large' }, { status: 413 });
      }
      const normalizedPayload = normalizeUserThemePayload(body);
      if (!normalizedPayload) {
        return Response.json({ error: 'Invalid theme data' }, { status: 400 });
      }
      return stub.fetch(
        new Request('http://internal/internal/theme', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: user.id, theme_data: JSON.stringify(normalizedPayload) }),
        })
      );
    }

    // 兼容原有的单个主题保存：{ theme_data: ... }
    const rawThemeData = body.theme_data;
    if (!rawThemeData || typeof rawThemeData !== 'object' || Array.isArray(rawThemeData)) {
      return Response.json({ error: 'Invalid theme data' }, { status: 400 });
    }
    const rawSerializedTheme = JSON.stringify(rawThemeData);
    if (new TextEncoder().encode(rawSerializedTheme).byteLength > THEME_MAX_BYTES) {
      return Response.json({ error: 'Theme data is too large' }, { status: 413 });
    }
    const themeData = normalizeThemeData(rawThemeData);
    if (!themeData) {
      return Response.json({ error: 'Invalid theme data' }, { status: 400 });
    }
    const serializedTheme = JSON.stringify(themeData);
    return stub.fetch(
      new Request('http://internal/internal/theme', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: user.id, theme_data: serializedTheme }),
      })
    );
  }

  if (request.method === 'DELETE') {
    let themeId: string | null = null;
    try {
      const url = new URL(request.url);
      themeId = url.searchParams.get('id');
    } catch {
      // ignore malformed URL
    }
    const targetUrl = themeId
      ? `http://internal/internal/theme?user_id=${user.id}&theme_id=${encodeURIComponent(themeId)}`
      : `http://internal/internal/theme?user_id=${user.id}`;
    return stub.fetch(
      new Request(targetUrl, {
        method: 'DELETE',
      })
    );
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 });
}

// ==================== 移动端快捷键配置 routes ====================

async function handleMobileShortcutsRoute(request: Request, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const stub = getUserDBStub(env, await userDbRouteKey(user));

  if (request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/mobile-shortcuts?user_id=${user.id}`, {
        method: 'GET',
      })
    );
  }

  if (request.method === 'PUT') {
    const origin = request.headers.get('Origin');
    let requestOrigin: string | null = null;
    try {
      requestOrigin = new URL(request.url).origin;
    } catch {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (origin && origin !== requestOrigin) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    let body: unknown;
    try {
      body = await request.json<unknown>();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const rawSerialized = JSON.stringify(body);
    if (new TextEncoder().encode(rawSerialized).byteLength > SHORTCUTS_MAX_BYTES) {
      return Response.json({ error: 'Shortcuts payload is too large' }, { status: 413 });
    }

    const normalized = normalizeMobileShortcutsPayload(body);
    if (!normalized) {
      return Response.json({ error: 'Invalid shortcuts data' }, { status: 400 });
    }

    return stub.fetch(
      new Request('http://internal/internal/mobile-shortcuts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: user.id, shortcuts_data: JSON.stringify(normalized) }),
      })
    );
  }

  if (request.method === 'DELETE') {
    const origin = request.headers.get('Origin');
    let requestOrigin: string | null = null;
    try {
      requestOrigin = new URL(request.url).origin;
    } catch {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (origin && origin !== requestOrigin) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    return stub.fetch(
      new Request(`http://internal/internal/mobile-shortcuts?user_id=${user.id}`, {
        method: 'DELETE',
      })
    );
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 });
}

// ==================== known_hosts routes ====================

async function handleKnownHostsRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const stub = getUserDBStub(env, await userDbRouteKey(user));

  // GET /api/known-hosts?host=X&port=Y  → 获取特定主机指纹
  // GET /api/known-hosts                 → 列出所有已知主机
  if (request.method === 'GET') {
    const host = url.searchParams.get('host');
    const port = url.searchParams.get('port');
    const qs = new URLSearchParams({ user_id: String(user.id) });
    if (host) qs.set('host', host);
    if (port) qs.set('port', port);
    return stub.fetch(
      new Request(`http://internal/internal/known-hosts?${qs}`, {
        method: 'GET',
      })
    );
  }

  // POST 兼容旧客户端；PUT 按原指纹条件更新（旧 Worker 不会误当作无条件写入）。
  if (request.method === 'POST' || request.method === 'PUT') {
    const body = await request.json<Record<string, unknown>>();
    body.user_id = user.id;
    return stub.fetch(
      new Request('http://internal/internal/known-hosts', {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  // DELETE /api/known-hosts  → 删除主机指纹
  if (request.method === 'DELETE') {
    const body = await request.json<Record<string, unknown>>();
    body.user_id = user.id;
    return stub.fetch(
      new Request('http://internal/internal/known-hosts', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 });
}

// ==================== 命令片段 routes ====================

async function handleSnippetsRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }
  const stub = getUserDBStub(env, await userDbRouteKey(user));
  if (url.pathname === '/api/snippets' && request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/snippets?user_id=${user.id}`, { method: 'GET' })
    );
  }
  if (url.pathname === '/api/snippets' && request.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = await request.json<Record<string, unknown>>();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    body.user_id = user.id;
    return stub.fetch(
      new Request('http://internal/internal/snippets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }
  const snippetMatch = url.pathname.match(/^\/api\/snippets\/(\d+)$/);
  if (snippetMatch) {
    const snippetId = snippetMatch[1];
    if (request.method === 'PUT') {
      let body: Record<string, unknown>;
      try {
        body = await request.json<Record<string, unknown>>();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      body.user_id = user.id;
      return stub.fetch(
        new Request(`http://internal/internal/snippets/${snippetId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
    }
    if (request.method === 'DELETE') {
      return stub.fetch(
        new Request(`http://internal/internal/snippets/${snippetId}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: user.id }),
        })
      );
    }
  }
  return Response.json({ error: 'Not Found' }, { status: 404 });
}

// ==================== 凭据库 routes ====================

async function handleCredentialsRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }
  const stub = getUserDBStub(env, await userDbRouteKey(user));

  if (url.pathname === '/api/credentials' && request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/credentials?user_id=${user.id}`, { method: 'GET' })
    );
  }
  if (url.pathname === '/api/credentials' && request.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = await request.json<Record<string, unknown>>();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    body.user_id = user.id;
    return stub.fetch(
      new Request('http://internal/internal/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  const credMatch = url.pathname.match(/^\/api\/credentials\/(\d+)$/);
  if (credMatch) {
    const credentialId = credMatch[1];
    if (request.method === 'PUT') {
      let body: Record<string, unknown>;
      try {
        body = await request.json<Record<string, unknown>>();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      body.user_id = user.id;
      return stub.fetch(
        new Request(`http://internal/internal/credentials/${credentialId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
    }
    if (request.method === 'DELETE') {
      return stub.fetch(
        new Request(`http://internal/internal/credentials/${credentialId}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: user.id }),
        })
      );
    }
  }

  return Response.json({ error: 'Not Found' }, { status: 404 });
}

// ==================== Expiry reminder routes ====================

async function handleExpiryRemindersRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  if (request.method !== 'GET') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
  }

  const stub = getUserDBStub(env, await userDbRouteKey(user));

  if (url.pathname === '/api/user/expiry-reminders' && request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/expiry-reminders?user_id=${user.id}`, {
        method: 'GET',
      })
    );
  }

  if (url.pathname === '/api/user/expiry-reminders' && request.method === 'PUT') {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    return stub.fetch(
      new Request('http://internal/internal/expiry-reminders', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, user_id: user.id }),
      })
    );
  }

  if (url.pathname === '/api/user/expiry-reminders/test' && request.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    return stub.fetch(
      new Request('http://internal/internal/expiry-reminders/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, user_id: user.id }),
      })
    );
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 });
}

// ==================== AI config routes ====================

function isSameBaseUrl(urlA: string, urlB: string): boolean {
  try {
    return normalizeAIBaseUrl(urlA) === normalizeAIBaseUrl(urlB);
  } catch {
    return false;
  }
}

function sanitizeAIErrorMessage(msg: string, secret?: string): string {
  let sanitized = msg;
  if (secret && secret.length >= 4) {
    sanitized = sanitized.replaceAll(secret, '***');
  }
  // 脱敏潜在的 Bearer token 格式
  sanitized = sanitized.replace(/Bearer\s+[a-zA-Z0-9_\-.]{8,}/gi, 'Bearer ***');
  return sanitized;
}

async function handleAIRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  // 同源安全校验（CSRF 防护）
  if (request.method === 'POST' || request.method === 'PUT') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
  }

  const stub = getUserDBStub(env, await userDbRouteKey(user));

  // GET /api/ai/config — return current AI config (masked)
  if (url.pathname === '/api/ai/config' && request.method === 'GET') {
    return stub.fetch(
      new Request(`http://internal/internal/ai-config?user_id=${user.id}`, {
        method: 'GET',
      })
    );
  }

  // PUT /api/ai/config — save AI config
  if (url.pathname === '/api/ai/config' && request.method === 'PUT') {
    const body = await request.json<Record<string, unknown>>();
    body.user_id = user.id;

    // SSRF validation for base_url
    if (body.base_url) {
      try {
        body.base_url = normalizeAIBaseUrl(body.base_url as string);
      } catch {
        return Response.json({ error: 'Invalid Responses API address', code: 'responses_address' }, { status: 400 });
      }
      const { validateBaseUrlWithDNS } = await import('./agent/ssrf');
      const check = await validateBaseUrlWithDNS(body.base_url as string);
      if (!check.valid) {
        return Response.json({ error: check.reason }, { status: 400 });
      }
    }

    return stub.fetch(
      new Request('http://internal/internal/ai-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  }

  // POST /api/ai/models — proxy model list from user's LLM provider
  if (url.pathname === '/api/ai/models' && request.method === 'POST') {
    return handleAIModelsProxy(request, user.id, stub);
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 });
}

async function handleAIModelsProxy(
  request: Request,
  userId: number,
  stub: DurableObjectStub
): Promise<Response> {
  const { base_url, api_key } = await request.json<{ base_url?: string; api_key?: string }>();

  let effectiveBaseUrl = base_url?.trim() || '';
  let effectiveApiKey = api_key?.trim() || '';

  // 若未显式传入 api_key，尝试从已保存配置中安全读取
  if (!effectiveApiKey) {
    const savedRes = await stub.fetch(
      new Request(`http://internal/internal/ai-config/decrypt?user_id=${userId}`)
    );
    if (savedRes.ok) {
      const saved = (await savedRes.json()) as { base_url?: string; api_key?: string };
      const savedBaseUrl = saved.base_url?.trim() || '';
      const savedApiKey = saved.api_key?.trim() || '';

      // 若请求未传 base_url，则采用已保存的 base_url
      if (!effectiveBaseUrl && savedBaseUrl) {
        effectiveBaseUrl = savedBaseUrl;
      }

      // 核心安全防护（防凭据外带 Credential Exfiltration）：
      // 使用已存凭证时，请求的 base_url 必须与已保存并绑定的 base_url 一致。
      // 严禁将用户针对某一服务商的密钥发送至未经授权的第三方新地址！
      if (effectiveBaseUrl && savedBaseUrl && isSameBaseUrl(effectiveBaseUrl, savedBaseUrl)) {
        effectiveApiKey = savedApiKey;
      } else if (effectiveBaseUrl && savedBaseUrl && !isSameBaseUrl(effectiveBaseUrl, savedBaseUrl)) {
        return Response.json(
          { error: '接口地址与已保存配置不一致，请提供对应的 API 密钥' },
          { status: 400 }
        );
      }
    }
  }

  if (!effectiveBaseUrl || !effectiveApiKey) {
    return Response.json({ error: 'Missing base_url or api_key' }, { status: 400 });
  }

  try {
    effectiveBaseUrl = normalizeAIBaseUrl(effectiveBaseUrl);
  } catch {
    return Response.json({ error: 'Invalid Responses API address', code: 'responses_address' }, { status: 400 });
  }

  // SSRF validation
  const { validateBaseUrlWithDNS } = await import('./agent/ssrf');
  const check = await validateBaseUrlWithDNS(effectiveBaseUrl);
  if (!check.valid) {
    return Response.json({ error: check.reason }, { status: 400 });
  }

  try {
    const modelsUrl = `${effectiveBaseUrl}/models`;

    const res = await fetch(modelsUrl, {
      redirect: 'manual', // Cloudflare Workers only supports 'follow' or 'manual'
      headers: {
        ...getAIRequestHeaders(),
        Authorization: `Bearer ${effectiveApiKey}`,
      },
      signal: AbortSignal.timeout(10000),
    });

    if (res.status >= 300 && res.status < 400) {
      return Response.json(
        { error: 'SSRF Protection: Redirects are not allowed' },
        { status: 403 }
      );
    }

    if (!res.ok) {
      if (res.status === 404) {
        return Response.json({
          models: [],
          fallback: true,
          reason: 'Provider does not support /models endpoint',
        });
      }
      if (res.status === 401 || res.status === 403) {
        return Response.json(
          { error: 'API Key invalid or insufficient permissions' },
          { status: res.status }
        );
      }
      return Response.json({ error: `Provider returned ${res.status}` }, { status: 502 });
    }

    const data = (await res.json()) as any;

    let rawModels: any[] = [];
    if (Array.isArray(data)) {
      rawModels = data;
    } else if (data && Array.isArray(data.data)) {
      rawModels = data.data;
    } else if (data && Array.isArray(data.models)) {
      rawModels = data.models;
    }

    const models = rawModels
      .filter((m: any) => {
        const id = m.id || '';
        return !/embedding|whisper|tts|dall-e|moderation|rerank/i.test(id);
      })
      .map((m: any) => ({ id: m.id, ...readProviderModelLimits(m) }))
      .sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));

    return Response.json({ models, fallback: false });
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    return Response.json({
      models: [],
      fallback: true,
      reason: sanitizeAIErrorMessage(errMsg, effectiveApiKey),
    });
  }
}

// ==================== SSH connection handlers ====================

function parseRequestUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

function hasSameWebSocketOrigin(request: Request, url: URL): boolean {
  return request.headers.get('Origin') === url.origin;
}

async function handleSSHConnection(
  request: Request,
  env: Env,
  authenticatedUser?: Awaited<ReturnType<typeof getAuthenticatedUser>>
): Promise<Response> {
  const upgradeHeader = request.headers.get('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 426 });
  }

  const url = parseRequestUrl(request.url);
  if (!url) return Response.json({ error: 'Invalid request URL' }, { status: 400 });

  // Prevent Cross-Site WebSocket Hijacking / Quota Leeching
  if (!hasSameWebSocketOrigin(request, url)) {
    return new Response('Forbidden', { status: 403 });
  }

  if ((isAuthRequired(env) || resolveAuthMode(env, request) === 'cf_access') &&
      !(authenticatedUser ?? await getAuthenticatedUser(request, env))) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const sessionName = `session:${Date.now()}:${crypto.randomUUID()}`;
  const doId = env.SSH_SESSION.idFromName(sessionName);
  // 匿名路径不做自动推断（Worker 在 upgrade 时拿不到 host）；
  // 仅尊重用户通过前端下拉手动传入的 ?region= 覆盖值
  const region = validateRegion(url.searchParams.get('region'));
  const stub = region
    ? env.SSH_SESSION.get(doId, { locationHint: region } as any)
    : env.SSH_SESSION.get(doId);

  const doUrl = parseRequestUrl(request.url);
  if (!doUrl) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  doUrl.searchParams.set('session', sessionName);

  const headers = new Headers(request.headers);
  headers.set('x-cloudflare-colo', (request as any).cf?.colo || 'UNKNOWN');
  headers.delete('x-ssh-config'); // 防御：禁止匿名连接通过 HTTP 头注入配置
  headers.delete('x-share-device-key');

  return stub.fetch(new Request(doUrl.toString(), { headers }));
}

/**
 * 处理会话秒级断线重连 (Session Re-attach)
 * 流程：通过 sessionName 路由至原 DO 实例，并附带 resumeToken 鉴权
 */
async function handleResumeSSHConnection(
  request: Request,
  env: Env,
  sessionName: string,
  resumeToken: string
): Promise<Response> {
  const url = parseRequestUrl(request.url);
  if (!url) return Response.json({ error: 'Invalid request URL' }, { status: 400 });

  if (!hasSameWebSocketOrigin(request, url)) {
    return new Response('Forbidden', { status: 403 });
  }

  const accessMode = resolveAuthMode(env, request) === 'cf_access';
  const loginRequired = isAuthRequired(env) || accessMode;
  const authenticated = loginRequired ? await getAuthenticatedUser(request, env) : undefined;
  // Access lookup failures remain fail-closed. A public share recipient, however,
  // may resume only a device-bound share; the DO checks its actual stored policy.
  if (accessMode && !authenticated) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }
  const shareResumeOnly = loginRequired && !authenticated;

  const doId = env.SSH_SESSION.idFromName(sessionName);
  const stub = env.SSH_SESSION.get(doId);

  const doUrl = parseRequestUrl(request.url);
  if (!doUrl) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  doUrl.searchParams.set('session', sessionName);
  doUrl.searchParams.set('resume_token', resumeToken);

  const headers = new Headers(request.headers);
  headers.set('x-cloudflare-colo', (request as any).cf?.colo || 'UNKNOWN');
  headers.delete('x-ssh-config');
  headers.delete('x-share-device-key');
  headers.delete('x-ssh-share-resume-only');
  await setAdminAttachmentScope(request, env, headers, authenticated);
  if (shareResumeOnly) headers.set('x-ssh-share-resume-only', 'true');

  return stub.fetch(new Request(doUrl.toString(), { headers }));
}

async function handleShareClaim(request: Request, url: URL, env: Env): Promise<Response> {
  const retryAfter = getRateLimitRetryAfter(request.headers.get('CF-Connecting-IP'));
  if (retryAfter !== null) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: { 'Retry-After': String(retryAfter) },
    });
  }
  const scope = shareAuthScope(request, env);
  if (scope.authMode === 'cf_access' && !getCFAccessEmail(request)) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }
  let body: { token?: string; devicePubKey?: string };
  try {
    body = await request.json<{ token?: string; devicePubKey?: string }>();
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  if (typeof body.token !== 'string' || !/^[A-Za-z0-9_-]{40,128}$/.test(body.token)) {
    return Response.json({ error: 'Invalid share link' }, { status: 400 });
  }
  // 可选的设备绑定公钥（SPKI base64url）；格式非法时直接拒绝，避免静默降级。
  if (
    body.devicePubKey !== undefined &&
    (typeof body.devicePubKey !== 'string' || !/^[A-Za-z0-9_-]{80,600}$/.test(body.devicePubKey))
  ) {
    return Response.json({ error: 'Invalid device public key' }, { status: 400 });
  }
  const shareRef = await hashShareToken(body.token);
  const shareStub = env.SSH_SHARE.get(env.SSH_SHARE.idFromName(shareRef));
  const claimResponse = await shareStub.fetch(
    new Request('http://internal/internal/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: body.token, devicePubKey: body.devicePubKey, ...scope }),
    })
  );
  if (!claimResponse.ok) return claimResponse;
  const claim = await claimResponse.json<{
    ticket: string;
    serverName: string;
    sessionExpiresAt: number;
  }>();
  return Response.json({
    wsUrl: `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}/api/ssh?share_ref=${encodeURIComponent(shareRef)}&share_ticket=${encodeURIComponent(claim.ticket)}`,
    serverName: claim.serverName,
    sessionExpiresAt: claim.sessionExpiresAt,
  });
}

async function handleShareOwnerRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) return Response.json({ error: 'Authentication required' }, { status: 401 });
  const match = url.pathname.match(/^\/api\/shares\/([^/]+)(?:\/audit)?$/);
  if (!match) return new Response('Not Found', { status: 404 });
  const shareId = decodeURIComponent(match[1]);
  const ownerStub = getUserDBStub(env, await userDbRouteKey(user));
  const metadataResponse = await ownerStub.fetch(
    new Request(
      `http://internal/internal/shares/${encodeURIComponent(shareId)}?user_id=${user.id}`,
      { method: 'GET' }
    )
  );
  if (!metadataResponse.ok) return metadataResponse;
  const metadata = await metadataResponse.json<{ shareRef: string }>();
  const shareStub = env.SSH_SHARE.get(env.SSH_SHARE.idFromName(metadata.shareRef));

  if (url.pathname.endsWith('/audit') && request.method === 'GET') {
    const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 500));
    return shareStub.fetch(
      new Request(
        `http://internal/internal/owner-view?owner_user_id=${user.id}&after=${after}&limit=${limit}`,
        { method: 'GET' }
      )
    );
  }
  if (url.pathname.endsWith('/audit') && request.method === 'DELETE') {
    return shareStub.fetch(
      new Request('http://internal/internal/audit/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerUserId: user.id }),
      })
    );
  }
  if (!url.pathname.endsWith('/audit') && request.method === 'DELETE') {
    return shareStub.fetch(new Request('http://internal/internal/revoke', { method: 'POST' }));
  }
  return new Response('Method Not Allowed', { status: 405 });
}

function shareAuthScope(request: Request, env: Env) {
  const authMode = resolveAuthMode(env, request);
  const binding = authMode === 'cf_access' ? null : currentAdminBinding(request);
  return { authMode, ...(binding ? { adminOwner: String(binding.githubId), adminRevision: binding.revision } : {}) };
}

async function handleShareSSHConnection(
  request: Request,
  env: Env,
  shareRef: string,
  ticket: string
): Promise<Response> {
  if (request.headers.get('Upgrade') !== 'websocket') {
    return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 426 });
  }
  const url = parseRequestUrl(request.url);
  if (!url) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  if (!hasSameWebSocketOrigin(request, url)) return new Response('Forbidden', { status: 403 });
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(shareRef) || !/^[A-Za-z0-9_-]{40,128}$/.test(ticket)) {
    return Response.json({ error: 'Invalid share connection ticket' }, { status: 400 });
  }
  const scope = shareAuthScope(request, env);
  if (scope.authMode === 'cf_access' && !getCFAccessEmail(request)) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const sessionName = `share-session:${crypto.randomUUID()}`;
  const shareStub = env.SSH_SHARE.get(env.SSH_SHARE.idFromName(shareRef));
  const configResponse = await shareStub.fetch(
    new Request('http://internal/internal/connect/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, sessionName, ...scope }),
    })
  );
  if (!configResponse.ok) return configResponse;
  const { config, devicePubKey } = await configResponse.json<{
    config: SSHConnectionConfig;
    serverName: string;
    devicePubKey?: string | null;
  }>();
  if (!config.sessionPolicy || config.sessionPolicy.shareRef !== shareRef) {
    return Response.json({ error: 'Invalid share session policy' }, { status: 500 });
  }
  // 本地管理员（密码模式）拥有的分享不受 GitHub 白名单约束。
  if (!isSshIdentityAllowed(env, config.githubId) ||
      (resolveAuthMode(env, request) !== 'cf_access' && !bindingAllows(request, config.githubId))) {
    return Response.json({ error: 'Share owner is no longer allowed' }, { status: 403 });
  }

  const doId = env.SSH_SESSION.idFromName(sessionName);
  const hint = validateRegion(config.locationHint);
  const sessionStub = hint
    ? env.SSH_SESSION.get(doId, { locationHint: hint } as any)
    : env.SSH_SESSION.get(doId);
  const doUrl = parseRequestUrl(request.url);
  if (!doUrl) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  doUrl.searchParams.delete('share_ref');
  doUrl.searchParams.delete('share_ticket');
  doUrl.searchParams.set('session', sessionName);
  const headers = new Headers(request.headers);
  headers.set('x-cloudflare-colo', (request as any).cf?.colo || 'UNKNOWN');
  headers.set('x-ssh-config', encodeURIComponent(JSON.stringify(config)));
  // Clear the external header even when claim did not bind a device.
  // Only claim → ShareDO → consume may supply the authoritative resume key.
  headers.delete('x-share-device-key');
  if (typeof devicePubKey === 'string' && devicePubKey) {
    headers.set('x-share-device-key', devicePubKey);
  }
  return sessionStub.fetch(new Request(doUrl.toString(), { headers }));
}

/**
 * 处理通过 one-time-token 发起的 SSH 连接
 * 流程：从 UserDBDO 消费 token 获取凭据 → 传给 SSHSessionDO
 */
async function handleTokenSSHConnection(
  request: Request,
  env: Env,
  token: string
): Promise<Response> {
  const upgradeHeader = request.headers.get('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 426 });
  }

  const url = parseRequestUrl(request.url);
  if (!url) return Response.json({ error: 'Invalid request URL' }, { status: 400 });

  // Prevent Cross-Site WebSocket Hijacking
  if (!hasSameWebSocketOrigin(request, url)) {
    return new Response('Forbidden', { status: 403 });
  }

  const authMode = resolveAuthMode(env, request);
  const bound = !!currentAdminBinding(request) && authMode !== 'cf_access';
  const loginRequired = isAuthRequired(env) || authMode === 'cf_access' || bound;
  const authenticatedUser = loginRequired ? await getAuthenticatedUser(request, env) : null;
  if (loginRequired && !authenticatedUser) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  // 从 UserDBDO 消费 token，获取连接配置
  const routeKey = connectTokenRouteKey(token);
  if (!routeKey) {
    return Response.json({ error: 'Invalid token format' }, { status: 400 });
  }
  const boundTicket = token.slice(routeKey.length + 1).startsWith('ag1.');
  if (boundTicket !== bound || (bound && (!bindingAllows(request, routeKey) ||
      !token.startsWith(`${routeKey}:ag1.${await bindingDigest(parseCookies(request).session)}.`)))) {
    return Response.json({ error: 'Connection ticket no longer belongs to this login' }, { status: 403 });
  }
  if (!isConnectTokenRouteAllowed(authMode, routeKey)) {
    return Response.json({ error: 'Connection token was issued under a different auth mode' }, { status: 403 });
  }
  // Check ownership before consuming: another account must not invalidate this one-time token.
  if (authenticatedUser && routeKey !== await userDbRouteKey(authenticatedUser)) {
    return Response.json({ error: 'Connection token does not belong to this account' }, { status: 403 });
  }
  const stub = getUserDBStub(env, routeKey);
  const tokenRes = await stub.fetch(
    new Request('http://internal/internal/connect-token/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
  );

  if (!tokenRes.ok) {
    return Response.json({ error: 'Invalid or expired connection token' }, { status: 403 });
  }

  const config = await tokenRes.json<SSHConnectionConfig>();
  // 本地管理员与 Access 哨兵不适用 GitHub 白名单；GitHub 用户照常校验
  if (!isSshIdentityAllowed(env, config.githubId) || (bound && !bindingAllows(request, config.githubId))) {
    return Response.json({ error: 'GitHub account is not allowed' }, { status: 403 });
  }
  if (authenticatedUser && String(authenticatedUser.github_id) !== String(config.githubId)) {
    return Response.json(
      { error: 'Connection token does not belong to this GitHub account' },
      { status: 403 }
    );
  }

  const sessionName = `session:${Date.now()}:${crypto.randomUUID()}`;
  const doId = env.SSH_SESSION.idFromName(sessionName);
  // Token 路径：locationHint 由 user-db.handleConnectServer 按最外层直连节点计算并写入 config
  // （优先级：入口服务器手动 region → 入口 DB 持久化 inferred_hint → undefined）
  // 这里仅做白名单过滤，连接阶段不会再次调用 IPinfo
  const hint = validateRegion(config.locationHint);
  const doStub = hint
    ? env.SSH_SESSION.get(doId, { locationHint: hint } as any)
    : env.SSH_SESSION.get(doId);

  const doUrl = parseRequestUrl(request.url);
  if (!doUrl) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  doUrl.searchParams.delete('token');
  doUrl.searchParams.set('session', sessionName);

  const headers = new Headers(request.headers);
  headers.set('x-cloudflare-colo', (request as any).cf?.colo || 'UNKNOWN');
  if (bound) config.adminSessionDigest = await bindingDigest(parseCookies(request).session);
  headers.set('x-ssh-config', encodeURIComponent(JSON.stringify(config)));
  headers.delete('x-share-device-key');

  const doRequest = new Request(doUrl.toString(), {
    headers: headers,
  });

  return doStub.fetch(doRequest);
}

const sessionUuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const sessionUuidPattern = new RegExp(`^${sessionUuid}$`);
const sshSessionNamePattern = new RegExp(`^(?:session:\\d{1,16}:|share-session:)${sessionUuid}$`);

async function readRouteBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let text = '';
  let remaining = 128 * 1024;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      remaining -= value.length;
      if (remaining < 0) { void reader.cancel(); return null; }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    return typeof body?.action === 'string' ? body as { action: string } : null;
  } catch { return null; }
}

async function routeOwner(request: Request, user: UserInfo, env: Env) {
  const mode = resolveAuthMode(env, request);
  const session = mode === 'cf_access' ? '' : parseCookies(request).session;
  return bindingDigest(JSON.stringify([mode, await userDbRouteKey(user), session]));
}

async function handleLocalAgentConnection(request: Request, env: Env): Promise<Response> {
  const upgradeHeader = request.headers.get('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 426 });
  }
  const url = parseRequestUrl(request.url);
  if (!url) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  if (!hasSameWebSocketOrigin(request, url)) {
    return new Response('Forbidden', { status: 403 });
  }
  const clientIP = request.headers.get('CF-Connecting-IP');
  const retryAfter = getRateLimitRetryAfter(clientIP);
  if (retryAfter !== null) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: { 'Retry-After': String(retryAfter) },
    });
  }
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }
  const routeKey = await userDbRouteKey(user);
  const doId = env.SSH_SESSION.idFromName(`local-agent:${Date.now()}:${crypto.randomUUID()}`);
  const doStub = env.SSH_SESSION.get(doId);
  const headers = new Headers(request.headers);
  headers.delete('x-ssh-config');
  headers.delete('x-share-device-key');
  headers.delete('x-agent-server-id');
  headers.delete('x-agent-session-id');
  const protocols = headers.get('Sec-WebSocket-Protocol');
  if (url.search) return new Response(null, { status: 400 });
  if (protocols !== null) {
    const agentToken = /^cloudssh-agent-v1,\s*route\.([\w-]{43})$/.exec(protocols)?.[1];
    if (url.protocol !== 'https:' || !agentToken) return new Response(null, { status: 403 });
    const result = await getUserDBStub(env, routeKey).fetch(new Request('https://internal/internal/route', {
      method: 'POST', body: JSON.stringify({ site: url.origin, owner: await routeOwner(request, user, env),
        userId: user.id, input: { action: 'agent', agentToken } }),
    }));
    if (!result.ok) return new Response(null, { status: 403 });
    const {serverId, sessionId} = await result.json<{serverId:number;sessionId:string}>();
    headers.set('x-agent-server-id', String(serverId));
    headers.set('x-agent-session-id', sessionId);
    headers.set('Sec-WebSocket-Protocol', 'cloudssh-agent-v1');
  }
  headers.set('x-agent-user-id', String(user.id));
  headers.set('x-agent-route-key', routeKey);
  return doStub.fetch(new Request(url.toString(), { headers }));
}

async function handleSFTPAttachConnection(request: Request, env: Env): Promise<Response> {
  const upgradeHeader = request.headers.get('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 426 });
  }

  const url = parseRequestUrl(request.url);
  if (!url) return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  if (!hasSameWebSocketOrigin(request, url)) {
    return new Response('Forbidden', { status: 403 });
  }
  if (resolveAuthMode(env, request) === 'cf_access' && !getCFAccessEmail(request)) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const sessionName = url.searchParams.get('session');
  const token = url.searchParams.get('token');
  if (!sessionName || !token || !sshSessionNamePattern.test(sessionName) || !sessionUuidPattern.test(token)) {
    return Response.json({ error: 'Invalid SFTP attach token' }, { status: 403 });
  }
  const retryAfter = getRateLimitRetryAfter(request.headers.get('CF-Connecting-IP'));
  if (retryAfter !== null) {
    return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': String(retryAfter) } });
  }

  const doId = env.SSH_SESSION.idFromName(sessionName);
  const stub = env.SSH_SESSION.get(doId);
  const headers = new Headers(request.headers);
  headers.delete('x-share-device-key');
  headers.delete('x-ssh-config');
  await setAdminAttachmentScope(request, env, headers);
  return stub.fetch(new Request(request, { headers }));
}

async function setAdminAttachmentScope(request: Request, env: Env, headers: Headers, authenticated?: UserInfo | null): Promise<void> {
  headers.delete('x-ssh-admin-binding');
  const binding = currentAdminBinding(request);
  if (!binding || resolveAuthMode(env, request) === 'cf_access') return;
  const authorized = authenticated === undefined ? await getAuthenticatedUser(request, env) : authenticated;
  const digest = authorized ? await bindingDigest(parseCookies(request).session) : '';
  headers.set('x-ssh-admin-binding', `${binding.githubId}:${digest}`);
}
