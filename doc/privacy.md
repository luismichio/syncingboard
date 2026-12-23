---
title: Privacy
description: SyncingBoard privacy policy — what transient operational data we process, your GDPR rights, and how we never store your design data.
---

# Privacy

**Last updated:** 2026-12-23

SyncingBoard is designed with privacy as a core principle. Your design data stays in your tools — we never store your frames, images, or personal files.

---

## What we DO store (operational data)

We process minimal operational data to keep the service running, secure, and functional. Almost all of it is **transient** (automatically deleted within seconds to hours); the encrypted Miro OAuth token vault persists up to 60 days so you are not forced to re-authenticate across devices, and can be deleted immediately at any time by clicking **Disconnect Miro** in Settings.

| Data | Purpose | Storage | Duration | Legal Basis |
|------|---------|---------|----------|-------------|
| **IP address** | Rate limiting & abuse prevention | Redis or in-memory counter | Minutes to hours (window TTL) | Legitimate interest (Art. 6(1)(f) GDPR) |
| **OAuth state parameter** | CSRF protection during OAuth handshake | Redis `SET NX EX 300` | 5 minutes | Legitimate interest (security) |
| **Relay response payload** | Transport buffer for Penpot companion plugin relay | Redis `SETEX` | 180 seconds | Contractual necessity (providing the relay feature) |
| **Encrypted Miro OAuth token** | Prevent cross-device re-authentication when Miro rotates single-use refresh tokens | Redis `SET EX` (AES-256-GCM encrypted, keyed by `teamId:userId`) | Up to 60 days (deleted immediately on **Disconnect Miro**) | Contractual necessity (maintaining Miro API authorization) |
| **Ably connection metadata** | WebSocket channel routing | Transient, not logged | Connection lifetime | Contractual necessity |
| **Vercel Web Analytics** | Cookieless, aggregated page views & referrers on public docs/landing pages | Vercel's servers (24h rotating daily hash; no raw IP or cookies stored) | Aggregated metrics only | Legitimate interest (Art. 6(1)(f) GDPR) |

**We do NOT store:**
- Your Figma, Penpot, Miro, or GitHub design files, frames, or private Markdown content
- Your exported images or SVGs
- Your Figma or GitHub OAuth access/refresh tokens or Personal Access Tokens (stored only in your browser's `localStorage`; the hosted [SyncingBoard GitHub App](https://github.com/apps/syncingboard) requests read-only repository contents permission and can be scoped to individual repositories). Miro's rotating refresh token is stored AES-256-GCM encrypted in Upstash Redis (when configured) and deleted immediately when you click **Disconnect Miro**.
- Your name, email, or account credentials
- Any personal identification beyond IP address

---

## IP addresses & rate limiting

IP addresses are tracked in ephemeral rate limit counters to prevent abuse of the free service (e.g., exceeding 60 requests per minute). This is a standard security practice for any public API.

- **Stored in:** Redis (on Vercel) or in-memory (on self-hosted persistent infra)
- **Duration:** Automatically expires after the rate limit window
- **Not logged:** We do not maintain logs of IP addresses or request histories
- **Self-hosted:** You can disable rate limiting entirely by setting `RATE_LIMIT_ENABLED=false` in your environment

---

## Vercel Web Analytics

The public landing and documentation site uses **Vercel Web Analytics** to measure anonymous, aggregated page views and referrer sources without cookies or cross-site tracking.

- **No cookies & no persistent identifiers:** Unique visitor counts use a temporary daily hash discarded after 24 hours; raw IP addresses are not stored.
- **No personal data:** We do not collect names, emails, or any personally identifying information via analytics.
- **Plugin iframes excluded:** `/miro-plugin` and `/figjam-mirror` do not load Vercel Web Analytics at all — zero analytics tracking occurs inside Miro or FigJam plugin iframes.

---

## Third-party services

| Service | What it processes | Data shared |
|---------|-------------------|-------------|
| **Ably** | WebSocket relay for companion plugin communication | Transient channel metadata, no design content retained |
| **Upstash Redis** | Rate limiting, OAuth state, relay buffers, encrypted Miro OAuth token vault | IP addresses, temporary state parameters, AES-256-GCM encrypted Miro tokens (60-day TTL or deleted on Disconnect) |
| **Vercel** | Serverless function execution & cookieless Web Analytics | Standard Vercel logs (request path, timestamp, status code) and aggregated cookieless page views on public pages |

---

## SyncingBridge Desktop App (Local-Only)

If you use the optional **SyncingBridge** (Tauri v2) desktop app:

- **Zero cloud design data:** Exported Figma images, in-memory FNV-1a byte-hash fingerprints (RAM-only, cleared on exit), and direct Miro REST API uploads stay 100% on your machine (**0 image bytes** sent to Vercel or Ably).
- **Local configuration only:** Only small preference files (`hotkeys.json`, `cloud-settings.json`) are stored in your OS application config directory.
- **Hosted Cloud Control Channel (optional):** When paired with hosted `syncingboard.com`, SyncingBridge sends lightweight JSON control messages (e.g., health, selection metadata, sync triggers) over TLS/Ably — never retained on disk by SyncingBoard or Ably. You can disable this toggle in **SyncingBridge → Settings** for strictly offline local self-hosting.

---

## Self-hosted deployment

If you self-host SyncingBoard (via Docker or Vercel clone), **no data leaves your infrastructure** except what you explicitly configure:

- Ably: Optional — used for Penpot relay and hosted SyncingBridge Cloud Control. Not needed for local `yarn local:tauri` self-hosting or Figma Cloud-only setups.
- Redis: Optional — rate limiting falls back to in-memory on persistent hosts.
- Web Analytics: Only active on hosted Vercel deployments when enabled in the Vercel dashboard.

---

## Your rights (GDPR)

You retain full control over any operational data associated with your session:

- **Delete your encrypted Miro OAuth token immediately:** Click **Disconnect Miro** in **Settings** (deletes the Redis vault record immediately via `DELETE /api/oauth/miro/vault`).
- **Disable rate limiting (self-hosted):** `RATE_LIMIT_ENABLED=false`
- **Use self-hosted:** Clone the repo and run on your own infrastructure

For any questions, open an issue on [GitHub](https://github.com/luismichio/syncingboard).
