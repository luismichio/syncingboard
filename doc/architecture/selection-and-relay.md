---
title: Selection Detection & Cloud Relay Architecture
description: Real-time Ably WebSocket selection stream, zero-Redis selection transport, companionRelayClient, and 16-character secure pairing keys.
---

# Selection Detection & Cloud Relay Architecture

> **Status:** stable — Figma companion relay and Penpot companion relay both implemented via Ably WebSockets.

---

## Terminology & Relay Principles

The term **"Relay"** (and **"Relay-First"**) refers to the cloud-based event transport connecting Figma/Penpot companion plugins to the Miro sidebar without requiring local desktop daemons (Tauri) or server polling.

The Relay Architecture combines two complementary cloud infrastructure components:
* **Ably WebSockets (Direct Stream):** Handles real-time selection detection (`select` events), instant command triggers, and light metadata payloads (`{ fileKey, nodeId, name }`). Consumes **0 Upstash Redis commands**.
* **Upstash Redis (Ephemeral Single-Read Store):** Used exclusively for heavy binary image renders (Penpot base64 exports) that exceed WebSocket payload limits. Renders are stored with a 180-second TTL (`SETEX`) and deleted immediately after a single `GET` fetch (3 Redis commands per export: 1 SET, 1 GET, 1 DEL).

| Platform | Selection Transport | Heavy Image Transport | Status |
| :--- | :--- | :--- | :--- |
| **Figma** | Ably WebSockets (0 Redis) | Figma REST API v1 (Direct Serverless) | Stable — relay-first |
| **Penpot** | Ably WebSockets (0 Redis) | Hybrid Relay (Upstash Redis 180s TTL + Ably notification) | Stable — relay-first |
| **Adobe** | (Planned) UXP plugin -> Tauri local socket | Local HTTP / Socket | Tauri capability extender |

---

## Client Implementation & Companion Plugins

* **Unified Companion Relay Client (`companionRelayClient.ts`):** Both Figma and Penpot companion plugins communicate with the Miro sidebar via a unified `companionRelayClient.ts` module.
* **WebSocket Pre-Subscription & Early Buffer:** To prevent race conditions between HTTP request triggers and WebSocket response events, `companionRelayClient.ts` subscribes to Ably WebSocket events *before* firing the HTTP request and buffers any incoming `'result'` messages in an `earlyResults` Map.
* **Ably Token & Capabilities:** Ably tokens issued by `/api/ably/token` grant `['publish', 'subscribe', 'presence']` capabilities on pairing channels (`penpot:${pairingId}`), enabling zero-polling bidirectional streaming.
* **Figma Companion (`public/figma-companion-ui.html`):** Connects via WebSocket (Ably), subscribes to the pairing channel (`penpot:${pairingId}`) for `select` commands, retrieves selected frame metadata via `figma.root.getPluginData`, and publishes selection details directly over Ably to Miro with zero server polling and zero Redis commands.
* **Penpot Companion (`public/penpot-companion-ui.html`):** Connects via WebSocket (Ably), subscribes to the pairing channel for `select` or `export` commands, executes them using Penpot's native plugin API, and returns selection results directly over Ably or uploads heavy image buffers to Vercel/Redis with a `'result-ready'` Ably event.

### FigJam App (M3 Destination Pull)

The FigJam app is a destination, not a source: "Detect Selection in Figma" pulls the **active Figma design-file selection** over the `figma:<pairing>` channel (`callRelay` → `select`), and the Figma design companion streams every `selectionchange` live so the app's Import card fills as the designer clicks around the file. The app subscribes as a **subscribe-only** client — it never registers in the source presence set, so server-side companion detection is unaffected. `subscribeRelayLive()` keeps the Ably connection open while subscribed and releases it on unmount.

---

## Cryptographically Secure Pairing IDs & UI Masking

* **Cryptographically Secure Keys (`src/lib/sync/pairingId.ts`):** Pairing IDs are 16-character unguessable alphanumeric keys (`sb_` + 16 random chars) generated using `window.crypto.getRandomValues()`.
* **Password-Style UI Masking:** In the Miro plugin Settings tab, pairing IDs are password-masked (`●●●●●●●●`) by default to prevent shoulder-surfing during screen recordings or streams.
* **Instant Rotation (`rotatePairingId()`):** Provides a one-click key rotation button in the Settings panel that generates a fresh pairing ID and updates stored client state instantly.

---

## Hybrid Dual-Transport (Local Tauri vs. Cloud Ably)

SyncingBoard routes traffic per platform so desktop and web tools coexist without compromise:

* **Figma Desktop ↔ Miro Desktop (`SyncingBridge` Local / Hybrid Control):** When the optional Tauri desktop app is running, Figma Companion connects directly to `ws://localhost:4401/ws` (using `"http://localhost:4401"` in `devAllowedDomains`).
  - **Self-Hosted Local (`yarn local:tauri`):** Miro connects via Tier 1 same-origin `/api/bridge/*` and SSE (`GET /api/bridge/stream`) with **0 Ably** and **0 Upstash** usage.
  - **Hosted `syncingboard.com` (Vercel):** Because Miro's cross-origin iframe blocks direct loopback under Chromium LNA, Miro automatically falls through to Tier 3 (`ably-bridge`) — sending tiny JSON control commands (`health`, `select`, `sync-image`, `batch-sync-images`, `batch-create-images`) over the `figma:${pairingId}` Ably channel. SyncingBridge's outbound Ably WebSocket runs **natively in Rust (`tokio-tungstenite`)** (immune to macOS WKWebView throttling, persisted in `cloud-settings.json`, and idle-zero when Figma Companion is closed), while Figma `node.exportAsync()`, FNV-1a byte-hash unchanged-frame skipping, and direct **50 MB** Rust Miro `POST`/`PATCH` uploads execute 100% locally (**0 Figma REST, 0 Vercel, 0 Ably image bytes**).
* **Penpot Web & Non-Tauri Browsers (Ably Cloud Relay):** Modern Chromium browsers enforce **Local Network Access (LNA)** inside cross-origin plugin iframes without `allow="loopback-network"`, blocking both `fetch()` and `WebSocket` to loopback regardless of CORS/PNA headers (see [Appendix A](./archive/chromium-loopback.md)). Penpot Web and non-Tauri users automatically stay on **Ably Cloud Relay**, even while Figma Desktop runs locally via `SyncingBridge` in the same session.
