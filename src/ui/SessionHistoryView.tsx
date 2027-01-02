import { useRef, useState, type ChangeEvent } from 'react';
import type { BeatMapV1 } from '../core/clock';
import { exportTakeToJson, isDemoTakeId, type StoredTake, type TakeSummary } from '../core/storage';
import {
  classifyTimingZone,
  getTimingTargetPreset,
  type NoteTerminology,
  type TimingTargetPresetId,
} from '../core/timing';
import type { MidiSessionState } from '../app/useMidiSession';
import type { SessionHistoryState } from '../app/useSessionHistory';
import { PostTakeAnalysisPanel } from './PostTakeAnalysisPanel';
import styles from './SessionHistoryView.module.css';

export interface SessionHistoryViewProps {
  readonly history: SessionHistoryState;
  readonly midi: MidiSessionState;
  readonly terminology: NoteTerminology;
  readonly targetPreset?: TimingTargetPresetId;
  readonly onChangeTargetPreset?: (preset: TimingTargetPresetId) => void;
  readonly adaptivePlacement?: boolean;
  readonly onChangeAdaptivePlacement?: (enabled: boolean) => void;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly requestedTakeId?: string | null;
  readonly analysisTab?: 'timing' | 'dynamics';
  readonly selectedBarIndex?: number | null;
  readonly onSelectTake?: (id: string) => void;
  readonly onChangeAnalysisTab?: (tab: 'timing' | 'dynamics') => void;
  readonly onSelectBarIndex?: (barIndex: number | null) => void;
  readonly onDeleteTake?: (id: string) => Promise<void>;
  readonly onImportSuccess?: (firstTakeId: string | null) => void;
  readonly onBackToLive: () => void;
  readonly onSimulateTake?: (take: StoredTake) => void;
  readonly canSimulate?: boolean;
  readonly simulateDisabledReason?: string | null;
  readonly resolveBeatMap?: (trackId: string, revision?: number) => Promise<BeatMapV1 | null>;
}

function sanitizeFilename(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 48) : 'drum-take';
}

function downloadJsonFile(filename: string, jsonText: string): void {
  const blob = new Blob([jsonText], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function formatSummaryDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatSummaryBpm(take: TakeSummary): string {
  if (Math.round(take.bpmMax) - Math.round(take.bpmMin) >= 2) {
    return `${Math.round(take.bpmMin)}–${Math.round(take.bpmMax)} bpm`;
  }
  return `${Math.round(take.medianBpm)} bpm`;
}

function formatSignedMs(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)} ms`;
}

export function SessionHistoryView({
  history,
  midi,
  terminology,
  targetPreset = 'standard',
  onChangeTargetPreset,
  adaptivePlacement = true,
  onChangeAdaptivePlacement,
  minVelocity,
  flamMaxGapMs,
  requestedTakeId = null,
  analysisTab,
  selectedBarIndex,
  onSelectTake,
  onChangeAnalysisTab,
  onSelectBarIndex,
  onDeleteTake,
  onImportSuccess,
  onBackToLive,
  onSimulateTake,
  canSimulate,
  simulateDisabledReason,
  resolveBeatMap,
}: SessionHistoryViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [listCollapsed, setListCollapsed] = useState(false);
  const [notice, setNotice] = useState<{
    readonly kind: 'success' | 'error';
    readonly text: string;
  } | null>(null);

  const activeTakeId = requestedTakeId ?? history.selectedTakeId;
  const selectedIndex = history.takes.findIndex((t) => t.id === activeTakeId);
  const canStepNewer = selectedIndex > 0;
  const canStepOlder = selectedIndex >= 0 && selectedIndex < history.takes.length - 1;
  const handleSelectTake = (id: string) => {
    if (onSelectTake) {
      onSelectTake(id);
    } else {
      void history.selectTake(id);
    }
  };
  const handleDelete = async (id: string) => {
    if (onDeleteTake) {
      await onDeleteTake(id);
    } else {
      await history.deleteTake(id);
    }
  };
  const isRequestedTakeMissing =
    requestedTakeId !== null &&
    !history.isLoading &&
    history.selectedTakeId === requestedTakeId &&
    history.selectedTake?.id !== requestedTakeId;

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    try {
      const text = await file.text();
      const result = await history.importTakesJson(text);
      if (result.ok) {
        onImportSuccess?.(result.firstTakeId);
        setNotice({
          kind: 'success',
          text: `Imported ${result.importedCount} ${result.importedCount === 1 ? 'take' : 'takes'}.`,
        });
      } else {
        setNotice({ kind: 'error', text: result.error });
      }
    } catch (err) {
      setNotice({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleExportAll = async () => {
    try {
      const json = await history.exportAllTakesJson();
      const stamp = new Date().toISOString().slice(0, 10);
      downloadJsonFile(`drum-takes-${stamp}.json`, json);
      setNotice({
        kind: 'success',
        text: `Exported ${history.takes.length} ${history.takes.length === 1 ? 'take' : 'takes'}.`,
      });
    } catch (err) {
      setNotice({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleExportTake = (take: StoredTake) => {
    downloadJsonFile(`${sanitizeFilename(take.title)}.json`, exportTakeToJson(take));
    setNotice({ kind: 'success', text: `Exported "${take.title}".` });
  };

  return (
    <section className={styles.view} aria-label="Session history and post-take analysis">
      <div className={styles.topBar}>
        <div className={styles.leftGroup}>
          <button type="button" onClick={onBackToLive} className={styles.btn}>
            ← Live practice
          </button>
          <h2 className={styles.heading}>Session history</h2>
          <span className={styles.countBadge}>{history.takes.length}</span>
          {history.takes.length > 0 && (
            <button
              type="button"
              aria-expanded={!listCollapsed}
              onClick={() => setListCollapsed((prev) => !prev)}
              className={styles.btn}
            >
              {listCollapsed ? 'Show list' : 'Hide list'}
            </button>
          )}
          {listCollapsed && history.takes.length > 1 && (
            <div className={styles.stepGroup}>
              <button
                type="button"
                aria-label="Newer take"
                disabled={!canStepNewer}
                onClick={() => {
                  const newer = history.takes[selectedIndex - 1];
                  if (newer) handleSelectTake(newer.id);
                }}
                className={styles.stepBtn}
              >
                ‹
              </button>
              <button
                type="button"
                aria-label="Older take"
                disabled={!canStepOlder}
                onClick={() => {
                  const older = history.takes[selectedIndex + 1];
                  if (older) handleSelectTake(older.id);
                }}
                className={styles.stepBtn}
              >
                ›
              </button>
            </div>
          )}
        </div>

        <div className={styles.actions}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => void handleImportFile(e)}
            className={styles.hiddenInput}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={styles.btn}
          >
            Import JSON
          </button>
          {history.takes.length > 0 && (
            <button type="button" onClick={() => void handleExportAll()} className={styles.btn}>
              Export all
            </button>
          )}
        </div>
      </div>

      {history.storageMode === 'memory' && history.storageError && (
        <div className={styles.bannerWarning}>{history.storageError}</div>
      )}

      {notice && (
        <div className={notice.kind === 'error' ? styles.bannerError : styles.bannerSuccess}>
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className={styles.dismissBtn}>
            Dismiss
          </button>
        </div>
      )}

      {history.isLoading ? (
        <div className={styles.emptyCard}>Loading saved takes…</div>
      ) : history.takes.length === 0 ? (
        <div className={styles.emptyCard}>
          <div>No saved takes yet.</div>
          <div className={styles.emptySub}>
            Play at least 4 hits and stop the metronome to auto-save a take, or import a JSON file.
          </div>
        </div>
      ) : (
        <div className={`${styles.layout} ${listCollapsed ? styles.layoutCollapsed : ''}`}>
          {!listCollapsed && (
            <aside className={styles.sidebar} aria-label="Saved takes">
              {history.takes.map((take) => {
                const isActive = take.id === activeTakeId;
                const activeOnTimeHalf = getTimingTargetPreset(targetPreset).onTimeHalfWidthMs;
                const medianZone =
                  take.medianMs !== null
                    ? classifyTimingZone(take.medianMs, activeOnTimeHalf)
                    : null;
                const medianToneClass =
                  medianZone === 'early'
                    ? styles.toneEarly
                    : medianZone === 'late'
                      ? styles.toneLate
                      : medianZone === 'on-time'
                        ? styles.toneOnTime
                        : '';
                return (
                  <button
                    key={take.id}
                    type="button"
                    onClick={() => handleSelectTake(take.id)}
                    className={`${styles.takeItem} ${isActive ? styles.takeItemActive : ''}`}
                  >
                    <span className={styles.takeTitle}>{take.title}</span>
                    <span className={styles.takeMeta}>
                      {isDemoTakeId(take.id) ? 'Demo' : formatSummaryDate(take.createdAt)} ·{' '}
                      {formatSummaryBpm(take)} · {take.hitCount} hits
                    </span>
                    <span className={styles.takeStats}>
                      {take.medianMs !== null && take.iqrMs !== null ? (
                        <>
                          Median{' '}
                          <span className={medianToneClass}>{formatSignedMs(take.medianMs)}</span> ·
                          IQR {take.iqrMs.toFixed(1)} ms
                        </>
                      ) : (
                        'No included hits'
                      )}
                    </span>
                  </button>
                );
              })}
            </aside>
          )}

          <main className={styles.main}>
            {isRequestedTakeMissing ? (
              <div className={styles.emptyCard}>
                <div>Take &ldquo;{requestedTakeId}&rdquo; was not found in local history.</div>
                <div className={styles.actions}>
                  {history.takes[0] && (
                    <button
                      type="button"
                      onClick={() => {
                        const first = history.takes[0];
                        if (first) handleSelectTake(first.id);
                      }}
                      className={styles.btn}
                    >
                      Open newest take
                    </button>
                  )}
                  <button type="button" onClick={onBackToLive} className={styles.btn}>
                    ← Live practice
                  </button>
                </div>
              </div>
            ) : history.selectedTake ? (
              <PostTakeAnalysisPanel
                take={history.selectedTake}
                midi={midi}
                terminology={terminology}
                targetPreset={targetPreset}
                onChangeTargetPreset={onChangeTargetPreset}
                adaptivePlacement={adaptivePlacement}
                onChangeAdaptivePlacement={onChangeAdaptivePlacement}
                minVelocity={minVelocity}
                flamMaxGapMs={flamMaxGapMs}
                analysisTab={analysisTab}
                onChangeAnalysisTab={onChangeAnalysisTab}
                selectedBarIndex={selectedBarIndex}
                onSelectBarIndex={onSelectBarIndex}
                onUpdateMeta={history.updateTakeMeta}
                onExportTake={handleExportTake}
                onDeleteTake={handleDelete}
                onSimulateTake={onSimulateTake}
                canSimulate={canSimulate}
                simulateDisabledReason={simulateDisabledReason}
                resolveBeatMap={resolveBeatMap}
              />
            ) : (
              <div className={styles.emptyCard}>Select a take from the list to analyse it.</div>
            )}
          </main>
        </div>
      )}
    </section>
  );
}
