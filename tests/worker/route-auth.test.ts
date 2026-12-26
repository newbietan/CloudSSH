import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makeRouteRecipient, openRoutePacket, routeDecode, routeEncode } from '../../src/route-auth';
import { SSHAuth } from '../../src/ssh/auth';
import { fingerprintHostKey } from '../../src/ssh/host-key';
import type { Env, SSHConnectionConfig } from '../../src/types';
import { buildRoutePacket } from '../../src/worker/route-auth';
import { handleRouteMeasure, measureWorkerRoute } from '../../src/worker/route-measure';
import { createHostCertificate, createSigningKey } from '../ssh/host-certificate-fixture';

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('cloudflare:sockets', () => ({ connect }));

it('measures only a bounded SSH identification on the selected Worker leg, without writing', async () => {
  const get = vi.fn(() => ({ fetch: handleRouteMeasure }));
  const env = { SSH_SESSION: { newUniqueId: () => 'test', get } } as unknown as Env;
  const target = { host: '8.8.8.8', port: 22, locationHint: 'apac' };
  for (const invalid of [{ host: '127.0.0.1' }, { host: '168.63.129.16' }, { port: 25 }]) {
    expect(await measureWorkerRoute(env, { ...target, ...invalid })).toBeNull();
  }
  expect(connect).not.toHaveBeenCalled();
  for (const [line, valid] of [['SSH-2.0-test', true], [`SSH-2.0-${'a'.repeat(255)}`, false]] as const) {
    const close = vi.fn(async () => {});
    const write = vi.fn();
    connect.mockReturnValueOnce({
      opened: Promise.resolve(), closed: Promise.resolve(), close,
      writable: new WritableStream({ write }),
      readable: new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`Welcome\r\n${line}\r`));
        controller.enqueue(Uint8Array.of(10));
        controller.close();
      } }),
    });
    const sample = await measureWorkerRoute(env, target);
    expect(get).toHaveBeenLastCalledWith('test', { locationHint: 'apac' });
    expect(connect).toHaveBeenLastCalledWith({ hostname: target.host, port: target.port });
    expect(!!sample).toBe(valid);
    expect(write).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  }
});

const binding = routeEncode(crypto.getRandomValues(new Uint8Array(64)));

async function exchange() {
  const keys = await makeRouteRecipient();
  const { blob, host } = await createHostCertificate();
  const hash = crypto.getRandomValues(new Uint8Array(32));
  const config: SSHConnectionConfig = {
    host: 'ssh.example.com', port: 22, username: 'alice', authMethod: 'password', password: '',
    expectedFingerprint: await fingerprintHostKey(host.blob),
  };
  const proof = {
    hostKey: routeEncode(blob), signature: routeEncode(await host.sign(hash)),
    hash: routeEncode(hash), algorithms: ['rsa-sha2-512'], recipient: keys.recipient,
  };
  return { config, proof, keys, hash };
}

describe('buildRoutePacket', () => {
  it('accepts only canonical bounded unpadded base64url', () => {
    expect(routeDecode('_w', 1)).toEqual(Uint8Array.of(255));
    for (const malformed of ['_x', '_w==', '/w', '_w\n', 'AAA']) {
      expect(() => routeDecode(malformed, 1)).toThrow();
    }
  });

  it('pins the raw certificate subject and seals just the negotiated userauth request', async () => {
    const { config, proof, keys, hash } = await exchange();
    const privateKey = readFileSync(join(__dirname, '../ssh/fixtures/id_rsa_2048'), 'utf8');
    const box = await buildRoutePacket({ ...config, authMethod: 'publickey', privateKey }, proof, binding);
    expect(keys.privateKey.extractable).toBe(false);
    expect(Object.keys(box).sort()).toEqual(['ciphertext', 'iv', 'sender']);
    expect(await openRoutePacket(box, keys, binding)).toEqual(
      await SSHAuth.buildPublicKeyAuthRequest('alice', privateKey, hash, ['rsa-sha2-512'])
    );
    await expect(openRoutePacket(box, keys, 'another-ticket')).rejects.toThrow();
    await expect(openRoutePacket(box, await makeRouteRecipient(), binding)).rejects.toThrow();
    const bytes = routeDecode(box.ciphertext);
    bytes[0] ^= 1;
    await expect(openRoutePacket({ ...box, ciphertext: routeEncode(bytes) }, keys, binding)).rejects.toThrow();
  });

  it('keeps explicit empty passwords distinct from none', async () => {
    const { config, proof, keys } = await exchange();
    const password = await buildRoutePacket(config, proof, binding);
    const none = await buildRoutePacket({ ...config, authMethod: 'none' }, proof, binding);
    expect(await openRoutePacket(password, keys, binding)).toEqual(SSHAuth.buildPasswordAuthRequest('alice', ''));
    expect(await openRoutePacket(none, keys, binding)).toEqual(SSHAuth.buildNoneAuthRequest('alice'));
  });

  it('rejects missing or wrong pins, forged or malformed proofs, and legacy host signatures', async () => {
    const { config, proof, hash } = await exchange();
    const legacy = await createSigningKey('ssh-rsa');
    const pin = await fingerprintHostKey(legacy.blob);
    for (const expectedFingerprint of [undefined, pin]) {
      await expect(buildRoutePacket({ ...config, expectedFingerprint }, proof, binding)).rejects.toThrow();
    }
    for (const invalid of [
      { hash: routeEncode(new Uint8Array(32)) }, { hash: routeEncode(hash.slice(1)) },
      { signature: `${proof.signature}=` }, { algorithms: ['rsa-sha2-512,ssh-rsa'] },
      { recipient: routeEncode(new Uint8Array(65)) }, { username: 'mallory' },
    ]) {
      await expect(buildRoutePacket(config, { ...proof, ...invalid }, binding)).rejects.toThrow();
    }
    await expect(buildRoutePacket({ ...config, expectedFingerprint: pin }, {
      ...proof, hostKey: routeEncode(legacy.blob), signature: routeEncode(await legacy.sign(hash)),
    }, binding)).rejects.toThrow();
  });
});
