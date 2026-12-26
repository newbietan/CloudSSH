import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  makeRouteRecipient,
  openRoutePacket,
  type RouteBox,
  routeEncode,
  type RouteProof,
} from '../../src/route-auth';
import { deviceChallenge, type RouteTicket } from '../../src/route-protocol';
import { SSHAuth } from '../../src/ssh/auth';
import { fingerprintHostKey } from '../../src/ssh/host-key';
import type { Env, SSHConnectionConfig } from '../../src/types';
import { UserDBDO } from '../../src/worker/user-db';
import app from '../../src/worker/index';
import { createSigningKey } from '../ssh/host-certificate-fixture';
import { withUnboundAdmin } from './fixtures/unbound-admin';
import { githubSessionCookie } from './github-session-fixture';
import { provisionFixtureUser } from './fixtures/provision-user-db';

vi.mock('../../src/worker/ip-geo', () => ({
  inferLocationHint: vi.fn().mockResolvedValue({ hint: 'apac', debug: [] }),
}));

const worker = withUnboundAdmin(app);
const FIXTURES_DIR = join(__dirname, '..', 'ssh', 'fixtures');
const ED25519_KEY = readFileSync(join(FIXTURES_DIR, 'id_ed25519'), 'utf8').trim();
const RSA_KEY = readFileSync(join(FIXTURES_DIR, 'id_rsa_2048'), 'utf8').trim();

function openDatabase(env: Partial<Env> = {}) {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...params: any[]) {
      let result: unknown[] = [];
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
        result = database.prepare(query).all(...params);
      } else if (params.length) {
        database.prepare(query).run(...params);
      } else {
        database.exec(query);
      }
      return { toArray: () => result };
    },
  };
  let alarm: number | null = null;
  const storage = {
    sql,
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    transactionSync<T>(callback: () => T): T {
      database.exec('BEGIN');
      try {
        const value = callback();
        database.exec('COMMIT');
        return value;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const background: Promise<unknown>[] = [];
  const waitUntil = (work: Promise<unknown>) => {
    background.push(work);
  };
  const construct = () => new UserDBDO(
    { storage, waitUntil } as unknown as DurableObjectState,
    { DEBUG_MODE: 'false', ...env } as Env
  );
  let object = construct();
  const reopen = () => { object = construct(); };
  const req = (path: string, method = 'GET', body?: unknown) =>
    object.fetch(
      new Request(`http://internal${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    );

  return { database, get object() { return object; }, reopen, req, background };
}

async function createFixture(env: Partial<Env> = {}) {
  const fixture = openDatabase(env);
  await provisionFixtureUser(fixture.object, 42, 'owner');
  fixture.database.exec(`
    UPDATE users SET id = 7 WHERE github_id = 42;
    INSERT INTO users(id, github_id, username) VALUES (8, 43, 'other');
  `);
  return fixture;
}

it('leaves a new UserDB shard empty until account provisioning', async () => {
  const { database, object, req } = openDatabase();
  const userTable = database.prepare("SELECT name FROM sqlite_schema WHERE name = 'users'");
  try {
    expect(database.prepare('SELECT name FROM sqlite_schema').all()).toEqual([]);
    expect((await req('/internal/session/verify', 'POST', { token: 'expired-fixture' })).status).toBe(404);
    expect((await req('/internal/connect-token/consume', 'POST', { token: 'unused-fixture' })).status).toBe(404);
    expect((await req('/internal/mcp', 'POST', { action: 'authorize' })).status).toBe(404);
    await object.alarm();
    expect(database.prepare('SELECT name FROM sqlite_schema').all()).toEqual([]);

    const userId = await provisionFixtureUser(object, 42, 'owner');
    expect(userTable.get()).toMatchObject({ name: 'users' });
    const response = await req('/internal/session/create', 'POST', { user_id: userId });
    expect(response.status).toBe(200);
    const { token } = await response.json<{ token: string }>();
    const verified = await req('/internal/session/verify', 'POST', { token });
    expect(verified.status).toBe(200);
    await expect(verified.json()).resolves.toMatchObject({ id: userId, github_id: 42 });
  } finally {
    database.close();
  }
});

describe('UserDBDO SSH Credential Library', () => {
  it('creates, lists, renames, rotates, and protects credentials from deletion while referenced', async () => {
    const { database, req } = await createFixture();

    // Rejects invalid key on create
    const badKey = await req('/internal/credentials', 'POST', {
      user_id: 7,
      name: 'bad-key',
      kind: 'publickey',
      credential: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyOnly test@host',
    });
    expect(badKey.status).toBe(400);

    // Creates a valid Ed25519 key credential
    const createRes = await req('/internal/credentials', 'POST', {
      user_id: 7,
      name: 'prod-ed25519',
      kind: 'publickey',
      credential: ED25519_KEY,
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Record<string, any>;
    expect(created).toMatchObject({
      name: 'prod-ed25519',
      kind: 'publickey',
      key_type: 'ssh-ed25519',
      has_certificate: false,
      updated_version: 1,
      usage_count: 0,
      servers: [],
    });
    expect(created.key_fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(created.credential).toBeUndefined();

    // Immutable kind on PUT
    const kindChange = await req(`/internal/credentials/${created.id}`, 'PUT', {
      user_id: 7,
      kind: 'password',
      name: 'try-switch',
    });
    expect(kindChange.status).toBe(400);

    // Cross-user isolation
    const forbidden = await req(`/internal/credentials/${created.id}`, 'PUT', {
      user_id: 8,
      name: 'hijack',
    });
    expect(forbidden.status).toBe(403);

    // Create two servers referencing this credential
    const s1Res = await req('/internal/servers', 'POST', {
      user_id: 7,
      name: 'web-01',
      host: '10.0.0.1',
      port: 22,
      username: 'ubuntu',
      auth_method: 'publickey',
      credential_id: created.id,
    });
    expect(s1Res.status).toBe(201);
    const s1 = (await s1Res.json()) as Record<string, any>;
    expect(s1.credential_id).toBe(created.id);
    expect(s1.credential_name).toBe('prod-ed25519');

    // Verify single source of truth: servers.credential is empty string
    const rawS1 = database.prepare('SELECT credential, credential_id FROM servers WHERE id = ?').get(s1.id) as {
      credential: string;
      credential_id: number | null;
    };
    expect(rawS1.credential).toBe('');
    expect(rawS1.credential_id).toBe(created.id);

    // Rejects mismatched auth_method
    const mismatchRes = await req('/internal/servers', 'POST', {
      user_id: 7,
      name: 'bad-mismatch',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
      auth_method: 'password',
      credential_id: created.id,
    });
    expect(mismatchRes.status).toBe(400);

    // Rejects cross-user credential reference
    const crossUserRef = await req('/internal/servers', 'POST', {
      user_id: 8,
      name: 'stolen-ref',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
      auth_method: 'publickey',
      credential_id: created.id,
    });
    expect(crossUserRef.status).toBe(400);

    // List shows usage count and referencing servers
    const listRes = await req('/internal/credentials?user_id=7');
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<Record<string, any>>;
    expect(list).toHaveLength(1);
    expect(list[0].usage_count).toBe(1);
    expect(list[0].servers).toEqual([{ id: s1.id, name: 'web-01' }]);

    // Deleting referenced credential fails with 409
    const delBlocked = await req(`/internal/credentials/${created.id}`, 'DELETE', { user_id: 7 });
    expect(delBlocked.status).toBe(409);
    const delBlockedBody = (await delBlocked.json()) as Record<string, any>;
    expect(delBlockedBody.usageCount).toBe(1);
    expect(delBlockedBody.servers).toEqual([{ id: s1.id, name: 'web-01' }]);

    // Detaching server to inline without providing new key fails with 400
    const detachMissing = await req(`/internal/servers/${s1.id}`, 'PUT', {
      user_id: 7,
      credential_id: null,
    });
    expect(detachMissing.status).toBe(400);

    // Detaching server to none clears credential_id and allows deleting credential
    const switchNone = await req(`/internal/servers/${s1.id}`, 'PUT', {
      user_id: 7,
      auth_method: 'none',
    });
    expect(switchNone.status).toBe(200);
    const s1None = (await switchNone.json()) as Record<string, any>;
    expect(s1None.credential_id).toBeNull();
    expect(s1None.credential_name).toBeNull();

    const delOk = await req(`/internal/credentials/${created.id}`, 'DELETE', { user_id: 7 });
    expect(delOk.status).toBe(200);
  });

  it('clears old inline secret when switching to a library credential and resolves jump/share/MCP/rotation', async () => {
    const invalidateMcp = vi.fn(async () => new Response(JSON.stringify({ success: true })));
    const { database, object, req } = await createFixture({
      MCP_EXECUTION: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: invalidateMcp }),
      } as never,
    });

    // Create shared key credential
    const credRes = await req('/internal/credentials', 'POST', {
      user_id: 7,
      name: 'shared-key',
      kind: 'publickey',
      credential: ED25519_KEY,
    });
    const cred = (await credRes.json()) as { id: number; key_fingerprint: string };

    // Create bastion server with inline password first, then switch to shared key
    const jumpRes = await req('/internal/servers', 'POST', {
      user_id: 7,
      name: 'bastion',
      host: 'bastion.example.com',
      port: 22,
      username: 'jump',
      auth_method: 'password',
      credential: 'old-inline-secret',
    });
    const jump = (await jumpRes.json()) as { id: number };

    const switchRes = await req(`/internal/servers/${jump.id}`, 'PUT', {
      user_id: 7,
      auth_method: 'publickey',
      credential_id: cred.id,
    });
    expect(switchRes.status).toBe(200);
    const jumpRow = database.prepare('SELECT credential, credential_id FROM servers WHERE id = ?').get(jump.id) as {
      credential: string;
      credential_id: number;
    };
    expect(jumpRow.credential).toBe('');
    expect(jumpRow.credential_id).toBe(cred.id);

    // Create target server via bastion referencing the SAME shared key
    const targetRes = await req('/internal/servers', 'POST', {
      user_id: 7,
      name: 'app-01',
      host: '10.0.0.10',
      port: 22,
      username: 'deploy',
      auth_method: 'publickey',
      credential_id: cred.id,
      jump_server_id: jump.id,
    });
    const target = (await targetRes.json()) as { id: number };

    // Trust known hosts for share & MCP config
    database.exec(`
      INSERT INTO known_hosts(user_id, host, port, fingerprint) VALUES
        (7, 'bastion.example.com', 22, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        (7, 'jump:${jump.id}@bastion.example.com:22|10.0.0.10', 22, 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    `);

    // Configure an MCP token granting access to target
    const mcpCreate = await req('/internal/mcp', 'POST', {
      action: 'create',
      userId: 7,
      routeKey: '42',
      modeTag: 'github',
      input: {
        grants: [{ serverId: target.id, scopes: ['read'] }],
      },
    });
    expect(mcpCreate.status).toBe(200);
    const mcpCredsRes = await req('/internal/mcp', 'POST', {
      action: 'credentials',
      userId: 7,
      routeKey: '42',
      modeTag: 'github',
    });
    const { token: mcpToken } = (await mcpCredsRes.json()) as { token: string };

    // Connect target -> deduplicated decryption & resolves Ed25519 key for both hops
    const decryptSpy = vi.spyOn(object as any, 'decryptCredential');
    const tokenRes = await req(`/internal/servers/${target.id}/connect`, 'POST', { user_id: 7 });
    expect(tokenRes.status).toBe(200);
    const { token: pendingToken } = (await tokenRes.json()) as { token: string };
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    // Issue a second token to verify rotation clears unconsumed tokens
    const tokenRes2 = await req(`/internal/servers/${target.id}/connect`, 'POST', { user_id: 7 });
    const { token: staleToken } = (await tokenRes2.json()) as { token: string };

    // Consume first token before rotation -> has ED25519_KEY
    const consumed1 = await req('/internal/connect-token/consume', 'POST', { token: pendingToken });
    const config1 = (await consumed1.json()) as SSHConnectionConfig;
    expect(config1.privateKey).toBe(ED25519_KEY);
    expect(config1.jumpHosts?.[0].privateKey).toBe(ED25519_KEY);

    // Rotate shared key to RSA_KEY
    const rotateRes = await req(`/internal/credentials/${cred.id}`, 'PUT', {
      user_id: 7,
      name: 'shared-key-v2',
      credential: RSA_KEY,
    });
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as Record<string, any>;
    expect(rotated.key_type).toBe('ssh-rsa');
    expect(rotated.updated_version).toBe(2);
    expect(rotated.key_fingerprint).not.toBe(cred.key_fingerprint);

    // Unconsumed token from before rotation must be invalidated
    const staleConsume = await req('/internal/connect-token/consume', 'POST', { token: staleToken });
    expect(staleConsume.status).toBe(404);

    // MCP pool invalidation must have been triggered
    expect(invalidateMcp).toHaveBeenCalled();

    // New MCP config & share-config immediately see rotated RSA_KEY without exposing credential_id
    const mcpConfigRes = await req('/internal/mcp', 'POST', {
      action: 'config',
      userId: 7,
      routeKey: '42',
      modeTag: 'github',
      token: mcpToken,
      serverId: target.id,
    });
    expect(mcpConfigRes.status).toBe(200);
    const mcpConfig = (await mcpConfigRes.json()) as SSHConnectionConfig;
    expect(mcpConfig.privateKey).toBe(RSA_KEY);
    expect(mcpConfig.jumpHosts?.[0].privateKey).toBe(RSA_KEY);

    database.exec(`
      INSERT INTO ssh_shares(id, user_id, server_id, share_ref, expires_at, max_session_seconds, status, created_at)
      VALUES ('share-1', 7, ${target.id}, 'ref-1', ${Date.now() + 60000}, 900, 'claimed', ${Date.now()});
    `);
    const shareRes = await req(`/internal/servers/${target.id}/share-config`, 'POST', {
      user_id: 7,
      share_id: 'share-1',
      share_ref: 'ref-1',
      session_expires_at: Date.now() + 60000,
    });
    expect(shareRes.status).toBe(200);
    const shareConfig = (await shareRes.json()) as SSHConnectionConfig;
    expect(shareConfig.privateKey).toBe(RSA_KEY);
    expect(shareConfig.jumpHosts?.[0].privateKey).toBe(RSA_KEY);
    expect((shareConfig as unknown as Record<string, unknown>).credential_id).toBeUndefined();
  });

  it('keeps shared passwords out of the web directory and uses the rotated password on reconnect', async () => {
    const { req } = await createFixture();

    const credRes = await req('/internal/credentials', 'POST', {
      user_id: 7,
      name: 'shared-pwd',
      kind: 'password',
      credential: 'initial-password',
    });
    const cred = (await credRes.json()) as { id: number };

    const srvRes = await req('/internal/servers', 'POST', {
      user_id: 7,
      name: 'shared-node',
      host: '203.0.113.10',
      port: 22,
      username: 'root',
      auth_method: 'password',
      credential_id: cred.id,
    });
    const srv = (await srvRes.json()) as { id: number };

    const connect = async () => {
      const list = await req('/internal/servers?user_id=7');
      expect(list.status).toBe(200);
      const rows = (await list.json()) as Array<Record<string, unknown>>;
      expect(rows).toMatchObject([{ id: srv.id, credential_id: cred.id, credential_name: 'shared-pwd' }]);
      expect(rows[0]).not.toHaveProperty('credential');
      expect(rows[0]).not.toHaveProperty('password');
      const ticket = await req(`/internal/servers/${srv.id}/connect`, 'POST', { user_id: 7 });
      expect(ticket.status).toBe(200);
      const { token } = (await ticket.json()) as { token: string };
      const session = await req('/internal/connect-token/consume', 'POST', { token });
      expect(session.status).toBe(200);
      return (await session.json()) as SSHConnectionConfig;
    };
    expect((await connect()).password).toBe('initial-password');

    // Rotate password in credential library
    const rotRes = await req(`/internal/credentials/${cred.id}`, 'PUT', {
      user_id: 7,
      credential: 'rotated-password',
    });
    expect(rotRes.status).toBe(200);

    expect((await connect()).password).toBe('rotated-password');
  });

  async function routeFixture() {
    const { req, database, reopen } = await createFixture();
    const password = 'shared-route-password';
    const credential = await req('/internal/credentials', 'POST', {
      user_id: 7, name: 'route-password', kind: 'password', credential: password,
    });
    expect(credential.ok).toBe(true);
    const { id: credentialId } = await credential.json<{ id: number }>();
    const target = { user_id: 7, host: 'ssh.example.com', port: 22 };
    const server = await req('/internal/servers', 'POST', {
      ...target, name: 'route', username: 'deploy',
      auth_method: 'password', credential_id: credentialId,
    });
    expect(server.ok).toBe(true);
    const { id: serverId } = await server.json<{ id: number }>();
    const route = (input: Record<string, unknown>, owner = 'session-a') =>
      req('/internal/route', 'POST', {
        site: 'https://cloud.example.com', userId: 7, owner, input,
        serverId: input.action === 'agent' ? undefined : serverId,
      });
    expect((await route({ action: 'enroll' })).status).toBe(409);
    const host = await createSigningKey();
    const pinBody = { ...target, fingerprint: await fingerprintHostKey(host.blob), keyType: host.algorithm };
    const pin = await req('/internal/known-hosts', 'POST', pinBody);
    expect(pin.status).toBe(200);

    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']
    ) as CryptoKeyPair;
    const publicKey = await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer;
    const device = routeEncode(new Uint8Array(publicKey));
    const attest = async (ticket: RouteTicket, proof?: RouteProof) => {
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, deviceChallenge(ticket, proof)
      );
      const attestation = routeEncode(new Uint8Array(signature));
      return { ticketId: ticket.signature, device, attestation };
    };
    const enroll = async () => {
      const enrollment = await route({ action: 'enroll' });
      expect(enrollment.status).toBe(200);
      return (await enrollment.json<{ ticket: RouteTicket }>()).ticket;
    };
    const activationFor = async (ticket: RouteTicket) => {
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        'raw', encoder.encode(`route-v1:${password}`),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
      );
      const challenge = encoder.encode(`${device}:${ticket.signature}`);
      const passwordProof = routeEncode(new Uint8Array(await crypto.subtle.sign('HMAC', key, challenge)));
      return { action: 'activate', ...(await attest(ticket)), passwordProof };
    };
    const authorize = async () => {
      const response = await route(await activationFor(await enroll()));
      expect(response.status).toBe(200);
      return (await response.json<{ grant: string }>()).grant;
    };
    const dialWith = (grant?: string) => route({
      action: 'dial', grant, nonce: routeEncode(crypto.getRandomValues(new Uint8Array(32))),
    });
    return {
      database, req, reopen, credentialId, serverId, host, password, pinBody,
      route, enroll, attest, activationFor, authorize, dialWith,
    };
  }

  it.each(['release', 'revoke', 'unpin'])('consumes tickets once across UserDBDO reconstruction and stops agent access on %s', async end => {
    const { reopen, req, host, pinBody, password, route, enroll, attest, activationFor, dialWith, serverId } =
      await routeFixture();
    const withoutPassword = { action: 'activate', ...(await attest(await enroll())) };
    expect((await route(withoutPassword)).status).toBe(403);
    const activate = await activationFor(await enroll());
    reopen();
    expect((await route(activate, 'session-b')).status).toBe(403);
    const results = await Promise.all([route(activate), route(activate)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 403]);
    const { grant } = await results.find(r => r.ok)!.json<{ grant: string }>();
    reopen();
    expect((await route(activate)).status).toBe(403);

    expect((await dialWith()).status).toBe(403);
    const dial = await dialWith(grant);
    expect(dial.status).toBe(200);
    const { ticket: connection } = await dial.json<{ ticket: RouteTicket }>();
    const keys = await makeRouteRecipient();
    const hash = crypto.getRandomValues(new Uint8Array(32));
    const proof = {
      hostKey: routeEncode(host.blob), signature: routeEncode(await host.sign(hash)),
      hash: routeEncode(hash), algorithms: ['ssh-ed25519'], recipient: keys.recipient,
    };
    const authenticate = {
      action: 'authenticate', grant, proof, ...(await attest(connection, proof)),
    };
    reopen();
    const auth = await route(authenticate);
    expect(auth.status).toBe(200);
    const { box, agentToken, sessionId } = await auth.json<{
      box: RouteBox; agentToken: string; sessionId: string;
    }>();
    expect(await openRoutePacket(box, keys, connection.signature)).toEqual(
      SSHAuth.buildPasswordAuthRequest('deploy', password)
    );
    reopen();
    expect((await route(authenticate)).status).toBe(403);
    const agent = { action: 'agent', agentToken };
    expect((await route(agent, 'session-b')).status).toBe(403);
    await expect((await route(agent)).json()).resolves.toEqual({ serverId, sessionId });
    const release = { action: 'release', agentToken };
    expect((await route(release, 'session-b')).status).toBe(200);
    expect((await route(agent)).status).toBe(200);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    try {
      expect((await route(agent)).status).toBe(403);
    } finally {
      now.mockRestore();
    }
    if (end === 'unpin') {
      expect((await req('/internal/known-hosts', 'DELETE', pinBody)).status).toBe(200);
      expect((await req('/internal/known-hosts', 'POST', pinBody)).status).toBe(200);
    } else {
      const input = end === 'release' ? release : { action: 'revoke', grant };
      expect((await route(input)).status).toBe(200);
    }
    expect((await route(agent)).status).toBe(403);
    expect((await dialWith(grant)).status).toBe(end === 'release' ? 200 : 403);
  });

  it('cancels an in-flight smart route activation even if the pin is restored before verification', async () => {
    const { route, enroll, activationFor, req, pinBody, database } = await routeFixture();
    const activate = await activationFor(await enroll());
    const verify = crypto.subtle.verify.bind(crypto.subtle);
    const changes: number[] = [];
    const proof = vi.spyOn(crypto.subtle, 'verify').mockImplementationOnce(async (...args) => {
      changes.push((await req('/internal/known-hosts', 'DELETE', pinBody)).status);
      changes.push((await req('/internal/known-hosts', 'POST', pinBody)).status);
      return verify(...args);
    });
    try {
      expect((await route(activate)).status).toBe(403);
      expect(changes).toEqual([200, 200]);
      expect(database.prepare('SELECT id FROM ssh_route_grants').all()).toEqual([]);
    } finally {
      proof.mockRestore();
    }
  });

  it('bounds concurrent smart route tickets and expires them across reconstruction', async () => {
    const { database, reopen, route, authorize, enroll, activationFor } = await routeFixture();
    const grant = await authorize();
    const measure = () => route({
      action: 'measure', grant, nonce: routeEncode(crypto.getRandomValues(new Uint8Array(32))),
    });
    const { ticket } = await (await measure()).json<{ ticket: RouteTicket }>();
    const pair = { action: 'measurePair', ticketId: ticket.signature, grant };
    reopen();
    expect((await route(pair)).status).toBe(200);
    expect((await route(pair)).status).toBe(403);
    expect((await measure()).status).toBe(429);

    const activate = await activationFor(await enroll());
    const attempts = await Promise.all(Array.from({ length: 256 }, () => route({ action: 'enroll' })));
    expect(attempts.filter(r => r.status === 200)).toHaveLength(255);
    expect(attempts.filter(r => r.status === 429)).toHaveLength(1);
    reopen();
    expect((await route({ action: 'enroll' })).status).toBe(429);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 240_000);
    try {
      expect((await route(activate)).status).toBe(403);
      expect((await measure()).status).toBe(200);
      expect(database.prepare('SELECT purpose FROM ssh_route_attempts').all()).toEqual([{ purpose: 'measure' }]);
    } finally {
      now.mockRestore();
    }
  });

  it('preserves smart route authorization on metadata edits but not a secret rotation', async () => {
    const { req, reopen, route, serverId, credentialId, pinBody, authorize, dialWith, enroll, activationFor } =
      await routeFixture();
    const grant = await authorize();
    const credential = `/internal/credentials/${credentialId}`;
    const update = await req(`/internal/servers/${serverId}`, 'PUT', {
      user_id: 7, name: 'renamed', username: 'deploy', region: 'weur', tags: ['prod'],
      credential_id: credentialId, transport_type: 'direct',
    });
    expect(update.status).toBe(200);
    expect((await req(credential, 'PUT', { user_id: 7, name: 'renamed' })).status).toBe(200);
    expect((await req('/internal/known-hosts', 'POST', pinBody)).status).toBe(200);
    reopen();
    expect((await dialWith(grant)).status).toBe(200);
    const activate = await activationFor(await enroll());
    for (const value of ['rotated', 'shared-route-password']) {
      expect((await req(credential, 'PUT', { user_id: 7, credential: value })).status).toBe(200);
    }
    expect((await dialWith(grant)).status).toBe(403);
    expect((await route(activate)).status).toBe(403);
  });

  it.each(['username', 'inline secret', 'changed pin', 'removed pin'])(
    'does not resurrect smart route grants or enrollments after restoring a %s', async change => {
      const { req, database, serverId, pinBody, route, authorize, dialWith, enroll, activationFor } =
        await routeFixture();
      const server = `/internal/servers/${serverId}`;
      const update = async (body: Record<string, unknown>) => {
        expect((await req(server, 'PUT', { user_id: 7, ...body })).status).toBe(200);
      };
      if (change === 'inline secret') await update({ credential_id: null, credential: 'shared-route-password' });
      const grant = await authorize();
      const activate = await activationFor(await enroll());
      expect((await dialWith(grant)).status).toBe(200);
      if (change === 'username') {
        await update({ username: 'other' });
        await update({ username: 'deploy' });
      } else if (change === 'inline secret') {
        await update({ credential: 'rotated' });
        await update({ credential: 'shared-route-password' });
      } else {
        const path = '/internal/known-hosts';
        const result = change === 'removed pin'
          ? await req(path, 'DELETE', pinBody)
          : await req(path, 'PUT', {
              ...pinBody, previousFingerprint: pinBody.fingerprint,
              fingerprint: await fingerprintHostKey((await createSigningKey()).blob),
            });
        expect(result.status).toBe(200);
        expect((await req(path, 'POST', pinBody)).status).toBe(200);
      }
      expect(database.prepare('SELECT id FROM ssh_route_attempts').all()).toEqual([]);
      expect((await dialWith(grant)).status).toBe(403);
      expect((await route(activate)).status).toBe(403);
    }
  );

  it('cleans up credentials table when retiring standalone administrator shard', async () => {
    const { database, object, req } = await createFixture();
    database.exec(`DELETE FROM users; INSERT INTO users(id, github_id, username) VALUES (1, -1, 'admin');`);
    const credRes = await req('/internal/credentials', 'POST', {
      user_id: 1,
      name: 'admin-pwd',
      kind: 'password',
      credential: 'secret',
    });
    expect(credRes.status).toBe(201);
    expect((database.prepare('SELECT COUNT(*) AS c FROM credentials').get() as { c: number }).c).toBe(1);

    (object as unknown as { retireStandaloneAdministrator: () => void }).retireStandaloneAdministrator();
    expect((database.prepare('SELECT COUNT(*) AS c FROM credentials').get() as { c: number }).c).toBe(0);
  });
});

describe('Worker /api/credentials routing & security', () => {
  it('enforces authentication and same-origin CSRF checks on /api/credentials', async () => {
    const { database, object } = await createFixture();
    const env = {
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csec',
      USER_DB: {
        idFromName: (name: string) => name,
        get: () => object,
      },
    } as unknown as Env;
    const cookie = githubSessionCookie(42, env.GITHUB_CLIENT_SECRET);
    database.prepare(
      "INSERT INTO sessions(token, user_id, expires_at) VALUES (?, 7, datetime('now', '+1 day'))"
    ).run(cookie.slice('session='.length));

    const unauth = await worker.fetch(new Request('https://ssh.example.com/api/credentials'), env);
    expect(unauth.status).toBe(401);

    const crossOrigin = await worker.fetch(
      new Request('https://ssh.example.com/api/credentials', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'x', kind: 'password', credential: 'p' }),
      }),
      env
    );
    expect(crossOrigin.status).toBe(403);

    const createRes = await worker.fetch(
      new Request('https://ssh.example.com/api/credentials', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://ssh.example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'api-pwd', kind: 'password', credential: 'secret-1' }),
      }),
      env
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: number; name: string };
    expect(created.name).toBe('api-pwd');

    const getRes = await worker.fetch(
      new Request('https://ssh.example.com/api/credentials', {
        headers: { Cookie: cookie },
      }),
      env
    );
    expect(getRes.status).toBe(200);
    const items = (await getRes.json()) as Array<{ id: number }>;
    expect(items.map((item) => item.id)).toEqual([created.id]);
  });

  it('uses SQLite julianday for same-day ISO expires_at and round-trips >128 KiB credentials', async () => {
    const { database, object, req } = await createFixture({ GITHUB_CLIENT_SECRET: 'csec' });
    try {
      const sameDayExpired = new Date(Date.now() - 60_000).toISOString();
      const sameDayValid = new Date(Date.now() + 3_600_000).toISOString();
      database.prepare('INSERT INTO sessions(token, user_id, expires_at) VALUES (?, 7, ?)').run('tok-expired', sameDayExpired);
      database.prepare('INSERT INTO sessions(token, user_id, expires_at) VALUES (?, 7, ?)').run('tok-valid', sameDayValid);

      const expiredRes = await req('/internal/session/verify', 'POST', { token: 'tok-expired' });
      expect(expiredRes.status).toBe(401);
      const validRes = await req('/internal/session/verify', 'POST', { token: 'tok-valid' });
      expect(validRes.status).toBe(200);

      const largeSecret = 'K'.repeat(200 * 1024);
      const encrypted = await (object as any).encryptCredential(largeSecret, 7);
      const decrypted = await (object as any).decryptCredential(encrypted, 7);
      expect(decrypted).toBe(largeSecret);
    } finally {
      database.close();
    }
  });
});
