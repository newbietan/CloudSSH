import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_NAME_MAX_LENGTH,
  CREDENTIAL_PASSWORD_MAX_LENGTH,
  CREDENTIAL_PRIVATE_KEY_MAX_BYTES,
  formatKeyTypeLabel,
  normalizeCredentialCreateInput,
  normalizeCredentialUpdateInput,
  shortKeyFingerprint,
} from '../src/credential-schema';
import { SSHAuth } from '../src/ssh/auth';

const FIXTURES_DIR = join(__dirname, 'ssh', 'fixtures');
const loadKey = (name: string) => readFileSync(join(FIXTURES_DIR, name), 'utf8').trim();

describe('credential-schema validation & formatting', () => {
  it('validates create inputs for password and publickey', () => {
    expect(
      normalizeCredentialCreateInput({
        name: '  prod-key  ',
        kind: 'publickey',
        credential: '  key-body  ',
      })
    ).toEqual({
      ok: true,
      value: { name: 'prod-key', kind: 'publickey', credential: 'key-body' },
    });

    expect(
      normalizeCredentialCreateInput({
        name: 'ops-pwd',
        kind: 'password',
        credential: '  keep-spaces  ',
      })
    ).toEqual({
      ok: true,
      value: { name: 'ops-pwd', kind: 'password', credential: '  keep-spaces  ' },
    });
  });

  it('rejects missing/oversized names, invalid kinds, and empty/oversized secrets', () => {
    expect(normalizeCredentialCreateInput({ name: '   ', kind: 'password', credential: 'x' })).toEqual({
      ok: false,
      error: 'nameRequired',
    });
    expect(
      normalizeCredentialCreateInput({
        name: 'a'.repeat(CREDENTIAL_NAME_MAX_LENGTH + 1),
        kind: 'password',
        credential: 'x',
      })
    ).toEqual({ ok: false, error: 'nameTooLong' });
    expect(normalizeCredentialCreateInput({ name: 'k', kind: 'none', credential: 'x' })).toEqual({
      ok: false,
      error: 'invalidKind',
    });
    expect(normalizeCredentialCreateInput({ name: 'k', kind: 'password', credential: '' })).toEqual({
      ok: false,
      error: 'credentialRequired',
    });
    expect(
      normalizeCredentialCreateInput({
        name: 'k',
        kind: 'password',
        credential: 'p'.repeat(CREDENTIAL_PASSWORD_MAX_LENGTH + 1),
      })
    ).toEqual({ ok: false, error: 'credentialTooLarge' });
    expect(
      normalizeCredentialCreateInput({
        name: 'k',
        kind: 'publickey',
        credential: 'k'.repeat(CREDENTIAL_PRIVATE_KEY_MAX_BYTES + 1),
      })
    ).toEqual({ ok: false, error: 'credentialTooLarge' });
  });

  it('supports rename-only and secret-rotation updates', () => {
    expect(normalizeCredentialUpdateInput('publickey', { name: '  renamed  ' })).toEqual({
      ok: true,
      value: { name: 'renamed' },
    });
    expect(normalizeCredentialUpdateInput('password', { credential: '' })).toEqual({
      ok: false,
      error: 'credentialRequired',
    });
  });

  it('formats key types and short fingerprints', () => {
    expect(formatKeyTypeLabel('ssh-ed25519')).toBe('ED25519');
    expect(formatKeyTypeLabel('ssh-rsa')).toBe('RSA');
    expect(formatKeyTypeLabel('ecdsa-sha2-nistp256')).toBe('ECDSA P-256');
    expect(shortKeyFingerprint('SHA256:abcdefghijklmnopqrstuvwxyz1234567890ABCDEFG')).toBe(
      'SHA256:abcdefgh…BCDEFG'
    );
  });
});

describe('SSHAuth.inspectPrivateKey', () => {
  it('extracts matching keyType and identical SHA256 fingerprint across encodings', async () => {
    const edOpenSsh = await SSHAuth.inspectPrivateKey(loadKey('id_ed25519'));
    const edPkcs8 = await SSHAuth.inspectPrivateKey(loadKey('id_ed25519_pkcs8.pem'));
    expect(edOpenSsh.keyType).toBe('ssh-ed25519');
    expect(edOpenSsh.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(edOpenSsh.hasCertificate).toBe(false);
    expect(edPkcs8).toEqual(edOpenSsh);

    const rsaOpenSsh = await SSHAuth.inspectPrivateKey(loadKey('id_rsa_2048'));
    const rsaPkcs1 = await SSHAuth.inspectPrivateKey(loadKey('id_rsa_2048_pkcs1.pem'));
    expect(rsaOpenSsh.keyType).toBe('ssh-rsa');
    expect(rsaPkcs1.fingerprint).toBe(rsaOpenSsh.fingerprint);

    const ecOpenSsh = await SSHAuth.inspectPrivateKey(loadKey('id_ecdsa_256'));
    expect(ecOpenSsh.keyType).toBe('ecdsa-sha2-nistp256');
    expect(ecOpenSsh.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('rejects pasted public keys and malformed private key text', async () => {
    await expect(
      SSHAuth.inspectPrivateKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyOnly user@host')
    ).rejects.toThrow('公钥');
    await expect(SSHAuth.inspectPrivateKey('not-a-valid-key')).rejects.toThrow();
  });
});
