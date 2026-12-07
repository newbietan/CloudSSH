import type { Env, UserInfo } from '../types';
import {
  getAuthenticatedUser, getBaseUrl, getUserDBStub, hasNativeAccessContext, isGitHubUserAllowed,
  parseAdminPasswordHash, parseCookies, randomHex, resolveAuthMode, verifyAdminPassword,
} from './auth';
import {
  adminBindingCall, bindingDigest, currentAdminBinding, isBindingCandidate, validGitHubId,
  type BindingCandidate, type BindingProof,
} from './admin-binding-state';

export const ADMIN_BINDING_ROUTE = '/api/auth/admin/github';
const COOKIE = '__Host-cloudssh-admin-binding';
const CALLBACK = '/api/auth/callback';
const cookieAttrs = '; Path=/; HttpOnly; Secure; SameSite=Lax';
const cookie = (value: string) => `${COOKIE}=${value}${cookieAttrs}; Max-Age=${value ? 300 : 0}`;
const json = (value: unknown, status = 200, extra?: HeadersInit) => {
  const headers = new Headers(extra);
  headers.set('Cache-Control', 'no-store');
  return Response.json(value, { status, headers });
};
const rejected = (code: string, status = 403) => json({ code }, status);

export function canBindAdminGitHub(request: Request, env: Env): boolean {
  const hash = parseAdminPasswordHash(env.ADMIN_PASSWORD_HASH);
  if (!hash || hash === 'invalid' || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET ||
      hasNativeAccessContext(request) || env.CF_ACCESS === 'true') return false;
  const url = new URL(request.url);
  // This flow returns to the logged-in browser, never to another host or base path.
  return url.protocol === 'https:' && getBaseUrl(env, request) === url.origin &&
    (resolveAuthMode(env, request) === 'password' || !!currentAdminBinding(request));
}

async function owner(request: Request, env: Env): Promise<{ user: UserInfo; proof: BindingProof } | null> {
  const user = await getAuthenticatedUser(request, env);
  const binding = currentAdminBinding(request);
  const token = parseCookies(request).session;
  if (!user || user.login_method !== 'password' || !token || user.github_id !== (binding?.githubId ?? -1)) return null;
  return { user, proof: {
    owner: await bindingDigest(token), password: await bindingDigest(env.ADMIN_PASSWORD_HASH!.trim()),
    revision: binding?.revision ?? null,
  } };
}

async function challenge(request: Request) {
  const state = parseCookies(request)[COOKIE];
  return state && /^bind\.[0-9a-f]{64}$/.test(state) ? bindingDigest(state) : null;
}

export async function handleAdminBinding(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!canBindAdminGitHub(request, env)) return rejected('unavailable', 404);
  if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin) return rejected('origin');
  const actor = await owner(request, env);
  if (!actor) return rejected('unauthorized', 401);
  const path = url.pathname;
  if (path === `${ADMIN_BINDING_ROUTE}/start` && request.method === 'POST') {
    const denied = await verifyAdminPassword(request, env);
    if (denied) return json({ code: denied.status === 429 ? 'throttled' : 'reauth_failed' }, denied.status);
    const state = `bind.${randomHex(32)}`;
    const created = await adminBindingCall(env, { ...actor.proof, action: 'start', challenge: await bindingDigest(state) });
    if (!created.ok) return rejected('expired_or_changed', 409);
    const provider = new URL('https://github.com/login/oauth/authorize');
    provider.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, redirect_uri: url.origin + CALLBACK,
      scope: 'read:user', state, prompt: 'select_account' }).toString();
    return json({ authorizationUrl: provider.href }, 200, { 'Set-Cookie': cookie(state) });
  }
  if (path !== ADMIN_BINDING_ROUTE) return rejected('not_found', 404);
  const key = await challenge(request);
  if (request.method === 'DELETE') {
    if (key) await adminBindingCall(env, { ...actor.proof, challenge: key, action: 'cancel' });
    return json({}, 200, { 'Set-Cookie': cookie('') });
  }
  const inspected = key && await adminBindingCall(env, { ...actor.proof, challenge: key, action: 'inspect' });
  const candidate = inspected && inspected.ok ? (await inspected.json<{ candidate: unknown }>()).candidate : null;
  const permitted = isBindingCandidate(candidate) && isGitHubUserAllowed(env, candidate.githubId) ? candidate : null;
  if (request.method === 'GET') return json({ bound: !!actor.proof.revision, current: actor.user.username, candidate: permitted });
  if (request.method !== 'POST') return rejected('method_not_allowed', 405);
  if (!key || !permitted) return rejected('expired_or_changed', 409);
  const supplied = await request.json<{ githubId?: unknown; intent?: unknown }>().catch(() => null);
  if (supplied?.githubId !== permitted.githubId || supplied.intent !== (actor.proof.revision ? 'rebind' : 'replace')) {
    return rejected('expired_or_changed', 409);
  }

  // Reuse an existing GitHub account untouched; only provision one if OAuth proved a new account.
  const db = getUserDBStub(env, permitted.githubId);
  let profile = await db.fetch(`https://internal/internal/oauth-user?github_id=${permitted.githubId}`);
  if (profile.status === 404) {
    profile = await db.fetch('https://internal/internal/oauth-user', { method: 'POST',
      body: JSON.stringify({ github_id: permitted.githubId, username: permitted.username, avatar_url: permitted.avatar }) });
  }
  if (!profile.ok || (await profile.json<UserInfo>()).github_id !== permitted.githubId) return rejected('unavailable', 503);
  const committed = await adminBindingCall(env, { ...actor.proof, challenge: key, action: 'commit',
    githubId: permitted.githubId, nextRevision: randomHex(16) });
  if (!committed.ok) return rejected('expired_or_changed', 409);
  // The old principal and all its binding-scoped capabilities are invalid on the next request.
  const headers = new Headers();
  headers.append('Set-Cookie', cookie(''));
  headers.append('Set-Cookie', `session=${cookieAttrs}; Max-Age=0`);
  return json({ ok: true }, 200, headers);
}

export function isAdminBindingCallback(url: URL): boolean {
  return url.searchParams.get('state')?.startsWith('bind.') === true;
}

export async function handleAdminBindingCallback(request: Request, env: Env): Promise<Response> {
  const redirect = (ok: boolean) => new Response(null, { status: 303, headers: {
    Location: ok ? '/#admin-github-confirm' : '/#admin-github-failed', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', ...(!ok ? { 'Set-Cookie': cookie('') } : {}),
  } });
  if (request.method !== 'GET' || !canBindAdminGitHub(request, env)) return redirect(false);
  const url = new URL(request.url);
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!state || state !== parseCookies(request)[COOKIE] || !code || code.length > 512) return redirect(false);
  const key = await challenge(request);
  const actor = await owner(request, env);
  if (!actor || !key) return redirect(false);
  const proof = { ...actor.proof, challenge: key };
  if (!(await adminBindingCall(env, { ...proof, action: 'consume' })).ok) return redirect(false);
  try {
    const signal = AbortSignal.timeout(10_000);
    const exchanged = await fetch('https://github.com/login/oauth/access_token', { method: 'POST', signal, redirect: 'manual',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code,
        redirect_uri: url.origin + CALLBACK }) });
    if (!exchanged.ok) return redirect(false);
    const { access_token: token } = await exchanged.json<{ access_token?: unknown }>();
    if (typeof token !== 'string' || !/^[A-Za-z0-9_]{1,512}$/.test(token)) return redirect(false);
    const profile = await fetch('https://api.github.com/user', { signal, redirect: 'manual',
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'CloudSSH', Accept: 'application/vnd.github+json' } });
    if (!profile.ok) return redirect(false);
    const { id, login, avatar_url: avatar } = await profile.json<{ id: unknown; login: unknown; avatar_url?: unknown }>();
    if (!validGitHubId(id) || typeof login !== 'string' || !isGitHubUserAllowed(env, id)) return redirect(false);
    const candidate: BindingCandidate = { githubId: id, username: login,
      avatar: typeof avatar === 'string' && /^https:\/\/avatars\.githubusercontent\.com\//.test(avatar) && avatar.length <= 512 ? avatar : null };
    if (!isBindingCandidate(candidate)) return redirect(false);
    return redirect((await adminBindingCall(env, { ...proof, action: 'prepare', candidate })).ok);
  } catch {
    return redirect(false);
  }
}
