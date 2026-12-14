import { PWA_ASSETS } from './html';

/** Fixed, build-time assets only. Keep requests inside the Worker for native Access deployments. */
export function servePwaAsset(request: Request, path: string): Response | null {
  if (!Object.hasOwn(PWA_ASSETS, path)) {
    if (path.startsWith('/pwa/')) return new Response(null, { status: 404 });
    return null;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  const { type, data } = PWA_ASSETS[path];
  const icon = type === 'image/png';
  return new Response(request.method === 'HEAD' ? null :
    icon ? Uint8Array.from(atob(data), char => char.charCodeAt(0)) : data, {
    headers: {
      'Content-Type': type,
      'Cache-Control': icon ? 'private, max-age=86400' : 'no-cache, no-transform',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
