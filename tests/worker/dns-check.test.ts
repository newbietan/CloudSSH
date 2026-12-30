import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateBaseUrlWithDNS } from '../../src/worker/agent/ssrf';
import { checkHostResolved, clearDnsCache, isBlockedIP, isReservedHostname, normalizeNetworkHostname } from '../../src/worker/dns-check';

// =====================================================================
// dns-check.test.ts
// ---------------------------------------------------------------
// Tests for the DNS rebinding defence layer (VULN-01 / VULN-02 fix).
//
// Three layers of tests:
//   1. isBlockedIP — unified IP range check (pure function)
//   2. checkHostResolved — DoH resolution + IP check (mocked fetch)
//   3. validateBaseUrlWithDNS — end-to-end AI base_url validation
// =====================================================================

// ── Mock global fetch for DoH ──────────────────────────────────────────

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as any).fetch = fetchMock;
  clearDnsCache();
});
afterEach(() => {
  (globalThis as any).fetch = undefined as any;
});

/** Helper: build a DoH JSON response */
function dohResponse(answers: Array<{ type: number; data: string }>): Response {
  return new Response(JSON.stringify({ Status: 0, Answer: answers }), {
    headers: { 'Content-Type': 'application/dns-json' },
  });
}

// =====================================================================
// 1. isBlockedIP — pure function, no network
// =====================================================================

describe('isBlockedIP — IPv4', () => {
  it('blocks private ranges', () => {
    expect(isBlockedIP('127.0.0.1')).toBe(true);
    expect(isBlockedIP('10.0.0.1')).toBe(true);
    expect(isBlockedIP('192.168.1.1')).toBe(true);
    expect(isBlockedIP('169.254.1.1')).toBe(true);
    expect(isBlockedIP('172.16.0.1')).toBe(true);
    expect(isBlockedIP('172.31.255.255')).toBe(true);
    expect(isBlockedIP('0.0.0.0')).toBe(true);
    expect(isBlockedIP('255.255.255.255')).toBe(true);
  });

  it('allows public IPs', () => {
    expect(isBlockedIP('8.8.8.8')).toBe(false);
    expect(isBlockedIP('1.1.1.1')).toBe(false);
    expect(isBlockedIP('93.184.216.34')).toBe(false);
    expect(isBlockedIP('172.32.0.1')).toBe(false); // outside 172.16/12
  });
});

describe('isBlockedIP — IPv6', () => {
  it('blocks loopback in all forms', () => {
    expect(isBlockedIP('::1')).toBe(true);
    expect(isBlockedIP('0:0:0:0:0:0:0:1')).toBe(true);
    // VULN-04 fix: expanded form must also be blocked
    expect(isBlockedIP('0000:0000:0000:0000:0000:0000:0000:0001')).toBe(true);
  });

  it('blocks unspecified address', () => {
    expect(isBlockedIP('::')).toBe(true);
    expect(isBlockedIP('0:0:0:0:0:0:0:0')).toBe(true);
  });

  it('blocks link-local fe80::/10', () => {
    expect(isBlockedIP('fe80::1')).toBe(true);
    expect(isBlockedIP('fe90::1')).toBe(true);
    expect(isBlockedIP('fea0::1')).toBe(true);
    expect(isBlockedIP('feb0::1')).toBe(true);
  });

  it('blocks unique local fc00::/7', () => {
    expect(isBlockedIP('fc00::1')).toBe(true);
    expect(isBlockedIP('fd00::1')).toBe(true);
    expect(isBlockedIP('fd12:3456:7890::1')).toBe(true);
  });

  it('blocks IPv4-mapped IPv6 in all forms (VULN-03 fix)', () => {
    // dotted-decimal
    expect(isBlockedIP('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIP('::ffff:10.0.0.1')).toBe(true);
    // hex — was a bypass in isBlockedHost but isBlockedIP catches it
    expect(isBlockedIP('::ffff:7f00:1')).toBe(true);
    expect(isBlockedIP('::ffff:a00:1')).toBe(true);
  });

  it('allows public IPv6', () => {
    expect(isBlockedIP('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    expect(isBlockedIP('2001:4860:4860::8888')).toBe(false);
  });
});

// =====================================================================
// 2. checkHostResolved — DNS resolution + IP check
// =====================================================================

describe('checkHostResolved — IP literals & DNS rebinding defence', () => {
  it('checks IPv4/IPv6 literals locally without calling DoH', async () => {
    for (const blocked of ['192.168.1.1', '127.0.0.1', '::ffff:7f00:1', '0000:0000:0000:0000:0000:0000:0000:0001']) {
      expect((await checkHostResolved(blocked)).blocked, blocked).toBe(true);
    }
    expect((await checkHostResolved('8.8.8.8')).blocked).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['evil.rebinding.com', [{ type: 1, data: '127.0.0.1' }], [], '127.0.0.1'],
    ['metadata.evil.com', [{ type: 1, data: '169.254.169.254' }], [], '169.254.169.254'],
    ['ipv6.rebinding.com', [], [{ type: 28, data: '::1' }], '::1'],
    ['mixed.evil.com', [{ type: 1, data: '10.0.0.5' }], [{ type: 28, data: '2606:2800:220:1::1' }], '10.0.0.5'],
  ])('blocks domain %s resolving to internal IP %s', async (host, a, aaaa, expected) => {
    fetchMock.mockResolvedValueOnce(dohResponse(a)).mockResolvedValueOnce(dohResponse(aaaa));
    const r = await checkHostResolved(host);
    expect(r.blocked).toBe(true);
    expect(r.reason).toContain(expected);
  });

  it('allows domain resolving to public IPs', async () => {
    fetchMock
      .mockResolvedValueOnce(dohResponse([{ type: 1, data: '93.184.216.34' }]))
      .mockResolvedValueOnce(
        dohResponse([{ type: 28, data: '2606:2800:220:1:248:1893:25c8:1946' }])
      );

    const r = await checkHostResolved('api.example.com');

    expect(r.blocked).toBe(false);
  });

  it.each(['timeout', 'empty', 'partial', 'missing-status', 'malformed-address'])(
    'rejects %s DNS results and retries the lookup instead of caching them',
    async failure => {
      const valid = [{ type: 1, data: '93.184.216.34' }];
      if (failure === 'timeout') fetchMock.mockRejectedValueOnce(new Error('DNS timeout'));
      if (failure === 'empty') fetchMock.mockResolvedValueOnce(dohResponse([]));
      if (failure === 'partial') fetchMock.mockResolvedValueOnce(dohResponse(valid));
      if (failure === 'missing-status') fetchMock.mockResolvedValueOnce(Response.json({ Answer: valid }));
      if (failure === 'malformed-address') {
        fetchMock.mockResolvedValueOnce(dohResponse([{ type: 1, data: 'not-an-ip' }]));
      }
      if (failure === 'partial') fetchMock.mockRejectedValueOnce(new Error('DNS timeout'));
      else fetchMock.mockResolvedValueOnce(dohResponse([]));
      const host = 'unreachable.example.com';
      expect((await checkHostResolved(host)).blocked).toBe(true);
      fetchMock.mockResolvedValueOnce(dohResponse(valid)).mockResolvedValueOnce(dohResponse([]));
      expect((await validateBaseUrlWithDNS(`https://${host}:8443`)).valid).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    }
  );

  it('uses cache on repeated calls', async () => {
    fetchMock
      .mockResolvedValueOnce(dohResponse([{ type: 1, data: '8.8.8.8' }]))
      .mockResolvedValueOnce(dohResponse([]));

    await checkHostResolved('cached.example.com');
    const r = await checkHostResolved('cached.example.com');

    // Second call should not trigger additional fetch (cached)
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.blocked).toBe(false);
  });
});

// =====================================================================
// 3. validateBaseUrlWithDNS — end-to-end AI base_url validation
// =====================================================================

describe('validateBaseUrlWithDNS — wiring & fail-closed hostname/TC checks', () => {
  it('wires URL validation with DoH resolution for public vs rebinding hosts', async () => {
    expect((await validateBaseUrlWithDNS('https://192.168.1.1/v1')).valid).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(dohResponse([{ type: 1, data: '10.0.0.1' }])).mockResolvedValueOnce(dohResponse([]));
    const blocked = await validateBaseUrlWithDNS('https://evil.rebinding.com/v1');
    expect(blocked.valid).toBe(false);
    expect(blocked.reason).toContain('10.0.0.1');

    fetchMock.mockResolvedValueOnce(dohResponse([{ type: 1, data: '93.184.216.34' }])).mockResolvedValueOnce(dohResponse([]));
    expect((await validateBaseUrlWithDNS('https://api.openai.com/v1')).valid).toBe(true);
  });

  it('rejects malformed dot/loopback hostnames, fullwidth literals, CGNAT, and truncated TC responses fail-closed', async () => {
    expect(normalizeNetworkHostname('evil.com..')).toBeNull();
    expect(normalizeNetworkHostname('.localhost')).toBeNull();
    expect(normalizeNetworkHostname('evil.com。')).toBeNull();
    expect(normalizeNetworkHostname('foo..bar.com')).toBeNull();
    expect(isReservedHostname('ip6-localhost')).toBe(true);
    expect(isReservedHostname('ip6-loopback')).toBe(true);
    expect(isReservedHostname('broadcasthost')).toBe(true);

    for (const host of ['evil.com..', '.localhost', 'ip6-localhost', 'ip6-loopback', 'broadcasthost', '１２７.０.０.１', '100.64.0.1']) {
      expect((await checkHostResolved(host)).blocked, host).toBe(true);
    }

    // TC: true with a blocked partial answer catches the blocked IP.
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 0, TC: true, Answer: [{ type: 1, data: '127.0.0.1' }] })))
      .mockResolvedValueOnce(dohResponse([]));
    const partialBlocked = await checkHostResolved('truncated-blocked.example.com');
    expect(partialBlocked.blocked).toBe(true);
    expect(partialBlocked.reason).toContain('127.0.0.1');

    // TC: true with empty Answer still fails closed instead of falling through Promise.allSettled.
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ Status: 0, TC: true, Answer: [] })))
      .mockResolvedValueOnce(dohResponse([]));
    const emptyTruncated = await checkHostResolved('truncated-empty.example.com');
    expect(emptyTruncated.blocked).toBe(true);
    expect(emptyTruncated.reason).toContain('截断');
  });
});
