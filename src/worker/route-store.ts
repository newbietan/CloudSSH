import { isHostKeyFingerprint } from '../known-hosts-schema';
import { parseRdpDirectHost } from '../rdp-schema';
import { type RouteBox, routeDecode, routeEncode } from '../route-auth';
import {
  deviceChallenge,
  type LoginProof,
  type RouteTarget,
  type RouteTicket,
} from '../route-protocol';
import { isRestrictedTcpPort } from '../tcp-port-policy';
import type { SSHConnectionConfig } from '../types';
import { buildRoutePacket } from './route-auth';
import { openRouteLogin } from './route-login';

const encoder = new TextEncoder();
const curve = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const algorithm = { name: 'ECDSA', hash: 'SHA-256' } as const;
const denied = (status = 403) => Response.json({ error: 'route_unavailable' }, { status });
const nonce = () => routeEncode(crypto.getRandomValues(new Uint8Array(32)));
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{43}$/.test(value);

type Endpoint = Omit<RouteTarget, 'purpose' | 'nonce' | 'expires'>;
type Saved = Omit<Endpoint, 'site'> & { keyType: string | null; locationHint: string | null };
type Attempt = Pick<RouteTicket, 'authority' | 'payload'> & {
  id: number;
  expires: number;
  grant_id: string;
};
interface PendingLogin {
  recipient: string;
  binding: string;
  agentToken: string;
  sessionId: string;
}
interface RouteRequest {
  site: string;
  owner: string;
  userId: number;
  serverId: number;
  ingress?: { ip: string; colo?: string };
  input: {
    action: 'dial' | 'measure' | 'measurePair' | 'network' | 'authenticate' | 'agent' | 'release';
    nonce?: string;
    ticketId?: string;
    device?: string;
    attestation?: string;
    proof?: LoginProof;
    agentToken?: string;
  };
}

/** A signing identity per account, never shared across deployments or sent to the client. */
export class RouteStore {
  private signer?: Promise<{ key: CryptoKey; authority: string }>;
  private pathKey?: Promise<CryptoKey>;

  constructor(
    private sql: SqlStorage,
    private config: (serverId: number, userId: number) => Promise<SSHConnectionConfig | null>
  ) {}

  // A dedicated key, not a credential, the SSH signing key or an IP hash.
  // Only this random key persists. No addresses, colos or observations in SQLite.
  private async loadPathKey() {
    const name = 'ssh_route_path_key_v1';
    this.sql.exec('INSERT OR IGNORE INTO system_config (key,value) VALUES (?,?)', name, nonce());
    const { value } = this.sql
      .exec<{ value: string }>('SELECT value FROM system_config WHERE key=?', name)
      .toArray()[0];
    return crypto.subtle.importKey(
      'raw',
      routeDecode(value, 32),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
  }

  private async networkHeaders(context: RouteRequest) {
    const { site, userId, owner, ingress } = context;
    if (!ingress || !/^[a-fA-F0-9:.]{2,45}$/.test(ingress.ip)) return;
    try {
      this.pathKey ??= this.loadPathKey();
      const colo =
        typeof ingress.colo === 'string' && /^[A-Z]{3}$/.test(ingress.colo) ? ingress.colo : '';
      const stamp = await crypto.subtle.sign(
        'HMAC',
        await this.pathKey,
        encoder.encode(JSON.stringify([site, userId, owner, ingress.ip, colo]))
      );
      return { 'X-CloudSSH-Network': routeEncode(new Uint8Array(stamp)) };
    } catch {
      // Advisory only. Never turn a telemetry failure into a broken SSH login.
      this.pathKey = undefined;
    }
  }

  private async loadSigner() {
    const name = 'ssh_route_signer_v1';
    const read = () =>
      this.sql
        .exec<{ value: string }>('SELECT value FROM system_config WHERE key=?', name)
        .toArray()[0];
    let record = read();
    if (!record) {
      const pair = (await crypto.subtle.generateKey(curve, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;
      const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
      this.sql.exec(
        'INSERT OR IGNORE INTO system_config (key,value) VALUES (?,?)',
        name,
        JSON.stringify(jwk)
      );
      record = read();
    }
    const jwk = JSON.parse(record.value) as JsonWebKey;
    const key = await crypto.subtle.importKey('jwk', jwk, curve, false, ['sign']);
    const authority = routeEncode(
      new Uint8Array([4, ...routeDecode(jwk.x!, 32), ...routeDecode(jwk.y!, 32)])
    );
    return { key, authority };
  }

  private saved(user: number, id: number): Saved | null {
    const row = this.sql
      .exec<Saved>(
        `SELECT s.id AS serverId,s.host,s.port,s.username,
      COALESCE(c.kind,s.auth_method) AS authMethod,k.fingerprint,k.key_type AS keyType,
      COALESCE(s.region,s.inferred_hint) AS locationHint
      FROM servers s JOIN known_hosts k ON k.user_id=s.user_id AND k.host=s.host AND k.port=s.port
      LEFT JOIN credentials c ON c.id=s.credential_id AND c.user_id=s.user_id
      WHERE s.user_id=? AND s.id=? AND s.jump_server_id IS NULL AND COALESCE(s.transport_type,'direct')='direct'
      AND COALESCE(s.cf_ssh_ca_team,'')='' AND (s.credential_id IS NULL OR c.id IS NOT NULL)`,
        user,
        id
      )
      .toArray()[0];
    if (
      !row ||
      !isHostKeyFingerprint(row.fingerprint) ||
      !parseRdpDirectHost(row.host) ||
      !Number.isInteger(row.port) ||
      row.port < 1 ||
      row.port > 65535 ||
      isRestrictedTcpPort(row.port) ||
      !['password', 'publickey', 'none'].includes(row.authMethod)
    )
      return null;
    return row;
  }

  // Reuse the v1 foreign-key cascade for endpoint generations, not user consent.
  // Credential and pin replacements invalidate even requests awaiting WebCrypto.
  private generation(user: number, id: number, site: string, identity: string) {
    const scope = `v2:${site}`;
    this.sql.exec(
      `INSERT OR IGNORE INTO ssh_route_grants (id,user_id,server_id,identity,device,measured)
       VALUES(?,?,?,?,?,0)`,
      nonce(),
      user,
      id,
      identity,
      scope
    );
    return this.sql
      .exec<{ id: string }>(
        'SELECT id FROM ssh_route_grants WHERE user_id=? AND server_id=? AND identity=? AND device=?',
        user,
        id,
        identity,
        scope
      )
      .toArray()[0]?.id;
  }

  private async connection(saved: Saved, userId: number) {
    const config = await this.config(saved.serverId, userId);
    if (
      !config ||
      config.serverId !== saved.serverId ||
      config.username !== saved.username ||
      config.host !== saved.host ||
      config.port !== saved.port ||
      config.authMethod !== saved.authMethod ||
      config.expectedFingerprint !== saved.fingerprint ||
      config.transportType !== 'direct' ||
      config.jumpHosts?.length
    )
      throw Error('Route changed');
    return config;
  }

  private connected(userId: number, serverId: number) {
    this.sql.exec(
      'UPDATE servers SET last_connected_at=? WHERE id=? AND user_id=?',
      Date.now(),
      serverId,
      userId
    );
  }

  // Only a same-origin authenticated upgrade via the Worker may enter this method.
  async login(request: Request): Promise<Response> {
    try {
      const site = request.headers.get('x-route-site')!;
      const owner = request.headers.get('x-route-owner')!;
      const userId = Number(request.headers.get('x-route-user'));
      const serverId = Number(request.headers.get('x-route-server'));
      const token = request.headers.get('x-route-login');
      if (!owner || !validId(token) || request.headers.get('Upgrade') !== 'websocket')
        return denied();
      const saved = this.saved(userId, serverId);
      if (!saved || saved.authMethod !== 'password') return denied();
      const [pending] = this.sql
        .exec<Attempt>(
          `DELETE FROM ssh_route_attempts WHERE user_id=? AND server_id=? AND owner=? AND identity=?
         AND signature=? AND purpose='login' AND expires>? RETURNING payload,grant_id,expires`,
          userId,
          serverId,
          owner,
          identityOf(site, saved),
          token,
          Date.now()
        )
        .toArray();
      if (!pending) return denied();
      const { binding, recipient, agentToken, sessionId }: PendingLogin = JSON.parse(
        pending.payload
      );
      const config = await this.connection(saved, userId);
      if (
        pending.expires <= Date.now() ||
        !this.sql
          .exec(
            `SELECT 1 FROM ssh_route_sessions WHERE id=? AND grant_id=? AND session_id=''`,
            agentToken,
            pending.grant_id
          )
          .toArray().length
      )
        return denied();
      return openRouteLogin(config, recipient, binding, () => {
        // Release, account changes or even a rotation back to the old value cancel this login.
        const changed = this.sql
          .exec(
            `UPDATE ssh_route_sessions SET session_id=?,expires=?
           WHERE id=? AND grant_id=? AND owner=? AND user_id=? AND expires>? AND session_id='' RETURNING id`,
            sessionId,
            Date.now() + 86400000,
            agentToken,
            pending.grant_id,
            owner,
            userId,
            Date.now()
          )
          .toArray();
        if (!changed.length) return false;
        this.connected(userId, serverId);
        return true;
      });
    } catch {
      return denied();
    }
  }

  async handle(request: Request): Promise<Response> {
    try {
      const context: RouteRequest = await request.json();
      const { site, userId, serverId, owner, input } = context;
      const { action } = input;
      if (!site.startsWith('https://') || new URL(site).origin !== site || !owner) return denied();
      if (action === 'release') {
        if (!validId(input.agentToken)) return denied();
        this.sql.exec(
          `DELETE FROM ssh_route_sessions WHERE owner=? AND user_id=? AND id=?
          AND grant_id IN (SELECT id FROM ssh_route_grants WHERE user_id=? AND server_id=?)`,
          owner,
          userId,
          input.agentToken,
          userId,
          serverId
        );
        return Response.json({ released: true });
      }
      if (action === 'agent') {
        if (!validId(input.agentToken)) return denied();
        const session = this.sql
          .exec<{ server_id: number; session_id: string; identity: string }>(
            `SELECT g.server_id,g.identity,a.session_id
          FROM ssh_route_sessions a JOIN ssh_route_grants g ON g.id=a.grant_id AND g.user_id=a.user_id
          WHERE a.id=? AND a.owner=? AND g.user_id=? AND a.session_id!='' AND a.expires>?`,
            input.agentToken,
            owner,
            userId,
            Date.now()
          )
          .toArray()[0];
        if (!session) return denied();
        const saved = this.saved(userId, session.server_id);
        if (!saved || identityOf(site, saved) !== session.identity) return denied();
        return Response.json({ serverId: session.server_id, sessionId: session.session_id });
      }
      // Finish asynchronous work before looking up the current target / consuming a ticket.
      const headers = context.ingress ? await this.networkHeaders(context) : undefined;
      const saved = this.saved(userId, serverId);
      if (!saved) return denied(409);
      if (action === 'network') {
        // No measurement budget, tickets, DNS, TCP or login state touched.
        return new Response(null, { status: 204, headers });
      }
      const identity = identityOf(site, saved);
      const now = Date.now();
      if (action === 'dial' || action === 'measure') {
        if (!validId(input.nonce)) return denied();
        if (action === 'dial' && !validDevice(input.device)) return denied();
        const grant = this.generation(userId, serverId, site, identity);
        if (!grant) return denied();
        // Reserve before yielding to WebCrypto. Concurrent issuers cannot overrun the
        // account limit, and a connection change during signing removes the reservation.
        this.sql.exec('DELETE FROM ssh_route_attempts WHERE expires<=?', now);
        if (this.sql.exec('SELECT 1 FROM ssh_route_attempts LIMIT 1 OFFSET 255').toArray().length) {
          return denied(429);
        }
        if (action === 'measure') {
          // Serialized in the account shard, so tabs cannot multiply the measurement budget.
          const globalRow = this.sql
            .exec<{ measured: number }>(
              'SELECT measured FROM ssh_route_grants WHERE user_id=? AND measured>? ORDER BY measured DESC LIMIT 1 OFFSET 9',
              userId,
              now - 60_000
            )
            .toArray()[0];
          const serverRow = this.sql
            .exec<{ measured: number }>(
              'SELECT measured FROM ssh_route_grants WHERE user_id=? AND server_id=? AND measured>? ORDER BY measured DESC LIMIT 1',
              userId,
              serverId,
              now - 55_000
            )
            .toArray()[0];
          if (globalRow || serverRow) {
            const until = Math.max(
              globalRow ? globalRow.measured + 60_000 : 0,
              serverRow ? serverRow.measured + 55_000 : 0
            );
            const retryAfter = Math.max(1, Math.min(60, Math.ceil((until - now) / 1000)));
            return new Response(null, {
              status: 429,
              headers: { 'Retry-After': String(retryAfter) },
            });
          }
          this.sql.exec('UPDATE ssh_route_grants SET measured=? WHERE id=?', now, grant);
        }
        const expires = now + 45_000;
        const target: RouteTarget = {
          ...endpoint(site, saved),
          purpose: action,
          expires,
          nonce: input.nonce,
        };
        const payload = routeEncode(encoder.encode(JSON.stringify(target)));
        const [{ id }] = this.sql
          .exec<{ id: number }>(
            `INSERT INTO ssh_route_attempts
          (user_id,server_id,grant_id,identity,owner,purpose,expires,payload)
          VALUES(?,?,?,?,?,?,?,?) RETURNING id`,
            userId,
            serverId,
            grant,
            identity,
            action === 'dial' ? JSON.stringify([owner, input.device]) : owner,
            action,
            expires,
            payload
          )
          .toArray();
        this.signer ??= this.loadSigner().catch((error) => {
          this.signer = undefined;
          throw error;
        });
        const { key, authority } = await this.signer;
        const signature = routeEncode(
          new Uint8Array(
            await crypto.subtle.sign(
              algorithm,
              key,
              encoder.encode(`cloudssh-smart-route-v2.${payload}`)
            )
          )
        );
        const issued = this.sql
          .exec(
            `UPDATE ssh_route_attempts SET signature=?, authority=?
          WHERE id=? AND expires>? RETURNING id`,
            signature,
            authority,
            id,
            Date.now()
          )
          .toArray();
        if (!issued.length) return denied();
        return Response.json(
          { ticket: { payload, signature, authority }, keyType: saved.keyType },
          { headers }
        );
      }
      if (typeof input.ticketId !== 'string') return denied();
      const paired = action === 'measurePair';
      if (!paired && (action !== 'authenticate' || !validDevice(input.device))) return denied();
      // Keep a short, unredeemable slot for the one-use login upgrade while checking the proof.
      const consume = paired
        ? 'DELETE FROM ssh_route_attempts'
        : 'UPDATE ssh_route_attempts SET signature=NULL';
      const [entry] = this.sql
        .exec<Attempt>(
          `${consume} WHERE signature=? AND user_id=? AND server_id=? AND owner=? AND identity=?
         AND purpose=? AND expires>? RETURNING id,authority,payload,expires,grant_id`,
          input.ticketId,
          userId,
          serverId,
          paired ? owner : JSON.stringify([owner, input.device]),
          identity,
          paired ? 'measure' : 'dial',
          now
        )
        .toArray();
      if (!entry) return denied();
      const ticket = {
        signature: input.ticketId,
        authority: entry.authority,
        payload: entry.payload,
      };
      if (action === 'measurePair') {
        return Response.json(
          {
            host: saved.host,
            port: saved.port,
            locationHint: saved.locationHint,
          },
          { headers }
        );
      }
      const proof = input.proof;
      if (!proof || !(await verifiedDevice(input, ticket, proof))) return denied();
      const grant = entry.grant_id;
      const sessionId = crypto.randomUUID();
      const agentToken = nonce();
      let result: { loginToken: string } | { box: RouteBox };
      const password = saved.authMethod === 'password';
      if (password) {
        // The recipient only gets fresh transport keys AFTER Worker userauth and rekey.
        if (Object.keys(proof).length !== 1 || !validDevice(proof.recipient)) return denied();
        await crypto.subtle.importKey(
          'raw',
          routeDecode(proof.recipient, 65),
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          []
        );
        const loginToken = nonce();
        const pending: PendingLogin = {
          binding: ticket.signature,
          recipient: proof.recipient,
          sessionId,
          agentToken,
        };
        const changed = this.sql
          .exec(
            `UPDATE ssh_route_attempts SET owner=?,purpose='login',signature=?,payload=?,expires=?
           WHERE id=? AND expires>? RETURNING id`,
            owner,
            loginToken,
            JSON.stringify(pending),
            Date.now() + 30000,
            entry.id,
            Date.now()
          )
          .toArray();
        if (!changed.length) return denied();
        result = { loginToken };
      } else {
        if (!('hash' in proof)) return denied();
        const config = await this.connection(saved, userId);
        const box = await buildRoutePacket(config, proof, ticket.signature);
        const changed = this.sql
          .exec(
            'DELETE FROM ssh_route_attempts WHERE id=? AND expires>? RETURNING id',
            entry.id,
            Date.now()
          )
          .toArray();
        if (!changed.length) return denied();
        result = { box };
      }
      this.sql.exec('DELETE FROM ssh_route_sessions WHERE expires<=?', Date.now());
      // Keep issuance order: pending logins expire in 4 minutes, active sessions in 24 hours.
      this.sql.exec(
        `DELETE FROM ssh_route_sessions WHERE id IN (SELECT id FROM ssh_route_sessions
        WHERE user_id=? ORDER BY rowid DESC LIMIT -1 OFFSET 127)`,
        userId
      );
      this.sql.exec(
        'INSERT INTO ssh_route_sessions VALUES(?,?,?,?,?,?)',
        agentToken,
        userId,
        grant,
        owner,
        password ? '' : sessionId,
        Date.now() + (password ? 240000 : 86400000)
      );
      if (!password) this.connected(userId, serverId);
      return Response.json({ ...result, agentToken, sessionId });
    } catch {
      return denied();
    }
  }
}

function endpoint(
  site: string,
  { serverId, host, port, username, authMethod, fingerprint }: Saved
): Endpoint {
  return { site, serverId, host, port, username, authMethod, fingerprint };
}
function identityOf(site: string, saved: Saved) {
  return JSON.stringify(endpoint(site, saved));
}

function validDevice(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const point = routeDecode(value, 65);
  return point.length === 65 && point[0] === 4;
}

async function verifiedDevice(
  input: RouteRequest['input'],
  ticket: RouteTicket,
  proof: LoginProof
) {
  const device = routeDecode(input.device!, 65);
  if (device.length !== 65 || device[0] !== 4) return false;
  const key = await crypto.subtle.importKey('raw', device, curve, false, ['verify']);
  return crypto.subtle.verify(
    algorithm,
    key,
    routeDecode(input.attestation!, 64),
    deviceChallenge(ticket, proof)
  );
}
