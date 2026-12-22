import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { RDP_CONNECTOR_DOWNLOAD } from '../../src/worker/rdp-connector-download';

const script = (file: string) => import(pathToFileURL(join(process.cwd(), 'scripts', file)).href);
const { artifactFor, localReleaseTitle, verifyInstaller, verifyRelease } = await script('ci-release-components.mjs');
const { rdpConnectorTag } = await script('component-build-id.js');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

it('names Local releases by the publication date in Beijing, independent of the runner timezone', () => {
  expect(localReleaseTitle(new Date('2026-12-22T09:49:14Z'))).toBe('CloudSSH Local v20261222');
  expect(localReleaseTitle(new Date('2026-12-31T15:59:59Z'))).toBe('CloudSSH Local v20261231');
  expect(localReleaseTitle(new Date('2026-12-31T16:00:00Z'))).toBe('CloudSSH Local v20270101');
});

it('accepts only a single valid artifact from the proven run, repository, branch and commit', () => {
  const run = { id: 42, head_sha: 'a'.repeat(40), head_branch: 'test', repository_id: 5, head_repository_id: 5 };
  const item = { name: 'cloudssh-local-linux-arm64', id: 9, expired: false, digest: `sha256:${sha('zip')}`, workflow_run: run };
  const find = (...items: unknown[]) => artifactFor(items, item.name, '42', run.head_sha, 'test');
  expect(find(item)).toEqual(item);
  expect(() => find()).toThrow();
  expect(() => find(item, item)).toThrow();
  for (const change of [{ expired: true }, { digest: '' }, { id: -1 }, { name: 'other' }]) {
    expect(() => find({ ...item, ...change })).toThrow();
  }
  for (const change of [{ id: 41 }, { head_sha: 'b'.repeat(40) }, { head_branch: 'main' }, { head_repository_id: 6 }]) {
    expect(() => find({ ...item, workflow_run: { ...run, ...change } })).toThrow();
  }
});

it('checks inner hashes, common build ID and exact archive layout before promotion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-package-'));
  const binary = 'cloudssh-local';
  const id = 'a'.repeat(24);
  const write = (name: string, value: string) => writeFileSync(join(dir, name), value);
  const path = join(dir, 'package.zip');
  const files = ['LICENSE', 'THIRD-PARTY.txt', 'NOTICE', 'BUILD.txt', 'SHA256SUMS', binary];
  const pack = (...extra: string[]) => execFileSync('zip', ['-q', path, ...files, ...extra], { cwd: dir });
  try {
    for (const file of files) write(file, 'test');
    write('BUILD.txt', `${id}\n`);
    write('SHA256SUMS', `${sha('test')}  ${binary}\n`);
    pack();
    expect(verifyInstaller(path, binary, '')).toBe(id);
    expect(() => verifyInstaller(path, binary, 'b'.repeat(24))).toThrow(/build IDs/);
    write(binary, 'modified');
    pack();
    expect(() => verifyInstaller(path, binary, id)).toThrow(/checksum/);
    write('extra', 'not a release file');
    pack('extra');
    expect(() => verifyInstaller(path, binary, id)).toThrow(/ZIP contents/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reuses a complete published release but never accepts a draft or stale checksums', () => {
  const tag = 'cloudssh-local-' + 'a'.repeat(24);
  const names = ['darwin.zip', 'linux.zip'];
  const asset = (name: string, data: string) => ({ name, digest: `sha256:${sha(data)}`, size: data.length, state: 'uploaded' });
  const checksums = names.map(name => `${sha(name)}  ${name}\n`).join('');
  const assets = [asset('SHA256SUMS', checksums), ...names.map(name => asset(name, name))];
  const release = { tag_name: tag, draft: false, prerelease: false, assets };
  expect(() => verifyRelease(release, tag, names)).not.toThrow();
  for (const change of [{ draft: true }, { prerelease: true }, { tag_name: 'wrong' },
    { assets: assets.slice(1) }, { assets: [...assets, asset('extra', 'file')] },
    { assets: [asset('SHA256SUMS', 'stale'), ...assets.slice(1)] }]) {
    expect(() => verifyRelease({ ...release, ...change }, tag, names)).toThrow();
  }
});

it('derives a pinned connector URL from production inputs without using the shared latest release', () => {
  expect(RDP_CONNECTOR_DOWNLOAD).toMatch(/^https:\/\/github\.com\/newbietan\/CloudSSH\/releases\/download\/rdp-connector-[a-f0-9]{24}\/cloudssh-rdp-connector-windows-amd64\.zip$/);
  const root = mkdtempSync(join(tmpdir(), 'rdp-tag-'));
  const write = (file: string, contents: string) => writeFileSync(join(root, file), contents);
  try {
    mkdirSync(join(root, 'tools/rdp-peer'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    for (const path of ['NOTICE', 'LICENSE', 'scripts/build-rdp-peer.sh', 'scripts/package-rdp-connector.sh', 'tools/rdp-peer/main.go']) write(path, 'original');
    const tag = rdpConnectorTag(root);
    write('tools/rdp-peer/stream_test.go', 'only tests');
    write('package.json', '{"version":"0.0.1"}');
    expect(rdpConnectorTag(root)).toBe(tag);
    write('tools/rdp-peer/main.go', 'updated');
    const next = rdpConnectorTag(root);
    expect(next).not.toBe(tag);
    write('scripts/package-rdp-connector.sh', 'new format');
    expect(rdpConnectorTag(root)).not.toBe(next);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
