import { describe, expect, it } from 'vitest';
import {
  base64UrlEncodeUnsigned,
  SSHAESCTRCipher,
  SSHAESGCMCipher,
  SSHHMAC,
} from '../../src/ssh/crypto';

const ENCODER = new TextEncoder();
const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const AES_128_KEY = randomBytes(16);
const AES_256_KEY = randomBytes(32);

describe('SSH Crypto — SSHAESGCMCipher', () => {
  async function makePair(key: Uint8Array, iv = randomBytes(12)) {
    const enc = new SSHAESGCMCipher(key, iv);
    const dec = new SSHAESGCMCipher(new Uint8Array(key), iv);
    await enc.init();
    await dec.init();
    return { enc, dec };
  }

  it('rejects encrypt/decrypt before init()', async () => {
    const cipher = new SSHAESGCMCipher(AES_256_KEY, randomBytes(12));
    await expect(cipher.encrypt(ENCODER.encode('hi'))).rejects.toThrow(/not initialized/);
    await expect(cipher.decrypt(randomBytes(16))).rejects.toThrow(/not initialized/);
  });

  it('roundtrips AES-256/128-GCM, empty plaintext, and multi-message synchronized IV streams', async () => {
    for (const key of [AES_256_KEY, AES_128_KEY]) {
      const { enc, dec } = await makePair(key);
      for (const plain of [new Uint8Array(0), ENCODER.encode('hello'), ENCODER.encode('second')]) {
        const ct = await enc.encrypt(plain);
        expect(ct.length).toBe(plain.length + 16);
        expect(await dec.decrypt(ct)).toEqual(plain);
      }
    }
  });

  it('enforces AAD matching and rejects tampered ciphertext or auth tag', async () => {
    const { enc, dec } = await makePair(AES_256_KEY);
    const plain = ENCODER.encode('packet payload');
    const aad = ENCODER.encode('length-field');

    const ct = await enc.encrypt(plain, undefined, aad);
    expect(await dec.decrypt(ct, undefined, aad)).toEqual(plain);

    const ctWrongAad = await enc.encrypt(plain, undefined, aad);
    expect(await dec.decrypt(ctWrongAad, undefined, ENCODER.encode('wrong'))).toBeNull();

    const ctNoAad = await enc.encrypt(plain);
    expect(await dec.decrypt(ctNoAad, undefined, aad)).toBeNull();

    const ctTampered = await enc.encrypt(plain);
    ctTampered[0] ^= 0xff;
    expect(await dec.decrypt(ctTampered)).toBeNull();

    const tagTampered = await enc.encrypt(plain);
    tagTampered[tagTampered.length - 1] ^= 0x01;
    expect(await dec.decrypt(tagTampered)).toBeNull();
  });

  it('auto-increments IV (including 0xFF byte carry) and defensively copies constructor IV', async () => {
    const carryIv = new Uint8Array(12);
    carryIv[11] = 0xff;
    const { enc, dec } = await makePair(AES_256_KEY, carryIv);
    const plain = ENCODER.encode('same input');
    const c1 = await enc.encrypt(plain);
    const c2 = await enc.encrypt(plain);
    expect(c1).not.toEqual(c2);
    expect(await dec.decrypt(c1)).toEqual(plain);
    expect(await dec.decrypt(c2)).toEqual(plain);

    const iv = randomBytes(12);
    const ivCopy = new Uint8Array(iv);
    const isolated = new SSHAESGCMCipher(AES_256_KEY, iv);
    await isolated.init();
    iv[0] ^= 0xff;
    const reference = new SSHAESGCMCipher(AES_256_KEY, ivCopy);
    await reference.init();
    expect(await isolated.encrypt(plain)).toEqual(await reference.encrypt(plain));
  });
});

describe('SSH Crypto — SSHAESCTRCipher', () => {
  async function makePair(key: Uint8Array, iv = randomBytes(16)) {
    const enc = new SSHAESCTRCipher(key, iv);
    const dec = new SSHAESCTRCipher(new Uint8Array(key), iv);
    await enc.init();
    await dec.init();
    return { enc, dec };
  }

  it('validates 16-byte IV and rejects uninitialized operations', async () => {
    for (const badLen of [0, 12, 15, 17]) {
      expect(() => new SSHAESCTRCipher(AES_256_KEY, randomBytes(badLen))).toThrow(/16-byte IV/);
    }
    const cipher = new SSHAESCTRCipher(AES_256_KEY, randomBytes(16));
    await expect(cipher.encrypt(ENCODER.encode('x'))).rejects.toThrow(/not initialized/);
    await expect(cipher.decrypt(randomBytes(16))).rejects.toThrow(/not initialized/);
  });

  it('roundtrips AES-256/128-CTR, empty plaintext, multi-message stream, and 0xFF..FF wraparound', async () => {
    for (const key of [AES_256_KEY, AES_128_KEY]) {
      const { enc, dec } = await makePair(key);
      for (const plain of [new Uint8Array(0), ENCODER.encode('one'), ENCODER.encode('two')]) {
        const ct = await enc.encrypt(plain);
        expect(ct.length).toBe(plain.length);
        expect(await dec.decrypt(ct)).toEqual(plain);
      }
    }

    const wrapIv = new Uint8Array(16).fill(0xff);
    const { enc, dec } = await makePair(AES_256_KEY, wrapIv);
    const block1 = randomBytes(16);
    const block2 = randomBytes(16);
    const c1 = await enc.encrypt(block1);
    const c2 = await enc.encrypt(block2);
    expect(await dec.decrypt(c1)).toEqual(block1);
    expect(await dec.decrypt(c2)).toEqual(block2);
  });

  it('advances counter on commit=true, preserves counter on commit=false (peek), and copies IV', async () => {
    const iv = randomBytes(16);
    const ivCopy = new Uint8Array(iv);
    const { enc, dec } = await makePair(AES_256_KEY, iv);
    iv[0] ^= 0xff;

    const plain = ENCODER.encode('peek-test-payload');
    const peekEnc1 = await enc.encrypt(plain, undefined, undefined, false);
    const peekEnc2 = await enc.encrypt(plain, undefined, undefined, false);
    expect(peekEnc1).toEqual(peekEnc2);

    const ref = new SSHAESCTRCipher(AES_256_KEY, ivCopy);
    await ref.init();
    expect(peekEnc1).toEqual(await ref.encrypt(plain));

    const c1 = await enc.encrypt(plain);
    const c2 = await enc.encrypt(plain);
    expect(c1).not.toEqual(c2);

    const peekDec1 = await dec.decrypt(c1, undefined, undefined, false);
    const peekDec2 = await dec.decrypt(c1, undefined, undefined, false);
    expect(peekDec1).toEqual(plain);
    expect(peekDec2).toEqual(plain);
    expect(await dec.decrypt(c1)).toEqual(plain);
    expect(await dec.decrypt(c2)).toEqual(plain);
  });
});

describe('SSH Crypto — SSHHMAC & base64UrlEncodeUnsigned', () => {
  it('validates algorithm, init guard, lengths, and sign/verify integrity', async () => {
    expect(() => new SSHHMAC('hmac-md5', randomBytes(16))).toThrow(/Unsupported MAC.*hmac-md5/);
    expect(() => new SSHHMAC('', randomBytes(16))).toThrow(/Unsupported MAC/);

    const uninit = new SSHHMAC('hmac-sha2-256', randomBytes(32));
    await expect(uninit.sign(randomBytes(10), 1)).rejects.toThrow(/not initialized/);
    await expect(uninit.verify(randomBytes(10), 1, randomBytes(32))).rejects.toThrow(
      /not initialized/
    );

    for (const [alg, len] of [
      ['hmac-sha1', 20],
      ['hmac-sha2-256', 32],
      ['hmac-sha2-512', 64],
    ] as const) {
      const mac = new SSHHMAC(alg, randomBytes(len));
      expect(mac.length).toBe(len);
      await mac.init();
      const packet = randomBytes(256);
      const tag = await mac.sign(packet, 42);
      expect(tag.length).toBe(len);
      expect(await mac.verify(packet, 42, tag)).toBe(true);
      expect(await mac.verify(packet, 43, tag)).toBe(false);

      const badPacket = new Uint8Array(packet);
      badPacket[0] ^= 0xff;
      expect(await mac.verify(badPacket, 42, tag)).toBe(false);

      const badTag = new Uint8Array(tag);
      badTag[0] ^= 0xff;
      expect(await mac.verify(packet, 42, badTag)).toBe(false);

      const other = new SSHHMAC(alg, randomBytes(len));
      await other.init();
      expect(await other.verify(packet, 42, tag)).toBe(false);
    }
  });

  it('base64UrlEncodeUnsigned strips leading zeros and emits URL-safe base64', () => {
    expect(base64UrlEncodeUnsigned(new Uint8Array([0x00, 0x00, 0x01, 0x02]))).toBe('AQI');
    const encoded = base64UrlEncodeUnsigned(new Uint8Array([0xfb, 0xff, 0xfe]));
    expect(encoded).not.toMatch(/[+/=]/);
  });
});
