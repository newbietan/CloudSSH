import { describe, expect, it } from 'vitest';
import {
  getCipherSpec,
  getMacAlgorithmsForCipher,
  getMacSpec,
  isCurve25519KEXAlgorithm,
  KEX_ALGORITHM_CURVE25519_SHA256,
  SUPPORTED_ENCRYPTION_ALGORITHMS,
  SUPPORTED_KEX_ALGORITHMS,
  SUPPORTED_MAC_ALGORITHMS,
} from '../../src/ssh/algorithms';
import {
  filterExtInfo,
  KEXInitBuilder,
  negotiate,
  parseKEXInit,
  parseServerSigAlgs,
} from '../../src/ssh/kex';
import { concat, encodeString, encodeUint32 } from '../../src/ssh/utils';
import { SSH_MSG_EXT_INFO, SSH_MSG_KEXINIT } from '../../src/types';

function buildCustomKexInit(lists: string[][]): Uint8Array {
  const padded = [...lists, ...Array.from({ length: 10 - lists.length }, () => [] as string[])];
  return concat(
    new Uint8Array([SSH_MSG_KEXINIT]),
    new Uint8Array(16).fill(0xaa),
    ...padded.map((l) => encodeString(l.join(','))),
    new Uint8Array([0, 0, 0, 0, 0])
  );
}

function buildExtInfoPayload(exts: Array<{ name: string; value: string }>): Uint8Array {
  return concat(
    new Uint8Array([SSH_MSG_EXT_INFO]),
    encodeUint32(exts.length),
    ...exts.flatMap(({ name, value }) => [encodeString(name), encodeString(value)])
  );
}

describe('SSH algorithms', () => {
  it('prioritizes curve25519-sha256 and enforces GCM(AEAD) vs CTR(MAC) spec invariants', () => {
    expect(SUPPORTED_KEX_ALGORITHMS[0]).toBe(KEX_ALGORITHM_CURVE25519_SHA256);
    expect(isCurve25519KEXAlgorithm('curve25519-sha256')).toBe(true);
    expect(isCurve25519KEXAlgorithm('ecdh-sha2-nistp256')).toBe(false);
    expect(isCurve25519KEXAlgorithm('Curve25519-SHA256')).toBe(false);

    for (const algo of SUPPORTED_ENCRYPTION_ALGORITHMS) {
      const spec = getCipherSpec(algo);
      if (algo.includes('gcm')) {
        expect(spec).toMatchObject({ mode: 'gcm', aead: true, ivLength: 12, blockSize: 16 });
        expect(getMacAlgorithmsForCipher(algo)).toEqual(['none']);
      } else {
        expect(spec).toMatchObject({ mode: 'ctr', aead: false, ivLength: 16, blockSize: 16 });
        expect(getMacAlgorithmsForCipher(algo)).toEqual(SUPPORTED_MAC_ALGORITHMS);
      }
    }

    expect(getMacSpec('hmac-sha2-256')).toMatchObject({ length: 32, keyLength: 32 });
    expect(getMacSpec('hmac-sha2-512')).toMatchObject({ length: 64, keyLength: 64 });
    expect(getMacSpec('hmac-sha1')).toMatchObject({ length: 20, keyLength: 20 });
    expect(getMacSpec('none')).toMatchObject({ length: 0, keyLength: 32 });

    expect(() => getCipherSpec('aes512-ctr')).toThrow(/Unsupported cipher.*aes512-ctr/);
    expect(() => getMacAlgorithmsForCipher('aes512-ctr')).toThrow(/Unsupported cipher/);
    expect(() => getMacSpec('hmac-md5')).toThrow(/Unsupported MAC.*hmac-md5/);
  });
});

describe('SSH KEXINIT & negotiation', () => {
  it('KEXInitBuilder builds random-cookie packets that roundtrip through parseKEXInit', () => {
    const p1 = KEXInitBuilder.build();
    const p2 = KEXInitBuilder.build();
    expect(p1[0]).toBe(SSH_MSG_KEXINIT);
    expect(p1.subarray(1, 17)).not.toEqual(p2.subarray(1, 17));

    const msg = parseKEXInit(p1);
    expect(msg.kexAlgorithms).toEqual(['ext-info-c', ...SUPPORTED_KEX_ALGORITHMS]);
    expect(msg.hostKeyAlgorithms).toEqual(
      expect.arrayContaining([
        'ssh-ed25519',
        'ecdsa-sha2-nistp256',
        'ecdsa-sha2-nistp384',
        'ecdsa-sha2-nistp521',
        'rsa-sha2-512',
        'rsa-sha2-256',
        'ssh-rsa',
      ])
    );
    expect(msg.encryptionC2S).toEqual(SUPPORTED_ENCRYPTION_ALGORITHMS);
    expect(msg.encryptionS2C).toEqual(SUPPORTED_ENCRYPTION_ALGORITHMS);
    expect(msg.macC2S).toEqual(SUPPORTED_MAC_ALGORITHMS);
    expect(msg.macS2C).toEqual(SUPPORTED_MAC_ALGORITHMS);
    expect(msg.compressionC2S).toEqual(['none']);
    expect(msg.compressionS2C).toEqual(['none']);
  });

  it('parseKEXInit handles custom peer lists, empty lists, and rejects truncated packets', () => {
    const pkt = buildCustomKexInit([
      ['curve25519-sha256', 'ecdh-sha2-nistp256'],
      ['ssh-ed25519'],
      ['aes256-gcm@openssh.com', 'aes128-ctr'],
      ['aes256-gcm@openssh.com'],
      ['hmac-sha2-256'],
      ['hmac-sha2-512'],
      [],
      [],
    ]);
    const msg = parseKEXInit(pkt);
    expect(msg.kexAlgorithms).toEqual(['curve25519-sha256', 'ecdh-sha2-nistp256']);
    expect(msg.encryptionC2S).toEqual(['aes256-gcm@openssh.com', 'aes128-ctr']);
    expect(msg.macS2C).toEqual(['hmac-sha2-512']);
    expect(msg.compressionC2S).toEqual(['']);
    expect(msg.compressionS2C).toEqual(['']);

    expect(() => parseKEXInit(new Uint8Array([SSH_MSG_KEXINIT, 1, 2, 3]))).toThrow(
      /Malformed KEXINIT|truncated/i
    );
  });

  it('negotiate follows client priority and reports both lists and category on mismatch', () => {
    expect(
      negotiate(
        ['curve25519-sha256', 'ecdh-sha2-nistp256'],
        ['ecdh-sha2-nistp256', 'curve25519-sha256']
      )
    ).toBe('curve25519-sha256');
    expect(
      negotiate(['curve25519-sha256', 'ecdh-sha2-nistp256'], ['ecdh-sha2-nistp256'])
    ).toBe('ecdh-sha2-nistp256');

    expect(() => negotiate(['a'], ['b', 'c'])).toThrow(/No common algorithm.*a.*b,c/);
    expect(() => negotiate(['a'], ['b'], 'cipher')).toThrow(/No common cipher/);
    expect(() => negotiate([], ['a'])).toThrow(/No common/);
    expect(() => negotiate(['a'], [])).toThrow(/No common/);
  });

  it('parseServerSigAlgs and filterExtInfo enforce RFC 8301 parsing and bounds', () => {
    expect(
      parseServerSigAlgs(
        buildExtInfoPayload([
          { name: 'other-ext', value: 'v' },
          { name: 'server-sig-algs', value: '  rsa-sha2-256 , , ssh-ed25519  ' },
        ])
      )
    ).toEqual(['rsa-sha2-256', 'ssh-ed25519']);
    expect(parseServerSigAlgs(buildExtInfoPayload([{ name: 'other', value: 'v' }]))).toEqual([]);
    expect(parseServerSigAlgs(buildExtInfoPayload([]))).toEqual([]);

    const huge = concat(new Uint8Array([SSH_MSG_EXT_INFO]), encodeUint32(5000));
    expect(() => parseServerSigAlgs(huge)).toThrow(/nr-extensions 过大/);
    expect(() =>
      parseServerSigAlgs(new Uint8Array([SSH_MSG_EXT_INFO, 0, 0, 0, 1, 0x00]))
    ).toThrow();

    expect(
      filterExtInfo(['ext-info-c', 'ext-info-s', 'ext-info-x', 'curve25519-sha256'])
    ).toEqual(['curve25519-sha256']);
  });
});
