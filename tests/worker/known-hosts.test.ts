import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Env, SSHConnectionConfig } from '../../src/types';
import { UserDBDO } from '../../src/worker/user-db';
import { provisionFixtureUser } from './fixtures/provision-user-db';

const rsaPin = `SHA256:${'A'.repeat(43)}`;
const edPin = `SHA256:${'B'.repeat(43)}`;
const hop = 'hop.example.com';
const path = `jump:1@${hop}:22|target.example.com`;

async function fixture() {
  const db = new DatabaseSync(':memory:');
  const storage = { sql: { exec(query: string, ...params: Parameters<ReturnType<DatabaseSync['prepare']>['all']>) {
    if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
      return { toArray: () => db.prepare(query).all(...params) };
    }
    if (params.length) db.prepare(query).run(...params);
    else db.exec(query);
    return { toArray: () => [] };
  } } };
  const open = () => new UserDBDO({ storage } as unknown as DurableObjectState, {} as Env);
  let userDb = open();
  await provisionFixtureUser(userDb, 42, 'owner');
  db.exec(`UPDATE users SET id = 7 WHERE github_id = 42;
    INSERT INTO users (id, github_id, username) VALUES (8, 43, 'other');
    INSERT INTO servers (id, user_id, name, host, port, username, credential, auth_method, jump_server_id) VALUES
      (1, 7, 'hop', '${hop}', 22, 'fixture', '', 'none', NULL),
      (2, 7, 'target', 'target.example.com', 22, 'fixture', '', 'none', 1);`);
  const write = (method: string, data: Record<string, unknown>) => request('/known-hosts', method, { user_id: 7, port: 22, ...data });
  const read = (host: string, user = 7) => request(`/known-hosts?user_id=${user}&host=${encodeURIComponent(host)}&port=22`);
  function request(path: string, method = 'GET', body?: unknown) {
    return userDb.fetch(new Request(`http://internal/internal${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
    }));
  }
  return { db, request, write, read, reopen: () => { userDb = open(); } };
}

describe('known_hosts typed pins', () => {
  it('migrates an existing SQLite pin and rejects a stale legacy backfill', async () => {
    const f = await fixture();
    expect((await f.write('POST', { host: path, fingerprint: rsaPin })).ok).toBe(true);
    f.db.exec('ALTER TABLE known_hosts DROP COLUMN key_type');
    f.reopen();
    f.reopen();
    await expect((await f.read(path)).json()).resolves.toEqual({ fingerprint: rsaPin, keyType: null });

    const backfill = { host: path, fingerprint: rsaPin, previousFingerprint: rsaPin, keyType: 'ssh-rsa' };
    expect((await f.write('PUT', backfill)).ok).toBe(true);
    expect((await f.write('POST', { host: path, fingerprint: rsaPin })).ok).toBe(true);
    await expect((await f.read(path)).json()).resolves.toEqual({ fingerprint: rsaPin, keyType: 'ssh-rsa' });
    expect((await f.write('PUT', { ...backfill, user_id: 8 })).status).toBe(409);
    expect((await f.write('PUT', { ...backfill, host: 'target.example.com' })).status).toBe(409);
    expect((await f.write('PUT', { ...backfill, keyType: 'rsa-sha2-512' })).status).toBe(400);

    expect((await f.write('PUT', { ...backfill, fingerprint: edPin, keyType: 'ssh-ed25519' })).ok).toBe(true);
    expect((await f.write('PUT', backfill)).status).toBe(409);
    await expect((await f.read(path)).json()).resolves.toEqual({ fingerprint: edPin, keyType: 'ssh-ed25519' });
    await expect((await f.read(path, 8)).json()).resolves.toEqual({ fingerprint: null, keyType: null });
  });

  it('issues a fresh RSA verification ticket only for the exact untyped route and pin', async () => {
    const f = await fixture();
    expect((await f.write('PUT', { host: hop, fingerprint: edPin, previousFingerprint: null, keyType: 'ssh-ed25519' })).ok).toBe(true);
    expect((await f.write('POST', { host: path, fingerprint: rsaPin })).ok).toBe(true);
    const issue = (host: string, fingerprint: string) => f.request('/servers/2/connect', 'POST', {
      user_id: 7, legacyRsaRetry: { host, port: 22, fingerprint },
    });
    expect((await issue('target.example.com', rsaPin)).status).toBe(409);
    expect((await issue(path, edPin)).status).toBe(409);
    expect((await issue(hop, edPin)).status).toBe(409);

    const response = await issue(path, rsaPin);
    expect(response.ok).toBe(true);
    const { token, verifyLegacyRsa } = await response.json<{ token: string; verifyLegacyRsa?: boolean }>();
    expect(verifyLegacyRsa).toBe(true);
    const consume = () => f.request('/connect-token/consume', 'POST', { token });
    const config = await (await consume()).json<SSHConnectionConfig>();
    expect(config).toMatchObject({ knownHostIdentity: path, expectedFingerprint: rsaPin, verifyLegacyRsa: true,
      jumpHosts: [expect.objectContaining({ knownHostIdentity: hop, expectedHostKeyType: 'ssh-ed25519' })] });
    expect(config.jumpHosts?.[0]).not.toHaveProperty('verifyLegacyRsa');
    expect((await consume()).status).toBe(404);
    await expect((await f.read(path)).json()).resolves.toEqual({ fingerprint: rsaPin, keyType: null });
  });
});
