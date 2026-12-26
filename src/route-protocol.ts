import type { RouteProof } from './route-auth';

/** Signed by the account shard. The endpoint is never supplied by a browser request. */
export interface RouteTicket {
  authority: string;
  payload: string;
  signature: string;
}

export interface RouteTarget {
  site: string;
  serverId: number;
  host: string;
  port: number;
  username: string;
  fingerprint: string;
  authMethod: 'password' | 'publickey' | 'none';
  purpose: 'enroll' | 'dial' | 'measure';
  nonce: string;
  expires: number;
}

export function deviceChallenge(ticket: RouteTicket, proof?: RouteProof): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      'cloudssh-route-device-v1',
      ticket.authority,
      ticket.signature,
      ...(proof
        ? [proof.recipient, proof.hash, proof.hostKey, proof.signature, proof.algorithms]
        : []),
    ])
  );
}

export interface RouteSample {
  tcpMs: number;
  bannerMs: number;
  relayMs?: number;
}
export interface RouteIdentity {
  agentToken: string;
  sessionId: string;
  routeKey: string;
}
