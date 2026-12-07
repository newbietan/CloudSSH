import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import app from '../../src/worker/index';
import { withUnboundAdmin } from './fixtures/unbound-admin';
const worker = withUnboundAdmin(app);

const path = '/api/mobile/v1/capabilities';
const origin = 'https://cloudssh.example';
const github = { GITHUB_CLIENT_ID: 'fixture-id', GITHUB_CLIENT_SECRET: 'fixture-secret' };
function fixture(overrides: Partial<Env> = {}) {
  const doCall = vi.fn(() => { throw new Error('discovery must not query a Durable Object'); });
  const namespace = { idFromName: doCall, get: doCall } as unknown as DurableObjectNamespace;
  const env: Env = { SSH_SESSION: namespace, SSH_SHARE: namespace, USER_DB: namespace, MOBILE_AUTH: namespace, ...github, ...overrides };
  return { env, doCall };
}

async function check(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('Content-Type')).toMatch(/^application\/json/i);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Set-Cookie')).toBeNull();
  expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  return response.json();
}

describe('HTTPS mobile pairing discovery', () => {
  it('enabled without any new variables and returns no user data or auth mode', async () => {
    const { env, doCall } = fixture();
    expect(await check(await worker.fetch(new Request(origin + path, { headers: {
      Cookie: 'session=invalid', Authorization: 'Bearer invalid', 'CF-Access-Authenticated-User-Email': 'untrusted@example.com',
    } }), env), 200)).toEqual({ version: 1, phase: 'pairing', features: { devicePairing: true, accountSync: true } });
    expect(doCall).not.toHaveBeenCalled();
  });

  it.each<Partial<Env>>([
    { MOBILE_AUTH: undefined }, { MOBILE_API_ENABLED: 'false' }, { MOBILE_API_ENABLED: 'TRUE' },
    { GITHUB_CLIENT_ID: undefined }, { ADMIN_PASSWORD_HASH: 'broken' }, { CF_ACCESS: 'true' },
    { BASE_URL: 'https://other.example' },
  ])('does not enable pairing in unavailable mode %j', async (override) => {
    const { env, doCall } = fixture(override);
    expect(await check(await worker.fetch(new Request(origin + path), env), 404)).toEqual({ code: 'mobile_api_unavailable' });
    expect(doCall).not.toHaveBeenCalled();
  });

  it.each(['app-aud', '', 'bad aud'])('does not fall through native Access context (%j)', async (aud) => {
    const { env, doCall } = fixture();
    await check(await worker.fetch(new Request(origin + path), env, {
      access: { aud, getIdentity: async () => ({ email: 'owner@example.com' }) },
    }), 404);
    expect(doCall).not.toHaveBeenCalled();
  });

  it.each(['/api/mobile', '/api/mobile/v2/capabilities', `${path}/`, `${path}?client=ios`, '/api/mobile/v1/auth/exchange'])('fails closed at %s', async (target) => {
    const { env, doCall } = fixture();
    await check(await worker.fetch(new Request(origin + target), env), 404);
    expect(doCall).not.toHaveBeenCalled();
  });

  it('does not accept HTTP or discovery writes', async () => {
    const { env, doCall } = fixture();
    await check(await worker.fetch(new Request(`http://cloudssh.example${path}`), env), 404);
    const post = await worker.fetch(new Request(origin + path, { method: 'POST' }), env);
    await check(post, 405);
    expect(post.headers.get('Allow')).toBe('GET');
    expect(doCall).not.toHaveBeenCalled();
  });
});
