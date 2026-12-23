'use client';

import { usePathname } from 'next/navigation';
import { Analytics } from '@vercel/analytics/next';

const EXCLUDED_PREFIXES = ['/miro-plugin', '/figjam-mirror', '/figjam-plugin'];

/**
 * Renders cookieless Vercel Web Analytics strictly on public landing & docs pages.
 * Never loads inside Miro or FigJam plugin iframes.
 */
export default function PublicAnalytics() {
  const pathname = usePathname() || '';
  if (EXCLUDED_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return null;
  }
  return <Analytics />;
}
