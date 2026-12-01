import { describe, expect, it } from 'vitest';
import { type MobileSignedRequest, mobileHash, verifyMobilePairClaim, verifyMobileSignedRequest } from '../../src/worker/mobile-auth-proof';

// Verification vectors also used by CloudSSH-Mobile/Checks/MobileAuthChecks.swift.
const origin = 'https://[::ffff:c000:201]:8443';
const publicKey = 'BLVv3lrrDN7xWX7UJiJ5BgMAErZ6icQhG6PCztFgtRT_1ViKkuuPPc_ZFOj7Z_G2CIlPv44vWnepDVzNibeTixM';
const code = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const claim = 'OrbRy-7qUBpAYMjUBvFTqp-Cr9aWgIojJZe-jMVMDB4HE_CMf7MX8KXOcN9qGnzpeXCJwVcWeyuFHaCgbEhkWA';
const now = 1_800_000_000_000;
const signed: MobileSignedRequest = {
  method: 'GET', target: '/api/mobile/v1/servers?after=42', deviceId: 'UFFSU1RVVldYWVpbXF1eXw',
  issuedAtMS: now, nonce: 'ICEiIyQlJicoKSorLC0uLw', bodyHash: '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU',
  signature: '_mA0tHJo_o-JkCEf6yQMXCbLbH40b8reyBgntD92BeoAz1jeZWVGeq39YHwFd5LI3kuFrN9C7_cUvZ5ddpgRsA',
};

describe('mobile pairing proofs', () => {
  it('binds the claim to origin, QR, device key and name', async () => {
    const digest = await mobileHash(code);
    expect(await verifyMobilePairClaim(origin, digest, publicKey, 'iPhone', claim)).toBe(true);
    expect(await verifyMobilePairClaim(origin, digest, publicKey, 'iPad', claim)).toBe(false);
    expect(await verifyMobilePairClaim(origin, code, publicKey, 'iPhone', claim)).toBe(false);
    expect(await verifyMobilePairClaim('https://elsewhere.example', digest, publicKey, 'iPhone', claim)).toBe(false);
  });

  it('verifies the signed request only in a short time window', async () => {
    for (const offset of [-15_000, 0, 44_999]) expect(await verifyMobileSignedRequest(origin, signed, publicKey, now + offset)).toBe(true);
    for (const offset of [-15_001, 45_000]) expect(await verifyMobileSignedRequest(origin, signed, publicKey, now + offset)).toBe(false);
  });

  it.each<Partial<MobileSignedRequest>>([
    { method: 'PUT' }, { target: '/api/mobile/v1/servers?after=43' }, { bodyHash: code }, { issuedAtMS: now + 1 },
    { signature: signed.signature + '=' }, { deviceId: signed.nonce }, { nonce: signed.deviceId },
  ])('rejects tampering with any field %j', async (change) => {
    expect(await verifyMobileSignedRequest(origin, { ...signed, ...change }, publicKey, now)).toBe(false);
    expect(await verifyMobileSignedRequest('https://other.example', signed, publicKey, now)).toBe(false);
  });
});
