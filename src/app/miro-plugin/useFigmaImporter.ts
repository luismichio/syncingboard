import { useCallback, useRef, useState } from 'react';
import { getValidToken } from '@/lib/tokens';
import { parseFigmaUrl } from '@/lib/sync/figmaUrlParser';
import { decodeHtmlEntities } from '@/lib/decodeHtmlEntities';
import { MiroAdapter } from './MiroAdapter';
import { broadcastSyncActivity, exportFigmaNodeLocally, sendAblyBridgeCommand } from '@/lib/sync/companionRelayClient';
import { getActiveBridgeTransport, updateMiroImageViaTauri } from '@/lib/sync/tauriBridgeClient';
import { computeBatchImportPositions } from '@/lib/sync/batchLayout';
import { LOCAL_FIGMA_BATCH_LIMIT } from '@/lib/sync/batchLimits';

export interface FigmaNodeInfo {
  fileKey: string;
  nodeId: string;
  name: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

function extractFigmaSelectionItems(payload: Record<string, unknown>): FigmaNodeInfo[] {
  const defaultFileKey =
    typeof payload.fileKey === 'string' && payload.fileKey.trim()
      ? payload.fileKey.trim()
      : 'unknown';

  const rawItems = Array.isArray(payload.items) ? payload.items : null;
  if (rawItems && rawItems.length > 0) {
    const seen = new Set<string>();
    const parsed: FigmaNodeInfo[] = [];
    for (const entry of rawItems) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const nodeId = typeof obj.id === 'string' ? obj.id.trim() : '';
      if (!nodeId || seen.has(nodeId)) continue;
      seen.add(nodeId);
      const fileKey =
        typeof obj.fileKey === 'string' && obj.fileKey.trim()
          ? obj.fileKey.trim()
          : defaultFileKey;
      const rawName = typeof obj.name === 'string' && obj.name ? obj.name : 'Figma Frame';
      parsed.push({
        fileKey,
        nodeId,
        name: decodeHtmlEntities(rawName),
        x: typeof obj.x === 'number' && Number.isFinite(obj.x) ? obj.x : undefined,
        y: typeof obj.y === 'number' && Number.isFinite(obj.y) ? obj.y : undefined,
        width: typeof obj.width === 'number' && Number.isFinite(obj.width) ? obj.width : undefined,
        height: typeof obj.height === 'number' && Number.isFinite(obj.height) ? obj.height : undefined,
      });
    }
    if (parsed.length > 0) return parsed;
  }

  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!id) return [];
  const rawName = typeof payload.name === 'string' && payload.name ? payload.name : 'Figma Frame';
  return [
    {
      fileKey: defaultFileKey,
      nodeId: id,
      name: decodeHtmlEntities(rawName),
    },
  ];
}

/**
 * Handles Figma URL validation, background API metadata querying,
 * local desktop selection detection, and canvas placement tasks.
 * Saves default format/scale configurations into the Miro image metadata.
 */
export function useFigmaImporter(
  figmaToken: string | null,
  miroToken: string | null,
  setIsSyncingParent: (val: boolean) => void,
  setSyncStatusParent: (val: string, type?: 'success' | 'error' | 'progress' | 'info') => void
) {
  const [figmaInput, setFigmaInput] = useState<string>('');
  const [figmaNodeInfo, setFigmaNodeInfo] = useState<FigmaNodeInfo | null>(null);
  const [figmaBatchNodes, setFigmaBatchNodes] = useState<FigmaNodeInfo[]>([]);
  const [isDetectingLocal, setIsDetectingLocal] = useState<boolean>(false);
  const lastManualUrlAtRef = useRef<number>(0);
  const isImportingRef = useRef<boolean>(false);

  const parseFigmaLink = async (url: string) => {
    setFigmaInput(url);
    lastManualUrlAtRef.current = Date.now();
    const parsed = parseFigmaUrl(url);
    if (parsed) {
      // Set temporary loading state
      setFigmaNodeInfo({
        fileKey: parsed.fileKey,
        nodeId: parsed.nodeId,
        name: 'Loading...',
      });
      const freshFigmaToken = (await getValidToken('figma')) || figmaToken;
      if (freshFigmaToken) {
        try {
          const res = await fetch(`/api/figma/node-info?fileKey=${parsed.fileKey}&nodeId=${parsed.nodeId}`, {
            headers: {
              Authorization: `Bearer ${freshFigmaToken}`,
            },
          });
          if (res.ok) {
            const data = await res.json();
            if (data.name) {
              const resolvedNode: FigmaNodeInfo = {
                fileKey: parsed.fileKey,
                nodeId: parsed.nodeId,
                name: decodeHtmlEntities(data.name),
              };
              setFigmaNodeInfo(resolvedNode);
              setFigmaBatchNodes([resolvedNode]);
              return;
            }
          }
        } catch (err) {
          console.error('Failed to fetch figma node name:', err);
        }
      }
      const fallbackNode: FigmaNodeInfo = {
        fileKey: parsed.fileKey,
        nodeId: parsed.nodeId,
        name: 'Pasted Screen',
      };
      setFigmaNodeInfo(fallbackNode);
      setFigmaBatchNodes([fallbackNode]);
    } else {
      setFigmaNodeInfo(null);
      setFigmaBatchNodes([]);
    }
  };

  const detectLocalFigmaSelection = async () => {
    setIsDetectingLocal(true);
    setSyncStatusParent('Waiting for the Figma Companion — select a frame in Figma…', 'progress');

    try {
      const { callRelay, getOrCreatePairingId } = await import('@/lib/sync/companionRelayClient');
      const pairingId = getOrCreatePairingId();

      if (!pairingId) {
        throw new Error('Pairing ID is not set. Enter a pairing ID in settings first.');
      }

      const data = await callRelay({
        pairingId,
        platform: 'figma',
        action: 'select',
        timeoutMs: 8_000,
      });

      const payload = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
      const items = payload ? extractFigmaSelectionItems(payload) : [];
      if (items.length > 0 && items[0].fileKey !== 'unknown') {
        setFigmaNodeInfo(items[0]);
        setFigmaBatchNodes(items);
        const label =
          items.length > 1
            ? `${items.length} Figma frames (starting with "${items[0].name}")`
            : `"${items[0].name}"`;
        setSyncStatusParent(`Detected Figma companion selection: ${label}`);
        void broadcastSyncActivity(pairingId, `Detected Figma selection: ${label}`);
      } else {
        throw new Error('Figma companion returned empty selection. Make sure Figma is open and a frame is selected.');
      }
    } catch (relayErr: unknown) {
      const relayMsg = relayErr instanceof Error ? relayErr.message : String(relayErr);
      setSyncStatusParent(`Detection failed: ${relayMsg} (Tip: Open Figma Companion Plugin and connect using the same Pairing ID.)`);
      console.warn('Figma Relay selection fail:', relayErr);
    } finally {
      setIsDetectingLocal(false);
    }
  };

  const importFigmaScreen = async (format: 'png' | 'svg' = 'png', scale?: number) => {
    if (!figmaNodeInfo) return;
    if (typeof window === 'undefined') return;
    const miro = window.miro;
    if (!miro) return;

    const isTauriMode = localStorage.getItem('syncingboard_use_tauri') === 'true';
    if (!figmaToken && !isTauriMode) return;
    if (isImportingRef.current) return;
    isImportingRef.current = true;

    setIsSyncingParent(true);
    try {
      const viewport = await miro.board.viewport.get();
      const x = viewport.x + viewport.width / 2;
      const y = viewport.y + viewport.height / 2;

      const pairingId = localStorage.getItem('syncingboard_pairing_id') || '';
      const resolvedScale = scale ?? Number(localStorage.getItem('default_png_scale') || '1');
      const isAblyBridge = isTauriMode && getActiveBridgeTransport() === 'ably-bridge';

      // Batch import path (SyncingBridge-only — Community Cloud stays single-frame to protect Cloud quotas)
      if (isTauriMode && pairingId && figmaBatchNodes.length > 1) {
        if (figmaBatchNodes.length > LOCAL_FIGMA_BATCH_LIMIT) {
          throw new Error(
            `Max ${LOCAL_FIGMA_BATCH_LIMIT} Figma frames per SyncingBridge batch import — select fewer frames.`
          );
        }

        const freshMiroToken = (await getValidToken('miro')) || miroToken;
        const boardInfo = await miro.board.getInfo();
        const positions = computeBatchImportPositions(figmaBatchNodes, { x, y });
        let importedCount = 0;

        if (isAblyBridge) {
          if (!freshMiroToken) {
            throw new Error('Miro token missing. Connect Miro to import via SyncingBridge.');
          }
          setSyncStatusParent(
            `Importing ${figmaBatchNodes.length} frames via SyncingBridge...`,
            'progress'
          );
          const batchTimeoutMs = Math.min(25_000 + figmaBatchNodes.length * 10_000, 180_000);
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
                error?: string;
              }>;
            };
          }>(
            pairingId,
            {
              type: 'batch-create-images',
              boardId: boardInfo.id,
              miroToken: freshMiroToken,
              items: figmaBatchNodes.map((item, i) => {
                const itemSafeName = decodeHtmlEntities(item.name || item.nodeId);
                const itemTitleTag = `${itemSafeName} [FigmaSync|${item.fileKey}|${item.nodeId}]`;
                const pos = positions[i] ?? { x, y };
                return {
                  fileKey: item.fileKey,
                  nodeId: item.nodeId,
                  nodeName: itemSafeName,
                  title: itemTitleTag,
                  format,
                  scale: resolvedScale,
                  x: pos.x,
                  y: pos.y,
                };
              }),
            },
            batchTimeoutMs
          );

          const results = bridgeRes.data?.results;
          if (!bridgeRes.ok || !Array.isArray(results)) {
            throw new Error(bridgeRes.error || 'SyncingBridge batch import failed.');
          }

          let firstBatchError: string | null = null;
          for (let i = 0; i < figmaBatchNodes.length; i++) {
            const item = figmaBatchNodes[i];
            const itemSafeName = decodeHtmlEntities(item.name || item.nodeId);
            const res = results[i];
            if (!res?.ok || !res.itemId) {
              if (!firstBatchError) {
                firstBatchError =
                  res?.error || `SyncingBridge batch import failed on "${itemSafeName}".`;
              }
              continue;
            }
            const liveName = decodeHtmlEntities(res.name || itemSafeName);
            const liveTitleTag = `${liveName} [FigmaSync|${item.fileKey}|${item.nodeId}]`;
            const widget = await miro.board.getById(res.itemId).catch(() => null);
            if (widget) {
              widget.title = liveTitleTag;
              await widget.setMetadata('syncingboard', {
                fileKey: item.fileKey,
                nodeId: item.nodeId,
                nodeName: liveName,
                format,
                scale: resolvedScale,
                platform: 'figma',
              });
              await widget.sync().catch(() => {});
            }
            importedCount += 1;
          }

          if (firstBatchError) {
            throw new Error(firstBatchError);
          }
        } else {
          for (let i = 0; i < figmaBatchNodes.length; i++) {
            const item = figmaBatchNodes[i];
            const itemSafeName = decodeHtmlEntities(item.name || item.nodeId);
            const itemTitleTag = `${itemSafeName} [FigmaSync|${item.fileKey}|${item.nodeId}]`;
            const pos = positions[i] ?? { x, y };

            if (i > 0) {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            setSyncStatusParent(
              `Importing ${i + 1}/${figmaBatchNodes.length}: "${itemSafeName}" via SyncingBridge...`,
              'progress'
            );

            const localExport = await exportFigmaNodeLocally(pairingId, {
              fileKey: item.fileKey,
              nodeId: item.nodeId,
              format,
              scale: resolvedScale,
            });
            if (!localExport?.dataUrl) {
              throw new Error(`SyncingBridge local export failed for "${itemSafeName}".`);
            }
            const placed = await new MiroAdapter(miro.board).createOrUpdate({
              selection: {
                hostId: '',
                key: `${item.fileKey}|${item.nodeId}`,
                title: itemTitleTag,
                fileKey: item.fileKey,
                nodeId: item.nodeId,
                nodeName: itemSafeName,
                format,
                scale: resolvedScale,
                platform: 'figma',
              },
              sourceUrl: localExport.dataUrl,
              x: pos.x,
              y: pos.y,
            });
            if (freshMiroToken && placed.id) {
              void updateMiroImageViaTauri(
                {
                  boardId: boardInfo.id,
                  itemId: placed.id,
                  dataUrl: localExport.dataUrl,
                  nodeName: itemSafeName,
                  fileKey: item.fileKey,
                  nodeId: item.nodeId,
                  format,
                  scale: resolvedScale,
                },
                freshMiroToken
              ).catch(() => {});
            }
            importedCount += 1;
          }
        }

        setSyncStatusParent(
          `✓ Imported ${importedCount}/${figmaBatchNodes.length} frames via SyncingBridge (0 Cloud quota)!`,
          'success'
        );
        void broadcastSyncActivity(
          pairingId,
          `Batch imported ${importedCount} Figma frames into Miro via SyncingBridge.`
        );
        setIsSyncingParent(false);
        return;
      }

      const fallbackName = figmaNodeInfo.name || figmaNodeInfo.nodeId;
      const safeName = decodeHtmlEntities(fallbackName);
      const titleTag = `${safeName} [FigmaSync|${figmaNodeInfo.fileKey}|${figmaNodeInfo.nodeId}]`;
      void broadcastSyncActivity(pairingId, `Importing "${safeName}" into Miro board...`);

      setSyncStatusParent('Rendering Figma frame...', 'progress');

      // Fast path 1 (hosted Miro Desktop / macOS / Chrome): ably-bridge atomic local export + Rust POST to Miro
      // (0 Figma REST calls, 0 Vercel calls, 0 Ably image bytes, 0 Community daily quota)
      if (isAblyBridge && pairingId) {
        const freshMiroToken = (await getValidToken('miro')) || miroToken;
        if (freshMiroToken) {
          setSyncStatusParent(`Importing "${safeName}" via SyncingBridge...`, 'progress');
          const boardInfo = await miro.board.getInfo();
          let bridgeRes: {
            ok?: boolean;
            fallbackToCloud?: boolean;
            error?: string;
            data?: { itemId?: string; name?: string };
          };
          try {
            bridgeRes = await sendAblyBridgeCommand<{
              ok?: boolean;
              fallbackToCloud?: boolean;
              error?: string;
              data?: { itemId?: string; name?: string };
            }>(
              pairingId,
              {
                type: 'create-image',
                fileKey: figmaNodeInfo.fileKey,
                nodeId: figmaNodeInfo.nodeId,
                nodeName: safeName,
                title: titleTag,
                boardId: boardInfo.id,
                miroToken: freshMiroToken,
                format,
                scale: resolvedScale,
                x,
                y,
              },
              30_000
            );
          } catch (bridgeErr: unknown) {
            const msg = bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr);
            throw new Error(
              `SyncingBridge did not respond (${msg}). Check SyncingBridge connection or toggle Bridge off to use Cloud.`
            );
          }

          if (bridgeRes.ok && bridgeRes.data?.itemId) {
            const createdId = bridgeRes.data.itemId;
            const liveName = decodeHtmlEntities(bridgeRes.data.name || safeName);
            const liveTitleTag = `${liveName} [FigmaSync|${figmaNodeInfo.fileKey}|${figmaNodeInfo.nodeId}]`;
            const widget = await miro.board.getById(createdId).catch(() => null);
            if (widget) {
              widget.title = liveTitleTag;
              await widget.setMetadata('syncingboard', {
                fileKey: figmaNodeInfo.fileKey,
                nodeId: figmaNodeInfo.nodeId,
                nodeName: liveName,
                format,
                scale: resolvedScale,
                platform: 'figma',
              });
              await widget.sync().catch(() => {});
            }
            setSyncStatusParent('✓ Image placed via SyncingBridge (0 Cloud quota)!', 'success');
            void broadcastSyncActivity(pairingId, `Imported "${liveName}" into Miro board via SyncingBridge.`);
            setIsSyncingParent(false);
            return;
          }

          if (!bridgeRes.fallbackToCloud) {
            throw new Error(
              bridgeRes.error || 'SyncingBridge import failed. Check SyncingBridge log or toggle Bridge off to use Cloud.'
            );
          }
          // Explicit fallbackToCloud (e.g. frame is in a closed Figma file): inform user before using Cloud
          setSyncStatusParent('Frame not in open Figma file — importing via Cloud...', 'progress');
        }
      }

      // Fast path 2 (local self-hosted): direct loopback export via Figma Companion over Tauri WS
      let dataUrl: string | null = null;
      if (isTauriMode && !isAblyBridge && pairingId) {
        const localExport = await exportFigmaNodeLocally(pairingId, {
          fileKey: figmaNodeInfo.fileKey,
          nodeId: figmaNodeInfo.nodeId,
          format,
          scale: resolvedScale,
        });
        if (localExport?.dataUrl) {
          dataUrl = localExport.dataUrl;
        }
      }

      if (!dataUrl) {
        if (!figmaToken) {
          throw new Error('Figma token missing. Connect Figma to import frames from closed files.');
        }
        // Fallback: render-batch cloud endpoint (for closed files or non-Tauri sessions)
        const freshFigmaToken = (await getValidToken('figma')) || figmaToken;
        const batchRes = await fetch('/api/figma/render-batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${freshFigmaToken}`,
          },
          body: JSON.stringify({
            fileKey: figmaNodeInfo.fileKey,
            nodeIds: [figmaNodeInfo.nodeId],
            format,
            scale: resolvedScale,
          }),
        });
        if (!batchRes.ok) {
          const errData = await batchRes.json().catch(() => ({}));
          throw new Error(errData.error || `Server returned HTTP ${batchRes.status}`);
        }
        const { images } = await batchRes.json() as { images: Record<string, string | null> };
        dataUrl = images[figmaNodeInfo.nodeId];
      }
      if (!dataUrl) {
        throw new Error('Figma batch render returned no image for the specified node.');
      }

      const node = await new MiroAdapter(miro.board).createOrUpdate({
        selection: {
          hostId: '',
          key: `${figmaNodeInfo.fileKey}|${figmaNodeInfo.nodeId}`,
          title: titleTag,
          fileKey: figmaNodeInfo.fileKey,
          nodeId: figmaNodeInfo.nodeId,
          nodeName: safeName,
          format,
          scale: resolvedScale,
          platform: 'figma',
        },
        sourceUrl: dataUrl,
        x,
        y,
      });
      const imageId = node.id;

      try {
        if (!node.metadataSaved) {
          throw new Error(node.metadataError ?? 'Image metadata failed to save');
        }

        // Non-blocking background registration of binary File resource on Miro backend
        // so that right-clicking and downloading the image from Miro uses the frame's actual name.
        // After the PATCH, re-assert the widget title via SDK — same pattern as sync/replace.
        const freshMiroToken = (await getValidToken('miro')) || miroToken;
        if (freshMiroToken) {
          const registerImage = async () => {
            try {
              const boardInfo = await miro.board.getInfo();
              const updatePayload = {
                boardId: boardInfo.id,
                itemId: imageId,
                dataUrl,
                nodeName: safeName,
                fileKey: figmaNodeInfo.fileKey,
                nodeId: figmaNodeInfo.nodeId,
                format,
                scale: resolvedScale,
              };
              let patchRes: Response | null = null;
              if (isTauriMode) {
                patchRes = await updateMiroImageViaTauri(updatePayload, freshMiroToken);
              }
              if (!patchRes) {
                patchRes = await fetch('/api/miro/update-image', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${freshMiroToken}`,
                  },
                  body: JSON.stringify({ ...updatePayload, platform: 'figma' }),
                });
              }
              if (patchRes.ok) {
                // Re-assert the widget title after PATCH to fix any server-side encoding
                const widget = await miro.board.getById(imageId).catch(() => null);
                if (widget) {
                  widget.title = `${safeName} [FigmaSync|${figmaNodeInfo.fileKey}|${figmaNodeInfo.nodeId}]`;
                  await widget.sync().catch(() => {});
                }
              }
            } catch (err) {
              console.warn('Background filename registration warning:', err);
            }
          };
          registerImage();
        }

        setSyncStatusParent('✓ Image placed successfully!', 'success');
        void broadcastSyncActivity(pairingId, `Imported "${safeName}" into Miro board successfully.`);
        setIsSyncingParent(false);
      } catch (metaErr: unknown) {
        const metaMsg = metaErr instanceof Error ? metaErr.message : String(metaErr);
        console.error("Failed to write metadata during image creation:", metaErr);
        setSyncStatusParent(`Placement warning: Image created, but connection metadata failed to save (${metaMsg})`);
        setIsSyncingParent(false);
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setSyncStatusParent(`Import failed: ${errMsg}`);
      setIsSyncingParent(false);
    } finally {
      isImportingRef.current = false;
    }
  };

  const applyLiveFigmaSelection = useCallback(
    (payload: Record<string, unknown>) => {
      const items = extractFigmaSelectionItems(payload);
      if (items.length === 0) return;
      // Don't overwrite a manual URL paste for 10 seconds
      if (Date.now() - lastManualUrlAtRef.current < 10_000) return;
      const primary = items[0];
      setFigmaNodeInfo(primary);
      setFigmaBatchNodes(items);
      setFigmaInput(`https://www.figma.com/file/${primary.fileKey}/?node-id=${encodeURIComponent(primary.nodeId)}`);
      setSyncStatusParent(
        items.length > 1
          ? `Auto-detected: ${items.length} frames ("${primary.name}" + ${items.length - 1} more)`
          : `Auto-detected: "${primary.name}"`,
        'info'
      );
    },
    [setSyncStatusParent]
  );

  return {
    figmaInput,
    figmaNodeInfo,
    figmaBatchNodes,
    isDetectingLocal,
    parseFigmaLink,
    detectLocalFigmaSelection,
    applyLiveFigmaSelection,
    importFigmaScreen,
  };
}
