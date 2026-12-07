import type { Env } from '../types';
import { isSshIdentityAllowed } from './auth';
import {
  MOBILE_REPLAY_TTL_MS, type MobileSignedRequest, isMobileRequestTime, mobileHash, newMobileSecret,
  verifyMobilePairClaim, verifyMobileSignedRequest,
} from './mobile-auth-proof';

const INVITE_TTL = 3 * 60_000;
const GRANT_TTL = 45_000;
const OWNER_DEVICES = 24;
const OWNER_INVITES = 4;
const REQUESTS_PER_WINDOW = 180;

export interface MobileActor { userId: number; routeKey: string; accountId: string }
export interface MobileEnvironment { origin: string; mode: string; boundRoute?: string; bindingRevision?: string }
const pairingScope = (input: MobileEnvironment) => input.bindingRevision ? `${input.mode}:${input.bindingRevision}` : input.mode;
export interface MobilePrincipal extends MobileActor { deviceId: string }
export interface MobileGrantTarget { serverId: number; revision: string; recipientKey: string }
export interface MobileGrant extends MobilePrincipal, MobileGrantTarget { nonce: string; expiresAtMS: number }
export type MobileAuthorityCall = MobileEnvironment & (
  | { action: 'issue' | 'devices'; actor: MobileActor }
  | { action: 'inspect' | 'cancel' | 'revoke'; id: string; actor: MobileActor }
  | { action: 'approve'; id: string; actor: MobileActor; confirmation: string }
  | { action: 'claim'; code: string; name: string; publicKey: string; proof: string }
  | { action: 'authenticate'; signed: MobileSignedRequest }
  | { action: 'current'; principal: MobilePrincipal }
  | { action: 'grant'; principal: MobilePrincipal; target: MobileGrantTarget }
  | { action: 'redeem'; principal: MobilePrincipal; nonce: string }
);

type Invite = { id: string; user_id: number; route_key: string; account_id: string; expires: number;
  public_key: string | null; name: string | null; confirmation: string | null; attempts: number; approved: number | null };
type Device = { id: string; user_id: number; route_key: string; account_id: string; public_key: string };

const OWNER = 'origin=? AND user_id=? AND route_key=? AND account_id=?';
const MATCH_INVITE = `id=? AND ${OWNER} AND mode=? AND expires>?`;

export function mobileJSON(payload: unknown, status = 200): Response {
  return Response.json(payload, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
export function mobileError(code: string, status: number): Response { return mobileJSON({ code }, status); }
const closed = () => mobileError('pairing_closed', 410);
const denied = () => mobileError('device_unbound', 401);

/** Deployment-local registry; only the Worker invokes it. No cloud credentials or reusable bearer tokens. */
export class MobileAuthDO {
  private readonly sql: SqlStorage;
  constructor(private readonly context: DurableObjectState, private readonly env: Env) {
    this.sql = context.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mobile_pair_invites (
      id TEXT PRIMARY KEY, code_hash TEXT UNIQUE, origin TEXT NOT NULL, mode TEXT NOT NULL, user_id INTEGER NOT NULL,
      route_key TEXT NOT NULL, account_id TEXT NOT NULL, expires INTEGER NOT NULL, public_key TEXT, name TEXT,
      confirmation TEXT, attempts INTEGER NOT NULL DEFAULT 0, approved INTEGER
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mobile_bound_devices (
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, mode TEXT NOT NULL, user_id INTEGER NOT NULL, route_key TEXT NOT NULL,
      account_id TEXT NOT NULL, public_key TEXT NOT NULL, name TEXT NOT NULL, bound_at INTEGER NOT NULL, used_at INTEGER
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS mobile_bound_owner ON mobile_bound_devices(origin, account_id)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mobile_seen_requests (
      device TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(device, nonce)
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS mobile_seen_expires ON mobile_seen_requests(expires)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mobile_ssh_grants (
      device TEXT PRIMARY KEY, nonce TEXT NOT NULL, expires INTEGER NOT NULL, target TEXT NOT NULL
    )`);
    // Browser-login demo records are never promoted to full-access device bindings.
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/authority') return mobileError('not_found', 404);
    try {
      const input = await request.json<MobileAuthorityCall>();
      if ('actor' in input && !this.routeAllowed(input, input.actor.routeKey)) return denied();
      switch (input.action) {
        case 'issue': return await this.issue(input);
        case 'devices': return this.devices(input);
        case 'inspect': return this.inspect(input);
        case 'approve': return this.approve(input);
        case 'cancel': return this.cancel(input);
        case 'revoke': return this.revoke(input);
        case 'claim': return await this.claim(input);
        case 'authenticate': return await this.authenticate(input);
        case 'current': return this.current(input) ? mobileJSON({}) : denied();
        case 'grant': return this.grant(input);
        case 'redeem': return this.redeem(input);
        default: return mobileError('not_found', 404);
      }
    } catch {
      return mobileError('mobile_unavailable', 503);
    }
  }

  private one<T>(query: string, ...bindings: SqlStorageValue[]): T | undefined {
    return this.sql.exec(query, ...bindings).toArray()[0] as T | undefined;
  }
  private owner(input: MobileEnvironment & { actor: MobileActor }) {
    return [input.origin, input.actor.userId, input.actor.routeKey, input.actor.accountId] as const;
  }
  private routeAllowed({ mode, boundRoute }: MobileEnvironment, route: string): boolean {
    if (boundRoute && route !== boundRoute) return false;
    return mode === 'github' ? /^[1-9]\d*$/.test(route) && isSshIdentityAllowed(this.env, route)
      : mode.startsWith('password:') && route === '-1';
  }

  private async issue(input: MobileEnvironment & { actor: MobileActor }) {
    const id = newMobileSecret(16);
    const code = newMobileSecret();
    const codeHash = await mobileHash(code);
    const now = Date.now();
    return this.context.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM mobile_pair_invites WHERE expires<=?', now);
      if ((this.one<{ n: number }>('SELECT count(*) AS n FROM mobile_pair_invites')?.n ?? 0) >= 1024 ||
          (this.one<{ n: number }>(`SELECT count(*) AS n FROM mobile_pair_invites WHERE ${OWNER} AND approved IS NULL`,
            ...this.owner(input))?.n ?? 0) >= OWNER_INVITES || !this.hasRoom(input)) return mobileError('pairing_limit', 429);
      const expiresAtMS = now + INVITE_TTL;
      this.sql.exec(`INSERT INTO mobile_pair_invites(id, code_hash, origin, user_id, route_key, account_id, mode, expires)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)`, id, codeHash, ...this.owner(input), pairingScope(input), expiresAtMS);
      return mobileJSON({ id, code, expiresAtMS }, 201);
    });
  }

  private hasRoom(input: MobileEnvironment & { actor: MobileActor }): boolean {
    return (this.one<{ n: number }>(`SELECT count(*) AS n FROM mobile_bound_devices WHERE ${OWNER}`,
      ...this.owner(input))?.n ?? 0) < OWNER_DEVICES;
  }

  private async claim(input: Extract<MobileAuthorityCall, { action: 'claim' }>) {
    const hash = await mobileHash(input.code);
    const load = () => this.one<Invite>(`SELECT * FROM mobile_pair_invites WHERE code_hash=? AND origin=?
      AND mode=? AND expires>? AND approved IS NULL`, hash, input.origin, pairingScope(input), Date.now());
    const pending = load();
    if (!pending || !this.routeAllowed(input, pending.route_key)) return closed();
    if (!await verifyMobilePairClaim(input.origin, hash, input.publicKey, input.name, input.proof)) {
      return mobileError('invalid_proof', 403);
    }
    return this.context.storage.transactionSync(() => {
      const invite = load();
      if (!invite) return closed();
      if (invite.public_key) {
        // Allow recovery of a lost claim response from the same signer only.
        if (invite.public_key !== input.publicKey || invite.name !== input.name) return closed();
        return mobileJSON({ id: invite.id, confirmation: invite.confirmation, expiresAtMS: invite.expires });
      }
      const digits = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
      const confirmation = String(digits).padStart(6, '0');
      this.sql.exec('UPDATE mobile_pair_invites SET public_key=?, name=?, confirmation=? WHERE id=?',
        input.publicKey, input.name, confirmation, invite.id);
      return mobileJSON({ id: invite.id, confirmation, expiresAtMS: invite.expires });
    });
  }

  private inspect(input: MobileEnvironment & { id: string; actor: MobileActor }) {
    const invite = this.one<Invite>(`SELECT * FROM mobile_pair_invites WHERE ${MATCH_INVITE}`,
      input.id, ...this.owner(input), pairingScope(input), Date.now());
    if (!invite) return closed();
    return mobileJSON({ state: invite.approved ? 'approved' : invite.public_key ? 'scanned' : 'waiting',
      name: invite.name, expiresAtMS: invite.expires });
  }

  private approve(input: Extract<MobileAuthorityCall, { action: 'approve' }>) {
    return this.context.storage.transactionSync(() => {
      const time = Date.now();
      const invite = this.one<Invite>(`SELECT * FROM mobile_pair_invites WHERE ${MATCH_INVITE}`,
        input.id, ...this.owner(input), pairingScope(input), time);
      if (!invite || !invite.public_key || !invite.name || invite.approved !== null || invite.attempts >= 8) return closed();
      if (input.confirmation !== invite.confirmation) {
        this.sql.exec('UPDATE mobile_pair_invites SET attempts=attempts+1 WHERE id=?', invite.id);
        return mobileError('wrong_confirmation', 403);
      }
      if (!this.hasRoom(input)) return mobileError('pairing_limit', 429);
      this.sql.exec(`INSERT INTO mobile_bound_devices(id, origin, user_id, route_key, account_id, mode, public_key, name, bound_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`, invite.id, ...this.owner(input), input.mode, invite.public_key, invite.name, time);
      this.sql.exec('UPDATE mobile_pair_invites SET approved=?, code_hash=NULL, confirmation=NULL WHERE id=?', time, invite.id);
      return mobileJSON({});
    });
  }

  private cancel(input: MobileEnvironment & { id: string; actor: MobileActor }) {
    const canceled = this.one(`DELETE FROM mobile_pair_invites WHERE ${MATCH_INVITE} AND approved IS NULL RETURNING id`,
      input.id, ...this.owner(input), pairingScope(input), Date.now());
    return canceled ? mobileJSON({}) : closed();
  }

  private devices(input: MobileEnvironment & { actor: MobileActor }) {
    const devices = this.sql.exec(`SELECT id, name, bound_at AS boundAtMS, used_at AS lastSeenAtMS, (mode=?) AS current
      FROM mobile_bound_devices WHERE ${OWNER} ORDER BY bound_at DESC LIMIT ${OWNER_DEVICES}`,
      input.mode, ...this.owner(input)).toArray().map((row) => ({ ...row, current: row.current === 1 }));
    return mobileJSON({ devices });
  }

  private revoke(input: MobileEnvironment & { id: string; actor: MobileActor }) {
    return this.context.storage.transactionSync(() => {
      const found = this.one(`DELETE FROM mobile_bound_devices WHERE id=? AND ${OWNER} RETURNING id`, input.id, ...this.owner(input));
      if (!found) return mobileError('not_found', 404);
      this.purge(input.id);
      return mobileJSON({});
    });
  }

  private purge(id: string) {
    this.sql.exec('DELETE FROM mobile_pair_invites WHERE id=?', id);
    this.sql.exec('DELETE FROM mobile_seen_requests WHERE device=?', id);
    this.sql.exec('DELETE FROM mobile_ssh_grants WHERE device=?', id);
  }

  private registered(input: MobileEnvironment, id: string) {
    const row = this.one<Device>('SELECT * FROM mobile_bound_devices WHERE id=? AND origin=? AND mode=?', id, input.origin, input.mode);
    return row && this.routeAllowed(input, row.route_key) ? row : undefined;
  }

  private current(input: MobileEnvironment & { principal: MobilePrincipal }) {
    const row = this.registered(input, input.principal.deviceId);
    return row && row.user_id === input.principal.userId && row.route_key === input.principal.routeKey && row.account_id === input.principal.accountId;
  }

  private async authenticate(input: Extract<MobileAuthorityCall, { action: 'authenticate' }>) {
    const { signed } = input;
    const id = signed.deviceId;
    const status = signed.method === 'GET' && signed.target === '/api/mobile/v1/pair/status';
    const remove = signed.method === 'DELETE' && signed.target === '/api/mobile/v1/device';
    const pending = () => (status || remove) ? this.one<Invite>(`SELECT * FROM mobile_pair_invites
      WHERE id=? AND origin=? AND mode=? AND expires>? AND approved IS NULL`, id, input.origin, pairingScope(input), Date.now()) : undefined;
    const first = this.registered(input, id) ?? pending();
    if (!first?.public_key || !this.routeAllowed(input, first.route_key)) return denied();
    if (!await verifyMobileSignedRequest(input.origin, signed, first.public_key)) return mobileError('invalid_proof', 403);
    return this.context.storage.transactionSync(() => {
      const now = Date.now();
      const bound = this.registered(input, id);
      const latest = bound ?? pending();
      if (!latest || latest.public_key !== first.public_key || !this.routeAllowed(input, latest.route_key)) return denied();
      if (!isMobileRequestTime(signed.issuedAtMS, now)) return mobileError('invalid_proof', 403);
      this.sql.exec('DELETE FROM mobile_seen_requests WHERE expires<=?', now);
      if ((this.one<{ n: number }>('SELECT count(*) AS n FROM mobile_seen_requests WHERE device=?', id)?.n ?? 0) >= REQUESTS_PER_WINDOW) {
        return mobileError('device_rate_limit', 429);
      }
      if (!this.one(`INSERT INTO mobile_seen_requests(device, nonce, expires) VALUES(?, ?, ?)
        ON CONFLICT DO NOTHING RETURNING nonce`, id, signed.nonce, now + MOBILE_REPLAY_TTL_MS)) return mobileError('device_replay', 409);
      if (remove) {
        this.sql.exec('DELETE FROM mobile_bound_devices WHERE id=?', id);
        this.purge(id);
        return mobileJSON({});
      }
      if (status) return mobileJSON({ state: bound ? 'approved' : 'pending', ...(bound ? { accountId: bound.account_id } : {}) });
      if (!bound) return denied();
      this.sql.exec('UPDATE mobile_bound_devices SET used_at=? WHERE id=? AND (used_at IS NULL OR used_at<?)', now, id, now - 60_000);
      const principal: MobilePrincipal = { deviceId: id, userId: bound.user_id, routeKey: bound.route_key, accountId: bound.account_id };
      return mobileJSON(principal);
    });
  }

  private grant(input: Extract<MobileAuthorityCall, { action: 'grant' }>) {
    if (!this.current(input)) return denied();
    const nonce = newMobileSecret();
    const expiresAtMS = Date.now() + GRANT_TTL;
    this.sql.exec('DELETE FROM mobile_ssh_grants WHERE expires<=?', Date.now());
    this.sql.exec(`INSERT INTO mobile_ssh_grants(device, nonce, expires, target) VALUES(?, ?, ?, ?)
      ON CONFLICT(device) DO UPDATE SET nonce=excluded.nonce, expires=excluded.expires, target=excluded.target`,
      input.principal.deviceId, nonce, expiresAtMS, JSON.stringify({ ...input.target, bindingRevision: input.bindingRevision }));
    return mobileJSON({ deviceId: input.principal.deviceId, nonce, expiresAtMS });
  }

  private redeem(input: Extract<MobileAuthorityCall, { action: 'redeem' }>) {
    if (!this.current(input)) return denied();
    const row = this.one<{ expires: number; target: string }>(`DELETE FROM mobile_ssh_grants
      WHERE device=? AND nonce=? AND expires>? RETURNING expires, target`, input.principal.deviceId, input.nonce, Date.now());
    if (!row) return mobileError('invalid_grant', 403);
    const { bindingRevision, ...target } = JSON.parse(row.target) as MobileGrantTarget & { bindingRevision?: string };
    if (bindingRevision !== input.bindingRevision) return mobileError('invalid_grant', 403);
    const grant: MobileGrant = { ...target, ...input.principal, nonce: input.nonce, expiresAtMS: row.expires };
    return mobileJSON(grant);
  }
}
