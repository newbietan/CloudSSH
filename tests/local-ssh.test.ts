import { describe, expect, it } from 'vitest';
import { localAddress, LOCAL_ORIGIN } from '../src/local-protocol';
import { localUpdateState, supportsLocalDevice } from '../frontend/src/local-platform';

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

describe('Local component updates', () => {
  const expected = { id: 'a'.repeat(24), order: '101' };
  function probe(id?: string, order?: string) {
    const headers = new Headers({
      'X-CloudSSH-Local': 'embed-v1',
      'X-CloudSSH-Session': 'single-use',
      'X-CloudSSH-Vault': 'v1',
      'X-CloudSSH-Credentials': 'browser-key',
      'X-CloudSSH-Features': 'device-cards device-edit unified-tabs early-pong',
    });
    if (id) headers.set('X-CloudSSH-Build', id);
    if (order) headers.set('X-CloudSSH-Build-Order', order);
    return headers;
  }

  it('checks capabilities and required feature tokens before accepting even a matching or newer build', () => {
    for (const key of ['Local', 'Session', 'Vault', 'Credentials', 'Features']) {
      const headers = probe(expected.id, '200');
      headers.delete('X-CloudSSH-' + key);
      expect(localUpdateState(headers, expected)).toBe('required');
    }
    const badCred = probe(expected.id, '200');
    badCred.set('X-CloudSSH-Credentials', 'legacy');
    expect(localUpdateState(badCred, expected)).toBe('required');

    const allFeatures = ['early-pong', 'device-cards', 'device-edit', 'unified-tabs'];
    for (const missing of allFeatures) {
      const headers = probe(expected.id, '200');
      headers.set('X-CloudSSH-Features', allFeatures.filter(f => f !== missing).join(' '));
      expect(localUpdateState(headers, expected)).toBe('required');
    }
  });

  it('does not prompt for unchanged content or suggest downgrading a newer official build', () => {
    expect(localUpdateState(probe(expected.id), expected)).toBe('current');
    expect(localUpdateState(probe(expected.id, '1'), expected)).toBe('current');
    expect(localUpdateState(probe('b'.repeat(24), '110'), expected)).toBe('current');
    expect(localUpdateState(probe('b'.repeat(24), '99'), expected)).toBe('optional');
  });

  it('allows compatible legacy and self-built components, ignoring malformed order claims', () => {
    for (const headers of [probe(), probe('c'.repeat(24)), probe('invalid', '999'),
      probe('d'.repeat(24), '1e6'), probe('d'.repeat(24), '9999999999999999')]) {
      expect(localUpdateState(headers, expected)).toBe('optional');
    }
    expect(localUpdateState(probe('b'.repeat(24), '123'), { ...expected, order: '' })).toBe('optional');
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
