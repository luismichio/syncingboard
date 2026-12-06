import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptVaultRecord,
  encryptVaultRecord,
  verifyMiroIdToken,
  type MiroVaultRecord,
} from '../miroTokenVault';

function signHs256Jwt(payload: Record<string, unknown>, secret: string, alg = 'HS256'): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT' }), 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${sig}`;
}

describe('miroTokenVault', () => {
  const testSecret = 'test-miro-vault-encryption-secret-32-bytes';

  it('encrypts and decrypts a MiroVaultRecord round-trip with AES-256-GCM', () => {
    const record: MiroVaultRecord = {
      accessToken: 'miro_access_abc123',
      refreshToken: 'miro_refresh_xyz789',
      expiresAt: 1_800_000_000_000,
      teamId: '3458764512345678901',
    };

    const encrypted = encryptVaultRecord(record, testSecret);
    expect(encrypted.startsWith('v1.')).toBe(true);
    expect(encrypted).not.toContain(record.accessToken);
    expect(encrypted).not.toContain(record.refreshToken);

    const decrypted = decryptVaultRecord(encrypted, testSecret);
    expect(decrypted).toEqual(record);
  });

  it('rejects tampered ciphertext or wrong encryption key', () => {
    const record: MiroVaultRecord = {
      accessToken: 'miro_access_abc123',
      refreshToken: 'miro_refresh_xyz789',
      expiresAt: 1_800_000_000_000,
      teamId: '3458764512345678901',
    };

    const encrypted = encryptVaultRecord(record, testSecret);
    expect(decryptVaultRecord(encrypted, 'different-secret-key')).toBeNull();

    const parts = encrypted.split('.');
    parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA');
    expect(decryptVaultRecord(parts.join('.'), testSecret)).toBeNull();
  });

  it('verifies a valid Miro SDK HS256 JWT and extracts userId and teamId', () => {
    const nowMs = 1_750_000_000_000;
    const jwt = signHs256Jwt(
      {
        user: '3458764599999999999',
        team: '3458764511111111111',
        exp: Math.floor(nowMs / 1000) + 300,
      },
      'miro_client_secret_value'
    );

    const verified = verifyMiroIdToken(jwt, 'miro_client_secret_value', nowMs);
    expect(verified).toEqual({
      userId: '3458764599999999999',
      teamId: '3458764511111111111',
    });
  });

  it('rejects expired, tampered, wrong-secret, or non-HS256 Miro JWTs', () => {
    const nowMs = 1_750_000_000_000;
    const expiredJwt = signHs256Jwt(
      {
        user: '3458764599999999999',
        team: '3458764511111111111',
        exp: Math.floor(nowMs / 1000) - 60,
      },
      'miro_client_secret_value'
    );
    expect(verifyMiroIdToken(expiredJwt, 'miro_client_secret_value', nowMs)).toBeNull();

    const validJwt = signHs256Jwt(
      {
        user: '3458764599999999999',
        team: '3458764511111111111',
        exp: Math.floor(nowMs / 1000) + 300,
      },
      'miro_client_secret_value'
    );
    expect(verifyMiroIdToken(validJwt, 'wrong_secret', nowMs)).toBeNull();

    const wrongAlg = signHs256Jwt(
      {
        user: '3458764599999999999',
        team: '3458764511111111111',
        exp: Math.floor(nowMs / 1000) + 300,
      },
      'miro_client_secret_value',
      'none'
    );
    expect(verifyMiroIdToken(wrongAlg, 'miro_client_secret_value', nowMs)).toBeNull();
  });
});
