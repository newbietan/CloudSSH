import type { Env } from '../types';
import { mcpDatabase, mcpModeTag } from './mcp-auth';
import { decodeMobileBase64 } from './mobile-auth-proof';
import { type MobilePrincipal, mobileError } from './mobile-authority';

const prefix = '/api/mobile/v1/data/';
const SIMPLE = {
  snippets: 'snippets', theme: 'theme', 'mobile-shortcuts': 'mobile-shortcuts', 'known-hosts': 'known-hosts',
  'ai-config': 'ai-config', rdp: 'rdp/mobile-directory',
} as const;

/** Intentionally no proxy to arbitrary paths or methods, and no Web session cookie elevation. */
export async function readMobileAccountData(request: Request, url: URL, env: Env, principal: MobilePrincipal) {
  const resource = url.pathname.slice(prefix.length);
  const stub = env.USER_DB.get(env.USER_DB.idFromName(principal.routeKey));
  const query = `user_id=${principal.userId}`;
  const get = (path: string) => stub.fetch(`https://internal/internal/${path}?${query}`);

  if (Object.hasOwn(SIMPLE, resource) && !url.search) return get(SIMPLE[resource as keyof typeof SIMPLE]);
  const server = /^servers\/([1-9]\d{0,15})\/(memory|shares)$/.exec(resource);
  if (server && Number.isSafeInteger(Number(server[1])) && !url.search) return get(`servers/${server[1]}/${server[2]}`);
  if ((resource === 'mcp/config' || resource === 'mcp/activity') && !url.search && env.MCP_EXECUTION) {
    const modeTag = await mcpModeTag(env, request);
    if (!modeTag) return mobileError('device_unbound', 401);
    return mcpDatabase(env, principal.routeKey, {
      userId: principal.userId, routeKey: principal.routeKey, modeTag,
      action: resource === 'mcp/config' ? 'settings' : 'activity',
    });
  }
  const audit = /^shares\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/audit$/.exec(resource);
  if (audit) {
    const fields = [...url.searchParams];
    const after = fields[0]?.[1];
    if (fields.length && (fields.length !== 1 || fields[0][0] !== 'after' || !/^\d{1,15}$/.test(after ?? ''))) {
      return mobileError('invalid_request', 400);
    }
    const metadata = await get(`shares/${audit[1]}`);
    if (!metadata.ok) return mobileError('not_found', 404);
    const { shareRef } = await metadata.json<{ shareRef: string }>();
    if (typeof shareRef !== 'string' || !decodeMobileBase64(shareRef, 32)) return mobileError('not_found', 404);
    return env.SSH_SHARE.get(env.SSH_SHARE.idFromName(shareRef)).fetch(
      `https://internal/internal/owner-view?owner_user_id=${principal.userId}&after=${after ?? 0}&limit=25`,
    );
  }
  return mobileError('not_found', 404);
}
