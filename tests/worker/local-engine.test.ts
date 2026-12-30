import { afterEach, expect, it, vi } from 'vitest';
import type { LocalEvent, LocalRequest } from '../../src/local-protocol';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock('../../src/worker/ssh-session');
  vi.resetModules();
});

it.each([
  ['challenge', '', 'component'],
  ['challenge', 'refused', 'component'],
  ['connecting', 'timeout', 'timeout'],
  ['connecting', 'refused', 'refused'],
  ['connecting', 'unreachable', 'unreachable'],
  ['connecting', 'dial', 'dial'],
  ['connecting', 'denied', 'denied'],
  ['connecting', 'unexpected private error text', 'component'],
])('limits %s close reason %j to a known UI code', async (stage, reason, expected) => {
  const events: LocalEvent[] = [];
  const handlers = new Map<string, (event: { data?: string; reason?: string }) => void>();
  vi.stubGlobal('WebSocket', class {
    addEventListener(name: string, listener: (event: { data?: string; reason?: string }) => void) {
      handlers.set(name, listener);
    }
    send() {}
  });
  vi.stubGlobal('postMessage', (event: LocalEvent) => events.push(event));
  vi.stubGlobal('onmessage', null);
  await import('../../src/local/engine');
  const worker = globalThis as unknown as { onmessage(event: { data: LocalRequest }): void };
  worker.onmessage({ data: { kind: 'send', channel: 0, data: JSON.stringify({
    host: '192.168.1.77', port: 22, username: 'tester', authMethod: 'none',
  }) } });
  if (stage === 'connecting') {
    handlers.get('message')!({ data: 'test challenge' });
    worker.onmessage({ data: { kind: 'proof', proof: 'test proof' } });
  }
  handlers.get('close')!({ reason });
  handlers.get('close')!({ reason: 'second close' });
  expect(events.filter(event => event.kind === 'failed')).toEqual([{ kind: 'failed', reason: expected }]);
});

it.each([
  ['ID=alpine\nPRIVATE=do-not-forward', 'alpine'],
  ['ID=unrecognized', null],
  ['rejected', null],
])('runs only the fixed local OS probe once after readiness (%s)', async (output, expected) => {
  const { DETECT_OS_COMMAND } = await import('../../src/worker/os-detect');
  const events: LocalEvent[] = [];
  let receive!: (event: { data: string }) => void;
  let ready = false;
  const execute = vi.fn(async () => {
    if (output === 'rejected') throw Error('exec denied');
    return { stdout: output, stderr: 'Ubuntu private diagnostics', exitCode: 0 };
  });
  const setDetectedOS = vi.fn();
  vi.doMock('../../src/worker/ssh-session', () => ({
    SSHSession: class {
      isReady() { return ready; }
      async startHandshake() {}
      executeCommand = execute;
      setDetectedOS = setDetectedOS;
    },
  }));
  vi.stubGlobal('WebSocket', class {
    addEventListener(name: string, callback: typeof receive) {
      if (name === 'message') receive = callback;
    }
    send() {}
  });
  vi.stubGlobal('postMessage', (event: LocalEvent) => events.push(event));
  vi.stubGlobal('onmessage', null);
  await import('../../src/local/engine');
  const worker = globalThis as unknown as { onmessage(event: { data: LocalRequest }): void };
  const send = (data: LocalRequest) => worker.onmessage({ data });
  send({ kind: 'send', channel: 0, data: JSON.stringify({
    host: '192.168.1.77', port: 22, username: 'tester', authMethod: 'none',
  }) });
  receive({ data: 'challenge' });
  send({ kind: 'proof', proof: 'test proof' });
  receive({ data: 'open' });
  send({ kind: 'detect_os' });
  expect(execute).not.toHaveBeenCalled();
  events.length = 0;
  ready = true;
  send({ kind: 'detect_os' });
  send({ kind: 'detect_os' });
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(execute).toHaveBeenCalledExactlyOnceWith(DETECT_OS_COMMAND, 5000);
  expect(events).toEqual([{ kind: 'os_detected', os: expected }]);
  if (expected) expect(setDetectedOS).toHaveBeenCalledExactlyOnceWith(expected);
  else expect(setDetectedOS).not.toHaveBeenCalled();
});

async function readyEngine() {
  const events: LocalEvent[] = [];
  let receive!: (event: { data: string | ArrayBuffer }) => void;
  let close!: (event: { code: number; reason: string }) => void;
  let reader!: ReadableStreamDefaultReader<Uint8Array>;
  const execute = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  const wire = vi.fn();
  vi.doMock('../../src/worker/ssh-session', () => ({
    SSHSession: class {
      constructor(_sink: unknown, socket: { readable: ReadableStream<Uint8Array> }) {
        reader = socket.readable.getReader();
      }
      isReady() { return true; }
      async startHandshake() {}
      close() {}
      executeCommand = execute;
    },
  }));
  vi.stubGlobal('WebSocket', class {
    static OPEN = 1;
    readyState = 1;
    addEventListener(name: string, callback: typeof receive | typeof close) {
      if (name === 'message') receive = callback as typeof receive;
      if (name === 'close') close = callback as typeof close;
    }
    send = wire;
  });
  vi.stubGlobal('postMessage', (event: LocalEvent) => events.push(event));
  vi.stubGlobal('onmessage', null);
  await import('../../src/local/engine');
  const worker = globalThis as unknown as { onmessage(event: { data: LocalRequest }): void };
  const send = (data: LocalRequest) => worker.onmessage({ data });
  send({ kind: 'send', channel: 0, data: JSON.stringify({
    host: '192.168.1.77', port: 22, username: 'tester', authMethod: 'none',
  }) });
  receive({ data: 'challenge' });
  send({ kind: 'proof', proof: 'test proof' });
  receive({ data: 'open' });
  wire.mockClear();
  events.length = 0;
  return { events, execute, wire, reader, receive, close, send };
}

it('drains queued SSH frames before reporting relay EOF, without sending late ACKs', async () => {
  const { events, wire, reader, receive, close } = await readyEngine();
  receive({ data: Uint8Array.of(1).buffer });
  expect((await reader.read()).value).toEqual(Uint8Array.of(1));
  expect(wire).toHaveBeenCalledExactlyOnceWith('ack');
  receive({ data: Uint8Array.of(2).buffer });
  receive({ data: Uint8Array.of(3).buffer });
  close({ code: 1000, reason: 'eof' });
  expect(events).toEqual([]);
  expect((await reader.read()).value).toEqual(Uint8Array.of(2));
  expect((await reader.read()).value).toEqual(Uint8Array.of(3));
  expect((await reader.read()).done).toBe(true);
  expect(wire).toHaveBeenCalledOnce();
});

it.each([[1006, 'eof'], [1000, ''], [1008, 'banner']] as const)(
  'does not treat relay close %i/%s as TCP EOF', async (code, reason) => {
    const { events, close } = await readyEngine();
    close({ code, reason });
    expect(events).toEqual([{ kind: 'failed', reason: reason === 'banner' ? 'banner' : 'disconnected' }]);
  }
);

it('distinguishes oversized local commands from session readiness and enforces the exact limit', async () => {
  const { events, execute, send } = await readyEngine();
  const command = 'a'.repeat(65536);
  send({ kind: 'agent_exec', execId: 'long', command: command + 'b', timeout: 1000 });
  expect(events[0]).toMatchObject({ kind: 'agent_exec_result', execId: 'long', error: 'exec_command_too_long' });
  expect(execute).not.toHaveBeenCalled();
  send({ kind: 'agent_exec', execId: 'max', command, timeout: 1000 });
  expect(execute).toHaveBeenCalledOnce();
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
  // No challenge arrived: the component, not a LAN SSH server, was unresponsive.
  expect(events).toEqual([{ kind: 'failed', reason: 'component' }]);
});
