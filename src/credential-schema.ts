/**
 * SSH 凭据库（Credential Library）共享校验与类型定义。
 *
 * Worker（/api/credentials → UserDBDO）与前端凭据库管理弹窗共用同一套
 * 类型、限额与输入规范化规则。凭据库仅管理有秘密本体的 password / publickey，
 * 不包含 none 或动态签发的 Cloudflare SSH CA。
 */

export const CREDENTIAL_MAX_COUNT = 100;
export const CREDENTIAL_NAME_MAX_LENGTH = 64;
export const CREDENTIAL_PASSWORD_MAX_LENGTH = 4096;
export const CREDENTIAL_PRIVATE_KEY_MAX_BYTES = 128 * 1024;

export type CredentialKind = 'password' | 'publickey';

export interface CredentialServerRef {
  id: number;
  name: string;
}

export interface CredentialSummary {
  id: number;
  name: string;
  kind: CredentialKind;
  key_type: string | null;
  key_fingerprint: string | null;
  has_certificate: boolean;
  updated_version: number;
  usage_count: number;
  servers: CredentialServerRef[];
  created_at: string;
  updated_at: string;
}

export type CredentialValidationError =
  | 'nameRequired'
  | 'nameTooLong'
  | 'invalidKind'
  | 'credentialRequired'
  | 'credentialTooLarge';

export interface NormalizedCredentialCreate {
  name: string;
  kind: CredentialKind;
  credential: string;
}

export interface NormalizedCredentialUpdate {
  name?: string;
  credential?: string;
}

export type CredentialValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: CredentialValidationError };

export function isCredentialKind(value: unknown): value is CredentialKind {
  return value === 'password' || value === 'publickey';
}

const utf8Encoder = new TextEncoder();

export function normalizeCredentialName(
  name: unknown
): CredentialValidationResult<string> {
  if (typeof name !== 'string') return { ok: false, error: 'nameRequired' };
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: 'nameRequired' };
  if ([...trimmed].length > CREDENTIAL_NAME_MAX_LENGTH) {
    return { ok: false, error: 'nameTooLong' };
  }
  return { ok: true, value: trimmed };
}

export function normalizeCredentialSecret(
  kind: CredentialKind,
  credential: unknown
): CredentialValidationResult<string> {
  if (typeof credential !== 'string') {
    return { ok: false, error: 'credentialRequired' };
  }
  if (kind === 'password') {
    if (credential.length === 0) {
      return { ok: false, error: 'credentialRequired' };
    }
    if (credential.length > CREDENTIAL_PASSWORD_MAX_LENGTH) {
      return { ok: false, error: 'credentialTooLarge' };
    }
    return { ok: true, value: credential };
  }

  const trimmed = credential.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'credentialRequired' };
  }
  if (utf8Encoder.encode(trimmed).byteLength > CREDENTIAL_PRIVATE_KEY_MAX_BYTES) {
    return { ok: false, error: 'credentialTooLarge' };
  }
  return { ok: true, value: trimmed };
}

export function normalizeCredentialCreateInput(input: {
  name?: unknown;
  kind?: unknown;
  credential?: unknown;
}): CredentialValidationResult<NormalizedCredentialCreate> {
  const nameResult = normalizeCredentialName(input.name);
  if (!nameResult.ok) return nameResult;

  if (!isCredentialKind(input.kind)) {
    return { ok: false, error: 'invalidKind' };
  }

  const secretResult = normalizeCredentialSecret(input.kind, input.credential);
  if (!secretResult.ok) return secretResult;

  return {
    ok: true,
    value: {
      name: nameResult.value,
      kind: input.kind,
      credential: secretResult.value,
    },
  };
}

export function normalizeCredentialUpdateInput(
  kind: CredentialKind,
  input: { name?: unknown; credential?: unknown }
): CredentialValidationResult<NormalizedCredentialUpdate> {
  const result: NormalizedCredentialUpdate = {};

  if (input.name !== undefined) {
    const nameResult = normalizeCredentialName(input.name);
    if (!nameResult.ok) return nameResult;
    result.name = nameResult.value;
  }

  if (input.credential !== undefined) {
    const secretResult = normalizeCredentialSecret(kind, input.credential);
    if (!secretResult.ok) return secretResult;
    result.credential = secretResult.value;
  }

  return { ok: true, value: result };
}

const KEY_TYPE_LABELS: Record<string, string> = {
  'ssh-ed25519': 'ED25519',
  'ssh-rsa': 'RSA',
  'ecdsa-sha2-nistp256': 'ECDSA P-256',
  'ecdsa-sha2-nistp384': 'ECDSA P-384',
  'ecdsa-sha2-nistp521': 'ECDSA P-521',
};

export function formatKeyTypeLabel(keyType: string | null | undefined): string {
  if (!keyType) return '';
  return KEY_TYPE_LABELS[keyType] ?? keyType.toUpperCase();
}

export function shortKeyFingerprint(fingerprint: string | null | undefined): string {
  if (!fingerprint) return '';
  if (fingerprint.length <= 24) return fingerprint;
  return `${fingerprint.slice(0, 15)}…${fingerprint.slice(-6)}`;
}
