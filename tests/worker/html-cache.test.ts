import { describe, expect, it } from 'vitest';
import { createHtmlResponse, getHtmlEtag, matchesEtag } from '../../src/worker/html-cache';
import worker from '../../src/worker/index';

const documentPolicy = "object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

describe('HTML ETag & 304 conditional caching', () => {
  it('generates a stable quoted weak ETag and evaluates If-None-Match variants', () => {
    const etag = getHtmlEtag();
    expect(etag).toBe(getHtmlEtag());
    expect(etag).toMatch(/^W\/".{8,}"$/);

    const sample = 'W/"2.8.3-abc-123"';
    expect(matchesEtag(null, sample)).toBe(false);
    expect(matchesEtag('', sample)).toBe(false);
    expect(matchesEtag('W/"2.8.3-abc-123"', sample)).toBe(true);
    expect(matchesEtag('"2.8.3-abc-123"', sample)).toBe(true);
    expect(matchesEtag('W/"2.8.3-abc-123"', '"2.8.3-abc-123"')).toBe(true);
    expect(matchesEtag('  *  ', sample)).toBe(true);
    expect(matchesEtag('"other-etag", W/"2.8.3-abc-123"', sample)).toBe(true);
    expect(matchesEtag('"other-1", "other-2"', sample)).toBe(false);
  });

  it('serves HTML with security/cache headers, returns 304 on matching ETag, and 200 on stale or date-only validators', async () => {
    const fakeEnv = {} as any;
    const initialRes = await worker.fetch(new Request('https://cloudssh.local/'), fakeEnv);
    const etag = initialRes.headers.get('ETag');
    expect(initialRes.status).toBe(200);
    expect(etag).toBe(getHtmlEtag());
    expect(initialRes.headers.get('Content-Type')).toBe('text/html;charset=UTF-8');
    expect(initialRes.headers.get('Cache-Control')).toBe('no-cache, no-transform');
    expect(initialRes.headers.get('Last-Modified')).toBeNull();
    expect(initialRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(initialRes.headers.get('X-Frame-Options')).toBe('DENY');
    expect(initialRes.headers.get('Content-Security-Policy')).toBe(documentPolicy);
    expect(await initialRes.text()).toContain('<!doctype html>');

    const revalidateRes = await worker.fetch(
      new Request('https://cloudssh.local/', { headers: { 'If-None-Match': etag! } }),
      fakeEnv
    );
    expect(revalidateRes.status).toBe(304);
    expect(revalidateRes.headers.get('Content-Security-Policy')).toBe(documentPolicy);
    expect(revalidateRes.headers.get('Last-Modified')).toBeNull();
    expect(await revalidateRes.text()).toBe('');

    for (const headers of [
      { 'If-Modified-Since': 'Wed, 01 Jan 2031 08:00:00 GMT' },
      { 'If-None-Match': '"stale-etag-999"' },
    ] as Record<string, string>[]) {
      const res = createHtmlResponse(new Request('https://cloudssh.local/', { headers }));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<!doctype html>');
    }
  });
});
