import { pbkdf2Sync, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import { ADMIN_BINDING_KEY, ADMIN_BINDING_PATH } from '../../src/worker/admin-binding-state';
import worker from '../../src/worker/index';
import { UserDBDO } from '../../src/worker/user-db';

const origin = 'https://example.test';
const route = '/api/auth/admin/github';
const bindingCookie = '__Host-cloudssh-admin-binding';
function credential(password = 'strong example passphrase', fill = 7) {
  const salt = Buffer.alloc(16, fill);
  const key = pbkdf2Sync(password, salt, 1000, 32, 'sha256');
  return { key: key.toString('base64url'), hash: `pbkdf2$sha256$1000$${salt.toString('base64url')}$${createHash('sha256').update(key).digest('base64url')}` };
}
function extractCookie(response: Response, name: string): string {
  return response.headers.get('Set-Cookie')?.split(/,\s*(?=[\w-]+=)/)
    .find((value) => value.startsWith(`${name}=`))?.split(';')[0].split('=')[1] ?? '';
}
function fixture() {
  const stores = new Map<string, { db: DatabaseSync; object: UserDBDO }>();
  const databases: DatabaseSync[] = [];
  const scope = { oauthId: 42, authorityUnavailable: false };
  const first = credential();
  const upstream = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'test_oauth_token' });
    if (url.href === 'https://api.github.com/user') return Response.json({ id: scope.oauthId, login: `owner-${scope.oauthId}` });
    throw new Error('Unexpected upstream');
  });
  vi.stubGlobal('fetch', upstream);
  const ssh = vi.fn(async () => new Response(null, { status: 204 }));
  const stub = (name: string) => ({ fetch: (input: Request | string, init?: RequestInit) => get(name).object.fetch(
    input instanceof Request ? input : new Request(input, init),
  ) });
  const env = {
    GITHUB_CLIENT_ID: 'configured-app', GITHUB_CLIENT_SECRET: 'configured-secret', ADMIN_PASSWORD_HASH: first.hash,
    USER_DB: { idFromName: (name: string) => name, get: stub, getByName: (name: string) => scope.authorityUnavailable
      ? { fetch: async () => new Response(null, { status: 503 }) } : stub(name) },
    SSH_SESSION: { idFromName: (name: string) => name, get: () => ({ fetch: ssh }) },
  } as unknown as Env;
  function get(name: string) {
    const existing = stores.get(name);
    if (existing) return existing;
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    const sql = { exec(statement: string, ...params: any[]) {
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(statement) || /\bRETURNING\b/i.test(statement)) {
        return { toArray: () => db.prepare(statement).all(...params) };
      }
      if (params.length) db.prepare(statement).run(...params); else db.exec(statement);
      return { toArray: () => [] };
    } };
    const state = { storage: { sql, getAlarm: async () => null, setAlarm: async () => {},
      transactionSync<T>(run: () => T) {
        db.exec('BEGIN');
        try { const value = run(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    }, waitUntil: (work: Promise<unknown>) => { void work.catch(() => {}); } } as unknown as DurableObjectState;
    const result = { db, object: new UserDBDO(state, env) };
    stores.set(name, result);
    return result;
  }
  function call(path: string, method = 'GET', cookies = '', body?: object, headers: Record<string, string> = {}) {
    return worker.fetch(new Request(origin + path, { method, headers: { Cookie: cookies, Origin: origin,
      ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) }), env);
  }
  function seed(id: number, label: string) {
    const { db } = get(String(id));
    const owner = db.prepare('SELECT id FROM users WHERE github_id=?').get(id)?.id ??
      db.prepare('INSERT INTO users(github_id,username) VALUES(?,?)').run(id, `owner-${id}`).lastInsertRowid;
    db.prepare(`INSERT INTO servers(id,user_id,name,host,port,username,credential,auth_method)
      VALUES(1,?,?,'example.org',22,'example','','none')`).run(owner, label);
    db.prepare('INSERT INTO command_snippets(user_id,name,command) VALUES(?,?,?)').run(owner, label, 'true');
  }
  async function password(key = first.key) { return call('/api/auth/password/login', 'POST', '', { key }); }
  async function authorize(session: string, id: number, key = first.key) {
    scope.oauthId = id;
    const start = await call(`${route}/start`, 'POST', session, { key });
    expect(start.status).toBe(200);
    const state = new URL((await start.json<{authorizationUrl:string}>()).authorizationUrl).searchParams.get('state');
    const browser = `${session}; ${bindingCookie}=${extractCookie(start, bindingCookie)}`;
    const callback = `/api/auth/callback?code=test-code&state=${state}`;
    const result = await call(callback, 'GET', browser);
    expect(result.status).toBe(303);
    expect(result.headers.get('Location')).toBe('/#admin-github-confirm');
    return { browser, callback };
  }
  const confirm = (browser: string, githubId: number, intent: 'replace' | 'rebind') => call(route, 'POST', browser, { githubId, intent });
  const readBinding = async () => (await get('-1').object.fetch(new Request(`https://internal${ADMIN_BINDING_PATH}`, { method: 'POST', body: '{"action":"read"}' }))).json<{ binding: null | { githubId: number; revision: string } }>();
  const session = (response: Response) => `session=${extractCookie(response, 'session')}`;
  const close = () => { for (const db of databases) db.close(); };
  return { scope, env, get, call, seed, password, session, close, authorize, confirm, readBinding, upstream, ssh };
}
afterEach(() => vi.unstubAllGlobals());

describe('administrator GitHub account binding on the real Worker and SQLite UserDB', () => {
  it('requires authorization and explicit replacement, then both methods use the original GitHub account', async () => {
    const f = fixture();
    try {
      const local = await f.password();
      expect(await local.json()).toMatchObject({ github_id: -1 });
      f.seed(-1, 'local-only'); f.seed(42, 'GitHub-only');
      const old = f.session(local);
      expect((await f.call('/api/auth/github')).status).toBe(501);
      expect((await f.call(`${route}/start`, 'POST', old, { key: credential('wrong-password').key })).status).toBe(401);
      expect((await f.call(`${route}/start`, 'POST', old, { key: credential().key }, { Origin: 'https://unrelated.test' })).status).toBe(403);
      const pending = await f.authorize(old, 42);
      const calls = f.upstream.mock.calls.length;
      expect((await f.call(pending.callback, 'GET', pending.browser)).headers.get('Location')).toBe('/#admin-github-failed');
      expect(f.upstream).toHaveBeenCalledTimes(calls);
      expect((await f.readBinding()).binding).toBeNull();
      expect((await f.call(route, 'GET', pending.browser)).status).toBe(200);
      expect((await f.confirm(pending.browser, 43, 'replace')).status).toBe(409);
      expect((await f.confirm(pending.browser, 42, 'rebind')).status).toBe(409);
      expect((await f.confirm(pending.browser, 42, 'replace')).status).toBe(200);
      expect((await f.readBinding()).binding?.githubId).toBe(42);
      expect(f.get('-1').db.prepare('SELECT id FROM users').all()).toEqual([]);
      expect(f.get('-1').db.prepare('SELECT id FROM servers').all()).toEqual([]);
      expect(f.get('-1').db.prepare('SELECT id FROM command_snippets').all()).toEqual([]);
      expect((await f.call('/api/auth/me', 'GET', old)).status).toBe(401);
      f.upstream.mockRejectedValueOnce(new Error('GitHub offline'));
      const recovery = await f.password();
      expect(recovery.status).toBe(200);
      expect(await recovery.json()).toMatchObject({ github_id: 42 });
      expect(f.upstream).toHaveBeenCalledTimes(calls);
      f.upstream.mockReset();
      f.upstream.mockImplementation(async (input) => input.toString().includes('access_token')
        ? Response.json({ access_token: 'test_token' }) : Response.json({ id: f.scope.oauthId, login: `owner-${f.scope.oauthId}` }));
      f.scope.oauthId = 77;
      expect((await f.call('/api/auth/callback?code=one&state=regular', 'GET', 'oauth_state=regular')).status).toBe(403);
      f.scope.oauthId = 42;
      const oauth = await f.call('/api/auth/callback?code=two&state=regular', 'GET', 'oauth_state=regular');
      expect(oauth.status).toBe(302);
      for (const cookie of [f.session(recovery), f.session(oauth)]) {
        expect(await (await f.call('/api/servers', 'GET', cookie)).json()).toEqual([
          expect.objectContaining({ name: 'GitHub-only' }),
        ]);
      }
      expect(await (await f.call('/api/auth/me', 'GET', f.session(recovery))).json()).toMatchObject({
        github_id: 42, login_method: 'password',
      });
      expect(await (await f.call('/api/auth/me', 'GET', f.session(oauth))).json()).toMatchObject({
        github_id: 42, login_method: 'github',
      });
      // Non-password sessions (including OAuth for the bound GitHub account) have no binding/rebinding API access.
      expect((await f.call(route, 'GET', f.session(oauth))).status).toBe(401);
      expect((await f.call(`${route}/start`, 'POST', f.session(oauth), { key: credential().key })).status).toBe(401);
      expect((await f.call(route, 'DELETE', f.session(oauth))).status).toBe(401);
      expect((await f.call(route, 'GET', f.session(recovery))).status).toBe(200);
    } finally { f.close(); }
  });

  it('rebinds without changing either GitHub dataset and does not revive stale sessions or SSH tickets', async () => {
    const f = fixture();
    try {
      const old = f.session(await f.password());
      f.seed(42, 'original-alpha'); f.seed(77, 'original-beta');
      expect((await f.confirm((await f.authorize(old, 42)).browser, 42, 'replace')).status).toBe(200);
      const alpha = f.session(await f.password());
      const before = (await f.readBinding()).binding;
      const issued = await f.call('/api/servers/1/connect', 'POST', alpha);
      expect(issued.status).toBe(200);
      const wsUrl = new URL((await issued.json<{ wsUrl: string }>()).wsUrl);
      const connect = () => wsUrl.pathname + wsUrl.search;
      expect((await f.confirm((await f.authorize(alpha, 77)).browser, 77, 'rebind')).status).toBe(200);
      const beta = f.session(await f.password());
      expect((await f.call('/api/auth/me', 'GET', alpha)).status).toBe(401);
      expect((await f.call(connect(), 'GET', beta, undefined, { Upgrade: 'websocket' })).status).toBe(403);
      expect(f.get('42').db.prepare('SELECT name FROM servers').get()?.name).toBe('original-alpha');
      expect(f.get('77').db.prepare('SELECT name FROM servers').get()?.name).toBe('original-beta');
      expect((await f.confirm((await f.authorize(beta, 42)).browser, 42, 'rebind')).status).toBe(200);
      expect((await f.readBinding()).binding?.revision).not.toBe(before?.revision);
      expect((await f.call('/api/auth/me', 'GET', alpha)).status).toBe(401);
      expect((await f.call(connect(), 'GET', f.session(await f.password()), undefined, { Upgrade: 'websocket' })).status).toBe(403);
      expect(f.ssh).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it('does not confirm from a different session and rolls back local retirement if any deletion fails', async () => {
    const f = fixture();
    try {
      const local = f.session(await f.password());
      const other = f.session(await f.password());
      f.seed(-1, 'local-example'); f.seed(42, 'keep-target');
      const pending = await f.authorize(local, 42);
      const misplaced = pending.browser.replace(local, other);
      expect((await f.confirm(misplaced, 42, 'replace')).status).toBe(409);
      const db = f.get('-1').db;
      db.exec(`CREATE TRIGGER refuse_retire BEFORE DELETE ON servers BEGIN SELECT RAISE(ABORT, 'test'); END`);
      expect((await f.confirm(pending.browser, 42, 'replace')).status).toBe(409);
      expect((await f.readBinding()).binding).toBeNull();
      expect(db.prepare('SELECT name FROM servers').get()?.name).toBe('local-example');
      expect((await f.call('/api/auth/me', 'GET', local)).status).toBe(200);
      db.exec('DROP TRIGGER refuse_retire');
      expect((await f.confirm(pending.browser, 42, 'replace')).status).toBe(200);
      expect((await f.confirm(pending.browser, 42, 'replace')).status).toBe(401);
      expect(f.get('42').db.prepare('SELECT name FROM servers').get()?.name).toBe('keep-target');
    } finally { f.close(); }
  });

  it('fails closed on authority failure and rotates only the password sessions', async () => {
    const f = fixture();
    try {
      const legacy = f.session(await f.password());
      f.scope.authorityUnavailable = true;
      expect((await f.password()).status).toBe(500);
      expect((await f.call('/api/auth/me', 'GET', legacy)).status).toBe(500);
      f.scope.authorityUnavailable = false;
      expect((await f.confirm((await f.authorize(legacy, 42)).browser, 42, 'replace')).status).toBe(200);
      const pass = f.session(await f.password());
      const oauth = f.session(await f.call('/api/auth/callback?code=test&state=ordinary', 'GET', 'oauth_state=ordinary'));
      const rotated = credential('rotated test secret', 25);
      f.env.ADMIN_PASSWORD_HASH = rotated.hash;
      expect((await f.call('/api/auth/me', 'GET', pass)).status).toBe(401);
      expect((await f.call('/api/auth/me', 'GET', oauth)).status).toBe(200);
      expect((await f.password(rotated.key)).status).toBe(200);
      f.env.ADMIN_PASSWORD_HASH = undefined;
      expect((await f.password(rotated.key)).status).toBe(501);
      expect((await f.call('/api/auth/me', 'GET', oauth)).status).toBe(200);
      f.env.GITHUB_ALLOWED_USER_IDS = '77';
      expect((await f.call('/api/auth/me', 'GET', oauth)).status).toBe(401);
      expect(f.get('-1').db.prepare('SELECT value FROM system_config WHERE key=?').get(ADMIN_BINDING_KEY)).toBeTruthy();
    } finally { f.close(); }
  });
});
