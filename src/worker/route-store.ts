import { isHostKeyFingerprint } from '../known-hosts-schema';
import { parseRdpDirectHost } from '../rdp-schema';
import { routeDecode, routeEncode, type RouteProof } from '../route-auth';
import { deviceChallenge, type RouteTarget, type RouteTicket } from '../route-protocol';
import { isRestrictedTcpPort } from '../tcp-port-policy';
import type { SSHConnectionConfig } from '../types';
import { buildRoutePacket } from './route-auth';

const encoder = new TextEncoder();
const curve = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const algorithm = { name: 'ECDSA', hash: 'SHA-256' } as const;
const denied = (status = 403) => Response.json({ error: 'route_unavailable' }, { status });
const nonce = () => routeEncode(crypto.getRandomValues(new Uint8Array(32)));
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{43}$/.test(value);

type Endpoint = Omit<RouteTarget, 'purpose' | 'nonce' | 'expires'>;
type Saved = Omit<Endpoint, 'site'> & { keyType: string | null; locationHint: string | null };
type Attempt = Pick<RouteTicket, 'authority' | 'payload'> & { id: number; expires: number };
interface RouteRequest {
  site: string;
  owner: string;
  userId: number;
  serverId: number;
  input: {
    action:
      | 'enroll'
      | 'activate'
      | 'dial'
      | 'measure'
      | 'measurePair'
      | 'authenticate'
      | 'revoke'
      | 'agent'
      | 'release';
    nonce?: string;
    grant?: string;
    ticketId?: string;
    device?: string;
    attestation?: string;
    proof?: RouteProof;
    passwordProof?: string;
    agentToken?: string;
  };
}

/** A signing identity per account, never shared across deployments or sent to the client. */
export class RouteStore {
  private signer?: Promise<{ key: CryptoKey; authority: string }>;

  constructor(
    private sql: SqlStorage,
    private config: (serverId: number, userId: number) => Promise<SSHConnectionConfig | null>
  ) {}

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

  private grant(id: string | undefined, user: number, server: number, identity: string) {
    if (!validId(id)) return null;
    return this.sql
      .exec<{ device: string }>(
        `SELECT device FROM ssh_route_grants
      WHERE id=? AND user_id=? AND server_id=? AND identity=?`,
        id,
        user,
        server,
        identity
      )
      .toArray()[0];
  }

  async handle(request: Request): Promise<Response> {
    try {
      const { site, userId, serverId, owner, input }: RouteRequest = await request.json();
      const { action, grant = '' } = input;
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
          WHERE a.id=? AND a.owner=? AND g.user_id=? AND a.expires>?`,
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
      if (action === 'revoke' && validId(grant)) {
        this.sql.exec(
          'DELETE FROM ssh_route_grants WHERE user_id=? AND server_id=? AND id=?',
          userId,
          serverId,
          grant
        );
        return Response.json({ revoked: true });
      }
      const saved = this.saved(userId, serverId);
      if (!saved) return denied(409);
      const identity = identityOf(site, saved);
      const enrollment = action === 'enroll' || action === 'activate';
      const approved = enrollment ? null : this.grant(grant, userId, serverId, identity);
      if (enrollment ? grant !== '' : !approved) return denied();
      const now = Date.now();
      if (action === 'enroll' || action === 'dial' || action === 'measure') {
        if (action !== 'enroll' && !validId(input.nonce)) return denied();
        // Reserve before yielding to WebCrypto. Concurrent issuers cannot overrun the
        // account limit, and a connection change during signing removes the reservation.
        this.sql.exec('DELETE FROM ssh_route_attempts WHERE expires<=?', now);
        if (this.sql.exec('SELECT 1 FROM ssh_route_attempts LIMIT 1 OFFSET 255').toArray().length) {
          return denied(429);
        }
        if (action === 'measure') {
          // Serialized in the account shard, so tabs cannot multiply the measurement budget.
          if (
            this.sql
              .exec(
                'SELECT 1 FROM ssh_route_grants WHERE user_id=? AND measured>? LIMIT 1 OFFSET 9',
                userId,
                now - 60_000
              )
              .toArray().length ||
            this.sql
              .exec(
                'SELECT 1 FROM ssh_route_grants WHERE user_id=? AND server_id=? AND measured>?',
                userId,
                serverId,
                now - 55_000
              )
              .toArray().length
          )
            return denied(429);
          this.sql.exec('UPDATE ssh_route_grants SET measured=? WHERE id=?', now, grant);
        }
        const expires = now + (action === 'enroll' ? 240_000 : 45_000);
        const target: RouteTarget = {
          ...endpoint(site, saved),
          purpose: action,
          expires,
          nonce: action === 'enroll' ? nonce() : input.nonce!,
        };
        const payload = routeEncode(encoder.encode(JSON.stringify(target)));
        const [{ id }] = this.sql
          .exec<{ id: number }>(
            `INSERT INTO ssh_route_attempts
          (user_id,server_id,grant_id,identity,owner,purpose,expires,payload)
          VALUES(?,?,?,?,?,?,?,?) RETURNING id`,
            userId,
            serverId,
            grant || null,
            identity,
            owner,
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
              encoder.encode(`cloudssh-smart-route-v1.${payload}`)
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
        return Response.json({ ticket: { payload, signature, authority }, keyType: saved.keyType });
      }
      if (typeof input.ticketId !== 'string') return denied();
      let purpose: RouteTarget['purpose'];
      if (action === 'activate') purpose = 'enroll';
      else if (action === 'measurePair') purpose = 'measure';
      else if (action === 'authenticate') purpose = 'dial';
      else return denied();
      // Atomically consume the signature before any proof verification. An enrollment
      // keeps only an unusable row so revocation can still cancel the in-flight check.
      const consume = enrollment
        ? 'UPDATE ssh_route_attempts SET signature=NULL'
        : 'DELETE FROM ssh_route_attempts';
      const [entry] = this.sql
        .exec<Attempt>(
          `${consume}
        WHERE signature=? AND user_id=? AND server_id=? AND owner=? AND identity=?
          AND grant_id IS ? AND purpose=? AND expires>? RETURNING id,authority,payload,expires`,
          input.ticketId,
          userId,
          serverId,
          owner,
          identity,
          grant || null,
          purpose,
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
        return Response.json({
          host: saved.host,
          port: saved.port,
          locationHint: saved.locationHint,
        });
      }
      if (action === 'activate') {
        let live = false;
        try {
          if (!(await verifiedDevice(input, ticket))) return denied();
          // A website session alone must not enroll a recipient for a vault password.
          if (saved.authMethod === 'password') {
            if (!validId(input.passwordProof)) return denied();
            const limit = `route-password:${userId}`;
            const previous = this.sql
              .exec<{ value: string }>('SELECT value FROM system_config WHERE key=?', limit)
              .toArray()[0];
            if (previous && Number(previous.value) > Date.now()) return denied(429);
            this.sql.exec(
              'INSERT OR REPLACE INTO system_config (key,value) VALUES (?,?)',
              limit,
              String(Date.now() + 30_000)
            );
            const config = await this.config(serverId, userId);
            if (!config || config.authMethod !== 'password') return denied();
            const key = await crypto.subtle.importKey(
              'raw',
              encoder.encode(`route-v1:${config.password}`),
              { name: 'HMAC', hash: 'SHA-256' },
              false,
              ['verify']
            );
            if (
              !(await crypto.subtle.verify(
                'HMAC',
                key,
                routeDecode(input.passwordProof, 32),
                encoder.encode(`${input.device}:${ticket.signature}`)
              ))
            )
              return denied();
            this.sql.exec('DELETE FROM system_config WHERE key=?', limit);
          }
        } finally {
          live =
            this.sql
              .exec('DELETE FROM ssh_route_attempts WHERE id=? RETURNING id', entry.id)
              .toArray().length === 1;
        }
        if (!live || entry.expires <= Date.now()) return denied();
        const id = nonce();
        // Re-enrolling must not upgrade old session capabilities to the new grant.
        this.sql.exec(
          'DELETE FROM ssh_route_grants WHERE user_id=? AND server_id=? AND device=?',
          userId,
          serverId,
          input.device!
        );
        if (
          this.sql
            .exec('SELECT 1 FROM ssh_route_grants WHERE user_id=? LIMIT 1 OFFSET 127', userId)
            .toArray().length
        )
          return denied(429);
        this.sql.exec(
          `INSERT INTO ssh_route_grants(id,user_id,server_id,identity,device,measured)
          VALUES(?,?,?,?,?,0)`,
          id,
          userId,
          serverId,
          identity,
          input.device!
        );
        return Response.json({ grant: id });
      }
      if (
        !approved ||
        !input.proof ||
        input.device !== approved.device ||
        !(await verifiedDevice(input, ticket, input.proof))
      )
        return denied();
      const config = await this.config(serverId, userId);
      if (
        !config ||
        config.serverId !== serverId ||
        config.username !== saved.username ||
        config.host !== saved.host ||
        config.port !== saved.port ||
        config.authMethod !== saved.authMethod ||
        config.expectedFingerprint !== saved.fingerprint ||
        config.transportType !== 'direct' ||
        config.jumpHosts?.length
      )
        return denied();
      const box = await buildRoutePacket(config, input.proof, ticket.signature);
      const latest = this.saved(userId, serverId);
      if (
        entry.expires <= Date.now() ||
        !latest ||
        identityOf(site, latest) !== identity ||
        !this.grant(grant, userId, serverId, identity)
      )
        return denied();
      const sessionId = crypto.randomUUID();
      const agentToken = nonce();
      this.sql.exec('DELETE FROM ssh_route_sessions WHERE expires<=?', Date.now());
      this.sql.exec(
        `DELETE FROM ssh_route_sessions WHERE id IN (SELECT id FROM ssh_route_sessions
        WHERE user_id=? ORDER BY expires DESC LIMIT -1 OFFSET 127)`,
        userId
      );
      this.sql.exec(
        'INSERT INTO ssh_route_sessions VALUES(?,?,?,?,?,?)',
        agentToken,
        userId,
        grant,
        owner,
        sessionId,
        Date.now() + 86400000
      );
      this.sql.exec(
        'UPDATE servers SET last_connected_at=? WHERE id=? AND user_id=?',
        Date.now(),
        serverId,
        userId
      );
      return Response.json({ box, agentToken, sessionId });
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

async function verifiedDevice(
  input: RouteRequest['input'],
  ticket: RouteTicket,
  proof?: RouteProof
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
