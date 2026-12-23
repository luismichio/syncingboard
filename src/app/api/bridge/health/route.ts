import { NextResponse } from 'next/server';
import { parseBridgePort, resolveAllowedBridgeHttpOrigin } from '@/lib/sync/bridgeValidation';

export const dynamic = 'force-dynamic';

export async function GET(request?: Request) {
  let rawPort: string | null = null;
  if (request?.url) {
    const url = new URL(request.url);
    rawPort = url.searchParams.get('port') ?? request.headers.get('x-bridge-port');
  }

  const port = parseBridgePort(rawPort);
  const origin = port !== null ? resolveAllowedBridgeHttpOrigin(port) : null;
  if (!origin) {
    return NextResponse.json(
      { error: 'Invalid bridge port. Expected integer between 4401 and 4410.' },
      { status: 400 }
    );
  }

  // Hosted Vercel serverless functions cannot reach a user's local 127.0.0.1 loopback.
  // Return HTTP 200 with reachable: false so hosted probes do not burn 2s timeouts or trigger 5XX telemetry noise.
  if (process.env.VERCEL === '1') {
    return NextResponse.json(
      { status: 'unreachable', reachable: false, reason: 'hosted_serverless' },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const res = await fetch(`${origin}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(2000),
      cache: 'no-store',
    });
    if (res.ok) {
      const data = await res.json();
      return NextResponse.json(data);
    }
    return NextResponse.json(
      { status: 'unreachable', reachable: false, upstreamStatus: res.status },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    return NextResponse.json(
      { status: 'unreachable', reachable: false, error: `SyncingBridge is unreachable on 127.0.0.1:${port}` },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
