// Only run the publisher from the verified main checkout. Treat artifacts as data:
// never check out test, install dependencies, unpack arbitrary paths or run an installer.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rdpConnectorTag } from './component-build-id.js';

const repo = 'newbietan/CloudSSH';
const web = `https://github.com/${repo}`;
const targets = ['darwin-amd64', 'darwin-arm64', 'linux-amd64', 'linux-arm64', 'windows-amd64', 'windows-arm64'];
const connector = 'cloudssh-rdp-connector-windows-amd64';
const maxBuffer = 32 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = entries => entries.map(([name, hash]) => `${hash}  ${name}\n`).join('');

async function api(path, allowMissing = false) {
  const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
  return response.json();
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

// Existing tags are immutable. Different test run numbers, compiler versions and ZIP
// timestamps can change the bytes; verify the published set against its OWN manifest.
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

// Only the public title is date-based. Same-day builds still have distinct content tags.
export function localReleaseTitle(now = new Date()) {
  const date = now.toLocaleDateString('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return `CloudSSH Local v${date.replace(/\D/g, '')}`;
}

async function publish(dir, tag, packages, title, instructions, doc, run, latest) {
  const files = packages.map(([file]) => file);
  const endpoint = `releases/tags/${tag}`;
  let release = await api(endpoint, true);
  if (!release) {
    if (await api(`git/ref/tags/${tag}`, true)) throw Error(`Tag already exists without release: ${tag}`);
    const sha = process.env.GITHUB_SHA;
    const notes = `${instructions}\n\n安装前请使用 SHA256SUMS 校验 ZIP。` +
      `\n\n[安装与更新说明](${web}/blob/${sha}/docs/${doc}.md) · [源码](${web}/commit/${sha}) · [官方构建](${web}/actions/runs/${run})`;
    writeFileSync(join(dir, 'SHA256SUMS'), manifest(packages));
    execFileSync('gh', ['release', 'create', tag, '--repo', repo, '--target', sha,
      '--title', title, '--notes', notes, `--latest=${latest}`,
      ...files, 'SHA256SUMS'], { cwd: dir, stdio: 'inherit' });
    release = await api(endpoint);
    for (const [file, hash] of packages) {
      if (!release.assets.some(a => a.name === file && a.digest === `sha256:${hash}`)) {
        throw Error(`Uploaded asset digest mismatch: ${file}`);
      }
    }
  }
  verifyRelease(release, tag, files);
  const message = `Verified [${tag}](${web}/releases/tag/${tag})`;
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
  const mainRef = await api('git/ref/heads/main');
  if (mainRef.object?.sha !== env.GITHUB_SHA) throw Error('Refusing to publish a superseded main push');
  const dir = mkdtempSync(join(tmpdir(), 'cloudssh-release-'));
  try {
    const { id, packages, windows } = await prepare(dir, env);
    const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
    // Only Local owns /releases/latest, for universal downloads from self-hosted sites.
    await publish(dir, rdpConnectorTag(), windows, `CloudSSH RDP Connector · Windows x64 (v${version})`,
      '通用安装包不含设备授权。配置新设备时，请从站内 WebRTC 直连配置下载专用 ZIP。',
      'rdp-peer', env.GITHUB_RUN_ID, false);
    await publish(dir, `cloudssh-local-${id}`, packages, localReleaseTitle(),
      `适用于 CloudSSH v${version}，构建标识：\`${id}\`。\n\n` +
      '通用本地 SSH / SFTP 组件。macOS 请选择 darwin；Apple 芯片选 arm64，Intel / AMD x64 选 amd64。升级前请结束本地会话。',
      'local-ssh', env.TESTED_RUN_ID, true);
    appendFileSync(env.GITHUB_OUTPUT, `local_id=${id}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env);
