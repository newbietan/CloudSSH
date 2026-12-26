import {
  CREDENTIAL_PASSWORD_MAX_LENGTH,
  CREDENTIAL_PRIVATE_KEY_MAX_BYTES,
} from '../credential-schema';
import { isHostKeyFingerprint } from '../known-hosts-schema';
import { type RouteBox, type RouteProof, routeDecode, sealRoutePacket } from '../route-auth';
import { SSHAuth } from '../ssh/auth';
import { fingerprintHostKey, parsePresentedHostKey, verifySSHSignature } from '../ssh/host-key';
import type { SSHConnectionConfig } from '../types';

function validKeyText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= CREDENTIAL_PRIVATE_KEY_MAX_BYTES &&
    !!value.trim() &&
    new TextEncoder().encode(value).length <= CREDENTIAL_PRIVATE_KEY_MAX_BYTES
  );
}

function serverSigAlgs(names: string[]): string[] {
  if (!Array.isArray(names) || names.length > 128) {
    throw new Error('Invalid server-sig-algs');
  }
  // SSH name-list entries are printable non-comma ASCII; unknown extensions are harmless.
  for (const name of names) {
    if (typeof name !== 'string' || !/^[\x21-\x2b\x2d-\x7e]{1,64}$/.test(name)) {
      throw new Error('Invalid server-sig-algs name');
    }
  }
  return names.slice();
}

/** The caller authenticates the engine and binds this proof to a single-use dial ticket. */
export async function buildRoutePacket(
  config: SSHConnectionConfig,
  proof: RouteProof,
  binding: string
): Promise<RouteBox> {
  const { expectedFingerprint, username, authMethod, password, privateKey, certificate } = config;
  if (!isHostKeyFingerprint(expectedFingerprint)) {
    throw new Error('Missing SSH host pin');
  }
  if (
    typeof username !== 'string' ||
    !username ||
    username.length > 4096 ||
    username.includes('\0')
  ) {
    throw new Error('Invalid SSH username');
  }
  if (
    !proof ||
    typeof proof !== 'object' ||
    Array.isArray(proof) ||
    Object.keys(proof).length !== 5
  ) {
    throw new Error('Invalid route proof');
  }
  const { recipient } = proof;
  const algorithms = serverSigAlgs(proof.algorithms);
  const hostKey = routeDecode(proof.hostKey, 64 * 1024);
  const signature = routeDecode(proof.signature, 16 * 1024);
  // Both supported initial KEX methods (Curve25519 and ECDH NIST P-256) use SHA-256.
  const hash = routeDecode(proof.hash, 32);
  if (hash.length !== 32) {
    throw new Error('Invalid SSH exchange hash');
  }
  const { publicKeyBlob } = await parsePresentedHostKey(hostKey);
  if (
    (await fingerprintHostKey(publicKeyBlob)) !== expectedFingerprint ||
    !(await verifySSHSignature(publicKeyBlob, signature, hash, false))
  ) {
    throw new Error('SSH host proof rejected');
  }

  let packet: Uint8Array;
  switch (authMethod) {
    case 'publickey':
      if (!validKeyText(privateKey) || (certificate !== undefined && !validKeyText(certificate))) {
        throw new Error('Invalid SSH key credential');
      }
      packet = await SSHAuth.buildPublicKeyAuthRequest(
        username,
        privateKey,
        hash,
        algorithms,
        false,
        certificate
      );
      break;
    case 'password':
    case undefined:
      if (typeof password !== 'string' || password.length > CREDENTIAL_PASSWORD_MAX_LENGTH) {
        throw new Error('Invalid SSH password');
      }
      packet = SSHAuth.buildPasswordAuthRequest(username, password);
      break;
    case 'none':
      packet = SSHAuth.buildNoneAuthRequest(username);
      break;
    default:
      throw new Error('Invalid SSH auth method');
  }
  try {
    return await sealRoutePacket(packet, recipient, binding);
  } finally {
    packet.fill(0);
  }
}
