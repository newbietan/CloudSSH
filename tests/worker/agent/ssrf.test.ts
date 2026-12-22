import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResponsesClient } from '../../../src/worker/agent/responses-client';
import { validateBaseUrl } from '../../../src/worker/agent/ssrf';
import { aiConfig, responseObject } from './responses-fixtures';

afterEach(() => vi.restoreAllMocks());

describe('Agent SSRF — validateBaseUrl', () => {
  it('accepts valid public HTTP/HTTPS URLs including uppercase hosts, ports, and queries', () => {
    for (const url of [
      'https://api.openai.com/v1',
      'http://example.com:8080/v1',
      'https://api.deepseek.com/v1?model=default',
      'https://API.OPENAI.COM/v1',
      'https://api.example.com:8443/v1',
      'https://8.8.8.8/v1',
      'https://172.15.0.1/v1',
      'https://172.32.0.1/v1',
    ]) {
      expect(validateBaseUrl(url), url).toEqual({ valid: true });
    }
  });

  it('rejects disallowed schemes, loopback, RFC1918, link-local/metadata, and malformed URLs', () => {
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com',
      'javascript:alert(1)',
      'https://localhost/v1',
      'http://localhost:3000/v1',
      'https://127.0.0.1/v1',
      'https://[::1]/v1',
      'https://0.0.0.0/v1',
      'https://10.0.0.1/v1',
      'https://10.255.255.255/v1',
      'https://172.16.0.1/v1',
      'https://172.31.255.255/v1',
      'https://192.168.1.1/v1',
      'https://169.254.1.1/v1',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      '',
      'not-a-url',
      'https://',
      'https://example .com/v1',
    ]) {
      const r = validateBaseUrl(url);
      expect(r.valid, url).toBe(false);
      expect(r.reason).toBeTruthy();
    }
  });
});

describe('ResponsesClient outbound credential & DNS SSRF boundary', () => {
  const request = {
    input: [{ role: 'user' as const, content: 'Inspect' }],
    instructions: 'Stable',
    stream: false,
    max_output_tokens: 8192,
  };

  it('never fetches private/metadata literals', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const host of ['localhost', '127.0.0.1', '169.254.169.254', '[::1]']) {
      const client = new ResponsesClient({ ...aiConfig, base_url: `https://${host}/v1` });
      await expect(client.create(request, new AbortController().signal)).rejects.toMatchObject({
        code: 'responses_address',
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['192.168.1.2', 1],
    ['fd00::1', 28],
  ])('blocks domains resolving to private addresses (%s) without forwarding credentials', async (ip, type) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toContain('cloudflare-dns.com/dns-query');
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type, data: ip }] }));
    });
    const host = type === 1 ? 'responses-private-a.example.com' : 'responses-private-aaaa.example.com';
    for (const stream of [true, false]) {
      await expect(
        new ResponsesClient({ ...aiConfig, base_url: `https://${host}/v1` }).create(
          { ...request, stream },
          new AbortController().signal
        )
      ).rejects.toMatchObject({ code: 'responses_address' });
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('sends the API key only to validated public destinations with redirect: manual', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(responseObject('resp_1'))));
    await new ResponsesClient({ ...aiConfig, base_url: 'https://8.8.8.8/v1' }).create(
      request,
      new AbortController().signal
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://8.8.8.8/v1/responses',
      expect.objectContaining({
        redirect: 'manual',
        headers: expect.objectContaining({ Authorization: `Bearer ${aiConfig.api_key}` }),
      })
    );
  });
});
