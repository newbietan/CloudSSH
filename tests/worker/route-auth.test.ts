import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRouteRecipient, openRoutePacket, routeDecode, routeEncode } from '../../src/route-auth';
import { SSHAuth } from '../../src/ssh/auth';
import { fingerprintHostKey } from '../../src/ssh/host-key';
import type { Env, SSHConnectionConfig } from '../../src/types';
import { buildRoutePacket } from '../../src/worker/route-auth';
import { openRouteLogin } from '../../src/worker/route-login';
import { handleRouteMeasure, measureWorkerRoute } from '../../src/worker/route-measure';
import { SSHSession } from '../../src/worker/ssh-session';
import { createHostCertificate, createSigningKey } from '../ssh/host-certificate-fixture';
import { installWebSocketUpgradeShim, type MockWebSocket } from './fixtures/ws-upgrade-shim';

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
  vi.useFakeTimers();
  try {
    const close = vi.fn(async () => {});
    connect.mockReturnValueOnce({
      opened: new Promise(() => {}), closed: Promise.resolve(), close,
    });
    const slow = measureWorkerRoute(env, target);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await slow).toBe('timeout');
    expect(close).toHaveBeenCalledOnce();
    const stalled = { SSH_SESSION: {
      newUniqueId: () => 'test', get: () => ({ fetch: () => new Promise(() => {}) }),
    } } as unknown as Env;
    const missing = measureWorkerRoute(stalled, target);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await missing).toBeNull();
  } finally {
    vi.useRealTimers();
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

  it('never exports a password, even an empty one, but supports explicit none', async () => {
    const { config, proof, keys } = await exchange();
    for (const password of ['', 'saved-secret']) {
      await expect(buildRoutePacket({ ...config, password }, proof, binding)).rejects.toThrow(
        'Password login must complete in the Worker'
      );
    }
    const none = await buildRoutePacket({ ...config, authMethod: 'none' }, proof, binding);
    expect(await openRoutePacket(none, keys, binding)).toEqual(SSHAuth.buildNoneAuthRequest('alice'));
  });

  it('rejects missing or wrong pins, forged or malformed proofs, and legacy host signatures', async () => {
    const { config, proof, hash } = await exchange();
    config.authMethod = 'none';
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

describe('openRouteLogin', () => {
  afterEach(() => vi.restoreAllMocks());

  async function login(allowed = true) {
    installWebSocketUpgradeShim();
    const { config, keys } = await exchange();
    const authorize = vi.fn(() => allowed);
    const response = openRouteLogin(
      { ...config, transportType: 'direct' }, keys.recipient, binding, authorize
    );
    expect(response.status).toBe(101);
    expect(response.headers.get('Sec-WebSocket-Protocol')).toBe('cloudssh-login-v2');
    const ws = (response.webSocket as unknown as MockWebSocket).peer!;
    function receive(data: string | ArrayBuffer) {
      for (const listener of ws['listeners'].get('message')!) listener({ data });
    }
    return { ws, receive, authorize, keys };
  }

  it('requires a direct pinned password config before upgrading', async () => {
    const { config, keys } = await exchange();
    for (const change of [
      { transportType: 'cf_tunnel' }, { authMethod: 'none' }, { expectedFingerprint: undefined },
    ] as const) {
      const invalid: SSHConnectionConfig = { ...config, transportType: 'direct', ...change };
      expect(openRouteLogin(invalid, keys.recipient, binding, () => true).status).toBe(403);
    }
  });

  it.each(['extra', 'oversized', 'empty', 'terminal'])('rejects %s input', async (kind) => {
    const { ws, receive, authorize } = await login();
    const credit = '{"type":"route_read"}';
    await vi.waitFor(() => expect(ws.sent).toContain(credit));
    expect(ws.sent.some((frame) => frame instanceof ArrayBuffer)).toBe(true);
    if (kind === 'extra') receive(new ArrayBuffer(1));
    if (kind === 'terminal') receive('{"type":"resize","cols":80,"rows":24}');
    else if (kind === 'oversized') receive(new ArrayBuffer(32769));
    else receive(new ArrayBuffer(kind === 'empty' ? 0 : 1));
    expect(ws.closeCode).toBe(1008);
    expect(ws.sent.filter((frame) => frame === credit)).toHaveLength(1);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('forwards only challenge replies and suppresses debug and terminal data', async () => {
    const start = vi.spyOn(SSHSession.prototype, 'startHandshake').mockResolvedValue(undefined);
    const { ws, receive } = await login();
    const session = start.mock.contexts[0] as SSHSession;
    const handle = vi.spyOn(session, 'handleWebSocketMessage').mockResolvedValue(undefined);
    const challenge = '{"type":"auth_challenge","id":"current"}';
    session['ws'].send('{"type":"debug","message":"private"}');
    session['ws'].send(Uint8Array.of(1));
    session['ws'].send(challenge);
    const ack = '{"type":"auth_challenge_ack","id":"current"}';
    const response = '{"type":"auth_response","id":"current","useStoredPassword":true}';
    receive(ack);
    receive(response);
    receive(response);
    expect(ws.sent).toEqual([challenge]);
    expect(handle.mock.calls).toEqual([[ack], [response]]);
    expect(ws.closeCode).toBe(1008);
  });

  it.each(['allowed', 'revoked', 'disconnected'])('rechecks %s handoff and wipes', async (kind) => {
    const start = vi.spyOn(SSHSession.prototype, 'startHandshake').mockResolvedValue(undefined);
    const { ws, authorize, keys } = await login(kind === 'allowed');
    const session = start.mock.contexts[0] as SSHSession;
    const state = Uint8Array.of(1, 2, 3);
    const pending = session['onRouteHandoff']!(state);
    if (kind === 'disconnected') ws.close();
    await pending;
    // A successful handoff detaches the SSH session without calling the facade's close.
    if (kind === 'allowed') expect(ws.closeCode).toBe(1000);
    session.close(true);
    expect(state).toEqual(new Uint8Array(3));
    expect(authorize).toHaveBeenCalledTimes(kind === 'disconnected' ? 0 : 1);
    if (kind !== 'allowed') {
      expect(ws.sent).toEqual([]);
      return;
    }
    expect(ws.sent).toHaveLength(1);
    const { type, box } = JSON.parse(ws.sent[0] as string);
    expect(type).toBe('route_handoff');
    expect(await openRoutePacket(box, keys, `handoff:${binding}`)).toEqual(Uint8Array.of(1, 2, 3));
    await expect(openRoutePacket(box, keys, binding)).rejects.toThrow();
  });
});
