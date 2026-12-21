import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { parseRdpProfile } from '../../src/rdp-schema';
import { RdpStore } from '../../src/worker/rdp-store';
import { standbyMessage } from '../../src/worker/rdp-device-auth';
import type { RdpConnectGrant } from '../../src/worker/rdp-connect-crypto';
import { openTestRdpEnvelope, testRdpConnectKey } from '../fixtures/rdp-connect';

const origin = 'https://rdp.cloudssh.example';

const certificate = '1'.repeat(64);
const endpoint = { name: 'Workstation', route: 'direct', host: '93.184.215.14' };
const target = { ...endpoint, login: { username: 'Administrator', domain: '', password: 'test only' } };
const bind = '2'.repeat(64);

function fixture(database = new DatabaseSync(':memory:'), state?: DurableObjectState,
  auth?: { binding: (route: string, revision: string) => Promise<boolean>; session: (token: string, userId: number) => boolean }) {
  const db = { exec(query: string, ...params: (string | number | null)[]) {
    const stmt = database.prepare(query);
    if (/^(SELECT|PRAGMA)/i.test(query)) {
      const rows = stmt.all(...params);
      return { toArray: () => rows, one: () => rows[0] };
    }
    return { rowsWritten: Number(stmt.run(...params).changes) };
  } } as unknown as SqlStorage;
  const store = new RdpStore(db, (callback) => {
    database.exec('BEGIN');
    try { const value = callback(); database.exec('COMMIT'); return value; }
    catch (error) { database.exec('ROLLBACK'); throw error; }
  }, async value => Buffer.from(value).toString('base64'), async value => Buffer.from(value, 'base64').toString(), state, auth?.binding, auth?.session);
  const request = (path: string, method: string, body?: unknown, user = 1, headers: Record<string, string> = {}) => store.handle(new Request(`https://internal/internal/rdp/${path}?user_id=${user}`, {
    method, headers: { 'X-RDP-Origin': origin, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const recipient = testRdpConnectKey();
  const issueTicket = async (body: object, user = 1) => request('ticket', 'POST', { clientKey: (await recipient).clientKey, ...body }, user);
  return { request, database, issueTicket, recipient };
}

describe('RDP profiles and connection leases', () => {
  it('rejects private/literal quirks and non-RDP target or secret fields', () => {
    for (const host of ['127.0.0.1', '0.0.0.0', 'fd00::1', '192.168.1.1', '198.51.100.3', '10.0.0.8', '93.018.215.14', 'www.example.invalid']) {
      expect(parseRdpProfile({ ...target, host })).toBeNull();
    }
    expect(parseRdpProfile(target)).toEqual(target);
    expect(parseRdpProfile({ ...target, fingerprint: certificate })).toBeNull();
    expect(parseRdpProfile({ ...target, password: 'not allowed' })).toBeNull();
    expect(parseRdpProfile({ ...target, route: 'tunnel', host: 'a.test/foo' })).toBeNull();
  });

  it('normalizes public dual-stack endpoints but rejects ambiguous addresses and URLs', () => {
    for (const [host, canonical] of [
      [' RDP.Example.COM. ', 'rdp.example.com'], ['Bücher.Example.COM', 'xn--bcher-kva.example.com'],
      ['[2600:0001:ABCD:0000:0000:0000:0000:0001]', '2600:1:abcd::1'], ['2600:1:abcd::1', '2600:1:abcd::1'],
    ]) expect(parseRdpProfile({ ...target, host, port: 53389 })).toMatchObject({ host: canonical, port: 53389 });
    for (const host of ['https://rdp.example.com', 'rdp.example.com:3389', 'u@rdp.example.com', 'rdp.example.com/a',
      'rdp%2eexample.com', 'rdp..example.com', 'rdp.example.com..', 'rdp.example.com\\foo', 'rdp.local', 'win.home.arpa',
      '127.1', '2130706433', '0x7f.0x0.0x0.0x1', '8.8.8.8.', '[2600:1::1]:3389', '2600:1::1%eth0',
      '::1', '::ffff:8.8.8.8', '64:ff9b::808:808', 'fec0::1', 'ff02::1', '2001:1ff::1', '2001:db8::1', '3fff:fff::1']) {
      expect(parseRdpProfile({ ...target, host })).toBeNull();
    }
    expect(parseRdpProfile({ ...target, route: 'tunnel', host: '2600:1::1' })).toBeNull();
    expect(parseRdpProfile({ ...target, host: 'rdp.example.com', accessId: 'id', accessSecret: 'secret' })).toBeNull();
  });

  it('only accepts numeric, permitted TCP ports on public direct endpoints', () => {
    for (const port of [1, 3389, 3390, 65535]) expect(parseRdpProfile({ ...target, port })).toEqual({ ...target, port });
    for (const port of [0, -1, 65536, 3389.5, NaN, Infinity, null, '', '3390', true, 25, 443, 6379]) {
      expect(parseRdpProfile({ ...target, port })).toBeNull();
    }
    for (const port of [3389, 3390, null]) {
      expect(parseRdpProfile({ ...target, route: 'tunnel', host: 'rdp.example.com', port })).toBeNull();
    }
    expect(parseRdpProfile({ ...target, host: `${target.host}:3390` })).toBeNull();
  });

  it('upgrades existing SQLite rows to 3389 without changing trust, login or revision', async () => {
    const database = new DatabaseSync(':memory:');
    const id = '12345678-1234-1234-1234-123456789abc';
    try {
      database.exec(`CREATE TABLE rdp_profiles (id TEXT PRIMARY KEY,user_id INTEGER,revision INTEGER,name TEXT,route TEXT,host TEXT,fingerprint TEXT,access TEXT);
        CREATE TABLE rdp_profile_options(user_id INTEGER,profile TEXT,tags TEXT,login TEXT,PRIMARY KEY (user_id,profile));`);
      database.prepare('INSERT INTO rdp_profiles VALUES (?,1,7,?,?,?,?,NULL)').run(id, target.name, target.route, target.host, certificate);
      database.prepare('INSERT INTO rdp_profile_options VALUES (1,?,?,?)').run(id, '["old"]', Buffer.from(JSON.stringify(target.login)).toString('base64'));
      for (let coldStart = 0; coldStart < 2; coldStart++) {
        const { request } = fixture(database);
        expect(await (await request(`profiles/${id}`, 'GET')).json()).toMatchObject({ port: 3389, revision: 7, fingerprint: certificate, hasLogin: true, tags: ['old'] });
        expect(await (await request('profiles', 'GET')).json()).toMatchObject({ profiles: [{ port: 3389, username: target.login.username }] });
      }
      database.exec('DELETE FROM rdp_profile_options'); // Pre-login legacy profiles have no options row.
      expect(await (await fixture(database).request(`profiles/${id}`, 'GET')).json()).toMatchObject({ port: 3389, hasLogin: false });
    } finally { database.close(); }
  });

  it('isolates profiles, issues a one-use browser-bound ticket, and revokes leases on edit', async () => {
    const { request, database, issueTicket } = fixture();
    try {
      const saved = await request('profiles', 'POST', target);
      expect(saved.status).toBe(201);
      const { id, revision } = await saved.json() as { id: string; revision: number };
      expect((await request(`profiles/${id}`, 'GET', undefined, 2)).status).toBe(404);
      expect((await issueTicket({ profile: id, binding: bind, savedRevision: revision }, 2)).status).toBe(404);
      const { ticket } = await (await issueTicket({ profile: id, binding: bind, savedRevision: revision })).json() as RdpConnectGrant;
      expect(database.prepare('SELECT hash FROM rdp_tickets').get()?.hash).not.toBe(ticket);
      expect((await request('claim', 'POST', { ticket, binding: '3'.repeat(64) })).status).toBe(409);
      const claimed = await request('claim', 'POST', { ticket, binding: bind });
      expect(claimed.status).toBe(200);
      const { id: lease } = await claimed.json() as { id: string };
      expect((await request('claim', 'POST', { ticket, binding: bind })).status).toBe(409);
      expect((await request('renew', 'POST', { lease })).status).toBe(200);
      expect((await request(`profiles/${id}`, 'PUT', { ...target, revision, name: 'Renamed' })).status).toBe(200);
      expect((await request('renew', 'POST', { lease })).status).toBe(404);
    } finally { database.close(); }
  });

  it('can edit only tags before the first connector query, including after a cold start', async () => {
    const { request, database } = fixture();
    try {
      const { id } = await (await request('profiles', 'POST', target)).json() as { id: string };
      for (const revision of [1, 2]) {
        const cold = fixture(database);
        const tags = [`v${revision}`];
        const saved = await cold.request(`profiles/${id}`, 'PUT', { ...endpoint, tags, revision });
        expect(await saved.json()).toMatchObject({ id, tags, revision: revision + 1, hasLogin: true });
      }
    } finally { database.close(); }
  });

  it('keeps a desktop and pending installation through card edits, not credential changes', async () => {
    const { request, database, issueTicket } = fixture();
    try {
      const { id, revision } = await (await request('profiles', 'POST', target)).json() as { id: string; revision: number };
      const path = `profiles/${id}`;
      const expires = Date.now() + 60_000;
      expect((await request(`${path}/connector-setup`, 'POST', { proof: 'a'.repeat(64), revision, expires })).ok).toBe(true);
      const issue = async () => (await (await issueTicket({ profile: id, binding: bind, savedRevision: revision })).json()) as RdpConnectGrant;
      const claim = (ticket: string) => request('claim', 'POST', { ticket, binding: bind });
      const { id: lease } = await (await claim((await issue()).ticket)).json() as { id: string };
      const stale = await issue();
      const edit = { ...endpoint, name: 'Office', tags: ['Home'], revision };
      const saved = await request(path, 'PUT', edit);
      expect(await saved.json()).toMatchObject({ revision: revision + 1, name: 'Office', tags: ['Home'] });
      expect((await request(path, 'PUT', edit)).status).toBe(409);
      expect((await claim(stale.ticket)).status).toBe(409);
      expect((await request('renew', 'POST', { lease })).ok).toBe(true);
      const status = async () => (await request(`${path}/connector`, 'GET')).json();
      expect(await status()).toEqual({ state: 'waiting', expires });

      const replace = { ...edit, revision: revision + 1, login: { ...target.login, password: 'different' } };
      expect((await request(path, 'PUT', replace)).ok).toBe(true);
      expect((await request('renew', 'POST', { lease })).status).toBe(404);
      expect(await status()).toEqual({ state: 'unbound' });
    } finally { database.close(); }
  });

  it('renews a browser relay only with the current account binding and live session', async () => {
    const revision = 'a'.repeat(32);
    const session = '42:browser-session';
    let currentRevision = revision;
    let loggedIn = true;
    const { request, database, issueTicket } = fixture(undefined, undefined, {
      binding: async (route, candidate) => route === '42' && candidate === currentRevision,
      session: (token, userId) => loggedIn && token === session && userId === 1,
    });
    try {
      const saved = await (await request('profiles', 'POST', target)).json() as { id: string; revision: number };
      const { ticket } = await (await issueTicket({ profile: saved.id, binding: bind, savedRevision: saved.revision })).json() as RdpConnectGrant;
      const { id: lease } = await (await request('claim', 'POST', { ticket, binding: bind })).json() as { id: string };
      const renew = () => request('renew-browser', 'POST', { lease, session, route: '42', revision });
      expect((await renew()).status).toBe(200);
      currentRevision = 'b'.repeat(32);
      expect((await renew()).status).toBe(403);
      currentRevision = revision;
      loggedIn = false;
      expect((await renew()).status).toBe(403);
    } finally { database.close(); }
  });

  it('binds first-use trust to the owner, active lease and destination revision and never overwrites a pin', async () => {
    const { request, database, issueTicket } = fixture();
    try {
      const { id, revision, fingerprint } = await (await request('profiles', 'POST', target)).json() as {
        id: string; revision: number; fingerprint: string | null;
      };
      expect(fingerprint).toBeNull();
      const profile = `profiles/${id}`;
      const { ticket } = await (await issueTicket({ profile: id, binding: bind, savedRevision: revision })).json() as RdpConnectGrant;
      const { id: lease } = await (await request('claim', 'POST', { ticket, binding: bind })).json() as { id: string };
      const payload = { revision, lease, fingerprint: certificate };
      expect((await request(`${profile}/trust`, 'PUT', payload, 2)).status).toBe(404);
      expect((await request(`${profile}/trust`, 'PUT', { ...payload, lease: id })).status).toBe(409);
      expect((await request(`${profile}/trust`, 'PUT', { ...payload, revision: revision + 1 })).status).toBe(409);
      expect((await request(`${profile}/trust`, 'PUT', payload)).status).toBe(200);
      expect((await request(`${profile}/trust`, 'PUT', { ...payload, fingerprint: bind })).status).toBe(409);
      const nameEdit = await request(profile, 'PUT', { ...target, name: 'Renamed', revision });
      expect(await nameEdit.json()).toMatchObject({ fingerprint: certificate, revision: revision + 1 });
      expect((await request(`${profile}/trust`, 'PUT', payload)).status).toBe(409);
      const hostEdit = await request(profile, 'PUT', { ...target, host: '8.8.8.8', revision: revision + 1 });
      expect(await hostEdit.json()).toMatchObject({ fingerprint: null });
    } finally { database.close(); }
  });

  it('rotates only a verified old pin on the live owned revision; retires stale tickets, leases and edits', async () => {
    const { request, database, issueTicket } = fixture();
    try {
      const create = () => request('profiles', 'POST', { ...target, tags: ['prod'] }).then(async r => await r.json() as { id: string });
      const { id } = await create(), other = await create();
      const path = `profiles/${id}`;
      const issue = (savedRevision = 1) => issueTicket({ profile: id, binding: bind, savedRevision });
      const ticket = async () => (await (await issue()).json() as RdpConnectGrant).ticket;
      const claim = (ticket: string) => request('claim', 'POST', { ticket, binding: bind });
      const lease = (await (await claim(await ticket())).json() as { id: string }).id;
      const trust = (p: object, user = 1) => request(`${path}/trust`, 'PUT', p, user);
      const first = { fingerprint: certificate, revision: 1, lease };
      const rotation = { ...first, fingerprint: bind, previousFingerprint: certificate };
      expect((await trust(rotation)).status).toBe(409); // Not a first-use write.
      expect((await trust(first)).ok).toBe(true);
      const second = (await (await claim(await ticket())).json() as { id: string }).id;
      const outstanding = await ticket();
      expect((await trust(rotation, 2)).status).toBe(404);
      expect((await request(`profiles/${other.id}/trust`, 'PUT', rotation)).status).toBe(409);
      expect((await trust({ ...rotation, lease: other.id })).status).toBe(409);
      expect((await trust({ ...rotation, previousFingerprint: '3'.repeat(64) })).status).toBe(409);
      for (const previousFingerprint of [null, '', 'bad', bind]) {
        expect((await trust({ ...rotation, previousFingerprint })).status).toBe(400);
      }
      database.prepare('UPDATE rdp_leases SET expires=0 WHERE id=?').run(second);
      expect((await trust({ ...rotation, lease: second })).status).toBe(409);
      database.prepare('UPDATE rdp_leases SET expires=? WHERE id=?').run(Date.now() + 45000, second);
      expect((await request(path, 'GET')).ok).toBe(true); // Initialize registry before seeding a bound connector.
      database.prepare('INSERT INTO rdp_devices VALUES(1,?,?,?,?,?,?)').run(id, crypto.randomUUID(), origin, 'key', 'WIN', 'd'.repeat(64));
      const competing = await Promise.all([trust(rotation), trust({ ...rotation, fingerprint: '4'.repeat(64), lease: second })]);
      expect(competing.map(r => r.status).sort()).toEqual([200, 409]);
      const winner = competing[0].ok ? 0 : 1;
      const newPin = winner === 0 ? bind : '4'.repeat(64);
      expect(await competing[winner].json()).toEqual({ fingerprint: newPin, revision: 2 });
      expect((await trust(rotation)).status).toBe(409);
      expect((await trust({ ...first, revision: 2 })).status).toBe(409); // Old client cannot restore the pin.
      expect((await request(path, 'PUT', { ...target, revision: 1 })).status).toBe(409);
      expect((await claim(outstanding)).status).toBe(409);
      expect((await issue()).status).toBe(409);
      expect((await request('renew', 'POST', { lease: winner === 0 ? second : lease })).status).toBe(404);
      expect((await request('renew', 'POST', { lease: winner === 0 ? lease : second })).ok).toBe(true);
      expect((await issue(2)).ok).toBe(true);
      expect(await (await request(path, 'GET')).json()).toMatchObject({ id, revision: 2, fingerprint: newPin, tags: ['prod'],
        hasLogin: true, connector: { state: 'offline', label: 'WIN', fingerprint: 'd'.repeat(64) } });
    } finally { database.close(); }
  });

  it('binds credentials and trust to the canonical domain, not an address selected by the relay', async () => {
    const { request, database, issueTicket } = fixture();
    try {
      const host = 'rdp.example.com';
      const saved = await request('profiles', 'POST', { ...target, host: 'RDP.Example.COM.' });
      expect(saved.status).toBe(201);
      const { id, revision } = await saved.json() as { id: string; revision: number };
      const path = `profiles/${id}`;
      const issue = async (savedRevision: number) => (await (await issueTicket({ profile: id, binding: bind, savedRevision })).json()) as RdpConnectGrant;
      const claim = async (ticket: string) => (await (await request('claim', 'POST', { ticket, binding: bind })).json()) as { id: string; profile: Record<string, unknown> };
      const opened = await claim((await issue(revision)).ticket);
      expect(opened.profile).toMatchObject({ host, port: 3389, fingerprint: null });
      expect((await request(`${path}/trust`, 'PUT', { revision, lease: opened.id, fingerprint: certificate })).status).toBe(200);
      expect((await request('desktop-ready', 'POST', { lease: opened.id })).status).toBe(200);
      const relabel = await request(path, 'PUT', { ...endpoint, revision, host: ' RDP.Example.COM. ', name: 'Renamed' });
      expect(await relabel.json()).toMatchObject({ host, fingerprint: certificate, hasLogin: true });
      const reopened = await claim((await issue(revision + 1)).ticket);
      expect(reopened.profile).toMatchObject({ host, port: 3389, fingerprint: certificate });
      expect(await (await request('profiles', 'GET')).json()).toMatchObject({ profiles: [{ last_connected_at: expect.any(Number) }] });
      const newHost = '2600:1:abcd::1';
      const replacement = { ...endpoint, revision: revision + 1, host: `[${newHost}]` };
      expect((await request(path, 'PUT', replacement)).status).toBe(400);
      const switched = await request(path, 'PUT', { ...replacement, login: target.login });
      expect(await switched.json()).toMatchObject({ host: newHost, fingerprint: null });
      expect(await (await request('profiles', 'GET')).json()).toMatchObject({ profiles: [{ last_connected_at: null }] });
      expect((await request('renew', 'POST', { lease: reopened.id })).status).toBe(404);
    } finally { database.close(); }
  });

  it('binds credentials, certificate, history and the authoritative relay destination to the direct port', async () => {
    const { request, database, issueTicket, recipient } = fixture();
    try {
      const json = async (route: string, method: string, body?: unknown) => {
        const response = await request(route, method, body);
        expect(response.ok).toBe(true);
        return await response.json() as Record<string, unknown>;
      };
      const { id, connectorPort } = await json('profiles', 'POST', { ...target, port: 53389 }) as { id: string; connectorPort: number };
      expect(connectorPort).toBe(53389);
      const path = `profiles/${id}`;
      const issue = async (savedRevision: number) => (await (await issueTicket({ profile: id, binding: bind, savedRevision })).json()) as RdpConnectGrant;
      const ticket = async (revision: number) => (await issue(revision)).ticket;
      // Old relays hard-code 3389. They must never receive a lease for a custom destination.
      expect((await request('claim', 'POST', { ticket: await ticket(1), binding: bind })).status).toBe(409);
      const claim = await json('claim', 'POST', { ticket: await ticket(1), binding: bind, supportsDirectPort: true });
      expect(claim.profile).toMatchObject({ host: target.host, port: 53389 });
      await json(`${path}/trust`, 'PUT', { revision: 1, lease: claim.id, fingerprint: certificate });
      await json('desktop-ready', 'POST', { lease: claim.id });
      expect(await json(path, 'PUT', { ...endpoint, revision: 1, name: 'Renamed' }))
        .toMatchObject({ port: 53389, connectorPort: 53389, fingerprint: certificate });
      expect(await json('profiles', 'GET')).toMatchObject({ profiles: [{ port: 53389, last_connected_at: expect.any(Number) }] });
      const staleTicket = await ticket(2);
      const oldLease = await json('claim', 'POST', { ticket: await ticket(2), binding: bind, supportsDirectPort: true });
      expect((await request(path, 'PUT', { ...endpoint, revision: 2, port: 3389 })).status).toBe(400);
      expect(await json(path, 'GET')).toMatchObject({ port: 53389, revision: 2, fingerprint: certificate });
      const login = { ...target.login, password: 'replacement' };
      expect(await json(path, 'PUT', { ...endpoint, revision: 2, port: 3389, login })).toMatchObject({ port: 3389, fingerprint: null });
      expect(await json('profiles', 'GET')).toMatchObject({ profiles: [{ port: 3389, last_connected_at: null }] });
      expect((await request('renew', 'POST', { lease: oldLease.id })).status).toBe(404);
      expect((await request('claim', 'POST', { ticket: staleTicket, binding: bind, supportsDirectPort: true })).status).toBe(409);
      const grant = await issue(3);
      expect(await openTestRdpEnvelope(grant.loginEnvelope, await recipient, {
        origin, profile: id, revision: 3, transport: 'relay', ticket: grant.ticket,
      })).toEqual(login);
      const tunnel = await json(path, 'PUT', { ...target, route: 'tunnel', host: 'rdp.example.com', revision: 3 });
      expect(tunnel).not.toHaveProperty('port');
      expect(tunnel.connectorPort).toBe(3389);
      expect(await json(path, 'PUT', { ...target, revision: 4 })).toMatchObject({ port: 3389, connectorPort: 3389 });
      expect(await json('profiles', 'POST', { ...target, route: 'connector', host: '' })).toMatchObject({ connectorPort: 3389 });
    } finally { database.close(); }
  });

  it('accepts a bounded connector local port on every route, never a restricted or malformed one', () => {
    for (const port of [1, 3389, 53389, 65535]) {
      expect(parseRdpProfile({ ...target, connectorPort: port })).toEqual({ ...target, connectorPort: port });
      expect(parseRdpProfile({ ...target, route: 'connector', host: '', connectorPort: port }))
        .toEqual({ name: target.name, route: 'connector', host: '', login: target.login, connectorPort: port });
      expect(parseRdpProfile({ ...target, route: 'tunnel', host: 'rdp.example.com', connectorPort: port }))
        .toEqual({ name: target.name, route: 'tunnel', host: 'rdp.example.com', login: target.login, connectorPort: port });
    }
    for (const port of [0, -1, 65536, 3389.5, NaN, Infinity, null, '', '53389', true, 25, 443, 6379]) {
      expect(parseRdpProfile({ ...target, connectorPort: port })).toBeNull();
    }
  });

  it.each([
    { source: 'saved public port', inherited: true },
    { source: 'legacy local override', inherited: false },
  ])('signals the custom connector port from $source only to a port-capable standby', async ({ inherited }) => {
    class TestSocket extends EventTarget {
      readyState = 1;
      attachment: unknown;
      accept() {}
      send = vi.fn();
      close = vi.fn(() => { this.readyState = 3; });
      serializeAttachment(a: unknown) { this.attachment = a; }
      deserializeAttachment() { return this.attachment; }
      receive(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) })); }
    }
    const database = new DatabaseSync(':memory:');
    const standbySockets: TestSocket[] = [], pairSockets: TestSocket[] = [];
    const state = { getWebSockets: () => standbySockets, acceptWebSocket: (s: TestSocket) => standbySockets.push(s) } as unknown as DurableObjectState;
    const native = Response;
    vi.stubGlobal('Response', class extends native { constructor(body?: BodyInit | null, init?: ResponseInit) { super(body, init?.status === 101 ? { status: 200 } : init); } });
    vi.stubGlobal('WebSocketPair', class { 0 = {}; 1: TestSocket; constructor() { this[1] = new TestSocket(); pairSockets.push(this[1]); } });
    const { request, issueTicket } = fixture(database, state);
    const sign = async (keys: CryptoKeyPair, token: string, challenge: string) =>
      Buffer.from(await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(standbyMessage(token, challenge)))).toString('base64url');
    try {
      const { id, revision } = await (await request('profiles', 'POST', inherited ? { ...target, port: 53389 } : target)).json() as { id: string; revision: number };
      expect(await (await request(`profiles/${id}`, 'GET')).json()).toMatchObject({ connectorPort: inherited ? 53389 : 3389 });
      // Establish a first-use pin and recent-connection history through the relay path.
      const relay = await (await issueTicket({ profile: id, binding: bind, savedRevision: revision })).json() as RdpConnectGrant;
      const lease = await (await request('claim', 'POST', { ticket: relay.ticket, binding: bind, supportsDirectPort: true })).json() as { id: string };
      expect((await request(`profiles/${id}/trust`, 'PUT', { revision, lease: lease.id, fingerprint: certificate })).ok).toBe(true);
      expect((await request('desktop-ready', 'POST', { lease: lease.id })).ok).toBe(true);
      // Enroll and bind one installed connector without the port capability (an older binary).
      const proof = 'a'.repeat(64), expires = Date.now() + 60_000, token = 'routing-envelope';
      expect((await request(`profiles/${id}/connector-setup`, 'POST', { proof, revision, expires })).ok).toBe(true);
      const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
      const pub = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer).toString('base64url');
      const { device } = await (await request('device-register', 'POST', { profile: id, proof, key: pub, label: 'WINDOWS' })).json() as { device: string };
      const machine = { 'X-RDP-Profile': id, 'X-RDP-Device': device };
      const standby = async (caps?: string) => {
        const { challenge } = await (await request('device-challenge', 'POST', undefined, 1, machine)).json() as { challenge: string };
        return request('device-standby', 'GET', undefined, 1, { ...machine, Upgrade: 'websocket', 'X-RDP-Device-Proof': challenge,
          'X-RDP-Device-Signature': await sign(keys, token, challenge), 'X-RDP-Device-Token': token, ...(caps ? { 'X-RDP-Device-Caps': caps } : {}) });
      };
      expect((await standby()).ok).toBe(true);
      const path = `profiles/${id}`;
      let savedRevision = revision;
      if (!inherited) {
        expect((await issueTicket({ profile: id, binding: bind, savedRevision, transport: 'device' })).status).toBe(200);
        // A different local listener retires trust and history, but not the installed device.
        const changed = await (await request(path, 'PUT', { ...target, revision, connectorPort: 53389 })).json();
        expect(changed).toMatchObject({ connectorPort: 53389, fingerprint: null, revision: ++savedRevision });
        expect(database.prepare('SELECT id FROM rdp_devices WHERE profile=?').get(id)?.id).toBe(device);
        expect(await (await request('profiles', 'GET')).json()).toMatchObject({ profiles: [{ last_connected_at: null }] });
      }
      expect(await (await request(path, 'PUT', { ...endpoint, revision: savedRevision, name: 'Renamed' })).json())
        .toMatchObject({ connectorPort: 53389, revision: ++savedRevision }); // Omission preserves the saved port.
      const denied = await issueTicket({ profile: id, binding: bind, savedRevision, transport: 'device' });
      expect(denied.status).toBe(409);
      expect(await denied.json()).toEqual({ code: 'peer_port_unsupported' });
      // The upgraded binary re-declares its capability on standby; the authoritative port then reaches the invite.
      expect((await standby('port-v1')).ok).toBe(true);
      const granted = await issueTicket({ profile: id, binding: bind, savedRevision, transport: 'device' });
      expect(granted.status).toBe(200);
      const { ticket } = await granted.json() as RdpConnectGrant;
      expect((await request('peer-browser', 'GET', undefined, 1, { Upgrade: 'websocket', 'X-RDP-Binding': bind, 'X-RDP-Idle': '0' })).ok).toBe(true);
      const browser = pairSockets.at(-1)!;
      browser.receive({ type: 'ticket', ticket });
      await new Promise(resolve => setTimeout(resolve, 10));
      const invite = JSON.parse(standbySockets.at(-1)!.send.mock.calls.at(-1)![0] as string) as Record<string, unknown>;
      expect(invite).toEqual({ type: 'connect', port: 53389, proof: expect.stringMatching(/^[a-f0-9]{64}$/) });
      browser.dispatchEvent(new Event('close'));
      if (inherited) return;
      // Back to the default listener: the invite stays byte-identical to the historical message.
      expect((await request(path, 'PUT', { ...target, revision: savedRevision, connectorPort: 3389 })).status).toBe(200);
      const plain = await issueTicket({ profile: id, binding: bind, savedRevision: savedRevision + 1, transport: 'device' });
      const { ticket: plainTicket } = await plain.json() as RdpConnectGrant;
      expect((await request('peer-browser', 'GET', undefined, 1, { Upgrade: 'websocket', 'X-RDP-Binding': bind, 'X-RDP-Idle': '0' })).ok).toBe(true);
      const browser2 = pairSockets.at(-1)!;
      browser2.receive({ type: 'ticket', ticket: plainTicket });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(JSON.parse(standbySockets.at(-1)!.send.mock.calls.at(-1)![0] as string))
        .toEqual({ type: 'connect', proof: expect.any(String) });
      browser2.dispatchEvent(new Event('close'));
    } finally { vi.unstubAllGlobals(); database.close(); }
  });

  it('requires complete login and seals it only for an authorized, matching owner/revision ticket', async () => {
    const { request, database, issueTicket, recipient } = fixture();
    try {
      const login = { username: 'saved-user', domain: 'domain', password: ' secret ' };
      const get = async (route: string, method: string, body?: unknown, user = 1) => (await request(route, method, body, user)).json() as Promise<Record<string, unknown>>;
      for (const input of [endpoint, { ...endpoint, login: null }, { ...endpoint, login: { ...login, password: '' } }]) {
        expect((await request('profiles', 'POST', input)).status).toBe(400);
      }
      const saved = await get('profiles', 'POST', { ...target, login, tags: ['Work'] }) as { id: string };
      const path = `profiles/${saved.id}`;
      const issue = { profile: saved.id, binding: bind };
      expect(saved).toMatchObject({ hasLogin: true, tags: ['Work'] });
      const cards = await get('profiles', 'GET');
      expect(cards.profiles).toMatchObject([{ username: login.username, last_connected_at: null }]);
      expect(JSON.stringify(cards)).not.toContain(login.password);
      expect(JSON.stringify(cards)).not.toContain(login.domain);
      for (const info of [saved, await get(path, 'GET'), await get('ticket', 'POST', issue)]) expect(JSON.stringify(info)).not.toContain(login.username);
      expect(database.prepare('SELECT login FROM rdp_profile_options').get()?.login).not.toContain(login.password);
      expect((await issueTicket({ ...issue, savedRevision: 1 }, 2)).status).toBe(404);
      expect((await issueTicket({ ...issue, savedRevision: 2 })).status).toBe(409);
      expect((await request('ticket', 'POST', { ...issue, savedRevision: 1 })).status).toBe(400); // Old DO callers get nothing.
      const offCurve = Buffer.alloc(65); offCurve[0] = 4;
      expect((await issueTicket({ ...issue, savedRevision: 1, clientKey: offCurve.toString('base64url') })).status).toBe(400);
      expect(database.prepare('SELECT * FROM rdp_tickets').all()).toHaveLength(0);
      const issued = await issueTicket({ ...issue, savedRevision: 1 });
      expect(issued.headers.get('Cache-Control')).toBe('no-store');
      const wire = await issued.text();
      for (const value of Object.values(login)) expect(wire).not.toContain(value);
      const ticket = JSON.parse(wire) as RdpConnectGrant;
      expect(ticket).not.toHaveProperty('login');
      const context = { origin, profile: saved.id, revision: 1, transport: 'relay' as const, ticket: ticket.ticket };
      const owner = await recipient;
      expect(owner.privateKey.extractable).toBe(false);
      expect(await openTestRdpEnvelope(ticket.loginEnvelope, owner, context)).toEqual(login);
      await expect(openTestRdpEnvelope(ticket.loginEnvelope, await testRdpConnectKey(), context)).rejects.toThrow();
      for (const changed of [{ origin: 'https://other.example' }, { profile: crypto.randomUUID() },
        { revision: 2 }, { transport: 'device' as const }, { ticket: 'f'.repeat(64) }]) {
        await expect(openTestRdpEnvelope(ticket.loginEnvelope, owner, { ...context, ...changed })).rejects.toThrow();
      }
      const changed = Buffer.from(ticket.loginEnvelope.ciphertext, 'base64url');
      changed[0] ^= 1;
      await expect(openTestRdpEnvelope({ ...ticket.loginEnvelope, ciphertext: changed.toString('base64url') }, owner, context)).rejects.toThrow();
      expect(JSON.stringify(await get('claim', 'POST', { ticket: ticket.ticket, binding: bind }))).not.toContain(login.username);
      expect(await get(path + '/login-identity', 'POST', { revision: 1 })).toEqual({ username: login.username, domain: login.domain, revision: 1 });
      expect((await request(path + '/login-identity', 'POST', { revision: 1 }, 2)).status).toBe(404);
      expect(await get(path, 'PUT', { ...endpoint, name: 'Renamed', revision: 1 })).toMatchObject({ hasLogin: true });
      expect((await request(path + '/login-identity', 'POST', { revision: 1 })).status).toBe(409);
      expect((await request(path, 'PUT', { ...endpoint, host: '8.8.8.8', revision: 2 })).status).toBe(400);
      expect((await issueTicket({ ...issue, savedRevision: 3 })).status).toBe(409);
      await request(path, 'DELETE');
      expect(database.prepare('SELECT * FROM rdp_profile_options').all()).toHaveLength(0);
      expect(database.prepare('SELECT * FROM rdp_card_metadata').all()).toHaveLength(0);
    } finally { database.close(); }
  });

  it('does not issue a stale grant when the device is edited during sealing', async () => {
    const { request, database, issueTicket } = fixture();
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let entered!: () => void;
    let resume!: () => void;
    const sealing = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      entered();
      await pending;
      return original(...args);
    });
    try {
      const { id } = await (await request('profiles', 'POST', target)).json() as { id: string };
      const issue = issueTicket({ profile: id, binding: bind, savedRevision: 1 });
      try {
        await Promise.race([sealing, issue.then(() => { throw new Error('expected sealing before issuance'); })]);
        expect((await request(`profiles/${id}`, 'PUT', { ...target, name: 'Updated', revision: 1 })).status).toBe(200);
      } finally { resume(); }
      const response = await issue;
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code: 'profile_changed' });
      expect(database.prepare('SELECT * FROM rdp_tickets').all()).toHaveLength(0);
    } finally { encrypt.mockRestore(); database.close(); }
  });

  it('records first-frame time only for the live owned lease, independently of edit times', async () => {
    const { request, database, issueTicket } = fixture();
    try {
      const { id } = await (await request('profiles', 'POST', target)).json() as { id: string };
      const path = `profiles/${id}`;
      const card = async () => (await (await request('profiles', 'GET')).json() as { profiles: { revision: number; username: string; created_at: number; updated_at: number; last_connected_at: number | null }[] }).profiles[0];
      const initial = await card();
      expect(initial).toMatchObject({ username: target.login.username, revision: 1, created_at: expect.any(Number), last_connected_at: null });
      const { ticket } = await (await issueTicket({ profile: id, binding: bind, savedRevision: 1 })).json() as RdpConnectGrant;
      const { id: lease } = await (await request('claim', 'POST', { ticket, binding: bind })).json() as { id: string };
      expect((await request('desktop-ready', 'POST', { lease }, 2)).ok).toBe(false);
      expect(await card()).toEqual(initial);
      expect((await request('desktop-ready', 'POST', { lease })).ok).toBe(true);
      const connected = await card();
      expect(connected).toEqual({ ...initial, last_connected_at: expect.any(Number) });
      await request(path, 'PUT', { ...endpoint, name: 'Renamed', revision: 1 });
      expect((await card()).last_connected_at).toBe(connected.last_connected_at);
      expect((await request('desktop-ready', 'POST', { lease })).ok).toBe(true);
      await request(path, 'PUT', { ...target, host: '8.8.8.8', revision: 2 });
      expect((await request('desktop-ready', 'POST', { lease })).ok).toBe(false);
      expect((await card()).last_connected_at).toBeNull();
    } finally { database.close(); }
  });

  it('backfills only an encrypted display username for an older device and does not invent dates', async () => {
    const { request, database } = fixture();
    try {
      await request('profiles', 'POST', target);
      database.exec('DELETE FROM rdp_card_metadata');
      const list = () => request('profiles', 'GET').then(r => r.json());
      expect(await list()).toMatchObject({ profiles: [{ username: target.login.username, created_at: null, updated_at: null, last_connected_at: null }] });
      const field = database.prepare('SELECT username_enc FROM rdp_card_metadata').get()?.username_enc;
      expect(field).toBeTruthy();
      expect(field).not.toBe(target.login.username);
      database.exec("UPDATE rdp_profile_options SET login='not readable'"); // A normal card read no longer decrypts the password blob.
      expect(await list()).toMatchObject({ profiles: [{ username: target.login.username }] });
      expect(await (await request('profiles', 'GET', undefined, 2)).json()).toEqual({ profiles: [] });
    } finally { database.close(); }
  });

  it('never returns the Access credentials in list responses and clears old-host credentials', async () => {
    const { request, database } = fixture();
    try {
      const input = { ...target, route: 'tunnel', host: 'rdp.example.com', accessId: 'mock-id', accessSecret: 'mock-secret' };
      const saved = await (await request('profiles', 'POST', input)).json() as { id: string; revision: number; hasAccessToken: boolean };
      expect(saved.hasAccessToken).toBe(true);
      expect(JSON.stringify(saved)).not.toContain(input.accessSecret);
      const edited = await (await request(`profiles/${saved.id}`, 'PUT', {
        ...target, route: 'tunnel', host: 'replacement.example.com', revision: saved.revision,
      })).json() as { hasAccessToken: boolean };
      expect(edited.hasAccessToken).toBe(false);
    } finally { database.close(); }
  });
});
