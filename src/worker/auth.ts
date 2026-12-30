import type { Env, PasswordAuthParams, UserInfo } from '../types';
import { bindingAllows, bindingDigest, currentAdminBinding, validGitHubId, type AdminGitHubBinding } from './admin-binding-state';

/**
 * GitHub OAuth 流程处理 + Session 中间件 + 单管理员密码认证
 */

// ==================== Cookie 工具 ====================

export function parseCookies(request: Request): Record<string, string> {
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const [key, ...vals] = part.trim().split('=');
    if (key) cookies[key.trim()] = vals.join('=').trim();
  }
  return cookies;
}

export function getBaseUrl(env: Env, request: Request): string {
  if (env.BASE_URL) return env.BASE_URL.replace(/\/$/, '');
  // request.url 由 Workers 运行时保证为合法绝对 URL；防御性兜底避免抛错。
  try {
    const url = new URL(request.url);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

// ==================== 获取 UserDBDO stub ====================

export function getUserDBStub(env: Env, githubId: string | number): DurableObjectStub {
  const id = env.USER_DB.idFromName(githubId.toString());
  return env.USER_DB.get(id);
}

// ==================== 单管理员密码认证 ====================

/**
 * 本地管理员哨兵路由键。GitHub 用户 ID 恒为正整数，-1 无碰撞；
 * 全系统（会话/一次性令牌/分享 owner_github_id/AI 配置）都用它定位
 * 本地管理员的专属 UserDBDO 实例（idFromName('-1')）。
 */
const LOCAL_ADMIN_GITHUB_ID = -1;
export { LOCAL_ADMIN_GITHUB_ID };
const LOCAL_ADMIN_ROUTE_KEY = String(LOCAL_ADMIN_GITHUB_ID);

/** Cloudflare Access 模式下的哨兵用户 ID，避免与 GitHub 正整数或本地管理员 (-1) 碰撞 */
export const CF_ACCESS_USER_GITHUB_ID = -2;

/** 会话令牌内嵌的密码代际指纹长度（sha256 前 8 hex）；换 ADMIN_PASSWORD_HASH 即吊销全部旧会话 */
const ADMIN_HASH_FINGERPRINT_LEN = 8;

export type AuthMode = 'password' | 'cf_access' | 'github' | 'anonymous';

/** Browser account identity is distinct from native Access admission. Never trust HTTP headers. */
const accessIdentities = new WeakMap<Request, string | null>();
const accessAdmissions = new WeakSet<Request>();
/** Even a failed lookup must not fall back to a less restrictive application flow. */
export function hasNativeAccessContext(request: Request): boolean {
  return accessIdentities.has(request);
}

/** Native ctx.access is set by the runtime only after Access authenticates this invocation. */
export function hasVerifiedAccessContext(request: Request): boolean {
  return accessAdmissions.has(request);
}

export async function initializeAccessIdentity(
  request: Request,
  ctx?: Pick<ExecutionContext, 'access'>
): Promise<void> {
  accessIdentities.delete(request);
  accessAdmissions.delete(request);
  if (!ctx?.access) return;
  // Keep Access mode even on malformed context/identity lookup failure: no GitHub fallback.
  accessIdentities.set(request, null);
  const aud = ctx.access.aud;
  if (typeof aud !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(aud)) return;
  accessAdmissions.add(request);
  // Only exact machine endpoints use native admission plus their own capability instead of user profile data.
  const path = new URL(request.url).pathname;
  if (path === '/mcp' || /^\/api\/rdp\/device\/(register|challenge|standby|attach)$/.test(path)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const identity = await Promise.race([
      ctx.access.getIdentity(),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 4000); }),
    ]);
    const email = identity?.email;
    if (typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email.trim())) {
      accessIdentities.set(request, email.trim().toLowerCase());
    }
  } catch {
    // Access verification must fail closed; do not log identity/JWT material.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function getCFAccessEmail(request: Request): string | null {
  return accessIdentities.get(request) ?? null;
}

/**
 * 生成基于邮箱的确定性 UserDBDO 路由键。
 * 格式为 `cf-` 加 SHA-256 前 128 位。邮箱是 ASCII，旧的 FNV 高半段只随长度变化，
 * 32 位碰撞会把两个 Access 用户送进同一个库。
 */
export async function getAccessUserRouteKey(email: string): Promise<string> {
  const clean = email.toLowerCase().trim();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean));
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
  // 路由键不含冒号，连接令牌仍是 `routeKey:secret`。不用邮箱前缀，避免把身份写进 DO 名称。
  return `cf-${hex}`;
}

const ACCESS_USER_ROUTE_KEY_RE = /^cf-[0-9a-f]{32}$/;

/** Access 用户的库不在哨兵 github_id=-2 上，而在按邮箱算出的路由键上。 */
export async function userDbRouteKey(user: UserInfo): Promise<string> {
  if (user.github_id === CF_ACCESS_USER_GITHUB_ID) {
    const email = user.email?.trim() ?? '';
    if (!email.includes('@')) {
      throw new Error('Cloudflare Access user is missing a verified email');
    }
    return getAccessUserRouteKey(email);
  }
  return String(user.github_id);
}

export function isAccessUserRouteKey(value: string): boolean {
  return ACCESS_USER_ROUTE_KEY_RE.test(value);
}

export const sessionUuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const connectSecretPattern = new RegExp(`^(?:ag1\\.[a-f0-9]{64}\\.)?${sessionUuid}$`);

/** UserDBDO 签发 routeKey:UUID；已绑定管理员的 UUID 前另有会话摘要。 */
export function connectTokenRouteKey(token: string): string | null {
  const colon = token.indexOf(':');
  if (colon < 1 || !connectSecretPattern.test(token.slice(colon + 1))) return null;
  const routeKey = token.slice(0, colon);
  return isAccessUserRouteKey(routeKey) || routeKey === LOCAL_ADMIN_ROUTE_KEY ||
    (/^[1-9]\d{0,15}$/.test(routeKey) && validGitHubId(Number(routeKey))) ? routeKey : null;
}

export function isConnectTokenRouteAllowed(mode: AuthMode, routeKey: string): boolean {
  if (mode === 'password') return routeKey === LOCAL_ADMIN_ROUTE_KEY;
  if (mode === 'cf_access') return isAccessUserRouteKey(routeKey);
  return mode === 'github' && /^[1-9]\d*$/.test(routeKey);
}

/**
 * 认证模式解析（优先级）：
 * - ADMIN_PASSWORD_HASH 非空 → 密码模式（GitHub 配置原地保留但路由禁用）
 * - request 具有 ctx.access 认证上下文，或 env.CF_ACCESS === 'true' → CF Access 模式
 * - 仅 GitHub ID+SECRET → GitHub 模式
 * - 都无 → 匿名模式
 * 哈希非空但格式损坏时仍返回 'password'：登录 fail closed，绝不静默回退。
 */
export function resolveAuthMode(env: Env, request?: Request): AuthMode {
  const hash = env.ADMIN_PASSWORD_HASH;
  if (currentAdminBinding(request)) {
    return (request && accessIdentities.has(request)) || env.CF_ACCESS === 'true' ? 'cf_access' : 'github';
  }
  if (hash !== undefined && hash.trim() !== '') return 'password';
  if ((request && accessIdentities.has(request)) || env.CF_ACCESS === 'true') {
    return 'cf_access';
  }
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) return 'github';
  return 'anonymous';
}

export interface ParsedAdminHash {
  iterations: number;
  salt: Uint8Array;
  /** 32 字节：SHA-256(PBKDF2(password, salt, iterations))，与浏览器预拉伸后的密钥比对 */
  verifier: Uint8Array;
}

/**
 * 解析 ADMIN_PASSWORD_HASH（pbkdf2$sha256$<iterations>$<salt-b64url>$<verifier-b64url>）。
 * 返回 null = 未配置；'invalid' = 非空但格式损坏（fail closed 依据）；解析成功返回结构。
 */
export function parseAdminPasswordHash(raw: string | undefined): ParsedAdminHash | 'invalid' | null {
  if (raw === undefined || raw.trim() === '') return null;
  const match = /^pbkdf2\$sha256\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(raw.trim());
  if (!match) return 'invalid';

  const iterations = Number(match[1]);
  if (!Number.isSafeInteger(iterations) || iterations < 1000 || iterations > 10_000_000) {
    return 'invalid';
  }
  const salt = b64urlToBytes(match[2]);
  const verifier = b64urlToBytes(match[3]);
  if (!salt || salt.length < 8 || salt.length > 64) return 'invalid';
  if (!verifier || verifier.length !== 32) return 'invalid';
  return { iterations, salt, verifier };
}

/** 当前密码代际指纹（哈希串 SHA-256 前 8 hex）；未配置返回 null */
async function adminHashFingerprint(env: Env): Promise<string | null> {
  const raw = env.ADMIN_PASSWORD_HASH;
  if (!raw || raw.trim() === '') return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw.trim()));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return hex.slice(0, ADMIN_HASH_FINGERPRINT_LEN);
}

/** /api/config 下发的浏览器预拉伸公开参数（盐非机密）；哈希无效/未配置返回 null */
export function getPasswordAuthParams(env: Env): PasswordAuthParams | null {
  const parsed = parseAdminPasswordHash(env.ADMIN_PASSWORD_HASH);
  if (parsed === null || parsed === 'invalid') return null;
  return { kdf: 'pbkdf2-sha256', iterations: parsed.iterations, salt: bytesToB64url(parsed.salt) };
}

function b64urlToBytes(input: string): Uint8Array | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    // 非法填充/字符：返回 null 由调用方按 fail-closed 处理，绝不让 atob 异常穿透
    return null;
  }
}

function bytesToB64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function randomHex(byteCount: number): string {
  const buf = new Uint8Array(byteCount);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 恒时字节比较（等长哈希比对；避免依赖 Workers 专属的 timingSafeEqual，可在 Node 测试环境运行） */
function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Turnstile 人机验证（index.ts 的 /api/verify 与本文件登录共用） */
export async function verifyTurnstile(token: string, secret: string, ip: string): Promise<boolean> {
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json<{ success: boolean }>();
    return result.success === true;
  } catch {
    return false;
  }
}

interface GitHubAccessPolicy {
  restricted: boolean;
  valid: boolean;
  allowedIds: Set<string>;
}

/**
 * 解析可选 GitHub ID 白名单。
 * - 未配置：不限制 GitHub 用户。
 * - 已配置但为空：拒绝所有 GitHub 用户。
 * - 含非法值：配置无效并 fail closed，避免误开放实例。
 */
function getGitHubAccessPolicy(env: Env): GitHubAccessPolicy {
  const raw = env.GITHUB_ALLOWED_USER_IDS;
  if (raw === undefined) {
    return { restricted: false, valid: true, allowedIds: new Set() };
  }

  if (raw.trim() === '') {
    return { restricted: true, valid: true, allowedIds: new Set() };
  }

  const entries = raw.split(',').map((entry) => entry.trim());
  const allowedIds = new Set<string>();
  for (const entry of entries) {
    if (!/^[1-9]\d*$/.test(entry)) {
      return { restricted: true, valid: false, allowedIds: new Set() };
    }
    allowedIds.add(entry);
  }

  return { restricted: true, valid: true, allowedIds };
}

export function isGitHubUserAllowed(env: Env, githubId: string | number): boolean {
  const policy = getGitHubAccessPolicy(env);
  if (!policy.valid) return false;
  return !policy.restricted || policy.allowedIds.has(String(githubId));
}

/** 本地管理员与 Cloudflare Access 哨兵不是 GitHub 账号，不参与 GitHub 白名单。 */
export function isSshIdentityAllowed(env: Env, githubId: string | number | null | undefined): boolean {
  const id = String(githubId ?? '');
  if (id === String(LOCAL_ADMIN_GITHUB_ID) || id === String(CF_ACCESS_USER_GITHUB_ID)) return true;
  return isGitHubUserAllowed(env, id);
}

/**
 * 未配置、空字符串或 "false" 保持匿名模式；其他非空值均按开启处理
 *（fail closed），防止运维拼写错误意外重新开放匿名 SSH。
 */
export function isAuthRequired(env: Env): boolean {
  const raw = env.REQUIRE_AUTH;
  if (raw === undefined || raw.trim() === '') return false;
  return raw.trim().toLowerCase() !== 'false';
}

function oauthFailure(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      'Set-Cookie': 'oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
    },
  });
}

// ==================== Session 中间件 ====================

const githubSessionPattern = /^([1-9]\d{0,15}):([0-9a-f]{64})([0-9a-f]{64})$/;
const sessionEncoder = new TextEncoder();

async function githubSessionMac(secret: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', sessionEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, sessionEncoder.encode(`cloudssh:github-session:v1\n${token}`));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Verify the route before requesting a user shard that would initialize its SQLite schema. */
async function resolveCookieSession(request: Request, env: Env, mode: AuthMode): Promise<{
  routeKey: string; token: string; loginMethod: 'password' | 'github';
} | null> {
  if (mode === 'anonymous' || mode === 'cf_access') return null;
  const token = parseCookies(request).session;
  if (!token || token.length > 192) return null;
  const [routeKey, generation, revision, source, nonce, extra] = token.split(':');
  const bound = currentAdminBinding(request);
  if (bound) {
    if (!bindingAllows(request, routeKey) || !isGitHubUserAllowed(env, bound.githubId) ||
        generation !== 'a1' || revision !== bound.revision || !/^[0-9a-f]{64}$/.test(nonce ?? '') || extra !== undefined) return null;
    if (source === 'oauth') return { routeKey, token, loginMethod: 'github' };
    const fingerprint = await boundPasswordGeneration(env);
    return fingerprint && fingerprint === source ? { routeKey, token, loginMethod: 'password' } : null;
  }
  if (mode === 'password') {
    if (routeKey !== LOCAL_ADMIN_ROUTE_KEY || !revision || source !== undefined) return null;
    const fingerprint = await adminHashFingerprint(env);
    return fingerprint && fingerprint === generation ? { routeKey, token, loginMethod: 'password' } : null;
  }
  if (!env.GITHUB_CLIENT_SECRET || !validGitHubId(Number(routeKey)) || !isGitHubUserAllowed(env, routeKey)) return null;
  const match = githubSessionPattern.exec(token);
  if (!match) {
    // Existing unsigned cookies are safe only for the explicitly bounded set of shards.
    return getGitHubAccessPolicy(env).allowedIds.has(routeKey) && /^[1-9]\d{0,15}:[0-9a-f]{64}$/.test(token)
      ? { routeKey, token, loginMethod: 'github' } : null;
  }
  const expected = await githubSessionMac(env.GITHUB_CLIENT_SECRET, `${routeKey}:${match[2]}`);
  return timingSafeEqualBytes(sessionEncoder.encode(expected), sessionEncoder.encode(match[3]))
    ? { routeKey, token, loginMethod: 'github' } : null;
}

/** Resolve the current Access identity or validate an account session. */
export async function getAuthenticatedUser(request: Request, env: Env): Promise<UserInfo | null> {
  const mode = resolveAuthMode(env, request);

  // 1. CF Access 自动感知与免密鉴权
  if (mode === 'cf_access') {
    const email = getCFAccessEmail(request);
    if (!email) return null;
    const routeKey = await getAccessUserRouteKey(email);
    const stub = getUserDBStub(env, routeKey);
    const res = await stub.fetch(
      new Request('http://internal/internal/access-user', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
    );
    if (!res.ok) return null;
    const user = await res.json<UserInfo>();
    return {
      ...user,
      email,
      login_method: 'cf_access',
    };
  }

  const session = await resolveCookieSession(request, env, mode);
  if (!session) return null;
  const { routeKey, token, loginMethod } = session;

  const stub = getUserDBStub(env, routeKey);
  const res = await stub.fetch(
    new Request('http://internal/internal/session/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
  );

  if (!res.ok) return null;
  const user = await res.json<UserInfo>();
  return String(user.github_id) === routeKey ? { ...user, login_method: loginMethod } : null;
}

// ==================== OAuth 路由处理 ====================

/**
 * GET /api/auth/github → 重定向到 GitHub 授权页
 */
export async function handleGitHubAuth(request: Request, env: Env): Promise<Response> {
  const mode = resolveAuthMode(env, request);
  if (mode === 'password' || mode === 'cf_access') {
    return Response.json(
      { error: 'GitHub login is disabled under the current authentication mode' },
      { status: 501 }
    );
  }
  if (!env.GITHUB_CLIENT_ID) {
    return Response.json({ error: 'GitHub OAuth not configured' }, { status: 501 });
  }

  const state = crypto.randomUUID();
  const baseUrl = getBaseUrl(env, request);

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${baseUrl}/api/auth/callback`,
    scope: 'read:user',
    state,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://github.com/login/oauth/authorize?${params}`,
      'Set-Cookie': `oauth_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    },
  });
}

/**
 * GET /api/auth/callback → OAuth 回调
 * 验证 state → 用 code 换 token → 获取用户信息 → 创建 session → Set-Cookie → 302
 */
export async function handleGitHubCallback(request: Request, env: Env): Promise<Response> {
  // Block legacy OAuth callbacks in both password and Access modes before any provider request.
  const mode = resolveAuthMode(env, request);
  if (mode === 'password' || mode === 'cf_access') {
    return Response.json(
      { error: 'GitHub login is disabled under the current authentication mode' },
      { status: 501 }
    );
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return Response.json({ error: 'GitHub OAuth not configured' }, { status: 501 });
  }

  // request.url 由 Workers 运行时保证为合法绝对 URL；防御性兜底避免抛出。
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response('Invalid callback URL', { status: 400 });
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const baseUrl = getBaseUrl(env, request);

  // 1. 验证 state (防 CSRF)
  const cookies = parseCookies(request);
  if (!state || state !== cookies.oauth_state) {
    return new Response('Invalid state parameter (CSRF protection)', { status: 403 });
  }

  if (!code) {
    return new Response('Missing authorization code', { status: 400 });
  }

  // 2. 用 code 换 access_token
  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${baseUrl}/api/auth/callback`,
    }),
  });

  const tokenData = await tokenRes.json<{ access_token?: string; error?: string }>();
  if (!tokenData.access_token) {
    return new Response(`GitHub OAuth error: ${tokenData.error || 'unknown'}`, { status: 400 });
  }

  // 3. 获取 GitHub 用户信息
  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      'User-Agent': 'CloudSSH',
      Accept: 'application/vnd.github.v3+json',
    },
  });

  if (!userRes.ok) {
    return new Response('Failed to fetch GitHub user info', { status: 500 });
  }

  const githubUser = await userRes.json<{
    id: number;
    login: string;
    avatar_url: string;
  }>();

  const accessPolicy = getGitHubAccessPolicy(env);
  if (!accessPolicy.valid) {
    return oauthFailure('GitHub access allowlist is invalid', 503);
  }
  if (!validGitHubId(githubUser.id) || !bindingAllows(request, githubUser.id) ||
      (accessPolicy.restricted && !accessPolicy.allowedIds.has(String(githubUser.id)))) {
    return oauthFailure('This GitHub account is not allowed to access CloudSSH', 403);
  }

  // 4. 创建/更新用户
  const stub = getUserDBStub(env, githubUser.id);
  const userDbRes = await stub.fetch(
    new Request('http://internal/internal/oauth-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        github_id: githubUser.id,
        username: githubUser.login,
        avatar_url: typeof githubUser.avatar_url === 'string' ? githubUser.avatar_url : null,
      }),
    })
  );

  if (!userDbRes.ok) return oauthFailure('GitHub account unavailable', 503);
  const user = await userDbRes.json<UserInfo>();
  const bound = currentAdminBinding(request);
  if (bound && user.github_id !== bound.githubId) return oauthFailure('GitHub account unavailable', 503);
  const nonce = `${githubUser.id}:${randomHex(32)}`;
  const issued = bound ? boundSessionToken(bound, 'oauth') : nonce + await githubSessionMac(env.GITHUB_CLIENT_SECRET, nonce);

  // 5. 创建 session
  const sessionRes = await stub.fetch(
    new Request('http://internal/internal/session/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: user.id, token: issued }),
    })
  );

  if (!sessionRes.ok) return oauthFailure('GitHub session unavailable', 503);
  const sessionData = await sessionRes.json<{ token: string }>();
  if (issued !== sessionData.token) return oauthFailure('GitHub session unavailable', 503);

  // 6. Set-Cookie + 重定向到首页
  const responseHeaders = new Headers();
  responseHeaders.set('Location', baseUrl || '/');
  responseHeaders.append(
    'Set-Cookie',
    `session=${sessionData.token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`
  );
  responseHeaders.append(
    'Set-Cookie',
    `oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
  );

  return new Response(null, {
    status: 302,
    headers: responseHeaders,
  });
}

/**
 * POST /api/auth/logout → 登出
 */
export async function handleLogout(request: Request, env: Env): Promise<Response> {
  const mode = resolveAuthMode(env, request);
  const clearSession = 'session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
  if (mode === 'cf_access') {
    return new Response(
      JSON.stringify({
        success: true,
        authMode: 'cf_access',
        logoutUrl: '/cdn-cgi/access/logout',
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': clearSession,
        },
      }
    );
  }

  const headers = { 'Set-Cookie': clearSession };
  try {
    const session = await resolveCookieSession(request, env, mode);
    if (session) {
      const stub = getUserDBStub(env, session.routeKey);
      const result = await stub.fetch(new Request('http://internal/internal/session/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: session.token }),
      }));
      if (!result.ok && result.status !== 404) return Response.json({ error: 'Logout unavailable' }, { status: 503, headers });
    }
  } catch {
    return Response.json({ error: 'Logout unavailable' }, { status: 503, headers });
  }
  return Response.json({ success: true }, { headers });
}

/**
 * GET /api/auth/me → 获取当前用户信息
 */
export async function handleGetMe(request: Request, env: Env): Promise<Response> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return Response.json({ error: 'Not authenticated' }, { status: 401 });
  }
  return Response.json(user);
}

/** 公开认证/领取请求只含短令牌；智能路由的认证封装显式使用更大的预算。 */
export async function readRouteBody(
  request: Request, remaining = 8 * 1024
): Promise<Record<string, unknown> | Response | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      remaining -= value.length;
      if (remaining < 0) {
        void reader.cancel().catch(() => {});
        return Response.json({ error: 'Request body too large' }, { status: 413 });
      }
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text + decoder.decode());
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch { return null; }
}

// ==================== 单管理员密码登录 ====================

/**
 * POST /api/auth/password/login → 单管理员密码登录。
 *
 * 浏览器先按 /api/config 下发的公开参数（盐/迭代数）在本地完成 PBKDF2 预拉伸
 * （server relief，规避 Free 套餐 10ms CPU 上限），提交 32 字节拉伸密钥；
 * 本端仅做一次 SHA-256 + 恒时比对。防线：同源 Origin 校验 → Turnstile（已配置
 * 时）→ 哨兵 DO 持久化节流（跨 isolate，指数退避封顶 15 分钟）→ 恒时比对。
 */
export async function verifyAdminPassword(request: Request, env: Env): Promise<Response | null> {
  const parsedHash = parseAdminPasswordHash(env.ADMIN_PASSWORD_HASH);
  if (parsedHash === null) {
    return Response.json({ error: 'Password auth not enabled' }, { status: 501 });
  }
  if (parsedHash === 'invalid') {
    // 坏哈希 fail closed：绝不静默回退到 GitHub/匿名模式
    console.error('[Auth] ADMIN_PASSWORD_HASH is non-empty but malformed; login fails closed');
    return Response.json({ error: 'Admin password hash is invalid' }, { status: 500 });
  }

  // 同源 Origin 校验（登录会种会话 cookie，防跨站登录 CSRF；与 WS origin 边界同哲学）
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return Response.json({ error: 'Invalid request URL' }, { status: 400 });
  }
  const origin = request.headers.get('Origin');
  if (!origin || origin !== `${url.protocol}//${url.host}`) {
    return Response.json({ error: 'Forbidden origin' }, { status: 403 });
  }

  const body = await readRouteBody(request);
  if (body instanceof Response) return body;
  if (!body) return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  // 32 字节 base64url = 43 字符；容忍少量余量防填充差异
  const key = typeof body.key === 'string' ? body.key : '';
  if (!/^[A-Za-z0-9_-]{43,64}$/.test(key)) {
    return Response.json({ error: 'Invalid key format' }, { status: 400 });
  }

  const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
  const stub = getUserDBStub(env, LOCAL_ADMIN_GITHUB_ID);

  // Turnstile（已配置则必验；公网部署建议开启以阻断自动化爆破）
  if (env.TURNSTILE_SECRET) {
    const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken : '';
    if (!turnstileToken) {
      return Response.json({ error: 'Turnstile verification required' }, { status: 403 });
    }
    const valid = await verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET, clientIP);
    if (!valid) {
      console.warn(`[Auth] password_login result=denied reason=turnstile ip=${clientIP}`);
      return Response.json({ error: 'Turnstile verification failed' }, { status: 403 });
    }
  }

  // 验证只需一次 SHA-256；预拉伸仍完全在浏览器执行，保持恒时比对。
  const keyBytes = b64urlToBytes(key);
  if (!keyBytes || keyBytes.length !== 32) {
    return Response.json({ error: 'Invalid key format' }, { status: 400 });
  }
  const keyDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', keyBytes));
  const valid = timingSafeEqualBytes(keyDigest, parsedHash.verifier);

  // 在同一次 DO 操作里检查锁定并记录结果，避免并发请求一起穿过 check。
  const throttleRes = await stub.fetch(
    new Request('http://internal/internal/login-throttle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'attempt', valid }),
    })
  );
  if (!throttleRes.ok) {
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
  const throttle = await throttleRes.json<{ allowed: boolean; retryAfterSec: number }>();
  if (typeof throttle.allowed !== 'boolean') {
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
  if (!throttle.allowed) {
    console.warn(`[Auth] password_login result=denied reason=lockout ip=${clientIP}`);
    return Response.json(
      { error: 'Too many failed attempts', retryAfterSec: throttle.retryAfterSec },
      {
        status: 429,
        headers: { 'Retry-After': String(throttle.retryAfterSec) },
      }
    );
  }
  if (!valid) {
    console.warn(`[Auth] password_login result=denied reason=bad_key ip=${clientIP}`);
    return Response.json({ error: 'Invalid password' }, { status: 401 });
  }

  return null;
}

async function boundPasswordGeneration(env: Env): Promise<string | null> {
  const hash = env.ADMIN_PASSWORD_HASH?.trim();
  const parsed = parseAdminPasswordHash(hash);
  return hash && parsed && parsed !== 'invalid' ? bindingDigest(hash) : null;
}

export function boundSessionToken(binding: AdminGitHubBinding, source: string): string {
  return `${binding.githubId}:a1:${binding.revision}:${source}:${randomHex(32)}`;
}

export async function handlePasswordLogin(request: Request, env: Env): Promise<Response> {
  const bound = currentAdminBinding(request);
  if (bound && (resolveAuthMode(env, request) !== 'github' || !isGitHubUserAllowed(env, bound.githubId))) {
    return Response.json({ error: 'Administrator account unavailable' }, { status: 403 });
  }
  const failure = await verifyAdminPassword(request, env);
  if (failure) return failure;
  if (bound) {
    const fingerprint = await boundPasswordGeneration(env);
    if (!fingerprint) return Response.json({ error: 'Password configuration unavailable' }, { status: 503 });
    const db = getUserDBStub(env, bound.githubId);
    const account = await db.fetch(`https://internal/internal/oauth-user?github_id=${bound.githubId}`);
    if (!account.ok) return Response.json({ error: 'Administrator account unavailable' }, { status: 503 });
    const user = await account.json<UserInfo>();
    if (user.github_id !== bound.githubId || !Number.isSafeInteger(user.id) || user.id < 1) {
      return Response.json({ error: 'Administrator account unavailable' }, { status: 503 });
    }
    const token = boundSessionToken(bound, fingerprint);
    const session = await db.fetch('https://internal/internal/session/create', {
      method: 'POST', body: JSON.stringify({ user_id: user.id, token }),
    });
    if (!session.ok || (await session.json<{ token: string }>()).token !== token) {
      return Response.json({ error: 'Administrator session unavailable' }, { status: 503 });
    }
    return Response.json({ ...user, login_method: 'password' }, { headers: { 'Cache-Control': 'no-store', 'Set-Cookie':
      `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` } });
  }
  // Legacy standalone administrator. Binding never writes to this shard's account records.
  const stub = getUserDBStub(env, LOCAL_ADMIN_GITHUB_ID);
  const userRes = await stub.fetch(
    new Request('http://internal/internal/local-admin-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  );
  if (!userRes.ok) {
    return Response.json({ error: 'Failed to provision admin account' }, { status: 500 });
  }
  const user = await userRes.json<UserInfo>();

  // 会话令牌内嵌密码代际指纹：-1:<fp8>:<randomHex>；换 ADMIN_PASSWORD_HASH 即全灭旧会话
  const fingerprint = await adminHashFingerprint(env);
  if (!fingerprint) {
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
  const token = `${LOCAL_ADMIN_GITHUB_ID}:${fingerprint}:${randomHex(32)}`;
  const sessionRes = await stub.fetch(
    new Request('http://internal/internal/session/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: user.id, token }),
    })
  );
  if (!sessionRes.ok) {
    return Response.json({ error: 'Failed to create session' }, { status: 500 });
  }

  console.log('[Auth] password_login result=ok');
  return new Response(JSON.stringify({ ...user, login_method: 'password' }), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`,
    },
  });
}
