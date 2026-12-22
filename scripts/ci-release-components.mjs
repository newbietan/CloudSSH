// Only run the publisher from the verified main checkout. Treat artifacts as data:
// never check out test, install dependencies, unpack arbitrary paths or run an installer.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rdpBuildId } from './component-build-id.js';

const repo = 'newbietan/CloudSSH';
const web = `https://github.com/${repo}`;
const targets = ['darwin-amd64', 'darwin-arm64', 'linux-amd64', 'linux-arm64', 'windows-amd64', 'windows-arm64'];
const connector = 'cloudssh-rdp-connector-windows-amd64';
const maxBuffer = 32 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = entries => entries.map(([name, hash]) => `${hash}  ${name}\n`).join('');

async function api(path, method = 'GET', data) {
  const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    method, body: JSON.stringify(data),
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw Error(`${method} ${path}: HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

export function artifactFor(artifacts, name, run, sha, branch) {
  const matches = artifacts.filter(item => item.name === name);
  const a = matches[0];
  const source = a?.workflow_run;
  if (matches.length !== 1 || a.expired || !Number.isSafeInteger(a.id) || a.id <= 0 ||
      !/^sha256:[a-f0-9]{64}$/.test(a.digest) || String(source?.id) !== run ||
      source.head_sha !== sha || source.head_branch !== branch || source.head_repository_id !== source.repository_id) {
    throw Error(`Missing, ambiguous or untrusted artifact: ${name}`);
  }
  return a;
}

function download(artifact, path) {
  const bytes = execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${artifact.id}/zip`], { maxBuffer });
  if (`sha256:${sha256(bytes)}` !== artifact.digest) throw Error(`Artifact digest mismatch: ${artifact.name}`);
  writeFileSync(path, bytes);
}

function zipReader(path, expected) {
  const unzip = (...args) => execFileSync('unzip', args, { maxBuffer, env: { PATH: process.env.PATH } });
  const names = unzip('-Z1', path).toString().trimEnd().split('\n').sort();
  if (names.length !== expected.length || expected.sort().some((name, i) => name !== names[i])) {
    throw Error(`Unexpected ZIP contents: ${path}`);
  }
  return name => unzip('-p', path, name);
}

export function verifyInstaller(path, binary, localId) {
  const local = localId !== undefined;
  const files = local ? ['BUILD.txt', 'LICENSE', 'NOTICE', 'THIRD-PARTY.txt'] : ['LICENSES.txt'];
  const read = zipReader(path, [binary, 'SHA256SUMS', ...files]);
  const bytes = read(binary);
  if (!bytes.length || read('SHA256SUMS').toString() !== manifest([[binary, sha256(bytes)]])) {
    throw Error(`Installer checksum mismatch: ${binary}`);
  }
  if (!local) return;
  const id = read('BUILD.txt').toString().trim();
  if (!/^[a-f0-9]{24}$/.test(id) || (localId && localId !== id)) throw Error('Inconsistent Local build IDs');
  return id;
}

async function prepare(dir, env) {
  const { TESTED_RUN_ID, TESTED_SHA, GITHUB_RUN_ID, GITHUB_SHA } = env;
  const local = await api(`actions/runs/${TESTED_RUN_ID}/artifacts?per_page=100`);
  const packages = [];
  let id = '';
  for (const target of targets) {
    const name = `cloudssh-local-${target}`;
    const file = `${name}.zip`;
    const path = join(dir, file);
    // Promote the exact ZIP from the full test push, not a rebuild or the latest branch tip.
    download(artifactFor(local.artifacts, name, TESTED_RUN_ID, TESTED_SHA, 'test'), path);
    id = verifyInstaller(path, target.startsWith('windows') ? 'cloudssh-local.exe' : 'cloudssh-local', id);
    packages.push([file, sha256(readFileSync(path))]);
  }
  const rdp = await api(`actions/runs/${GITHUB_RUN_ID}/artifacts?per_page=100`);
  const archive = join(dir, 'rdp-artifact.zip');
  download(artifactFor(rdp.artifacts, `rdp-connector-release-${GITHUB_SHA}`, GITHUB_RUN_ID, GITHUB_SHA, 'main'), archive);
  const file = `${connector}.zip`;
  const read = zipReader(archive, [file, 'SHA256SUMS']);
  const zip = read(file);
  const windows = [[file, sha256(zip)]];
  if (read('SHA256SUMS').toString() !== manifest(windows)) throw Error('Connector ZIP checksum mismatch');
  writeFileSync(join(dir, file), zip);
  verifyInstaller(join(dir, file), `${connector}.exe`);
  return { id, packages, windows };
}

// The same build can be packaged with different ZIP timestamps or run numbers.
// Validate its published files against their own manifest before deciding to reuse it.
export function verifyRelease(release, tag, files) {
  const assets = release.assets;
  if (release.tag_name !== tag || release.draft || release.prerelease || assets.length !== files.length + 1 ||
      assets.some(a => a.state !== 'uploaded' || !a.size || !/^sha256:[a-f0-9]{64}$/.test(a.digest))) {
    throw Error(`Invalid or incomplete release: ${tag}`);
  }
  const digests = new Map(assets.map(a => [a.name, a.digest.slice(7)]));
  const checksums = manifest(files.map(file => [file, digests.get(file)]));
  if (files.some(file => !digests.has(file)) || sha256(checksums) !== digests.get('SHA256SUMS')) {
    throw Error(`Invalid release files or checksums: ${tag}`);
  }
}

// These two public releases already exist. Never create a release, delete a release,
// move a Git ref, or guess at another release if one of the two is missing.
const localTag = 'cloudssh-local';
const rdpTag = 'rdp-connector-v3'; // Deployed Workers already use this path.
const marker = id => `<!-- cloudssh-checksums:${id} -->`;
const asset = (release, name) => release.assets.find(a => a.name === name);

export function releasePair(releases) {
  const pair = [rdpTag, localTag].map(tag => releases.find(r => r.tag_name === tag));
  if (releases.length !== 2 || pair.some(r => !r || r.draft || r.prerelease || r.immutable)) {
    throw Error('Expected exactly two editable public releases: cloudssh-local and rdp-connector-v3');
  }
  return pair;
}

function githubStore(dir) {
  return {
    read: id => api(`releases/${id}`),
    rename: (id, name) => api(`releases/assets/${id}`, 'PATCH', { name }),
    remove: id => api(`releases/assets/${id}`, 'DELETE'),
    edit: (id, data) => api(`releases/${id}`, 'PATCH', data),
    upload(tag, names) {
      for (const name of names) copyFileSync(join(dir, name), join(dir, 'next-' + name));
      execFileSync('gh', ['release', 'upload', tag, '--repo', repo, ...names.map(name => 'next-' + name)],
        { cwd: dir, stdio: 'inherit' });
    },
  };
}

// GitHub has no atomic multi-file swap. Keep originals until the new files have
// been checked AND the new SHA256SUMS asset ID has been committed in the notes.
// The checksum backup is always the last backup removed after a successful swap.
async function recover(store, release, names) {
  const checksums = asset(release, 'SHA256SUMS');
  const committed = asset(release, 'previous-SHA256SUMS') && checksums &&
    release.body?.includes(marker(checksums.id));
  // Never discard the only good copy if a previous run or a manual edit left a damaged set.
  const restored = names.map(name => {
    const original = !committed && asset(release, 'previous-' + name);
    return { ...(original || asset(release, name)), name };
  });
  verifyRelease({ ...release, assets: restored }, release.tag_name, names.slice(0, -1));
  for (const name of names) {
    const backup = asset(release, 'previous-' + name);
    if (!backup) continue;
    if (committed) {
      await store.remove(backup.id);
    } else {
      const current = asset(release, name);
      if (current) await store.remove(current.id);
      await store.rename(backup.id, name);
    }
  }
  for (const name of names) {
    const pending = asset(release, 'next-' + name);
    if (pending) await store.remove(pending.id);
  }
}

export async function updateRelease(store, release, packages, build, title, notes) {
  const { id, tag_name: tag } = release;
  const files = packages.map(([file]) => file);
  const entries = [...packages, ['SHA256SUMS', sha256(manifest(packages))]];
  const names = entries.map(([name]) => name);
  const buildInfo = `构建标识：\`${build}\``;
  // A cancelled previous job may have stopped at any point during the swap.
  if (release.assets.some(a => /^(next|previous)-/.test(a.name))) {
    await recover(store, release, names);
    release = await store.read(id);
  }
  verifyRelease(release, tag, files);
  if (release.body?.includes(buildInfo)) return false;

  try {
    await store.upload(tag, names);
    const staged = await store.read(id);
    for (const [name, hash] of entries) {
      const next = asset(staged, 'next-' + name);
      if (next?.state !== 'uploaded' || next.digest !== `sha256:${hash}` ||
          asset(staged, name)?.id !== asset(release, name).id) {
        throw Error(`Staged file mismatch or concurrent change: ${name}`);
      }
    }
    for (const name of names) {
      await store.rename(asset(release, name).id, 'previous-' + name);
      await store.rename(asset(staged, 'next-' + name).id, name);
    }
    const swapped = await store.read(id);
    const live = swapped.assets.filter(a => names.includes(a.name));
    verifyRelease({ ...swapped, assets: live }, tag, files);
    for (const [name, hash] of entries) {
      if (asset(swapped, name).digest !== `sha256:${hash}`) throw Error(`Published file mismatch: ${name}`);
    }
    const receipt = marker(asset(swapped, 'SHA256SUMS').id);
    await store.edit(id, { name: title, body: `${notes}\n\n${buildInfo}\n\n${receipt}` });
  } finally {
    await recover(store, await store.read(id), names);
  }
  const published = await store.read(id);
  verifyRelease(published, tag, files);
  if (!published.body?.includes(buildInfo)) throw Error(`Release update not committed: ${tag}`);
  return true;
}

async function publish(dir, release, packages, build, title, instructions, doc, run) {
  const sha = process.env.GITHUB_SHA;
  const notes = `${instructions}\n\n安装前请使用 SHA256SUMS 校验 ZIP。` +
    `\n\n[安装与更新说明](${web}/blob/${sha}/docs/${doc}.md) · [源码](${web}/commit/${sha}) · [官方构建](${web}/actions/runs/${run})`;
  writeFileSync(join(dir, 'SHA256SUMS'), manifest(packages));
  const changed = await updateRelease(githubStore(dir), release, packages, build, title, notes);
  const message = `${changed ? 'Updated' : 'Reused'} [${title}](${web}/releases/tag/${release.tag_name}) · ${build}`;
  console.log(message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

async function main(env) {
  if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/main' ||
      ![env.GITHUB_SHA, env.TESTED_SHA].every(sha => /^[a-f0-9]{40}$/.test(sha)) ||
      ![env.GITHUB_RUN_ID, env.TESTED_RUN_ID].every(id => /^[1-9]\d*$/.test(id)) ||
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== env.GITHUB_SHA) {
    throw Error('Expected verified main push and test run metadata');
  }
  const dir = mkdtempSync(join(tmpdir(), 'cloudssh-release-'));
  try {
    const { id, packages, windows } = await prepare(dir, env);
    const mainRef = await api('git/ref/heads/main');
    if (mainRef.object?.sha !== env.GITHUB_SHA) throw Error('Refusing to publish a superseded main push');
    const [rdp, local] = releasePair(await api('releases?per_page=3'));
    await publish(dir, rdp, windows, rdpBuildId(), 'CloudSSH RDP Connector (Windows x64)',
      '通用安装包不含设备授权。配置新设备时，请从站内 WebRTC 直连配置下载专用 ZIP。',
      'rdp-peer', env.GITHUB_RUN_ID);
    await publish(dir, local, packages, id, 'CloudSSH Local',
      '通用本地 SSH / SFTP 组件。macOS 请选择 darwin；Apple 芯片选 arm64，Intel / AMD x64 选 amd64。升级前请结束本地会话。',
      'local-ssh', env.TESTED_RUN_ID);
    appendFileSync(env.GITHUB_OUTPUT, `local_id=${id}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env);
