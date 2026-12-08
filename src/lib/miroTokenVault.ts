import crypto from 'node:crypto';

export interface MiroVaultRecord {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  teamId: string;
}

export interface VerifiedMiroIdentity {
  userId: string;
  teamId: string;
}

export interface MiroVaultPublicToken {
  accessToken: string;
  expiresAt: number;
  teamId: string;
  vaultBacked: true;
}

const VAULT_TTL_SECONDS = 60 * 24 * 3600; // 60 days (matches Miro refresh token lifespan)
const LOCK_TTL_MS = 10_000;
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 30;
const LOCK_WAIT_ATTEMPTS = 12;
const LOCK_WAIT_DELAY_MS = 250;

function getUpstashConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

function deriveVaultKey(secretOverride?: string): Buffer | null {
  const raw =
    secretOverride?.trim() ||
    process.env.TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.MIRO_CLIENT_SECRET?.trim();
  if (!raw) return null;
  // HKDF-SHA256 produces a uniform 32-byte AES-256 key regardless of input format
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(raw, 'utf8'),
      Buffer.from('syncingboard-miro-vault-v1', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32
    )
  );
}

export function isMiroVaultConfigured(): boolean {
  return Boolean(getUpstashConfig() && deriveVaultKey());
}

function vaultKey(teamId: string, userId: string): string {
  return `miro:oauth:v1:${teamId}:${userId}`;
}

function vaultLockKey(teamId: string, userId: string): string {
  return `miro:oauth:lock:v1:${teamId}:${userId}`;
}

function isValidMiroEntityId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && /^[A-Za-z0-9_=-]+$/.test(value);
}

/**
 * Encrypts a MiroVaultRecord with AES-256-GCM (random 12-byte IV + 16-byte auth tag).
 * Output format: `v1.<iv_b64url>.<tag_b64url>.<ciphertext_b64url>`
 */
export function encryptVaultRecord(record: MiroVaultRecord, secretOverride?: string): string {
  const key = deriveVaultKey(secretOverride);
  if (!key) throw new Error('Miro token vault encryption key is not configured.');

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

/**
 * Decrypts and validates a MiroVaultRecord encrypted with `encryptVaultRecord`.
 * Returns `null` if tampered, corrupted, or encrypted under a different key.
 */
export function decryptVaultRecord(encoded: string, secretOverride?: string): MiroVaultRecord | null {
  const key = deriveVaultKey(secretOverride);
  if (!key) return null;

  const parts = encoded.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;

  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null;

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed: unknown = JSON.parse(decrypted);
    if (!parsed || typeof parsed !== 'object') return null;

    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.accessToken !== 'string' ||
      typeof obj.refreshToken !== 'string' ||
      typeof obj.expiresAt !== 'number' ||
      typeof obj.teamId !== 'string'
    ) {
      return null;
    }

    return {
      accessToken: obj.accessToken,
      refreshToken: obj.refreshToken,
      expiresAt: obj.expiresAt,
      teamId: obj.teamId,
    };
  } catch {
    return null;
  }
}

export type MiroIdTokenFailureReason =
  | 'missing_token'
  | 'malformed_jwt'
  | 'unsupported_alg'
  | 'invalid_signature'
  | 'jwt_expired'
  | 'missing_claims';

export type MiroIdTokenVerificationResult =
  | { ok: true; identity: VerifiedMiroIdentity }
  | { ok: false; reason: MiroIdTokenFailureReason };

function coerceEntityId(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  return '';
}

/**
 * Verifies a Miro Web SDK v2 `miro.board.getIdToken()` JWT (HS256 signed with MIRO_CLIENT_SECRET)
 * and returns a structured failure reason for non-sensitive diagnostics.
 */
export function verifyMiroIdTokenDetailed(
  jwt: string,
  clientSecret: string,
  nowMs: number = Date.now()
): MiroIdTokenVerificationResult {
  if (!jwt || !clientSecret) return { ok: false, reason: 'missing_token' };
  const parts = jwt.trim().split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' };

  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return { ok: false, reason: 'malformed_jwt' };

  try {
    const headerRaw = Buffer.from(headerB64, 'base64url').toString('utf8');
    const header = JSON.parse(headerRaw) as Record<string, unknown>;
    if (header.alg !== 'HS256') return { ok: false, reason: 'unsupported_alg' };

    const expectedSig = crypto
      .createHmac('sha256', clientSecret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const providedSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== providedSig.length) return { ok: false, reason: 'invalid_signature' };
    if (!crypto.timingSafeEqual(expectedSig, providedSig)) {
      return { ok: false, reason: 'invalid_signature' };
    }

    const payloadRaw = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const payload = JSON.parse(payloadRaw) as Record<string, unknown>;

    if (typeof payload.exp === 'number') {
      const nowSec = Math.floor(nowMs / 1000);
      if (nowSec > payload.exp + CLOCK_SKEW_SECONDS) {
        return { ok: false, reason: 'jwt_expired' };
      }
    }

    const userId = coerceEntityId(payload.user ?? payload.sub);
    const teamId = coerceEntityId(payload.team ?? payload.team_id);
    if (!isValidMiroEntityId(userId) || !isValidMiroEntityId(teamId)) {
      return { ok: false, reason: 'missing_claims' };
    }

    return { ok: true, identity: { userId, teamId } };
  } catch {
    return { ok: false, reason: 'malformed_jwt' };
  }
}

/**
 * Verifies a Miro Web SDK v2 `miro.board.getIdToken()` JWT (HS256 signed with MIRO_CLIENT_SECRET).
 */
export function verifyMiroIdToken(
  jwt: string,
  clientSecret: string,
  nowMs: number = Date.now()
): VerifiedMiroIdentity | null {
  const result = verifyMiroIdTokenDetailed(jwt, clientSecret, nowMs);
  return result.ok ? result.identity : null;
}

async function upstashCommand(args: (string | number)[]): Promise<unknown> {
  const cfg = getUpstashConfig();
  if (!cfg) throw new Error('Upstash Redis is not configured.');

  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Upstash Redis HTTP ${res.status}`);
  }
  const data = (await res.json()) as { result?: unknown; error?: string };
  if (data.error) throw new Error(data.error);
  return data.result;
}

export async function saveMiroVaultToken(
  teamId: string,
  userId: string,
  record: MiroVaultRecord
): Promise<boolean> {
  if (!isMiroVaultConfigured()) return false;
  if (!isValidMiroEntityId(teamId) || !isValidMiroEntityId(userId)) return false;

  const encrypted = encryptVaultRecord(record);
  await upstashCommand(['SET', vaultKey(teamId, userId), encrypted, 'EX', VAULT_TTL_SECONDS]);
  return true;
}

export type MiroVaultLookupFailureReason =
  | 'no_record'
  | 'decrypt_failed'
  | 'expired_no_refresh_token'
  | 'refresh_rejected';

export type MiroVaultLookupResult =
  | { ok: true; token: MiroVaultPublicToken }
  | { ok: false; reason: MiroVaultLookupFailureReason };

async function readMiroVaultRecordDetailed(
  teamId: string,
  userId: string
): Promise<{ ok: true; record: MiroVaultRecord } | { ok: false; reason: 'no_record' | 'decrypt_failed' }> {
  if (!isMiroVaultConfigured()) return { ok: false, reason: 'no_record' };
  if (!isValidMiroEntityId(teamId) || !isValidMiroEntityId(userId)) {
    return { ok: false, reason: 'no_record' };
  }

  const raw = await upstashCommand(['GET', vaultKey(teamId, userId)]);
  if (typeof raw !== 'string' || !raw) return { ok: false, reason: 'no_record' };
  const decrypted = decryptVaultRecord(raw);
  if (!decrypted) return { ok: false, reason: 'decrypt_failed' };
  return { ok: true, record: decrypted };
}

export async function getMiroVaultToken(
  teamId: string,
  userId: string
): Promise<MiroVaultRecord | null> {
  const res = await readMiroVaultRecordDetailed(teamId, userId);
  return res.ok ? res.record : null;
}

export async function deleteMiroVaultToken(teamId: string, userId: string): Promise<boolean> {
  if (!isMiroVaultConfigured()) return false;
  if (!isValidMiroEntityId(teamId) || !isValidMiroEntityId(userId)) return false;

  await upstashCommand(['DEL', vaultKey(teamId, userId)]);
  return true;
}

function isRecordExpiring(record: MiroVaultRecord): boolean {
  return Date.now() + EXPIRY_BUFFER_MS >= record.expiresAt;
}

function toPublicToken(record: MiroVaultRecord): MiroVaultPublicToken {
  return {
    accessToken: record.accessToken,
    expiresAt: record.expiresAt,
    teamId: record.teamId,
    vaultBacked: true,
  };
}

/**
 * Returns a valid Miro access token for `(teamId, userId)`, refreshing via Miro's
 * rotating refresh token under a distributed Redis lock when close to expiry.
 *
 * Returns a structured failure reason when no valid token can be returned.
 */
export async function getOrRefreshMiroVaultTokenDetailed(
  teamId: string,
  userId: string,
  clientId: string,
  clientSecret: string
): Promise<MiroVaultLookupResult> {
  const initial = await readMiroVaultRecordDetailed(teamId, userId);
  if (!initial.ok) return { ok: false, reason: initial.reason };
  const current = initial.record;
  if (!isRecordExpiring(current)) {
    return { ok: true, token: toPublicToken(current) };
  }
  if (!current.refreshToken) {
    return Date.now() < current.expiresAt
      ? { ok: true, token: toPublicToken(current) }
      : { ok: false, reason: 'expired_no_refresh_token' };
  }

  const lockKey = vaultLockKey(teamId, userId);
  const lockValue = crypto.randomBytes(12).toString('hex');
  const acquired = await upstashCommand(['SET', lockKey, lockValue, 'NX', 'PX', LOCK_TTL_MS]);

  if (acquired !== 'OK') {
    // Another device/tab is currently rotating the refresh token — poll for the fresh record
    for (let i = 0; i < LOCK_WAIT_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, LOCK_WAIT_DELAY_MS));
      const updated = await getMiroVaultToken(teamId, userId);
      if (updated && !isRecordExpiring(updated)) {
        return { ok: true, token: toPublicToken(updated) };
      }
    }
    const fallback = await getMiroVaultToken(teamId, userId);
    return fallback && Date.now() < fallback.expiresAt
      ? { ok: true, token: toPublicToken(fallback) }
      : { ok: false, reason: 'refresh_rejected' };
  }

  try {
    // Re-read inside the lock in case another worker rotated just before we acquired it
    const latestRes = await readMiroVaultRecordDetailed(teamId, userId);
    if (!latestRes.ok) return { ok: false, reason: latestRes.reason };
    const latest = latestRes.record;
    if (!isRecordExpiring(latest)) {
      return { ok: true, token: toPublicToken(latest) };
    }
    if (!latest.refreshToken) {
      return Date.now() < latest.expiresAt
        ? { ok: true, token: toPublicToken(latest) }
        : { ok: false, reason: 'expired_no_refresh_token' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let response: Response;
    try {
      response = await fetch('https://api.miro.com/v1/oauth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: latest.refreshToken,
          grant_type: 'refresh_token',
        }).toString(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const data: unknown = await response.json().catch(() => ({}));
    const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};

    if (!response.ok || typeof obj.access_token !== 'string' || !obj.access_token) {
      // If Miro revoked/invalidated the refresh token (400/401), remove the stale vault record
      if (response.status === 400 || response.status === 401) {
        await deleteMiroVaultToken(teamId, userId).catch(() => {});
      }
      return { ok: false, reason: 'refresh_rejected' };
    }

    const rotated: MiroVaultRecord = {
      accessToken: obj.access_token,
      refreshToken:
        typeof obj.refresh_token === 'string' && obj.refresh_token
          ? obj.refresh_token
          : latest.refreshToken,
      expiresAt: Date.now() + (typeof obj.expires_in === 'number' ? obj.expires_in : 3600) * 1000,
      teamId: typeof obj.team_id === 'string' && obj.team_id ? obj.team_id : latest.teamId,
    };

    await saveMiroVaultToken(teamId, userId, rotated);
    return { ok: true, token: toPublicToken(rotated) };
  } finally {
    // Release lock only if we still own it
    await upstashCommand(['DEL', lockKey]).catch(() => {});
  }
}

/**
 * Returns a valid Miro access token for `(teamId, userId)`, or `null` if unavailable.
 */
export async function getOrRefreshMiroVaultToken(
  teamId: string,
  userId: string,
  clientId: string,
  clientSecret: string
): Promise<MiroVaultPublicToken | null> {
  const res = await getOrRefreshMiroVaultTokenDetailed(teamId, userId, clientId, clientSecret);
  return res.ok ? res.token : null;
}
