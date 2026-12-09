import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const code = readFileSync(new URL('../../src/worker/rdp-client/rdp-socket.rdp-text', import.meta.url), 'utf8');
interface SocketAdapter {
  canSend(bytes: number): boolean;
  writable(): boolean;
  onwritable?: () => void;
  send(data: ArrayBuffer): void;
  consumed(bytes: number): void;
  readyState: number;
  lease?: string;
  certHold: boolean;
  readonly receivedBytes: number;
  beginBindingWrite(): boolean;
  endBindingWrite(complete: boolean): void;
  bindingProgress(): { write: boolean; rx: boolean; sample?: { state: string; seconds: number } } | undefined;
  clearBindingProgress(): void;
  beginCertWait(): void;
  endCertWait(): void;
  reportDesktopReady(): void;
  onRelayClose?: (reason: string) => void;
  onclose?: (event: { reason: string }) => void;
  onDesktopRecorded?: () => void;
  probe(): void;
  cancelProbe(): void;
  takeReceiveBacklog(): number | undefined;
  onRelayRtt?: (ms: number) => void;
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
}
const lease = '12345678-1234-1234-1234-123456789abc';
const ready = JSON.stringify({ type: 'ready', lease });
function fixture(clock = performance, direct = false, returnSamples = false) {
  const native = {
    protocol: 'cloudssh-rdp-v1',
    send: vi.fn(), close: vi.fn(),
    onclose: (_event: { reason: string }) => {},
    onopen: () => {}, onmessage: (_event: { data: unknown }) => {},
  };
  const browser = { setTimeout, createCloudSshRdpSocket: (_url: string, _token: string, _carrier?: typeof native, _returnSamples?: boolean) => ({}) as SocketAdapter };
  class FakeWebSocket {
    constructor() { return native; }
  }
  runInNewContext(code, { window: browser, WebSocket: FakeWebSocket, Event, ArrayBuffer, Uint8Array, performance: clock, clearTimeout });
  const socket = browser.createCloudSshRdpSocket('wss://example.com/api/rdp/session', 'token', direct ? native : undefined, returnSamples);
  return { native, socket };
}

describe('FreeRDP browser socket', () => {
  it('reports the close reason before the generic runtime close callback', () => {
    const { native, socket } = fixture();
    const observed: string[] = [];
    socket.onRelayClose = reason => observed.push(reason);
    socket.onclose = () => observed.push('closed');
    native.onclose({ reason: 'idle_timeout' });
    expect(observed).toEqual(['idle_timeout', 'closed']);
    expect(socket.readyState).toBe(3);
  });

  it('sends the ticket before open, keeps controls outside WASM, and acknowledges consumption only', async () => {
    vi.useFakeTimers();
    try {
      const { native, socket } = fixture();
      const onOpen = socket.onopen = vi.fn();
      const onData = socket.onmessage = vi.fn();
      native.onopen();
      expect(native.send).toHaveBeenLastCalledWith('{"type":"ticket","ticket":"token","certRotation":true}');
      expect(onOpen).not.toHaveBeenCalled();
      native.onmessage({ data: ready });
      expect(onOpen).toHaveBeenCalledOnce();
      expect(socket.lease).toBe(lease);
      expect(socket.receivedBytes).toBe(0); // The ready control is not post-trust RDP traffic.
      const incoming = new ArrayBuffer(12);
      native.onmessage({ data: incoming });
      expect(socket.receivedBytes).toBe(12);
      expect(onData).toHaveBeenCalledExactlyOnceWith({ data: incoming });
      await vi.advanceTimersByTimeAsync(20);
      expect(native.send).toHaveBeenCalledOnce();
      socket.consumed(12);
      await vi.advanceTimersByTimeAsync(15);
      expect(native.send).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(native.send).toHaveBeenLastCalledWith('{"type":"ack","bytes":12}');
      expect(socket.receivedBytes).toBe(12);
    } finally { vi.useRealTimers(); }
  });

  it('binds write credit and inbound bytes to the final send of this binding request only', () => {
    const { native, socket } = fixture();
    const ack = (bytes: number) => native.onmessage({ data: JSON.stringify({ type: 'ack', bytes }) });
    const receive = () => native.onmessage({ data: new ArrayBuffer(11) });
    expect(socket.beginBindingWrite()).toBe(false); // No open relay yet.
    native.onmessage({ data: ready });
    socket.send(new ArrayBuffer(5)); ack(5); receive(); // Earlier TLS/Negotiate traffic.
    expect(socket.beginBindingWrite()).toBe(true);
    expect(socket.beginBindingWrite()).toBe(false);
    socket.send(new ArrayBuffer(19)); receive(); ack(24);
    socket.send(new ArrayBuffer(16 * 1024 + 2));
    const end = 24 + 16 * 1024 + 2;
    ack(end - 1);
    socket.endBindingWrite(true);
    expect(socket.bindingProgress()).toEqual({ write: false, rx: false });
    socket.send(new ArrayBuffer(8)); // Later writes do not move the watermark.
    ack(end); ack(end);
    expect(socket.bindingProgress()).toEqual({ write: true, rx: false });
    receive();
    native.onclose({ reason: 'upstream_closed' });
    expect(socket.bindingProgress()).toEqual({ write: true, rx: true });
    socket.clearBindingProgress();
    expect(socket.bindingProgress()).toBeUndefined();
  });

  it.each(['negotiated', 'old relay', 'opted out', 'peer'] as const)('keeps %s return samples separate from payloads and ACKs', mode => {
    const { native, socket } = fixture(performance, mode === 'peer', mode !== 'opted out');
    const onData = socket.onmessage = vi.fn();
    const control = (msg: object) => native.onmessage({ data: JSON.stringify(msg) });
    native.onopen();
    expect(JSON.parse(native.send.mock.lastCall![0]).bindingReturn).toBe(mode === 'negotiated' || mode === 'old relay' ? true : undefined);
    control({ type: 'ready', lease, bindingReturn: mode !== 'old relay' });
    socket.beginBindingWrite(); socket.send(new ArrayBuffer(12)); socket.endBindingWrite(true); socket.endBindingWrite(true);
    const watch = native.send.mock.calls.filter(([msg]) => typeof msg === 'string' && JSON.parse(msg).type === 'binding_watch');
    expect(watch).toHaveLength(mode === 'negotiated' ? 1 : 0);
    const sample = { type: 'binding_return', bytes: 12, seconds: 17, state: 'no_read' };
    control(sample);
    expect(socket.bindingProgress()?.sample).toBeUndefined(); // A sample is never itself write credit.
    control({ type: 'ack', bytes: 12 });
    for (const bad of [{ bytes: 11 }, { bytes: 13 }, { seconds: -1 }, { seconds: 91 }, { seconds: 1.5 }, { state: '__proto__' }]) control({ ...sample, ...bad });
    expect(socket.bindingProgress()?.sample).toBeUndefined();
    control(sample);
    expect(socket.bindingProgress()?.sample).toEqual(mode === 'negotiated' ? { state: 'no_read', seconds: 17 } : undefined);
    expect(onData).not.toHaveBeenCalled(); expect(socket.receivedBytes).toBe(0);
    expect(socket.readyState).toBe(1);
    socket.clearBindingProgress(); control(sample);
    expect(socket.bindingProgress()).toBeUndefined();
  });

  it('includes fast inbound bytes before native write return, but never guesses on partial writes', () => {
    for (const outcome of ['fast', 'partial', 'no send', 'peer'] as const) {
      const { native, socket } = fixture(performance, outcome === 'peer');
      native.onmessage({ data: ready });
      expect(socket.beginBindingWrite()).toBe(outcome !== 'peer');
      if (outcome !== 'no send') {
        socket.send(new ArrayBuffer(10));
        native.onmessage({ data: JSON.stringify({ type: 'ack', bytes: 10 }) });
        native.onmessage({ data: new ArrayBuffer(10) });
      }
      socket.endBindingWrite(outcome !== 'partial');
      if (outcome === 'fast') expect(socket.bindingProgress()).toEqual({ write: true, rx: true });
      else expect(socket.bindingProgress()).toBeUndefined();
    }
  });

  it('releases direct read credit after 8 ms or 64 KiB without duplicate or delivery-only ACKs', async () => {
    vi.useFakeTimers();
    try {
      const { native, socket } = fixture(performance, true);
      native.onmessage({ data: ready });
      for (let i = 0; i < 5; i++) native.onmessage({ data: new ArrayBuffer(16 * 1024) });
      await vi.advanceTimersByTimeAsync(20);
      expect(native.send).not.toHaveBeenCalled();
      socket.consumed(1200);
      await vi.advanceTimersByTimeAsync(7);
      expect(native.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(native.send).toHaveBeenCalledExactlyOnceWith('{"type":"ack","bytes":1200}');
      socket.consumed(8 * 1024);
      expect(native.send).toHaveBeenCalledTimes(1);
      socket.consumed(56 * 1024);
      expect(native.send).toHaveBeenLastCalledWith('{"type":"ack","bytes":66736}');
      socket.consumed(0);
      await vi.advanceTimersByTimeAsync(20);
      expect(native.send).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('samples the receive high-water mark without changing read credit', async () => {
    vi.useFakeTimers();
    try {
      const { native, socket } = fixture();
      expect(socket.takeReceiveBacklog()).toBeUndefined();
      native.onmessage({ data: ready });
      expect(socket.takeReceiveBacklog()).toBe(0);
      native.onmessage({ data: new ArrayBuffer(16 * 1024) });
      native.onmessage({ data: new ArrayBuffer(16 * 1024) });
      socket.consumed(24 * 1024);
      expect(socket.takeReceiveBacklog()).toBe(32 * 1024);
      expect(socket.takeReceiveBacklog()).toBe(8 * 1024); // Still queued at the next interval's start.
      socket.consumed(8 * 1024);
      expect(socket.takeReceiveBacklog()).toBe(8 * 1024);
      expect(socket.takeReceiveBacklog()).toBe(0);
      expect(native.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      expect(native.send).toHaveBeenCalledExactlyOnceWith('{"type":"ack","bytes":32768}');
      native.onclose({ reason: 'closed' });
      expect(socket.takeReceiveBacklog()).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('reports first paint only once and only if the relay negotiated support', () => {
    const old = fixture();
    old.native.onmessage({ data: ready });
    old.socket.reportDesktopReady();
    expect(old.native.send).not.toHaveBeenCalled();
    const { native, socket } = fixture();
    native.onmessage({ data: JSON.stringify({ type: 'ready', lease, desktopReport: true }) });
    socket.reportDesktopReady(); socket.reportDesktopReady();
    expect(native.send).toHaveBeenCalledExactlyOnceWith('{"type":"desktop_ready"}');
    const recorded = socket.onDesktopRecorded = vi.fn();
    native.onmessage({ data: '{"type":"desktop_recorded"}' });
    expect(recorded).toHaveBeenCalledOnce();
  });

  it('times one matched relay pong locally and ignores stale, duplicate, expired and cancelled responses', () => {
    let now = 100;
    const { native, socket } = fixture({ now: () => now } as Performance);
    const sample = socket.onRelayRtt = vi.fn();
    const pong = (id: number) => native.onmessage({ data: JSON.stringify({ type: 'pong', id }) });
    socket.probe();
    expect(native.send).not.toHaveBeenCalled();
    native.onmessage({ data: ready });
    socket.probe(); socket.probe();
    expect(native.send).toHaveBeenCalledExactlyOnceWith('{"type":"ping","id":1}');
    now += 27; pong(99); pong(1); pong(1);
    expect(sample).toHaveBeenCalledExactlyOnceWith(27);
    socket.probe(); now += 5100; pong(2);
    socket.probe(); socket.cancelProbe(); pong(3);
    expect(sample).toHaveBeenCalledTimes(1);
  });

  it('splits writes and rejects sending beyond the unacknowledged input window', () => {
    const { native, socket } = fixture();
    native.onmessage({ data: ready });
    socket.send(new ArrayBuffer(1024 * 1024));
    expect(native.send).toHaveBeenCalledTimes(64);
    expect(native.send.mock.calls.every(([frame]) => frame.byteLength === 16 * 1024)).toBe(true);
    socket.send(new ArrayBuffer(1));
    expect(native.close).toHaveBeenCalledOnce();
  });

  it('signals outbound backpressure via canSend/writable and wakes poll on ACK', () => {
    const { native, socket } = fixture();
    const onWritable = socket.onwritable = vi.fn();
    expect(socket.canSend(16 * 1024)).toBe(false);
    expect(socket.writable()).toBe(false);
    native.onmessage({ data: ready });
    expect(socket.canSend(1024 * 1024)).toBe(true);
    expect(socket.writable()).toBe(true);
    socket.send(new ArrayBuffer(1024 * 1024));
    expect(socket.canSend(32 * 1024)).toBe(false);
    expect(socket.writable()).toBe(false);
    expect(native.close).not.toHaveBeenCalled();
    // A partial ACK below the blocked request size must not spuriously wake the writer.
    native.onmessage({ data: JSON.stringify({ type: 'ack', bytes: 16 * 1024 }) });
    expect(socket.writable()).toBe(false);
    expect(onWritable).not.toHaveBeenCalled();
    // Once enough credit is freed for the blocked write, wake the writer once.
    native.onmessage({ data: JSON.stringify({ type: 'ack', bytes: 32 * 1024 }) });
    expect(socket.writable()).toBe(true);
    expect(onWritable).toHaveBeenCalledOnce();
    expect(socket.canSend(32 * 1024)).toBe(true);
    socket.send(new ArrayBuffer(32 * 1024));
    expect(native.close).not.toHaveBeenCalled();
  });

  it('keeps certificate hold and completion outside the WASM stream', () => {
    const { native, socket } = fixture();
    const onData = socket.onmessage = vi.fn();
    native.onmessage({ data: ready });
    socket.beginCertWait();
    socket.beginCertWait();
    expect(native.send).toHaveBeenCalledExactlyOnceWith('{"type":"cert_wait"}');
    native.onmessage({ data: '{"type":"cert_hold"}' });
    expect(socket.certHold).toBe(true);
    expect(onData).not.toHaveBeenCalled();
    socket.endCertWait();
    expect(native.send).toHaveBeenLastCalledWith('{"type":"cert_done"}');
  });
});
