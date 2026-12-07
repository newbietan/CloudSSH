import type { Env } from '../types';

export const ADMIN_BINDING_PATH = '/internal/admin-github-binding';
export const ADMIN_BINDING_TTL = 5 * 60_000;
export const ADMIN_BINDING_KEY = 'admin_github_binding_v1';
const PENDING_KEY = 'admin_github_pending_v1';
const hex = /^[0-9a-f]{64}$/;
export const validBindingId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
export const validGitHubId = (id: unknown): id is number => Number.isSafeInteger(id) && Number(id) > 0;

export interface AdminGitHubBinding { githubId: number; revision: string }
export interface BindingCandidate { githubId: number; username: string; avatar: string | null }
export interface BindingProof { owner: string; password: string; revision: string | null }
interface PendingBinding extends BindingProof {
  challenge: string;
  expires: number;
  stage: 'oauth' | 'exchange' | 'confirm';
  candidate?: BindingCandidate;
}

type BindingCall =
  | { action: 'read' }
  | (BindingProof & { action: 'start' | 'consume' | 'inspect' | 'cancel'; challenge: string })
  | (BindingProof & { action: 'prepare'; challenge: string; candidate: BindingCandidate })
  | (BindingProof & { action: 'commit'; challenge: string; githubId: number; nextRevision: string });

export const isBinding = (value: unknown): value is AdminGitHubBinding => {
  const binding = value as AdminGitHubBinding | null;
  return !!binding && validGitHubId(binding.githubId) && validBindingId(binding.revision);
};
export const isBindingCandidate = (value: unknown): value is BindingCandidate => {
  const user = value as BindingCandidate | null;
  return !!user && validGitHubId(user.githubId) && typeof user.username === 'string' &&
    /^[a-z0-9][a-z0-9-]{0,38}$/i.test(user.username) &&
    (user.avatar === null || (typeof user.avatar === 'string' && user.avatar.length <= 512 &&
      /^https:\/\/avatars\.githubusercontent\.com\//.test(user.avatar)));
};

export function adminBindingCall(env: Env, input: BindingCall): Promise<Response> {
  return env.USER_DB.getByName('-1').fetch(new Request(`https://internal${ADMIN_BINDING_PATH}`, {
    method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(4000),
  }));
}

async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
export const bindingDigest = digest;

/** Read once per request; never authorize from an isolate cache across a binding change. */
const snapshots = new WeakMap<Request, AdminGitHubBinding | null>();
export const currentAdminBinding = (request?: Request) => request && snapshots.get(request) || null;
export const bindingAllows = (request: Request, route: number | string | null | undefined) => {
  const binding = currentAdminBinding(request);
  return !binding || String(binding.githubId) === String(route);
};

export async function loadAdminBinding(request: Request, env: Env) {
  if (snapshots.has(request)) return snapshots.get(request) ?? null;
  if (!env.ADMIN_PASSWORD_HASH?.trim() && !(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET)) return null;
  const binding = await readAdminBinding(env);
  snapshots.set(request, binding);
  return binding;
}

export async function readAdminBinding(env: Env): Promise<AdminGitHubBinding | null> {
  const response = await adminBindingCall(env, { action: 'read' });
  if (!response.ok) throw new Error('Admin binding unavailable');
  const { binding } = await response.json<{ binding: unknown }>();
  if (binding !== null && !isBinding(binding)) throw new Error('Invalid admin binding state');
  return binding;
}

/** Single bounded slot, persisted in the existing administrator control shard. No account data is copied. */
export async function handleAdminBindingStore(
  request: Request, db: SqlStorage, transaction: <T>(callback: () => T) => T, retireLocal: () => void,
): Promise<Response> {
  const input = await request.json<BindingCall>();
  const get = (key: string): string | undefined => db.exec<{ value: string }>(
    'SELECT value FROM system_config WHERE key = ?', key,
  ).toArray()[0]?.value;
  const set = (key: string, value: unknown) => db.exec(
    'INSERT INTO system_config(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    key, JSON.stringify(value),
  );
  const erase = () => db.exec('DELETE FROM system_config WHERE key = ?', PENDING_KEY);
  const conflict = () => Response.json({ code: 'expired_or_changed' }, { status: 409 });
  const raw = get(ADMIN_BINDING_KEY);
  const binding: unknown = raw === undefined ? null : JSON.parse(raw);
  if (binding !== null && !isBinding(binding)) throw new Error('Invalid persisted administrator binding');
  if (input.action === 'read') return Response.json({ binding });
  const revision = binding?.revision ?? null;
  if (input.revision !== revision || !hex.test(input.owner) || !hex.test(input.password) || !hex.test(input.challenge)) {
    return conflict();
  }
  const pendingRaw = get(PENDING_KEY);
  const pending = pendingRaw === undefined ? undefined : JSON.parse(pendingRaw) as PendingBinding;
  const now = Date.now();
  if (input.action === 'start') {
    set(PENDING_KEY, { owner: input.owner, password: input.password, revision, challenge: input.challenge,
      expires: now + ADMIN_BINDING_TTL, stage: 'oauth' });
    return Response.json({});
  }
  if (!pending || pending.expires <= now || pending.revision !== revision || pending.owner !== input.owner ||
      pending.password !== input.password || pending.challenge !== input.challenge) return conflict();
  switch (input.action) {
    case 'cancel': erase(); return Response.json({});
    case 'consume':
      if (pending.stage !== 'oauth') return conflict();
      set(PENDING_KEY, { ...pending, stage: 'exchange' });
      return Response.json({});
    case 'prepare':
      if (pending.stage !== 'exchange' || !isBindingCandidate(input.candidate) ||
          binding?.githubId === input.candidate.githubId) return conflict();
      set(PENDING_KEY, { ...pending, stage: 'confirm', candidate: input.candidate });
      return Response.json({});
    case 'inspect':
      return pending.stage === 'confirm' && isBindingCandidate(pending.candidate)
        ? Response.json({ candidate: pending.candidate }) : conflict();
    case 'commit': {
      if (pending.stage !== 'confirm' || !isBindingCandidate(pending.candidate) ||
          pending.candidate.githubId !== input.githubId || !validBindingId(input.nextRevision)) return conflict();
      // No await between CAS and the write. First replacement also retires the local data atomically.
      const next: AdminGitHubBinding = { githubId: pending.candidate.githubId, revision: input.nextRevision };
      transaction(() => {
        if (!binding) retireLocal();
        set(ADMIN_BINDING_KEY, next);
        erase();
      });
      return Response.json({ binding: next });
    }
  }
  return conflict();
}
