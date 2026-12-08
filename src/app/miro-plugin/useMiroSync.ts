import { useEffect, useRef, useState } from 'react';
import { SyncedImage } from './useMiroSelection';
import {
  callPenpotMcpTool,
  broadcastSyncActivity,
  exportFigmaNodeLocally,
  sendAblyBridgeCommand,
} from '@/lib/sync/companionRelayClient';
import { getActiveBridgeTransport, updateMiroImageViaTauri } from '@/lib/sync/tauriBridgeClient';
import { evaluateBatchLimits } from '@/lib/sync/batchLimits';
import {
  compileToMiroHtml,
  hashMiroRenderedContent,
  MIRO_HTML_COMPILER_VERSION,
} from '@/lib/sync/markdownCompiler';
import type { GitHubDocPayload } from './useGitHubDocsImporter';
import { getValidToken } from '@/lib/tokens';
import { trackEvent } from '@/lib/analytics';
import { decodeHtmlEntities } from '@/lib/decodeHtmlEntities';
import { formatDuration, formatCooldownTime } from '@/lib/formatDuration';
import { MiroAdapter } from './MiroAdapter';

/**
 * Handles board sync with support for both Figma and Penpot:
 * - Default: update only the exact selected widget(s)
 * - syncAllCopies: scan the entire board and update every copy sharing the same keys
 *
 * Syncing strategy:
 * - Figma: batch rendered via the /api/figma/render-batch cloud endpoint.
 * - Penpot: fetched via the Ably relay (companion plugin executes the export).
 */
export function useMiroSync(
  figmaToken: string | null,
  miroToken: string | null,
  selectedItems: SyncedImage[],
  isSyncing: boolean,
  setIsSyncing: (val: boolean) => void,
  setSyncStatus: (val: string, type?: 'success' | 'error' | 'progress' | 'info') => void,
  propagate: boolean = false,
  preserveSize: boolean = false
) {
  const [syncAllCopies, setSyncAllCopies] = useState<boolean>(false);
const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
const [currentTime, setCurrentTime] = useState<number>(() => Date.now());
const cooldownSeconds = cooldownUntil === null
? 0
: Math.max(0, Math.ceil((cooldownUntil - currentTime) / 1000));

const setSyncStatusRef = useRef(setSyncStatus);
useEffect(() => { setSyncStatusRef.current = setSyncStatus; });

useEffect(() => {
if (cooldownUntil === null) return;
const interval = setInterval(() => {
const now = Date.now();
setCurrentTime(now);
if (now >= cooldownUntil) {
setCooldownUntil(null);
setSyncStatusRef.current('Community cooldown complete. You can sync again.', 'info');
}
}, 1000);
return () => clearInterval(interval);
}, [cooldownUntil]);

const applyCommunityRateLimit = (
response: Response,
data: { error?: string; reset?: number; retryAfter?: number | null }
): string | null => {
if (response.status !== 429 || data.error !== 'rate_limit_exceeded') return null;
const headerRetryAfter = Number(response.headers.get('Retry-After'));
const retryAfter = Number.isFinite(headerRetryAfter) && headerRetryAfter > 0
? headerRetryAfter
: (typeof data.retryAfter === 'number' && data.retryAfter > 0 ? data.retryAfter : null);
const resetAt = typeof data.reset === 'number' && Number.isFinite(data.reset)
? data.reset
: Date.now() + (retryAfter ?? 60) * 1000;
setCurrentTime(Date.now());
setCooldownUntil(resetAt);
const seconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
const timeFormatted = formatCooldownTime(seconds, resetAt);
return `SyncingBoard Community limit reached. Retry in ${timeFormatted}.`;
};

const syncSelectedScreens = async () => {
if (cooldownSeconds > 0) {
const timeFormatted = formatDuration(cooldownSeconds);
setSyncStatus(`Community cooldown active. Retry in ${timeFormatted}.`, 'info');
return;
}
    if (isSyncing) return;
    if (selectedItems.length === 0) return;
    if (typeof window === 'undefined') return;
    const miro = window.miro;
    if (!miro) return;
    const adapter = new MiroAdapter(miro.board);

    // Always check getValidToken() first so expired React state triggers silent refresh
    const freshMiroToken = (await getValidToken('miro')) || miroToken;
    const freshFigmaToken = (await getValidToken('figma')) || figmaToken;
    if (!freshMiroToken) {
      setIsSyncing(false);
      setSyncStatus('Miro token unavailable. Please reconnect Miro.');
      return;
    }

    trackEvent('sync_start', `items:${selectedItems.length}`);
    setIsSyncing(true);
    const pairingId = typeof window !== 'undefined' ? localStorage.getItem('syncingboard_pairing_id') || '' : '';
    void broadcastSyncActivity(pairingId, `Sync started: updating ${selectedItems.length} screen(s) on Miro board...`);
    try {
      setSyncStatus('Preparing items for sync...', 'progress');
      let boardId: string;
      try {
        const boardInfo = await miro.board.getInfo();
        boardId = boardInfo.id;
      } catch (err: unknown) {
        const isConnErr = err instanceof Error && (err.name === 'SdkConnectionError' || err.message.includes('not connected'));
        if (isConnErr) {
          setIsSyncing(false);
          setSyncStatus('Miro SDK is not connected. Open this plugin inside a Miro board iframe panel.', 'error');
          return;
        }
        throw err;
      }

      type SyncTarget = { 
        id: string; 
        fileKey: string; 
        nodeId: string; 
        nodeName: string; 
        width?: number;
        format?: 'png' | 'svg';
        scale?: number;
        platform?: 'figma' | 'penpot' | 'github';
      };



      let itemsToSync: SyncTarget[] = [];

      if (syncAllCopies) {
        const allItems = await miro.board.get();
        // Sweep copies ONCE per unique frame key. Selecting two copies of the
        // same frame must not re-enumerate (and re-update) the whole copy set
        // per selection — that multiplied updates by the selection size (e.g.
        // 2 selected x 9 copies = 18 update calls instead of 9) and blew past
        // the 10/min Miro image-update window.
        const sweptKeys = new Set<string>();
        for (const selected of selectedItems) {
          if (selected.platform === 'github') {
            itemsToSync.push({
              id: selected.id,
              fileKey: selected.fileKey,
              nodeId: selected.nodeId,
              nodeName: selected.nodeName,
              platform: 'github',
            });
            continue;
          }
          const sweepKey = `${selected.platform || 'figma'}|${selected.fileKey}|${selected.nodeId}`;
          if (sweptKeys.has(sweepKey)) continue;
          sweptKeys.add(sweepKey);

          const matches = allItems.filter(item => {
            if (item.type === 'image' && item.title) {
              const tag = selected.platform === 'penpot' ? 'PenpotSync' : 'FigmaSync';
              const regex = new RegExp(`\\[${tag}\\|([^|]+)\\|([^\\]]+)\\]`);
              const match = item.title.match(regex);
              return match && match[1] === selected.fileKey && match[2] === selected.nodeId;
            }
            return false;
          });

          for (const match of matches) {
            let format: 'png' | 'svg' = selected.format || (selected.platform === 'penpot' ? 'svg' : 'png');
            let scale = selected.scale || 1;
            let platform: 'figma' | 'penpot' | 'github' = selected.platform || 'figma';

            let storedWidth: number | undefined;
            try {
              const metadata = (await match.getMetadata()) as Record<string, unknown> | undefined;
              const syncData = metadata?.syncingboard as { 
                format?: 'png' | 'svg'; 
                scale?: number;
                platform?: 'figma' | 'penpot' | 'github';
                width?: number;
                height?: number;
              } | undefined;
              if (syncData) {
                format = syncData.format || (syncData.platform === 'penpot' ? 'svg' : 'png');
                scale = syncData.scale || 1;
                platform = syncData.platform || 'figma';
                if (typeof syncData.width === 'number' && syncData.width > 0) storedWidth = syncData.width;
              }
            } catch (err) {
              console.error("Failed to read copy metadata:", match.id, err);
            }

            // When propagate is enabled, override each copy's format/scale with the selected item's values
            const effectiveFormat = propagate ? (selected.format || (selected.platform === 'penpot' ? 'svg' : 'png')) : format;
            const effectiveScale = propagate ? (selected.scale || 1) : scale;

            // Calculate new display width.
            // For Penpot items with stored natural width: displayWidth = naturalWidth * effectiveScale.
            // This makes the widget visually scale with export resolution.
            // For Figma or items without stored width: scale proportionally from current widget width.
            // If match.width is 0 (common for SVG widgets in Miro), skip geometry and let Miro auto-size.
            let effectiveWidth: number | undefined;
            if (storedWidth && storedWidth > 0 && effectiveScale > 0) {
              effectiveWidth = Math.round(storedWidth * effectiveScale);
            } else if (propagate && effectiveScale !== scale && match.width && match.width > 0) {
              effectiveWidth = Math.round(match.width / scale * effectiveScale);
            } else if (match.width && match.width > 0) {
              effectiveWidth = match.width;
            }
            // If effectiveWidth is 0 or undefined, don't send geometry — let Miro auto-size.

            itemsToSync.push({
              id: match.id,
              fileKey: selected.fileKey,
              nodeId: selected.nodeId,
              nodeName: selected.nodeName,
              width: effectiveWidth,
              format: effectiveFormat,
              scale: effectiveScale,
              platform,
            });
          }
        }
      } else {
        itemsToSync = selectedItems.map(s => ({
          id: s.id,
          fileKey: s.fileKey,
          nodeId: s.nodeId,
          nodeName: s.nodeName,
          width: s.width,
          format: s.format,
          scale: s.scale,
          platform: s.platform || 'figma',
        }));
      }

      if (itemsToSync.length === 0) {
        setSyncStatus('No items to sync.');
        setIsSyncing(false);
        return;
      }

      // Enforce hybrid batch limits (Cloud: 3 total; Local Tauri: 50 Figma + 3 Penpot).
      // Copies at different scales of the same image are NOT counted separately.
      const isTauriMode =
        typeof window !== 'undefined' && localStorage.getItem('syncingboard_use_tauri') === 'true';
      const uniqueGroupMap = new Map<string, { platform: 'figma' | 'penpot' | 'github' }>();
      for (const item of itemsToSync) {
        const key = `${item.fileKey}|${item.nodeId}`;
        if (!uniqueGroupMap.has(key)) {
          uniqueGroupMap.set(key, { platform: item.platform || 'figma' });
        }
      }
      const batchCheck = evaluateBatchLimits([...uniqueGroupMap.values()], isTauriMode);
      if (batchCheck.blocked) {
        throw new Error(batchCheck.reason || 'Batch limit exceeded. Deselect some items to continue.');
      }
      if (itemsToSync.length > 3) {
        setSyncStatus(`Syncing ${itemsToSync.length} widget(s) across ${uniqueGroupMap.size} item(s)`);
      }

      // renderCache: "fileKey|nodeId|format" -> base64 data URL
      // Format is included in the key to prevent race conditions when copies have different formats
      const renderCache = new Map<string, string>();
      const nameCache = new Map<string, string>();
      const ablyBridgeSyncedIds = new Set<string>();

      // Partition into Figma, Penpot, and GitHub Docs targets
      const githubTargets = itemsToSync.filter(t => t.platform === 'github');
      const imageTargets = itemsToSync.filter(t => t.platform !== 'github');
      const figmaTargets = imageTargets.filter(t => t.platform !== 'penpot');
      const penpotTargets = imageTargets.filter(t => t.platform === 'penpot');

      // --- Figma Rendering (Local Companion exportAsync() first when Tauri is active, cloud fallback) ---
      if (figmaTargets.length > 0) {
        // Group unique nodes by fileKey, format, and scale
        const groups = new Map<string, Set<string>>();
        for (const item of figmaTargets) {
          const format = item.format || 'png';
          const scale = item.scale || 1;
          const groupKey = `${item.fileKey}|${format}|${scale}`;
          if (!groups.has(groupKey)) {
            groups.set(groupKey, new Set());
          }
          groups.get(groupKey)!.add(item.nodeId);
        }

        // Fast path: when Tauri is active, export open-file Figma frames locally via node.exportAsync()
        const cloudFallbackGroups = new Map<string, string[]>();
        const isAblyBridge = isTauriMode && getActiveBridgeTransport() === 'ably-bridge';

        if (isAblyBridge && pairingId) {
          // Hosted Ably Control Channel path: SyncingBridge exports from Figma locally AND
          // PATCHes Miro directly from Rust (50 MB limit, 0 Figma REST, 0 Vercel, 0 Ably image bytes).
          const fallbackNodeIdsByGroup = new Map<string, Set<string>>();

          if (figmaTargets.length > 1) {
            setSyncStatus(`Syncing ${figmaTargets.length} frames via SyncingBridge...`);
            try {
              const batchTimeoutMs = Math.min(25_000 + figmaTargets.length * 10_000, 180_000);
              const bridgeRes = await sendAblyBridgeCommand<{
                ok?: boolean;
                error?: string;
                data?: {
                  results?: Array<{
                    ok?: boolean;
                    itemId?: string;
                    nodeId?: string;
                    fileKey?: string;
                    name?: string;
                    skipped?: boolean;
                    fallbackToCloud?: boolean;
                    error?: string;
                  }>;
                };
              }>(
                pairingId,
                {
                  type: 'batch-sync-images',
                  boardId,
                  miroToken: freshMiroToken,
                  preserveSize,
                  items: figmaTargets.map((item) => ({
                    fileKey: item.fileKey,
                    nodeId: item.nodeId,
                    nodeName: item.nodeName,
                    itemId: item.id,
                    format: (item.format || 'png') as 'png' | 'svg',
                    scale: item.scale || 2,
                    width: item.width,
                  })),
                },
                batchTimeoutMs
              );

              const results = bridgeRes.data?.results;
              if (!bridgeRes.ok || !Array.isArray(results)) {
                throw new Error(
                  bridgeRes.error ||
                    'SyncingBridge batch sync failed. Check SyncingBridge log or toggle Bridge off to use Cloud.'
                );
              }

              let firstHardError: string | null = null;
              for (let i = 0; i < figmaTargets.length; i++) {
                const item = figmaTargets[i];
                const fmt = (item.format || 'png') as 'png' | 'svg';
                const scale = item.scale || 2;
                const groupKey = `${item.fileKey}|${fmt}|${scale}`;
                const res = results[i];

                if (res?.ok) {
                  ablyBridgeSyncedIds.add(item.id);
                  if (res.name) {
                    nameCache.set(`${item.fileKey}|${item.nodeId}`, res.name);
                  }
                  continue;
                }
                if (res?.fallbackToCloud) {
                  if (!fallbackNodeIdsByGroup.has(groupKey)) {
                    fallbackNodeIdsByGroup.set(groupKey, new Set());
                  }
                  fallbackNodeIdsByGroup.get(groupKey)!.add(item.nodeId);
                  continue;
                }
                if (!firstHardError) {
                  firstHardError =
                    res?.error ||
                    `SyncingBridge sync failed on "${item.nodeName}". Check SyncingBridge log or toggle Bridge off to use Cloud.`;
                }
              }

              if (firstHardError) {
                throw new Error(firstHardError);
              }
            } catch (bridgeErr: unknown) {
              // Do NOT silently fall back to Cloud on Bridge timeout/disconnect (prevents unexpected Community quota burn)
              const msg = bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr);
              throw new Error(
                msg.includes('SyncingBridge')
                  ? msg
                  : `SyncingBridge did not respond (${msg}). Check SyncingBridge connection or toggle Bridge off to use Cloud.`
              );
            }
          } else {
            for (const item of figmaTargets) {
              const fmt = (item.format || 'png') as 'png' | 'svg';
              const scale = item.scale || 2;
              const groupKey = `${item.fileKey}|${fmt}|${scale}`;
              setSyncStatus(`Syncing "${item.nodeName}" via SyncingBridge...`);
              try {
                const bridgeRes = await sendAblyBridgeCommand<{
                  ok?: boolean;
                  fallbackToCloud?: boolean;
                  error?: string;
                  data?: { name?: string; itemId?: string };
                }>(
                  pairingId,
                  {
                    type: 'sync-image',
                    fileKey: item.fileKey,
                    nodeId: item.nodeId,
                    nodeName: item.nodeName,
                    boardId,
                    itemId: item.id,
                    miroToken: freshMiroToken,
                    format: fmt,
                    scale,
                    width: item.width,
                    preserveSize,
                  },
                  30_000
                );
                if (bridgeRes.ok) {
                  ablyBridgeSyncedIds.add(item.id);
                  if (bridgeRes.data?.name) {
                    nameCache.set(`${item.fileKey}|${item.nodeId}`, bridgeRes.data.name);
                  }
                  continue;
                }
                if (!bridgeRes.fallbackToCloud) {
                  throw new Error(
                    bridgeRes.error ||
                      'SyncingBridge sync failed. Check SyncingBridge log or toggle Bridge off to use Cloud.'
                  );
                }
                setSyncStatus(`"${item.nodeName}" not in open Figma file — syncing via Cloud...`);
              } catch (bridgeErr: unknown) {
                // Do NOT silently fall back to Cloud on Bridge timeout/disconnect (prevents unexpected Community quota burn)
                const msg = bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr);
                throw new Error(
                  msg.includes('SyncingBridge')
                    ? msg
                    : `SyncingBridge did not respond (${msg}). Check SyncingBridge connection or toggle Bridge off to use Cloud.`
                );
              }
              if (!fallbackNodeIdsByGroup.has(groupKey)) {
                fallbackNodeIdsByGroup.set(groupKey, new Set());
              }
              fallbackNodeIdsByGroup.get(groupKey)!.add(item.nodeId);
            }
          }
          for (const [gk, idSet] of fallbackNodeIdsByGroup) {
            cloudFallbackGroups.set(gk, [...idSet]);
          }
        } else if (isTauriMode && pairingId) {
          for (const [groupKey, nodeIdSet] of groups) {
            const [fileKey, format, scaleStr] = groupKey.split('|');
            const scale = Number(scaleStr);
            const fallbackIds: string[] = [];

            for (const nodeId of nodeIdSet) {
              setSyncStatus(`Exporting Figma frame locally (${nodeId})...`);
              const localExport = await exportFigmaNodeLocally(pairingId, {
                fileKey,
                nodeId,
                format: format === 'svg' ? 'svg' : 'png',
                scale,
              });
              if (localExport?.dataUrl) {
                renderCache.set(`${fileKey}|${nodeId}|${format}|${scale}`, localExport.dataUrl);
                if (localExport.name) {
                  nameCache.set(`${fileKey}|${nodeId}`, localExport.name);
                }
              } else {
                fallbackIds.push(nodeId);
              }
            }

            if (fallbackIds.length > 0) {
              cloudFallbackGroups.set(groupKey, fallbackIds);
            }
          }
        } else {
          for (const [groupKey, nodeIdSet] of groups) {
            cloudFallbackGroups.set(groupKey, [...nodeIdSet]);
          }
        }

        // Cloud fallback for closed Figma files or non-Tauri sessions
        if (cloudFallbackGroups.size > 0) {
          if (!figmaToken) {
            throw new Error('Figma token missing. Please connect Figma to sync frames from closed files.');
          }

          const totalGroups = cloudFallbackGroups.size;
          let groupIndex = 0;

          for (const [groupKey, nodeIds] of cloudFallbackGroups) {
            groupIndex++;
            const [fileKey, format, scaleStr] = groupKey.split('|');
            const scale = Number(scaleStr);

            setSyncStatus(`Fetching Figma group ${groupIndex}/${totalGroups}: ${nodeIds.length} frame(s)...`);

            const batchRes = await fetch('/api/figma/render-batch', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${freshFigmaToken}`,
              },
              body: JSON.stringify({ fileKey, nodeIds, format, scale }),
            });

          if (!batchRes.ok) {
            const errData = await batchRes.json().catch(() => ({})) as {
error?: string;
reset?: number;
retryAfter?: number | null;
planTier?: string | null;
              limitType?: string | null;
            };

const communityMessage = applyCommunityRateLimit(batchRes, errData);
if (communityMessage) {
throw new Error(communityMessage);
}
            if (batchRes.status === 429) {
              const parts: string[] = ['Rate limited by Figma.'];
              if (errData.planTier) parts.push(`Plan: ${errData.planTier}.`);
              if (errData.limitType) parts.push(`Seat tier: ${errData.limitType}.`);
              if (errData.retryAfter) parts.push(`Retry in ${formatDuration(errData.retryAfter)}.`);
              throw new Error(parts.join(' '));
            }
            throw new Error(errData.error || 'Figma batch render failed');
          }

          const { images } = await batchRes.json() as { images: Record<string, string | null> };
          for (const nodeId of nodeIds) {
            const dataUrl = images[nodeId];
            if (dataUrl) {
              renderCache.set(`${fileKey}|${nodeId}|${format}|${scale}`, dataUrl);
            }
          }
          }
        }
      }

      // --- Penpot Batch Rendering (sequential, grouped by page via companion) ---
      if (penpotTargets.length > 0) {
        setSyncStatus(`Requesting ${penpotTargets.length} frame(s) from Penpot Companion relay...`);

        // Sequential per-item — the companion plugin handles page navigation
        // (openPage) within each export so the WASM cache is hot.
        for (const target of penpotTargets) {
          const format = target.format || 'svg';
          try {
            setSyncStatus(`Exporting Penpot frame: ${target.nodeName}...`);
            const mcpResponse = await callPenpotMcpTool('export_shape', {
              shapeId: target.nodeId,
              format: format,
              scale: target.scale || 2,
            });

            if (mcpResponse.content && mcpResponse.content.length > 0) {
              const content = mcpResponse.content[0];
              const cacheKey = `${target.fileKey}|${target.nodeId}`;
              // Update name from export response if present
              // Only use the export name if it's meaningful — reject
              // placeholders that would overwrite the widget's real name.
              if (content.name && typeof content.name === 'string' &&
                  content.name !== 'Selected Frame') {
                nameCache.set(cacheKey, decodeHtmlEntities(content.name));
              }
              // Include format in render cache key to prevent race conditions
              // when copies have different formats
              const renderKey = `${target.fileKey}|${target.nodeId}|${format}|${target.scale || 2}`;
              if (format === 'svg' && content.text) {
                const base64 = btoa(unescape(encodeURIComponent(content.text)));
                const dataUrl = `data:image/svg+xml;base64,${base64}`;
                renderCache.set(renderKey, dataUrl);
              } else if (format === 'png' && content.data) {
                const dataUrl = `data:image/png;base64,${content.data}`;
                renderCache.set(renderKey, dataUrl);
              }
            } else {
              throw new Error('Penpot relay returned an empty payload.');
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`Penpot export failed for node ${target.nodeId}:`, err);
            throw new Error(`Penpot sync failed for '${target.nodeName}': ${msg}. Make sure Penpot is open and the Companion Plugin is connected with the same Pairing ID.`);
          }
        }
      }

      // --- STEP 2: Update each board widget using the cached data URLs ---
      let updatedCount = 0;
      const missingNodes: string[] = [];

      // --- GitHub Docs Text Sync (In-Place via Miro Web SDK v2, 0 REST PATCH calls) ---
      if (githubTargets.length > 0) {
        const oauthGhToken = await getValidToken('github');
        const manualGhPat =
          typeof window !== 'undefined' ? window.localStorage.getItem('syncingboard_github_pat') || '' : '';
        const githubPat = oauthGhToken?.trim() || manualGhPat.trim();
        const docCache = new Map<string, GitHubDocPayload | 'not_modified'>();

        for (const target of githubTargets) {
          setSyncStatus(`Syncing GitHub doc: ${target.nodeName}...`);
          const widget = (await miro.board.getById(target.id)) as unknown as {
            id: string;
            content?: string;
            getMetadata?(ns?: string): Promise<unknown>;
            setMetadata?(ns: string, val: unknown): Promise<void>;
            sync?(): Promise<void>;
          } | null;
          if (!widget) continue;

          const meta = (await widget.getMetadata?.('syncingboard')) as Record<string, unknown> | undefined;
          const etag = typeof meta?.etag === 'string' ? meta.etag : null;
          const prevHash = typeof meta?.contentHash === 'string' ? meta.contentHash : '';
          const storedRenderedHash = typeof meta?.renderedHash === 'string' ? meta.renderedHash : '';
          const storedCompilerVersion = typeof meta?.compilerVersion === 'number' ? meta.compilerVersion : 0;
          const currentRenderedHash = hashMiroRenderedContent(widget.content || '');
          const needsLocalRevert =
            !storedRenderedHash ||
            storedRenderedHash !== currentRenderedHash ||
            storedCompilerVersion !== MIRO_HTML_COMPILER_VERSION;

          const cacheKey = needsLocalRevert ? `${target.fileKey}|force` : target.fileKey;
          let payload = docCache.get(cacheKey);
          if (!payload) {
            const headers: Record<string, string> = {};
            if (githubPat.trim()) headers.Authorization = `Bearer ${githubPat.trim()}`;
            if (etag && !needsLocalRevert) headers['If-None-Match'] = etag;
            const res = await fetch(`/api/github/markdown?url=${encodeURIComponent(target.fileKey)}`, {
              method: 'GET',
              headers,
              cache: 'no-store',
            });
            if (res.status === 304) {
              payload = 'not_modified';
            } else if (res.ok) {
              payload = (await res.json()) as GitHubDocPayload;
            } else {
              const errJson = (await res.json().catch(() => ({}))) as { error?: string };
              throw new Error(errJson.error || `GitHub fetch failed (HTTP ${res.status})`);
            }
            docCache.set(cacheKey, payload);
          }

          if (payload === 'not_modified') {
            updatedCount += 1;
            continue;
          }

          let md: string | null = null;
          let title = target.nodeName;
          let hash = payload.fullHash;
          if (target.nodeId === '*') {
            md = payload.fullMarkdown;
            title = payload.path;
          } else if (
            payload.lineRange &&
            target.nodeId === `L${payload.lineRange.start}-L${payload.lineRange.end}` &&
            payload.lineRangeMarkdown !== null
          ) {
            md = payload.lineRangeMarkdown;
            title = `${payload.path}#${target.nodeId}`;
            hash = payload.lineRangeHash || payload.fullHash;
          } else {
            const sec = payload.sections.find((s) => s.id === target.nodeId);
            if (sec) {
              md = sec.markdown;
              title = sec.title;
              hash = sec.contentHash;
            }
          }

          if (md === null) {
            const label = `"${target.nodeName}" (#${target.nodeId})`;
            if (!missingNodes.includes(label)) missingNodes.push(label);
            continue;
          }

          if (hash !== prevHash || needsLocalRevert) {
            const compiledHtml = compileToMiroHtml(md);
            widget.content = compiledHtml;
            if (widget.sync) {
              await widget.sync();
            }
            const persistedRenderedHash = hashMiroRenderedContent(widget.content || compiledHtml);
            if (widget.setMetadata) {
              await widget.setMetadata('syncingboard', {
                ...(meta || {}),
                platform: 'github',
                url: target.fileKey,
                sectionId: target.nodeId,
                sectionTitle: title,
                contentHash: hash,
                etag: payload.etag,
                renderedHash: persistedRenderedHash,
                compilerVersion: MIRO_HTML_COMPILER_VERSION,
              });
            }
            if (widget.sync) {
              await widget.sync();
            }
          }
          updatedCount += 1;
        }
      }

      for (let i = 0; i < imageTargets.length; i++) {
        const item = imageTargets[i];
        const alreadyPatchedByAblyBridge = ablyBridgeSyncedIds.has(item.id);
        const liveName = nameCache.get(`${item.fileKey}|${item.nodeId}`) || item.nodeName;

        if (!alreadyPatchedByAblyBridge) {
          // Look up by format-aware cache key (Penpot uses format in key, Figma doesn't)
          const cacheKey = `${item.fileKey}|${item.nodeId}`;
          const cacheFormat = item.format || 'png';
          const cacheScale = item.scale || 2;
          // Try format+scale aware key, then format-only fallback, then legacy key
          let dataUrl = renderCache.get(`${cacheKey}|${cacheFormat}|${cacheScale}`);
          if (!dataUrl) dataUrl = renderCache.get(`${cacheKey}|${cacheFormat}`);
          if (!dataUrl) dataUrl = renderCache.get(cacheKey); // fallback to legacy key
          if (!dataUrl) {
            console.warn(`No render cached for ${cacheKey}, frame may be deleted or moved.`);
            const label = item.nodeName && item.nodeName !== item.nodeId ? `"${item.nodeName}" (ID: ${item.nodeId})` : `ID: ${item.nodeId}`;
            if (!missingNodes.includes(label)) {
              missingNodes.push(label);
            }
            continue;
          }

          if (updatedCount > 0) await new Promise(resolve => setTimeout(resolve, 500));
          setSyncStatus(`Updating canvas widget ${i + 1}/${itemsToSync.length}: ${liveName}`);

          const miroUpdatePayload = {
            boardId,
            itemId: item.id,
            fileKey: item.fileKey,
            nodeId: item.nodeId,
            nodeName: liveName,
            width: item.width,
            dataUrl,
            format: (item.format || (item.platform === 'penpot' ? 'svg' : 'png')) as 'png' | 'svg',
            scale: item.scale || 2,
            preserveSize,
          };

          // Fast path: when Tauri SyncingBridge is active, PATCH Miro REST API v2 directly from Rust (0 Vercel calls)
          let response: Response | null = null;
          if (isTauriMode) {
            response = await updateMiroImageViaTauri(miroUpdatePayload, freshMiroToken);
          }
          if (!response) {
            response = await fetch('/api/miro/update-image', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${freshMiroToken}`,
                ...(freshFigmaToken ? { 'X-Figma-Token': freshFigmaToken } : {}),
              },
              body: JSON.stringify({
                ...miroUpdatePayload,
                platform: item.platform || 'figma',
              }),
            });
          }

          if (!response.ok) {
            const errData = await response.json().catch(() => ({})) as {
              error?: string;
              reset?: number;
              retryAfter?: number | null;
            };
            const communityMessage = applyCommunityRateLimit(response, errData);
            if (communityMessage) {
              throw new Error(communityMessage);
            }
            throw new Error(errData.error || 'Failed to update image on Miro board');
          }
        }

        // Update widget metadata and title via the Miro SDK.
        // Title is updated via the SDK (not the REST API PATCH) to avoid
        // HTML entity encoding differences between the two Miro interfaces.
        try {
          const tag = item.platform === 'penpot' ? 'PenpotSync' : 'FigmaSync';
          const titleTag = `${decodeHtmlEntities(liveName)} [${tag}|${item.fileKey}|${item.nodeId}]`;
          await adapter.updateNode(item.id, {
            nodeName: liveName,
            fileKey: item.fileKey,
            nodeId: item.nodeId,
            format: item.format || (item.platform === 'penpot' ? 'svg' : 'png'),
            scale: item.scale || 2,
            platform: item.platform === 'penpot' ? 'penpot' : 'figma',
            title: titleTag,
          });
        } catch (metaErr) {
          console.warn('Failed to update widget metadata/title:', metaErr);
        }
        updatedCount++;
      }

      if (missingNodes.length > 0 && updatedCount === 0) {
        const noun = itemsToSync[0]?.platform === 'penpot' ? 'Penpot file' : 'Figma file';
        throw new Error(
          missingNodes.length === 1
            ? `Frame ${missingNodes[0]} was not found in the ${noun} (it may have been deleted or moved to a new page with a new ID).`
            : `${missingNodes.length} frames not found in the ${noun}: ${missingNodes.join(', ')}.`
        );
      }

      const label = syncAllCopies ? 'all copies' : 'selected widget(s)';
      if (missingNodes.length > 0) {
        const noun = itemsToSync[0]?.platform === 'penpot' ? 'Penpot' : 'Figma';
        setSyncStatus(
          `Updated ${updatedCount} of ${itemsToSync.length} ${label}. Missing in ${noun}: ${missingNodes.join(', ')}.`,
          'info'
        );
      } else {
        setSyncStatus(`✓ Updated ${updatedCount} ${label} successfully!`);
      }
      void broadcastSyncActivity(pairingId, `Sync completed: updated ${updatedCount} screen(s) on Miro board.`);

      try {
        window.dispatchEvent(new CustomEvent('syncingboard:sync-complete'));
        const syncChannel = new BroadcastChannel('figma_miro_sync');
        syncChannel.postMessage({ type: 'SYNC_COMPLETE' });
        syncChannel.close();
      } catch {}
      trackEvent('sync_complete', `${itemsToSync.length} ${label}`, itemsToSync.length);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setSyncStatus(`Sync failed: ${errMsg}`);
      trackEvent('sync_error', errMsg);
      try {
        const syncChannel = new BroadcastChannel('figma_miro_sync');
        syncChannel.postMessage({ type: 'SYNC_ERROR', error: errMsg });
        syncChannel.close();
      } catch {}
    } finally {
      setIsSyncing(false);
    }
  };

  return {
syncAllCopies,
setSyncAllCopies,
cooldownSeconds,
syncSelectedScreens,
  };
}
