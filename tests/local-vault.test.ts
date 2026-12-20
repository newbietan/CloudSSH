import { describe, expect, it } from 'vitest';
import { deviceId, type LocalTarget, openDevice, sealDevice } from '../frontend/src/local-vault';

const site = 'https://a.example';
const passphrase = 'vault passphrase 你好';
const target: LocalTarget = { host: '192.168.0.1', port: 22, username: 'operator', authMethod: 'password' };

describe('local credential envelopes', () => {
  it('only persists the selected secret as ciphertext and authenticates the endpoint', async () => {
    const password = 'not a real password 🔑';
    const input = { ...target, password, privateKey: 'unselected', passphrase };
    const row = await sealDevice(site, input, password, passphrase, false);
    expect(Object.keys(row).sort()).toEqual(['authMethod', 'host', 'id', 'port', 'savedAt', 'secret', 'site', 'username']);
    expect(JSON.stringify(row)).not.toContain(password);
    expect(JSON.stringify(row)).not.toContain(passphrase);
    expect(await openDevice(site, target, structuredClone(row), passphrase)).toBe(password);
    await expect(openDevice(site, target, row, 'incorrect passphrase')).rejects.toThrow();
    for (const change of [{ port: 2222 }, { username: 'other' }, { host: '10.0.0.2' }]) {
      const other = { ...target, ...change };
      await expect(openDevice(site, other, row, passphrase)).rejects.toThrow();
    }
    const otherSite = 'https://b.example';
    const renamed = { ...row, id: deviceId(otherSite, target), site: otherSite };
    await expect(openDevice(otherSite, target, renamed, passphrase)).rejects.toThrow();
    const other = { ...target, authMethod: 'publickey' as const };
    await expect(openDevice(site, other, { ...row, ...other, id: deviceId(site, other) }, passphrase)).rejects.toThrow();
    new Uint8Array(row.secret!.ciphertext)[0] ^= 1;
    await expect(openDevice(site, target, row, passphrase)).rejects.toThrow();
  });

  it('uses independent salts and IVs, and keeps the original encrypted key file', async () => {
    const key = { ...target, authMethod: 'publickey' as const };
    const original = '-----BEGIN ENCRYPTED PRIVATE KEY-----\nexample\n';
    const a = await sealDevice(site, key, original, passphrase, true);
    const b = await sealDevice(site, key, original, passphrase, true);
    expect(a.secret!.salt).not.toEqual(b.secret!.salt);
    expect(a.secret!.iv).not.toEqual(b.secret!.iv);
    expect(await openDevice(site, key, a, passphrase)).toBe(original);
    a.secret!.originalEncryptedKey = false;
    await expect(openDevice(site, key, a, passphrase)).rejects.toThrow();
  });

  it('distinguishes none from an explicitly empty password and rejects invalid records', async () => {
    const empty = await sealDevice(site, target, '', passphrase, false);
    expect(await openDevice(site, target, empty, passphrase)).toBe('');
    const noAuth = await sealDevice(site, { ...target, authMethod: 'none' }, 'ignored', '', false);
    expect(noAuth.secret).toBeUndefined();
    await expect(sealDevice(site, target, 'x', '', false)).rejects.toThrow();
    expect(() => deviceId(site, { ...target, host: '127.0.0.1' })).toThrow();
    expect(() => deviceId(site, { ...target, port: 0 })).toThrow();
  });
});
