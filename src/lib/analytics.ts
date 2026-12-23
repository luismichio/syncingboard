/**
 * Analytics event hook (intentionally a no-op — SyncingBoard uses cookieless
 * Vercel Web Analytics strictly on public landing/docs pages and performs zero
 * event tracking inside Miro or FigJam plugin iframes).
 */
export function trackEvent(_action: string, _label?: string, _value?: number): void {
  // No-op: plugin iframes remain completely untracked.
}
