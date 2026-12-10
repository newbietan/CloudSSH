import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { Duplex } from 'node:stream';
import { createSecureContext, TLSSocket } from 'node:tls';
import { gunzipSync } from 'node:zlib';
import { RDP_CONNECT_KEY_HEADER } from '../../src/rdp-schema';
import { testRdpGrant } from '../fixtures/rdp-connect';
import { referenceBindingPeer } from '../fixtures/rdp-credssp-reference';
import { expect, test, type Page } from './fixtures';

// Actual pthreads/WASM require cross-origin isolation. The mobile WebKit suite uses the
// SDL stub for workspace gestures. These Chromium cases exercise the shipped native parser.
const id = '12345678-1234-1234-1234-123456789abc';
const path = `/rdp/${id}`;
const api = `/api/rdp/profiles/${id}`;
test.beforeEach(async ({ page }) => {
  const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
  const asset = (file: string) => readFileSync(`${__dirname}/../../src/worker/rdp-client/${file}`);
  await page.route(`**${path}`, r => r.fulfill({ contentType: 'text/html', headers: isolation,
    body: `<iframe src="${path}/client" data-connect-saved="true"></iframe>` }));
  await page.route(`**${path}/client`, r => r.fulfill({ contentType: 'text/html', headers: isolation, body: asset('index.rdp-text') }));
  for (const [url, file] of [['desktop', 'desktop'], ['rdp-socket', 'rdp-socket'], ['sdl-freerdp', 'vendor/sdl-freerdp']]) {
    await page.route(`**/rdp/assets/${url}.js`, r => r.fulfill({ contentType: 'text/javascript', headers: isolation, body: asset(`${file}.rdp-text`) }));
  }
  await page.route('**/rdp/assets/sdl-freerdp.wasm', r => r.fulfill({ contentType: 'application/wasm',
    headers: isolation, body: gunzipSync(asset('vendor/sdl-freerdp-gzip.rdp-bin')) }));
  await page.route(`**${api}`, r => r.request().method() === 'GET' ? r.fulfill({ json: {
    id, name: 'Local test', route: 'direct', host: 'rdp.example.net', revision: 1, hasLogin: true, fingerprint: null,
  } }) : r.fallback());
});

test('the bundled SDL client reads the no-hotkeys preset before Windows sign-in', async ({ page }) => {
  // Finish JS initialization without ever delivering a ticket, credentials, or network target.
  await page.route(`**${api}/connect`, r => r.request().method() === 'POST'
    ? r.fulfill({ status: 409, json: { code: 'profile_changed' } }) : r.fallback());
  await page.goto(path);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#status')).toContainText('Device settings changed');
  const canvas = frame.locator('#canvas');
  await canvas.evaluate(el => {
    const module = Reflect.get(window, 'Module');
    const read = module.FS.read.bind(module.FS);
    module.FS.read = (stream: { path: string }, bytes: Uint8Array, offset: number, length: number, pos?: number) => {
      const n = read(stream, bytes, offset, length, pos);
      if (n > 0 && stream.path.endsWith('/sdl-freerdp.json')) {
        el.dataset.presetRead = (el.dataset.presetRead ?? '') + new TextDecoder().decode(bytes.slice(offset, offset + n));
      }
      return n;
    };
    // The real native client loads its SDL settings even for /help; no socket or Windows is needed.
    module.callMain(['/help']);
  });
  await expect(canvas).toHaveAttribute('data-preset-read', '{"SDL_KeyModMask":["KMOD_NONE"]}');
});

test('the bundled MEMFS enforces shared-drive limits on creation, append, and resize', async ({ page }) => {
  await page.route(`**${api}/connect`, r => r.request().method() === 'POST'
    ? r.fulfill({ status: 409, json: { code: 'profile_changed' } }) : r.fallback());
  await page.goto(path);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#status')).toContainText('Device settings changed');
  const result = await frame.locator('html').evaluate(() => {
    const fs = Reflect.get(window, 'Module').FS;
    const shared = '/cloudssh-share';
    const filename = `${shared}/report.txt`;
    let scans = 0;
    const readdir = fs.readdir.bind(fs);
    fs.readdir = (path: string) => {
      if (path === shared) scans++;
      return readdir(path);
    };
    fs.writeFile(filename, new Uint8Array([1, 2, 3]));
    const stream = fs.open(filename, 'a');
    for (let value = 4; value < 12; value++) fs.write(stream, new Uint8Array([value]), 0, 1);
    const appended = Array.from(fs.readFile(filename));
    fs.ftruncate(stream.fd, 2);
    const errorCode = (action: () => void) => {
      try { action(); return undefined; }
      catch (error) { return (error as { errno?: number }).errno; }
    };
    const resizeError = errorCode(() => fs.ftruncate(stream.fd, 129 * 1024 * 1024));
    fs.close(stream);
    const directory = `${shared}${'/folder'.repeat(8)}`;
    fs.mkdirTree(directory);
    const depthError = errorCode(() => fs.writeFile(`${directory}/report.txt`, new Uint8Array()));
    return { appended, bytes: Array.from(fs.readFile(filename)), resizeError, depthError, scans };
  });
  expect(result).toEqual({
    appended: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], bytes: [1, 2], resizeError: 51, depthError: 51, scans: 1,
  });
});

test('shared-drive usage includes open unlinked files and updates after rename', async ({ page }) => {
  const script = readFileSync(`${__dirname}/../../src/worker/rdp-client/desktop.rdp-text`, 'utf8')
    .replace('const MAX_FILE_BYTES = 128 * 1024 * 1024;', 'const MAX_FILE_BYTES = 8;')
    .replace('const MAX_TOTAL_BYTES = 256 * 1024 * 1024;', 'const MAX_TOTAL_BYTES = 16;');
  await page.route('**/rdp/assets/desktop.js', r => r.fulfill({ contentType: 'text/javascript', body: script }));
  await page.route(`**${api}/connect`, r => r.request().method() === 'POST'
    ? r.fulfill({ status: 409, json: { code: 'profile_changed' } }) : r.fallback());
  await page.goto(path);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#status')).toContainText('Device settings changed');
  const result = await frame.locator('html').evaluate(() => {
    const fs = Reflect.get(window, 'Module').FS;
    const report = '/cloudssh-share/report.txt';
    const draft = '/cloudssh-share/draft.txt';
    fs.writeFile(report, new Uint8Array(8));
    fs.writeFile(draft, new Uint8Array(8));
    const previous = fs.open(draft, 'r');
    fs.unlink(draft);
    const next = fs.open(draft, 'w');
    const tryWrite = (stream: unknown) => {
      try { return fs.write(stream, new Uint8Array([1]), 0, 1); }
      catch (error) { return (error as { errno?: number }).errno; }
    };
    const whileOpen = tryWrite(next);
    fs.close(previous);
    fs.write(next, new Uint8Array(4), 0, 4);
    const reportReader = fs.open(report, 'r');
    fs.rename(draft, report);
    fs.ftruncate(next.fd, 8);
    const notes = fs.open('/cloudssh-share/notes.txt', 'w');
    const beforeClose = tryWrite(notes);
    fs.close(reportReader);
    const afterClose = tryWrite(notes);
    fs.close(notes);
    fs.ftruncate(next.fd, 4);
    fs.close(next);
    fs.writeFile(draft, new Uint8Array(8));
    return { whileOpen, beforeClose, afterClose, reportBytes: fs.stat(report).size, draftBytes: fs.stat(draft).size };
  });
  expect(result).toEqual({ whileOpen: 51, beforeClose: 51, afterClose: 1, reportBytes: 4, draftBytes: 8 });
});

test('the bundled FreeRDP accepts the activation policy and emits an NLA negotiation request', async ({ page }) => {
  await page.route(`**${api}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    const json = await testRdpGrant(r.request().headers()[RDP_CONNECT_KEY_HEADER.toLowerCase()], {
      origin: new URL(r.request().url()).origin, profile: id, revision: 1, transport: 'relay', ticket: '1'.repeat(64),
    }, { username: 'tester', domain: '', password: 'synthetic' });
    return r.fulfill({ json });
  });
  // Only the carrier is fake. No Windows endpoint: inspect the first TPKT/X.224 request,
  // never record its cookie, return server bytes, or proceed to TLS/CredSSP.
  await page.route('**/rdp/assets/rdp-socket.js', r => r.fulfill({ contentType: 'text/javascript', body: `
    window.createCloudSshRdpSocket = () => {
      const socket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3, readyState: 0,
        send(value) {
          const b = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
          const n = b.length;
          if (n >= 19 && b[0] === 3 && b[1] === 0 && ((b[2] << 8) | b[3]) === n && b[5] === 0xe0 &&
              b[n-8] === 1 && b[n-6] === 8 && b[n-5] === 0 && (b[n-4] & 2)) document.documentElement.dataset.nlaRequest = 'yes';
        }, close() { this.readyState = 3; }
      };
      queueMicrotask(() => { socket.readyState = 1; socket.onopen?.(new Event('open')); });
      return socket;
    };
  ` }));
  await page.goto(path);
  await expect(page.frameLocator('iframe').locator('html')).toHaveAttribute('data-nla-request', 'yes', { timeout: 12_000 });
});

test('the bundled LibreSSL TLS 1.3 ClientHello advertises psk_key_exchange_modes', async ({ page }) => {
  await mockTlsLogin(page, 'rdp.example.net');
  let pskKexModes: number[] | undefined;
  let offersTls13 = false;
  await page.routeWebSocket('**/api/rdp/session', ws => {
    let negotiated = false;
    ws.onMessage(message => {
      if (typeof message === 'string') {
        if (JSON.parse(message).type === 'ticket') ws.send(JSON.stringify({ type: 'ready', lease: id }));
        return;
      }
      const buf = Buffer.from(message);
      if (!negotiated) {
        negotiated = true;
        ws.send(x224Hybrid);
        return;
      }
      if (buf.length > 44 && buf[0] === 0x16 && buf[5] === 0x01) {
        let pos = 5 + 4 + 2 + 32;
        pos += 1 + buf[pos];
        pos += 2 + buf.readUInt16BE(pos);
        pos += 1 + buf[pos];
        const end = pos + 2 + buf.readUInt16BE(pos);
        pos += 2;
        while (pos + 4 <= end) {
          const extType = buf.readUInt16BE(pos);
          const extLen = buf.readUInt16BE(pos + 2);
          const data = buf.subarray(pos + 4, pos + 4 + extLen);
          if (extType === 43 && data.length >= 3) {
            for (let i = 1; i + 1 < data.length; i += 2) {
              if (data.readUInt16BE(i) === 0x0304) offersTls13 = true;
            }
          }
          if (extType === 45 && data.length >= 2) {
            pskKexModes = Array.from(data.subarray(1, 1 + data[0]));
          }
          pos += 4 + extLen;
        }
        void ws.close({ code: 1000 });
      }
    });
  });
  await page.goto(path);
  await expect.poll(() => offersTls13, { timeout: 12_000 }).toBe(true);
  expect(pskKexModes).toContain(1);
});

for (const fallback of [true, false]) {
  test(fallback ? 'a failed peer preflight uses the saved IPv6 name on the TCP relay'
    : 'a connector-only session never supplies a public authentication name', async ({ page }) => {
    const host = '2606:4700:4700::1111';
    const target = fallback ? { route: 'direct', host, port: 53389 } : { route: 'connector', host: '' };
    await page.route(`**${api}`, r => r.request().method() === 'GET' ? r.fulfill({ json: {
      id, ...target, revision: 3, name: 'Bound fixture', hasLogin: true, fingerprint: null, connector: { state: 'online' },
    } }) : r.fallback());
    const requests: string[] = [];
    await page.route(`**${api}/connect`, async r => {
      if (r.request().method() !== 'POST') return r.fallback();
      const headers = r.request().headers();
      expect(headers['x-cloudssh-rdp-saved-revision']).toBe('3');
      const transport = headers['x-cloudssh-rdp-transport'] === 'device' ? 'device' : 'relay';
      requests.push(transport);
      return r.fulfill({ json: await testRdpGrant(headers[RDP_CONNECT_KEY_HEADER.toLowerCase()], {
        origin: new URL(r.request().url()).origin, profile: id, revision: 3, transport, ticket: String(requests.length).repeat(64),
      }, { username: 'tester', domain: '', password: 'synthetic' }) });
    });
    await page.route('**/rdp/assets/rdp-peer.js', r => r.fulfill({ contentType: 'text/javascript', body: `
      window.prepareCloudSshPeerCarrier = async () => { if (${fallback}) throw new Error('peer_unavailable'); return { close() {} }; };` }));
    await page.route('**/rdp/assets/sdl-freerdp.js', r => r.fulfill({ contentType: 'text/javascript', body: `
      const m = window.Module; m.FS = { mkdirTree() {}, writeFile() {} };
      m.callMain = args => { document.documentElement.dataset.targets = args.filter(a => a.startsWith('/v:') || a.startsWith('/server-name:')).join(' '); };
      m.onRuntimeInitialized();` }));
    await page.goto(path);
    await expect(page.frameLocator('iframe').locator('html')).toHaveAttribute('data-targets',
      fallback ? '/v:127.0.0.1:3389 /server-name:' + host : '/v:127.0.0.1:3389');
    expect(requests).toEqual(fallback ? ['device', 'relay'] : ['device']);
  });
}

test('a mismatched profile or malformed TCP authority stops before requesting credentials', async ({ page }) => {
  const saved = { id, route: 'direct', host: 'rdp.example.net', revision: 3, hasLogin: true, fingerprint: null };
  let profile = saved;
  await page.route(`**${api}`, r => r.request().method() === 'GET' ? r.fulfill({ json: profile }) : r.fallback());
  // No connect mock: the strict fixture fails the test on any attempted ticket request.
  for (const override of [{ id: '12345678-1234-1234-1234-123456789abd' }, { route: 'unknown' },
    ...['', 'rdp.example.net:53389', '[2606:4700:4700::1111]', 'rdp.example.net /cert:ignore',
      'rdp.example.net/path', 'rdp.example.net\n', 'host..example.net', 'a'.repeat(254)].map(host => ({ host }))]) {
    profile = { ...saved, ...override };
    await page.goto(path);
    await expect(page.frameLocator('iframe').locator('#status')).toContainText('Device or session changed');
  }
});

const nativeCases = [
  { end: 'activation timeout', host: '93.184.215.14' },
  { end: 'browser deadline', host: '2606:4700:4700::1111' },
  { end: 'transport close', host: 'rdp.example.net' },
  { end: 'binding silence', host: 'rdp.example.net' },
  { end: 'binding silence on old relay', host: 'rdp.example.net' },
  { end: 'binding partial reply', host: 'rdp.example.net' },
  { end: 'binding error reply', host: 'rdp.example.net' },
  { end: 'binding unacknowledged close', host: 'rdp.example.net' },
] as const;
for (const { end, host } of nativeCases) {
  test(`the real WASM reports its NLA substate on ${end}`, ({ page }) => exerciseNlaEnd(page, end, host));
}

const cert = readFileSync(`${__dirname}/../fixtures/rdp-nla-test-cert.pem`);
const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
const x224Hybrid = Buffer.from('030000130ed000000000000200080002000000', 'hex');

async function mockTlsLogin(page: Page, host: string, password = 'synthetic') {
  await page.route(`**${api}`, r => r.request().method() === 'GET' ? r.fulfill({ json: {
    id, name: 'TLS fixture', route: 'direct', host, port: 53389, revision: 1, hasLogin: true, fingerprint,
  } }) : r.fallback());
  let attempts = 0;
  await page.route(`**${api}/connect`, async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    attempts++;
    return r.fulfill({ json: await testRdpGrant(r.request().headers()[RDP_CONNECT_KEY_HEADER.toLowerCase()], {
      origin: new URL(r.request().url()).origin, profile: id, revision: 1, transport: 'relay', ticket: '2'.repeat(64),
    }, { username: 'tester', domain: '', password }) });
  });
  return () => attempts;
}

async function exerciseNlaEnd(page: Page, end: typeof nativeCases[number]['end'], host: string) {
  // Only an in-memory TLS peer and the hard-coded synthetic login below. For binding cases,
  // replay FreeRDP 3.33.1 TestSspiNTLM.c's public TEST_NTLM_CHALLENGE in a v6 TSRequest.
  // Never listen on TCP, inspect/store a client token, delegate credentials or complete login.
  const binding = end.startsWith('binding ');
  const locale = end === 'binding silence' ? 'zh-CN' : end === 'binding partial reply' ? 'zh-TW' : 'en-US';
  await page.addInitScript(lang => localStorage.setItem('cloudssh_locale', lang), locale);
  const publicStep = Buffer.from(readFileSync(`${__dirname}/../fixtures/rdp-nla-server-nego.hex`, 'utf8').replace(/\s/g, ''), 'hex');
  const statusReply = Buffer.from('300da003020106a4060204c000006d', 'hex'); // STATUS_LOGON_FAILURE.
  const secureContext = createSecureContext({ cert, key: readFileSync(`${__dirname}/../ssh/fixtures/id_rsa_2048_pkcs1.pem`) });
  const attempts = await mockTlsLogin(page, host);
  let sawToken = false, sawBinding = false, sawSni = false, matchingSni = false, bindingSize = 0;
  const client = readFileSync(`${__dirname}/../../src/worker/rdp-client/desktop.rdp-text`, 'utf8');
  // Shorten just the deadline under test, leaving the *other* clock alone.
  const nativeDeadline = end.startsWith('binding silence') || ['activation timeout', 'binding partial reply'].includes(end);
  const body = nativeDeadline ? client.replace('const activationTimeoutMs = 45_000;', 'const activationTimeoutMs = 4000;')
    : end === 'browser deadline' ? client.replace('const postTrustFrameMs = activationTimeoutMs + 15_000;', 'const postTrustFrameMs = 2000;') : client;
  await page.route('**/rdp/assets/desktop.js', r => r.fulfill({ contentType: 'text/javascript', body }));
  let closeTransport: (() => Promise<void>) | undefined, deliverReply: (() => void) | undefined;
  await page.routeWebSocket('**/api/rdp/session', ws => {
    let negotiated = false;
    closeTransport = () => ws.close({ code: 1000 });
    const wire = new Duplex({ read() {}, write(bytes, _, done) { ws.send(Buffer.from(bytes)); done(); } });
    const tls = new TLSSocket(wire, { isServer: true, secureContext, SNICallback(name, done) {
      sawSni = true;
      matchingSni = name === host;
      done(null, secureContext);
    } });
    tls.once('data', () => {
      sawToken = true;
      if (binding) {
        tls.on('data', bytes => {
          sawBinding = true;
          if (end === 'binding silence') bindingSize += bytes.length; // Count the stream, not its chunk boundaries.
        });
        tls.write(publicStep);
      }
    });
    deliverReply = () => tls.write(end === 'binding partial reply' ? statusReply.subarray(0, 1) : statusReply);
    let written = 0;
    tls.on('error', () => ws.close());
    ws.onClose(() => { tls.destroy(); wire.destroy(); });
    ws.onMessage(message => {
      if (typeof message === 'string') {
        const m = JSON.parse(message);
        if (m.type === 'ticket') ws.send(JSON.stringify({ type: 'ready', lease: id, bindingReturn: end === 'binding silence' && m.bindingReturn === true }));
        if (m.type === 'binding_watch') {
          expect(end).toBe('binding silence'); expect(m.bytes).toBe(written);
          // Synthetic renewal sample; the real relay scheduling/credit transitions use fake-clock Worker tests.
          ws.send(JSON.stringify({ type: 'binding_return', bytes: written, seconds: 2, state: 'no_read' }));
        }
        return;
      }
      if (negotiated) wire.push(message);
      else {
        negotiated = true;
        ws.send(x224Hybrid); // PROTOCOL_HYBRID
      }
      written += message.byteLength;
      if (binding && end !== 'binding unacknowledged close') ws.send(JSON.stringify({ type: 'ack', bytes: written }));
    });
  });
  await page.goto(path);
  const status = page.frameLocator('iframe').locator('#status');
  if (binding) {
    await expect.poll(() => sawBinding, { timeout: 12_000 }).toBe(true);
    await expect.poll(() => status.evaluate(() => Reflect.get(window, 'Module')?._cloudssh_read_rdp_state?.())).toBe(0x0203);
    if (end === 'binding unacknowledged close') await closeTransport!();
    if (end === 'binding error reply' || end === 'binding partial reply') deliverReply!();
  } else if (end === 'transport close') {
    await expect.poll(() => sawToken, { timeout: 12_000 }).toBe(true);
    // Arrange close at a known native state, without using a machine-dependent sleep.
    await expect.poll(() => status.evaluate(() => Reflect.get(window, 'Module')?._cloudssh_read_rdp_state?.())).toBe(0x0202);
    await closeTransport!();
  }
  if (binding) {
    const write = end === 'binding unacknowledged close' ? 'not observed' : 'observed';
    const rx = end.includes('reply') ? 'observed' : 'not observed';
    const decoded = end === 'binding error reply' ? 'observed' : 'not observed';
    const line = locale === 'zh-CN' ? '绑定请求：中继 TCP 写入确认：已观测；发送后有新入站字节：未观测；FreeRDP 已解析完整 CredSSP 回复：未观测。'
      : locale === 'zh-TW' ? '繫結請求：中繼 TCP 寫入確認：已觀測；送出後有新傳入位元組：已觀測；FreeRDP 已解析完整 CredSSP 回覆：未觀測。'
      : `Binding request — relay TCP write ACK: ${write}; new inbound bytes after send: ${rx}; FreeRDP decoded a complete CredSSP reply: ${decoded}.`;
    await expect(status).toContainText(line, { timeout: 16_000 });
    if (end === 'binding silence') {
      // This fixed public challenge/profile used to produce 497 bytes (8 surplus padding bytes).
      // Length alone is not authentication; the optional independent peer below verifies the proof.
      expect(bindingSize).toBe(489);
      await expect(status).toContainText('中继回程（绑定标记后 2 秒采样）：未读到新的 TCP 字节。');
    } else if (end === 'binding silence on old relay') await expect(status).toContainText('Relay return path: no matching relay sample.');
    else await expect(status).not.toContainText(/Relay return path|中繼回程/);
    if (nativeDeadline) {
      await expect(status).toContainText('ERRCONNECT_ACTIVATION_TIMEOUT');
      await expect(status).toContainText('NLA / PUB_KEY_AUTH');
    }
    if (end === 'binding error reply') await expect(status).not.toContainText('Desktop ready');
    await expect(status).not.toContainText('after certificate verification');
  } else if (end === 'activation timeout') {
    await expect(status).toContainText('FreeRDP state at timeout: NLA / NEGO_TOKEN.', { timeout: 16_000 });
    await expect(status).toContainText('ERRCONNECT_ACTIVATION_TIMEOUT');
    await expect(status).not.toContainText('Binding request');
  } else {
    const source = end === 'browser deadline' ? 'The browser stopped waiting for the first frame.' : 'The desktop transport closed.';
    await expect(status).toContainText(`${source} Last FreeRDP state: NLA / NEGO_TOKEN.`, { timeout: 16_000 });
    await expect(status).not.toContainText('ERRCONNECT_ACTIVATION_TIMEOUT');
  }
  // /server-name is consumed by the native client (also used for NLA's TERMSRV target).
  // DNS names appear in TLS SNI; the bundled LibreSSL omits SNI for IP literals (RFC 6066).
  expect(sawSni).toBe(!isIP(host));
  expect(matchingSni).toBe(!isIP(host));
  expect(sawToken).toBe(true);
  expect(attempts()).toBe(1);
}

// Optional external oracle; normal CI/build needs no Python package. See tests/README.md.
const python = process.env.CLOUDSSH_TEST_CREDSSP_PYTHON;
if (python) test.use({ trace: 'off', video: 'off', screenshot: 'off' });
if (python) test.describe('independent CredSSP binding', () => {
  for (const [version, valid] of [['1.2', true], ['1.3', true], ['1.3', false]] as const) {
    test(`TLS ${version}, ${valid ? 'verified' : 'wrong synthetic password refused'}`, async ({ page }) => {
      const attempts = await mockTlsLogin(page, 'fixture.invalid', valid ? 'synthetic' : 'fixture-negative');
      let peer: ReturnType<typeof referenceBindingPeer> | undefined;
      await page.routeWebSocket('**/api/rdp/session', ws => {
        let tcp = false, written = 0;
        peer = referenceBindingPeer(python, version, chunk => ws.send(chunk));
        ws.onClose(() => peer?.stop());
        ws.onMessage(message => {
          if (typeof message === 'string') {
            if (JSON.parse(message).type === 'ticket') ws.send(JSON.stringify({ type: 'ready', lease: id }));
            return;
          }
          written += message.length;
          ws.send(JSON.stringify({ type: 'ack', bytes: written }));
          if (tcp) peer?.write(message);
          else { tcp = true; ws.send(x224Hybrid); }
        });
      });
      try {
        await page.goto(path);
        await expect.poll(() => peer?.state ?? 'pending', { timeout: 12_000 }).not.toBe('pending');
        expect(peer?.state).toBe(valid ? 'bound' : 'rejected');
        // The independent acceptor stops after checking NTLM and the client binding. Only a
        // verified server binding moves the real native client on to MCS_CREATE_RESPONSE.
        if (valid) await expect.poll(() => page.frameLocator('iframe').locator('#canvas').evaluate(
          () => Reflect.get(window, 'Module')?._cloudssh_read_rdp_state?.()), { timeout: 5000 }).toBe(0x0500);
        expect(attempts()).toBe(1);
      } finally { peer?.stop(); }
    });
  }
});
