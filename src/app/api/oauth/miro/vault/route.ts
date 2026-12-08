import { NextResponse } from 'next/server';
import { withRateLimit } from '@/lib/rate-limit';
import {
  deleteMiroVaultToken,
  getOrRefreshMiroVaultTokenDetailed,
  isMiroVaultConfigured,
  verifyMiroIdTokenDetailed,
  type VerifiedMiroIdentity,
} from '@/lib/miroTokenVault';

type AuthResult =
  | { ok: false; error: NextResponse }
  | { ok: true; identity: VerifiedMiroIdentity; miroClientSecret: string };

function authenticateMiroCaller(request: Request): AuthResult {
  const miroClientSecret = process.env.MIRO_CLIENT_SECRET;
  if (!miroClientSecret) {
    return {
      ok: false,
      error: NextResponse.json(
        { error: 'Miro credentials are not configured on the server.', reason: 'missing_miro_secret' },
        { status: 500 }
      ),
    };
  }
  const idToken = request.headers.get('x-miro-id-token')?.trim() || '';
  const verified = verifyMiroIdTokenDetailed(idToken, miroClientSecret);
  if (!verified.ok) {
    return {
      ok: false,
      error: NextResponse.json(
        { error: 'Invalid or expired Miro SDK identity token.', reason: verified.reason },
        { status: 401 }
      ),
    };
  }
  return { ok: true, identity: verified.identity, miroClientSecret };
}

async function getHandler(request: Request): Promise<NextResponse> {
  if (!isMiroVaultConfigured()) {
    return NextResponse.json({ vaultEnabled: false, reason: 'vault_unconfigured' }, { status: 503 });
  }

  const miroClientId = process.env.MIRO_CLIENT_ID;
  const auth = authenticateMiroCaller(request);
  if (!auth.ok) return auth.error;
  if (!miroClientId) {
    return NextResponse.json(
      { error: 'Miro client ID is not configured on the server.', reason: 'missing_miro_client_id' },
      { status: 500 }
    );
  }

  try {
    const result = await getOrRefreshMiroVaultTokenDetailed(
      auth.identity.teamId,
      auth.identity.userId,
      miroClientId,
      auth.miroClientSecret
    );
    if (!result.ok) {
      return NextResponse.json({ connected: false, reason: result.reason }, { status: 404 });
    }
    return NextResponse.json(result.token, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to retrieve Miro vault token';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function deleteHandler(request: Request): Promise<NextResponse> {
  if (!isMiroVaultConfigured()) {
    return NextResponse.json({ disconnected: true, vaultEnabled: false }, { status: 200 });
  }

  const auth = authenticateMiroCaller(request);
  if (!auth.ok) return auth.error;

  try {
    await deleteMiroVaultToken(auth.identity.teamId, auth.identity.userId);
    return NextResponse.json({ disconnected: true }, { status: 200 });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to clear Miro vault token';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const GET = withRateLimit({ endpoint: 'oauth:refresh' })(getHandler);
export const DELETE = withRateLimit({ endpoint: 'oauth:refresh' })(deleteHandler);
