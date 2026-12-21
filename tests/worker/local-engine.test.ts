import { afterEach, expect, it, vi } from 'vitest';
import type { LocalEvent, LocalRequest } from '../../src/local-protocol';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('answers terminal probes before SSHSession exists without extending a stalled local dial', async () => {
  vi.useFakeTimers();
  const events: LocalEvent[] = [];
  const sockets: string[] = [];
  const wire = vi.fn();
  vi.stubGlobal('WebSocket', class {
    static OPEN = 1;
    constructor(url: string) { sockets.push(url); }
    addEventListener() {}
    send = wire;
  });
  vi.stubGlobal('postMessage', (event: LocalEvent) => events.push(event));
  vi.stubGlobal('onmessage', null);
  await import('../../src/local/engine');
  const worker = globalThis as unknown as { onmessage(event: { data: LocalRequest }): void };
  const send = (data: unknown, channel = 0) => {
    worker.onmessage({ data: { kind: 'send', channel, data: JSON.stringify(data) } });
  };
  const pong = (id?: string) => ({
    kind: 'data', channel: 0, data: JSON.stringify({ type: 'pong', id }),
  });

  expect(events.shift()).toEqual({ kind: 'open', channel: 0 });
  send({ type: 'ping', id: 'before-config' });
  expect(events.shift()).toEqual(pong('before-config'));
  expect(sockets).toHaveLength(0);

  send({ host: '192.168.1.77', port: 22, username: 'tester', authMethod: 'none' });
  send({ type: 'ping', id: 'first' });
  expect(events.shift()).toEqual(pong('first'));
  send({ type: 'ping', id: 'unattached-sftp' }, 1);
  send({ type: 'resize', cols: 80, rows: 24 });
  expect(events).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(10_000);
  send({ type: 'ping', id: 'resume' });
  send({ type: 'ping', id: 'x'.repeat(129) });
  expect(events.splice(0)).toEqual([pong('resume'), pong()]);
  expect(sockets).toHaveLength(1);
  expect(wire).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(10_000);
  send({ type: 'ping', id: 'after-close' });
  expect(events).toEqual([{ kind: 'failed', reason: 'dial' }]);
});
