import type { MobileGrant } from './mobile-authority';
import { decodeMobileBase64, mobileHash } from './mobile-auth-proof';
import { sealMobileEnvelope } from './mobile-envelope';

export interface MobileSSHRow {
  id: number; user_id: number; name: string; host: string; port: number; username: string;
  auth_method: string; credential: string; credential_id?: number | null; credential_version?: number | null;
  transport_type: string | null; jump_server_id: number | null;
  cf_ssh_ca_team: string | null; tags: string; os: string | null; fingerprint: string | null;
}

export function mobileSSHAvailability(row: MobileSSHRow): 'ready' | 'host_unverified' | 'unsupported' {
  if (row.jump_server_id != null || row.cf_ssh_ca_team || (row.transport_type && row.transport_type !== 'direct') ||
      !['none', 'password'].includes(row.auth_method) || (row.auth_method === 'password' && !row.credential)) return 'unsupported';
  const fingerprint = row.fingerprint ?? '';
  return /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint) &&
    decodeMobileBase64(fingerprint.slice(7).replace(/\+/g, '-').replace(/\//g, '_'), 32) ? 'ready' : 'host_unverified';
}

export function mobileSSHSnapshot(row: MobileSSHRow): string {
  return JSON.stringify([row.id, row.user_id, row.host, row.port, row.username, row.auth_method,
    row.credential, row.credential_id ?? null, row.credential_version ?? null,
    row.transport_type, row.jump_server_id, row.cf_ssh_ca_team, row.fingerprint]);
}

export function mobileSSHRevision(row: MobileSSHRow): Promise<string> {
  return mobileHash(mobileSSHSnapshot(row));
}

/** Seals inside the owning UserDBDO; the routing Worker never receives plaintext credentials. */
export function sealMobileSSH(origin: string, grant: MobileGrant, row: MobileSSHRow, password: string | null) {
  return sealMobileEnvelope(grant.recipientKey, grant.nonce, [
    'cloudssh-mobile-ssh-v1', origin, grant.accountId, grant.deviceId, String(grant.serverId),
    grant.revision, grant.nonce, String(grant.expiresAtMS),
  ], { host: row.host, port: row.port, username: row.username, authMethod: row.auth_method,
    expectedFingerprint: row.fingerprint, ...(password !== null ? { password } : {}) });
}
