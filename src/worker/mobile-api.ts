import type { Env } from '../types';
import { getAuthenticatedUser, userDbRouteKey } from './auth';
import { currentAdminBinding } from './admin-binding-state';
import {
  decodeMobileBase64, isMobileDeviceName, isMobilePublicKey, mobileBase64url, mobileHash, newMobileSecret,
} from './mobile-auth-proof';
import {
  type MobileActor, type MobileAuthorityCall, type MobileEnvironment, type MobileGrant, type MobilePrincipal,
  mobileError, mobileJSON,
} from './mobile-authority';
import { readMobileAccountData } from './mobile-data';
import { handleMobileDiscovery, MOBILE_PAIR_URI, MOBILE_ROOT, mobilePairingMode } from './mobile-discovery';
import { MAX_SERVER_TAGS, MAX_SERVER_TAG_LENGTH } from '../server-tags';
import { isRdpId } from '../rdp-schema';
import { isMobileEnvelope } from './mobile-envelope';

const OWNER = `${MOBILE_ROOT}/owner`;
const ID = '[A-Za-z0-9_-]{22}';
const pairPath = new RegExp(`^${OWNER}/pairings/(${ID})(/approve)?$`);
const devicePath = new RegExp(`^${OWNER}/devices/(${ID})$`);
const EMPTY_BYTES = new Uint8Array(0);

function authority(env: Env, input: MobileAuthorityCall) {
  const binding = env.MOBILE_AUTH!;
  return binding.get(binding.idFromName('mobile-pairing-v1')).fetch('https://internal/authority', {
    method: 'POST', body: JSON.stringify(input),
  });
}

async function mobileEnvironment(request: Request, url: URL, env: Env): Promise<MobileEnvironment | null> {
  const mode = mobilePairingMode(request, url, env);
  if (!mode) return null;
  const binding = mode === 'github' ? currentAdminBinding(request) : null;
  return { origin: url.origin, mode: mode === 'password' ? `password:${await mobileHash(env.ADMIN_PASSWORD_HASH!.trim())}` : mode,
    ...(binding ? { boundRoute: String(binding.githubId), bindingRevision: binding.revision } : {}) };
}

function token(value: unknown): value is string { return decodeMobileBase64(value, 32) !== null; }
function id(value: unknown): value is string { return decodeMobileBase64(value, 16) !== null; }
function positive(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }

async function readBytes(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('Content-Length')) > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return EMPTY_BYTES;
  let expired = false;
  const timer = setTimeout(() => { expired = true; void reader.cancel().catch(() => {}); }, 3000);
  try {
    const out = new Uint8Array(limit);
    let offset = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) return expired ? null : out.slice(0, offset);
      if (offset + value.length > limit) return null;
      out.set(value, offset);
      offset += value.length;
    }
  } catch { return null; }
  finally { clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

function parseJSON(request: Request, bytes: Uint8Array<ArrayBuffer>, keys: string[]): Record<string, unknown> | null {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key)) ? record : null;
  } catch { return null; }
}

async function browserActor(request: Request, env: Env, base: MobileEnvironment): Promise<MobileActor | null> {
  const account = await getAuthenticatedUser(request, env);
  if (!account || !positive(account.id)) return null;
  const routeKey = await userDbRouteKey(account);
  if (base.mode === 'github' ? !/^[1-9]\d*$/.test(routeKey) : routeKey !== '-1') return null;
  const digest = decodeMobileBase64(await mobileHash(`cloudssh-mobile-account-v1\n${base.origin}\n${routeKey}\n${account.id}`), 32)!;
  return { userId: account.id, routeKey, accountId: mobileBase64url(digest.subarray(0, 16)) };
}

async function handleOwner(request: Request, url: URL, env: Env, base: MobileEnvironment) {
  const path = url.pathname;
  const method = request.method;
  if (method !== 'GET' && request.headers.get('Origin') !== url.origin) return mobileError('forbidden', 403);
  const actor = await browserActor(request, env, base);
  if (!actor) return mobileError('unauthorized', 401);
  const owner = { ...base, actor };
  if (path === `${OWNER}/devices` && method === 'GET') return authority(env, { ...owner, action: 'devices' });
  if (path === `${OWNER}/pairings` && method === 'POST') {
    if (!(await readBytes(request, 0))) return mobileError('invalid_request', 400);
    const issued = await authority(env, { ...owner, action: 'issue' });
    if (!issued.ok) return issued;
    const row = await issued.json<{ id: string; code: string; expiresAtMS: number }>();
    if (!id(row.id) || !token(row.code) || !Number.isSafeInteger(row.expiresAtMS)) return mobileError('mobile_unavailable', 503);
    const params = new URLSearchParams({ origin: base.origin, code: row.code });
    return mobileJSON({ id: row.id, expiresAtMS: row.expiresAtMS, uri: `${MOBILE_PAIR_URI}?${params}` }, 201);
  }
  const deviceId = devicePath.exec(path)?.[1];
  if (id(deviceId) && method === 'DELETE' && await readBytes(request, 0)) {
    return authority(env, { ...owner, id: deviceId, action: 'revoke' });
  }
  const match = pairPath.exec(path);
  if (!match || !id(match[1])) return mobileError('not_found', 404);
  const pairing = { ...owner, id: match[1] };
  if (!match[2] && method === 'GET') return authority(env, { ...pairing, action: 'inspect' });
  if (!match[2] && method === 'DELETE' && await readBytes(request, 0)) return authority(env, { ...pairing, action: 'cancel' });
  if (match[2] && method === 'POST') {
    const bytes = await readBytes(request, 256);
    const fields = bytes && parseJSON(request, bytes, ['confirmation']);
    if (typeof fields?.confirmation !== 'string' || !/^\d{6}$/.test(fields.confirmation)) return mobileError('invalid_request', 400);
    return authority(env, { ...pairing, action: 'approve', confirmation: fields.confirmation });
  }
  return mobileError('method_not_allowed', 405);
}

function accountCall(env: Env, principal: MobilePrincipal, endpoint: 'servers' | 'me' | 'edit-server' | 'record-server', args: Record<string, unknown>) {
  return env.USER_DB.get(env.USER_DB.idFromName(principal.routeKey)).fetch(`https://internal/internal/mobile/${endpoint}`, {
    method: 'POST', body: JSON.stringify({ ...args, userId: principal.userId }),
  });
}

export async function handleMobileAPI(request: Request, url: URL, env: Env): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  if (path === `${MOBILE_ROOT}/capabilities`) return handleMobileDiscovery(request, url, env);
  const base = await mobileEnvironment(request, url, env);
  const readingData = method === 'GET' && path.startsWith(`${MOBILE_ROOT}/data/`);
  if (!base || (url.search && path !== `${MOBILE_ROOT}/servers` && !readingData)) return mobileError('mobile_api_unavailable', 404);
  if (path.startsWith(`${OWNER}/`)) return handleOwner(request, url, env, base);
  if (path === `${MOBILE_ROOT}/pair/claim` && method === 'POST') {
    const bytes = await readBytes(request, 1024);
    const body = bytes && parseJSON(request, bytes, ['code', 'name', 'publicKey', 'proof']);
    if (!token(body?.code) || !isMobileDeviceName(body.name) || typeof body.publicKey !== 'string' ||
        typeof body.proof !== 'string' || !decodeMobileBase64(body.publicKey, 65) || !decodeMobileBase64(body.proof, 64)) {
      return mobileError('invalid_request', 400);
    }
    return authority(env, { ...base, action: 'claim', code: body.code, publicKey: body.publicKey, name: body.name, proof: body.proof });
  }

  const identity = path === `${MOBILE_ROOT}/me` && method === 'GET';
  const listing = path === `${MOBILE_ROOT}/servers` && method === 'GET';
  const status = path === `${MOBILE_ROOT}/pair/status` && method === 'GET';
  const unbind = path === `${MOBILE_ROOT}/device` && method === 'DELETE';
  const challenge = path === `${MOBILE_ROOT}/grants/challenge` && method === 'POST';
  const redeem = path === `${MOBILE_ROOT}/grants/redeem` && method === 'POST';
  const editId = method === 'PUT' ? Number(/^\/api\/mobile\/v1\/servers\/([1-9]\d{0,15})$/.exec(path)?.[1]) : NaN;
  const editing = positive(editId);
  const connectedId = method === 'POST' ? Number(/^\/api\/mobile\/v1\/servers\/([1-9]\d{0,15})\/connected$/.exec(path)?.[1]) : NaN;
  const recording = positive(connectedId);
  const rdpId = method === 'POST' ? /^\/api\/mobile\/v1\/rdp\/([a-f0-9-]{36})\/connection$/.exec(path)?.[1] : undefined;
  const rdpConnection = isRdpId(rdpId);
  if (!identity && !listing && !status && !unbind && !challenge && !redeem && !readingData && !editing && !rdpConnection && !recording) {
    return mobileError('mobile_api_unavailable', 404);
  }
  const header = /^CloudSSH-Device ([A-Za-z0-9_-]{22})\.(\d{13})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{86})$/.exec(
    request.headers.get('Authorization') ?? '');
  if (!header) return mobileError('unauthorized', 401);
  const bytes = await readBytes(request, editing ? 4096 : challenge || redeem || rdpConnection || recording ? 1024 : 0);
  if (!bytes) return mobileError('invalid_request', 400);
  const [, deviceId, time, nonce, signature] = header;
  const authenticated = await authority(env, { ...base, action: 'authenticate', signed: {
    deviceId, issuedAtMS: Number(time), nonce, signature, method, target: path + url.search,
    bodyHash: await mobileHash(bytes),
  } });
  if (!authenticated.ok || status || unbind) return authenticated;
  const principal = await authenticated.json<MobilePrincipal>();

  // Resource and account identifiers come from the registry, never from a caller acting on its own behalf.
  const finish = async (response: Response) => {
    const live = await authority(env, { ...base, action: 'current', principal });
    if (!live.ok) { void response.body?.cancel().catch(() => {}); return live; }
    const mime = response.headers.get('Content-Type');
    if (!mime?.startsWith('application/json')) {
      void response.body?.cancel().catch(() => {});
      return mobileError(response.ok ? 'mobile_unavailable' : 'not_found', response.ok ? 503 : response.status);
    }
    return new Response(response.body, { status: response.status, headers: {
      'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    } });
  };
  if (rdpConnection) {
    const fields = parseJSON(request, bytes, ['revision', 'recipientKey']);
    if (!positive(fields?.revision) || typeof fields.recipientKey !== 'string' ||
        !await isMobilePublicKey(fields.recipientKey, 'ECDH')) return mobileError('invalid_request', 400);
    const nonce = newMobileSecret();
    const expiresAtMS = Date.now() + 45_000;
    const stub = env.USER_DB.get(env.USER_DB.idFromName(principal.routeKey));
    const sealed = await stub.fetch(`https://internal/internal/rdp/mobile-login?user_id=${principal.userId}`, {
      method: 'POST', headers: { 'X-RDP-Origin': base.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: rdpId, revision: fields.revision, recipientKey: fields.recipientKey, nonce, expiresAtMS,
        accountId: principal.accountId, deviceId: principal.deviceId }),
    });
    if (!sealed.ok) return finish(sealed);
    const box: unknown = await sealed.json();
    if (!isMobileEnvelope(box, 8 * 1024)) return mobileError('mobile_unavailable', 503);
    return finish(mobileJSON({ nonce, expiresAtMS, box }));
  }
  if (readingData) return finish(await readMobileAccountData(request, url, env, principal));
  if (recording) {
    const fields = parseJSON(request, bytes, ['revision']);
    if (!token(fields?.revision)) return mobileError('invalid_request', 400);
    const live = await authority(env, { ...base, action: 'current', principal });
    if (!live.ok) return live;
    return finish(await accountCall(env, principal, 'record-server', { revision: fields.revision, serverId: connectedId }));
  }
  if (editing) {
    const fields = parseJSON(request, bytes, ['editRevision', 'name', 'tags']);
    if (!token(fields?.editRevision) || typeof fields.name !== 'string' || fields.name.trim() !== fields.name ||
        new TextEncoder().encode(fields.name).length > 160 || !fields.name || /[\x00-\x1f\x7f-\x9f\u2028-\u2029]/.test(fields.name) ||
        !Array.isArray(fields.tags) || fields.tags.length > MAX_SERVER_TAGS || fields.tags.some((tag) =>
          typeof tag !== 'string' || tag.length > MAX_SERVER_TAG_LENGTH || /[\x00-\x1f\x7f-\x9f\u2028-\u2029]/.test(tag))) {
      return mobileError('invalid_request', 400);
    }
    const live = await authority(env, { ...base, action: 'current', principal });
    if (!live.ok) return live;
    return finish(await accountCall(env, principal, 'edit-server', { ...fields, serverId: editId }));
  }
  if (challenge) {
    const body = parseJSON(request, bytes, ['serverId', 'revision', 'recipientKey']);
    if (!positive(body?.serverId) || !token(body?.revision) || typeof body.recipientKey !== 'string' ||
        !await isMobilePublicKey(body.recipientKey, 'ECDH')) return mobileError('invalid_request', 400);
    return authority(env, { ...base, action: 'grant', principal, target: {
      serverId: body.serverId, revision: body.revision, recipientKey: body.recipientKey,
    } });
  }
  if (redeem) {
    const body = parseJSON(request, bytes, ['nonce']);
    if (!token(body?.nonce)) return mobileError('invalid_request', 400);
    const authorized = await authority(env, { ...base, action: 'redeem', principal, nonce: body.nonce });
    if (!authorized.ok) return authorized;
    const grant = await authorized.json<MobileGrant>();
    const encrypted = await accountCall(env, grant, 'servers', { grant, origin: base.origin });
    if (!encrypted.ok) return finish(encrypted);
    const box = await encrypted.json<Record<string, unknown>>();
    if (!isMobileEnvelope(box)) return mobileError('mobile_unavailable', 503);
    return finish(mobileJSON(box));
  }
  if (identity) {
    const result = await accountCall(env, principal, 'me', {});
    if (!result.ok) return finish(result);
    const { username } = await result.json<{ username: string }>();
    if (typeof username !== 'string' || username.length > 160) return mobileError('mobile_unavailable', 503);
    return finish(mobileJSON({ accountId: principal.accountId, deviceId: principal.deviceId, username,
      sshDirectorySearch: true, connectionHistory: true }));
  }
  const params = url.searchParams;
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length || keys.some((key) => !['after', 'order', 'q'].includes(key))) {
    return mobileError('invalid_request', 400);
  }
  const order = params.get('order');
  const cursor = params.get('after');
  const query = params.get('q');
  if ((order !== null && order !== 'name' && order !== 'recent') ||
      (query !== null && (!query || query !== query.trim() || new TextEncoder().encode(query).length > 64 ||
        /[\x00-\x1f\x7f-\x9f\u2028-\u2029]/.test(query)))) return mobileError('invalid_request', 400);
  let after: number | undefined;
  let afterTime: number | undefined;
  if (cursor !== null) {
    const fields = (order === 'recent' ? /^(0|[1-9]\d{0,15})\.([1-9]\d{0,15})$/ : /^([1-9]\d{0,15})$/).exec(cursor);
    if (!fields) return mobileError('invalid_request', 400);
    after = Number(fields.at(-1));
    afterTime = order === 'recent' ? Number(fields[1]) : undefined;
    if (!positive(after) || (afterTime !== undefined && !Number.isSafeInteger(afterTime))) return mobileError('invalid_request', 400);
  }
  return finish(await accountCall(env, principal, 'servers', { order, after, afterTime, query }));
}
