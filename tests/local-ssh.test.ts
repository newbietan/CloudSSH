import { describe, expect, it } from 'vitest';
import { localAddress, LOCAL_ORIGIN } from '../src/local-protocol';
import { supportsLocalDevice } from '../frontend/src/local-platform';

describe('Local Devices platform support', () => {
  it('hides mobile platforms, including desktop-mode iPadOS and Android tablets', () => {
    for (const nav of [
      { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' },
      { platform: 'iPhone', userAgent: 'iPhone OS 18_0' },
      { platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 15)' },
      { platform: 'Linux x86_64', userAgent: 'Linux', userAgentData: { platform: 'Android' } },
      { platform: 'Linux x86_64', userAgent: 'Linux', userAgentData: { mobile: true } },
    ]) expect(supportsLocalDevice({ ...nav, maxTouchPoints: 5 }, false)).toBe(false);
  });

  it('keeps desktop and hybrid devices independent of window width alone', () => {
    for (const platform of ['MacIntel', 'Win32', 'Linux x86_64', 'Linux aarch64']) {
      expect(supportsLocalDevice({ platform, userAgent: '', maxTouchPoints: 0 }, false)).toBe(true);
    }
    const touch = { platform: 'Win32', userAgent: 'Windows NT', maxTouchPoints: 10 };
    expect(supportsLocalDevice(touch, false)).toBe(true);
    expect(supportsLocalDevice(touch, true)).toBe(false);
  });
});

describe('CloudSSH Local address selection', () => {
  it('normalizes only IPv6 ULA and canonical private IPv4', () => {
    expect(LOCAL_ORIGIN).toBe('http://127.0.0.1:37629');
    for (const ip of ['10.0.0.1', '172.16.1.1', '172.31.255.254', '192.168.0.1']) {
      expect(localAddress(ip)).toBe(ip);
    }
    expect(localAddress('FD00:1:0:0:0:0:0:1')).toBe('fd00:1::1');
    expect(localAddress('fc00::2')).toBe('fc00::2');
  });
  it('rejects ambiguous, public, scoped, mapped, loopback and link-local targets', () => {
    for (const host of [
      '10.01.0.1', '0x0a.0.0.1', '10.1', '167772161', '10.1.1.1:22', '10.255.256.0',
      '172.15.0.1', '172.32.0.1', 'example.com', 'localhost', '127.0.0.1', '10.0.0.1\n',
      '169.254.169.254', '8.8.8.8', '::', '::1', '::ffff:10.0.0.1', 'fe80::1%en0',
      'fd00::1%lo0', 'fd00::1]@evil.invalid', 'fd00:::1', 'ff00::1',
    ]) expect(localAddress(host)).toBeNull();
  });
});
