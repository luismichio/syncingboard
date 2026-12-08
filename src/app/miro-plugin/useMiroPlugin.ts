import { useMemo, useState } from 'react';
import { useAuthTokens } from './useAuthTokens';
import { useMiroSelection } from './useMiroSelection';
import { useFigmaImporter } from './useFigmaImporter';
import { usePenpotImporter } from './usePenpotImporter';
import { useGitHubDocsImporter } from './useGitHubDocsImporter';
import { useMiroSync } from './useMiroSync';
import { getValidToken } from '@/lib/tokens';
import { trackEvent } from '@/lib/analytics';
import { decodeHtmlEntities } from '@/lib/decodeHtmlEntities';
import { MiroAdapter } from './MiroAdapter';

export type SyncStatusType = 'success' | 'error' | 'progress' | 'info';

export interface SyncStatus {
  message: string;
  type: SyncStatusType;
}

/**
 * Main coordinator hook for the Miro sidebar panel app.
 * Integrates single-responsibility sub-hooks (Figma & Penpot) to provide a unified API.
 */
export function useMiroPlugin(propagate: boolean = false, preserveSize: boolean = false) {
  const [isInitMode] = useState<boolean | null>(() => {
    // Synchronous lazy init: hidden/headless iframes (Miro) pause
    // requestAnimationFrame, and a deferred effect set would be cancelled by
    // React 19 Strict Mode cleanup, leaving isInitMode null forever (no
    // toolbar icon, dead app).
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('init') === 'true';
  });

  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);

  // Backward-compatible wrapper: accepts (string) for old-style calls
  // with type inferred from content, or (message, type) for explicit typing.
  const updateSyncStatus = (message: string, type?: SyncStatusType) => {
    if (type) {
      setSyncStatus({ message, type });
    } else {
      // Infer type from message content
      const inferred: SyncStatusType =
        message.startsWith('✓') ? 'success' :
        message.startsWith('✗') || message.toLowerCase().includes('fail') ? 'error' :
        message.startsWith('Updating') || message.includes('...') ? 'progress' :
        'info';
      setSyncStatus({ message, type: inferred });
    }
  };

  // 1. Auth Hook
  const {
    figmaToken,
    miroToken,
    githubToken,
    connectFigma,
    connectMiro,
    connectGithub,
    disconnectFigma,
    disconnectMiro,
    disconnectGithub,
    tokensLoading,
  } = useAuthTokens(isInitMode);

  // 2. Selection Hook
  const {
    selectedItems: rawSelectedItems,
    setSelectedItems: setRawSelectedItems,
    isAnyImageSelected,
  } = useMiroSelection(isInitMode);

  const selectionKey = useMemo(
    () => rawSelectedItems.map((i) => i.id).sort().join(','),
    [rawSelectedItems]
  );
  const [prevSelectionKey, setPrevSelectionKey] = useState(selectionKey);
  const [deselectedIds, setDeselectedIds] = useState<string[]>([]);

  if (prevSelectionKey !== selectionKey) {
    setPrevSelectionKey(selectionKey);
    setDeselectedIds([]);
  }

  const selectedItems = useMemo(
    () => rawSelectedItems.filter((item) => !deselectedIds.includes(item.id)),
    [rawSelectedItems, deselectedIds]
  );

  const handleDeselectGroup = (_groupKey: string, itemIds: string[]) => {
    setDeselectedIds((prev) => Array.from(new Set([...prev, ...itemIds])));
    const board = typeof window !== 'undefined' ? window.miro?.board : undefined;
    if (board && typeof board.deselect === 'function' && itemIds.length > 0) {
      try {
        Promise.all(itemIds.map((id) => board.deselect({ id }))).catch((e) => {
          console.warn('[MiroSelection] Failed to deselect widgets from canvas:', e);
        });
      } catch (e) {
        console.warn('[MiroSelection] Failed to deselect widgets from canvas:', e);
      }
    }
  };

  const handleClearDeselected = () => {
    setDeselectedIds([]);
  };

  // 3. Figma Importer Hook
  const {
    figmaInput,
    figmaNodeInfo,
    figmaBatchNodes,
    isDetectingLocal,
    parseFigmaLink,
    detectLocalFigmaSelection,
    applyLiveFigmaSelection,
    importFigmaScreen,
  } = useFigmaImporter(figmaToken, miroToken, setIsSyncing, updateSyncStatus);

  // 4. Penpot Importer Hook
  const {
    penpotNodeInfo,
    isDetectingLocal: isDetectingPenpotLocal,
    detectLocalPenpotSelection,
    importPenpotScreen,
  } = usePenpotImporter(miroToken, setIsSyncing, updateSyncStatus);

  // 4b. GitHub Docs-as-Code Importer Hook
  const githubDocs = useGitHubDocsImporter(updateSyncStatus, githubToken);

  // 5. Board Sync Hook
  const {
    syncSelectedScreens,
    syncAllCopies,
    setSyncAllCopies,
    cooldownSeconds,
  } = useMiroSync(
    figmaToken,
    miroToken,
    selectedItems,
    isSyncing,
    setIsSyncing,
    updateSyncStatus,
    propagate,
    preserveSize
  );

  /**
   * Adopt or re-target image widgets on the board to a chosen Figma/Penpot frame.
   *
   * - For non-SyncingBoard images: attaches syncingboard metadata (adoption).
   * - For existing SyncingBoard images: updates syncingboard metadata (re-targeting).
   * - Then replaces the image content with the chosen frame render.
   *
   * The widget ID never changes → connectors, comments, links, frame membership all survive.
   */
  const replaceSelectedWidget = async (
    platform: 'figma' | 'penpot',
    fileKey: string,
    nodeId: string,
    nodeName: string,
    format: 'png' | 'svg',
    scale: number
  ) => {
    if (typeof window === 'undefined') return;
    const miro = window.miro;
    if (!miro) return;
    const adapter = new MiroAdapter(miro.board);

    setIsSyncing(true);

    try {
      const selection = await miro.board.getSelection();
      const images = selection.filter((w): w is typeof w & { type: 'image' } => w.type === 'image');

      if (images.length === 0) {
        updateSyncStatus('No image widgets selected. Select at least one image on the board.', 'error');
        setIsSyncing(false);
        return;
      }

      // Collect adopted items
      const adoptedItems: {
        id: string;
        width?: number;
      }[] = [];

      for (const img of images) {
        await adapter.adopt(img.id, {
          fileKey,
          nodeId,
          nodeName,
          format,
          scale,
          platform,
        });
        adoptedItems.push({
          id: img.id,
          width: img.width ?? undefined,
        });
      }

      // Now sync each adopted widget with the new image content
      const boardInfo = await miro.board.getInfo();
      const freshMiroToken = (await getValidToken('miro')) || miroToken;

      if (!freshMiroToken) {
        updateSyncStatus('Miro token unavailable. Please reconnect Miro.', 'error');
        setIsSyncing(false);
        return;
      }

      // Render the frame image once (shared across all adopted copies)
      let dataUrl: string | null = null;

      if (platform === 'figma') {
        const freshFigmaToken = (await getValidToken('figma')) || figmaToken;
        if (!freshFigmaToken) {
          throw new Error('Figma token missing. Please connect Figma in Settings.');
        }

        updateSyncStatus('Rendering Figma frame...', 'progress');
        const batchRes = await fetch('/api/figma/render-batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${freshFigmaToken}`,
          },
          body: JSON.stringify({ fileKey, nodeIds: [nodeId], format, scale }),
        });

        if (!batchRes.ok) {
          const errData = await batchRes.json().catch(() => ({})) as { error?: string };
          throw new Error(errData.error || `Figma render failed (HTTP ${batchRes.status})`);
        }

        const { images } = await batchRes.json() as { images: Record<string, string | null> };
        dataUrl = images[nodeId];
      } else {
        // Penpot
        updateSyncStatus('Exporting Penpot frame...', 'progress');
        const { callPenpotMcpTool } = await import('@/lib/sync/companionRelayClient');
        const mcpResponse = await callPenpotMcpTool('export_shape', {
          shapeId: nodeId,
          format,
          scale,
        });

        if (mcpResponse.content?.[0]) {
          const content = mcpResponse.content[0];
          if (format === 'svg' && content.text) {
            const b64 = btoa(unescape(encodeURIComponent(content.text)));
            dataUrl = `data:image/svg+xml;base64,${b64}`;
          } else if (format === 'png' && content.data) {
            dataUrl = `data:image/png;base64,${content.data}`;
          }
        }
      }

      if (!dataUrl) {
        throw new Error('Failed to render the selected frame. No image data received.');
      }

      for (let i = 0; i < adoptedItems.length; i++) {
        const item = adoptedItems[i];
        if (i > 0) await new Promise(r => setTimeout(r, 500));
        updateSyncStatus(`Replacing widget ${i + 1}/${adoptedItems.length}...`, 'progress');

        const response = await fetch('/api/miro/update-image', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${freshMiroToken}`,
          },
          body: JSON.stringify({
            boardId: boardInfo.id,
            itemId: item.id,
            fileKey,
            nodeId,
            nodeName,
            width: item.width,
            dataUrl,
            format,
            scale,
            platform,
            preserveSize,
          }),
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({})) as { error?: string };
          throw new Error(errData.error || 'Failed to update image on Miro board');
        }

        // Update widget title via SDK to reflect the new frame name
        try {
          const tag = platform === 'penpot' ? 'PenpotSync' : 'FigmaSync';
          const titleTag = `${decodeHtmlEntities(nodeName)} [${tag}|${fileKey}|${nodeId}]`;
          await adapter.updateTitle(item.id, titleTag);
        } catch {
          // SDK title assignment may fail silently
        }
      }

      updateSyncStatus(`✓ Replaced ${adoptedItems.length} widget(s) successfully!`, 'success');
      trackEvent('sync_complete', `replace:${adoptedItems.length}`, adoptedItems.length);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      updateSyncStatus(`Replace failed: ${errMsg}`, 'error');
      trackEvent('sync_error', errMsg);
    } finally {
      setIsSyncing(false);
    }
  };

  return {
    isInitMode,
    figmaToken,
    miroToken,
    githubToken,
    tokensLoading,
    selectedItems,
    rawSelectedItems,
    deselectedIds,
    handleDeselectGroup,
    handleClearDeselected,
    setSelectedItems: setRawSelectedItems,
    isSyncing,
    syncStatus,
    setSyncStatus: updateSyncStatus,
    figmaInput,
    figmaNodeInfo,
    figmaBatchNodes,
    isDetectingLocal,
    connectFigma,
    connectMiro,
    connectGithub,
    disconnectFigma,
    disconnectMiro,
    disconnectGithub,
    parseFigmaLink,
    detectLocalFigmaSelection,
    applyLiveFigmaSelection,
    importFigmaScreen,
    // Penpot importer
    penpotNodeInfo,
    isDetectingPenpotLocal,
    detectLocalPenpotSelection,
    importPenpotScreen,
    // Sync
    syncSelectedScreens,
    syncAllCopies,
    setSyncAllCopies,
    cooldownSeconds,
    // Selection state
    isAnyImageSelected,
    // Replace / Adopt
    replaceSelectedWidget,
    // GitHub Docs-as-Code
    githubDocs,
  };
}
