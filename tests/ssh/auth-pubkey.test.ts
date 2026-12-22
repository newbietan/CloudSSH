import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SSHAuth } from '../../src/ssh/auth';
import { base64UrlEncodeUnsigned } from '../../src/ssh/crypto';
import { concat, encodeString, readUint32 } from '../../src/ssh/utils';

const FIXTURES_DIR = join(__dirname, 'fixtures');
const loadKey = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8').trim();

const RSA_KEY = loadKey('id_rsa_2048');
const ECDSA_256_KEY = loadKey('id_ecdsa_256');
const ECDSA_384_KEY = loadKey('id_ecdsa_384');
const ECDSA_521_KEY = loadKey('id_ecdsa_521');
const ED25519_KEY = loadKey('id_ed25519');
const SESSION_ID = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

function parseUserAuthRequest(packet: Uint8Array, sessionID: Uint8Array) {
  if (packet[0] !== 50) throw new Error(`expected USERAUTH_REQUEST(50), got ${packet[0]}`);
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
  const hasSig = packet[offset++] !== 0;
  const requestAlgo = readStr().value;
  const publicKeyBlob = readStr().raw;
  const requestBody = packet.subarray(0, offset);

  const sigBlob = readStr().raw;
  let so = 0;
  const sigAlgoLen = readUint32(sigBlob, so);
  so += 4;
  const signatureAlgo = new TextDecoder().decode(sigBlob.subarray(so, so + sigAlgoLen));
  so += sigAlgoLen;
  const rawSigLen = readUint32(sigBlob, so);
  so += 4;
  const signatureValue = sigBlob.subarray(so, so + rawSigLen);

  return {
    username,
    service,
    method,
    hasSig,
    requestAlgo,
    publicKeyBlob,
    signatureAlgo,
    signatureValue,
    dataToSign: concat(encodeString(sessionID), requestBody),
  };
}

function publicKeyBlobType(blob: Uint8Array): string {
  return new TextDecoder().decode(blob.subarray(4, 4 + readUint32(blob, 0)));
}

async function importEcdsaAndRawSig(
  parsed: ReturnType<typeof parseUserAuthRequest>,
  keyType: string,
  namedCurve: string,
  coordBytes: number
) {
  let off = 4 + keyType.length;
  off += 4 + readUint32(parsed.publicKeyBlob, off);
  const ptLen = readUint32(parsed.publicKeyBlob, off);
  const rawPoint = parsed.publicKeyBlob.subarray(off + 4, off + 4 + ptLen);
  const pubKey = await crypto.subtle.importKey(
    'raw',
    rawPoint,
    { name: 'ECDSA', namedCurve },
    false,
    ['verify']
  );

  let so = 0;
  const rLen = readUint32(parsed.signatureValue, so);
  let r = parsed.signatureValue.subarray(so + 4, so + 4 + rLen);
  so += 4 + rLen;
  const sLen = readUint32(parsed.signatureValue, so);
  let s = parsed.signatureValue.subarray(so + 4, so + 4 + sLen);
  if (r.length > coordBytes && r[0] === 0) r = r.subarray(1);
  if (s.length > coordBytes && s[0] === 0) s = s.subarray(1);
  const rawSig = new Uint8Array(coordBytes * 2);
  rawSig.set(r, coordBytes - r.length);
  rawSig.set(s, coordBytes * 2 - s.length);
  return { pubKey, rawSig };
}

describe('SSHAuth.buildPublicKeyAuthRequest — RSA', () => {
  it('negotiates RFC 8332 RSA-SHA2 priority and enforces legacy SHA-1 opt-in', async () => {
    const cases: Array<[string[], boolean, string]> = [
      [['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'], false, 'rsa-sha2-512'],
      [['rsa-sha2-256'], false, 'rsa-sha2-256'],
      [[], false, 'rsa-sha2-256'],
      [['ssh-rsa'], true, 'ssh-rsa'],
    ];
    for (const [serverAlgs, allowLegacy, expected] of cases) {
      const parsed = parseUserAuthRequest(
        await SSHAuth.buildPublicKeyAuthRequest('testuser', RSA_KEY, SESSION_ID, serverAlgs, allowLegacy),
        SESSION_ID
      );
      expect(parsed.requestAlgo).toBe(expected);
      expect(parsed.signatureAlgo).toBe(expected);
      expect(publicKeyBlobType(parsed.publicKeyBlob)).toBe('ssh-rsa');
    }

    await expect(
      SSHAuth.buildPublicKeyAuthRequest('testuser', RSA_KEY, SESSION_ID, ['ssh-rsa'], false)
    ).rejects.toThrow(/no_supported_rsa_signature_algorithm/);
  });

  it('produces verifiable RSA-SHA2-256 and RSA-SHA2-512 WebCrypto signatures', async () => {
    for (const [serverAlgs, hash] of [
      [['rsa-sha2-256'], 'SHA-256'],
      [['rsa-sha2-512'], 'SHA-512'],
    ] as [string[], 'SHA-256' | 'SHA-512'][]) {
      const parsed = parseUserAuthRequest(
        await SSHAuth.buildPublicKeyAuthRequest('testuser', RSA_KEY, SESSION_ID, serverAlgs, false),
        SESSION_ID
      );
      let off = 4 + 'ssh-rsa'.length;
      const eLen = readUint32(parsed.publicKeyBlob, off);
      const e = parsed.publicKeyBlob.subarray(off + 4, off + 4 + eLen);
      off += 4 + eLen;
      const nLen = readUint32(parsed.publicKeyBlob, off);
      const n = parsed.publicKeyBlob.subarray(off + 4, off + 4 + nLen);

      const pubKey = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', e: base64UrlEncodeUnsigned(e), n: base64UrlEncodeUnsigned(n), ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash },
        false,
        ['verify']
      );
      expect(
        await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pubKey, parsed.signatureValue, parsed.dataToSign)
      ).toBe(true);
    }
  });
});

describe('SSHAuth.buildPublicKeyAuthRequest — ECDSA & Ed25519', () => {
  const convertWebCryptoSignature = (signature: Uint8Array, coordBytes: number) =>
    (
      SSHAuth as unknown as {
        ecdsaWebCryptoToSSH: (sigBytes: Uint8Array, coordinateBytes: number) => Uint8Array;
      }
    ).ecdsaWebCryptoToSSH(signature, coordBytes);

  it('converts both raw r||s (even starting with 0x30) and DER signatures to SSH format', () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x30;
    raw[32] = 0x80;
    const sshRaw = convertWebCryptoSignature(raw, 32);
    const rLen = readUint32(sshRaw, 0);
    expect(rLen).toBe(32);
    expect(sshRaw[4]).toBe(0x30);
    const sLen = readUint32(sshRaw, 4 + rLen);
    expect(sLen).toBe(33);
    expect(sshRaw.subarray(8 + rLen, 10 + rLen)).toEqual(new Uint8Array([0, 0x80]));

    const der = new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02]);
    expect(convertWebCryptoSignature(der, 32)).toEqual(
      concat(encodeString(new Uint8Array([0x01])), encodeString(new Uint8Array([0x02])))
    );
  });

  it('signs and verifies ECDSA P-256 / P-384 / P-521 with RFC 5656 per-curve hashes', async () => {
    const cases = [
      { key: ECDSA_256_KEY, keyType: 'ecdsa-sha2-nistp256', curve: 'P-256', hash: 'SHA-256', coordBytes: 32 },
      { key: ECDSA_384_KEY, keyType: 'ecdsa-sha2-nistp384', curve: 'P-384', hash: 'SHA-384', coordBytes: 48 },
      { key: ECDSA_521_KEY, keyType: 'ecdsa-sha2-nistp521', curve: 'P-521', hash: 'SHA-512', coordBytes: 66 },
    ] as const;

    for (const c of cases) {
      const parsed = parseUserAuthRequest(
        await SSHAuth.buildPublicKeyAuthRequest('testuser', c.key, SESSION_ID),
        SESSION_ID
      );
      expect(parsed.requestAlgo).toBe(c.keyType);
      expect(parsed.signatureAlgo).toBe(c.keyType);
      expect(publicKeyBlobType(parsed.publicKeyBlob)).toBe(c.keyType);

      const { pubKey, rawSig } = await importEcdsaAndRawSig(parsed, c.keyType, c.curve, c.coordBytes);
      expect(
        await crypto.subtle.verify({ name: 'ECDSA', hash: c.hash }, pubKey, rawSig, parsed.dataToSign)
      ).toBe(true);
      if (c.curve === 'P-384') {
        expect(
          await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, rawSig, parsed.dataToSign)
        ).toBe(false);
      }
    }
  });

  it('signs and verifies Ed25519 end-to-end', async () => {
    const parsed = parseUserAuthRequest(
      await SSHAuth.buildPublicKeyAuthRequest('testuser', ED25519_KEY, SESSION_ID),
      SESSION_ID
    );
    expect(parsed.requestAlgo).toBe('ssh-ed25519');
    expect(parsed.signatureAlgo).toBe('ssh-ed25519');

    const off = 4 + 'ssh-ed25519'.length;
    const pub = parsed.publicKeyBlob.subarray(off + 4, off + 4 + readUint32(parsed.publicKeyBlob, off));
    const pubKey = await crypto.subtle.importKey('raw', pub, 'Ed25519', false, ['verify']);
    expect(await crypto.subtle.verify('Ed25519', pubKey, parsed.signatureValue, parsed.dataToSign)).toBe(
      true
    );
  });
});
