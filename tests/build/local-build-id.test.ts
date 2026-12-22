import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts/component-build-id.js')).href;
const { localBuildId, localBuildOrder } = await import(moduleUrl);

it('identifies offline content independently of cloud CI runs, platform and filesystem order', () => {
  const service = mkdtempSync(join(tmpdir(), 'cloudssh-build-id-'));
  const write = (file: string, text: string) => writeFileSync(join(service, file), text);
  const assets = new Map([
    ['index.html', '<body>Offline</body>'],
    ['assets/engine.js', 'local SSH engine'],
    ['assets/style.css', 'body{}'],
  ]);
  const id = () => localBuildId(service, assets);
  try {
    write('go.mod', 'module local');
    write('go.sum', 'dependency');
    write('server.go', 'package main\n');
    const original = id();
    expect(original).toMatch(/^[0-9a-f]{24}$/);
    write('server.go', 'package main\r\n');
    write('server_test.go', 'test only');
    write('README.md', 'instructions');
    expect(localBuildId(service, new Map([...assets].reverse()))).toBe(original);
    for (const [name, data] of assets) {
      assets.set(name, data + '!');
      expect(id()).not.toBe(original);
      assets.set(name, data);
    }
    write('startup_windows.go', 'package main');
    const native = id();
    expect(native).not.toBe(original);
    write('go.sum', 'new dependency');
    expect(id()).not.toBe(native);
  } finally {
    rmSync(service, { recursive: true, force: true });
  }
});

it('uses an optional official sequence for ordering, never a run ID or a fork sequence', () => {
  const env = { GITHUB_REPOSITORY: 'newbietan/CloudSSH', GITHUB_RUN_NUMBER: '125' };
  expect(localBuildOrder(env)).toBe('125');
  expect(localBuildOrder({ ...env, GITHUB_REPOSITORY: 'fork/CloudSSH' })).toBe('');
  expect(localBuildOrder({ GITHUB_RUN_ID: '999' })).toBe('');
  expect(localBuildOrder({ ...env, GITHUB_RUN_NUMBER: '123\nx' })).toBe('');
});
