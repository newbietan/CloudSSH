import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localAddress, LOCAL_ORIGIN } from '../src/local-protocol';
import {
  canCheckLocalSilently,
  enableSmartRouting,
  isSmartRoutingDisabled,
  localDeviceReady,
  probeLocal,
  resetLocalAccess,
} from '../frontend/src/local-access';
import { localUpdateState, supportsLocalDevice } from '../frontend/src/local-platform';
import { checkRouteAccess } from '../frontend/src/route-access';
import { latencyStats, RouteQuality } from '../frontend/src/route-quality';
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
      open(dial?: boolean, checkOnly?: boolean): Promise<{ permit: string; marker: string }>;
      channel(action: string, permit: string): MessagePort;
    };
    measurePair(entry: {id: number}, permit: string, progress: { localDone: boolean }): Promise<Sample>;
    quality: RouteQuality;
    candidates: Map<number, { key: string }>;
  };

  // A prior legitimate Local UI check can establish that Local exists, but
  // never grants the current browser permission or a fresh route permit.
  async function detectedLocal() {
    const previous = globalThis.fetch;
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204, headers: {
      'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'site-trust-v1 smart-route-v3',
      'X-CloudSSH-Site-Request': 's'.repeat(43), 'X-CloudSSH-Route-Permit': 'p'.repeat(43),
    } }));
    try {
      await probeLocal(new AbortController().signal);
    } finally {
      vi.stubGlobal('fetch', previous);
    }
  }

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
    for (const state of ['prompt', 'denied', 'granted', 'missing']) {
      query.mockResolvedValue({ state: state === 'missing' ? 'granted' : state });
      if (state === 'missing') probe.mockRejectedValueOnce(new TypeError('Local not running'));
      probe.mockClear();
      const lifetime = new AbortController();
      const rows: ServerConfig[] = [{ ...row, route_fingerprint: null }, { ...row, jump_server_id: 2 },
        { ...row, host: '192.168.1.1' }, { ...row, transport_type: 'cf_tunnel' as const }];
      const routing = SmartRouting.create('test', () => rows, lifetime.signal)!;
      const guide = vi.fn(async () => 'continue' as const);
      routing.onAccessNeeded = guide;
      try {
        await routing.refresh();
        expect(query).not.toHaveBeenCalled();
        rows.push(row);
        await routing.refresh();
        expect(query).toHaveBeenCalledOnce();
        if (state === 'granted' || state === 'missing') await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
        else expect(probe).not.toHaveBeenCalled();
        expect(await routing.connect(row, { type: 'click', isTrusted: true } as MouseEvent)).toBeNull();
        expect(guide).not.toHaveBeenCalled(); // old or missing components never ask
      } finally {
        lifetime.abort();
        query.mockClear();
      }
    }
    expect(probe).toHaveBeenCalledWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
      method: 'HEAD', credentials: 'omit', redirect: 'error',
    }));
  });

  it('enables silently after live loopback proof while ignoring LAN-only grants and honoring denials', async () => {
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
      'X-CloudSSH-Site-Request': 'r'.repeat(43),
    } }));
    vi.stubGlobal('fetch', probe);
    const routing = SmartRouting.create('test', () => [row], lifetime.signal, true)!;
    try {
      await routing.refresh();
      await vi.advanceTimersByTimeAsync(0);
      // Edge can report the old alias as granted when only LAN was allowed; do not probe without live loopback proof.
      expect(probe).not.toHaveBeenCalled();
      expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({
        reason: 'loopback-network-prompt', retrySeconds: 60,
      }));
      // Once Local Devices proves 127.0.0.1 is reachable in this page, smart routing wakes even if loopback stays 'prompt'.
      localDeviceReady();
      await vi.advanceTimersByTimeAsync(0);
      expect(await canCheckLocalSilently()).toBe(true);
      expect(probe).toHaveBeenCalledExactlyOnceWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
        method: 'HEAD', credentials: 'omit', redirect: 'error', cache: 'no-store',
      }));
      expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({ reason: 'no-permit' }));
      expect(await routing.connect(row)).toBeNull(); // readiness is never a site grant
      expect(probe).toHaveBeenCalledOnce();
      // Explicit loopback denial always wins and clears the live observation.
      loopback.state = 'denied';
      loopback.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledOnce();
      expect(await canCheckLocalSilently()).toBe(false);
      expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({ reason: 'loopback-network-denied' }));
      // LAN denial affects the legacy alias, not loopback.
      lan.state = legacy.state = 'denied';
      loopback.state = 'granted';
      loopback.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledTimes(2);
      // Returning to 'prompt' invalidates prior observation until proven again in this page.
      loopback.state = 'prompt';
      loopback.dispatchEvent(new Event('change'));
      expect(await canCheckLocalSilently()).toBe(false);
      localDeviceReady();
      expect(await canCheckLocalSilently()).toBe(true);
      lifetime.abort();
      names.delete('loopback-network');
      expect(await canCheckLocalSilently()).toBe(false); // legacy is denied, clearing observation
      legacy.state = 'granted';
      expect(await canCheckLocalSilently()).toBe(true); // legacy-only browser
      names.clear();
      expect(await canCheckLocalSilently()).toBe(false);
      localDeviceReady();
      expect(await canCheckLocalSilently()).toBe(true); // observed in this page, no Permissions API
    } finally {
      lifetime.abort();
      logs.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['missing', 'unsupported', 'denied', 'stale', 'uninstalled'] as const)(
    'uses Worker without prompting when Local is not known to be present (%s)', async state => {
      vi.useFakeTimers();
      const lifetime = new AbortController();
      const row = { id: 27, host: 'ssh.example.com', username: 'user', port: 22, auth_method: 'password',
        route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
      const query = async () => {
        if (state === 'unsupported') throw new TypeError('unsupported');
        return { state: state === 'denied' ? 'denied' : 'prompt' };
      };
      vi.stubGlobal('location', { protocol: 'https:' });
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
      vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, permissions: { query } });
      vi.stubGlobal('sessionStorage', { getItem: () => state === 'stale' ? 'true' : null, removeItem() {} });
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      });
      const fetch = vi.fn().mockRejectedValue(new TypeError('Local unavailable'));
      vi.stubGlobal('fetch', fetch);
      if (state === 'uninstalled') {
        await detectedLocal();
        await expect(probeLocal(lifetime.signal)).rejects.toThrow();
        fetch.mockClear();
      }
      const routing = SmartRouting.create('test', () => [row], lifetime.signal)!;
      const guide = vi.fn(async () => 'continue' as const);
      routing.onAccessNeeded = guide;
      try {
        await routing.refresh();
        const click = { type: 'click', isTrusted: true } as MouseEvent;
        expect(await routing.connect(row, click)).toBeNull();
        await vi.advanceTimersByTimeAsync(64000);
        expect(await routing.connect(row, click)).toBeNull();
        expect(guide).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        lifetime.abort();
        vi.useRealTimers();
      }
    }
  );

  it.each(['fresh', 'cooldown', 'inconclusive', 'busy', 'budget'] as const)(
    'probes directly on an active click after reload, falling back to guidance only if browser suppresses prompt (%s)', async state => {
      vi.useFakeTimers();
      const lifetime = new AbortController();
      const row = { id: 27, host: 'ssh.example.com', username: 'user', port: 22, auth_method: 'password',
        route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
      const click = { type: 'click', isTrusted: true } as MouseEvent;
      const activation = { isActive: true };
      const storage = new Map<string, string>([['cloudssh_local_present', 'true']]);
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      });
      vi.stubGlobal('location', { protocol: 'https:' });
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
      vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, userActivation: activation,
        permissions: { query: async () => ({ state: 'prompt' }) } });
      const probe = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      vi.stubGlobal('fetch', probe);
      const routing = SmartRouting.create('test', () => [row], lifetime.signal)!;
      const io = routing as unknown as RouteIO;
      const guide = vi.fn(async () => 'continue' as const);
      routing.onAccessNeeded = guide;
      try {
        await routing.refresh();
        await vi.advanceTimersByTimeAsync(0);
        const key = io.candidates.get(row.id)!.key;
        if (state === 'cooldown') io.quality.recordPair(key, 100, 102, false);
        if (state === 'inconclusive') {
          io.quality.recordPair(key, 100, 102, false);
          await vi.advanceTimersByTimeAsync(64000);
        }
        if (state === 'busy') Object.assign(io, { measuring: { progress: { localDone: false } } });
        if (state === 'budget') Object.assign(io, { nextProbe: Date.now() + 1000 });
        await routing.connect(row, { ...click, isTrusted: false } as MouseEvent);
        activation.isActive = false;
        await routing.connect(row, click);
        activation.isActive = true;
        expect(guide).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
        expect(await routing.connect(row, click)).toBeNull();
        expect(await routing.connect(row, click)).toBeNull();
        expect(probe).toHaveBeenCalledOnce();
        expect(guide).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
        expect(storage.has('cloudssh_local_present')).toBe(false);
      } finally {
        lifetime.abort();
        vi.useRealTimers();
      }
    }
  );

  it('probes directly on a genuine Connect click after reload across native prompt outcomes', async () => {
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
      for (const scenario of ['denied', 'user-blocks-native', 'dismissed', 'untrusted', 'prompt-passthrough', 'approved', 'grant-on-click'] as const) {
        const lifetime = new AbortController();
        const storage = new Map<string, string>([['cloudssh_local_present', 'true']]);
        vi.stubGlobal('localStorage', {
          getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
          removeItem: (k: string) => storage.delete(k),
        });
        const loopback = Object.assign(new EventTarget(), {
          state: scenario === 'denied' ? 'denied' : 'prompt',
        });
        const query = async ({ name }: { name: string }) => {
          if (scenario === 'approved') {
            if (name !== 'local-network-access') throw new TypeError('unsupported');
            return loopback;
          }
          return name === 'loopback-network' ? loopback : { state: 'prompt' };
        };
        vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, userActivation, permissions: { query } });
        const granted = scenario === 'grant-on-click';
        const succeeds = scenario === 'approved' || scenario === 'prompt-passthrough' || granted;
        const probe = vi.fn(async () => {
          if (scenario === 'user-blocks-native') {
            loopback.state = 'denied';
            throw new TypeError('Failed to fetch');
          }
          if (scenario === 'dismissed') throw new TypeError('Failed to fetch');
          if (scenario === 'approved') loopback.state = 'granted';
          const trusted = scenario === 'approved' || scenario === 'prompt-passthrough' || (granted && probe.mock.calls.length <= 2);
          if (granted && loopback.state === 'prompt') {
            loopback.state = 'granted';
            loopback.dispatchEvent(new Event('change'));
          }
          return new Response(null, { status: 204, headers: {
            'X-CloudSSH-Local': 'embed-v1',
            'X-CloudSSH-Features': trusted ? 'site-trust-v1 smart-route-v3' : 'site-trust-v1',
            'X-CloudSSH-Route-Permit': trusted ? 'p'.repeat(43) : '',
            'X-CloudSSH-Site-Request': 's'.repeat(43),
          } });
        });
        vi.stubGlobal('fetch', probe);
        const routing = SmartRouting.create('test', () => [row], lifetime.signal, true)!;
        const guide = vi.fn(async () => 'continue' as const);
        routing.onAccessNeeded = guide;
        const io = routing as unknown as RouteIO;
        Object.assign(io.frame, { frame: { isConnected: true, remove() {} } });
        const pairs = vi.spyOn(io, 'measurePair').mockResolvedValue({
          local: 62, worker: granted ? 2283 : 160, timedOut: false,
        });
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
          if (granted) {
            expect(guide).not.toHaveBeenCalled();
            expect(pairs).toHaveBeenCalledOnce();
            expect(probe).toHaveBeenCalledTimes(3); // direct check, measure, dial
            expect(logs).toHaveBeenCalledWith('[CloudSSH route]', expect.objectContaining({
              event: 'probe', route: 'local', samples: 1, reason: 'first-gain',
            }));
            expect(logs).toHaveBeenLastCalledWith('[CloudSSH route]', expect.objectContaining({
              event: 'connect', route: 'worker', reason: 'no-permit',
            }));
            continue;
          }
          if (scenario === 'dismissed') {
            expect(guide).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
          } else {
            expect(guide).not.toHaveBeenCalled();
          }
          expect(probe).toHaveBeenCalledTimes(scenario === 'denied' ? 0 : succeeds ? 2 : 1);
          if (scenario !== 'denied') expect(probe).toHaveBeenCalledWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
            method: 'HEAD', credentials: 'omit', redirect: 'error', cache: 'no-store',
          }));
          expect(pairs).toHaveBeenCalledTimes(succeeds ? 1 : 0);
          await vi.advanceTimersByTimeAsync(64000);
          if (succeeds) {
            // Both 'granted' and non-blocking 'prompt' continue silently in the background!
            expect(pairs).toHaveBeenCalledTimes(2);
            expect(io.quality.prefer(io.candidates.get(row.id)!.key)).toBe(true);
          } else {
            expect(await routing.connect(row, click)).toBeNull();
            await vi.advanceTimersByTimeAsync(0);
            if (scenario === 'untrusted') {
              // Browser access works; only site trust is missing, so rechecks stay silent and never measure.
              expect(probe.mock.calls.length).toBeGreaterThanOrEqual(2);
            } else {
              expect(probe).toHaveBeenCalledTimes(scenario === 'denied' ? 0 : 1);
            }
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

  it.each(['split', 'legacy', 'unsupported', 'passthrough'] as const)(
    'requests only the loopback permission from an active gesture (%s)', async mode => {
      const lifetime = new AbortController();
      const click = { type: 'click', isTrusted: true } as MouseEvent;
      const permission = Object.assign(new EventTarget(), { state: 'prompt' });
      const query = async ({ name }: { name: string }) => {
        if (mode === 'unsupported' || (mode === 'legacy' && name !== 'local-network-access'))
          throw new TypeError('unsupported');
        if (name !== 'loopback-network' && mode !== 'legacy') return { state: 'denied' };
        return permission;
      };
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('navigator', { onLine: true, userActivation: { isActive: true }, permissions: { query } });
      vi.stubGlobal('document', { hidden: false });
      vi.stubGlobal('location', { protocol: 'https:' });
      const head = vi.fn(async () => {
        if (mode !== 'passthrough') permission.state = 'granted';
        return new Response(null, { status: 204, headers: {
          'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'smart-route-v3',
          'X-CloudSSH-Route-Permit': 'a'.repeat(43),
        } });
      });
      vi.stubGlobal('fetch', head);
      try {
        expect(await canCheckLocalSilently()).toBe(false);
        const result = checkRouteAccess(lifetime.signal, click);
        if (mode !== 'unsupported') expect(head).toHaveBeenCalledOnce(); // same click, no intervening await
        expect(await result).toBe('ready');
        expect(await canCheckLocalSilently()).toBe(true);
        expect(head).toHaveBeenCalledExactlyOnceWith(`${LOCAL_ORIGIN}/`, expect.objectContaining({
          method: 'HEAD', credentials: 'omit', redirect: 'error', targetAddressSpace: 'loopback',
        }));
      } finally {
        lifetime.abort();
      }
    }
  );

  it('rejects stale activation, stays silent on denial or missing component, and reports browser block on prompt failure', async () => {
    const lifetime = new AbortController();
    const activation = { isActive: true };
    const click = { type: 'click', isTrusted: true } as MouseEvent;
    let state = 'prompt';
    const query = vi.fn(async () => ({ state }));
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('navigator', { userActivation: activation, onLine: true, permissions: { query } });
    const head = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', head);
    query.mockImplementationOnce(async () => { activation.isActive = false; return { state }; });
    expect(await checkRouteAccess(lifetime.signal, click)).toBe('browser');
    activation.isActive = true;
    state = 'denied';
    expect(await checkRouteAccess(lifetime.signal, click)).toBe('continue');
    expect(head).not.toHaveBeenCalled();
    state = 'prompt';
    expect(await checkRouteAccess(lifetime.signal, { ...click, isTrusted: false } as MouseEvent)).toBe('browser');
    expect(head).not.toHaveBeenCalled();
    // Native prompt suppressed while still 'prompt' -> 'browser' guidance.
    expect(await checkRouteAccess(lifetime.signal, click)).toBe('browser');
    expect(head).toHaveBeenCalledOnce();
    // Browser granted access during click, but Local is not running -> silent 'continue'.
    head.mockImplementationOnce(async () => { state = 'granted'; throw new TypeError('Local not running'); });
    expect(await checkRouteAccess(lifetime.signal, click)).toBe('continue');
    // User clicked Block on native prompt -> silent 'continue'.
    state = 'prompt';
    head.mockImplementationOnce(async () => { state = 'denied'; throw new TypeError('Blocked'); });
    expect(await checkRouteAccess(lifetime.signal, click)).toBe('continue');
    expect(await canCheckLocalSilently()).toBe(false);
    lifetime.abort();
  });

  it('waits for the actual user to answer a native prompt before choosing a transport', async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const click = { type: 'click', isTrusted: true } as MouseEvent;
    const row = { id: 18, host: 'server.example.org', port: 22, username: 'ops', auth_method: 'password',
      route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    const storage = new Map<string, string>([['cloudssh_local_present', 'true']]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    const permission = Object.assign(new EventTarget(), { state: 'prompt' });
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true,
      permissions: { query: async () => permission } });
    let native!: () => void;
    const asked = new Promise<void>(resolve => { native = resolve; });
    const head = vi.fn(async () => {
      if (permission.state === 'prompt') {
        native();
        await new Promise(resolve => setTimeout(resolve, 3200));
        permission.state = 'granted';
        permission.dispatchEvent(new Event('change'));
      }
      return new Response(null, { status: 204, headers: {
        'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Features': 'smart-route-v3',
        'X-CloudSSH-Route-Permit': 'r'.repeat(43),
      } });
    });
    vi.stubGlobal('fetch', head);
    const routing = SmartRouting.create('test', () => [row], lifetime.signal)!;
    const guide = vi.fn(async () => 'continue' as const);
    routing.onAccessNeeded = guide;
    const io = routing as unknown as RouteIO;
    Object.assign(io.frame, { frame: { isConnected: true, remove() {} } });
    const probes = vi.spyOn(io, 'measurePair').mockResolvedValue({ local: 125, worker: 1082, timedOut: false });
    const channel = vi.spyOn(io.frame, 'channel').mockImplementation(() => {
      const port = { postMessage() {}, close() {} } as unknown as MessagePort;
      queueMicrotask(() => port.onmessage?.call(port, {
        data: { kind: 'failed', reason: 'network' }, ports: [],
      } as unknown as MessageEvent));
      return port;
    });
    try {
      await routing.refresh();
      await vi.advanceTimersByTimeAsync(0);
      const settled = vi.fn();
      const result = routing.connect(row, click).then(settled);
      await asked;
      await vi.advanceTimersByTimeAsync(3199);
      expect(settled).not.toHaveBeenCalled();
      expect(probes).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(guide).not.toHaveBeenCalled();
      expect(probes).toHaveBeenCalledOnce();
      expect(head).toHaveBeenCalledTimes(3);
      expect(channel).toHaveBeenCalledExactlyOnceWith('dial', 'r'.repeat(43));
    } finally {
      lifetime.abort();
      resetLocalAccess();
      vi.useRealTimers();
    }
  });

  it.each(['dismiss', 'disable', 'other-tab'] as const)('distinguishes a dismissed guide from a browser opt-out (%s)', async action => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const row = { id: 12, host: 'server.example.org', port: 22, username: 'ops', auth_method: 'password',
      route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    const click = { type: 'click', isTrusted: true } as MouseEvent;
    vi.stubGlobal('location', { protocol: 'https:' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    const permission = Object.assign(new EventTarget(), { state: 'prompt' });
    const query = vi.fn(async () => permission);
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, permissions: { query } });
    const storage = new Map<string, string>([['cloudssh_local_present', 'true']]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetch);
    const routing = SmartRouting.create('test', () => [row], lifetime.signal)!;
    const guide = vi.fn(async () => action === 'disable' ? 'disabled' as const : 'continue' as const);
    routing.onAccessNeeded = guide;
    try {
      await routing.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(guide).not.toHaveBeenCalled();
      expect(await routing.connect(row, click)).toBeNull();
      await vi.advanceTimersByTimeAsync(64000);
      expect(await routing.connect(row, click)).toBeNull();
      expect(guide).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
      expect(fetch).toHaveBeenCalledOnce();
      const key = 'cloudssh_smart_routing_disabled';
      if (action === 'dismiss') {
        expect(storage.has(key)).toBe(false);
        expect(SmartRouting.create('another-user', () => [row], lifetime.signal)).toBeDefined();
        return;
      }
      if (action === 'other-tab') {
        storage.set(key, 'true');
        window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: 'true' }));
      }
      expect(storage.get(key)).toBe('true');
      expect(isSmartRoutingDisabled()).toBe(true);
      query.mockClear();
      fetch.mockClear();
      permission.state = 'granted';
      permission.dispatchEvent(new Event('change'));
      window.dispatchEvent(new Event('focus'));
      await routing.refresh();
      await vi.advanceTimersByTimeAsync(64000);
      expect(await routing.connect(row, click)).toBeNull();
      expect(routing.routeObserver(row.id, false)).toBeUndefined();
      expect(SmartRouting.create('another-user', () => [row], lifetime.signal)).toBeUndefined();
      expect(query).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(guide).toHaveBeenCalledOnce();
      // Re-enabling clears the opt-out flag and lets a fresh SmartRouting instance start.
      enableSmartRouting();
      expect(isSmartRoutingDisabled()).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(SmartRouting.create('another-user', () => [row], lifetime.signal)).toBeDefined();
    } finally {
      lifetime.abort();
      resetLocalAccess();
      vi.useRealTimers();
    }
  });

  it.each(['prompt', 'denied', 'trust'] as const)(
    'rechecks a fresh permit after direct access and stays silent on explicit denial or untrusted site (%s)', async issue => {
      vi.useFakeTimers();
      const lifetime = new AbortController();
      const row = { id: 12, host: 'server.example.org', port: 22, username: 'ops', auth_method: 'password',
        route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
      const click = { type: 'click', isTrusted: true } as MouseEvent;
      let allowed = false;
      const query = async () => ({ state: allowed || issue === 'trust' ? 'granted' : issue });
      const storage = new Map<string, string>([['cloudssh_local_present', 'true']]);
      vi.stubGlobal('localStorage', {
        getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      });
      vi.stubGlobal('location', { protocol: 'https:' });
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
      vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true, permissions: { query } });
      const requests: string[] = [];
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        expect(init).toMatchObject({ method: 'HEAD', credentials: 'omit', redirect: 'error' });
        if (issue === 'prompt' && !allowed) {
          allowed = true;
          requests.push('native');
        } else {
          requests.push(allowed ? 'after' : 'before');
        }
        const trusted = issue !== 'trust';
        return new Response(null, { status: 204, headers: {
          'X-CloudSSH-Local': 'embed-v1', 'X-CloudSSH-Site-Request': 'r'.repeat(43),
          'X-CloudSSH-Features': trusted ? 'site-trust-v1 smart-route-v3' : 'site-trust-v1',
          'X-CloudSSH-Route-Permit': trusted ? (allowed ? 'a' : 'b').repeat(43) : '',
        } });
      });
      const routing = SmartRouting.create('test', () => [row], lifetime.signal)!;
      const io = routing as unknown as RouteIO;
      Object.assign(io.frame, { frame: { isConnected: true, remove() {} } });
      const pairs = vi.spyOn(io, 'measurePair').mockResolvedValue({ local: 64, worker: 1149, timedOut: false });
      const dial = vi.spyOn(io.frame, 'channel').mockImplementation(() => {
        const port = { postMessage() {}, close() {} } as unknown as MessagePort;
        queueMicrotask(() => port.onmessage?.call(port, {
          data: { kind: 'failed', reason: 'identity' }, ports: [],
        } as unknown as MessageEvent));
        return port;
      });
      const guide = vi.fn(async () => 'continue' as const);
      routing.onAccessNeeded = guide;
      try {
        await routing.refresh();
        await vi.advanceTimersByTimeAsync(0);
        await routing.connect(row, { type: 'click', isTrusted: false } as MouseEvent);
        expect(guide).not.toHaveBeenCalled();
        expect(requests).toEqual(issue === 'trust' ? ['before'] : []);
        if (issue === 'trust' || issue === 'denied') {
          expect(await routing.connect(row, click)).toBeNull();
          expect(guide).not.toHaveBeenCalled();
          expect(pairs).not.toHaveBeenCalled();
          expect(dial).not.toHaveBeenCalled();
          return;
        }
        // Direct click resolves access without a modal, rechecks fresh permits, and a subsequent identity failure is final.
        await expect(routing.connect(row, click)).rejects.toThrow();
        expect(guide).not.toHaveBeenCalled();
        expect(pairs).toHaveBeenCalledOnce();
        expect(requests).toEqual(['native', 'after', 'after']);
        expect(dial).toHaveBeenCalledExactlyOnceWith('dial', 'a'.repeat(43));
      } finally {
        lifetime.abort();
        resetLocalAccess();
        vi.useRealTimers();
      }
    }
  );

  it.each([
    { relay: 2283, local: 62, direct: true, deadline: 2283 },
    { relay: 6000, local: 62, direct: false, deadline: 4200 },
    { relay: 2283, local: 250, direct: false, deadline: 250 },
    // A previous 64/1149ms trial expired. The relay estimate excludes the
    // ticket round trip, but the click's wait includes both (350+1082ms).
    { relay: 1082, local: 125, direct: true, deadline: 1432, delay: 350, prior: true },
    { relay: 1082, local: 125, direct: true, deadline: 2482, delay: 1400, prior: true },
    { relay: 1082, local: 125, direct: false, deadline: 1200, delay: 350, prior: true, synthetic: true },
    { relay: 6000, local: 125, direct: false, deadline: 4200, delay: 350, prior: true },
  ])('uses a completed pair on the same click without waiting for another round: $local/$relay at $deadline', async ({
    relay, local, direct, deadline, delay = 0, prior = false, synthetic = false,
  }) => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const origin = 'https://ssh.example';
    const row = { id: 11, host: 'ssh.example.com', port: 22, username: 'test', auth_method: 'publickey',
      route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    vi.stubGlobal('location', { protocol: 'https:', origin });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true });
    const payload = btoa(JSON.stringify({
      site: origin, serverId: row.id, host: row.host, port: row.port, fingerprint: row.route_fingerprint,
      username: row.username, authMethod: row.auth_method,
    })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const routing = SmartRouting.create('test', () => [row], lifetime.signal)!;
    const io = routing as unknown as RouteIO;
    const calls: string[] = [];
    const dial = vi.spyOn(io.frame, 'open').mockImplementation(async isDial => {
      if (isDial) throw new Error('stop at the new permit check');
      return { permit: 'measure-only', marker: 'fixture' };
    });
    vi.spyOn(io.frame, 'channel').mockImplementation(() => {
      const emit = (data: unknown) => port.onmessage?.call(port, { data } as MessageEvent);
      const port: MessagePort = {
        postMessage: () => setTimeout(() => emit({ kind: 'sample', tcpMs: local, bannerMs: local }), local),
        close() {},
      } as unknown as MessagePort;
      void Promise.resolve().then(() => emit({ kind: 'nonce', nonce: 'n' }));
      return port;
    });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { action } = JSON.parse(String(init.body));
      calls.push(action);
      if (action === 'measure') {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        return Response.json({ ticket: { payload, signature: 's' } });
      }
      await new Promise(resolve => setTimeout(resolve, relay));
      return Response.json({ sample: { tcpMs: relay, bannerMs: relay }, processingMs: relay });
    });
    try {
      const doc = document as { hidden: boolean };
      doc.hidden = prior;
      await routing.refresh(); // join a background pair, or initiate the next round on click
      if (prior) {
        io.quality.recordPair(io.candidates.get(row.id)!.key, 64, 1149);
        await vi.advanceTimersByTimeAsync(121000);
        doc.hidden = false;
      }
      let joined!: () => void;
      const ready = new Promise<void>(resolve => { joined = resolve; });
      const evaluate = io.quality.pendingDecision.bind(io.quality);
      vi.spyOn(io.quality, 'pendingDecision').mockImplementation((...args) => {
        joined();
        return evaluate(...args);
      });
      const settled = vi.fn();
      const click = { type: 'click', isTrusted: !synthetic } as MouseEvent;
      const decision = routing.connect(row, click).then(settled);
      await ready; // the click joined the in-flight probe before advancing virtual time
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await decision;
      expect(settled).toHaveBeenCalledWith(null);
      expect(dial.mock.calls.filter(([isDial]) => isDial)).toHaveLength(direct ? 1 : 0);
      await vi.advanceTimersByTimeAsync(6500);
      expect(calls).toEqual(['measure', 'measurePair']);
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      lifetime.abort();
      vi.useRealTimers();
    }
  });

  describe('interactive route scheduling', () => {
    const click = { type: 'click', isTrusted: true } as MouseEvent;
    const rows = Array.from({ length: 14 }, (_, index) => ({
      id: index + 1, host: `saved-${index}.example.com`, port: 22, username: 'user',
      auth_method: 'publickey', route_fingerprint: `SHA256:${'A'.repeat(43)}`,
    } as ServerConfig));
    let lifetime: AbortController;
    beforeEach(() => {
      vi.useFakeTimers();
      lifetime = new AbortController();
      vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true });
      vi.stubGlobal('location', { protocol: 'https:' });
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    });
    afterEach(() => {
      lifetime.abort();
      vi.useRealTimers();
    });
    async function setup(scope = 'account', servers = rows) {
      const routing = SmartRouting.create(scope, () => servers, lifetime.signal)!;
      const io = routing as unknown as RouteIO;
      const access = vi.spyOn(io.frame, 'open').mockImplementation(async dial => {
        if (dial) throw new Error('stop before real dial');
        return { permit: 'for-measure-only', marker: 'stable' };
      });
      const probes = vi.spyOn(io, 'measurePair').mockResolvedValue({ local: 62, worker: 2283, timedOut: false });
      await routing.refresh();
      return { routing, probes, access, io };
    }

    function status(io: RouteIO, id: number) {
      const key = io.candidates.get(id)!.key;
      return { ...io.quality.diagnostics(key), ...io.quality.decision(key) };
    }

    it('lets a cold click on card 12 get the first paired measurement and a fresh dial permit', async () => {
      const { routing, probes, access, io } = await setup();
      routing.prioritize(1);
      await vi.advanceTimersByTimeAsync(1500);
      expect(access).not.toHaveBeenCalled();
      await routing.connect(rows[11], click);
      expect(probes.mock.calls.map(([entry]) => entry.id)).toEqual([12]);
      expect(access.mock.calls.map(([dial]) => dial)).toEqual([false, true]);
      expect(status(io, 12)).toMatchObject({ localMs: 62, workerMs: 2283, reason: 'first-gain' });
      await vi.advanceTimersByTimeAsync(1700);
      expect(probes).toHaveBeenCalledOnce();
    });

    it('allows a real click past an unrelated slow relay tail, without stealing either result', async () => {
      const { routing, probes, access, io } = await setup();
      let resolve!: (value: Sample) => void;
      probes.mockImplementationOnce(async (_entry, _permit, progress) => {
        progress.localDone = true;
        return new Promise<Sample>(done => { resolve = done; });
      });
      await vi.advanceTimersByTimeAsync(4700);
      expect(status(io, 1).samples).toBe(0);
      await routing.connect(rows[4], click);
      expect(probes.mock.calls.map(([entry]) => entry.id)).toEqual([1, 5]);
      expect(access.mock.calls.map(([dial]) => dial)).toEqual([false, false, true]);
      expect(status(io, 1).samples).toBe(0);
      expect(status(io, 5).reason).toBe('first-gain');
      resolve({ local: 260, worker: 40, timedOut: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(status(io, 1)).toMatchObject({ samples: 1, workerMs: 40 });
      expect(status(io, 5)).toMatchObject({ samples: 1, workerMs: 2283 });
    });

    it('hands a first-click winner to the local transport through a new dial and authenticated proof', async () => {
      const { routing, io, access } = await setup();
      const row = rows[5];
      const origin = 'https://ssh.example';
      vi.stubGlobal('location', { protocol: 'https:', origin });
      const payload = btoa(JSON.stringify({ site: origin, serverId: row.id, host: row.host,
        port: row.port, fingerprint: row.route_fingerprint, username: row.username, authMethod: row.auth_method,
      })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
      const actions: string[] = [];
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const { action } = JSON.parse(String(init.body));
        actions.push(action);
        if (action === 'dial') return Response.json({ ticket: { payload, signature: 'ticket' } });
        return Response.json({ sessionId: 'session', agentToken: 'token', box: {} });
      });
      access.mockImplementation(async dial => ({ permit: dial ? 'fresh' : 'measurement', marker: 'stable' }));
      const channel = vi.spyOn(io.frame, 'channel').mockImplementation(() => {
        const emit = (kind: string, ports: MessagePort[] = []) => queueMicrotask(() =>
          port.onmessage?.call(port, { data: { kind, nonce: 'n', device: 'd' }, ports } as unknown as MessageEvent));
        const port = {
          close() {},
          postMessage({ kind }: { kind: string }) {
            if (kind === 'ticket') { emit('connected'); emit('proof'); }
            if (kind === 'authenticated') emit('ready', [{ postMessage() {}, close() {} } as unknown as MessagePort]);
          },
        } as unknown as MessagePort;
        emit('nonce');
        return port;
      });
      const socket = await routing.connect(row, click);
      expect(channel).toHaveBeenCalledExactlyOnceWith('dial', 'fresh');
      expect(socket?.smartRoute?.sessionId).toBe('session');
      expect(actions).toEqual(['dial', 'authenticate']);
      socket?.close();
      expect(actions).toEqual(['dial', 'authenticate', 'release']);
    });

    it('covers all cold candidates before repeating visible background winners', async () => {
      const { probes } = await setup();
      await vi.advanceTimersByTimeAsync(120000);
      const first = probes.mock.calls.slice(0, rows.length).map(([entry]) => entry.id);
      expect(new Set(first).size).toBe(rows.length);
    });

    it('removes only this account’s old preferences without applying them', async () => {
      const getItem = vi.fn();
      const removeItem = vi.fn();
      vi.stubGlobal('localStorage', { getItem, removeItem });
      const { routing, probes } = await setup();
      expect(removeItem).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^cloudssh-route-preference:[\w-]{43}$/));
      expect(getItem).toHaveBeenCalledWith('cloudssh_smart_routing_disabled');
      expect(getItem.mock.calls.some(([k]) => String(k).startsWith('cloudssh-route-preference:'))).toBe(false);
      await routing.connect(rows[0], click);
      expect(probes).toHaveBeenCalledOnce();
      await setup('other');
      expect(removeItem.mock.calls[0][0]).not.toBe(removeItem.mock.calls[1][0]);
    });

    it('does not retry an identity failure after an automatic local win', async () => {
      const { routing, io, access } = await setup();
      access.mockResolvedValue({ permit: 'fresh', marker: 'stable' });
      vi.spyOn(io.frame, 'channel').mockImplementation(() => {
        const port = { close() {}, postMessage() {} } as unknown as MessagePort;
        queueMicrotask(() => port.onmessage?.call(port, {
          data: { kind: 'failed', reason: 'identity' }, ports: [],
        } as unknown as MessageEvent));
        return port;
      });
      await expect(routing.connect(rows[2], click)).rejects.toThrow();
      expect(access.mock.calls.map(([dial]) => dial)).toEqual([false, true]);
    });

    it('reserves two slots for active clicks, respects the global gap and the rolling ten-slot limit', async () => {
      const { routing, probes } = await setup();
      await vi.advanceTimersByTimeAsync(1500);
      await routing.connect(rows[0], click);
      await vi.advanceTimersByTimeAsync(54500); // 1.5s and seven background slots from 8s to 56s
      expect(probes).toHaveBeenCalledTimes(8);
      await routing.connect(rows[10], click);
      expect(probes).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(1200);
      await routing.connect(rows[10], click);
      await routing.connect(rows[11], click);
      expect(probes.mock.calls.at(-1)?.[0].id).toBe(11);
      await vi.advanceTimersByTimeAsync(1200);
      await routing.connect(rows[11], click);
      await vi.advanceTimersByTimeAsync(1200);
      await routing.connect(rows[12], click);
      expect(probes).toHaveBeenCalledTimes(10);
      expect(probes.mock.calls.slice(-2).map(([e]) => e.id)).toEqual([11, 12]);
      await vi.advanceTimersByTimeAsync(2000); // 61.6s, only the first reservation expired
      await routing.connect(rows[12], click);
      expect(probes).toHaveBeenCalledTimes(11);
    });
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
        const sample = { local: 20, worker: 160, timedOut: false };
        const pairs = vi.spyOn(io, 'measurePair').mockResolvedValue(sample);
        try {
          await routing.refresh();
          await vi.advanceTimersByTimeAsync(3199);
          expect(pairs).not.toHaveBeenCalled(); // reserve the first slot for a real click
          await vi.advanceTimersByTimeAsync(1);
          expect(pairs.mock.calls.map(([entry]) => entry.id)).toEqual([11]);
          expect(await routing.connect(rows[2])).toBeNull();
          expect(pairs).toHaveBeenCalledOnce(); // no click bypass of global budget
          await vi.advanceTimersByTimeAsync(12800);
          expect(pairs.mock.calls.map(([entry]) => entry.id)).toEqual([11, 13]);
          let complete!: (pair: Sample) => void;
          const second = new Promise<Sample>(resolve => { complete = resolve; });
          pairs.mockImplementation(async entry => entry.id === 13 ? second : sample);
          await vi.advanceTimersByTimeAsync(64000);
          expect(pairs.mock.calls.map(([entry]) => entry.id)).toEqual([11, 13, 12, 11, 13]);
          const decision = routing.connect(rows[2]);
          complete({ local: 29, worker: 201, timedOut: false });
          expect(await decision).toBeNull();
          expect(checks).toHaveBeenLastCalledWith(true);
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

  it('persists probe cooldowns across reloads and honors server 429 Retry-After', async () => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '', onLine: true });
    vi.stubGlobal('location', { protocol: 'https:', origin: 'https://ssh.example' });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, getElementById: () => null }));
    const row = { id: 26, host: 'server-26.example.org', port: 22, username: 'root',
      auth_method: 'password', route_fingerprint: `SHA256:${'A'.repeat(43)}` } as ServerConfig;
    let status = 429;
    let measureCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const { action } = JSON.parse(String(init.body));
      if (action === 'measure') {
        measureCalls++;
        if (status === 429) return new Response(null, { status: 429, headers: { 'Retry-After': '12' } });
      }
      return new Response(null, { status: 204 });
    }));
    const mount = () => {
      const routing = SmartRouting.create('cooldown-account', () => [row], lifetime.signal)!;
      const io = routing as unknown as RouteIO;
      vi.spyOn(io.frame, 'open').mockResolvedValue({ permit: 'p'.repeat(43), marker: 'm'.repeat(43) });
      vi.spyOn(io.frame, 'channel').mockImplementation(() => {
        const port = { postMessage() {}, close() {} } as unknown as MessagePort;
        queueMicrotask(() => port.onmessage?.call(port, {
          data: { kind: 'nonce', nonce: 'n'.repeat(43) }, ports: [],
        } as unknown as MessageEvent));
        return port;
      });
      return routing;
    };
    try {
      const first = mount();
      await first.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(measureCalls).toBe(1);
      // Reloading immediately (or in a sibling tab) honors the 12s Retry-After instead of hitting 429 again.
      const second = mount();
      await second.refresh();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(measureCalls).toBe(1);
      status = 200;
      await vi.advanceTimersByTimeAsync(8_000);
      expect(measureCalls).toBe(2);
    } finally {
      lifetime.abort();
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
    quality.recordPair('a', 100, 100);
    vi.advanceTimersByTime(minute);
    quality.recordPair('a', 101, 100);
    expect(quality.decision('a')).toEqual({ prefer: true, reason: 'stable-hold' });
    vi.advanceTimersByTime(14 * minute);
    expect(quality.prefer('a')).toBe(false);
  });

  it('uses a decisive first pair briefly, without a hold or an exception to local backoff', () => {
    expect(quality.pendingDecision('fast', false)).toBeUndefined();
    expect(quality.pendingDecision('fast', true)).toBe('first');
    for (const key of ['fast', 'expired', 'failed', 'rtt']) {
      quality.recordPair(key, 62, 2283);
      expect(quality.decision(key)).toEqual({ prefer: true, reason: 'first-gain' });
      expect(quality.due(key)).toBe(false);
    }
    quality.recordPair('relative', 120, 330);
    quality.recordPair('small', 10, 159);
    quality.recordPair('slow', 151, 2283);
    quality.recordPair('timeout', 62, null, true);
    quality.recordPair('unknown', 62, null);
    quality.recordPair('invalid', 62, Infinity);
    quality.recordPair('failed-local', null, 2283);
    for (let i = 0; i < 3; i++) {
      quality.sample('rtt', 'local', 200);
      quality.sample('rtt', 'worker', 20);
    }
    quality.failure('failed', 'local');
    for (const key of ['relative', 'small', 'slow', 'timeout', 'unknown', 'invalid', 'failed-local', 'failed', 'rtt']) {
      expect(quality.prefer(key), key).toBe(false);
    }
    vi.advanceTimersByTime(minute);
    expect(quality.due('fast')).toBe(true);
    quality.recordPair('fast', 160, 90);
    expect(quality.prefer('fast')).toBe(false);
    quality.recordPair('failed', 62, 2283);
    expect(quality.prefer('failed')).toBe(false);
    expect(quality.prefer('expired')).toBe(true);
    vi.advanceTimersByTime(minute);
    expect(quality.prefer('expired')).toBe(false);
  });

  it('confirms clear gains in two independent rounds and requires reliable timeout evidence', () => {
    for (const [index, local] of [20, 29, 20].entries()) {
      quality.recordPair('fast', local, index === 1 ? 161 : 160);
      quality.recordPair('fast', 21, 190); // repeated observation in the same minute
      quality.recordPair('slow', 300, null, true);
      quality.recordPair('timeout', local, null, true);
      quality.recordPair('unknown', local, null);
      quality.recordPair('mixed', local, index === 1 ? null : 160, index === 1);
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

  it('weights median / chronological EWMA / high latency 70:20:10 with no extra jitter tax', () => {
    const stats = latencyStats([20, 60, 40]);
    expect(stats.p50).toBe(40);
    expect(stats.p90).toBe(60);
    expect(stats.ewma).toBeCloseTo(34.4);
    expect(stats.cost).toBeCloseTo(40.88);
    expect(latencyStats([20, 60]).p50).toBe(40);
    expect(latencyStats([60, 40, 20]).cost).toBeGreaterThan(stats.cost);
  });

  it.each([
    [[20, 60, 35], 100], [[50, 120, 60], 160], [[100, 180, 125], 250],
    [[40, 80, 40], 100], [[86, 86, 86], 100], [[40, 130, 42], 100],
  ] as const)('selects the faster distribution in either direction: %j vs %i', (times, fixed) => {
    for (const ms of times) {
      quality.recordPair('direct', ms, fixed);
      quality.recordPair('relay', fixed, ms);
      vi.advanceTimersByTime(minute);
    }
    expect(quality.prefer('direct')).toBe(true);
    expect(quality.prefer('relay')).toBe(false);
  });

  it('rejects noise, missing data and a path whose real interaction is slower', () => {
    for (let i = 0; i < 3; i++) {
      quality.recordPair('small', 83, 85);
      quality.recordPair('timeout', 20, null);
      quality.sample('a', 'local', 500);
      quality.sample('rtt', 'local', 500);
      quality.sample('rtt', 'worker', 100);
      quality.recordPair('rtt', 50, 100);
      vi.advanceTimersByTime(minute);
    }
    wins(); // One-sided SSH RTT is not evidence against paired banner times.
    for (const key of ['small', 'timeout', 'rtt']) expect(quality.prefer(key), key).toBe(false);
  });

  it('accepts two clear wins despite harmless jitter and does not learn from missing responses', () => {
    quality.recordPair('missing', 20, null);
    for (const [index, local] of [30, 55].entries()) {
      quality.recordPair('dominant', local, 160);
      quality.recordPair('moderate', 95, 155);
      quality.recordPair('ordinary', 80, 100);
      quality.recordPair('reversal', index === 0 ? 70 : 200, 150);
      expect(quality.prefer('dominant')).toBe(index === 1);
      expect(quality.prefer('moderate')).toBe(index === 1);
      expect(quality.prefer('ordinary')).toBe(false);
      expect(quality.prefer('reversal')).toBe(false);
      vi.advanceTimersByTime(minute);
    }
    quality.recordPair('ordinary', 80, 100);
    expect(quality.prefer('ordinary')).toBe(true);
    expect(quality.pendingDecision('missing', true)).toBe('first');
    quality.recordPair('missing', 20, 230);
    expect(quality.decision('missing').reason).toBe('first-gain');
    quality.recordPair('dominant', 24, null);
    expect(quality.decision('dominant').reason).toBe('unpaired');
  });

  it('uses comparable real SSH RTT to break ties and overturn a hold, not one-sided statistics', () => {
    for (let i = 0; i < 3; i++) {
      quality.recordPair('held', 60, 150);
      quality.recordPair('close', 99, 100);
      quality.sample('close', 'worker', 200);
      vi.advanceTimersByTime(minute);
    }
    expect(quality.decision('held').reason).toBe('stable-hold');
    expect(quality.prefer('close')).toBe(false);
    for (let i = 0; i < 3; i++) {
      quality.sample('held', 'local', 250);
      quality.sample('held', 'worker', 120);
      quality.sample('close', 'local', 60);
    }
    expect(quality.decision('held').reason).toBe('ssh-quality');
    expect(quality.decision('close').reason).toBe('ssh-gain');
  });

  it('prefers a faster SSH tail to the other median in either direction, until real samples expire', () => {
    for (let i = 0; i < 3; i++) {
      quality.recordPair('direct', 230, 100);
      quality.recordPair('relay', 100, 230);
      vi.advanceTimersByTime(minute);
    }
    expect(quality.prefer('direct')).toBe(false);
    expect(quality.prefer('relay')).toBe(true);
    // One large delay can lift EWMA above the slower route without changing
    // the median or the 90th percentile of twelve real observations.
    const variable = [20, 60, 35, 50, 30, 75, 45, 40, 65, 55, 50, 2000];
    expect(latencyStats(variable).cost).toBeGreaterThan(100);
    expect(latencyStats(variable).p90).toBe(75);
    for (const ms of variable) {
      quality.sample('direct', 'worker', 100);
      quality.sample('direct', 'local', ms);
      quality.sample('relay', 'worker', ms);
      quality.sample('relay', 'local', 100);
    }
    expect(quality.decision('direct').reason).toBe('ssh-gain');
    expect(quality.decision('relay').reason).toBe('ssh-quality');
    vi.advanceTimersByTime(15 * minute);
    expect(quality.prefer('direct')).toBe(false);
    expect(quality.prefer('relay')).toBe(true);
  });

  it('keeps the recently used route in a close race, not a fixed transport', () => {
    for (const ms of [80, 90, 85]) {
      for (const route of ['local', 'worker'] as const) {
        quality.recordPair(route, ms, 85);
        quality.sample(route, route, 85);
      }
      vi.advanceTimersByTime(minute);
    }
    expect(quality.decision('local')).toEqual({ prefer: true, reason: 'latency-tie' });
    expect(quality.decision('worker')).toEqual({ prefer: false, reason: 'latency-tie' });
  });

  it('ends a hold on two measured reversals but not on one outlier', () => {
    wins();
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(minute);
      quality.recordPair('a', 210, 70);
      expect(quality.prefer('a')).toBe(i === 0);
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

  it('resets once for a paired path change and keeps the local baseline after an edge-only change', () => {
    expect(quality.observePath('local', 'L1')).toBe(false);
    expect(quality.observePath('edge', 'E1')).toBe(false);
    wins();
    expect(quality.observePath('local', 'L2')).toBe(true);
    expect(quality.prefer('a')).toBe(false);
    expect(quality.observePath('edge', 'E2')).toBe(false);
    expect(quality.observePath('local', 'L2')).toBe(false);
    expect(quality.observePath('edge', 'E3')).toBe(true);
    expect(quality.observePath('local', 'L3')).toBe(true);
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
