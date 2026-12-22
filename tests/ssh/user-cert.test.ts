import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SSHAuth } from '../../src/ssh/auth';
import {
  extractPrivateKeyAndCertificate,
  parseOpenSshUserCertificate,
  SSH_CERT_TYPE_HOST,
  SSH_CERT_TYPE_USER,
} from '../../src/ssh/user-cert';
import { concat, encodeString, readUint32 } from '../../src/ssh/utils';
import {
  certificateKeys,
  createSigningKey,
  createUserCertificate,
} from './host-certificate-fixture';

const ED25519_PRIVATE_KEY = readFileSync(join(__dirname, 'fixtures', 'id_ed25519'), 'utf8').trim();

async function createEd25519PemAndCert(principal: string) {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const pkcs8Der = new Uint8Array(
    (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer
  );
  const privPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8Der))}\n-----END PRIVATE KEY-----`;
  const ca = await createSigningKey('ssh-ed25519');
  const hostSigningKey = {
    algorithm: 'ssh-ed25519',
    blob: concat(encodeString('ssh-ed25519'), encodeString(rawPub)),
    sign: async (data: Uint8Array) =>
      concat(
        encodeString('ssh-ed25519'),
        encodeString(new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, data)))
      ),
  };
  const { blob: certBlob } = await createUserCertificate(
    { principals: encodeString(principal) },
    { host: hostSigningKey, ca }
  );
  return { privPem, certBlob };
}

function parseAuthHeader(packet: Uint8Array) {
  let offset = 1;
  const readStr = () => {
    const len = readUint32(packet, offset);
    offset += 4;
    const raw = packet.subarray(offset, offset + len);
    offset += len;
    return { value: new TextDecoder().decode(raw), raw };
  };
  const username = readStr().value;
  const service = readStr().value;
  const method = readStr().value;
  const hasSig = packet[offset++];
  const algo = readStr().value;
  const pubKeyBlob = readStr().raw;
  const sigBlob = readStr().raw;
  return { type: packet[0], username, service, method, hasSig, algo, pubKeyBlob, sigBlob, end: offset };
}

describe('user-cert', () => {
  it('extracts optional appended certificate line from private key text', () => {
    expect(extractPrivateKeyAndCertificate(ED25519_PRIVATE_KEY)).toEqual({
      privateKey: ED25519_PRIVATE_KEY,
      certificate: undefined,
    });
    const certLine = 'ssh-ed25519-cert-v01@openssh.com AAAAHHNzaC1lZDI1NTE5-fake-cert user@example.com';
    expect(extractPrivateKeyAndCertificate(`${ED25519_PRIVATE_KEY}\n${certLine}`)).toEqual({
      privateKey: ED25519_PRIVATE_KEY,
      certificate: certLine,
    });
  });

  describe('parseOpenSshUserCertificate', () => {
    it('parses binary and single-line user certificates and validates principals/keys', async () => {
      const { host, ca } = await certificateKeys();
      const { blob } = await createUserCertificate(
        {
          keyId: 'alice@company.com',
          principals: concat(encodeString('alice'), encodeString('root')),
          validAfter: 1600000000n,
          validBefore: 1800000000n,
        },
        { host, ca }
      );

      const parsed = parseOpenSshUserCertificate(blob, 1700000000000);
      expect(parsed).toMatchObject({
        type: SSH_CERT_TYPE_USER,
        keyId: 'alice@company.com',
        principals: ['alice', 'root'],
        validAfter: 1600000000n,
        validBefore: 1800000000n,
        underlyingKeyType: 'ssh-ed25519',
        certType: 'ssh-ed25519-cert-v01@openssh.com',
      });
      expect(parsed.publicKeyBlob).toEqual(host.blob);
      expect(parsed.caPublicKeyBlob).toEqual(ca.blob);

      const line = `ssh-ed25519-cert-v01@openssh.com ${btoa(String.fromCharCode(...blob))} auto-minted`;
      const fromLine = parseOpenSshUserCertificate(line, 1700000000000);
      expect(fromLine.rawBlob).toEqual(blob);
    });

    it('rejects host certs, expired/not-yet-valid certs, and truncated blobs', async () => {
      const { host, ca } = await certificateKeys();
      const hostCert = await createUserCertificate({ type: SSH_CERT_TYPE_HOST }, { host, ca });
      expect(() => parseOpenSshUserCertificate(hostCert.blob)).toThrow('检测到 SSH 主机证书');

      const expired = await createUserCertificate({ validAfter: 100n, validBefore: 200n }, { host, ca });
      expect(() => parseOpenSshUserCertificate(expired.blob, 300 * 1000)).toThrow('SSH 证书已过期');

      const future = await createUserCertificate({ validAfter: 500n, validBefore: 600n }, { host, ca });
      expect(() => parseOpenSshUserCertificate(future.blob, 400 * 1000)).toThrow('SSH 证书尚未生效');

      expect(() => parseOpenSshUserCertificate(new Uint8Array([0, 0, 0, 5]))).toThrow();
    });
  });

  describe('SSHAuth.buildPublicKeyAuthRequest with certificate', () => {
    it('rejects mismatched private key and certificate', async () => {
      const { host, ca } = await certificateKeys();
      const { blob } = await createUserCertificate({}, { host, ca });
      const { privPem } = await createEd25519PemAndCert('other');

      await expect(
        SSHAuth.buildPublicKeyAuthRequest('testuser', privPem, new Uint8Array(32).fill(0xaa), undefined, false, blob)
      ).rejects.toThrow('私钥与证书不匹配');
    });

    it('packs matching certificate, allows username != principal, and supports combined text', async () => {
      const { privPem, certBlob } = await createEd25519PemAndCert('alice');
      const sessionID = new Uint8Array(32).fill(0x55);

      const authPacket = await SSHAuth.buildPublicKeyAuthRequest(
        'alice', privPem, sessionID, undefined, false, certBlob
      );
      const parsed = parseAuthHeader(authPacket);
      expect(parsed).toMatchObject({
        type: 50,
        username: 'alice',
        service: 'ssh-connection',
        method: 'publickey',
        hasSig: 1,
        algo: 'ssh-ed25519-cert-v01@openssh.com',
        end: authPacket.length,
      });
      expect(parsed.pubKeyBlob).toEqual(certBlob);
      expect(parsed.sigBlob.length).toBeGreaterThan(0);

      // sshd AuthorizedPrincipals may accept Unix username != cert principal; client must not pre-reject
      const otherUserPacket = await SSHAuth.buildPublicKeyAuthRequest(
        'root', privPem, sessionID, undefined, false, certBlob
      );
      expect(otherUserPacket[0]).toBe(50);

      // Combined private key + appended certificate line
      const certLine = `ssh-ed25519-cert-v01@openssh.com ${btoa(String.fromCharCode(...certBlob))} auto-cert`;
      const combinedPacket = await SSHAuth.buildPublicKeyAuthRequest('alice', `${privPem}\n${certLine}`, sessionID);
      expect(parseAuthHeader(combinedPacket).algo).toBe('ssh-ed25519-cert-v01@openssh.com');
    });
  });
});
