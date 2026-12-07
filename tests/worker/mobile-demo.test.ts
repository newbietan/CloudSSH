import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import worker from '../../src/worker/index';
import { MobileAuthDO } from '../../src/worker/mobile-authority';
import { mobileHash } from '../../src/worker/mobile-auth-proof';
import type { RdpAssets } from '../../src/worker/rdp-routes';
import { SSHShareDO } from '../../src/worker/share-do';
import { UserDBDO } from '../../src/worker/user-db';

const origin = 'https://example.test';
const api = '/api/mobile/v1';
const owner = `${api}/owner`;
const encode = (pieces: (string | number)[]) => new TextEncoder().encode(pieces.join('\n'));
const secret = (count = 32) => randomBytes(count).toString('base64url');
const b64 = (value: ArrayBuffer) => Buffer.from(value).toString('base64url');
const curve = { name: 'ECDH', namedCurve: 'P-256' } as const;
const keys = crypto.subtle as unknown as {
  generateKey(algorithm: { name: 'ECDH' | 'ECDSA'; namedCurve: 'P-256' }, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
  exportKey(format: 'raw', key: CryptoKey): Promise<ArrayBuffer>;
  deriveBits(algorithm: { name: 'ECDH'; public: CryptoKey }, key: CryptoKey, length: number): Promise<ArrayBuffer>;
};
const sign = async (device: CryptoKey, input: Uint8Array<ArrayBuffer>) => b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device, input));
const assets: RdpAssets = { page: '', bootstrap: '', socket: '', freerdp: '', wasm: new ArrayBuffer(0), license: '', tags: [] };

async function openBox(box: { senderKey: string; iv: string; ciphertext: string }, key: CryptoKey, nonce: string, context: (string | number)[]) {
  const peer = await crypto.subtle.importKey('raw', Buffer.from(box.senderKey, 'base64url'), curve, false, []);
  const bits = await keys.deriveBits({ name: 'ECDH', public: peer }, key, 256);
  const input = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aad = encode([...context, box.senderKey]);
  const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.from(nonce, 'base64url'), info: aad },
    input, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(box.iv, 'base64url'), additionalData: aad },
    aes, Buffer.from(box.ciphertext, 'base64url'));
  return JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
}

function fixture(initial: Partial<Env>) {
  const databases: DatabaseSync[] = [];
  const state = () => {
    const database = new DatabaseSync(':memory:');
    databases.push(database);
    let alarm: number | null = null;
    return { waitUntil: () => {}, fixtureDatabase: database, storage: {
      sql: { exec(query: string, ...params: (string | number | null)[]) {
        if (/^\s*(SELECT|PRAGMA)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
          const entries = database.prepare(query).all(...params);
          return { toArray: () => entries, one: () => entries[0], rowsWritten: entries.length };
        }
        if (params.length) return { toArray: () => [], rowsWritten: Number(database.prepare(query).run(...params).changes) };
        database.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      } },
      getAlarm: async () => alarm, setAlarm: async (value: number) => { alarm = value; },
      transactionSync<T>(callback: () => T) {
        database.exec('BEGIN');
        try { const result = callback(); database.exec('COMMIT'); return result; }
        catch (error) { database.exec('ROLLBACK'); throw error; }
      },
    } } as unknown as DurableObjectState;
  };
  const wrap = (value: { fetch(request: Request): Promise<Response> }) => ({
    fetch(address: string | Request, init?: RequestInit) {
      return value.fetch(typeof address === 'string' ? new Request(address, init) : address);
    },
  });
  const owners = new Map<string, UserDBDO>();
  const ownerSql = new Map<string, DatabaseSync>();
  const shareRecords = new Map<string, SSHShareDO>();
  let gate: { path: string; notify: () => void; release: Promise<void> } | null = null;
  const env = { ...initial } as Env;
  const authorityState = state();
  let authority = new MobileAuthDO(authorityState, env);
  env.MOBILE_AUTH = { idFromName: (name: string) => name, get: () => wrap(authority) } as never;
  env.SSH_SHARE = { idFromName: (name: string) => name, get: (name: string) => {
    let share = shareRecords.get(name);
    if (!share) { share = new SSHShareDO(state(), env); shareRecords.set(name, share); }
    return wrap(share);
  } } as never;
  const userDb = (name: string) => {
    let db = owners.get(name);
    if (!db) {
      const account = state();
      ownerSql.set(name, (account as unknown as { fixtureDatabase: DatabaseSync }).fixtureDatabase);
      db = new UserDBDO(account, env);
      owners.set(name, db);
    }
    const stub = wrap(db);
    return { async fetch(address: string | Request, init?: RequestInit) {
      const path = typeof address === 'string' ? address : address.url;
      if (gate && new URL(path).pathname === gate.path) {
        const hold = gate; gate = null; hold.notify(); await hold.release;
      }
      return stub.fetch(address, init);
    } };
  };
  env.USER_DB = { idFromName: (name: string) => name, get: userDb, getByName: userDb } as never;
  const hit = (path: string, init?: RequestInit, root = origin) => worker.fetch(new Request(root + path, init), env, undefined, assets);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => hit(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { env, hit, post, ownerSql, reopen: () => { authority = new MobileAuthDO(authorityState, env); },
    hold(path: string) {
      let notify!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => { notify = resolve; });
      const release = new Promise<void>((resolve) => { resume = resolve; });
      gate = { path, notify, release };
      return { entered, resume };
    }, close: () => { for (const db of databases) db.close(); } };
}
type Fixture = ReturnType<typeof fixture>;
type Device = { id: string; key: CryptoKey };
const web = (cookie: string) => ({ Cookie: cookie, Origin: origin });

async function issue(f: Fixture, cookie: string) {
  const response = await f.hit(`${owner}/pairings`, { method: 'POST', headers: web(cookie) });
  expect(response.status).toBe(201);
  const row = await response.json<{ id: string; uri: string; expiresAtMS: number }>();
  const uri = new URL(row.uri);
  expect(uri.protocol + '//' + uri.host + uri.pathname).toBe('org.cloudssh.mobile.development://pair/v1');
  expect(uri.searchParams.get('origin')).toBe(origin);
  return { ...row, code: uri.searchParams.get('code')! };
}

async function claim(f: Fixture, invite: Awaited<ReturnType<typeof issue>>, name: string) {
  const pair = await keys.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = b64(await keys.exportKey('raw', pair.publicKey));
  const proof = await sign(pair.privateKey, encode(['cloudssh-mobile-pair-claim-v1', origin, await mobileHash(invite.code), publicKey, name]));
  const submit = () => f.post(`${api}/pair/claim`, { code: invite.code, name, publicKey, proof });
  return { submit, key: pair.privateKey, id: invite.id };
}

async function signed(device: Device, target: string, method = 'GET', body?: unknown) {
  const issuedAt = Date.now(), nonce = secret(16);
  const text = body === undefined ? '' : JSON.stringify(body);
  const proof = await sign(device.key, encode(['cloudssh-mobile-request-v1', origin, method, target, device.id,
    issuedAt, nonce, await mobileHash(text)]));
  return { method, headers: { Authorization: `CloudSSH-Device ${device.id}.${issuedAt}.${nonce}.${proof}`,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: text }) };
}

async function call(f: Fixture, device: Device, path: string, method = 'GET', body?: unknown) {
  return f.hit(path, await signed(device, path, method, body));
}

async function scan(f: Fixture, cookie: string, name = 'iPhone') {
  const invite = await issue(f, cookie);
  const phone = await claim(f, invite, name);
  const response = await phone.submit();
  expect(response.status).toBe(200);
  const { confirmation, id } = await response.json<{ confirmation: string; id: string }>();
  expect(id).toBe(invite.id);
  expect(confirmation).toMatch(/^\d{6}$/);
  const approve = (browser = cookie, value = confirmation, caller = origin) => f.post(`${owner}/pairings/${id}/approve`,
    { confirmation: value }, { Origin: caller, Cookie: browser });
  return { invite, phone, approve, confirmation };
}

const fingerprint = `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=$/, '')}`;
async function add(f: Fixture, cookie: string, host: string, name: string, password: string) {
  const saved = await f.post('/api/servers', { name, host, port: 22, username: 'fixture-ssh', credential: password,
    auth_method: 'password', region: 'apac', tags: ['demo'] }, { Cookie: cookie });
  expect(saved.status).toBe(201);
  expect((await f.post('/api/known-hosts', { host, port: 22, fingerprint }, { Cookie: cookie })).ok).toBe(true);
  return (await saved.json<{ id: number }>()).id;
}

async function adminConfig() {
  const key = secret();
  return { hash: `pbkdf2$sha256$1000$${secret(16)}$${b64(await crypto.subtle.digest('SHA-256', Buffer.from(key, 'base64url')))}`, key };
}
async function adminCookie(f: Fixture, key: string) {
  const login = await f.post('/api/auth/password/login', { key }, { Origin: origin });
  expect(login.status).toBe(200);
  return login.headers.get('Set-Cookie')!.split(';')[0];
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('native QR pairing with the real SQLite DOs', () => {
  it('requires same-origin owner approval, rejects replay, and revokes only the selected installation', async () => {
    const admin = await adminConfig();
    const f = fixture({ ADMIN_PASSWORD_HASH: admin.hash });
    try {
      expect((await f.hit(`${api}/capabilities`)).status).toBe(200);
      expect((await f.hit(`${owner}/pairings`, { method: 'POST', headers: { Origin: origin } })).status).toBe(401);
      const cookie = await adminCookie(f, admin.key);
      expect((await f.hit(`${owner}/pairings`, { method: 'POST', headers: { Cookie: cookie } })).status).toBe(403);
      const id = await add(f, cookie, 'node.example.com', 'Test server', '');
      const a = await scan(f, cookie, 'iPhone A');
      expect((await call(f, a.phone, `${api}/servers`)).status).toBe(401);
      expect(await (await call(f, a.phone, `${api}/pair/status`)).json()).toEqual({ state: 'pending' });
      expect(await (await f.hit(`${owner}/pairings/${a.invite.id}`, { headers: web(cookie) })).json()).toEqual({
        state: 'scanned', name: 'iPhone A', expiresAtMS: a.invite.expiresAtMS,
      });
      expect((await a.approve(cookie, a.confirmation, 'https://sibling.test')).status).toBe(403);
      expect((await a.approve(cookie, a.confirmation === '123456' ? '654321' : '123456')).status).toBe(403);
      expect((await (await claim(f, a.invite, 'Other phone')).submit()).status).toBe(410);
      expect((await a.phone.submit()).status).toBe(200); // lost claim response: same signer only
      const approvals = await Promise.all([a.approve(), a.approve()]);
      expect(approvals.map((result) => result.status).sort()).toEqual([200, 410]);
      expect((await a.phone.submit()).status).toBe(410);
      f.reopen();
      const { accountId } = await (await call(f, a.phone, `${api}/pair/status`)).json<{ accountId: string }>();
      expect(accountId).toMatch(/^[A-Za-z0-9_-]{22}$/);
      const b = await scan(f, cookie, 'iPhone B');
      expect((await b.approve()).status).toBe(200);
      expect((await f.hit(`${owner}/devices`, await signed(a.phone, `${owner}/devices`))).status).toBe(401);
      expect(await (await f.hit(`${owner}/devices`, { headers: web(cookie) })).json()).toMatchObject({ devices: expect.arrayContaining([
        expect.objectContaining({ id: a.phone.id, name: 'iPhone A' }), expect.objectContaining({ id: b.phone.id, name: 'iPhone B' }),
      ]) });
      const req = await signed(a.phone, `${api}/servers`);
      expect((await f.hit(`${api}/servers?after=42`, req)).status).toBe(403);
      expect((await f.hit(`${api}/servers`, req, 'https://alias.example')).status).toBe(401);
      expect((await f.hit(`${api}/servers`, { headers: { Cookie: cookie } })).status).toBe(401);
      const list = await f.hit(`${api}/servers`, req);
      expect(list.status).toBe(200);
      const page = await list.json<{ servers: [{ id: number; revision: string; editRevision: string }] }>();
      expect(page).toMatchObject({ servers: [{ id, name: 'Test server', authMethod: 'password', status: 'ready' }], nextCursor: null });
      expect(JSON.stringify(page)).not.toMatch(/credential|fixture-ssh|"password":/);
      expect((await f.hit(`${api}/servers`, req)).status).toBe(409);
      const editPath = `${api}/servers/${id}`;
      const edit = { name: 'Phone rename', tags: [' new ', 'new'], editRevision: page.servers[0].editRevision };
      const edits = await Promise.all([
        call(f, a.phone, editPath, 'PUT', edit), call(f, b.phone, editPath, 'PUT', { ...edit, name: 'Second phone' }),
      ]);
      expect(edits.map(row => row.status).sort()).toEqual([200, 409]);
      expect(await (await f.hit('/api/servers', { headers: web(cookie) })).json()).toMatchObject([
        { name: expect.stringMatching(/^(Phone rename|Second phone)$/), tags: ['new'] },
      ]);
      expect((await call(f, a.phone, editPath, 'PUT', edit)).status).toBe(409);
      expect((await call(f, a.phone, editPath, 'PUT', { ...edit, credential: 'not allowed here' })).status).toBe(400);
      expect((await f.post('/api/snippets', { name: 'Fixture', command: 'printf ok' }, web(cookie))).status).toBe(201);
      expect(await (await call(f, a.phone, `${api}/data/snippets`)).json()).toMatchObject([{ name: 'Fixture', command: 'printf ok' }]);
      expect((await call(f, a.phone, `${api}/data/snippets?user_id=2`)).status).toBe(404);
      expect((await call(f, a.phone, `${api}/data/ai-config/decrypt`)).status).toBe(404);

      const recipient = await keys.generateKey(curve, true, ['deriveBits']);
      const recipientKey = b64(await keys.exportKey('raw', recipient.publicKey)), revision = page.servers[0].revision;
      const grant = async () => (await call(f, a.phone, `${api}/grants/challenge`, 'POST', { serverId: id, revision, recipientKey }))
        .json<{ nonce: string; expiresAtMS: number }>();
      const { nonce, expiresAtMS } = await grant();
      const sealed = await call(f, a.phone, `${api}/grants/redeem`, 'POST', { nonce });
      expect(sealed.status).toBe(200);
      const box = await sealed.json<{ senderKey: string; iv: string; ciphertext: string }>();
      const plaintext = await openBox(box, recipient.privateKey, nonce,
        ['cloudssh-mobile-ssh-v1', origin, accountId, a.phone.id, id, revision, nonce, expiresAtMS, recipientKey]);
      expect(plaintext).toEqual({ host: 'node.example.com', port: 22,
        username: 'fixture-ssh', authMethod: 'password', expectedFingerprint: fingerprint, password: '' });
      expect((await call(f, a.phone, `${api}/grants/redeem`, 'POST', { nonce })).status).toBe(403);
      const stale = await grant();
      const held = f.hold('/internal/mobile/servers');
      const inFlight = call(f, a.phone, `${api}/servers`);
      await held.entered;
      const revoke = await f.hit(`${owner}/devices/${a.phone.id}`, { method: 'DELETE', headers: web(cookie) });
      held.resume();
      expect(revoke.status).toBe(200);
      expect((await inFlight).status).toBe(401);
      expect((await call(f, a.phone, `${api}/grants/redeem`, 'POST', { nonce: stale.nonce })).status).toBe(401);
      expect((await call(f, a.phone, `${api}/servers`)).status).toBe(401);
      expect((await call(f, b.phone, `${api}/servers`)).status).toBe(200);
      expect((await call(f, { id: b.phone.id, key: a.phone.key }, `${api}/me`)).status).toBe(403);
      expect((await call(f, b.phone, `${api}/device`, 'DELETE')).status).toBe(200);
      expect((await call(f, b.phone, `${api}/me`)).status).toBe(401);
      f.env.MOBILE_API_ENABLED = 'false';
      expect((await f.hit(`${api}/capabilities`)).status).toBe(404);
      expect((await f.hit('/api/auth/me', { headers: { Cookie: cookie } })).status).toBe(200);
    } finally { f.close(); }
  });

  it('searches all SSH profiles before paging by name or recent connection', async () => {
    const admin = await adminConfig();
    const f = fixture({ ADMIN_PASSWORD_HASH: admin.hash });
    try {
      const cookie = await adminCookie(f, admin.key);
      const old = await add(f, cookie, 'archive.example.com', 'Archive workstation', '');
      const db = f.ownerSql.get('-1')!;
      db.prepare('UPDATE servers SET tags=? WHERE id=?').run('["QA+蓝"]', old);
      const addRow = db.prepare(`INSERT INTO servers (user_id, name, host, port, username, credential, auth_method, tags)
        SELECT user_id, ?, ?, port, username, credential, auth_method, '["production"]' FROM servers WHERE id=?`);
      for (let i = 1; i <= 41; i++) {
        addRow.run(`Node ${i.toString().padStart(2, '0')}`, `node-${i}.example.com`, old);
      }
      const { phone, approve } = await scan(f, cookie);
      expect((await approve()).ok).toBe(true);
      expect(await (await call(f, phone, `${api}/me`)).json()).toMatchObject({ sshDirectorySearch: true, connectionHistory: true });
      type Page = { servers: { id: number; name: string; revision: string }[]; nextCursor: number | null; nextRecentCursor?: string };
      const legacy = await (await call(f, phone, `${api}/servers`)).json<Page>();
      expect(legacy.servers.some(({ id }) => id === old)).toBe(false);
      const match = await (await call(f, phone, `${api}/servers?order=name&q=qa%2B%E8%93%9D`)).json<Page>();
      expect(match.servers.map(({ id }) => id)).toEqual([old]);
      expect((await (await call(f, phone, `${api}/servers?order=recent&q=ARCHIVE`)).json<Page>()).servers[0]?.id).toBe(old);
      const nameOrder = `${api}/servers?order=name&q=production`;
      const first = await (await call(f, phone, nameOrder)).json<Page>();
      expect(first.servers).toHaveLength(40);
      expect(first.servers[0]?.name).toBe('Node 01');
      expect((await (await call(f, phone, `${nameOrder}&after=${first.nextCursor}`)).json<Page>()).servers
        .map(({ name }) => name)).toEqual(['Node 41']);
      expect((await call(f, phone, `${api}/servers?order=name&q=archive&q=node`)).status).toBe(400);
      const recorded = await call(f, phone, `${api}/servers/${old}/connected`, 'POST', { revision: match.servers[0].revision });
      expect(recorded.status).toBe(200);
      const recent = await (await call(f, phone, `${api}/servers?order=recent`)).json<Page>();
      expect(recent.servers[0]?.id).toBe(old);
      const remainder = await (await call(f, phone, `${api}/servers?order=recent&after=${recent.nextRecentCursor}`)).json<Page>();
      expect(remainder.servers).toHaveLength(2);
      expect(remainder.servers.some(({ id }) => id === old)).toBe(false);
    } finally { f.close(); }
  });

  it('reads a real Windows profile and seals credentials only for its current verified direct target', async () => {
    const admin = await adminConfig();
    const f = fixture({ ADMIN_PASSWORD_HASH: admin.hash });
    try {
      const cookie = await adminCookie(f, admin.key);
      const a = await scan(f, cookie);
      expect((await a.approve()).status).toBe(200);
      const { accountId } = await (await call(f, a.phone, `${api}/pair/status`)).json<{ accountId: string }>();
      const login = { username: 'fixture', domain: 'TEST', password: 'synthetic RDP login' };
      const created = await f.post('/api/rdp/profiles', { name: 'Windows fixture', route: 'direct', host: 'win.example.com', port: 3390, login }, web(cookie));
      expect(created.status).toBe(201);
      const { id, revision } = await created.json<{ id: string; revision: number }>();
      const list = await (await call(f, a.phone, `${api}/data/rdp`)).text();
      expect(JSON.parse(list)).toMatchObject({ profiles: [{ id, revision, name: 'Windows fixture', hasLogin: true, fingerprint: null }] });
      expect(list).not.toContain(login.password);
      const recipient = await keys.generateKey(curve, true, ['deriveBits']);
      const recipientKey = b64(await keys.exportKey('raw', recipient.publicKey));
      const target = `${api}/rdp/${id}/connection`;
      expect(await (await call(f, a.phone, target, 'POST', { revision, recipientKey })).json()).toEqual({ code: 'host_unverified' });
      // Synthetic trust fixture, not a production trust update route.
      const pin = 'a'.repeat(64);
      f.ownerSql.get('-1')!.prepare('UPDATE rdp_profiles SET fingerprint=? WHERE id=?').run(pin, id);
      expect((await call(f, a.phone, target, 'POST', { revision: revision + 1, recipientKey })).status).toBe(409);
      const request = await signed(a.phone, target, 'POST', { revision, recipientKey });
      const response = await f.hit(target, request);
      expect(response.status).toBe(200);
      const { nonce, expiresAtMS, box } = await response.json<{
        nonce: string; expiresAtMS: number; box: { senderKey: string; iv: string; ciphertext: string };
      }>();
      expect(await openBox(box, recipient.privateKey, nonce,
        ['cloudssh-mobile-rdp-v1', origin, accountId, a.phone.id, id, revision, nonce, expiresAtMS, recipientKey])).toEqual({
        host: 'win.example.com', port: 3390, expectedFingerprint: pin, login,
      });
      await expect(openBox(box, recipient.privateKey, nonce,
        ['cloudssh-mobile-rdp-v1', origin, accountId, a.phone.id, id, revision + 1, nonce, expiresAtMS, recipientKey])).rejects.toThrow();
      expect((await f.hit(target, request)).status).toBe(409);
    } finally { f.close(); }
  });

  it('keeps GitHub shards isolated even when SQL IDs match and rejects expiry, cancellation and allowlist changes', async () => {
    const f = fixture({ GITHUB_CLIENT_ID: 'fake', GITHUB_CLIENT_SECRET: 'fake' });
    let id = 41;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'fixture' });
      if (url === 'https://api.github.com/user') return Response.json({ id, login: `tester-${id}`, avatar_url: null });
      throw new Error('unexpected external request');
    }));
    async function login() {
      const begin = await f.hit('/api/auth/github');
      const state = new URL(begin.headers.get('Location')!).searchParams.get('state');
      const result = await f.hit(`/api/auth/callback?code=fixture&state=${state}`, { headers: { Cookie: `oauth_state=${state}` } });
      expect(result.status).toBe(302);
      return result.headers.get('Set-Cookie')!.split(';')[0];
    }
    try {
      const a = await login();
      id++;
      const b = await login();
      await add(f, a, 'node-a.example.com', 'owner A', 'a fixture');
      await add(f, b, 'node-b.example.com', 'owner B', 'b fixture');
      const pa = await scan(f, a), pb = await scan(f, b);
      expect((await pa.approve(b)).status).toBe(410);
      expect((await pa.approve()).status).toBe(200);
      expect((await pb.approve()).status).toBe(200);
      expect(await (await call(f, pa.phone, `${api}/servers`)).json()).toMatchObject({ servers: [{ id: 1, name: 'owner A' }] });
      expect(await (await call(f, pb.phone, `${api}/servers`)).json()).toMatchObject({ servers: [{ id: 1, name: 'owner B' }] });
      const shares = await f.post('/api/servers/1/shares', { expiresInMinutes: 5, maxSessionMinutes: 15 }, web(a));
      expect(shares.status).toBe(201);
      const share = await shares.json<{ id: string; url: string }>();
      const auditPath = `${api}/data/shares/${share.id}/audit?after=0`;
      const audit = await call(f, pa.phone, auditPath);
      expect(audit.status).toBe(200);
      expect(audit.headers.get('Cache-Control')).toBe('no-store');
      expect(await audit.json()).toMatchObject({ share: { id: share.id, serverName: 'owner A' } });
      expect((await call(f, pb.phone, auditPath)).status).toBe(404);
      expect((await f.hit(`${owner}/devices/${pa.phone.id}`, { method: 'DELETE', headers: web(b) })).status).toBe(404);
      const waiting = await scan(f, b);
      expect((await f.hit(`${owner}/pairings/${waiting.phone.id}`, { method: 'DELETE', headers: web(b) })).status).toBe(200);
      expect((await waiting.approve()).status).toBe(410);
      const expired = await issue(f, b);
      const unused = await claim(f, expired, 'Late device');
      vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAtMS);
      expect((await unused.submit()).status).toBe(410);
      vi.restoreAllMocks();
      f.env.GITHUB_ALLOWED_USER_IDS = '42';
      expect((await call(f, pa.phone, `${api}/me`)).status).toBe(401);
      expect((await call(f, pb.phone, `${api}/me`)).status).toBe(200);
    } finally { f.close(); }
  });
});
