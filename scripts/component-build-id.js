const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

// A single content ID for all six packages. Hash uncompressed offline assets, not
// platform binaries, compression metadata, Git state, CI artifact IDs or timestamps.
function componentBuildId(service, assets, prefix) {
  const hash = createHash('sha256');
  function add(name, bytes) {
    const data = Buffer.from(bytes);
    hash.update(`${name}\0${data.length}\0`).update(data);
  }
  for (const file of readdirSync(service).sort()) {
    if (file === 'go.mod' || file === 'go.sum' || (file.endsWith('.go') && !file.endsWith('_test.go'))) {
      add(file, readFileSync(join(service, file), 'utf8').replace(/\r\n/g, '\n'));
    }
  }
  for (const name of [...assets.keys()].sort()) add(`${prefix}/${name}`, assets.get(name));
  return hash.digest('hex').slice(0, 24);
}

exports.localBuildId = (service, assets) => componentBuildId(service, assets, 'web');

// Pin Worker downloads to the matching installer, not GitHub's shared latest release.
// A clean frontend/Worker build can derive this tag without Go, Git or network access.
exports.rdpConnectorTag = (root = join(__dirname, '..')) => {
  const packaging = new Map();
  for (const path of ['LICENSE', 'NOTICE', 'scripts/build-rdp-peer.sh', 'scripts/package-rdp-connector.sh']) {
    packaging.set(path, readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n'));
  }
  return 'rdp-connector-' + componentBuildId(join(root, 'tools/rdp-peer'), packaging, 'package');
};

// Only official builds have a common ordering. Never order opaque hashes or
// advertise a downgrade when a newer test component visits an older deployment.
exports.localBuildOrder = (env) => {
  // Production reuses the verified test package's order, not the later deployment's.
  const order = env.CLOUDSSH_LOCAL_TEST_RUN_NUMBER ?? env.GITHUB_RUN_NUMBER ?? '';
  return env.GITHUB_REPOSITORY === 'newbietan/CloudSSH' && /^[1-9]\d{0,14}$/.test(order) ? order : '';
};
