import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Single synthetic test peer; no listener, real endpoint, raw token logging or delegated login. */
export function referenceBindingPeer(python: string, tls: string, deliver: (chunk: Buffer) => void) {
  const child = spawn(python, ['-I', join(__dirname, 'rdp-credssp-reference.py'), tls], {
    stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH, LANG: 'C' },
  });
  let state: 'pending' | 'bound' | 'rejected' | 'error' = 'pending';
  let stopped = false, inputs = 0, queued: Buffer = Buffer.alloc(0);
  const stop = () => {
    stopped = true;
    queued = Buffer.alloc(0);
    child.stdin.destroy();
    if (child.exitCode === null) child.kill();
  };
  const fail = () => { if (!stopped) { state = 'error'; stop(); } };
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('close', code => { if (code !== 0 || state === 'pending') fail(); });
  child.stdout.on('data', (chunk: Buffer) => {
    if (stopped || state !== 'pending') return;
    if (chunk.length + queued.length > 65536 + 5) return fail();
    queued = Buffer.concat([queued, chunk]);
    // Each input is processed before the client can generate the next request.
    while (queued.length >= 5) {
      const kind = queued[0], length = queued.readUInt32BE(1);
      if (kind > 2 || length > 65536) return fail();
      if (queued.length < 5 + length) break;
      if (kind !== 0) state = kind === 1 ? 'bound' : 'rejected';
      try {
        for (let pos = 0; pos < length; pos += 16384) {
          deliver(queued.subarray(5 + pos, 5 + Math.min(length, pos + 16384)));
        }
      } catch { return fail(); }
      queued = queued.subarray(5 + length);
      if (kind !== 0 && queued.length) return fail();
    }
  });
  return {
    get state() { return state; },
    write(data: Buffer) {
      if (stopped || state !== 'pending') return;
      if (++inputs > 32 || !data.length || data.length > 16384) return fail();
      const header = Buffer.alloc(4);
      header.writeUInt32BE(data.length);
      child.stdin.write(header);
      child.stdin.write(data);
    },
    stop,
  };
}
