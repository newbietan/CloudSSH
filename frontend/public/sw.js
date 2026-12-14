// The installed worker itself holds the offline page. Never copy login responses,
// API results, WebSocket tickets or authenticated HTML into Cache Storage.
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname !== '/' || url.search) return;

  // Preserve redirects, HTTP errors, ETags and per-session isolation headers as-is.
  event.respondWith(fetch(request).catch(offlinePage));
});

function offlinePage() {
  const language = self.navigator.language;
  const [lang, message, retry] = /^zh-(tw|hk|mo|hant)/i.test(language)
    ? ['zh-TW', '無法連線到 CloudSSH。請檢查網路後再試一次。', '重試']
    : /^zh/i.test(language)
      ? ['zh-CN', '暂时无法连接 CloudSSH，请检查网络后重试。', '重试']
      : ['en', 'CloudSSH is unreachable. Check your connection and try again.', 'Retry'];

  return new Response(`<!doctype html>
<html lang="${lang}"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0b1424">
<title>CloudSSH</title>
<style>
  body { margin:0; display:grid; place-items:center; min-height:100vh; min-height:100dvh;
    background:#0b1424; color:#e6edf9; font:1rem/1.6 system-ui,sans-serif; text-align:center }
  main { max-width:22rem; padding:1.5rem }
  h1 { margin:0; font-size:1.75rem; letter-spacing:-.04em }
  h1 span { color:#53e4d7; font-family:monospace }
  p { color:#b5c6dd; margin:.75rem 0 1.5rem }
  button { border:0; border-radius:.75rem; padding:.7rem 2rem; cursor:pointer;
    background:#53e4d7; color:#0b1424; font:inherit; font-weight:650 }
</style></head>
<body><main><h1><span aria-hidden="true">&gt;_</span> CloudSSH</h1>
<p>${message}</p>
<!-- Submit to this document so the browser retains any fragment without exposing it to the worker. -->
<form method="get"><button type="submit">${retry}</button></form></main></body></html>`, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
