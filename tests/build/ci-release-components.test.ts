import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { RDP_CONNECTOR_DOWNLOAD } from '../../src/rdp-schema';

const script = (file: string) => import(pathToFileURL(join(process.cwd(), 'scripts', file)).href);
const { artifactFor, releasePair, updateRelease, verifyInstaller, verifyRelease } = await script('ci-release-components.mjs');
const { rdpBuildId } = await script('component-build-id.js');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

it('only manages the two existing public releases and refuses to delete or replace others', () => {
  const local = { tag_name: 'cloudssh-local' };
  const rdp = { tag_name: 'rdp-connector-v3' };
  expect(releasePair([local, rdp])).toEqual([rdp, local]);
  for (const list of [[local], [local, local], [local, rdp, { tag_name: 'other' }],
    [{ ...local, immutable: true }, rdp], [local, { ...rdp, draft: true }]]) {
    expect(() => releasePair(list)).toThrow(/exactly two/);
  }
});

function rollingRelease() {
  const files = ['darwin.zip', 'linux.zip'];
  const title = 'CloudSSH Local';
  const build = 'a'.repeat(24);
  const packages = files.map(file => [file, sha('new-' + file)]);
  let nextId = 1;
  const assets = (prefix: string) => {
    const sums = files.map(name => `${sha(prefix + name)}  ${name}\n`).join('');
    return [...files, 'SHA256SUMS'].map(name => ({
      name, id: nextId++, size: 100, state: 'uploaded',
      digest: 'sha256:' + sha(name === 'SHA256SUMS' ? sums : prefix + name),
    }));
  };
  const current = { id: 42, name: title, tag_name: 'cloudssh-local', body: 'original', assets: assets('old-') };
  const store = {
    read: () => structuredClone(current),
    upload: (tag: string, names: string[]) => {
      expect(tag).toBe(current.tag_name);
      expect(names).toEqual([...files, 'SHA256SUMS']);
      for (const file of assets('new-')) current.assets.push({ ...file, name: 'next-' + file.name });
    },
    rename: (id: number, name: string) => {
      expect(current.assets.some(file => file.name === name)).toBe(false);
      const file = current.assets.find(a => a.id === id);
      if (!file) throw Error('Missing asset');
      file.name = name;
    },
    remove: (id: number) => {
      current.assets = current.assets.filter(file => file.id !== id);
    },
    edit: (id: number, data: { name: string; body: string }) => {
      expect(id).toBe(current.id);
      Object.assign(current, data);
    },
  };
  const run = () => updateRelease(store, store.read(), packages, build, title, 'Instructions');
  return { store, run, current, files };
}

it('swaps verified assets in place and makes a second run a no-op', async () => {
  const { run, current, store, files } = rollingRelease();
  expect(await run()).toBe(true);
  expect(current).toMatchObject({ id: 42, name: 'CloudSSH Local', tag_name: 'cloudssh-local' });
  expect(current.assets.map(a => a.name)).toEqual([...files, 'SHA256SUMS']);
  expect(current.assets[0].digest).toBe('sha256:' + sha('new-darwin.zip'));
  const published = store.read();
  expect(await run()).toBe(false);
  expect(current).toEqual(published);
});

it.each(['bad upload', 'interrupted rename', 'failed notes'])('restores the original files on %s', async fault => {
  const { run, current, store } = rollingRelease();
  const before = store.read();
  const { upload, rename } = store;
  if (fault === 'bad upload') {
    store.upload = (...args) => {
      upload(...args);
      current.assets.at(-1)!.digest = 'sha256:' + sha('wrong');
    };
  } else if (fault === 'interrupted rename') {
    store.rename = (id, name) => {
      if (name === 'linux.zip' && id > 3) throw Error('interrupted');
      rename(id, name);
    };
  } else {
    store.edit = () => { throw Error('could not update notes'); };
  }
  await expect(run()).rejects.toThrow();
  expect(current).toEqual(before);
});

it('resumes interrupted cleanup without rolling back the already committed files', async () => {
  const { run, current, store, files } = rollingRelease();
  const remove = store.remove;
  store.remove = id => {
    if (id === 2) throw Error('connection lost');
    remove(id);
  };
  await expect(run()).rejects.toThrow(/connection lost/);
  store.remove = remove;
  expect(await run()).toBe(false);
  expect(current.assets.map(a => a.name)).toEqual([...files, 'SHA256SUMS']);
  expect(current.assets.every(a => a.id > 3)).toBe(true);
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
  const tag = 'cloudssh-local';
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

it('keeps the deployed connector URL fixed and detects installer input changes separately', () => {
  expect(RDP_CONNECTOR_DOWNLOAD).toBe('https://github.com/newbietan/CloudSSH/releases/download/rdp-connector-v3/cloudssh-rdp-connector-windows-amd64.zip');
  const root = mkdtempSync(join(tmpdir(), 'rdp-tag-'));
  const write = (file: string, contents: string) => writeFileSync(join(root, file), contents);
  try {
    mkdirSync(join(root, 'tools/rdp-peer'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    for (const path of ['NOTICE', 'LICENSE', 'scripts/build-rdp-peer.sh', 'scripts/package-rdp-connector.sh', 'tools/rdp-peer/main.go']) write(path, 'original');
    const tag = rdpBuildId(root);
    write('tools/rdp-peer/stream_test.go', 'only tests');
    write('package.json', '{"version":"0.0.1"}');
    expect(rdpBuildId(root)).toBe(tag);
    write('tools/rdp-peer/main.go', 'updated');
    const next = rdpBuildId(root);
    expect(next).not.toBe(tag);
    write('scripts/package-rdp-connector.sh', 'new format');
    expect(rdpBuildId(root)).not.toBe(next);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
