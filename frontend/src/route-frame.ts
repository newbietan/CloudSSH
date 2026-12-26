// Only the signed, isolated /route document may talk to the public transport.
// Neither the LAN vault nor the LAN /authorize endpoint participates in routing.
import { LOCAL_ORIGIN, type LocalEvent, type LocalRequest } from '../../src/local-protocol';
import { routeDecode, routeEncode } from '../../src/route-auth';
import {
  deviceChallenge,
  type LoginProof,
  type RouteTarget,
  type RouteTicket,
} from '../../src/route-protocol';
import { loadOrCreateKeyPair } from './device-identity';

function readTarget(
  ticket: RouteTicket,
  site: string,
  purpose: RouteTarget['purpose']
): RouteTarget {
  const target: RouteTarget = JSON.parse(
    new TextDecoder().decode(routeDecode(ticket.payload, 4096))
  );
  if (target.site !== site || purpose !== target.purpose || target.expires <= Date.now())
    throw Error();
  return target;
}

function measure(site: string, port: MessagePort, permit: string) {
  const ws = new WebSocket(`${LOCAL_ORIGIN.replace('http:', 'ws:')}/route-ssh`);
  let nonce = '';
  let sampled = false;
  const timer = setTimeout(() => ws.close(), 9000);
  ws.onmessage = ({ data }) => {
    if (!nonce && typeof data === 'string' && /^[\w-]{43}$/.test(data)) {
      nonce = data;
      port.postMessage({ kind: 'nonce', nonce });
      return;
    }
    try {
      const { tcpMs, bannerMs } = JSON.parse(data);
      sampled = true;
      port.postMessage({ kind: 'sample', tcpMs, bannerMs });
    } catch {
      /* no raw messages leave the frame */
    }
    ws.close();
  };
  ws.onclose = () => {
    clearTimeout(timer);
    if (!sampled) port.postMessage({ kind: 'failed' });
    port.close();
  };
  port.onmessage = ({ data }) => {
    try {
      if (
        !nonce ||
        data.kind !== 'ticket' ||
        readTarget(data.ticket, site, 'measure').nonce !== nonce
      )
        throw Error();
      ws.send(JSON.stringify({ ticket: data.ticket, permit }));
    } catch {
      ws.close();
    }
  };
}

function dial(site: string, port: MessagePort, permit: string) {
  const engine = new Worker('/assets/engine.js');
  const channel = new MessageChannel();
  const session = channel.port1;
  let relay: MessagePort | undefined;
  let identity: Awaited<ReturnType<typeof loadOrCreateKeyPair>> | undefined;
  let password = false;
  let nonce = '';
  let ticket: RouteTicket | undefined;
  let opened = false;
  let handedOff = false;
  let stopped = false;
  const timer = setTimeout(() => stop(), 30000);
  const send = (event: LocalRequest) => engine.postMessage(event);
  function stop(reason: 'network' | 'identity' = 'network') {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (!handedOff) port.postMessage({ kind: 'failed', opened, reason });
    port.close();
    session.close();
    relay?.close();
    engine.terminate();
  }
  engine.onerror = () => {
    if (handedOff) session.postMessage({ kind: 'failed', reason: 'component' });
    stop();
  };
  engine.onmessage = async ({ data }: MessageEvent<LocalEvent>) => {
    if (stopped) return;
    try {
      if (data.kind === 'open' && !data.channel) return send({ kind: 'route_begin' });
      if (data.kind === 'sign') {
        nonce = data.nonce;
        identity = await loadOrCreateKeyPair(`route-v2:${site}`);
        const raw = await crypto.subtle.exportKey('raw', identity.publicKey);
        return port.postMessage({ kind: 'nonce', nonce, device: routeEncode(new Uint8Array(raw)) });
      }
      if (data.kind === 'route_connected') {
        opened = true;
        return port.postMessage({ kind: 'connected' });
      }
      if (
        (data.kind === 'route_proof' || data.kind === 'route_password') &&
        ticket &&
        opened &&
        !handedOff &&
        identity
      ) {
        password = data.kind === 'route_password';
        const proof: LoginProof =
          data.kind === 'route_proof' ? data.proof : { recipient: data.recipient };
        const signature = await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          identity.privateKey,
          deviceChallenge(ticket, proof) as BufferSource
        );
        if (!stopped)
          port.postMessage({
            kind: 'proof',
            proof,
            attestation: routeEncode(new Uint8Array(signature)),
          });
        return;
      }
      if (data.kind === 'route_login') {
        if (!relay) return stop('identity');
        relay.postMessage(data.data);
        return;
      }
      // Only classify trusted SSH control envelopes. Never include messages or fingerprints in failures.
      if (!handedOff && data.kind === 'data' && !data.channel && typeof data.data === 'string') {
        const frame = JSON.parse(data.data);
        if (
          frame?.type === 'host_key_changed' ||
          (frame?.type === 'error' &&
            ['host_key_changed', 'host_key_invalid', 'algorithm_error'].includes(frame.event))
        ) {
          return stop('identity');
        }
      }
      if (!handedOff && data.kind === 'failed')
        return stop(data.reason === 'denied' ? 'identity' : 'network');
      // Queue all terminal messages until the tab receives this port. Never relay key material.
      if (
        data.kind === 'data' ||
        data.kind === 'open' ||
        data.kind === 'agent_exec_result' ||
        data.kind === 'failed' ||
        data.kind === 'close'
      )
        session.postMessage(data);
      if (data.kind === 'failed' || (data.kind === 'close' && !data.channel)) stop();
    } catch {
      stop(data.kind === 'route_proof' || data.kind === 'route_password' ? 'identity' : 'network');
    }
  };
  port.onmessage = async ({ data }) => {
    if (stopped) return;
    try {
      if (data.kind === 'ticket' && !ticket && nonce) {
        const target = readTarget(data.ticket, site, 'dial');
        if (target.nonce !== nonce) throw Error();
        ticket = data.ticket as RouteTicket;
        send({
          kind: 'route_ticket',
          ticket,
          permit,
          target,
          keyType: data.keyType,
          idleMs: data.idleMs,
        });
      } else if (data.kind === 'authenticated' && opened && !handedOff) {
        handedOff = true;
        clearTimeout(timer);
        session.onmessage = ({ data: msg }) => {
          if (msg.kind === 'close' && msg.channel === 0) return stop();
          if (msg.kind === 'agent_activity' && typeof msg.active === 'boolean') {
            return send({ kind: 'agent_activity', active: msg.active });
          }
          if (['send', 'attach', 'close', 'agent_exec', 'agent_exec_abort'].includes(msg.kind))
            send(msg);
        };
        if (password) {
          const login = new MessageChannel();
          relay = login.port1;
          relay.onmessage = ({ data }) => {
            if (data?.kind === 'login_closed') {
              session.postMessage({ kind: 'close', channel: 0, code: data.code });
              stop();
            } else if (typeof data === 'string' || data instanceof ArrayBuffer) {
              send({ kind: 'route_login', data });
            }
          };
          port.postMessage({ kind: 'ready' }, [channel.port2, login.port2]);
        } else {
          port.postMessage({ kind: 'ready' }, [channel.port2]);
          send({ kind: 'route_auth', box: data.box });
        }
      } else if (data.kind === 'cancel') stop();
    } catch {
      stop('identity');
    }
  };
}

export function initRouteFrame() {
  if (location.origin !== LOCAL_ORIGIN || !window.isSecureContext) return;
  const site = document.referrer ? new URL(document.referrer).origin : '';
  if (!site.startsWith('https://') || window === window.top || window.parent !== window.top) return;
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== site || event.ports.length !== 1) return;
    const [port] = event.ports;
    const { action, permit } = event.data ?? {};
    try {
      if (typeof permit !== 'string' || !/^[\w-]{43}$/.test(permit)) throw Error();
      if (action === 'measure') return measure(site, port, permit);
      if (action === 'dial') return dial(site, port, permit);
      port.close();
    } catch {
      port.postMessage(
        action === 'dial'
          ? { kind: 'failed', opened: false, reason: 'network' }
          : { kind: 'failed' }
      );
    }
  });
  window.parent.postMessage({ type: 'cloudssh-route-ready' }, site);
}
