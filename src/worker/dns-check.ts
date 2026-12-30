// DNS resolution + IP block check for SSRF protection (DNS rebinding defense)
//
// isBlockedHost() / validateBaseUrl() only check the hostname string.
// A domain like evil.com can resolve to 127.0.0.1 or 169.254.169.254
// and bypass those checks. This module resolves the hostname via
// DNS-over-HTTPS (Cloudflare 1.1.1.1) and checks every resolved IP
// against a unified block list that covers all cases from both
// isBlockedHost() and validateBaseUrl(), including IPv6 edge cases.

interface DnsCacheEntry {
  ips: string[];
  expiresAt: number;
}

const DNS_CACHE = new Map<string, DnsCacheEntry>();
const DNS_CACHE_TTL = 60_000; // 60 seconds — balances freshness vs latency
const DNS_CACHE_MAX_SIZE = 1000; // Prevent unbounded memory growth
const DOH_TIMEOUT_MS = 5_000;

/** Evict expired entries, then oldest if still over limit. */
function evictCacheIfNeeded(): void {
  const now = Date.now();
  // Remove expired entries first
  for (const [key, entry] of DNS_CACHE) {
    if (now >= entry.expiresAt) {
      DNS_CACHE.delete(key);
    }
  }
  // If still over limit, remove oldest entries (Map preserves insertion order)
  while (DNS_CACHE.size >= DNS_CACHE_MAX_SIZE) {
    const firstKey = DNS_CACHE.keys().next().value;
    if (firstKey === undefined) {
      break;
    } else {
      DNS_CACHE.delete(firstKey);
    }
  }
}

// ──────────────────────── IP literal detection ────────────────────────

function isIPv4Literal(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function isIPv6Literal(hostname: string): boolean {
  // IPv6 literals contain ':' (after bracket stripping); domain names never do
  return hostname.includes(':');
}

function isIPLiteral(hostname: string): boolean {
  return isIPv4Literal(hostname) || isIPv6Literal(hostname);
}

export function normalizeNetworkHostname(hostname: string): string | null {
  const trimmed = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!trimmed || trimmed.startsWith('.') || trimmed.endsWith('..') || /[\s/@#?\\%\[\]]/.test(trimmed)) {
    return null;
  }
  const host = trimmed.replace(/\.$/, '');
  if (!host || host.includes('..')) return null;
  try {
    const authority = isIPv6Literal(host) ? `[${host}]` : host;
    const parsed = new URL(`http://${authority}`).hostname.replace(/^\[|\]$/g, '');
    if (!parsed || parsed.startsWith('.') || parsed.endsWith('.') || parsed.includes('..')) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isReservedHostname(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') ||
    host === 'ip6-localhost' || host === 'ip6-loopback' ||
    host === 'broadcasthost' ||
    host === 'metadata.google.internal' || host === 'metadata.goog';
}

// ──────────────────────── Unified IP block list ────────────────────────

/**
 * Check whether an IP address (resolved or literal) falls into a blocked
 * range. Unifies the logic from isBlockedHost() and validateBaseUrl(),
 * and additionally fixes the IPv4-mapped-IPv6-hex and expanded-IPv6-loopback
 * bypasses (VULN-03 / VULN-04) for the DNS-resolved-IP path.
 */
export function isBlockedIP(ip: string): boolean {
  const h = ip
    .toLowerCase()
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%', 1)[0];

  // ---- IPv4 ----
  if (isIPv4Literal(h)) {
    if (h === '0.0.0.0' || h === '255.255.255.255') return true;
    if (/^(127\.|10\.|0\.|192\.168\.|169\.254\.)/.test(h)) return true;
    if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
    if (Number(h.split('.', 1)[0]) >= 224) return true;
    return false;
  }

  // ---- IPv6 ----
  // Normalise: collapse runs of zero groups to '::' so that both
  // '0000:0000:0000:0000:0000:0000:0000:0001' and '0:0:0:0:0:0:0:1'
  // become '::1'.
  const normalized = normalizeIPv6(h);

  // Loopback
  if (normalized === '::1' || normalized === '::') return true;
  // Link-local fe80::/10 (fe80 to febf)
  if (/^fe[89ab][0-9a-f]{0,4}(:|::)/i.test(normalized)) return true;
  // Unique local fc00::/7 (fc00 to fdff)
  if (/^f[cd][0-9a-f]{0,4}(:|::)/i.test(normalized)) return true;
  // IPv4-mapped IPv6 — block ALL ::ffff: forms (covers dotted-decimal
  // '::ffff:127.0.0.1' AND hex '::ffff:7f00:1')
  if (/^::ffff:/.test(normalized)) return true;
  if (/^::(?:[0-9a-f]{1,4}:)?[0-9a-f]{1,4}$/.test(normalized)) return true;
  if (/^(?:ff[0-9a-f]{2}:|64:ff9b::|64:ff9b:1:)/.test(normalized)) return true;

  return false;
}

/**
 * Best-effort IPv6 normalisation to '::' compressed form.
 * Uses the URL parser (available in Workers) which already normalises
 * IPv6 literals. Falls back to a manual compressor if the URL trick fails.
 */
function normalizeIPv6(addr: string): string {
  try {
    const u = new URL(`http://[${addr}]`);
    return u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return addr.toLowerCase();
  }
}

// ──────────────────────── DNS-over-HTTPS resolution ────────────────────────

/**
 * Resolve a domain name to IP addresses via Cloudflare DoH (1.1.1.1).
 * Returns an empty array for IP literals (no DNS needed) or on failure.
 * Results are cached for DNS_CACHE_TTL to minimise latency on repeated calls.
 */
class TruncatedDnsResponseError extends Error {
  constructor(readonly partialAnswers: string[]) {
    super('DNS response truncated');
  }
}

async function resolveHostname(hostname: string): Promise<{ ips: string[]; truncated: boolean }> {
  // IP literals need no DNS — caller already ran the string-based check
  if (isIPLiteral(hostname)) return { ips: [], truncated: false };

  // Cache lookup
  const cached = DNS_CACHE.get(hostname);
  if (cached && Date.now() < cached.expiresAt) {
    return { ips: cached.ips, truncated: false };
  }

  const name = encodeURIComponent(hostname);
  const outcomes = await Promise.allSettled([resolveRecord(name, 'A', 1), resolveRecord(name, 'AAAA', 28)]);
  const ips: string[] = [];
  let truncated = false;
  for (const result of outcomes) {
    if (result.status === 'fulfilled') {
      ips.push(...result.value);
    } else if (result.reason instanceof TruncatedDnsResponseError) {
      truncated = true;
      ips.push(...result.reason.partialAnswers);
    }
  }
  // A successful empty answer for one family is fine. A failed lookup is not NODATA:
  // never authorize the subsequent hostname-based dial on incomplete evidence.
  if (!truncated && outcomes.some(result => result.status === 'rejected')) {
    return { ips: [], truncated: false };
  }
  if (!truncated && ips.length) {
    evictCacheIfNeeded();
    DNS_CACHE.set(hostname, { ips, expiresAt: Date.now() + DNS_CACHE_TTL });
  }
  return { ips, truncated };
}

async function resolveRecord(name: string, type: 'A' | 'AAAA', code: number): Promise<string[]> {
  const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${name}&type=${type}`, {
    headers: { Accept: 'application/dns-json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(DOH_TIMEOUT_MS),
    cf: { cacheTtl: 0 },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('DNS request failed');
  }
  const data = await response.json<{ Status: number; TC?: boolean; Answer?: { type: number; data: string }[] }>();
  const answers = (data.Answer ?? [])
    .filter(answer => answer.type === code)
    .map(answer => {
      const ip = typeof answer.data === 'string' && normalizeNetworkHostname(answer.data);
      if (!ip || !(code === 1 ? isIPv4Literal(ip) : isIPv6Literal(ip))) {
        throw new Error('Invalid DNS address');
      }
      return ip;
    });
  if (data.TC) throw new TruncatedDnsResponseError(answers);
  if (data.Status !== 0) throw new Error('DNS response incomplete');
  return answers;
}

// ──────────────────────── Public API ────────────────────────

/**
 * Resolve hostname via DoH and verify that none of the resolved IPs
 * fall into a blocked range. For IP literals the DNS step is skipped
 * (the caller's string-based check already handled it) but the IP is
 * still re-checked with the unified isBlockedIP to cover edge cases.
 *
 * Should be called **after** the fast string-based check
 * (isBlockedHost / validateBaseUrl) as a second defence layer.
 */
export async function checkHostResolved(
  hostname: string
): Promise<{ blocked: boolean; reason?: string }> {
  const cleanHost = normalizeNetworkHostname(hostname);
  if (!cleanHost || isReservedHostname(cleanHost)) {
    return { blocked: true, reason: '禁止连接无效或保留主机名 (SSRF 防护)' };
  }

  if (isIPLiteral(cleanHost)) {
    // IP literal — re-check with unified isBlockedIP (catches IPv6 edge cases
    // that isBlockedHost/validateBaseUrl might miss)
    if (isBlockedIP(cleanHost)) {
      return { blocked: true, reason: `禁止连接内网或保留地址 ${cleanHost} (SSRF 防护)` };
    }
    return { blocked: false };
  }

  // Domain — resolve and check every IP
  const { ips, truncated } = await resolveHostname(cleanHost);
  if (!truncated && !ips.length) {
    return { blocked: true, reason: 'DNS 解析失败或无可用地址，无法完成安全校验 (SSRF 防护)' };
  }

  for (const ip of ips) {
    if (isBlockedIP(ip)) {
      return {
        blocked: true,
        reason: `域名 ${hostname} 解析到内网或保留地址 ${ip} (SSRF 防护)`,
      };
    }
  }

  if (truncated) {
    return {
      blocked: true,
      reason: `域名 ${hostname} DNS 响应被截断，无法完成安全校验 (SSRF 防护)`,
    };
  }

  return { blocked: false };
}

/** Clear the DNS cache (intended for testing). */
export function clearDnsCache(): void {
  DNS_CACHE.clear();
}
