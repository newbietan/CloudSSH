// Package a separate offline build. Never inline the local SSH engine into the cloud application.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { localBuildId, localBuildOrder } from './component-build-id.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const frontend = join(root, 'frontend');
const service = join(root, 'tools/cloudssh-local');
const embedded = join(service, 'web/dist');
const packages = join(root, 'dist/local');
const resolve = createRequire(join(frontend, 'package.json')).resolve;
const { build, normalizePath } = await import(pathToFileURL(resolve('vite')).href);
const targets = ['darwin-arm64', 'darwin-amd64', 'windows-amd64', 'windows-arm64', 'linux-amd64', 'linux-arm64'];
const requested = process.argv.slice(2);
const printId = requested.length === 1 && requested[0] === '--print-build';
if (!printId) {
  for (const name of requested) if (!targets.includes(name) && name !== '--web') throw Error(`Unknown target: ${name}`);
}
const assets = new Map();

// Use the normal app build, including inline fonts. Strip external bootstrap and PWA links
// before Vite processes the page. The local service enforces a self-only CSP as well.
// Shared code imports the site's package version for a cloud-only User-Agent.
// That version must not change the offline bytes on a website release.
const offlineVersion = {
  name: 'local-only-version', enforce: 'pre',
  load(id) {
    if (id === normalizePath(join(root, 'package.json'))) return JSON.stringify({ version: 'local' });
  },
};
const common = { root: frontend, mode: 'local-ssh', publicDir: false, logLevel: 'warn' };
const ui = await build({ ...common, build: { write: false },
  plugins: [offlineVersion, { name: 'local-only-html', transformIndexHtml: { order: 'pre', handler(html) {
    return html.replace(/<script\b(?![^>]*type="module")[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<link\b(?![^>]*rel="stylesheet")[^>]*>/gi, '');
  } } }],
});
for (const chunk of ui.output) {
  const name = chunk.fileName;
  if (name !== 'index.html' && !/^assets\/[\w-]+\.(js|css)$/.test(name)) throw Error(`Unexpected local asset ${name}`);
  if (name === 'index.html' && /<script(?![^>]*src="\/assets\/)|(?:src|href)="https?:\/\/(?!github.com\/)/i.test(String(chunk.source))) {
    throw Error('External or inline script in local application');
  }
  assets.set(name, chunk.type === 'chunk' ? chunk.code : chunk.source);
}
const mainJs = [...assets.keys()].find(name => /^assets\/[\w-]+\.js$/.test(name));
if (!mainJs) throw Error('Expected main JS asset in local build');
// Headless shell for the hidden /route iframe: loads only the route bridge without form DOM.
assets.set('route.html', `<!doctype html><html><head><meta charset="utf-8"><script type="module" src="/${mainJs}"></script></head><body></body></html>`);
const engine = await build({ ...common, configFile: false, plugins: [offlineVersion],
  define: { __CLOUDSSH_LOCAL_ENGINE__: 'true' }, build: {
  write: false, target: 'es2022', minify: 'esbuild',
  rollupOptions: { input: join(root, 'src/local/engine.ts'), output: { format: 'iife', inlineDynamicImports: true } },
} });
if (engine.output.length !== 1 || engine.output[0].type !== 'chunk' || engine.output[0].imports.length) {
  throw Error('Expected a standalone local SSH Worker');
}
assets.set('assets/engine.js', engine.output[0].code);
const id = localBuildId(service, assets);
const order = localBuildOrder(process.env);
if (printId) {
  // The cloud build needs no Go toolchain and must not touch an existing local installation/build.
  process.stdout.write(JSON.stringify({ id, order }));
  process.exit(0);
}
rmSync(embedded, { recursive: true, force: true });
for (const [name, bytes] of assets) {
  const file = join(embedded, `${name}.gz`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(bytes, { level: 9 }));
}
writeFileSync(join(embedded, 'build.txt'), `${id}\n${order}\n`);
console.log(`CloudSSH Local build ${id}`);
if (requested.includes('--web')) process.exit(0);

// Preserve licence texts from the bundled frontend, fonts and native dependencies.
execFileSync('go', ['mod', 'download'], { cwd: service, stdio: 'inherit' });
const notices = new Map();
function license(name, dir) {
  if (notices.has(name)) return;
  const file = readdirSync(dir).find(file => /^(?:license|licence|copying)(?:\.(?:md|txt))?$/i.test(file));
  if (file) notices.set(name, readFileSync(join(dir, file), 'utf8'));
}
for (const chunk of [...ui.output, ...engine.output]) {
  for (const path of Object.keys(chunk.modules ?? {})) {
    if (!path.includes('/node_modules/') || path.includes('\0')) continue;
    const pathName = path.split('/node_modules/').at(-1).split('/');
    const pkg = pathName.slice(0, pathName[0].startsWith('@') ? 2 : 1).join('/');
    const dir = path.slice(0, path.lastIndexOf('/node_modules/') + '/node_modules/'.length) + pkg;
    if (existsSync(dir)) license(pkg, dir);
  }
}
for (const file of ['JetBrains-Mono-OFL.txt', 'Material-Symbols-LICENSE.txt']) {
  notices.set(file, readFileSync(join(frontend, 'src/assets/fonts', file), 'utf8'));
}
for (const mod of ['github.com/coder/websocket', 'golang.org/x/sys']) {
  const dir = execFileSync('go', ['list', '-m', '-f', '{{.Dir}}', mod], { cwd: service, encoding: 'utf8' }).trim();
  if (!dir) throw Error('Run go mod download in tools/cloudssh-local first.');
  license(mod, dir);
}
license('Go', execFileSync('go', ['env', 'GOROOT'], { cwd: service, encoding: 'utf8' }).trim());
const credits = [...notices].map(([pkg, body]) => `=== ${pkg} ===\n${body}`).join('\n');
for (const name of requested.length ? requested : targets) {
  const [GOOS, GOARCH] = name.split('-');
  const dir = join(packages, `cloudssh-local-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, GOOS === 'windows' ? 'cloudssh-local.exe' : 'cloudssh-local');
  execFileSync('go', ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', file, '.'], {
    cwd: service, env: { ...process.env, CGO_ENABLED: '0', GOOS, GOARCH }, stdio: 'inherit',
  });
  const binary = readFileSync(file);
  const digest = createHash('sha256').update(binary).digest('hex');
  writeFileSync(join(dir, 'SHA256SUMS'), `${digest}  ${basename(file)}\n`);
  writeFileSync(join(dir, 'BUILD.txt'), `${id}\n`);
  writeFileSync(join(dir, 'LICENSE'), readFileSync(join(root, 'LICENSE')));
  writeFileSync(join(dir, 'NOTICE'), readFileSync(join(root, 'NOTICE')));
  writeFileSync(join(dir, 'THIRD-PARTY.txt'), credits);
  console.log(`${name} ${binary.length} B SHA256: ${digest}`);
}
