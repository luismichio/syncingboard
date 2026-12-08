---
title: SyncingBoard Overview & Features
description: Stateless, open-source integration tool syncing design screens from Figma and Penpot directly into Miro and FigJam whiteboards in-place with zero duplicates.
updated: 2026-08-10
---

# SyncingBoard (Figma & Penpot to Miro Sync Engine)

[![Version 0.18.4](https://img.shields.io/badge/version-0.18.4-%23007ACC?style=flat-square)](https://github.com/luismichio/syncingboard/blob/main/package.json)
[![OSI Approved License](https://img.shields.io/badge/license-AGPLv3-%23A81C7D?style=flat-square&label=OSI%20Approved)](https://github.com/luismichio/syncingboard/blob/dev/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-%23007ACC.svg?style=flat-square&logo=typescript&logoColor=white)](https://github.com/luismichio/syncingboard/blob/dev/tsconfig.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-%23FF6B6B?style=flat-square)](https://github.com/luismichio/syncingboard/issues/new)
[![Next.js](https://img.shields.io/badge/Next.js-black?style=flat-square&logo=next.js)](https://nextjs.org)
[![Miro](https://img.shields.io/badge/Miro-FFD02F?style=flat-square&logo=miro&logoColor=black)](https://developers.miro.com)
[![Figma](https://img.shields.io/badge/Figma-F24E1E?style=flat-square&logo=figma&logoColor=white)](https://www.figma.com/developers/api)
[![Penpot](https://img.shields.io/badge/Penpot-000000?style=flat-square&logo=penpot&logoColor=white)](https://penpot.app)
[![Vercel](https://img.shields.io/badge/Vercel-deployed-black?style=flat-square&logo=vercel)](https://vercel.com)
[![Ably](https://img.shields.io/badge/Ably-Realtime-%23F9A01B?style=flat-square&logo=ably&logoColor=white)](https://ably.com)
[![Upstash](https://img.shields.io/badge/Upstash-Redis-%230E1112?style=flat-square&logo=upstash&logoColor=white)](https://upstash.com)



SyncingBoard is a stateless, open-source integration tool that lets product and design teams sync design screens from **Figma** and **Penpot** directly into **Miro** boards — or the **FigJam app** target — as lightweight, flat images. It prevents canvas clutter by updating images **in-place** (zero duplicates) using metadata tagged inside Miro's native `title` property.

Unlike official live embeds which require browser logins and degrade board performance, SyncingBoard places fast-loading, flat images that stakeholders can annotate, draw on, and reference instantly.

### Why Stateless?

SyncingBoard is deliberately built as a stateless proxy engine for key technical, security, and operational reasons:

* **Privacy-First Security Model:** We never store raw Figma or Miro access tokens, credentials, or design screens on our servers. Rate limiting identifies callers using anonymous, one-way SHA-256 token fingerprints (`tok:sha256(token)`) from which original access tokens can never be recovered. Your intellectual property remains strictly within your design tools.
* **Pairing IDs Are Bearer Access Keys:** A pairing ID lets anyone holding it read from an open, connected Figma/Penpot companion. For Penpot the pairing ID is the only credential (no OAuth); for Figma, imports/syncs additionally require your own Figma OAuth. Treat pairing IDs like passwords, use one per board/companion pair, and disconnect companions when done — see [Security & Pairing Best Practices](./doc/setup.md#security--pairing-best-practices). An optional per-pairing passphrase (PIN) is planned for a future release.
* **Third-Party Cookie Resilience:** Miro plugins operate inside sandboxed browser iframes where modern browsers block third-party cookies. Storing tokens client-side within the active Miro session avoids iframe cookie restrictions entirely.
* **Enterprise Compliance Exemption:** Storing zero personal data or design files bypasses GDPR Data Subject Access Requests (DSARs), right-to-be-forgotten pipelines, and complex Data Processing Agreements (DPAs) for enterprise security reviews.
* **Zero Infrastructure Overhead:** Operating database-free allows self-hosters and design teams to deploy SyncingBoard in minutes on serverless hosts (like Vercel) with zero database management or storage costs.
* **Self-Healing Serverless Scale:** Serverless functions scale instantly from 0 to 10,000 requests/minute and back to 0 without database schema migrations, connection pool limits, or cold-start latency.
* **Seamless Board Collaboration:** Frame pairing metadata is stored directly inside Miro widget properties (`title`). This enables any teammate on the board to sync design updates without requiring complex multi-user database permissions.


---

## Features

* **In-Place Updates:** SyncingBoard updates Miro image widgets in place — replacing the binary content while keeping position, dimensions, rotation, and parent frames intact. No duplicates.
* **Consolidated Selection & Copies Counter:** Groups duplicates of the same frame under a single card with a count badge (e.g. `x3`). Format/scale changes apply to all copies at once.
* **Replace Selected (Adopt Image):** Replace any image widget — even non-SyncingBoard ones — with a SyncingBoard-managed copy, preserving connectors, comments, and frame membership.
* **Preserve Widget Size:** Refresh image content without resizing, keeping manual crop/scale/layout adjustments.
* **Hybrid Batch Limits:** Up to **3 unique frames** per sync on Cloud Community; lifted to **50 Figma frames** per sync when connected locally via **SyncingBridge** (while Penpot remains at 3 to protect Cloud Relay quotas).
* **Dual-Platform Sync:** Supports **Figma** (local zero-cloud via SyncingBridge or cloud-native) and **Penpot** (relay-first sync) side-by-side.
* **GitHub Docs-as-Code Text Sync (Miro, FigJam & Penpot):** Import and update Markdown sections from public or private GitHub repos (via the read-only [SyncingBoard GitHub App](https://github.com/apps/syncingboard) in Settings) directly into Miro, FigJam, and Penpot text/sticky/shape widgets in place, with inline branch & section switching in the Sync tab.
* **Live Selection Auto-Detect:** Detects active selections from companion plugins via Cloud Relay — or **instant live auto-detect** over local WebSocket/SSE with SyncingBridge (zero Ably/Upstash cost).
* **FigJam App Target:** The full SyncingBoard panel also runs inside **FigJam** (Figma whiteboards) — in-place updates, Replace Selected, Penpot sync, and live selection relay — with no Miro board required (shipped 0.16.1, M1).
* **Cloud Relay Transport:** Public HTTPS relay (Ably + Upstash Redis + Vercel) coordinates between companions and the Miro plugin — no localhost calls, no PNA blocks, works in any browser.
* **Automated Test Coverage:** 224 Vitest unit and integration tests validating token security, rate-limiting logic, Markdown parsing/compiling, GitHub routes/OAuth, bridge validation, batch limits, URL parsers, and API route handlers (`yarn test`).
* **SyncingBridge Desktop App (Optional Zero-Cloud Engine):** Native Rust/Tauri v2 desktop app (`ws://localhost:4401`) providing local Figma `exportAsync()` (0 Figma REST API calls), direct 50 MB Miro image `PATCH` uploads (0 Vercel calls), live Figma auto-detect, and configurable OS-wide global shortcuts (`Ctrl/Cmd+Alt+Shift+I/R/S`). Not required for cloud sync.

### Integration & Compatibility Matrix

| Feature | Design Tool Context | Miro Client | Status |
| :--- | :--- | :--- | :--- |
| **Figma URL Import / Sync** | Browser or Desktop | Browser or Desktop | **Shipped** |
| **Figma Auto-Detect Selection** | Figma Desktop or Browser | Browser or Desktop | **Shipped** (Cloud Relay or Live Local via SyncingBridge) |
| **Penpot Detect & Import** | Penpot Browser | Browser or Desktop | **Shipped** (Companion-plugin detection; no Penpot URL import — the Penpot sandbox exposes no editor URL) |
| **Penpot Export & Render** | Penpot Browser | Browser or Desktop | **Shipped** (Companion plugin renders locally, Cloud Relay handles transport) |
| **Replace Selected (Adopt Image)** | Browser or Desktop | Browser or Desktop | **Shipped** |
| **FigJam App (Target)** | FigJam (Figma Plugin) | Runs inside FigJam | **Shipped** (hosted panel: sync / import / replace; PNG-only) |
| **Figma / Miro / GitHub Login (OAuth)** | Any browser | Browser or Desktop | **Shipped** (Stateless OAuth polling) |
| **GitHub Docs-as-Code Text Sync** | Public & Private GitHub `.md` | Miro, FigJam & Penpot | **Shipped** (In-place text/sticky/shape sync + Section switcher + Penpot `getRange` styling) |
| **Zero-Cloud Local Sync & Large Images (>4.5MB)** | Figma Desktop | Miro Desktop | **Shipped** (via SyncingBridge — 50 MB limit, 0 Figma REST / Vercel / Ably calls) |
| **Configurable Global Shortcuts** | Figma Desktop | Miro Desktop | **Shipped** (via SyncingBridge — `Ctrl+Alt+Shift+I/R/S`, `Cmd+Opt+Shift+I/R/S` on macOS) |
| **Adobe UXP / Local LLMs / Two-Way Sync** | Desktop apps | Browser or Desktop | **Planned** (SyncingBridge capability extender) |

---

## Deployment Modes: Community vs. Self-Hosted

SyncingBoard can be utilized in two different hosting configurations:

### Community Version (Official Market Plugins)

> [!IMPORTANT]
> **User-Owned OAuth Architecture:** SyncingBoard maintains zero user databases and requires no user registration. Every user authenticates directly with their own personal Figma and Miro accounts via standard OAuth 2.0. Access tokens remain stored client-side inside the user's active Miro board session.

For quick testing and evaluation, you can use the official pre-published plugins running on the public Community infrastructure hosted at **`https://www.syncingboard.com`**.
* **Zero Configuration:** Simply install the official market plugins:
  * **Miro App:** **[Install SyncingBoard to Miro](https://miro.com/app-install/?response_type=code&client_id=3458764677695474299&redirect_uri=https%3A%2F%2Fwww.syncingboard.com%2Fapi%2Foauth%2Fmiro%2Fcallback)**
  * **Figma Companion:** **[Figma Community Plugin](https://www.figma.com/community/plugin/1660413000378332441/syncingboard-companion)**
  * **Penpot Companion:** **[Penpot Hub Plugin](https://penpot.app/penpothub/plugins/sunc-board-comparison)**
* **1-Click OAuth Connect:** Connect your Miro account (and your Figma account if syncing from Figma) via 1-click OAuth buttons inside the Miro sidebar. Penpot doesn't require OAuth, but connects via Pairing ID and cloud relay.
* **Plug and Play:** To enable selection auto-detection or Penpot sync, load the companion in Figma/Penpot, copy the Pairing ID from the Miro sidebar, and paste it into the companion to connect.
* **Figma Companion Scope:** The Figma Companion plugin is **only needed for selection detection** (auto-detecting your active selection in Figma). You can import and sync screens directly into Miro using Figma URLs without installing the companion plugin.
* **Rate Limits:** To keep the maintainer's shared infrastructure responsive for everyone, the Community version enforces daily rate limits on image exports and node queries.
* **Fair Relay Pool:** The Community relay holds **40 concurrent sessions** with **1 active board per Miro user**. Opening a second board shows a **one-click "Transfer Session to This Board"** banner that moves your active session — transparent capacity, no hidden queues. Companions get a fair pool too: a **180-token cap with a permanent 20-socket Miro reserve**, **1 active tab per pairing**, and orphan eviction with auto re-admission so active syncs always win.
* **Setup Video Walkthroughs:**
  * **Figma Companion Setup:** [▶ Watch on YouTube](https://www.youtube.com/watch?v=pO_-icohQhQ)
  * **Penpot Companion Setup:** [▶ Watch on YouTube](https://www.youtube.com/watch?v=qEVvAl1ohoE)

### Self-Hosted Version (Private Production)
For production use inside design teams, you can deploy your own instance of SyncingBoard on Vercel or any Node.js container host.
* **Customizable Sync Quotas:** Since you connect your own accounts, you can bypass the shared Community rates and configure custom daily limits (or disable the rate limiter entirely by setting `RATE_LIMIT_ENABLED=false`) to fit your team's needs (bounded only by your own Upstash and Ably plan quotas). The relay-session and companion pools are also configurable: set `RATE_LIMIT_COMMUNITY_MAX_RELAY_SESSIONS=0` and/or `RATE_LIMIT_COMMUNITY_MAX_COMPANION_TOKENS=0` for unlimited pools (still bounded by your Ably connection limit).
* **Custom Developer Apps:** Since you run on your own domain, you will need to register your own custom developer apps:
  * **Miro:** Set the App URL to `https://YOUR_DOMAIN.com/miro-plugin?init=true` and redirect URI to `https://YOUR_DOMAIN.com/api/oauth/miro/callback`.
  * **Figma:** Register a developer app in the Figma Dev Portal to obtain a Client ID and Redirect URI pointing to your domain callback endpoint.
* **Penpot:** No OAuth registration needed. Penpot connects via the Pairing ID and cloud relay. See the [setup guide](https://github.com/luismichio/syncingboard/blob/dev/doc/setup.md) for details.
* **Companion Configuration:** 
  * **In Figma:** The companion plugin loads the hosted production companion by default — no setup. Self-hosters point it at their own domain via the optional **"Preview host"** field at the bottom of the plugin panel (persisted per plugin), or at compile time via the `DEFAULT_HOST` constant in `figma-plugin/ui.html`; either way the domain must be listed in the manifest's `allowedDomains` (`devAllowedDomains` for dev plugins).
  * **In Penpot:** Add a custom plugin in your Penpot dashboard pointing to your self-hosted companion URL (e.g., `https://your-domain.com/penpot-companion-ui.html`).
* **Full Data Ownership:** OAuth credentials, pairing states, and design image buffers are stored securely inside your private cloud infrastructure.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fluismichio%2Fsyncingboard&env=FIGMA_CLIENT_ID,FIGMA_CLIENT_SECRET,MIRO_CLIENT_ID,MIRO_CLIENT_SECRET,NEXT_PUBLIC_APP_URL,UPSTASH_REDIS_REST_URL,UPSTASH_REDIS_REST_TOKEN,ABLY_API_KEY)

> Deploy your own instance? Follow the [full setup & deployment guide](./doc/setup.md).

---
## Technology Stack
SyncingBoard runs on a deliberately minimal, serverless-friendly stack. Here is roughly what each piece does and why:

* **Vercel — hosting & API gateway.** Next.js serverless functions serve the Miro sidebar app, the REST API (OAuth, the Figma render/rate-limiting proxy), and the Figma/Penpot companion pages. Everything scales to zero when idle; there is no always-on server to maintain. Self-hosters run the same code on any Node.js host.
* **Upstash — serverless Redis.** The rate-limit counters (token/pairing windows plus the shared daily backstop), the relay `requestId → pairingId` result binding, and the concurrent Miro relay-session lease all live in Redis. Because it is serverless it needs no connection pool and scales to zero between requests.
* **Ably — real-time messaging.** Ably WebSockets carry the selection relay and Penpot export commands/results between companion plugins and the Miro bridge over channels like `penpot:${pairingId}`, and drive companion presence detection. The server never holds an open socket.
* **Figma, Miro & Penpot — design-tool APIs.** Your own OAuth credentials drive Figma render/export and Miro image updates; Penpot relays through its companion. SyncingBoard never stores these tokens or your designs.

> **Full setup & deployment guide -> [doc/setup.md](./doc/setup.md)**
>
> **Tauri/SyncingBridge setup & downloads -> [doc/setup.md#tauri-desktop-app-syncingbridge-optional](./doc/setup.md#tauri-desktop-app-syncingbridge-optional) | [GitHub Releases](https://github.com/luismichio/syncingboard/releases/latest)**
>
> **Architecture reference -> [doc/architecture.md](./doc/architecture.md)**

---

## License
This project is open-source and licensed under the **GNU Affero General Public License v3 (AGPL-3.0)**. See the [LICENSE](./LICENSE) file for more details.
