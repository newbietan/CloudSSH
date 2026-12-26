// Only the signed, isolated /route document may talk to the public transport.
// Neither the LAN vault nor the LAN /authorize endpoint participates in routing.
import { LOCAL_ORIGIN, type LocalEvent, type LocalRequest } from '../../src/local-protocol';
import { routeDecode, routeEncode, type RouteProof } from '../../src/route-auth';
import { deviceChallenge, type RouteTarget, type RouteTicket } from '../../src/route-protocol';
import { loadOrCreateKeyPair } from './device-identity';
import { t } from './i18n';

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

async function localPost(action: 'allow' | 'status' | 'revoke', ticket: RouteTicket) {
  const response = await fetch(`/route-${action}`, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ticket),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw Error();
  return response;
}

function approval(site: string) {
  const fragment = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const dialog = document.createElement('dialog');
  dialog.className = 'app-modal';
  const panel = document.createElement('section');
  panel.className = 'app-modal__panel app-modal__inset space-y-4';
  const title = document.createElement('h1');
  title.className = 'app-modal__title';
  title.textContent = t('routing.approvalTitle');
  const notice = document.createElement('p');
  notice.setAttribute('role', 'status');
  panel.append(title, notice);
  dialog.append(panel);
  document.getElementById('app-loading')?.remove();
  document.body.append(dialog);
  dialog.showModal();
  try {
    if (window !== window.top || !site.startsWith('https://')) throw Error();
    const ticket: RouteTicket = JSON.parse(decodeURIComponent(fragment));
    const target = readTarget(ticket, site, 'enroll');
    const identity = document.createElement('pre');
    identity.className = 'whitespace-pre-wrap break-all select-all';
    identity.dir = 'ltr';
    identity.textContent = [
      site,
      `${target.username} @ ${target.host} : ${target.port}`,
      target.authMethod,
      target.fingerprint,
    ].join('\n');
    if (/[\u202a-\u202e\u2066-\u2069]/.test(identity.textContent)) throw Error();
    notice.textContent = t('routing.disclosure');
    const allow = document.createElement('button');
    allow.className = 'cyber-button p-3 text-primary';
    allow.textContent = t('routing.approve');
    allow.onclick = async (event) => {
      if (!event.isTrusted || allow.disabled) return;
      allow.disabled = true;
      try {
        await localPost('allow', ticket);
        notice.textContent = t('routing.approved');
      } catch {
        notice.textContent = t('routing.failed');
      }
      allow.remove();
    };
    panel.append(identity, allow);
  } catch {
    notice.textContent = t('routing.failed');
  }
}

async function attest(ticket: RouteTicket, proof?: RouteProof) {
  const target: RouteTarget = JSON.parse(
    new TextDecoder().decode(routeDecode(ticket.payload, 4096))
  );
  const pair = await loadOrCreateKeyPair(`route-v1:${target.site}:${ticket.authority}`);
  const device = routeEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey,
    deviceChallenge(ticket, proof) as BufferSource
  );
  return { device, attestation: routeEncode(new Uint8Array(signature)) };
}

function measure(site: string, port: MessagePort) {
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
      ws.send(JSON.stringify(data.ticket));
    } catch {
      ws.close();
    }
  };
}

function dial(site: string, port: MessagePort) {
  const engine = new Worker('/assets/engine.js');
  const channel = new MessageChannel();
  const session = channel.port1;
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
        return port.postMessage({ kind: 'nonce', nonce });
      }
      if (data.kind === 'route_connected') {
        opened = true;
        return port.postMessage({ kind: 'connected' });
      }
      if (data.kind === 'route_proof' && ticket && opened && !handedOff) {
        const identity = await attest(ticket, data.proof);
        if (!stopped) port.postMessage({ kind: 'proof', proof: data.proof, ...identity });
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
      stop(data.kind === 'route_proof' ? 'identity' : 'network');
    }
  };
  port.onmessage = async ({ data }) => {
    if (stopped) return;
    try {
      if (data.kind === 'ticket' && !ticket && nonce) {
        const target = readTarget(data.ticket, site, 'dial');
        if (target.nonce !== nonce) throw Error();
        ticket = data.ticket as RouteTicket;
        send({ kind: 'route_ticket', ticket, target, keyType: data.keyType, idleMs: data.idleMs });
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
        port.postMessage({ kind: 'ready' }, [channel.port2]);
        send({ kind: 'route_auth', box: data.box });
      } else if (data.kind === 'cancel') stop();
    } catch {
      stop('identity');
    }
  };
}

export function initRouteFrame() {
  if (location.origin !== LOCAL_ORIGIN || !window.isSecureContext) return;
  const site = document.referrer ? new URL(document.referrer).origin : '';
  if (location.pathname === '/route-approve') return approval(site);
  if (!site.startsWith('https://') || window === window.top || window.parent !== window.top) return;
  window.addEventListener('message', async (event) => {
    if (event.source !== window.parent || event.origin !== site || event.ports.length !== 1) return;
    const [port] = event.ports;
    const { action, ticket } = event.data ?? {};
    try {
      if (action === 'measure') return measure(site, port);
      if (action === 'dial') return dial(site, port);
      if (action !== 'status' && action !== 'revoke') throw Error();
      readTarget(ticket, site, 'enroll');
      const response = await localPost(action, ticket);
      if (action === 'revoke') port.postMessage({ kind: 'revoked' });
      else if ((await response.json()).allowed === true) {
        port.postMessage({ kind: 'allowed', ...(await attest(ticket)) });
      } else port.postMessage({ kind: 'pending' });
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
