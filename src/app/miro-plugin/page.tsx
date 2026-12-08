'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMiroPlugin } from './useMiroPlugin';
import { SyncedImage } from './useMiroSelection';
import { PLAN } from '@/lib/version';
import { getValidToken } from '@/lib/tokens';
import { getOrCreatePairingId, rotatePairingId } from '@/lib/sync/pairingId';
import { fetchFigmaNodeNameLocally, heartbeatRelaySession, releaseLocalRelaySession, setRelayIdentity, sha256Hex, subscribeRelayLive } from '@/lib/sync/companionRelayClient';
import { AppHeader } from './components/AppHeader';
import { TabNav } from './components/TabNav';
import { BoardStatusFooter } from './components/BoardStatusFooter';
import { SyncTab } from './components/SyncTab';
import { ImportTab } from './components/ImportTab';
import { SettingsTab } from './components/SettingsTab';
import { VersionStamp } from '@/components/VersionStamp';
import { GroupedSyncedImage, ImportPlatform, MiroPluginTab } from './types';
import {
  BridgeTransport,
  getActiveBridgeTransport,
  getLastBridgeProbeDiagnostics,
  notifyTauriMiroConnect,
  probeTauriBridge,
} from '@/lib/sync/tauriBridgeClient';

const MAX_SCALE = PLAN === 'community' ? 2 : 4;
const AVAILABLE_SCALES = Array.from({ length: MAX_SCALE }, (_, i) => i + 1);

function buildGroupedItems(selectedItems: SyncedImage[]): GroupedSyncedImage[] {
  const groups: Record<string, GroupedSyncedImage> = {};

  for (const item of selectedItems) {
    const key = `${item.fileKey}|${item.nodeId}`;
    if (!groups[key]) {
      const platform = item.platform || 'figma';
      const sourceUrl =
        platform === 'github'
          ? item.nodeId && item.nodeId !== '*'
            ? `${item.fileKey}#${encodeURIComponent(item.nodeId)}`
            : item.fileKey
          : platform === 'figma' && item.fileKey && item.nodeId
            ? `https://www.figma.com/file/${item.fileKey}/?node-id=${encodeURIComponent(item.nodeId)}`
            : undefined;
      groups[key] = {
        key,
        fileKey: item.fileKey,
        nodeId: item.nodeId,
        nodeName: item.nodeName,
        format: item.format || (platform === 'penpot' ? 'svg' : 'png'),
        scale: item.scale || 2,
        url: sourceUrl,
        widgets: [],
        platform,
      };
    }

    groups[key].widgets.push({ id: item.id });
  }

  return Object.values(groups);
}

const emptySubscribe = () => () => {};

export default function MiroPluginPage() {
  const mounted = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const [propagate, setPropagate] = useState<boolean>(false);
  const [preserveSize, setPreserveSize] = useState<boolean>(false);

  const {
    isInitMode,
    figmaToken,
    miroToken,
    githubToken,
    tokensLoading,
    selectedItems,
    setSelectedItems,
    handleDeselectGroup,
    isSyncing,
    syncStatus,
    setSyncStatus,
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
    penpotNodeInfo,
    isDetectingPenpotLocal,
    detectLocalPenpotSelection,
    importPenpotScreen,
    syncSelectedScreens,
  syncAllCopies,
  setSyncAllCopies,
  cooldownSeconds,
  isAnyImageSelected,
    replaceSelectedWidget,
    githubDocs,
  } = useMiroPlugin(propagate, preserveSize);

  const [activeTab, setActiveTab] = useState<MiroPluginTab>('sync');
  const [importPlatform, setImportPlatform] = useState<ImportPlatform>('figma');
  const [importFormat, setImportFormat] = useState<'png' | 'svg'>('png');
  const [importScale, setImportScale] = useState<number>(1);
  const [defaultPngScale, setDefaultPngScale] = useState<number>(1);
  const [useTauri, setUseTauri] = useState<boolean>(false);
  const [bridgeTransport, setBridgeTransport] = useState<BridgeTransport | null>(null);
  const [pairingId, setPairingId] = useState<string>('');
  const [copiedPairing, setCopiedPairing] = useState<boolean>(false);
  const [relayUserIdHash, setRelayUserIdHash] = useState<string | null>(null);
  const [relayBoardId, setRelayBoardId] = useState<string | null>(null);
  const [figmaConnected, setFigmaConnected] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const rafId = window.requestAnimationFrame(() => {
      const savedScaleRaw = localStorage.getItem('default_png_scale');
      const parsedScale = savedScaleRaw ? Number(savedScaleRaw) : 1;
      const safeScale = Number.isFinite(parsedScale) && parsedScale >= 1 && parsedScale <= MAX_SCALE
        ? parsedScale
        : 1;

      setDefaultPngScale(safeScale);
      setImportScale(safeScale);
      setUseTauri(localStorage.getItem('syncingboard_use_tauri') === 'true');
      setPairingId(getOrCreatePairingId());
    });

    return () => window.cancelAnimationFrame(rafId);
  }, []);

  useEffect(() => {
    const wantsTauri = typeof window !== 'undefined' && localStorage.getItem('syncingboard_use_tauri') === 'true';
    if (!useTauri && !wantsTauri) return;

    let consecutiveMisses = 0;

    const check = async () => {
      if (localStorage.getItem('syncingboard_use_tauri') !== 'true') return;
      const activePairing = pairingId || getOrCreatePairingId();
      const health = await probeTauriBridge(4000, activePairing || undefined);
      if (health && health.status === 'ok') {
        consecutiveMisses = 0;
        const nextTransport = health.transport ?? getActiveBridgeTransport() ?? 'local';
        setBridgeTransport(nextTransport);
        if (!useTauri) {
          setUseTauri(true);
          if (nextTransport !== 'ably-bridge') {
            releaseLocalRelaySession();
            void notifyTauriMiroConnect();
          }
        }
        setFigmaConnected(health.figmaConnected === true);
      } else {
        consecutiveMisses += 1;
        // Require 2 consecutive failed probes before tearing down Bridge & live listeners
        // so a single macOS WKWebView/network hiccup doesn't drop auto-selection.
        if (consecutiveMisses >= 2) {
          setUseTauri(false);
          setBridgeTransport(null);
          setFigmaConnected(false);
        }
      }
    };

    void check();
    const interval = setInterval(check, 30_000);
    return () => clearInterval(interval);
  }, [useTauri, pairingId]);

  // Live auto-detect for Figma selection when connected via local Tauri SyncingBridge (0 Ably/Upstash cost)
  const applyLiveFigmaSelectionRef = useRef(applyLiveFigmaSelection);
  useEffect(() => {
    applyLiveFigmaSelectionRef.current = applyLiveFigmaSelection;
  }, [applyLiveFigmaSelection]);

  useEffect(() => {
    if (!useTauri || !pairingId || !bridgeTransport) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    void subscribeRelayLive(pairingId, 'figma', 'selection', (payload) => {
      if (!cancelled) {
        applyLiveFigmaSelectionRef.current(payload);
      }
    })
      .then((cleanup) => {
        if (cancelled) {
          cleanup();
        } else {
          unsubscribe = cleanup;
        }
      })
      .catch(() => {
        // Local bridge may be restarting; manual detect still works
      });

    return () => {
      cancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, [useTauri, pairingId, bridgeTransport]);

  // Global Tauri Hotkey listener (Ctrl/Cmd+Shift+I import, R replace, S sync)
  const hotkeyHandlersRef = useRef({
    onImport: () => {},
    onReplace: () => {},
    onSync: () => {},
  });
  useEffect(() => {
    hotkeyHandlersRef.current = {
      onImport: () => {
        if (isSyncing || !figmaNodeInfo || !miroToken) return;
        void importFigmaScreen(importFormat, importScale);
      },
      onReplace: () => {
        if (isSyncing || !figmaNodeInfo || !miroToken || figmaBatchNodes.length > 1) return;
        void replaceSelectedWidget(
          'figma',
          figmaNodeInfo.fileKey,
          figmaNodeInfo.nodeId,
          figmaNodeInfo.name,
          importFormat,
          importScale
        );
      },
      onSync: () => {
        if (isSyncing || !miroToken || selectedItems.length === 0) return;
        void syncSelectedScreens();
      },
    };
  }, [
    isSyncing,
    figmaNodeInfo,
    figmaBatchNodes.length,
    miroToken,
    importFormat,
    importScale,
    importFigmaScreen,
    replaceSelectedWidget,
    selectedItems.length,
    syncSelectedScreens,
  ]);

  const lastHotkeyAtRef = useRef<Record<string, number>>({});

  useEffect(() => {
    if (!useTauri || !pairingId || !bridgeTransport) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    void subscribeRelayLive(pairingId, 'figma', 'hotkey', (payload) => {
      if (cancelled) return;
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!action) return;
      const now = Date.now();
      const prev = lastHotkeyAtRef.current[action] ?? 0;
      if (now - prev < 1_000) return;
      lastHotkeyAtRef.current[action] = now;
      if (action === 'import') hotkeyHandlersRef.current.onImport();
      else if (action === 'replace') hotkeyHandlersRef.current.onReplace();
      else if (action === 'sync') hotkeyHandlersRef.current.onSync();
    })
      .then((cleanup) => {
        if (cancelled) {
          cleanup();
        } else {
          unsubscribe = cleanup;
        }
      })
      .catch(() => {
        // Ignore transient bridge restart
      });

    return () => {
      cancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, [useTauri, pairingId, bridgeTransport]);

  const handleToggleTauri = async () => {
    if (useTauri) {
      setUseTauri(false);
      setBridgeTransport(null);
      setFigmaConnected(false);
      localStorage.setItem('syncingboard_use_tauri', 'false');
    } else {
      const health = await probeTauriBridge(2000, pairingId || undefined);
      if (health && health.status === 'ok') {
        const nextTransport = health.transport ?? getActiveBridgeTransport() ?? 'local';
        setBridgeTransport(nextTransport);
        setUseTauri(true);
        setFigmaConnected(health.figmaConnected === true);
        localStorage.setItem('syncingboard_use_tauri', 'true');
        if (nextTransport !== 'ably-bridge') {
          releaseLocalRelaySession();
          void notifyTauriMiroConnect();
        }
      } else {
        const diag = getLastBridgeProbeDiagnostics();
        const details = diag.length > 0 ? `\n\nDiagnostics:\n${diag.join('\n')}` : '';
        alert(
          `Could not reach SyncingBridge locally or over Ably. Make sure SyncingBridge is running and Figma Companion is connected with the same Pairing ID.${details}`
        );
      }
    }
  };

  // Relay identity (1 board per Miro user, v0.15.1): SHA-256 of
  // miro.currentUser.id — guests with OAuth are first-class users.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let cancelled = false;
    const resolve = async () => {
      try {
        const miro = window.miro;
        if (!miro?.currentUser || !miro?.board) return;
        const [user, boardInfo] = await Promise.all([
          miro.currentUser,
          miro.board.getInfo(),
        ]);
        if (cancelled || !user?.id || !boardInfo?.id) return;
        const hash = await sha256Hex(user.id);
        if (cancelled) return;
        setRelayUserIdHash(hash);
        setRelayBoardId(boardInfo.id);
        setRelayIdentity(hash, boardInfo.id);
      } catch {
        // Identity unavailable → relay falls back to legacy pool-only mode.
      }
    };
    void resolve();
    return () => {
      cancelled = true;
    };
  }, []);

  // Desktop (Tauri) local transport: while both connections are live the
  // cloud lease is released back to the 40-slot pool; on local disconnect
  // it is re-acquired so syncs keep working over the cloud.
  useEffect(() => {
    if (!useTauri || typeof window === 'undefined') return;
    // Only release the Ably session when running on local loopback transport ('local').
    // In 'ably-bridge' mode (hosted syncingboard.com), Miro needs the Ably socket for live selection & hotkeys.
    if (bridgeTransport === 'ably-bridge') return;
    if (figmaConnected && bridgeTransport === 'local') {
      releaseLocalRelaySession();
    } else if (!figmaConnected) {
      heartbeatRelaySession();
    }
  }, [useTauri, figmaConnected, bridgeTransport]);

  const fallbackCopyText = (text: string): void => {
    try {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.position = 'fixed';
      textArea.style.top = '0';
      textArea.style.left = '0';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      const successful = document.execCommand('copy');
      document.body.removeChild(textArea);
      if (successful) {
        setCopiedPairing(true);
        setTimeout(() => setCopiedPairing(false), 2000);
      }
    } catch (err) {
      console.error('Fallback copy failed:', err);
    }
  };

  const copyPairingId = (): void => {
    const text = pairingId;

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => {
          setCopiedPairing(true);
          setTimeout(() => setCopiedPairing(false), 2000);
        })
        .catch((err) => {
          console.warn('Clipboard API failed, trying fallback copy:', err);
          fallbackCopyText(text);
        });
      return;
    }

    fallbackCopyText(text);
  };

  const handleDefaultPngScaleChange = (value: number): void => {
    setDefaultPngScale(value);
    localStorage.setItem('default_png_scale', String(value));
  };

  const groupedItems = useMemo(() => buildGroupedItems(selectedItems), [selectedItems]);

  const handleGitHubSectionChange = async (
    itemIds: string[],
    sectionId: string,
    sectionTitle: string
  ): Promise<void> => {
    if (typeof window === 'undefined') return;
    const miro = window.miro;
    if (!miro) return;

    try {
      const selection = await miro.board.getSelection();
      for (const itemId of itemIds) {
        const widget = selection.find((w) => w.id === itemId);
        if (!widget) continue;
        const metadata = (await widget.getMetadata()) as Record<string, unknown> | undefined;
        const syncData = metadata?.syncingboard as Record<string, unknown> | undefined;
        if (!syncData || syncData.platform !== 'github') continue;

        await widget.setMetadata('syncingboard', {
          ...syncData,
          sectionId,
          sectionTitle,
          contentHash: '',
          etag: null,
        });
        await widget.sync();
      }

      setSelectedItems((prev) =>
        prev.map((item) =>
          itemIds.includes(item.id)
            ? { ...item, nodeId: sectionId, nodeName: sectionTitle, title: sectionTitle }
            : item
        )
      );
    } catch (err) {
      console.error('Failed to update GitHub section metadata:', err);
    }
  };

  const handleGitHubBranchChange = async (
    itemIds: string[],
    nextUrl: string,
    nextBranch: string
  ): Promise<void> => {
    if (typeof window === 'undefined') return;
    const miro = window.miro;
    if (!miro) return;

    try {
      const selection = await miro.board.getSelection();
      for (const itemId of itemIds) {
        const widget = selection.find((w) => w.id === itemId);
        if (!widget) continue;
        const metadata = (await widget.getMetadata()) as Record<string, unknown> | undefined;
        const syncData = metadata?.syncingboard as Record<string, unknown> | undefined;
        if (!syncData || syncData.platform !== 'github') continue;

        await widget.setMetadata('syncingboard', {
          ...syncData,
          url: nextUrl,
          branch: nextBranch,
          contentHash: '',
          etag: null,
        });
        await widget.sync();
      }

      setSelectedItems((prev) =>
        prev.map((item) =>
          itemIds.includes(item.id) ? { ...item, fileKey: nextUrl, etag: undefined } : item
        )
      );
    } catch (err) {
      console.error('Failed to update GitHub branch metadata:', err);
    }
  };

  const handleGroupSettingChange = async (
    itemIds: string[],
    key: 'format' | 'scale',
    value: unknown
  ): Promise<void> => {
    if (typeof window === 'undefined') return;
    const miro = window.miro;
    if (!miro) return;

    try {
      const selection = await miro.board.getSelection();

      for (const itemId of itemIds) {
        const widget = selection.find((w) => w.id === itemId);
        if (!widget || widget.type !== 'image') continue;

        const metadata = (await widget.getMetadata()) as Record<string, unknown> | undefined;
        const syncData = metadata?.syncingboard as Record<string, unknown> | undefined;

        if (!syncData) continue;

        const updated = {
          ...syncData,
          [key]: value,
        };

        await widget.setMetadata('syncingboard', updated);
        await widget.sync();
      }

      setSelectedItems((prev) =>
        prev.map((item) => {
          if (!itemIds.includes(item.id)) return item;
          if (key === 'format') return { ...item, format: value as 'png' | 'svg' };
          if (key === 'scale') return { ...item, scale: value as number };
          return item;
        })
      );
    } catch (err) {
      console.error('Failed to update widgets settings:', err);
    }
  };

  const handleRefreshNodeName = async (
    fileKey: string,
    nodeId: string,
    platform: 'figma' | 'penpot'
  ): Promise<void> => {
    if (platform !== 'figma') return;
    try {
      let newName: string | null = null;

      // 1. Try SyncingBridge locally first (0 Figma REST API calls, no rate limit)
      if (useTauri && pairingId) {
        setSyncStatus('Refreshing frame name via SyncingBridge...', 'progress');
        const localInfo = await fetchFigmaNodeNameLocally(pairingId, { fileKey, nodeId });
        if (localInfo?.name) {
          newName = localInfo.name;
        }
      }

      // 2. Fall back to Figma Cloud REST API if Bridge is off or frame isn't in an open file
      if (!newName) {
        const freshFigmaToken = (await getValidToken('figma')) || figmaToken;
        if (!freshFigmaToken) {
          setSyncStatus(
            useTauri
              ? 'Frame not found in open Figma file — open it in Figma or connect Figma OAuth in Settings.'
              : 'Connect Figma in Settings to refresh names directly, or enable SyncingBridge.',
            'info'
          );
          return;
        }

        setSyncStatus('Refreshing frame name from Figma Cloud...', 'progress');
        const res = await fetch(
          `/api/figma/node-info?fileKey=${encodeURIComponent(fileKey)}&nodeId=${encodeURIComponent(nodeId)}`,
          { headers: { Authorization: `Bearer ${freshFigmaToken}` } }
        );
        if (!res.ok) {
          const errData = (await res.json().catch(() => ({}))) as { error?: string };
          setSyncStatus(
            `Name refresh failed (HTTP ${res.status}): ${errData.error || 'Reconnect Figma in Settings or use SyncingBridge.'}`,
            'error'
          );
          return;
        }
        const data = (await res.json()) as { name?: string };
        if (!data.name) {
          setSyncStatus('Could not resolve frame name from Figma.', 'error');
          return;
        }
        newName = data.name;
      }

      if (typeof window !== 'undefined' && window.miro) {
        const miro = window.miro;
        const selection = await miro.board.getSelection();
        for (const item of selection) {
          if (item.type !== 'image') continue;
          const tag = 'FigmaSync';
          const metaAll = (await item.getMetadata?.().catch(() => ({}))) as Record<string, unknown> | undefined;
          const syncMeta = metaAll?.syncingboard as Record<string, unknown> | undefined;
          const matchesTitle = Boolean(item.title && item.title.includes(`[${tag}|${fileKey}|${nodeId}]`));
          const matchesMeta = syncMeta?.fileKey === fileKey && syncMeta?.nodeId === nodeId;
          if (matchesTitle || matchesMeta) {
            item.title = `${newName} [${tag}|${fileKey}|${nodeId}]`;
            if (item.setMetadata) {
              await item.setMetadata('syncingboard', {
                ...(syncMeta || {}),
                fileKey,
                nodeId,
                nodeName: newName,
                platform: 'figma',
              });
            }
            await item.sync();
          }
        }
      }

      setSelectedItems((prev) =>
        prev.map((item) =>
          item.fileKey === fileKey && item.nodeId === nodeId
            ? {
                ...item,
                nodeName: newName,
                title: `${newName} [FigmaSync|${fileKey}|${nodeId}]`,
              }
            : item
        )
      );
      setSyncStatus(`✓ Updated frame name to "${newName}"`, 'success');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Failed to refresh node name:', err);
      setSyncStatus(`Failed to refresh frame name: ${msg}`, 'error');
    }
  };

  if (!mounted || isInitMode === null) {
    return <div className="bg-bg-page min-h-screen"></div>;
  }

  if (isInitMode === true) {
    return <div className="bg-bg-page h-screen"></div>;
  }

  return (
    <div className="flex flex-col min-h-screen p-5 bg-bg-page text-text-page font-sans selection:bg-accent selection:text-bg-page transition-colors duration-200">

      <AppHeader
        tokensLoading={tokensLoading}
        figmaToken={figmaToken}
        miroToken={miroToken}
        useTauri={useTauri}
      />

      <TabNav
        activeTab={activeTab}
        selectedItemsCount={selectedItems.length}
        onTabChange={setActiveTab}
      />

      <section className="flex-grow flex flex-col">
        {activeTab === 'sync' && (
          <SyncTab
            selectedItemsCount={selectedItems.length}
            groupedItems={groupedItems}
            syncAllCopies={syncAllCopies}
            setSyncAllCopies={setSyncAllCopies}
            preserveSize={preserveSize}
            setPreserveSize={setPreserveSize}
            propagate={propagate}
            setPropagate={setPropagate}
          isSyncing={isSyncing}
          cooldownSeconds={cooldownSeconds}
          hasMiroToken={!!miroToken}
            onSync={syncSelectedScreens}
            onGroupSettingChange={handleGroupSettingChange}
            onGitHubSectionChange={handleGitHubSectionChange}
            onGitHubBranchChange={handleGitHubBranchChange}
            onRefreshNodeName={handleRefreshNodeName}
            onRemoveGroup={handleDeselectGroup}
            availableScales={AVAILABLE_SCALES}
            useTauri={useTauri}
          />
        )}

        {activeTab === 'import' && (
          <ImportTab
          hasMiroToken={!!miroToken}
          relayUserIdHash={relayUserIdHash}
          relayBoardId={relayBoardId}
          useTauri={useTauri}
          figmaConnected={figmaConnected}
            importPlatform={importPlatform}
            setImportPlatform={setImportPlatform}
            importFormat={importFormat}
            setImportFormat={setImportFormat}
            importScale={importScale}
            setImportScale={setImportScale}
            availableScales={AVAILABLE_SCALES}
            isSyncing={isSyncing}
            isAnyImageSelected={isAnyImageSelected}
            preserveSize={preserveSize}
            setPreserveSize={setPreserveSize}
            figmaToken={figmaToken}
            figmaInput={figmaInput}
            figmaNodeInfo={figmaNodeInfo}
            figmaBatchNodes={figmaBatchNodes}
            isDetectingLocal={isDetectingLocal}
            parseFigmaLink={parseFigmaLink}
            detectLocalFigmaSelection={detectLocalFigmaSelection}
            importFigmaScreen={importFigmaScreen}
            penpotNodeInfo={penpotNodeInfo}
            isDetectingPenpotLocal={isDetectingPenpotLocal}
            detectLocalPenpotSelection={detectLocalPenpotSelection}
            importPenpotScreen={importPenpotScreen}
            replaceSelectedWidget={replaceSelectedWidget}
            githubDocs={githubDocs}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsTab
            tokensLoading={tokensLoading}
            figmaToken={figmaToken}
            miroToken={miroToken}
            githubToken={githubToken}
            connectFigma={connectFigma}
            connectMiro={connectMiro}
            connectGithub={connectGithub}
            disconnectFigma={disconnectFigma}
            disconnectMiro={disconnectMiro}
            disconnectGithub={disconnectGithub}
            copiedPairing={copiedPairing}
            pairingId={pairingId}
            copyPairingId={copyPairingId}
            onRegeneratePairingId={() => {
              const newId = rotatePairingId();
              setPairingId(newId);
              setCopiedPairing(false);
            }}
            useTauri={useTauri}
            onToggleTauri={handleToggleTauri}
            figmaConnected={figmaConnected}
            defaultPngScale={defaultPngScale}
            onDefaultPngScaleChange={handleDefaultPngScaleChange}
            availableScales={AVAILABLE_SCALES}
          />
        )}
      </section>

      <footer className="mt-4 pt-3 border-t border-border-card">
        <VersionStamp />
      </footer>

      <BoardStatusFooter status={syncStatus} />
    </div>
  );
}
