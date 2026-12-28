import type { LocalEvent } from '../local-protocol';
import { makeRouteRecipient, openRoutePacket } from '../route-auth';
import type { SSHSession } from '../worker/ssh-session';

// During password login only the cloud SSHSession owns the SSH stream. The
// loopback reader never prefetches: after NEWKEYS unread frames stay local.
export async function passwordLogin(
  socket: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
  session: SSHSession,
  binding: string,
  post: (event: LocalEvent) => void,
  abort: () => void,
  ready: () => void
) {
  const keys = await makeRouteRecipient();
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  let remaining = 4 * 1024 * 1024;
  let frames = 4096;
  let reading = false;
  let ended = false;
  let pending = Promise.resolve();
  const timer = setTimeout(abort, 190_000);
  const send = (data: ArrayBuffer | string) => post({ kind: 'route_login', data });
  post({ kind: 'route_password', recipient: keys.recipient });

  async function receive(data: ArrayBuffer | string) {
    if (ended) throw Error();
    if (data instanceof ArrayBuffer) {
      if (!data.byteLength || data.byteLength > 128 * 1024) throw Error();
      await writer.write(new Uint8Array(data));
      return;
    }
    const frame = JSON.parse(data);
    if (frame.type === 'route_read') {
      if (reading) throw Error();
      reading = true;
      // An outstanding read must not block an MFA challenge or a peer write.
      void reader
        .read()
        .then(({ done, value }) => {
          if (done || ended) throw Error();
          reading = false;
          send(value.slice().buffer);
        })
        .catch(abort);
    } else if (['status', 'error', 'auth_challenge'].includes(frame.type)) {
      post({ kind: 'data', channel: 0, data });
    } else if (frame.type === 'route_handoff' && !reading) {
      ended = true;
      clearTimeout(timer);
      const state = await openRoutePacket(frame.box, keys, `handoff:${binding}`);
      reader.releaseLock();
      writer.releaseLock();
      await session.startFromRouteHandoff(state);
      ready();
    } else throw Error();
  }

  return {
    receive(data: ArrayBuffer | string) {
      const length = typeof data === 'string' ? data.length : data.byteLength;
      remaining -= length;
      if (!length || remaining < 0 || --frames < 0) return abort();
      pending = pending.then(() => receive(data)).catch(abort);
    },
    reply(data: string) {
      if (
        !ended &&
        ['auth_response', 'auth_cancel', 'auth_challenge_ack'].includes(JSON.parse(data).type)
      ) {
        send(data);
      }
    },
  };
}
