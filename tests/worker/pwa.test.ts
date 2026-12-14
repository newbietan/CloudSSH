import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import { HTML, PWA_ASSETS } from '../../src/worker/html';
import worker from '../../src/worker/index';
import { withUnboundAdmin } from './fixtures/unbound-admin';

const origin = 'https://instance.example';
const request = (path: string, method = 'GET') => new Request(origin + path, { method });
const getAsset = (path: string, method = 'GET') => worker.fetch(request(path, method), {} as Env);

describe('PWA resources in the production Worker', () => {
  it('uses a fixed launch URL and ships exactly the public installation resources', async () => {
    expect(HTML).toContain('rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"');
    expect(HTML).toContain('rel="apple-touch-icon" sizes="180x180" href="/pwa/apple-touch-icon.png"');
    const response = await getAsset('/manifest.webmanifest');
    expect(response.headers.get('Content-Type')).toContain('application/manifest+json');
    const manifest = await response.json<{ icons: { src: string; sizes: string; purpose: string }[] }>();
    expect(manifest).toMatchObject({ name: 'CloudSSH', start_url: '/', scope: '/', id: '/', display: 'standalone' });
    expect(manifest.icons.map(icon => [icon.sizes, icon.purpose])).toEqual([
      ['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable'],
    ]);
    const files = ['/manifest.webmanifest', '/sw.js', '/pwa/apple-touch-icon.png', ...manifest.icons.map(i => i.src)];
    expect(Object.keys(PWA_ASSETS).sort()).toEqual(files.sort());
    for (const file of files) {
      const res = await getAsset(file);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.equals(readFileSync('frontend/public' + file))).toBe(true);
      if (file.endsWith('.png')) {
        expect(res.headers.get('Content-Type')).toBe('image/png');
        const size = Number(manifest.icons.find(icon => icon.src === file)?.sizes.split('x')[0] ?? 180);
        expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([size, size]);
      } else {
        expect(res.headers.get('Cache-Control')).toContain('no-cache');
      }
      const head = await getAsset(file, 'HEAD');
      expect(head.headers.get('Content-Type')).toBe(res.headers.get('Content-Type'));
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      expect((await getAsset(file, 'POST')).status).toBe(405);
    }
    expect((await getAsset('/sw.js')).headers.get('Content-Type')).toContain('javascript');
    expect((await getAsset('/pwa/missing.png')).status).toBe(404);
  });

  it('passes through every non-home request, including authentication, tickets and RDP', async () => {
    const network = vi.fn();
    const listeners: Record<string, (event: unknown) => void> = {};
    runInNewContext(await (await getAsset('/sw.js')).text(), {
      URL, Response, fetch: network,
      self: {
        location: { origin }, navigator: { language: 'zh-Hant' },
        addEventListener(name: string, fn: (event: unknown) => void) { listeners[name] = fn; },
      },
    });
    const dispatch = (path: string, extra = {}) => {
      let result: Promise<Response> | undefined;
      listeners.fetch({
        request: { url: new URL(path, origin).href, method: 'GET', mode: 'navigate', destination: 'document', ...extra },
        respondWith(response: Promise<Response>) { result = response; },
      });
      return result;
    };
    for (const path of ['/api/servers', '/api/auth/callback', '/api/ssh', '/mcp', '/rdp/test', '/?wsUrl=ticket',
      '/?signin', '/?lang=en-US', '/manifest.webmanifest', 'https://elsewhere.example/']) {
      expect(dispatch(path)).toBeUndefined();
    }
    expect(dispatch('/', { method: 'POST' })).toBeUndefined();
    expect(dispatch('/', { mode: 'cors' })).toBeUndefined();
    expect(dispatch('/', { destination: 'iframe' })).toBeUndefined();
    expect(network).not.toHaveBeenCalled();

    for (const status of [200, 302, 401, 403, 500]) {
      const response = new Response(null, { status, headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' } });
      network.mockResolvedValueOnce(response);
      expect(await dispatch('/')).toBe(response);
    }
    network.mockRejectedValueOnce(new Error('offline'));
    const offline = (await dispatch('/'))!;
    expect(offline.status).toBe(503);
    expect(offline.headers.get('Cache-Control')).toBe('no-store');
    expect(await offline.text()).toContain('重試');
  });
});

describe('native preview retirement', () => {
  it('retires old clients without consulting a user shard or advertising pairing', async () => {
    const getByName = vi.fn();
    const env = { USER_DB: { getByName }, GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' } as unknown as Env;
    for (const [method, path] of [['GET', 'capabilities'], ['GET', 'servers'], ['POST', 'owner/pairings'],
      ['POST', 'grants/redeem'], ['DELETE', 'device'], ['POST', 'rdp/id/connection']]) {
      const res = await worker.fetch(request('/api/mobile/v1/' + path, method), env);
      expect(res.status).toBe(410);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'mobile_api_retired' });
    }
    expect(getByName).not.toHaveBeenCalled();
    const config = await withUnboundAdmin(worker).fetch(request('/api/config'), env);
    expect(config.status).toBe(200);
    expect(await config.json()).not.toHaveProperty('mobilePairingEnabled');
    expect(HTML).not.toContain('mobile-devices-btn');
  });

  it('keeps the v5 history and retires only the pairing authority', () => {
    const config = readFileSync('wrangler.toml', 'utf8');
    expect(config).toMatch(/tag = "v5"\s+new_sqlite_classes = \["MobileAuthDO"\]/);
    expect(config).toMatch(/tag = "v6"\s+deleted_classes = \["MobileAuthDO"\]/);
    expect(config).not.toContain('MOBILE_AUTH');
    expect(config).not.toContain('class_name = "MobileAuthDO"');
  });
});
