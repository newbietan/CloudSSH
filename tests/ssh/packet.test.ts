import { describe, expect, it } from 'vitest';
import { nextSequenceNumber, SSHPacketBuilder, SSHPacketParser } from '../../src/ssh/packet';
import { readUint32 } from '../../src/ssh/utils';

const identityDecrypt = (data: Uint8Array) => data;
const randomPayload = (len: number) => crypto.getRandomValues(new Uint8Array(len));

async function fakeGcmEncrypt(data: Uint8Array): Promise<Uint8Array> {
  const result = new Uint8Array(data.length + 16);
  result.set(data, 0);
  result.fill(0xaa, data.length);
  return result;
}

async function fakeGcmDecrypt(data: Uint8Array): Promise<Uint8Array> {
  return data.subarray(0, data.length - 16);
}

describe('SSH Packet Builder & Parser', () => {
  it('aligns padding for CTR vs GCM, enforces >= 4 padding bytes, and randomizes padding', async () => {
    for (const blockSize of [8, 16, 32]) {
      for (const pl of [0, 1, blockSize - 5, blockSize, blockSize * 2 - 1]) {
        const ctr = await SSHPacketBuilder.build(randomPayload(pl), blockSize, null, 0);
        expect(ctr.length % blockSize).toBe(0);
        expect(ctr[4]).toBeGreaterThanOrEqual(4);
        expect(readUint32(ctr, 0)).toBe(1 + pl + ctr[4]);

        const gcm = await SSHPacketBuilder.build(randomPayload(pl), blockSize, null, 0, true);
        expect((gcm.length - 4) % blockSize).toBe(0);
        expect(gcm[4]).toBeGreaterThanOrEqual(4);
      }
    }

    const payload = randomPayload(20);
    const p1 = await SSHPacketBuilder.build(payload, 16, null, 0);
    const p2 = await SSHPacketBuilder.build(payload, 16, null, 0);
    expect(p1.subarray(5 + payload.length)).not.toEqual(p2.subarray(5 + payload.length));

    const withWriter = await SSHPacketBuilder.buildWithPayloadWriter(
      payload.length,
      (pkt, off) => pkt.set(payload, off),
      16,
      null,
      0
    );
    expect(withWriter.subarray(5, 5 + payload.length)).toEqual(payload);
    const emptyWriter = await SSHPacketBuilder.buildWithPayloadWriter(0, () => {}, 16, null, 0);
    expect(emptyWriter[4]).toBeGreaterThanOrEqual(4);
    expect(emptyWriter.length % 16).toBe(0);
  });

  it('roundtrips across blockSizes, empty/large payloads, multi-packet streams, and uint32 seqNum', async () => {
    expect(nextSequenceNumber(0)).toBe(1);
    expect(nextSequenceNumber(0xfffffffe)).toBe(0xffffffff);
    expect(nextSequenceNumber(0xffffffff)).toBe(0);

    for (const blockSize of [8, 16, 32]) {
      for (const pl of [0, 1, blockSize - 1, blockSize, blockSize * 3, 1024]) {
        const payload = randomPayload(pl);
        const parser = new SSHPacketParser();
        parser.feed(new Uint8Array(0));
        parser.feed(await SSHPacketBuilder.build(payload, blockSize, null, 0));
        const pkt = await parser.nextPacket(blockSize, identityDecrypt, false, 0);
        expect(pkt?.payload).toEqual(payload);
        expect(parser.getBufferLength()).toBe(0);
        expect(await parser.nextPacket(blockSize, identityDecrypt, false, 0)).toBeNull();
      }
    }

    const parser = new SSHPacketParser();
    const payloads = [randomPayload(10), randomPayload(50), randomPayload(0), randomPayload(200)];
    for (const p of payloads) {
      parser.feed(await SSHPacketBuilder.build(p, 16, null, 0));
    }
    for (let i = 0; i < payloads.length; i++) {
      const pkt = await parser.nextPacket(16, identityDecrypt, false, 0);
      expect(pkt?.payload).toEqual(payloads[i]);
      expect(parser.getSeqNum()).toBe(i + 1);
    }
  });

  it('handles fragmented reads, short-buffer guards, and >32-chunk compaction with leftover bytes', async () => {
    const payload = randomPayload(50);
    const built = await SSHPacketBuilder.build(payload, 16, null, 0);

    // < blockSize must not invoke decrypt
    const shortParser = new SSHPacketParser();
    shortParser.feed(built.subarray(0, 15));
    expect(
      await shortParser.nextPacket(
        16,
        () => {
          throw new Error('should not call decrypt');
        },
        false,
        0
      )
    ).toBeNull();

    // >= blockSize but < full packet returns null, then succeeds once complete
    shortParser.feed(built.subarray(15, 17));
    expect(await shortParser.nextPacket(16, identityDecrypt, false, 0)).toBeNull();
    shortParser.feed(built.subarray(17));
    expect((await shortParser.nextPacket(16, identityDecrypt, false, 0))?.payload).toEqual(payload);

    // >32 1-byte chunks + 5-byte prefix of next packet triggers compactChunks retention path
    const p1 = randomPayload(200);
    const p2 = randomPayload(20);
    const b1 = await SSHPacketBuilder.build(p1, 8, null, 0);
    const b2 = await SSHPacketBuilder.build(p2, 8, null, 0);
    const fragParser = new SSHPacketParser();
    for (let i = 0; i < b1.length; i++) fragParser.feed(b1.subarray(i, i + 1));
    fragParser.feed(b2.subarray(0, 5));

    expect((await fragParser.nextPacket(8, identityDecrypt, false, 0))?.payload).toEqual(p1);
    expect(fragParser.getBufferLength()).toBe(5);
    fragParser.feed(b2.subarray(5));
    expect((await fragParser.nextPacket(8, identityDecrypt, false, 0))?.payload).toEqual(p2);
  });

  it('rejects oversized (>256KB) packet lengths in both CTR and GCM modes', async () => {
    const oversizedCtr = new Uint8Array(16);
    oversizedCtr[1] = 0x10;
    const ctrParser = new SSHPacketParser();
    ctrParser.feed(oversizedCtr);
    await expect(ctrParser.nextPacket(16, identityDecrypt, false, 0)).rejects.toThrow(
      /exceeds maximum/
    );

    const oversizedGcm = new Uint8Array([0x00, 0x10, 0x00, 0x00]);
    const gcmParser = new SSHPacketParser();
    gcmParser.feed(oversizedGcm);
    await expect(gcmParser.nextPacket(16, identityDecrypt, true, 0)).rejects.toThrow(
      /exceeds maximum/
    );
  });

  it('supports GCM encrypt/decrypt roundtrip, tag extraction, partial wait, and decrypt-failure throw', async () => {
    for (const payload of [new Uint8Array(0), randomPayload(30)]) {
      const wire = await SSHPacketBuilder.buildWithPayloadWriter(
        payload.length,
        (pkt, off) => pkt.set(payload, off),
        16,
        fakeGcmEncrypt,
        0,
        true
      );
      const parser = new SSHPacketParser();
      parser.feed(wire.subarray(0, Math.floor(wire.length / 2)));
      expect(await parser.nextPacket(16, fakeGcmDecrypt, true, 0)).toBeNull();
      parser.feed(wire.subarray(Math.floor(wire.length / 2)));
      const pkt = await parser.nextPacket(16, fakeGcmDecrypt, true, 0);
      expect(pkt?.payload).toEqual(payload);
      expect(pkt?.mac).toEqual(new Uint8Array(16).fill(0xaa));
    }

    const wire = await SSHPacketBuilder.build(randomPayload(20), 16, fakeGcmEncrypt, 0, true);
    const parser = new SSHPacketParser();
    parser.feed(wire);
    await expect(parser.nextPacket(16, () => null, true, 0)).rejects.toThrow(
      'decryption/authentication failed'
    );
    expect(parser.getSeqNum()).toBe(0);
  });

  it('enforces CTR encryption, MAC verification, header/full decrypt failures, and clear()', async () => {
    const payload = randomPayload(24);
    const macLen = 32;
    const shiftEnc = async (d: Uint8Array) => d.map((b) => (b + 1) & 0xff);
    const shiftDec = async (d: Uint8Array) => d.map((b) => (b - 1) & 0xff);
    const fakeMac = async () => new Uint8Array(macLen).fill(0xbb);

    const wire = await SSHPacketBuilder.build(payload, 16, shiftEnc, 0, false, fakeMac);

    // Valid MAC & no-verifier modes
    const okParser = new SSHPacketParser();
    okParser.feed(wire);
    const pkt = await okParser.nextPacket(16, shiftDec, false, macLen, () => true);
    expect(pkt?.payload).toEqual(payload);
    expect(pkt?.mac).toEqual(new Uint8Array(macLen).fill(0xbb));

    const noVerifyParser = new SSHPacketParser();
    noVerifyParser.feed(wire);
    expect((await noVerifyParser.nextPacket(16, shiftDec, false, macLen))?.payload).toEqual(payload);

    // Invalid MAC throws
    const badMacParser = new SSHPacketParser();
    badMacParser.feed(wire);
    await expect(badMacParser.nextPacket(16, shiftDec, false, macLen, () => false)).rejects.toThrow(
      /Invalid packet MAC/
    );

    // Header decrypt failure throws
    const built = await SSHPacketBuilder.build(payload, 16, null, 0);
    const hdrFail = new SSHPacketParser();
    hdrFail.feed(built);
    await expect(hdrFail.nextPacket(16, () => null, false, 0)).rejects.toThrow(
      'header decryption failed'
    );

    // Full packet decrypt failure throws without advancing seqNum; clear() resets buffer
    const fullFail = new SSHPacketParser();
    fullFail.feed(built);
    await expect(
      fullFail.nextPacket(16, (data, _seq, _aad, commit) => (commit ? null : data), false, 0)
    ).rejects.toThrow('packet decryption failed');
    expect(fullFail.getSeqNum()).toBe(0);
    fullFail.clear();
    expect(fullFail.getBufferLength()).toBe(0);
  });
});
