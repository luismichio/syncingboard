---
title: SyncingBoard Architecture & System Design
description: Master system architecture overview detailing SyncingBoard's 3-layer adapter principles, quick status matrix, and sub-module directory.
updated: 2026-08-10

# Status Index
# Status Legend: stable = implemented | draft = research | design = planned | historical = context only, no longer actionable

sections:
  - title: Core Overview
    status:
      System Architecture: stable
      Adapter Principles: stable
  - title: Architecture Modules
    status:
      Source Adapters: stable
      Target Adapters & Metadata: stable
      Selection Detection & Relay: stable
      Security & Rate Limits: stable
      Testing & Quality Assurance: stable
      Infrastructure & Costs: stable
      MCP Transport Roadmap: design (planned)
  - title: Historical Archives
    status:
      Chromium Loopback Security: historical
      Architecture Evolution Log: historical
---

# SyncingBoard Architecture & System Design

SyncingBoard is a stateless design-to-canvas sync engine designed to fetch, render, and update screenshots in-place on whiteboards. It supports **Figma** and **Penpot** as design sources, **Miro** as the primary canvas target, a shipped **FigJam app** target (M1), and further platforms under research.

### Why Stateless?

SyncingBoard is deliberately built as a stateless proxy engine for key technical, security, and operational reasons:

* **Privacy-First Security Model:** We never store raw Figma or Miro access tokens, credentials, or design screens on our servers. Rate limiting identifies callers using anonymous, one-way SHA-256 token fingerprints (`tok:sha256(token)`) from which original access tokens can never be recovered. Your intellectual property remains strictly within your design tools.
* **Third-Party Cookie Resilience:** Miro plugins operate inside sandboxed browser iframes where modern browsers block third-party cookies. Storing tokens client-side within the active Miro session avoids iframe cookie restrictions entirely.
* **Enterprise Compliance Exemption:** Storing zero personal data or design files bypasses GDPR Data Subject Access Requests (DSARs), right-to-be-forgotten pipelines, and complex Data Processing Agreements (DPAs) for enterprise security reviews.
* **Zero Infrastructure Overhead:** Operating database-free allows self-hosters and design teams to deploy SyncingBoard in minutes on serverless hosts (like Vercel) with zero database management or storage costs.
* **Self-Healing Serverless Scale:** Serverless functions scale instantly from 0 to 10,000 requests/minute and back to 0 without database schema migrations, connection pool limits, or cold-start latency.
* **Seamless Board Collaboration:** Frame pairing metadata is stored directly inside Miro widget properties (`title`). This enables any teammate on the board to sync design updates without requiring complex multi-user database permissions.

### Architectural Trade-Offs

While statelessness delivers maximum privacy and zero infrastructure overhead, it involves deliberate technical trade-offs:

* **Hybrid OAuth Token Storage:** Figma and GitHub OAuth tokens live in browser `localStorage` (stateless). When Upstash Redis is configured, Miro's rotating 60-day `refresh_token` is stored **AES-256-GCM encrypted** server-side keyed by `(teamId, userId)` — authenticated via Miro Web SDK's signed `miro.board.getIdToken()` JWT with distributed refresh locking — so users stay signed in across devices (Mac/Windows), browsers, and boards without invalidating each other on rotation. Self-hosted setups without Redis automatically fall back to client-side storage.
* **Payload Constraints:** Without server-side cloud storage (S3), cloud-mode image transfers travel via serverless HTTP response bodies and are subject to host payload limits (4.5MB on Vercel). Running the optional **SyncingBridge (Local)** desktop app bypasses Vercel completely with a **50MB** direct Rust → Miro `PATCH` pipeline and local Figma `exportAsync()`.
* **No Historical Sync Activity:** SyncingBoard retains no historical user activity logs, past sync dashboards, or permanent audit histories.

---

## Quick Status & Module Directory

| Module | Status | Availability | What it covers |
|---|---|---|---|
| **[1. Source Adapters](./architecture/sources.md)** | stable / draft | **Figma & Penpot (LIVE)**; Lovable, Stitch, UXPin, Framer, Adobe UXP *(Planned)* | Cloud REST, local Figma `exportAsync()`, & Penpot event-driven WASM relay; future source specs. |
| **[2. Target Adapters & Metadata](./architecture/targets.md)** | stable / design | **Miro & FigJam (LIVE)**; Mural, MS Whiteboard *(Planned)* | Miro SDK v2, REST PATCH (cloud & local Rust), FigJam mirror, stateless metadata signatures (`[FigmaSync|...]`, `[PenpotSync|...]`), `preserveSize`, `replaceSelectedWidget`. |
| **[3. Selection Detection & Relay](./architecture/selection-and-relay.md)** | stable | **LIVE** | Hybrid dual-transport: local Tauri WebSocket/SSE (`SyncingBridge`) for Figma Desktop + Ably Cloud Relay for Penpot Web & non-Tauri users, live auto-detect, configurable global shortcuts, secure pairing IDs. |
| **[4. Security & Rate Limits](./architecture/security-and-limits.md)** | stable | **LIVE** | Sliding window rate limiting (`@upstash/ratelimit`), hybrid batch limits (3 Cloud / 50 Local Figma + 3 Penpot), token hashing (`tok:sha256(token)`), Redis `SETEX` 300s OAuth store, loopback origin allowlist & port validation. |
| **[5. Testing & Quality Assurance](./architecture/testing.md)** | stable | **LIVE** | 198 automated Vitest tests across 29 files, Rust unit tests, zero-network mocking strategy, and CI pipeline setup. |
| **[6. Data Transport & Infrastructure Costs](./architecture/infrastructure-and-costs.md)** | stable | **LIVE** | Vercel 4.5MB limits, 50MB local SyncingBridge bypass, byte travel, self-host cost matrix, zero cloud rendering costs. |
| **[7. MCP Transport Roadmap](./architecture/mcp-roadmap.md)** | design | **PLANNED** | Speculative MCP client & server specifications for AI agents. |
| **[8. Historical Archives](./architecture/archive/chromium-loopback.md)** | historical | Archived | [Chromium Loopback & Sandboxing](./architecture/archive/chromium-loopback.md) and [Architecture Evolution Log](./architecture/archive/architecture-evolution.md). |

---

## Architectural Principle: Adapter Layers

SyncingBoard is organized into three adapter layers, each interchangeable:

```mermaid
graph TD
  agents["AI Agents / Automation<br/>(Claude Desktop, Cursor, pi, scripts)"]
  subgraph engine["SyncingBoard Core Engine"]
    direction LR
    sa["Source Adapters<br/>(Figma / Penpot / GitHub Docs)"]
    ta["Target Adapters<br/>(Miro / Mural / etc.)"]
    mcp["MCP Client (Planned)"]
    lovable["Lovable<br/>MCP HTTP"]
    stitch["Stitch<br/>MCP stdio"]
    sa --> ta
    sa -.->|MCP Client| mcp
    mcp --> lovable
    mcp --> stitch
  end
  ta --> miro["Miro"]
ta --> figjam["FigJam App<br/>(M1 - Shipped)"]
  ta --> mural["Mural"]
  ta --> wb["WB"]
  agents -->|"MCP Server (Planned)"| engine
```

Each adapter implements a uniform interface. Adding a new source means writing a new source adapter; adding a new target means writing a new target adapter. The transport and security layers are shared across all components.
