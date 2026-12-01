import type { Env } from '../types';
import { hasNativeAccessContext, parseAdminPasswordHash, resolveAuthMode } from './auth';
import { isMobileOrigin } from './mobile-auth-proof';
import { mobileError, mobileJSON } from './mobile-authority';

export const MOBILE_ROOT = '/api/mobile/v1';
export const MOBILE_PAIR_URI = 'org.cloudssh.mobile.development://pair/v1';

export function isMobileApiPath(path: string): boolean {
  return path === '/api/mobile' || path.startsWith('/api/mobile/');
}

export function mobilePairingMode(request: Request, url: URL, env: Env): 'github' | 'password' | null {
  if (!isMobileOrigin(url.origin) || !env.MOBILE_AUTH || env.CF_ACCESS === 'true' || hasNativeAccessContext(request) ||
      (env.MOBILE_API_ENABLED !== undefined && env.MOBILE_API_ENABLED !== 'true')) return null;
  const mode = resolveAuthMode(env, request);
  if (mode === 'github') {
    try { return !env.BASE_URL || new URL(env.BASE_URL).origin === url.origin ? mode : null; }
    catch { return null; }
  }
  const password = mode === 'password' && parseAdminPasswordHash(env.ADMIN_PASSWORD_HASH);
  return password && password !== 'invalid' ? 'password' : null;
}

export function handleMobileDiscovery(request: Request, url: URL, env: Env) {
  if (!mobilePairingMode(request, url, env) || url.search) return mobileError('mobile_api_unavailable', 404);
  if (request.method !== 'GET') {
    const response = mobileError('method_not_allowed', 405);
    response.headers.set('Allow', 'GET');
    return response;
  }
  return mobileJSON({ version: 1, phase: 'pairing', features: { devicePairing: true, accountSync: true } });
}
