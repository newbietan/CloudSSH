import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import { e2eApiIsolation } from './e2e-server';

// Reading vite.config.ts must be side-effect free. Only a real cloud server/build
// needs the offline content ID, never the nested local-ssh build itself.
function localBuildInfo(): Plugin {
  return {
    name: 'cloudssh-local-build-info',
    async config() {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['scripts/build-local.mjs', '--print-build'],
        {
          cwd: fileURLToPath(new URL('../', import.meta.url)),
          encoding: 'utf8',
          env: { ...process.env, NODE_ENV: 'production', E2E_TEST: 'false' },
        }
      );
      const build = JSON.parse(stdout);
      const published = process.env.CLOUDSSH_LOCAL_RELEASE_ID;
      if (published !== undefined && build.id !== published) {
        throw new Error('The website and published CloudSSH Local build IDs differ.');
      }
      return { define: { __LOCAL_BUILD__: JSON.stringify(build) } };
    },
  };
}

export default defineConfig(({ mode }) => {
  const isE2E = process.env.E2E_TEST === 'true' || mode === 'e2e';
  const local = mode === 'local-ssh';

  return {
    // @xterm/xterm 6 ships pre-minified ESM. Re-running esbuild's syntax
    // minifier can drop a declaration in InputHandler.requestMode, causing
    // DECRQM queries from Vim and other TUIs to throw and stop terminal input.
    // Keep the other minification passes enabled while avoiding that transform.
    // https://github.com/xtermjs/xterm.js/issues/5800
    esbuild: {
      minifySyntax: false,
    },
    define: {
      __CLOUDSSH_LOCAL__: JSON.stringify(local),
      __LOCAL_BUILD__: 'null',
      __LOCAL_ARTIFACTS__: JSON.stringify(local ? '' : process.env.CLOUDSSH_LOCAL_ARTIFACTS ?? ''),
      __LOCAL_RELEASE_ID__: JSON.stringify(local ? '' : process.env.CLOUDSSH_LOCAL_RELEASE_ID ?? ''),
    },
    plugins: [...(local ? [] : [localBuildInfo()]), ...(isE2E ? [e2eApiIsolation()] : [])],
    server: {
      // 本地全栈开发代理到 wrangler；E2E 不启动后端，API 由自动 fixture 拦截。
      // 漏网请求由 E2E 专用中间件返回带标记的 501 JSON，绝不落入 SPA HTML 回退。
      proxy: isE2E
        ? undefined
        : {
            '/api': {
              target: 'http://localhost:8787',
              ws: true,
            },
          },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      // Worker 不提供独立字体路由：即使子集增长，也必须内联这两个字体。
      // 其他资源保留 Vite 默认阈值，不扩大全局内联范围。
      assetsInlineLimit: (filePath) =>
        /\/src\/assets\/fonts\/(?:material-symbols-outlined-subset|jetbrains-mono)\.woff2$/.test(
          normalizePath(filePath)
        )
          ? true
          : undefined,
      modulePreload: {
        polyfill: false,
      },
    },
  };
});
