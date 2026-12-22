import { describe, expect, it } from 'vitest';
import {
  concat,
  encodeString,
  encodeUint32,
  readUint32,
  toSSHMPInt,
  writeUint32,
} from '../../src/ssh/utils';

describe('SSH Utils', () => {
  it('concat joins multiple arrays, handles empty/zero args, and returns a copy for single arg', () => {
    expect(concat()).toEqual(new Uint8Array(0));
    expect(concat(new Uint8Array(0), new Uint8Array(0))).toEqual(new Uint8Array(0));
    expect(concat(new Uint8Array([1, 2, 3]), new Uint8Array(0), new Uint8Array([4, 5]))).toEqual(
      new Uint8Array([1, 2, 3, 4, 5])
    );

    const orig = new Uint8Array([1, 2, 3]);
    const copy = concat(orig);
    expect(copy).toEqual(orig);
    expect(copy).not.toBe(orig);
  });

  it('readUint32 / writeUint32 / encodeUint32 handle big-endian offsets and unsigned boundaries', () => {
    expect(readUint32(new Uint8Array([0xff, 0x00, 0x00, 0x01, 0x00]), 1)).toBe(256);
    expect(encodeUint32(0)).toEqual(new Uint8Array([0, 0, 0, 0]));
    expect(encodeUint32(256)).toEqual(new Uint8Array([0x00, 0x00, 0x01, 0x00]));
    expect(encodeUint32(0xffffffff)).toEqual(new Uint8Array([0xff, 0xff, 0xff, 0xff]));

    const values = [0, 1, 127, 128, 255, 256, 65535, 65536, 0x7fffffff, 0x80000000, 0xffffffff];
    for (const v of values) {
      const buf = new Uint8Array(4);
      writeUint32(buf, 0, v);
      expect(readUint32(buf, 0)).toBe(v);
    }
  });

  it('encodeString length-prefixes ASCII, binary, empty, UTF-8, and embedded NUL', () => {
    expect(encodeString('')).toEqual(new Uint8Array([0, 0, 0, 0]));
    expect(encodeString(new Uint8Array([1, 2, 3]))).toEqual(new Uint8Array([0, 0, 0, 3, 1, 2, 3]));
    expect(encodeString('a\x00b')).toEqual(new Uint8Array([0, 0, 0, 3, 0x61, 0x00, 0x62]));

    const utf8 = encodeString('你好');
    expect(readUint32(utf8, 0)).toBe(6);
    expect(new TextDecoder().decode(utf8.subarray(4))).toBe('你好');
  });

  it('toSSHMPInt encodes RFC 4251 mpint (leading-zero stripping, MSB padding, and 32-byte secrets)', () => {
    const cases: Array<[number[], number[]]> = [
      [[0x00], [0, 0, 0, 1, 0x00]],
      [[0x00, 0x00, 0x00], [0, 0, 0, 1, 0x00]],
      [[0x01], [0, 0, 0, 1, 0x01]],
      [[0x7f], [0, 0, 0, 1, 0x7f]],
      [[0x00, 0x7f], [0, 0, 0, 1, 0x7f]],
      [[0x00, 0x00, 0x00, 0x01], [0, 0, 0, 1, 0x01]],
      [[0x80], [0, 0, 0, 2, 0x00, 0x80]],
      [[0xff], [0, 0, 0, 2, 0x00, 0xff]],
      [[0x00, 0x80], [0, 0, 0, 2, 0x00, 0x80]],
      [[0x00, 0xff, 0x80], [0, 0, 0, 3, 0x00, 0xff, 0x80]],
      [[0x01, 0x00, 0xff], [0, 0, 0, 3, 0x01, 0x00, 0xff]],
    ];
    for (const [input, expected] of cases) {
      expect(toSSHMPInt(new Uint8Array(input))).toEqual(new Uint8Array(expected));
    }

    expect(toSSHMPInt(new Uint8Array(32))).toEqual(new Uint8Array([0, 0, 0, 1, 0x00]));

    const msb1 = new Uint8Array(32);
    msb1[0] = 0xff;
    const enc1 = toSSHMPInt(msb1);
    expect(readUint32(enc1, 0)).toBe(33);
    expect(enc1.subarray(4, 6)).toEqual(new Uint8Array([0x00, 0xff]));

    const msb0 = new Uint8Array(32);
    msb0[0] = 0x7f;
    const enc0 = toSSHMPInt(msb0);
    expect(readUint32(enc0, 0)).toBe(32);
    expect(enc0[4]).toBe(0x7f);
  });
});
