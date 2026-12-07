export interface TokenData {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  teamId?: string;
  vaultBacked?: boolean;
}

/**
 * Derives a short deployment fingerprint from the app URL.
 * This prevents token collisions when multiple SyncingBoard instances
 * share the same Miro board storage namespace.
 */
function deploymentFingerprint(): string {
  if (typeof window === 'undefined') return '';
  try {
    // Use origin as a deterministic namespace -- fast hash to ~8 chars
    const origin = window.location.origin;
    let hash = 0;
    for (let i = 0; i < origin.length; i++) {
      const chr = origin.charCodeAt(i);
      hash = ((hash << 5) - hash) + chr;
      hash |= 0; // Convert to 32bit integer
    }
    return '_' + Math.abs(hash).toString(36);
  } catch {
    return '';
  }
}

const FP = deploymentFingerprint();
const STORAGE_KEYS = {
  figma: `figma_tokens${FP}`,
  miro: `miro_tokens${FP}`,
  github: `github_tokens${FP}`,
};

export type TokenPlatform = 'figma' | 'miro' | 'github';

const MIRO_STORAGE_TIMEOUT_MS = 1500;
const REFRESH_TIMEOUT_MS = 15000;

type MiroStorageApi = {
  get: (key: string) => Promise<string | undefined>;
  set: (key: string, value: string) => Promise<void>;
};

function getMiroStorageApi(): MiroStorageApi | null {
  if (typeof window === 'undefined') return null;
  // Never call Miro SDK storage when running inside the FigJam mirror route
  if (window.location?.pathname?.startsWith('/figjam-mirror')) return null;

  const storageCandidate = window.miro?.board?.storage as unknown;
  if (!storageCandidate || typeof storageCandidate !== 'object') return null;

  const storageObj = storageCandidate as { get?: unknown; set?: unknown };
  if (typeof storageObj.get !== 'function' || typeof storageObj.set !== 'function') {
    return null;
  }

  return storageObj as MiroStorageApi;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

function parseTokenData(raw: string): TokenData | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;

    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.accessToken !== 'string' ||
      typeof obj.expiresAt !== 'number'
    ) {
      return null;
    }

    return {
      accessToken: obj.accessToken,
      refreshToken: typeof obj.refreshToken === 'string' ? obj.refreshToken : '',
      expiresAt: obj.expiresAt,
      teamId: typeof obj.teamId === 'string' ? obj.teamId : undefined,
      vaultBacked: obj.vaultBacked === true ? true : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Saves token data — always writes to localStorage (fast local cache) and
 * also attempts Miro board storage (survives browser cache clears).
 */
export async function saveToken(platform: TokenPlatform, data: TokenData): Promise<void> {
  if (typeof window === 'undefined') return;

  // Always write to localStorage as a local cache — this is the fast path
  // for reads on iframe reload, before Miro board storage has synced.
  try {
    localStorage.setItem(STORAGE_KEYS[platform], JSON.stringify(data));
  } catch (err) {
    console.error(`Failed to save ${platform} token in localStorage:`, err);
  }

  // Vault-backed Miro tokens are stored server-side per (teamId, userId), so skip
  // shared Miro board storage to avoid cross-user leakage on collaborative boards.
  if (platform === 'miro' && data.vaultBacked) {
    return;
  }

  // Also persist to Miro board storage (survives browser cache clears).
  // Errors here are non-fatal — localStorage is the primary read path.
  const miroStorage = getMiroStorageApi();
  if (miroStorage) {
    try {
      await withTimeout(
        miroStorage.set(STORAGE_KEYS[platform], JSON.stringify(data)),
        MIRO_STORAGE_TIMEOUT_MS,
        'Miro board.storage.set'
      );
    } catch (err) {
      console.warn('Failed to write to Miro board storage:', err);
    }
  }
}

/**
 * Reads token data — checks localStorage first (instant, works immediately on
 * iframe reload), falls back to Miro board storage (survives cache clears).
 */
export async function getToken(platform: TokenPlatform): Promise<TokenData | null> {
  if (typeof window === 'undefined') return null;

  // 1. Read from localStorage first — this is the fast path on iframe reload.
  //    saveToken() always writes here, so it's available before board storage syncs.
  try {
    const raw = localStorage.getItem(STORAGE_KEYS[platform]);
    if (raw) {
      const parsed = parseTokenData(raw);
      if (parsed) return parsed;
    }
  } catch (err) {
    console.warn(`Failed to read ${platform} token from localStorage:`, err);
  }

  // 2. Fall back to Miro board storage (survives browser cache clears).
  //    This handles the case where localStorage was cleared but board storage still has it.
  const miroStorage = getMiroStorageApi();
  if (miroStorage) {
    try {
      const raw = await withTimeout(
        miroStorage.get(STORAGE_KEYS[platform]),
        MIRO_STORAGE_TIMEOUT_MS,
        'Miro board.storage.get'
      );
      if (raw) {
        const parsed = parseTokenData(raw);
        // Populate localStorage so the next read is instant.
        if (parsed) {
          try { localStorage.setItem(STORAGE_KEYS[platform], raw); } catch {}
          return parsed;
        }
      }
    } catch (err) {
      console.warn('Failed to read from Miro board storage:', err);
    }
  }

  return null;
}

const MIRO_VAULT_DIAG_KEY = `miro_vault_diag${FP}`;

export function recordMiroVaultDiagnostic(status: string): void {
  if (typeof window === 'undefined') return;
  try {
    const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    localStorage.setItem(MIRO_VAULT_DIAG_KEY, `${status} (${stamp})`);
  } catch {
    // ignore storage errors
  }
}

export function getLastMiroVaultDiagnostic(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(MIRO_VAULT_DIAG_KEY);
  } catch {
    return null;
  }
}

async function getMiroSdkIdToken(): Promise<{ token: string | null; reason?: string }> {
  if (typeof window === 'undefined') return { token: null, reason: 'no_window' };
  if (window.location?.pathname?.startsWith('/figjam-mirror')) return { token: null, reason: 'figjam_route' };
  const getIdToken = window.miro?.board?.getIdToken;
  if (typeof getIdToken !== 'function') return { token: null, reason: 'no_sdk_getIdToken' };
  try {
    const jwt = await withTimeout(getIdToken.call(window.miro!.board), 3000, 'miro.board.getIdToken');
    return typeof jwt === 'string' && jwt.trim()
      ? { token: jwt.trim() }
      : { token: null, reason: 'empty_idToken' };
  } catch (err: unknown) {
    return { token: null, reason: `idToken_err(${err instanceof Error ? err.message : 'failed'})` };
  }
}

async function fetchMiroTokenFromVault(): Promise<string | null> {
  const { token: idToken, reason: idReason } = await getMiroSdkIdToken();
  if (!idToken) {
    if (idReason && idReason !== 'figjam_route') {
      recordMiroVaultDiagnostic(`sdk:${idReason}`);
    }
    return null;
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);

    const response = await fetch('/api/oauth/miro/vault', {
      method: 'GET',
      headers: {
        'X-Miro-Id-Token': idToken,
      },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      const errBody = (await response.json().catch(() => ({}))) as { reason?: string; error?: string };
      recordMiroVaultDiagnostic(`HTTP ${response.status}: ${errBody.reason || errBody.error || 'failed'}`);
      return null;
    }

    const rawData: unknown = await response.json();
    if (!rawData || typeof rawData !== 'object') {
      recordMiroVaultDiagnostic('invalid_json');
      return null;
    }
    const data = rawData as Record<string, unknown>;
    if (typeof data.accessToken !== 'string' || typeof data.expiresAt !== 'number') {
      recordMiroVaultDiagnostic('missing_accessToken');
      return null;
    }

    const updatedTokenData: TokenData = {
      accessToken: data.accessToken,
      refreshToken: '',
      expiresAt: data.expiresAt,
      teamId: typeof data.teamId === 'string' ? data.teamId : undefined,
      vaultBacked: true,
    };

    await saveToken('miro', updatedTokenData);
    broadcastRefreshedToken('miro', updatedTokenData.accessToken);
    recordMiroVaultDiagnostic('vault:ok');
    return updatedTokenData.accessToken;
  } catch (err: unknown) {
    recordMiroVaultDiagnostic(`net_err:${err instanceof Error ? err.message : 'failed'}`);
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Clears token data from localStorage, Miro board storage, and (for Miro) the server vault.
 */
export async function clearToken(platform: TokenPlatform): Promise<void> {
  if (typeof window === 'undefined') return;

  // Always clear localStorage first.
  try {
    localStorage.removeItem(STORAGE_KEYS[platform]);
  } catch (err) {
    console.error(`Failed to clear ${platform} token from localStorage:`, err);
  }

  if (platform === 'miro') {
    const { token: idToken } = await getMiroSdkIdToken();
    if (idToken) {
      await fetch('/api/oauth/miro/vault', {
        method: 'DELETE',
        headers: { 'X-Miro-Id-Token': idToken },
        cache: 'no-store',
      }).catch(() => {});
    }
    recordMiroVaultDiagnostic('disconnected');
  }

  // Also clear from Miro board storage.
  const miroStorage = getMiroStorageApi();
  if (miroStorage) {
    try {
      await withTimeout(
        miroStorage.set(STORAGE_KEYS[platform], ''),
        MIRO_STORAGE_TIMEOUT_MS,
        'Miro board.storage.set'
      );
    } catch (err) {
      console.warn('Failed to clear Miro board storage:', err);
    }
  }
}

/**
 * Check if the token is expired or expiring in less than 5 minutes.
 */
export function isTokenExpiring(tokenData: TokenData | null): boolean {
  if (!tokenData) return true;
  const bufferMs = 5 * 60 * 1000;
  return Date.now() + bufferMs >= tokenData.expiresAt;
}

/**
 * In-memory single-flight refresh promises keyed by platform.
 * Prevents concurrent callers in the same tab from racing on single-use
 * rotating refresh tokens (Miro & GitHub Apps).
 */
const inFlightRefreshes = new Map<TokenPlatform, Promise<string | null>>();

function broadcastRefreshedToken(platform: TokenPlatform, accessToken: string): void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel('figma_miro_sync');
    const tokenKey =
      platform === 'figma' ? 'figmaToken' : platform === 'miro' ? 'miroToken' : 'githubToken';
    channel.postMessage({ type: 'TOKENS_UPDATED', tokenData: { [tokenKey]: accessToken } });
    channel.close();
  } catch {
    // BroadcastChannel unavailable
  }
}

async function withCrossTabLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }) : undefined;
  if (nav?.locks && typeof nav.locks.request === 'function') {
    return nav.locks.request(lockName, fn);
  }
  return fn();
}

async function performRefreshLocked(platform: TokenPlatform): Promise<string | null> {
  return withCrossTabLock(`syncingboard_oauth_refresh_${platform}`, async () => {
    // Re-read storage inside the lock: another tab may have already rotated the token.
    const latest = await getToken(platform);
    if (!latest) return null;
    if (!isTokenExpiring(latest)) {
      return latest.accessToken;
    }
    if (!latest.refreshToken) {
      return Date.now() < latest.expiresAt ? latest.accessToken : null;
    }

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);

      const response = await fetch('/api/oauth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Refresh-Token': latest.refreshToken,
        },
        body: JSON.stringify({ platform }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // Don't clear — keep old token for retry on next load
        console.warn(`${platform} refresh failed (HTTP ${response.status}), keeping old token for retry`);
        return null;
      }

      const rawData: unknown = await response.json();
      if (!rawData || typeof rawData !== 'object') {
        console.warn(`${platform} refresh returned invalid payload, keeping old token for retry`);
        return null;
      }

      const data = rawData as Record<string, unknown>;
      if (
        typeof data.accessToken !== 'string' ||
        typeof data.refreshToken !== 'string' ||
        typeof data.expiresAt !== 'number'
      ) {
        console.warn(`${platform} refresh payload missing required fields, keeping old token for retry`);
        return null;
      }

      const updatedTokenData: TokenData = {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        teamId: latest.teamId,
      };

      await saveToken(platform, updatedTokenData);
      broadcastRefreshedToken(platform, updatedTokenData.accessToken);
      return updatedTokenData.accessToken;
    } catch (err) {
      // Network error / timeout — old token stays, retry on next load
      console.warn(`Failed to refresh ${platform} token (network error/timeout), keeping old token for retry:`, err);
      return null;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  });
}

/**
 * Retrieves a valid, unexpired token.
 * If the token is near expiration, it calls the backend refresh endpoint using
 * in-memory single-flight + cross-tab Web Locks deduplication so rotating
 * single-use refresh tokens (Miro, GitHub Apps) are never sent twice.
 */
export async function getValidToken(platform: TokenPlatform): Promise<string | null> {
  const tokenData = await getToken(platform);
  if (!tokenData) {
    if (platform === 'miro') {
      const existing = inFlightRefreshes.get('miro');
      if (existing) return existing;
      const vaultPromise = fetchMiroTokenFromVault().finally(() => {
        inFlightRefreshes.delete('miro');
      });
      inFlightRefreshes.set('miro', vaultPromise);
      return vaultPromise;
    }
    return null;
  }

  // If token is still fresh, return it immediately
  if (!isTokenExpiring(tokenData)) {
    return tokenData.accessToken;
  }

  // Vault-backed Miro tokens refresh server-side via the encrypted Redis vault
  if (platform === 'miro' && (tokenData.vaultBacked || !tokenData.refreshToken)) {
    const existing = inFlightRefreshes.get('miro');
    if (existing) return existing;
    const vaultPromise = fetchMiroTokenFromVault()
      .then((fresh) => fresh ?? (Date.now() < tokenData.expiresAt ? tokenData.accessToken : null))
      .finally(() => {
        inFlightRefreshes.delete('miro');
      });
    inFlightRefreshes.set('miro', vaultPromise);
    return vaultPromise;
  }

  // If we don't have a refresh token (provider omitted it), keep using access token
  // until real expiry instead of disconnecting early at the buffer window.
  if (!tokenData.refreshToken) {
    return Date.now() < tokenData.expiresAt ? tokenData.accessToken : null;
  }

  // Deduplicate concurrent refresh calls in the same tab
  const existing = inFlightRefreshes.get(platform);
  if (existing) {
    return existing;
  }

  const refreshPromise = performRefreshLocked(platform)
    .then(async (refreshed) => {
      if (refreshed) return refreshed;
      // If another device rotated the Miro token into the server vault, recover seamlessly
      if (platform === 'miro') {
        return fetchMiroTokenFromVault();
      }
      return null;
    })
    .finally(() => {
      inFlightRefreshes.delete(platform);
    });
  inFlightRefreshes.set(platform, refreshPromise);
  return refreshPromise;
}
