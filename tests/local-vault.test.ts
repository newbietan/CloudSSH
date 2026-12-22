import { describe, expect, it } from 'vitest';
import { deviceDetails, deviceId, type LocalTarget, openDevice, sealDevice } from '../frontend/src/local-vault';

const site = 'https://a.example';
const target: LocalTarget = { host: '192.168.0.1', port: 22, username: 'operator', authMethod: 'password' };

describe('local credential envelopes', () => {
  it('uses a non-exportable browser key and binds the credential to the site and endpoint', async () => {
    const password = 'not a real password 🔑';
    const input = { ...target, password, privateKey: 'unselected' };
    const { row, key } = await sealDevice(site, input, password);
    expect(Object.keys(row).sort()).toEqual(['authMethod', 'host', 'id', 'port', 'savedAt', 'secret', 'site', 'username']);
    expect(JSON.stringify(row)).not.toContain(password);
    expect(row.secret?.v).toBe(2);
    expect(key).toMatchObject({ extractable: false, algorithm: { name: 'AES-GCM', length: 256 } });
    expect(await openDevice(site, target, structuredClone(row), structuredClone(key))).toBe(password);
    await expect(openDevice(site, target, row, undefined)).rejects.toThrow();
    for (const change of [{ port: 2222 }, { username: 'other' }, { host: '10.0.0.2' }]) {
      await expect(openDevice(site, { ...target, ...change }, row, key)).rejects.toThrow();
    }
    const otherSite = 'https://b.example';
    const renamed = { ...row, id: deviceId(otherSite, target), site: otherSite };
    await expect(openDevice(otherSite, target, renamed, key)).rejects.toThrow();
    const other = { ...target, authMethod: 'publickey' as const };
    await expect(openDevice(site, other, { ...row, ...other, id: deviceId(site, other) }, key)).rejects.toThrow();
    if (row.secret?.v !== 2) throw new Error('Expected v2');
    new Uint8Array(row.secret.ciphertext)[0] ^= 1;
    await expect(openDevice(site, target, row, key)).rejects.toThrow();
  });

  it('uses independent keys and IVs, and keeps the original encrypted key file', async () => {
    const device = { ...target, authMethod: 'publickey' as const };
    const original = '-----BEGIN ENCRYPTED PRIVATE KEY-----\nexample\n';
    const a = await sealDevice(site, device, original);
    const b = await sealDevice(site, device, original);
    if (a.row.secret?.v !== 2 || b.row.secret?.v !== 2) throw new Error('Expected v2');
    expect(a.row.secret.iv).not.toEqual(b.row.secret.iv);
    expect(await openDevice(site, device, a.row, a.key)).toBe(original);
    await expect(openDevice(site, device, a.row, b.key)).rejects.toThrow();
    await expect(openDevice(site, device, { ...a.row, secret: { v: 1 } }, a.key)).rejects.toThrow();
  });

  it('keeps anonymous browser records separate, even for identical private endpoints', async () => {
    const anon = 'anonymous:' + site;
    const { row, key } = await sealDevice(anon, target, 'fixture');
    expect(await openDevice(anon, target, row, key)).toBe('fixture');
    await expect(openDevice(site, target, row, key)).rejects.toThrow();
    const publicTarget = { ...target, host: 'ssh.example.org', region: 'eeur' };
    expect((await sealDevice(anon, publicTarget, 'fixture')).row.region).toBe('eeur');
    expect(() => deviceId(site, publicTarget)).toThrow();
  });

  it('distinguishes none from an explicitly empty password and rejects invalid records', async () => {
    const empty = await sealDevice(site, target, '');
    expect(await openDevice(site, target, empty.row, empty.key)).toBe('');
    const noAuth = await sealDevice(site, { ...target, authMethod: 'none' }, 'ignored');
    expect(noAuth.row.secret).toBeUndefined();
    expect(noAuth.key).toBeUndefined();
    expect(() => deviceId(site, { ...target, host: '127.0.0.1' })).toThrow();
    expect(() => deviceId(site, { ...target, port: 0 })).toThrow();
  });

  it('normalizes optional name and tags without breaking bound credential decryption on rename', async () => {
    expect(deviceDetails('   ', ' , ， ')).toEqual({});
    expect(deviceDetails('  Home Lab  ', 'lan, LAN，  edge  server , prod')).toEqual({
      name: 'Home Lab',
      tags: ['lan', 'edge server', 'prod'],
    });
    const { row, key } = await sealDevice(site, target, 'fixture-secret', {
      name: '  Router  ',
      tags: ['home', 'Home', 'lan'],
    });
    expect(row.name).toBe('Router');
    expect(row.tags).toEqual(['home', 'lan']);
    expect(await openDevice(site, target, row, key)).toBe('fixture-secret');
    // Metadata edits never alter AAD (id + savedAt), while savedAt tampering still fails.
    const renamed = { ...row, name: 'Core Switch', tags: ['ops'], updatedAt: row.savedAt + 1 };
    expect(await openDevice(site, target, renamed, key)).toBe('fixture-secret');
    await expect(openDevice(site, target, { ...renamed, savedAt: row.savedAt + 1 }, key)).rejects.toThrow();
  });
});
