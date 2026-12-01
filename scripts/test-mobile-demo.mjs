import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// A real loopback workerd + SQLite Durable Object, with temporary TLS and a synthetic
// user. Never load this project's local secrets, reuse any database, or deploy.
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'cloudssh-native-demo-'));
const writer = new TextEncoder();
const api = '/api/mobile/v1';
const fresh = (bytes = 32) => randomBytes(bytes).toString('base64url');
const hash = (data) => createHash('sha256').update(data).digest('base64url');
let worker;
let log = '';

async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  await new Promise((ok) => server.close(ok));
  return port;
}

try {
  const port = await freePort();
  const origin = `https://127.0.0.1:${port}`;
  const privateTLS = join(scratch, 'local-key.pem'), publicTLS = join(scratch, 'local-cert.pem');
  const certConfig = join(scratch, 'openssl.cnf');
  writeFileSync(certConfig, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:TRUE\n');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-config', certConfig,
    '-keyout', privateTLS, '-out', publicTLS], { stdio: 'ignore' });
  const ca = readFileSync(publicTLS);
  const passwordKey = randomBytes(32);
  const verifier = `pbkdf2$sha256$1000$${randomBytes(16).toString('base64url')}$${hash(passwordKey)}`;
  const config = join(scratch, 'wrangler.toml');
  const bindings = [['USER_DB', 'UserDBDO'], ['SSH_SESSION', 'SSHSessionDO'], ['SSH_SHARE', 'SSHShareDO'],
    ['MCP_EXECUTION', 'MCPExecutionDO'], ['MOBILE_AUTH', 'MobileAuthDO']];
  writeFileSync(config, `name = "cloudssh-mobile-local-fixture"
main = ${JSON.stringify(resolve(root, 'src/worker/index.ts'))}
compatibility_date = "2026-07-01"
[vars]
ADMIN_PASSWORD_HASH = ${JSON.stringify(verifier)}
REQUIRE_AUTH = "true"
${bindings.map(([name, cls]) => `[[durable_objects.bindings]]\nname = "${name}"\nclass_name = "${cls}"`).join('\n')}
[[migrations]]
tag = "fixture"
new_sqlite_classes = ${JSON.stringify(bindings.map(([, cls]) => cls))}
`);
  worker = spawn(process.execPath, [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--local', '--config', config,
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--persist-to', join(scratch, 'sqlite'),
    '--local-protocol', 'https', '--https-key-path', privateTLS, '--https-cert-path', publicTLS, '--show-interactive-dev-session', 'false'], {
    cwd: scratch, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
  });
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', (data) => { log = (log + data).slice(-5500); });

  function call(path, { payload, cookie, authorization, browser, expected = 200, method = payload === undefined ? 'GET' : 'POST' } = {}) {
    return new Promise((ok, fail) => {
      const body = payload === undefined ? null : JSON.stringify(payload);
      const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(browser ? { Origin: origin } : {}),
        ...(authorization ? { Authorization: authorization } : {}),
        ...(body !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) };
      assert.ok(path.startsWith('/') && !path.startsWith('//'));
      const req = request(origin + path, { ca, method, headers }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { if (data.length < 65_536) data += chunk; });
        res.on('error', fail);
        res.on('end', () => {
          if (res.statusCode !== expected) return fail(new Error(`HTTP ${res.statusCode}, expected ${expected} for ${path.split('?')[0]}`));
          ok({ headers: res.headers, data, json: () => JSON.parse(data) });
        });
      });
      req.setTimeout(2500, () => req.destroy(new Error('loopback timeout')));
      req.on('error', fail);
      req.end(body);
    });
  }
  let ready = false;
  for (let n = 0; n < 100 && worker.exitCode === null; n++) {
    try { ready = (await call(`${api}/capabilities`)).json().phase === 'pairing'; if (ready) break; }
    catch { await wait(250); }
  }
  assert.ok(ready, 'loopback Workerd did not start');
  const cookieFrom = (response) => response.headers['set-cookie'][0].split(';')[0];
  const cookie = cookieFrom(await call('/api/auth/password/login', { payload: { key: passwordKey.toString('base64url') }, browser: true }));
  const web = { cookie, browser: true };
  const sign = async (key, pieces) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key,
    writer.encode(pieces.join('\n')))).toString('base64url');
  async function pair(name) {
    const { id, uri } = (await call(`${api}/owner/pairings`, { ...web, method: 'POST', expected: 201 })).json();
    const invite = new URL(uri);
    assert.equal(invite.protocol + '//' + invite.host + invite.pathname, 'org.cloudssh.mobile.development://pair/v1');
    assert.equal(invite.searchParams.get('origin'), origin);
    const code = invite.searchParams.get('code');
    const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', device.publicKey)).toString('base64url');
    const proof = await sign(device.privateKey, ['cloudssh-mobile-pair-claim-v1', origin, hash(code), publicKey, name]);
    const claim = (await call(`${api}/pair/claim`, { payload: { code, publicKey, name, proof } })).json();
    assert.equal(claim.id, id);
    const signed = async (path, payload, method = payload === undefined ? 'GET' : 'POST') => {
      const now = Date.now(), nonce = fresh(16);
      const signature = await sign(device.privateKey, ['cloudssh-mobile-request-v1', origin, method, path, id, now,
        nonce, hash(payload === undefined ? '' : JSON.stringify(payload))]);
      return { method, payload, authorization: `CloudSSH-Device ${id}.${now}.${nonce}.${signature}` };
    };
    const native = async (path, payload, method, expected) => call(path, { ...await signed(path, payload, method), expected });
    await native(`${api}/servers`, undefined, 'GET', 401);
    await call(`${api}/owner/pairings/${id}/approve`, { ...web, payload: { confirmation: claim.confirmation } });
    const { accountId } = (await native(`${api}/pair/status`)).json();
    return { native, signed, id, accountId };
  }
  const host = 'testing.example.com';
  const synthetic = 'fixture-only password';
  const serverId = (await call('/api/servers', { cookie, expected: 201, payload: { name: 'Workerd demo', host, port: 22,
    auth_method: 'password', username: 'fixture', credential: synthetic, region: 'apac' } })).json().id;
  await call('/api/known-hosts', { cookie, payload: { host, port: 22, fingerprint: `SHA256:${Buffer.alloc(32, 7).toString('base64').slice(0, -1)}` } });
  const device = await pair('iPhone fixture A'), second = await pair('iPhone fixture B');
  assert.equal(device.accountId, second.accountId);
  const rows = (await device.native(`${api}/servers`)).json();
  assert.equal(rows.servers[0].id, serverId);
  assert.equal(rows.servers[0].status, 'ready');
  assert.ok(!JSON.stringify(rows).includes(synthetic));
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const receiver = await crypto.subtle.generateKey(curve, true, ['deriveBits']);
  const recipientKey = Buffer.from(await crypto.subtle.exportKey('raw', receiver.publicKey)).toString('base64url');
  const revision = rows.servers[0].revision;
  const update = { name: 'Renamed on iPhone', tags: ['fixture'], editRevision: rows.servers[0].editRevision };
  await device.native(`${api}/servers/${serverId}`, update, 'PUT');
  await second.native(`${api}/servers/${serverId}`, update, 'PUT', 409);
  assert.equal((await second.native(`${api}/servers`)).json().servers[0].name, update.name);
  const nonce = (await device.native(`${api}/grants/challenge`, { serverId, revision, recipientKey })).json();
  const redeem = `${api}/grants/redeem`;
  const signedRedeem = await device.signed(redeem, { nonce: nonce.nonce });
  const box = (await call(redeem, signedRedeem)).json();
  const peer = await crypto.subtle.importKey('raw', Buffer.from(box.senderKey, 'base64url'), curve, false, []);
  const agreement = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, receiver.privateKey, 256);
  const material = await crypto.subtle.importKey('raw', agreement, 'HKDF', false, ['deriveKey']);
  const aad = writer.encode(['cloudssh-mobile-ssh-v1', origin, device.accountId, device.id, serverId,
    revision, nonce.nonce, nonce.expiresAtMS, recipientKey, box.senderKey].join('\n'));
  const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.from(nonce.nonce, 'base64url'), info: aad },
    material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(box.iv, 'base64url'), additionalData: aad },
    aes, Buffer.from(box.ciphertext, 'base64url'));
  assert.equal(JSON.parse(new TextDecoder().decode(plain)).password, synthetic);
  await call(redeem, { ...signedRedeem, expected: 409 });
  await call(`${api}/owner/devices/${device.id}`, { ...web, method: 'DELETE' });
  await device.native(`${api}/servers`, undefined, 'GET', 401);
  await second.native(`${api}/servers`);
  await second.native(`${api}/device`, undefined, 'DELETE');
  await second.native(`${api}/servers`, undefined, 'GET', 401);
  console.log('Loopback Workerd (no mobile variables): two QR bindings, real SQLite sync and conflict, encrypted credential, replay denial and independent revocation passed.');
} catch (error) {
  console.error(error.message, '\n', log);
  process.exitCode = 1;
} finally {
  if (worker?.pid !== undefined && worker.exitCode === null) {
    try { process.kill(process.platform === 'win32' ? worker.pid : -worker.pid, 'SIGTERM'); } catch { /* already exited */ }
    for (let n = 0; n < 30 && worker.exitCode === null && worker.signalCode === null; n++) await wait(70);
  }
  rmSync(scratch, { recursive: true, force: true });
}
