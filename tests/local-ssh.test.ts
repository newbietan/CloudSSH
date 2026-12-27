import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localAddress, LOCAL_ORIGIN } from '../src/local-protocol';
import { canCheckLocalSilently, localDeviceReady, resetLocalAccess } from '../frontend/src/local-access';
import { localUpdateState, supportsLocalDevice } from '../frontend/src/local-platform';
import { RouteQuality } from '../frontend/src/route-quality';
import { LocalAgentClient } from '../frontend/src/agent/local-agent-client';
import type { SessionSocket } from '../frontend/src/local-session';
import { initRouteFrame } from '../frontend/src/route-frame';
import { SmartRouting } from '../frontend/src/smart-routing';
import type { ServerConfig } from '../frontend/src/server-list';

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

describe('Local Agent and direct route bridges', () => {
  afterEach(() => {
    resetLocalAccess();
    vi.unstubAllGlobals();
  });

  type Sample = {
    local: number;
    worker: number;
    timedOut: boolean;
    edge?: string;
    pairedEdge?: string;
  };
  type RouteIO = {
    frame: {
      open(dial?: boolean, checkOnly?: boolean, click?: MouseEvent): Promise<{ permit: string; marker: string }>;
      channel(action: string, permit: string): MessagePort;
    };
    measurePair(entry: {id: number}): Promise<Sample>;
    quality: RouteQuality;
    candidates: Map<number, { key: string }>;
  };

  it('checks only pinned public targets by default, without prompting or requiring local cards', async () => {
    const query = vi.fn();
    const probe = vi.fn(async () => new Response(null, { status: 204, headers: {
      'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'smart-route-v1',
    } }));
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, permissions: { query } });
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    vi.stubGlobal('fetch', probe);
    const row = { id: 1, host: 'ssh.example.com', port: 22, username: 'ops', auth_method: 'password',
      route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    for (const state of ['prompt', 'denied', 'granted']) {
      query.mockResolvedValue({ state });
      const lifetime = new AbortController();
      const rows: ServerConfig[] = [{ ...row, route_fingerprint: null }, { ...row, jump_server_id: 2 },
        { ...row, host: '192.168.1.1' }, { ...row, transport_type: 'cf_tunnel' as const }];
      const routing = SmartRouting.create('test', () => rows, lifetime.signal)!;
      try {
        await routing.refresh();
        expect(query).not.toHaveBeenCalled();
        rows.push(row);
        await routing.refresh();
        expect(query).toHaveBeenCalledOnce();
        if (state === 'granted') await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
        else expect(probe).not.toHaveBeenCalled();
        expect(await routing.connect(row)).toBeNull(); // old component never asks for authorization
      } finally {
        lifetime.abort();
        query.mockClear();
      }
    }
    expect(probe).toHaveBeenCalledWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
      method: 'HEAD', credentials: 'omit', redirect: 'error',
    }));
  });

  it('rechecks a confirmed Local UI despite split permission disagreement, never on a stale hint', async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
    const status = (state: PermissionState) => Object.assign(new EventTarget(), { state });
    const loopback = status('prompt');
    const legacy = status('granted');
    const lan = status('granted');
    const names = new Map([['loopback-network', loopback], ['local-network-access', legacy], ['local-network', lan]]);
    const query = async ({ name }: { name: string }) => {
      const item = names.get(name);
      if (!item) throw new TypeError('unsupported');
      return item;
    };
    const seen = new Map([['cloudssh_local_seen', 'true']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => seen.get(k), setItem: (k: string, v: string) => seen.set(k, v),
      removeItem: (k: string) => seen.delete(k),
    });
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, permissions: { query } });
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    const row = { id: 27, host: 'ssh.example.com', username: 'user', port: 22, auth_method: 'password',
      route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    const probe = vi.fn(async () => new Response(null, { status: 204, headers: {
      'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'site-trust-v1',
    } }));
    vi.stubGlobal('fetch', probe);
    const routing = SmartRouting.create('test', () => [row], lifetime.signal, true)!;
    try {
      await routing.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).not.toHaveBeenCalled(); // prompt / granted / granted plus a prior tab hint
      expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({
        reason: 'loopback-network-prompt', retrySeconds: 60,
      }));
      localDeviceReady();
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledExactlyOnceWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
        method: 'HEAD', credentials: 'omit', redirect: 'error', cache: 'no-store',
      }));
      expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({ reason: 'no-permit' }));
      expect(await routing.connect(row)).toBeNull(); // readiness is never a site grant
      expect(probe).toHaveBeenCalledOnce();
      loopback.state = 'denied';
      loopback.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledOnce();
      expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({ reason: 'loopback-network-denied' }));
      loopback.state = 'prompt';
      expect(await canCheckLocalSilently()).toBe(false);
      localDeviceReady();
      legacy.state = 'denied';
      expect(await canCheckLocalSilently()).toBe(false);
      legacy.state = 'granted';
      expect(await canCheckLocalSilently()).toBe(false);
      loopback.state = 'granted';
      loopback.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledTimes(2); // permission grant wakes the queue immediately
      lifetime.abort();
      loopback.state = 'prompt';
      localDeviceReady();
      expect(await canCheckLocalSilently()).toBe(true);
      lan.state = 'denied';
      expect(await canCheckLocalSilently()).toBe(false);
      names.clear();
      expect(await canCheckLocalSilently()).toBe(false);
      localDeviceReady();
      expect(await canCheckLocalSilently()).toBe(true); // no Permissions API
    } finally {
      lifetime.abort();
      logs.mockRestore();
      vi.useRealTimers();
    }
  });

  it('allows a native permission request on a genuine Connect click only, even after a silent skip', async () => {
    vi.useFakeTimers();
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
    const click = { type: 'click', isTrusted: true } as MouseEvent;
    const userActivation = { isActive: true };
    const row = { id: 27, host: 'ssh.example.com', username: 'user', port: 22, auth_method: 'password',
      route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    try {
      for (const scenario of ['denied', 'dismissed', 'untrusted', 'approved']) {
        const lifetime = new AbortController();
        const loopback = scenario === 'denied' ? 'denied' : 'prompt';
        const query = async ({ name }: { name: string }) => ({
          state: name === 'loopback-network' ? loopback : 'granted',
        });
        vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, userActivation, permissions: { query } });
        const probe = vi.fn(async () => {
          if (scenario === 'dismissed') throw new TypeError('Failed to fetch');
          const trusted = scenario === 'approved';
          return new Response(null, { status: 204, headers: {
            'X-CloudSSH-Local': 'embed-v1',
            'X-CloudSSH-Features': trusted ? 'site-trust-v1 smart-route-v3' : 'site-trust-v1',
            'X-CloudSSH-Route-Permit': trusted ? 'p'.repeat(43) : '',
          } });
        });
        vi.stubGlobal('fetch', probe);
        const routing = SmartRouting.create('test', () => [row], lifetime.signal, true)!;
        const io = routing as unknown as RouteIO;
        Object.assign(io.frame, { frame: { isConnected: true, remove() {} } });
        const pairs = vi.spyOn(io, 'measurePair').mockResolvedValue({ local: 15, worker: 160, timedOut: false });
        try {
          await routing.refresh();
          await vi.advanceTimersByTimeAsync(0);
          expect(await routing.connect(row)).toBeNull();
          expect(await routing.connect(row, { ...click, isTrusted: false } as MouseEvent)).toBeNull();
          userActivation.isActive = false;
          expect(await routing.connect(row, click)).toBeNull();
          userActivation.isActive = true;
          expect(probe).not.toHaveBeenCalled();
          expect(await routing.connect(row, click)).toBeNull();
          await vi.advanceTimersByTimeAsync(0);
          expect(probe).toHaveBeenCalledTimes(scenario === 'denied' ? 0 : 1);
          if (scenario !== 'denied') expect(probe).toHaveBeenCalledWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
            method: 'HEAD', credentials: 'omit', redirect: 'error', cache: 'no-store',
          }));
          expect(pairs).toHaveBeenCalledTimes(scenario === 'approved' ? 1 : 0);
          await vi.advanceTimersByTimeAsync(64000);
          if (scenario === 'approved') {
            expect(pairs).toHaveBeenCalledTimes(2); // continuing silently without the Local device UI
            expect(io.quality.prefer(io.candidates.get(row.id)!.key)).toBe(true);
          } else {
            expect(await routing.connect(row, click)).toBeNull();
            await vi.advanceTimersByTimeAsync(0);
            expect(probe).toHaveBeenCalledTimes(scenario === 'denied' ? 0 : 1);
            expect(pairs).not.toHaveBeenCalled();
          }
        } finally {
          lifetime.abort();
          resetLocalAccess();
        }
      }
    } finally {
      logs.mockRestore();
      vi.useRealTimers();
    }
  });

  it('prioritizes the clicked candidate, shares probes, and never treats the cache as a permit', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true });
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    const rows = [11, 12, 13].map(id => ({ id, host: `private-${id}.example.com`, port: 22,
      username: 'sensitive-user', auth_method: 'password', route_fingerprint: `SHA256:${'A'.repeat(43)}`,
    } as ServerConfig));
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      for (const debug of [false, true]) {
        const lifetime = new AbortController();
        const routing = SmartRouting.create('sensitive-account', () => rows, lifetime.signal, debug)!;
        // Replace only the two I/O boundaries. Real ranking, clocks, quality and connect policy.
        const io = routing as unknown as RouteIO;
        const checks = vi.spyOn(io.frame, 'open').mockImplementation(async dial => {
          if (dial) throw new Error('secret-permit'); // trust withdrawn between probes and dial
          return { permit: 'secret-permit', marker: 'secret-local' };
        });
        const sample = { local: 20, worker: 200, timedOut: false };
        const pairs = vi.spyOn(io, 'measurePair').mockResolvedValue(sample);
        try {
          await routing.refresh();
          await vi.advanceTimersByTimeAsync(0);
          expect(pairs.mock.calls.map(([entry]) => entry.id)).toEqual([11]);
          expect(await routing.connect(rows[2])).toBeNull();
          expect(pairs).toHaveBeenCalledOnce(); // no click bypass of global budget
          await vi.advanceTimersByTimeAsync(8000);
          expect(pairs.mock.calls.map(([entry]) => entry.id)).toEqual([11, 13]);
          let complete!: (pair: Sample) => void;
          const second = new Promise<Sample>(resolve => { complete = resolve; });
          pairs.mockImplementation(async entry => entry.id === 13 ? second : sample);
          await vi.advanceTimersByTimeAsync(64000);
          expect(pairs.mock.calls.map(([entry]) => entry.id)).toEqual([11, 13, 12, 11, 13]);
          const decision = routing.connect(rows[2]);
          complete({ local: 29, worker: 201, timedOut: false });
          expect(await decision).toBeNull();
          expect(checks).toHaveBeenLastCalledWith(true, false, undefined);
          expect(pairs).toHaveBeenCalledTimes(5);
          if (debug) {
            expect(logs).toHaveBeenCalledWith('[CloudSSH route]', expect.objectContaining({
              event: 'probe', route: 'local', localMs: 29, workerMs: 201, reason: 'clear-gain',
            }));
            expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({
              event: 'connect', route: 'worker', reason: 'unavailable',
            }));
            expect(JSON.stringify(logs.mock.calls)).not.toMatch(/secret|sensitive|private-|SHA256|serverId/);
          } else expect(logs).not.toHaveBeenCalled();
        } finally {
          lifetime.abort();
        }
      }
    } finally {
      logs.mockRestore();
      vi.useRealTimers();
    }
  });

  it('detects split tunnels and edge exits without changing the probe budget or reusing a stale dial', async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
    const origin = 'https://ssh.example';
    const row = { id: 1122, host: 'private.example.org', port: 22, username: 'secret',
      auth_method: 'password', route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    const doc = Object.assign(new EventTarget(), { hidden: false, getElementById: () => null });
    const connection = Object.assign(new EventTarget(), { type: 'wifi' });
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, connection });
    vi.stubGlobal('location', { protocol: 'https:', origin });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', doc);
    const routing = SmartRouting.create('secret-account', () => [row], lifetime.signal, true)!;
    const io = routing as unknown as RouteIO;
    let local = 'L'.repeat(43);
    let edge = 'A'.repeat(43);
    let fast = false;
    const open = vi.spyOn(io.frame, 'open').mockImplementation(async () =>
      ({ permit: 'secret-permit', marker: local }));
    const probes = vi.spyOn(io, 'measurePair').mockImplementation(async () =>
      ({ local: fast ? 20 : 250, worker: 200, timedOut: false, edge, pairedEdge: edge }));
    const actions: string[] = [];
    const token = btoa(JSON.stringify({
      site: origin, serverId: row.id, host: row.host, port: row.port, fingerprint: row.route_fingerprint,
      username: row.username, authMethod: row.auth_method,
    })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const { action } = JSON.parse(String(init.body));
      actions.push(action);
      const headers = { 'X-CloudSSH-Network': edge };
      if (action === 'dial') return Response.json({ ticket: { payload: token } }, { headers });
      return new Response(null, { status: 204, headers });
    }));
    const postMessage = vi.fn();
    const channel = vi.spyOn(io.frame, 'channel').mockImplementation(() => {
      const port = { postMessage, close() {} } as unknown as MessagePort;
      void Promise.resolve().then(() => port.onmessage?.call(port, {
        data: { kind: 'nonce', device: 'device', nonce: 'nonce' }, ports: [],
      } as unknown as MessageEvent));
      return port;
    });
    try {
      await routing.refresh();
      const key = io.candidates.get(row.id)!.key;
      const stats = () => io.quality.diagnostics(key);
      const oldSession = routing.routeObserver(row.id, true)!;
      await vi.advanceTimersByTimeAsync(128000);
      expect(probes).toHaveBeenCalledTimes(3);
      expect(io.quality.due(key)).toBe(false); // a stable Worker winner for 15 minutes
      fast = true;
      edge = 'B'.repeat(43);
      await vi.advanceTimersByTimeAsync(64000);
      expect(actions).toEqual(['network']); // idle check, not another TCP measurement
      expect(probes).toHaveBeenCalledTimes(4); // newly due only after the change
      expect(stats()).toMatchObject({ samples: 1, localMs: 20 });
      oldSession.failure();
      expect(stats().retrySeconds).toBe(0); // an earlier session cannot penalize this path
      await vi.advanceTimersByTimeAsync(128000);
      expect(io.quality.decision(key).reason).toBe('stable-hold');

      local = 'M'.repeat(43); // only the local VPN interface changes
      expect(await routing.connect(row)).toBeNull();
      expect(channel).not.toHaveBeenCalled();
      expect(stats().samples).toBe(0);
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(59000);
      expect(probes).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(69000);
      expect(io.quality.prefer(key)).toBe(true);

      edge = 'C'.repeat(43); // the cloud path changes only at ticket issuance
      expect(await routing.connect(row)).toBeNull();
      expect(channel).toHaveBeenCalledOnce();
      expect(postMessage.mock.calls).toEqual([[{ kind: 'cancel' }]]);
      expect(actions).toContain('dial');
      expect(actions).not.toContain('authenticate');
      expect(stats()).toMatchObject({ samples: 0, retrySeconds: 0 });
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/secret|1122|private\.|A{43}|B{43}|C{43}|L{43}|M{43}/);
      for (const reason of ['local-path-changed', 'edge-path-changed']) {
        expect(logs).toHaveBeenCalledWith('[CloudSSH route]', expect.objectContaining({ reason }));
      }

      probes.mockResolvedValueOnce({ local: 21, worker: 201, timedOut: false, edge, pairedEdge: 'D'.repeat(43) });
      await vi.advanceTimersByTimeAsync(64000);
      expect(stats().samples).toBe(0); // switched in the middle of a pair
      doc.hidden = true;
      doc.dispatchEvent(new Event('visibilitychange'));
      open.mockClear();
      await vi.advanceTimersByTimeAsync(65000);
      expect(open).not.toHaveBeenCalled();
      doc.hidden = false;
      doc.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(stats().samples).toBe(1);
    } finally {
      lifetime.abort();
      logs.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('relays only cloud activity and clears it on drop or disposal (direct: %s)', direct => {
    const sockets: any[] = [];
    vi.stubGlobal('window', { location: { href: 'https://app.example/' } });
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1;
      readyState = 1;
      send = vi.fn();
      close = vi.fn();
      constructor(readonly url: string, readonly protocols?: string[]) { sockets.push(this); }
    });
    const setAgentActive = vi.fn();
    const local = {
      readyState: WebSocket.OPEN, setAgentActive,
      smartRoute: direct ? { routeKey: 'route', sessionId: 'session', agentToken: 'cap' } : undefined,
    } as unknown as SessionSocket;
    const client = new LocalAgentClient(local, () => '', vi.fn(), vi.fn());
    client.send('{"type":"agent_sync"}');
    expect(sockets).toHaveLength(0);
    client.send('{"type":"agent_start","message":"Inspect"}');
    const ws = sockets[0];
    expect(ws.url).toBe('wss://app.example/api/agent/local');
    expect(ws.protocols).toEqual(direct ? ['cloudssh-agent-v1', 'route.cap'] : undefined);
    ws.onopen();
    const receive = (data: object) => ws.onmessage({ data: JSON.stringify(data) });
    receive({ type: 'agent_frame', subType: 'thinking' });
    receive({ type: 'agent_activity', active: 'yes' });
    receive({ type: 'pong' });
    expect(setAgentActive).not.toHaveBeenCalled();
    receive({ type: 'agent_activity', active: true });
    receive({ type: 'agent_activity', active: false });
    receive({ type: 'agent_activity', active: true });
    if (direct) client.dispose();
    else ws.onclose({ code: 1006 });
    receive({ type: 'agent_activity', active: true });
    expect(setAgentActive.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it.each([
    ['host_key_invalid', 'identity', true], ['host_key_changed', 'identity', true],
    ['remote_closed', 'network', true], ['refused', 'network', false],
  ] as const)('reduces %s to a fixed pre-handoff failure', (event, reason, opened) => {
    const parent = { postMessage: vi.fn() };
    const subscribe = vi.fn();
    vi.stubGlobal('location', { origin: LOCAL_ORIGIN, pathname: '/route' });
    vi.stubGlobal('document', { referrer: 'https://app.example/' });
    vi.stubGlobal('window', { parent, top: parent, isSecureContext: true, addEventListener: subscribe });
    let engine!: { onmessage: (event: { data: object }) => void };
    vi.stubGlobal('Worker', class {
      onmessage = vi.fn();
      terminate = vi.fn();
      constructor() { engine = this; }
    });
    initRouteFrame();
    const port = { postMessage: vi.fn(), close: vi.fn() };
    subscribe.mock.calls[0][1]({ source: parent, origin: 'https://app.example', ports: [port], data: { action: 'dial', permit: 'x'.repeat(43) } });
    if (opened) {
      engine.onmessage({ data: { kind: 'route_connected' } });
      engine.onmessage({ data: { kind: 'data', channel: 0, data: JSON.stringify({
        type: 'error', event, message: 'private details', params: { fingerprint: 'private key info' },
      }) } });
      engine.onmessage({ data: { kind: 'close', channel: 0, code: 1000 } });
    } else engine.onmessage({ data: { kind: 'failed', reason: event } });
    const calls = opened ? [[{ kind: 'connected' }]] : [];
    expect(port.postMessage.mock.calls).toEqual([...calls, [{ kind: 'failed', reason, opened }]]);
  });
});

describe('RouteQuality', () => {
  const minute = 60_000;
  let quality: RouteQuality;
  beforeEach(async () => {
    vi.useFakeTimers();
    quality = new RouteQuality('test');
    await quality.load(); // No IndexedDB in Node: exercise the memory fallback.
  });
  afterEach(() => {
    quality.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function wins() {
    for (let i = 0; i < 3; i++) {
      if (i) vi.advanceTimersByTime(minute);
      expect(quality.due('a')).toBe(true);
      quality.recordPair('a', 85, 100);
      quality.recordPair('a', 85, 100);
      expect(quality.prefer('a')).toBe(i === 2);
    }
  }

  it('requires independent wins, then rechecks every 15m and holds for 30m', () => {
    wins();
    vi.advanceTimersByTime(15 * minute - 1);
    expect(quality.due('a')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(quality.due('a')).toBe(true);
    quality.recordPair('a', 120, 100);
    expect(quality.prefer('a')).toBe(true);
    vi.advanceTimersByTime(15 * minute);
    expect(quality.prefer('a')).toBe(false);
  });

  it('confirms clear gains in two independent rounds and requires reliable timeout evidence', () => {
    for (const [index, local] of [20, 29, 20].entries()) {
      quality.recordPair('fast', local, index === 1 ? 201 : 200);
      quality.recordPair('fast', 21, 190); // repeated observation in the same minute
      quality.recordPair('slow', 300, null, true);
      quality.recordPair('timeout', local, null, true);
      quality.recordPair('unknown', local, null);
      quality.recordPair('mixed', local, index === 1 ? null : 200, index === 1);
      expect(quality.prefer('fast')).toBe(index >= 1);
      expect(quality.prefer('timeout')).toBe(index === 2);
      expect(quality.prefer('mixed')).toBe(index === 2);
      expect(quality.prefer('unknown')).toBe(false);
      expect(quality.prefer('slow')).toBe(false);
      vi.advanceTimersByTime(minute);
    }
    expect(quality.due('fast')).toBe(false);
    expect(quality.due('unknown')).toBe(true);
    expect(quality.diagnostics('timeout')).toMatchObject({ workerMs: null, workerTimeout: true });
  });

  it('rejects small, jittery and unpaired wins; compares passive data only like-for-like', () => {
    for (const local of [40, 80, 40]) {
      quality.recordPair('small', 31, 40);
      quality.recordPair('relative', 86, 100);
      quality.recordPair('jitter', local, 100);
      quality.recordPair('timeout', 20, null);
      quality.sample('a', 'local', 500);
      quality.sample('rtt', 'local', 500);
      quality.sample('rtt', 'worker', 100);
      quality.transfer('rate', 'local', 300_000, 1000);
      quality.transfer('rate', 'worker', 1_000_000, 1000);
      quality.recordPair('rtt', 50, 100);
      quality.recordPair('rate', 85, 100);
      vi.advanceTimersByTime(minute);
    }
    wins(); // One-sided SSH RTT is not evidence against paired banner times.
    for (const key of ['small', 'relative', 'jitter', 'timeout', 'rtt', 'rate']) {
      expect(quality.prefer(key), key).toBe(false);
    }
  });

  it('immediately cools down local failures and requires fresh wins', () => {
    wins();
    for (const wait of [1, 2, 4, 8, 15, 15]) {
      quality.recordPair('a', null, 100);
      expect(quality.prefer('a')).toBe(false);
      quality.failure('a', 'local'); // duplicate failure does not compound backoff
      vi.advanceTimersByTime(wait * minute - 1);
      expect(quality.due('a')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(quality.due('a')).toBe(true);
    }
    wins();
    quality.failure('a', 'local');
    expect(quality.diagnostics('a').retrySeconds).toBe(60);
    expect(quality.prefer('a')).toBe(false);
  });

  it('expires old probes independently of RTT and invalidates removed or offline routes', () => {
    wins();
    vi.stubGlobal('navigator', { onLine: false });
    expect(quality.due('a')).toBe(false);
    expect(quality.prefer('a')).toBe(false);
    vi.unstubAllGlobals();
    vi.advanceTimersByTime(120 * minute);
    quality.sample('a', 'local', 5);
    expect(quality.prefer('a')).toBe(false);
    wins();
    quality.retain(['b']);
    expect(quality.prefer('a')).toBe(false);
    wins();
    quality.resetNetwork();
    expect(quality.prefer('a')).toBe(false);
  });
});
