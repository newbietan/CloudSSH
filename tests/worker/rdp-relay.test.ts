import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RDP_FRAME, RDP_WINDOW } from '../../src/rdp-schema';
import { RdpDirectDnsError } from '../../src/worker/rdp-direct-dns';
import { startRdpRelay } from '../../src/worker/rdp-relay';
import { openRdpTransport, type RdpTransport } from '../../src/worker/rdp-transport';

vi.mock('../../src/worker/rdp-transport', () => ({ openRdpTransport: vi.fn() }));

const lease = '12345678-1234-1234-1234-123456789abc';
let disconnect: (() => void) | undefined;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  disconnect?.();
  disconnect = undefined;
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function relay({
  route = 'direct',
  optIn = true,
  idleMs = 0,
  fingerprint = 'ab'.repeat(32) as string | null,
  write = async () => {},
  certRotation = false,
  ticketHandshake = true,
  transportOverride,
}: {
  route?: 'direct' | 'tunnel';
  optIn?: boolean;
  idleMs?: number;
  fingerprint?: string | null;
  write?: RdpTransport['write'];
  certRotation?: boolean;
  ticketHandshake?: boolean;
  transportOverride?: () => Promise<RdpTransport>;
} = {}) {
  const ws = Object.assign(new EventTarget(), { accept: vi.fn(), send: vi.fn(), close: vi.fn() });
  vi.stubGlobal('WebSocketPair', class { 0 = {}; 1 = ws; });
  vi.stubGlobal('Response', class {});
  let deliver!: Parameters<RdpTransport['read']>[0];
  let endRead!: () => void;
  const tcpWrite = vi.fn(write);
  const closeTransport = vi.fn(() => endRead?.());
  if (transportOverride) {
    vi.mocked(openRdpTransport).mockImplementationOnce(transportOverride);
  } else {
    vi.mocked(openRdpTransport).mockResolvedValueOnce({
      read: fn => { deliver = fn; return new Promise(resolve => { endRead = resolve; }); },
      write: tcpWrite,
      close: closeTransport,
    });
  }
  const renew = vi.fn(async () => true);
  const release = vi.fn(async () => {});
  const desktopReady = vi.fn(async () => true);
  startRdpRelay({
    renew,
    idleMs,
    desktopReady,
    release,
    claim: async () => ({
      id: lease,
      profile: {
        id: lease, name: 'fixture', host: 'fixture.invalid', port: 53389, route,
        tags: [], revision: 1, fingerprint, hasLogin: true, hasAccessToken: false,
      },
    }),
  });
  const send = (data: string | ArrayBuffer) => ws.dispatchEvent(new MessageEvent('message', { data }));
  const ctl = (msg: object) => send(JSON.stringify(msg));
  const controls = () => ws.send.mock.calls.flatMap(([m]) => (typeof m === 'string' ? [JSON.parse(m)] : []));
  const samples = () => controls().filter(m => m.type === 'binding_return');
  disconnect = () => ws.dispatchEvent(new Event('close'));
  if (ticketHandshake) {
    ctl({ type: 'ticket', ticket: 'a'.repeat(64), ...(optIn ? { bindingReturn: true } : {}), ...(certRotation ? { certRotation: true } : {}) });
    await vi.advanceTimersByTimeAsync(0);
  }
  return {
    input: (bytes: number) => send(new ArrayBuffer(bytes)),
    read: (bytes: number) => deliver(new Uint8Array(bytes)),
    watch: (bytes: number) => ctl({ type: 'binding_watch', bytes }),
    endRead: () => endRead?.(),
    ctl, controls, samples, tcpWrite, closeTransport, renew, release, desktopReady, ws,
  };
}

describe('RDP relay binding-return sampling & ACK coalescing', () => {
  it('samples only a matching write on normal renewals; old payload and controls do not count or extend idle', async () => {
    const r = await relay({ idleMs: 16_000 });
    expect(r.controls()[0].bindingReturn).toBe(true);
    r.input(5); await vi.advanceTimersByTimeAsync(0); await r.read(8);
    r.ctl({ type: 'ack', bytes: 8 }); r.input(16);
    r.watch(5); r.watch(500); r.watch(21); r.watch(21);
    await vi.advanceTimersByTimeAsync(0); await r.read(0);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(r.samples()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.samples()).toEqual([{ type: 'binding_return', bytes: 21, state: 'no_read', seconds: 15 }]);
    expect(r.renew).toHaveBeenCalledTimes(2);
    expect(r.tcpWrite.mock.calls.map(([value]) => value.length)).toEqual([5, 16]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.ws.close).toHaveBeenCalledWith(1000, 'idle_timeout');
  });

  it('retains a fast return before watch/write ACK, but reports only after write completes', async () => {
    let finishWrite!: () => void;
    const r = await relay({ write: () => new Promise(resolve => { finishWrite = resolve; }) });
    r.input(9); await vi.advanceTimersByTimeAsync(0);
    await r.read(7); r.ctl({ type: 'ack', bytes: 7 }); r.watch(9);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.samples()).toEqual([]);
    finishWrite(); await vi.advanceTimersByTimeAsync(15_000);
    expect(r.samples()).toEqual([{ type: 'binding_return', bytes: 9, state: 'forwarded', seconds: 30 }]);
  });

  it.each(['before', 'after'] as const)('does not retag a read made %s the binding write while waiting for credit', async when => {
    const r = await relay();
    await r.read(RDP_WINDOW);
    const old = when === 'before' ? r.read(17) : undefined;
    r.input(11); await vi.advanceTimersByTimeAsync(0); r.watch(11);
    const pending = old ?? r.read(17);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.samples().at(-1)?.state).toBe(old ? 'prior_window' : 'read_window');
    r.ctl({ type: 'ack', bytes: RDP_WINDOW }); await pending;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(r.samples().at(-1)?.state).toBe(old ? 'no_read' : 'forwarded');
  });

  it.each(['tunnel', 'old client', 'no watch', 'first frame', 'unmatched'] as const)('sends no return samples for %s', async mode => {
    const r = await relay({ route: mode === 'tunnel' ? 'tunnel' : 'direct', optIn: mode !== 'old client' });
    r.input(4);
    if (mode !== 'no watch') r.watch(mode === 'unmatched' ? 9 : 4);
    if (mode === 'first frame') r.ctl({ type: 'desktop_ready' });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(r.samples()).toEqual([]); expect(r.tcpWrite).toHaveBeenCalledTimes(1);
  });

  it.each(['lease rejected', 'ended during renewal'] as const)('does not publish a sample when %s', async mode => {
    const r = await relay();
    r.input(4); r.watch(4);
    let settle!: (ok: boolean) => void;
    r.renew.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    await vi.advanceTimersByTimeAsync(15_000);
    if (mode === 'ended during renewal') disconnect!();
    settle(mode === 'ended during renewal'); await vi.advanceTimersByTimeAsync(0);
    expect(r.samples()).toEqual([]);
    expect(r.ws.close).toHaveBeenCalledTimes(1);
  });

  it('prevents replay rearming and coalesces small ACKs while flushing bursts/watch immediately', async () => {
    const r = await relay(); r.input(4); r.watch(4);
    await vi.advanceTimersByTimeAsync(21_000); r.watch(4);
    await vi.advanceTimersByTimeAsync(44_000); r.watch(4);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.samples().map(({ seconds }) => seconds)).toEqual([15, 30, 45, 60]);

    const t = await relay({ route: 'tunnel', optIn: false });
    const acks = () => t.controls().filter(m => m.type === 'ack').map(m => m.bytes);
    t.input(100); t.input(200);
    await vi.advanceTimersByTimeAsync(0);
    expect(acks()).toEqual([]);
    await vi.advanceTimersByTimeAsync(12);
    expect(acks()).toEqual([300]);
    for (let i = 0; i < 4; i++) t.input(RDP_FRAME);
    await vi.advanceTimersByTimeAsync(0);
    expect(acks()).toEqual([300, 300 + 4 * RDP_FRAME]);

    const d = await relay({ route: 'direct', optIn: true });
    d.input(64);
    await vi.advanceTimersByTimeAsync(0);
    expect(d.controls().filter(m => m.type === 'ack')).toEqual([]);
    d.watch(64);
    expect(d.controls().filter(m => m.type === 'ack')).toEqual([{ type: 'ack', bytes: 64 }]);
  });
});

describe('RDP relay RTT, errors & certificate confirmation holds', () => {
  it('rate-limits relay pong without entering transport or extending user idle time', async () => {
    const r = await relay({ optIn: false, idleMs: 2000, fingerprint: null });
    expect(r.ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'ready', lease, desktopReport: true }));
    r.ctl({ type: 'ping', id: 1 }); r.ctl({ type: 'ping', id: 2 });
    expect(r.ws.send).toHaveBeenCalledTimes(2);
    expect(r.ws.send).toHaveBeenLastCalledWith('{"type":"pong","id":1}');
    await vi.advanceTimersByTimeAsync(1500);
    r.ctl({ type: 'ping', id: 3 });
    expect(r.ws.send).toHaveBeenLastCalledWith('{"type":"pong","id":3}');
    r.ctl({ type: 'desktop_ready' }); r.ctl({ type: 'desktop_ready' });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.desktopReady).toHaveBeenCalledExactlyOnceWith(lease);
    expect(r.ws.send).toHaveBeenLastCalledWith('{"type":"desktop_recorded"}');
    await vi.advanceTimersByTimeAsync(500);
    expect(r.ws.close).toHaveBeenCalledWith(1000, 'idle_timeout');
    expect(r.tcpWrite).not.toHaveBeenCalled();
    expect(r.release).toHaveBeenCalledWith(lease);
  });

  it.each([
    [new RdpDirectDnsError('direct_dns_failed'), 'direct_dns_failed'],
    [new RdpDirectDnsError('direct_dns_blocked'), 'direct_dns_blocked'],
    [new Error('do not expose upstream diagnostic'), 'upstream_unavailable'],
  ] as const)('releases a failed lease and exposes only fixed relay reason %s', async (error, reason) => {
    const r = await relay({
      optIn: false,
      fingerprint: null,
      transportOverride: async () => { throw error; },
    });
    expect(r.ws.close).toHaveBeenCalledExactlyOnceWith(1011, reason);
    expect(r.ws.send).not.toHaveBeenCalled();
    expect(r.renew).not.toHaveBeenCalled();
    expect(r.release).toHaveBeenCalledExactlyOnceWith(lease);
  });

  it.each([null, 'ab'.repeat(32)])('bounds EOF before cert_wait (saved %s) and keeps immediate close for older pinned clients', async fingerprint => {
    const r = await relay({
      optIn: false,
      fingerprint,
      certRotation: !!fingerprint,
      transportOverride: async () => ({
        read: async deliver => { await deliver(new Uint8Array(32)); },
        write: vi.fn(),
        close: vi.fn(),
      }),
    });
    expect(r.ws.send).toHaveBeenLastCalledWith('{"type":"cert_hold"}');
    expect(r.ws.close).not.toHaveBeenCalled();
    r.ctl({ type: 'cert_wait' });
    await vi.advanceTimersByTimeAsync(89_000);
    expect(r.ws.close).not.toHaveBeenCalled();
    r.ctl({ type: 'cert_wait' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.ws.close).toHaveBeenCalledExactlyOnceWith(1000, 'cert_timeout');
    expect(r.release).toHaveBeenCalledExactlyOnceWith(lease);

    if (fingerprint) {
      const legacy = await relay({
        optIn: false,
        fingerprint,
        certRotation: false,
        transportOverride: async () => ({
          read: async deliver => { await deliver(new Uint8Array(32)); },
          write: vi.fn(),
          close: vi.fn(),
        }),
      });
      expect(legacy.ws.close).toHaveBeenCalledExactlyOnceWith(1000, 'upstream_closed');
      expect(legacy.release).toHaveBeenCalledExactlyOnceWith(lease);
    }
  });

  it.each([
    'write rejects first',
    'read closes first',
    'write rejects before cert_wait',
    'lease ends while held',
    'write rejects after cert_done',
    'cert_wait never arrives',
  ] as const)('handles first-use certificate ordering: %s', async scenario => {
    let endRead!: () => void;
    let rejectWrite!: () => void;
    const write = vi.fn(() => new Promise<void>((_, reject) => { rejectWrite = () => reject(new Error('closed')); }));
    const closeTransport = vi.fn(() => rejectWrite());
    const r = await relay({
      optIn: false,
      idleMs: 2000,
      fingerprint: null,
      transportOverride: async () => ({
        read: async deliver => {
          await deliver(new Uint8Array(32));
          await new Promise<void>(resolve => { endRead = resolve; });
        },
        write,
        close: closeTransport,
      }),
    });
    r.input(16);
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledOnce();

    if (scenario !== 'write rejects before cert_wait' && scenario !== 'cert_wait never arrives') r.ctl({ type: 'cert_wait' });
    if (scenario === 'read closes first') {
      // Even if unacked TLS bytes sit for >30s with idleMs=2s, cert_wait pauses idle and renews lease.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(r.ws.close).not.toHaveBeenCalled();
      expect(r.renew).toHaveBeenCalledTimes(3);
    }
    if (scenario === 'write rejects after cert_done') r.ctl({ type: 'cert_done' });
    if (scenario === 'read closes first') endRead();
    else rejectWrite();
    await vi.advanceTimersByTimeAsync(0);
    if (scenario !== 'read closes first') endRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeTransport).toHaveBeenCalledOnce();

    const holds = () => r.ws.send.mock.calls.filter(([message]) => message === '{"type":"cert_hold"}');
    if (scenario === 'write rejects after cert_done') {
      expect(holds()).toHaveLength(0);
      expect(r.ws.close).toHaveBeenCalledExactlyOnceWith(1011, 'upstream_write_failed');
    } else {
      expect(holds()).toHaveLength(1);
      expect(r.ws.close).not.toHaveBeenCalled();
      expect(r.release).not.toHaveBeenCalled();
      r.input(16);
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledOnce();
      expect(r.ws.send).toHaveBeenLastCalledWith('{"type":"cert_hold"}');
      if (scenario === 'cert_wait never arrives') {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(r.ws.close).toHaveBeenCalledExactlyOnceWith(1011, 'upstream_write_failed');
      } else if (scenario === 'lease ends while held') {
        r.renew.mockResolvedValueOnce(false);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(r.ws.close).toHaveBeenCalledExactlyOnceWith(1000, 'lease_ended');
      } else {
        if (scenario === 'write rejects before cert_wait') r.ctl({ type: 'cert_wait' });
        r.ctl({ type: 'cert_done' });
        expect(r.ws.close).toHaveBeenCalledExactlyOnceWith(1000, 'cert_reconnect');
      }
    }
    expect(r.release).toHaveBeenCalledExactlyOnceWith(lease);
  });
});
