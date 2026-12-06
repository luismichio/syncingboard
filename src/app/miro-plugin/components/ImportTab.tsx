import { decodeHtmlEntities } from '@/lib/decodeHtmlEntities';
import { FigmaNodeInfo } from '../useFigmaImporter';
import { PenpotNodeInfo } from '../usePenpotImporter';
import { ImportPlatform } from '../types';
import { FormatScaleSelector } from './FormatScaleSelector';
import { RelayStatusBanner } from './RelayStatusBanner';
import { GitHubDocsImportPanel } from './GitHubDocsImportPanel';
import type { GitHubDocPayload } from '../useGitHubDocsImporter';

export interface GitHubDocsProps {
  githubUrl: string;
  setGithubUrl: (url: string) => void;
  githubPat: string;
  updateGithubPat: (pat: string) => void;
  docData: GitHubDocPayload | null;
  selectedSectionId: string;
  setSelectedSectionId: (id: string) => void;
  isLoadingDoc: boolean;
  isSyncingDocs: boolean;
  docError: string | null;
  loadGitHubDoc: () => Promise<void>;
  placeTextOnBoard: () => Promise<void>;
  bindSelectedTextWidget: () => Promise<void>;
  syncSelectedGitHubDocs: () => Promise<void>;
  branches?: string[];
  switchBranch?: (branch: string) => Promise<void>;
}

interface ImportTabProps {
  importPlatform: ImportPlatform;
  setImportPlatform: (platform: ImportPlatform) => void;
  importFormat: 'png' | 'svg';
  setImportFormat: (format: 'png' | 'svg') => void;
  importScale: number;
  setImportScale: (scale: number) => void;
  availableScales: number[];
  isSyncing: boolean;
  isAnyImageSelected: boolean;
hasMiroToken: boolean;
relayUserIdHash?: string | null;
relayBoardId?: string | null;
useTauri?: boolean;
figmaConnected?: boolean;
  preserveSize: boolean;
  setPreserveSize: (value: boolean) => void;
  mirrorMode?: boolean;
  onResetCache?: () => void;

  // Figma
  figmaToken: string | null;
  figmaInput: string;
  figmaParseError?: string | null;
  figmaNodeInfo: FigmaNodeInfo | null;
  figmaBatchNodes?: FigmaNodeInfo[];
  isDetectingLocal: boolean;
  parseFigmaLink: (url: string) => Promise<void>;
  detectLocalFigmaSelection: () => Promise<void>;
  importFigmaScreen: (format: 'png' | 'svg', scale?: number) => Promise<void>;

  // Penpot
  penpotNodeInfo: PenpotNodeInfo | null;
  isDetectingPenpotLocal: boolean;
  detectLocalPenpotSelection: () => Promise<void>;
  importPenpotScreen: (format: 'png' | 'svg', scale?: number) => Promise<void>;

  // Shared replace flow
  replaceSelectedWidget: (
    platform: 'figma' | 'penpot',
    fileKey: string,
    nodeId: string,
    nodeName: string,
    format: 'png' | 'svg',
    scale: number
  ) => Promise<void>;
  onClearFigmaNodeInfo?: () => void;
  onClearPenpotNodeInfo?: () => void;
  githubDocs?: GitHubDocsProps;
}

export function ImportTab({
  importPlatform,
  setImportPlatform,
  importFormat,
  setImportFormat,
  importScale,
  setImportScale,
  availableScales,
  isSyncing,
  isAnyImageSelected,
hasMiroToken,
relayUserIdHash,
relayBoardId,
useTauri,
figmaConnected,
  preserveSize,
  setPreserveSize,
  mirrorMode = false,
  onResetCache,
  figmaToken,
  figmaInput,
  figmaParseError,
  figmaNodeInfo,
  figmaBatchNodes,
  isDetectingLocal,
  parseFigmaLink,
  detectLocalFigmaSelection,
  importFigmaScreen,
  penpotNodeInfo,
  isDetectingPenpotLocal,
  detectLocalPenpotSelection,
  importPenpotScreen,
  replaceSelectedWidget,
  onClearFigmaNodeInfo,
  onClearPenpotNodeInfo,
  githubDocs,
}: ImportTabProps) {
  return (
    <div className="flex-grow flex flex-col gap-4">
      {importPlatform !== 'github' && (
        <RelayStatusBanner
          userIdHash={relayUserIdHash}
          boardId={relayBoardId}
          useTauri={Boolean(useTauri) && importPlatform !== 'penpot'}
          figmaConnected={figmaConnected}
        />
      )}
      {mirrorMode && onResetCache ? (
        <button
          onClick={onResetCache}
          className="self-start font-mono text-[9px] text-text-muted/60 hover:text-text-page underline underline-offset-2 cursor-pointer"
        >
          Reset image cache
        </button>
      ) : null}
      {hasMiroToken ? (
        <>
      <div className="flex rounded bg-bg-card p-0.5 border border-border-card">
        <button
          onClick={() => setImportPlatform('figma')}
          className={`flex-1 text-center font-mono py-1 text-[10px] font-bold rounded transition ${
            importPlatform === 'figma'
              ? 'bg-accent text-bg-page'
              : 'text-text-muted hover:text-text-page'
          }`}
        >
          FIGMA
        </button>
        <button
          onClick={() => setImportPlatform('penpot')}
          className={`flex-1 text-center font-mono py-1 text-[10px] font-bold rounded transition ${
            importPlatform === 'penpot'
              ? 'bg-accent text-bg-page'
              : 'text-text-muted hover:text-text-page'
          }`}
        >
          PENPOT
        </button>
        {githubDocs && (
          <button
            onClick={() => setImportPlatform('github')}
            className={`flex-1 text-center font-mono py-1 text-[10px] font-bold rounded transition ${
              importPlatform === 'github'
                ? 'bg-accent text-bg-page'
                : 'text-text-muted hover:text-text-page'
            }`}
          >
            DOCS
          </button>
        )}
      </div>

      {importPlatform === 'figma' && (
        <div className="flex-grow flex flex-col justify-between">
          {figmaToken ? (
            <div className="space-y-4">
              <div>
                <h4 className="text-[10px] uppercase font-mono tracking-widest text-text-muted mb-2">
                  Query Active Selection
                </h4>
                <button
                  onClick={detectLocalFigmaSelection}
                  disabled={isDetectingLocal}
                  className="w-full flex items-center justify-center gap-2 border border-border-card text-xs font-semibold rounded py-2 hover:bg-bg-card transition text-text-page cursor-pointer"
                >
                  {isDetectingLocal ? 'Detecting...' : 'Detect Selection in Figma App'}
                </button>
              </div>

              <div className="text-[10px] text-center text-text-muted">— or paste link manually —</div>

              <div>
                <h4 className="text-[10px] uppercase font-mono tracking-widest text-text-muted mb-2">
                  Paste Figma Frame Link
                </h4>
                <input
                  type="text"
                  value={figmaInput}
                  onChange={(e) => {
                    parseFigmaLink(e.target.value).catch((err) => {
                      console.error('Link parsing error:', err);
                    });
                  }}
                  className="w-full text-xs p-2.5 bg-bg-card border border-border-card rounded text-text-page focus:outline-none focus:border-accent"
                />
                {figmaParseError && (
                  <p className="text-[10px] font-mono text-red-600 dark:text-red-400 mt-1">{figmaParseError}</p>
                )}
              </div>

              {figmaNodeInfo && (() => {
                const selectedBatchCount = figmaBatchNodes && figmaBatchNodes.length > 1 ? figmaBatchNodes.length : 1;
                const bridgeBatchCount = useTauri && selectedBatchCount > 1 ? selectedBatchCount : 1;
                return (
                <div className="p-3 bg-bg-card rounded border border-border-card mt-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <div className="text-xs font-bold text-text-page truncate">
                          {decodeHtmlEntities(figmaNodeInfo.name)}
                        </div>
                        {bridgeBatchCount > 1 && (
                          <span className="shrink-0 text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-accent/15 text-accent border border-accent/30">
                            +{bridgeBatchCount - 1} MORE
                          </span>
                        )}
                      </div>
                      <div className="text-[9px] font-mono text-text-muted truncate">
                        {bridgeBatchCount > 1
                          ? `${bridgeBatchCount} frames selected · File: ${figmaNodeInfo.fileKey}`
                          : `File: ${figmaNodeInfo.fileKey}`}
                      </div>
                      {!useTauri && selectedBatchCount > 1 && (
                        <div className="text-[9px] font-mono text-text-muted mt-0.5">
                          {selectedBatchCount} frames selected — enable SyncingBridge to batch import all.
                        </div>
                      )}
                    </div>
                    <button
                      onClick={() => parseFigmaLink(figmaInput)}
                      className="shrink-0 flex items-center justify-center w-6 h-6 rounded hover:bg-bg-page transition cursor-pointer text-text-muted hover:text-text-page"
                      title="Refresh node info from Figma"
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="23 4 23 10 17 10" />
                        <polyline points="1 20 1 14 7 14" />
                        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                      </svg>
                    </button>
                    {onClearFigmaNodeInfo ? (
                      <button
                        onClick={onClearFigmaNodeInfo}
                        className="shrink-0 flex items-center justify-center w-6 h-6 rounded hover:bg-bg transition cursor-pointer text-text-muted hover:text-red-500"
                        title="Dismiss this import"
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <line x1="18" y1="6" x2="6" y2="18" />
                          <line x1="6" y1="6" x2="18" y2="18" />
                        </svg>
                      </button>
                    ) : null}
                  </div>

                  <FormatScaleSelector
                    format={importFormat}
                    scale={importScale}
                    availableScales={availableScales}
                    onFormatChange={setImportFormat}
                    onScaleChange={setImportScale}
                    hideSvg={mirrorMode}
                  />

                  <button
                    onClick={() => importFigmaScreen(importFormat, importScale)}
                    disabled={isSyncing}
                    className="w-full mt-3 font-mono font-bold text-xs py-2 rounded bg-accent text-bg-page hover:opacity-90 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {isSyncing
                      ? 'PLACING...'
                      : bridgeBatchCount > 1
                        ? `PLACE ${bridgeBatchCount} FRAMES ON CANVAS`
                        : 'PLACE ON CANVAS'}
                  </button>

                  {isAnyImageSelected && (
                    <label className="flex flex-col gap-0.5 mt-2 cursor-pointer select-none">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={preserveSize}
                          onChange={(e) => setPreserveSize(e.target.checked)}
                          className="accent-accent w-3 h-3"
                        />
                        <span className="text-[10px] text-text-muted font-mono">
                          Keep canvas size
                        </span>
                      </div>
                      <p className="ml-5 text-[8px] font-mono text-text-muted/50 leading-tight">
                        {mirrorMode ? 'Dimension and Crop locked.' : 'Size locked. Crop resets — Miro API limitation.'}
                      </p>
                    </label>
                  )}

                  <button
                    onClick={() => {
                      if (figmaNodeInfo && selectedBatchCount <= 1) {
                        void replaceSelectedWidget(
                          'figma',
                          figmaNodeInfo.fileKey,
                          figmaNodeInfo.nodeId,
                          figmaNodeInfo.name,
                          importFormat,
                          importScale
                        );
                      }
                    }}
                    disabled={isSyncing || !figmaNodeInfo || !isAnyImageSelected || selectedBatchCount > 1}
                    title={
                      selectedBatchCount > 1
                        ? 'Select a single Figma frame to replace a widget'
                        : undefined
                    }
                    className="w-full mt-2 font-mono font-bold text-xs py-2 rounded border border-accent text-accent bg-transparent hover:bg-accent hover:text-bg-page transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    REPLACE SELECTED
                  </button>

                                  </div>
                );
              })()}
            </div>
          ) : (
            <div className="p-8 rounded-md border border-dashed border-border-card text-center text-xs text-text-muted py-12 my-auto">
              Please connect your Figma account in the Settings tab to import Figma frames.
            </div>
          )}
        </div>
      )}

      {importPlatform === 'penpot' && (
        <div className="space-y-4">
          <div>
            <h4 className="text-[10px] uppercase font-mono tracking-widest text-text-muted mb-2">
              Query Active Selection
            </h4>
            <button
              onClick={detectLocalPenpotSelection}
              disabled={isDetectingPenpotLocal}
              className="w-full flex items-center justify-center gap-2 border border-border-card text-xs font-semibold rounded py-2 hover:bg-bg-card transition text-text-page cursor-pointer"
            >
              {isDetectingPenpotLocal ? 'Detecting...' : 'Detect Selection in Penpot App'}
            </button>
          </div>


          {penpotNodeInfo && (
            <div className="p-3 bg-bg-card rounded border border-border-card mt-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-bold text-text-page truncate">
                    {decodeHtmlEntities(penpotNodeInfo.name)}
                  </div>
                  <div className="text-[9px] font-mono text-text-muted truncate">
                    File ID: {penpotNodeInfo.fileId}
                  </div>
                </div>
                {onClearPenpotNodeInfo ? (
                  <button
                    onClick={onClearPenpotNodeInfo}
                    className="shrink-0 flex items-center justify-center w-6 h-6 rounded hover:bg-bg transition cursor-pointer text-text-muted hover:text-red-500"
                    title="Dismiss this import"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                ) : null}
              </div>

              <FormatScaleSelector
                format={importFormat}
                scale={importScale}
                availableScales={availableScales}
                onFormatChange={setImportFormat}
                onScaleChange={setImportScale}
                    hideSvg={mirrorMode}
                  />

              <button
                onClick={() => importPenpotScreen(importFormat, importScale)}
                disabled={isSyncing}
                className="w-full mt-3 font-mono font-bold text-xs py-2 rounded bg-accent text-bg-page hover:opacity-90 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {isSyncing ? 'PLACING...' : 'PLACE ON CANVAS'}
              </button>

              {isAnyImageSelected && (
                <label className="flex flex-col gap-0.5 mt-2 cursor-pointer select-none">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={preserveSize}
                      onChange={(e) => setPreserveSize(e.target.checked)}
                      className="accent-accent w-3 h-3"
                    />
                    <span className="text-[10px] text-text-muted font-mono">
                      Keep canvas size
                    </span>
                  </div>
                  <p className="ml-5 text-[8px] font-mono text-text-muted/50 leading-tight">
                    {mirrorMode ? 'Dimension and Crop locked.' : 'Size locked. Crop resets — Miro API limitation.'}
                  </p>
                </label>
              )}

              <button
                onClick={() => {
                  if (penpotNodeInfo) {
                    void replaceSelectedWidget(
                      'penpot',
                      penpotNodeInfo.fileId,
                      penpotNodeInfo.objectId,
                      penpotNodeInfo.name,
                      importFormat,
                      importScale
                    );
                  }
                }}
                disabled={isSyncing || !penpotNodeInfo || !isAnyImageSelected}
                className="w-full mt-2 font-mono font-bold text-xs py-2 rounded border border-accent text-accent bg-transparent hover:bg-accent hover:text-bg-page transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                REPLACE SELECTED
              </button>

                          </div>
          )}
        </div>
      )}

      {importPlatform === 'github' && githubDocs && (
        <GitHubDocsImportPanel
          githubUrl={githubDocs.githubUrl}
          onGithubUrlChange={githubDocs.setGithubUrl}
          githubPat={githubDocs.githubPat}
          onGithubPatChange={githubDocs.updateGithubPat}
          docData={githubDocs.docData}
          selectedSectionId={githubDocs.selectedSectionId}
          onSelectedSectionChange={githubDocs.setSelectedSectionId}
          isLoadingDoc={githubDocs.isLoadingDoc}
          isSyncingDocs={githubDocs.isSyncingDocs}
          docError={githubDocs.docError}
          onLoadDoc={githubDocs.loadGitHubDoc}
          onPlaceText={githubDocs.placeTextOnBoard}
          onBindSelected={githubDocs.bindSelectedTextWidget}
          branches={githubDocs.branches}
          onBranchChange={githubDocs.switchBranch}
        />
      )}
        </>
      ) : (
        <div className="p-8 rounded-md border border-dashed border-border-card text-center text-xs text-text-muted py-12 my-auto">
          Connect your Miro account in Settings to import, detect, or replace frames.
        </div>
      )}
    </div>
  );
}
