import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BeatMapMeterOverride,
  BeatMapModeOverride,
  BeatMapOctaveMode,
  BeatMapV1,
} from '../../core/clock';
import {
  clampViewWindow,
  computeAuditionPresetMix,
  computeFlagZoomWindow,
  computeTapBpm,
  deleteAnchorNear,
  filterVisibleFlags,
  hasWarningFlags,
  toggleAnchorList,
  type AuditionPreset,
  type ViewWindow,
} from '../../app/clickApprovalHelpers';
import type { ClockControllerState } from '../../app/useClock';
import type {
  ResolveBeatMapRequest,
  TrackLibraryControllerState,
  TrackManifest,
} from '../../app/useTrackLibrary';
import { WaveformBeatCanvas } from './WaveformBeatCanvas';
import styles from './ClickApprovalView.module.css';

const MAX_UNDO = 30;
const METER_OPTIONS: readonly BeatMapMeterOverride[] = ['auto', 2, 3, 4, 5, 6, 7, 12];

function formatTime(sec: number, tenths = false): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (tenths) {
    return `${m}:${r.toFixed(1).padStart(4, '0')}`;
  }
  return `${m}:${String(Math.floor(r)).padStart(2, '0')}`;
}

function shouldIgnoreShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON';
}

export interface ClickApprovalViewProps {
  readonly trackId: string;
  readonly library: TrackLibraryControllerState;
  readonly clock: ClockControllerState;
  readonly onBackToTracks: () => void;
  readonly onApprovedAndPractice: () => void;
}

export function ClickApprovalView({
  trackId,
  library,
  clock,
  onBackToTracks,
  onApprovedAndPractice,
}: ClickApprovalViewProps) {
  const { getTrack, getBeatMap, getLocalStemPaths, readPeaks } = library;
  const [manifest, setManifest] = useState<TrackManifest | null>(null);
  const [beatMap, setBeatMap] = useState<BeatMapV1 | null>(null);
  const [peaks, setPeaks] = useState<Int8Array | null>(null);
  const [hasNoDrums, setHasNoDrums] = useState(false);
  const [hasDrums, setHasDrums] = useState(false);
  const [hasSource, setHasSource] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isResolving, setIsResolving] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [lastSolveMs, setLastSolveMs] = useState<number | null>(null);

  const [adjustOpen, setAdjustOpen] = useState(false);
  const [pinMode, setPinMode] = useState(false);
  const [showDownbeatFlags, setShowDownbeatFlags] = useState(false);
  const [activeFlagId, setActiveFlagId] = useState<string | null>(null);
  const [viewWindow, setViewWindow] = useState<ViewWindow>({ startSec: 0, endSec: 60 });
  const [undoStack, setUndoStack] = useState<readonly BeatMapV1[]>([]);
  const [activePreset, setActivePreset] = useState<AuditionPreset>('drumless');
  const [countInBars, setCountInBars] = useState<0 | 1 | 2>(1);
  const [tapTimestamps, setTapTimestamps] = useState<readonly number[]>([]);
  const [toast, setToast] = useState<{ readonly text: string; readonly isError?: boolean } | null>(
    null,
  );

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const loadedTrackIdRef = useRef<string | null>(null);
  const prevSepStatusRef = useRef<string | undefined>(undefined);

  const showToast = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Load manifest, BeatMap, peaks, and stem paths once per trackId.
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setUndoStack([]);
    setIsDirty(false);
    setActiveFlagId(null);
    setTapTimestamps([]);
    loadedTrackIdRef.current = null;

    void Promise.all([
      getTrack(trackId),
      getBeatMap(trackId, 'latest'),
      getLocalStemPaths(trackId),
      readPeaks(trackId),
    ])
      .then(([m, bm, stemPaths, p]) => {
        if (cancelled) return;
        setManifest(m);
        setBeatMap(bm);
        setPeaks(p);
        setHasNoDrums(Boolean(stemPaths.noDrumsPath));
        setHasDrums(Boolean(stemPaths.drumsPath));
        setHasSource(Boolean(stemPaths.sourcePath));
        setIsLoading(false);
        if (!bm) return;

        setLastSolveMs(bm.solveTimeMs ?? null);
        setViewWindow({ startSec: 0, endSec: Math.max(1, bm.durationSec) });
        setAdjustOpen(hasWarningFlags(bm.flaggedRegions));
        setCountInBars(bm.solverKnobs.defaultClickStyle.countInBars);
        setActivePreset(stemPaths.noDrumsPath ? 'drumless' : 'orig');

        loadedTrackIdRef.current = trackId;
        if (clockRef.current.activeTrack?.trackId !== trackId) {
          void clockRef.current.loadBackingTrack({
            trackId,
            trackTitle: m?.title ?? trackId,
            ...(m?.artist ? { trackArtist: m.artist } : {}),
            beatMap: bm,
            ...(m?.activeContentHash ? { contentHash: m.activeContentHash } : {}),
            originalPath: stemPaths.sourcePath,
            noDrumsPath: stemPaths.noDrumsPath,
            drumsPath: stemPaths.drumsPath,
          });
        } else {
          void clockRef.current.updateActiveTrackBeatMap(bm);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setIsLoading(false);
        showToast(err instanceof Error ? err.message : String(err), true);
      });

    return () => {
      cancelled = true;
    };
  }, [getBeatMap, getLocalStemPaths, getTrack, readPeaks, showToast, trackId]);

  // Reload stems seamlessly when background separation completes while the editor is open.
  const activeJob = library.jobsByTrackId[trackId];
  useEffect(() => {
    const prev = prevSepStatusRef.current;
    prevSepStatusRef.current = activeJob?.status;
    if (
      activeJob?.stage === 'separate-stems' &&
      prev === 'running' &&
      activeJob.status === 'complete' &&
      beatMap
    ) {
      void Promise.all([library.getTrack(trackId), library.getLocalStemPaths(trackId)]).then(
        ([m, stemPaths]) => {
          setManifest(m);
          setHasNoDrums(Boolean(stemPaths.noDrumsPath));
          setHasDrums(Boolean(stemPaths.drumsPath));
          setHasSource(Boolean(stemPaths.sourcePath));
          if (stemPaths.noDrumsPath) {
            setActivePreset('drumless');
          }
          void clockRef.current.loadBackingTrack({
            trackId,
            trackTitle: m?.title ?? trackId,
            ...(m?.artist ? { trackArtist: m.artist } : {}),
            beatMap,
            ...(m?.activeContentHash ? { contentHash: m.activeContentHash } : {}),
            originalPath: stemPaths.sourcePath,
            noDrumsPath: stemPaths.noDrumsPath,
            drumsPath: stemPaths.drumsPath,
          });
          showToast('Drumless stems are ready — switched audition mix.');
        },
      );
    }
  }, [activeJob, beatMap, library, showToast, trackId]);

  const applyResolvedBeatMap = useCallback(
    (prev: BeatMapV1, next: BeatMapV1, label: string) => {
      setUndoStack((stack) => [...stack.slice(-(MAX_UNDO - 1)), prev]);
      setBeatMap(next);
      setIsDirty(true);
      if (typeof next.solveTimeMs === 'number') {
        setLastSolveMs(next.solveTimeMs);
      }
      void clockRef.current.updateActiveTrackBeatMap(next);
      showToast(
        `${label}${typeof next.solveTimeMs === 'number' ? ` · ${next.solveTimeMs.toFixed(1)} ms` : ''}`,
      );
    },
    [showToast],
  );

  const runResolve = useCallback(
    async (patch: Omit<ResolveBeatMapRequest, 'trackId'>, label: string) => {
      if (!beatMap || isResolving) return;
      if (!library.supportsLocalExtraction) {
        showToast('Re-solving requires the macOS desktop app.', true);
        return;
      }
      const prev = beatMap;
      setIsResolving(true);
      try {
        const req: ResolveBeatMapRequest = {
          trackId,
          anchors: patch.anchors ?? prev.anchors,
          sectionSplits: patch.sectionSplits ?? prev.sectionSplits,
          modeOverride: patch.modeOverride ?? prev.solverKnobs.modeOverride,
          bpmHint: patch.bpmHint !== undefined ? patch.bpmHint : prev.solverKnobs.bpmHint,
          octaveMode: patch.octaveMode ?? prev.solverKnobs.octaveMode,
          meterOverride: patch.meterOverride ?? prev.solverKnobs.meterOverride,
          downbeatPhaseOffset:
            patch.downbeatPhaseOffset ?? prev.solverKnobs.downbeatPhaseOffset,
          stiffness: patch.stiffness ?? prev.solverKnobs.stiffness,
          globalOffsetMs: patch.globalOffsetMs ?? prev.globalOffsetMs,
          ...(prev.extractionConfig.logitsRef
            ? { logitsRef: prev.extractionConfig.logitsRef }
            : {}),
        };
        const resolved = await library.resolveBeatMap(req);
        applyResolvedBeatMap(prev, resolved, label);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        setIsResolving(false);
      }
    },
    [applyResolvedBeatMap, beatMap, isResolving, library, showToast, trackId],
  );

  const handleToggleAnchor = useCallback(
    (timeSec: number) => {
      if (!beatMap) return;
      const tol = Math.max(0.4, (viewWindow.endSec - viewWindow.startSec) * 0.012);
      const { anchors, action } = toggleAnchorList(beatMap.anchors, timeSec, tol);
      void runResolve(
        { anchors },
        action === 'added'
          ? `Pinned anchor at ${formatTime(timeSec, true)}`
          : `Removed anchor near ${formatTime(timeSec, true)}`,
      );
    },
    [beatMap, runResolve, viewWindow.endSec, viewWindow.startSec],
  );

  const handleDeleteAnchor = useCallback(
    (timeSec: number) => {
      if (!beatMap) return;
      const tol = Math.max(0.8, (viewWindow.endSec - viewWindow.startSec) * 0.02);
      const { anchors, removed } = deleteAnchorNear(beatMap.anchors, timeSec, tol);
      if (removed) {
        void runResolve({ anchors }, 'Deleted pinned anchor');
      }
    },
    [beatMap, runResolve, viewWindow.endSec, viewWindow.startSec],
  );

  const handleNudgeOffset = useCallback(
    (deltaMs: number) => {
      if (!beatMap) return;
      const next: BeatMapV1 = {
        ...beatMap,
        globalOffsetMs: Math.max(-250, Math.min(250, beatMap.globalOffsetMs + deltaMs)),
      };
      applyResolvedBeatMap(
        beatMap,
        next,
        `Offset ${next.globalOffsetMs > 0 ? '+' : ''}${Math.round(next.globalOffsetMs)} ms`,
      );
    },
    [applyResolvedBeatMap, beatMap],
  );

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const prev = stack[stack.length - 1]!;
      setBeatMap(prev);
      setIsDirty(true);
      void clockRef.current.updateActiveTrackBeatMap(prev);
      showToast('Undid last change');
      return stack.slice(0, -1);
    });
  }, [showToast]);

  const handleSave = useCallback(
    async (status: 'draft' | 'approved') => {
      if (!beatMap || isSaving) return;
      setIsSaving(true);
      try {
        const nextToSave: BeatMapV1 = {
          ...beatMap,
          status,
          solverKnobs: {
            ...beatMap.solverKnobs,
            defaultClickStyle: {
              accentDownbeat: clockRef.current.accentDownbeat,
              countInBars,
              muteInFlaggedSilence: clockRef.current.muteInFlaggedSilence,
              volume: clockRef.current.stemMix.click,
            },
          },
        };
        const saved = await library.saveBeatMap(nextToSave);
        setBeatMap(saved);
        setIsDirty(false);
        await clockRef.current.updateActiveTrackBeatMap(saved);
        showToast(
          status === 'approved'
            ? `Approved rev ${saved.revision}`
            : `Saved draft rev ${saved.revision}`,
        );
        if (status === 'approved') {
          onApprovedAndPractice();
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        setIsSaving(false);
      }
    },
    [beatMap, countInBars, isSaving, library, onApprovedAndPractice, showToast],
  );

  const visibleFlags = useMemo(() => {
    if (!beatMap) return [];
    return filterVisibleFlags(beatMap.flaggedRegions, clock.accentDownbeat, showDownbeatFlags);
  }, [beatMap, clock.accentDownbeat, showDownbeatFlags]);

  const jumpToFlag = useCallback(
    (flagId: string) => {
      if (!beatMap) return;
      const flag = visibleFlags.find((f) => f.id === flagId);
      if (!flag) return;
      setActiveFlagId(flag.id);
      setViewWindow(computeFlagZoomWindow(flag, beatMap.durationSec));
      clockRef.current.seek(flag.startSec);
      const tl = clockRef.current.backingTimeline;
      if (tl) {
        clockRef.current.setLoop({
          startBeat: tl.getBeatAtTimeSec(flag.startSec),
          endBeat: tl.getBeatAtTimeSec(flag.endSec),
        });
      }
      showToast(`Looped: ${flag.reason}`);
    },
    [beatMap, showToast, visibleFlags],
  );

  const loopBoundsSec = useMemo(() => {
    const lr = clock.loopRange;
    const tl = clock.backingTimeline;
    if (!lr || !tl) return { startSec: null, endSec: null };
    return {
      startSec: tl.getTimeSecForBeat(lr.startBeat),
      endSec: tl.getTimeSecForBeat(lr.endBeat),
    };
  }, [clock.backingTimeline, clock.loopRange]);

  const handleToggleLoop = useCallback(() => {
    if (!beatMap) return;
    if (clockRef.current.loopRange !== null) {
      clockRef.current.setLoop(null);
      return;
    }
    const tl = clockRef.current.backingTimeline;
    if (!tl) return;
    const startSec = clockRef.current.trackTimeSec;
    const endSec = Math.min(beatMap.durationSec, startSec + 16);
    clockRef.current.setLoop({
      startBeat: tl.getBeatAtTimeSec(startSec),
      endBeat: tl.getBeatAtTimeSec(endSec),
    });
  }, [beatMap]);

  const handleTapBpm = useCallback(() => {
    const now = performance.now();
    const nextTaps = [...tapTimestamps.slice(-11), now];
    setTapTimestamps(nextTaps);
    const bpm = computeTapBpm(nextTaps);
    if (bpm !== null) {
      void runResolve({ bpmHint: bpm }, `Tap BPM prior → ${bpm.toFixed(1)} BPM`);
    } else {
      showToast(`Tap BPM: ${nextTaps.length}/4 taps…`);
    }
  }, [runResolve, showToast, tapTimestamps]);

  // Keyboard shortcuts: Space, L, P, [, ], Cmd/Ctrl+Z.
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (shouldIgnoreShortcut(ev.target)) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') {
        ev.preventDefault();
        handleUndo();
        return;
      }
      if (ev.code === 'Space') {
        ev.preventDefault();
        clockRef.current.toggle();
        return;
      }
      const k = ev.key.toLowerCase();
      if (k === 'l') {
        ev.preventDefault();
        handleToggleLoop();
      } else if (k === 'p') {
        ev.preventDefault();
        handleToggleAnchor(clockRef.current.trackTimeSec);
      } else if (ev.key === '[' || ev.key === ']') {
        if (visibleFlags.length === 0) return;
        ev.preventDefault();
        const curIdx = visibleFlags.findIndex((f) => f.id === activeFlagId);
        const nextIdx =
          ev.key === ']'
            ? (curIdx + 1) % visibleFlags.length
            : (curIdx - 1 + visibleFlags.length) % visibleFlags.length;
        const target = visibleFlags[nextIdx];
        if (target) jumpToFlag(target.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeFlagId, handleToggleAnchor, handleToggleLoop, handleUndo, jumpToFlag, visibleFlags]);

  const handlePreset = (preset: AuditionPreset) => {
    setActivePreset(preset);
    clock.setStemMix(computeAuditionPresetMix(preset, clock.stemMix.click));
  };

  if (isLoading) {
    return (
      <section className={styles.workbench}>
        <div className={styles.emptyMsg}>Loading BeatMap &amp; waveform peaks…</div>
      </section>
    );
  }

  if (!beatMap) {
    return (
      <section className={styles.workbench}>
        <div className={styles.headerBar}>
          <button type="button" onClick={onBackToTracks} className={styles.btn}>
            ← Tracks
          </button>
        </div>
        <div className={styles.emptyMsg}>No BeatMap found for {trackId}.</div>
      </section>
    );
  }

  const isAdaptive = beatMap.gridInfo.chosenMode === 'adaptive-tempo';
  const baseBpm = beatMap.gridInfo.snappedBpm ?? beatMap.gridInfo.medianBpm ?? 120;
  const curve = beatMap.localBpmCurve1Hz;
  const bpmMin = curve.length > 0 ? Math.min(...curve) : baseBpm;
  const bpmMax = curve.length > 0 ? Math.max(...curve) : baseBpm;
  const targetBpm = Math.max(1, Math.round(baseBpm * clock.playbackRate));
  const ratePct = Math.round(clock.playbackRate * 100);
  const sepRunning = activeJob?.stage === 'separate-stems' && activeJob.status === 'running';
  const sepPct = sepRunning ? Math.round(activeJob.progress01 * 100) : 0;
  const isTrackLoading = Boolean(clock.backingLoadProgress?.isLoading);

  const modes: ReadonlyArray<{ value: BeatMapModeOverride; label: string }> = [
    { value: 'auto', label: 'Auto' },
    { value: 'constant-grid', label: 'Constant' },
    { value: 'adaptive-tempo', label: 'Adaptive' },
  ];

  const handleCandidateClick = (bpm: number, octaveFactor: number) => {
    const octaveMode: BeatMapOctaveMode =
      octaveFactor <= 0.6 ? 'half' : octaveFactor >= 1.8 ? 'double' : 'auto';
    if (octaveMode !== 'auto') {
      void runResolve({ octaveMode, bpmHint: bpm }, `Tempo → ${bpm.toFixed(1)} BPM`);
    } else {
      void runResolve({ octaveMode: 'auto', bpmHint: bpm }, `Tempo prior → ${bpm.toFixed(1)} BPM`);
    }
  };

  return (
    <section className={styles.workbench} aria-label="Click Approval Workbench">
      {/* 1. Header Bar */}
      <div className={styles.headerBar}>
        <div className={styles.headerLeft}>
          <button type="button" onClick={onBackToTracks} className={styles.btn}>
            ← Tracks
          </button>
          <div className={styles.titleGroup}>
            <div className={styles.titleRow}>
              <h1 className={styles.title}>{manifest?.title ?? trackId}</h1>
              <span
                className={`${styles.pill} ${
                  beatMap.status === 'approved' ? styles.pillApproved : styles.pillDraft
                }`}
              >
                {beatMap.status === 'approved' ? 'APPROVED' : 'DRAFT'} r{beatMap.revision}
              </span>
              {lastSolveMs !== null && (
                <span className={styles.solveMeta}>Drift-Guard · {lastSolveMs.toFixed(1)} ms</span>
              )}
            </div>
            <p className={styles.subtitle}>
              {manifest?.artist ? `${manifest.artist} · ` : ''}
              {formatTime(beatMap.durationSec)} ·{' '}
              {hasNoDrums ? 'Drumless ready' : sepRunning ? `Separating stems ${sepPct}%` : 'Original only'}
            </p>
          </div>
        </div>

        <div className={styles.headerActions}>
          <div className={styles.segmented} role="group" aria-label="Solver mode">
            {modes.map((m) => (
              <button
                key={m.value}
                type="button"
                disabled={isResolving}
                aria-pressed={beatMap.solverKnobs.modeOverride === m.value}
                onClick={() => void runResolve({ modeOverride: m.value }, `Mode → ${m.label}`)}
                className={`${styles.segBtn} ${
                  beatMap.solverKnobs.modeOverride === m.value ? styles.segBtnActive : ''
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
          {isDirty && (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleSave('draft')}
              className={styles.btn}
            >
              Save Draft
            </button>
          )}
          <button
            type="button"
            disabled={!library.supportsLocalExtraction || (!hasNoDrums && !hasSource)}
            onClick={() =>
              void library.exportV51Wav(trackId, { accentDownbeat: false }).then((files) => {
                if (files.length > 0) showToast(`Exported ${files.length} V51 WAV files`);
              })
            }
            className={styles.btn}
          >
            Export V51 WAV
          </button>
          <button
            type="button"
            disabled={isSaving}
            onClick={() => void handleSave('approved')}
            className={`${styles.btn} ${styles.btnApprove}`}
          >
            {isSaving ? 'Saving…' : 'Approve & Practice →'}
          </button>
        </div>
      </div>

      {/* 2. Secondary Solver Strip */}
      <div className={styles.solverStrip}>
        <div className={styles.solverGroup}>
          <span className={styles.mutedLabel}>Tempo:</span>
          <span className={styles.bpmSummary}>
            {isAdaptive
              ? `~${baseBpm.toFixed(1)} BPM (${Math.round(bpmMin)}–${Math.round(bpmMax)})`
              : `${baseBpm.toFixed(1)} BPM (locked)`}
          </span>
          {beatMap.tempoCandidates.slice(0, 4).map((c) => {
            const isNear = Math.abs(c.bpm - baseBpm) < 1.5;
            return (
              <button
                key={`${c.bpm}-${c.octaveFactor}`}
                type="button"
                disabled={isResolving}
                onClick={() => handleCandidateClick(c.bpm, c.octaveFactor)}
                className={`${styles.chip} ${styles.chipMono} ${isNear ? styles.chipActive : ''}`}
              >
                {c.label}
              </button>
            );
          })}
        </div>

        <div className={styles.solverGroup}>
          <button
            type="button"
            aria-pressed={!pinMode}
            onClick={() => setPinMode(false)}
            className={`${styles.chip} ${!pinMode ? styles.chipActive : ''}`}
          >
            Click: Seek
          </button>
          <button
            type="button"
            aria-pressed={pinMode}
            onClick={() => setPinMode(true)}
            className={`${styles.chip} ${pinMode ? styles.chipActive : ''}`}
          >
            Pin Mode
          </button>
          <button
            type="button"
            aria-expanded={adjustOpen}
            onClick={() => setAdjustOpen((open) => !open)}
            className={styles.btn}
          >
            {adjustOpen ? 'Adjust ▴' : 'Adjust ▾'}
          </button>
        </div>
      </div>

      {/* Collapsible Adjust Drawer (Option A) */}
      {adjustOpen && (
        <div className={styles.adjustDrawer}>
          <div className={styles.adjustGroup}>
            <span className={styles.mutedLabel}>Offset:</span>
            <button
              type="button"
              onClick={() => handleNudgeOffset(-5)}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              −5 ms
            </button>
            <span className={styles.offsetReadout}>
              {beatMap.globalOffsetMs > 0 ? '+' : ''}
              {Math.round(beatMap.globalOffsetMs)} ms
            </span>
            <button
              type="button"
              onClick={() => handleNudgeOffset(5)}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              +5 ms
            </button>
          </div>

          <label className={styles.adjustGroup}>
            <span className={styles.mutedLabel}>Stiffness</span>
            <input
              type="range"
              min={40}
              max={280}
              step={10}
              value={beatMap.solverKnobs.stiffness}
              onChange={(e) =>
                void runResolve({ stiffness: Number(e.target.value) }, 'Updated stiffness')
              }
              className={styles.slider}
            />
            <span className={styles.solveMeta}>{beatMap.solverKnobs.stiffness}</span>
          </label>

          <div
            className={`${styles.adjustGroup} ${
              !clock.accentDownbeat ? styles.adjustGroupMuted : ''
            }`}
          >
            <span className={styles.mutedLabel}>Meter:</span>
            <select
              aria-label="Meter override"
              disabled={!clock.accentDownbeat || isResolving}
              value={String(beatMap.solverKnobs.meterOverride)}
              onChange={(e) => {
                const raw = e.target.value;
                const val: BeatMapMeterOverride =
                  raw === 'auto' ? 'auto' : (Number(raw) as BeatMapMeterOverride);
                void runResolve({ meterOverride: val }, `Meter → ${raw}`);
              }}
              className={styles.select}
            >
              {METER_OPTIONS.map((m) => (
                <option key={String(m)} value={String(m)}>
                  {m === 'auto' ? `Auto (${beatMap.downbeatInfo.meter}/4)` : `${m}/4`}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!clock.accentDownbeat || isResolving}
              title="Shift Beat 1 left"
              onClick={() =>
                void runResolve(
                  { downbeatPhaseOffset: beatMap.solverKnobs.downbeatPhaseOffset - 1 },
                  'Shifted Beat 1 left',
                )
              }
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              ←
            </button>
            <button
              type="button"
              disabled={!clock.accentDownbeat || isResolving}
              title="Shift Beat 1 right"
              onClick={() =>
                void runResolve(
                  { downbeatPhaseOffset: beatMap.solverKnobs.downbeatPhaseOffset + 1 },
                  'Shifted Beat 1 right',
                )
              }
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              →
            </button>
            {!clock.accentDownbeat && (
              <span className={styles.mutedLabel}>(enable Accent Beat 1)</span>
            )}
          </div>

          <div className={styles.adjustRight}>
            <button
              type="button"
              disabled={isResolving}
              onClick={() => {
                const t = clock.trackTimeSec;
                const nextSplits = [...beatMap.sectionSplits, { timeSec: t }].sort(
                  (a, b) => a.timeSec - b.timeSec,
                );
                void runResolve(
                  { sectionSplits: nextSplits },
                  `Added section split at ${formatTime(t, true)}`,
                );
              }}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              Split Section
            </button>
            <button
              type="button"
              disabled={isResolving}
              onClick={handleTapBpm}
              className={`${styles.btn} ${styles.btnSmall}`}
              title="Tap 4–8 beats to set a soft ±14% tempo prior"
            >
              Tap BPM{tapTimestamps.length > 0 && tapTimestamps.length < 4 ? ` (${tapTimestamps.length}/4)` : ''}
            </button>
            <button
              type="button"
              disabled={undoStack.length === 0}
              onClick={handleUndo}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              Undo
            </button>
            <button
              type="button"
              disabled={beatMap.anchors.length === 0 || isResolving}
              onClick={() => void runResolve({ anchors: [] }, 'Cleared pinned anchors')}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              Clear Pins
            </button>
          </div>
        </div>
      )}

      {/* 3. Main Body */}
      <div className={styles.mainBody}>
        {isTrackLoading && clock.backingLoadProgress && (
          <div className={styles.loadBar} role="progressbar">
            <div className={styles.progressTrack}>
              <div
                className={styles.progressFill}
                style={{ width: `${Math.round(Math.max(2, clock.backingLoadProgress.progress01 * 100))}%` }}
              />
            </div>
            <span>
              {clock.backingLoadProgress.phase}{' '}
              {Math.round(clock.backingLoadProgress.progress01 * 100)}%
            </span>
          </div>
        )}

        {/* Flagged-regions chip strip */}
        <div className={styles.flagBar}>
          <span className={styles.mutedLabel}>Flags:</span>
          {visibleFlags.length === 0 ? (
            <span className={`${styles.pill} ${styles.pillApproved}`}>No active flags</span>
          ) : (
            visibleFlags.map((flag) => (
              <button
                key={flag.id}
                type="button"
                onClick={() => jumpToFlag(flag.id)}
                title={flag.reason}
                className={`${styles.chip} ${
                  activeFlagId === flag.id
                    ? styles.chipActive
                    : flag.severity !== 'info'
                      ? styles.chipWarning
                      : ''
                }`}
              >
                {flag.kind.replace(/_/g, ' ')} · {formatTime(flag.startSec)}
              </button>
            ))
          )}
          <label className={styles.flagCheck}>
            <input
              type="checkbox"
              checked={showDownbeatFlags}
              onChange={(e) => setShowDownbeatFlags(e.target.checked)}
            />
            Show bar/downbeat warnings
          </label>
        </div>

        {/* Waveform & Tempo Sparkline Card */}
        <div className={styles.canvasCard}>
          <div className={styles.canvasHeader}>
            <span className={styles.canvasTitle}>Tempo curve &amp; waveform</span>
            <div className={styles.adjustGroup}>
              <span className={styles.solveMeta}>
                View: {formatTime(viewWindow.startSec)} – {formatTime(viewWindow.endSec)}
              </span>
              <button
                type="button"
                aria-label="Zoom out waveform"
                onClick={() => {
                  const span = viewWindow.endSec - viewWindow.startSec;
                  const center = (viewWindow.startSec + viewWindow.endSec) / 2;
                  setViewWindow(
                    clampViewWindow(center - span, center + span, beatMap.durationSec),
                  );
                }}
                className={`${styles.btn} ${styles.btnSmall}`}
              >
                −
              </button>
              <button
                type="button"
                onClick={() => setViewWindow({ startSec: 0, endSec: beatMap.durationSec })}
                className={`${styles.btn} ${styles.btnSmall}`}
              >
                Fit
              </button>
              <button
                type="button"
                aria-label="Zoom in waveform"
                onClick={() => {
                  const half = (viewWindow.endSec - viewWindow.startSec) * 0.25;
                  const center = Math.max(
                    viewWindow.startSec,
                    Math.min(
                      viewWindow.endSec,
                      clock.trackTimeSec || (viewWindow.startSec + viewWindow.endSec) / 2,
                    ),
                  );
                  setViewWindow(
                    clampViewWindow(center - half, center + half, beatMap.durationSec),
                  );
                }}
                className={`${styles.btn} ${styles.btnSmall}`}
              >
                +
              </button>
            </div>
          </div>

          <WaveformBeatCanvas
            beatMap={beatMap}
            peaks={peaks}
            visibleFlags={visibleFlags}
            activeFlagId={activeFlagId}
            viewWindow={viewWindow}
            playheadSec={clock.trackTimeSec}
            loopStartSec={loopBoundsSec.startSec}
            loopEndSec={loopBoundsSec.endSec}
            accentDownbeat={clock.accentDownbeat}
            pinMode={pinMode}
            onSeek={(t) => clock.seek(t)}
            onToggleAnchor={handleToggleAnchor}
            onDeleteAnchor={handleDeleteAnchor}
            onChangeViewWindow={setViewWindow}
          />

          <div className={styles.canvasFooter}>
            <span>
              {pinMode
                ? 'Pin Mode: Click = pin/remove anchor · Shift+Click = seek'
                : 'Click = seek · Double-click = pin/remove anchor · Right-click anchor = delete'}
            </span>
            <div className={styles.monoStats}>
              <span>Pins: {beatMap.anchors.length}</span>
              <span>Splits: {beatMap.sectionSplits.length}</span>
              <span>{formatTime(clock.trackTimeSec, true)}</span>
            </div>
          </div>
        </div>

        {toast && (
          <div className={`${styles.toast} ${toast.isError ? styles.toastError : ''}`} role="status">
            <span>{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* 4. Bottom Docked Audition Mixer & Transport */}
      <div className={styles.mixerDock}>
        <div className={styles.transportRow}>
          <div className={styles.solverGroup}>
            <button
              type="button"
              disabled={isTrackLoading}
              onClick={clock.toggle}
              className={`${styles.btn} ${styles.btnPrimary}`}
            >
              {clock.isRunning ? '■ Stop' : '▶ Play'}
            </button>
            <button
              type="button"
              aria-pressed={clock.loopRange !== null}
              onClick={handleToggleLoop}
              className={`${styles.btn} ${clock.loopRange !== null ? styles.btnPrimary : ''}`}
            >
              {clock.loopRange !== null ? 'Loop On' : 'Loop Off'}
            </button>
            <div className={styles.speedControl}>
              <button
                type="button"
                onClick={() => clock.setPlaybackRate((targetBpm - 5) / baseBpm)}
                className={`${styles.btn} ${styles.btnSmall}`}
                aria-label="Decrease audition BPM by 5"
              >
                −5
              </button>
              <span className={styles.speedValue}>
                {isAdaptive ? '~' : ''}
                {targetBpm}
              </span>
              <button
                type="button"
                onClick={() => clock.setPlaybackRate(1)}
                className={`${styles.chip} ${styles.chipMono} ${ratePct !== 100 ? styles.chipActive : ''}`}
                title="Reset speed to 100%"
              >
                {ratePct}%
              </button>
              <button
                type="button"
                onClick={() => clock.setPlaybackRate((targetBpm + 5) / baseBpm)}
                className={`${styles.btn} ${styles.btnSmall}`}
                aria-label="Increase audition BPM by 5"
              >
                +5
              </button>
            </div>
          </div>

          <div className={styles.solverGroup}>
            <span className={styles.mutedLabel}>Audition:</span>
            <button
              type="button"
              disabled={!hasSource}
              onClick={() => handlePreset('orig')}
              className={`${styles.chip} ${activePreset === 'orig' ? styles.chipActive : ''}`}
            >
              Orig + Click
            </button>
            <button
              type="button"
              disabled={!hasNoDrums}
              title={sepRunning ? `Preparing drumless ${sepPct}%…` : undefined}
              onClick={() => handlePreset('drumless')}
              className={`${styles.chip} ${activePreset === 'drumless' ? styles.chipActive : ''}`}
            >
              {sepRunning ? `Drumless (${sepPct}%)` : 'Drumless + Click'}
            </button>
            <button
              type="button"
              disabled={!hasDrums}
              onClick={() => handlePreset('drums')}
              className={`${styles.chip} ${activePreset === 'drums' ? styles.chipActive : ''}`}
            >
              Drums + Click
            </button>
          </div>
        </div>

        <div className={styles.fadersRow}>
          <div className={styles.fadersGroup}>
            <label className={styles.faderLabel}>
              Original
              <input
                type="range"
                min={0}
                max={1.25}
                step={0.05}
                disabled={!hasSource}
                value={clock.stemMix.original}
                onChange={(e) => clock.setStemMix({ original: Number(e.target.value) })}
                className={styles.slider}
              />
            </label>
            <label className={styles.faderLabel}>
              Drumless
              <input
                type="range"
                min={0}
                max={1.25}
                step={0.05}
                disabled={!hasNoDrums}
                value={clock.stemMix.noDrums}
                onChange={(e) => clock.setStemMix({ noDrums: Number(e.target.value) })}
                className={styles.slider}
              />
            </label>
            <label className={styles.faderLabel}>
              Drums
              <input
                type="range"
                min={0}
                max={1.25}
                step={0.05}
                disabled={!hasDrums}
                value={clock.stemMix.drums}
                onChange={(e) => clock.setStemMix({ drums: Number(e.target.value) })}
                className={styles.slider}
              />
            </label>
            <label className={styles.faderLabel}>
              Click
              <input
                type="range"
                min={0}
                max={1.25}
                step={0.05}
                value={clock.stemMix.click}
                onChange={(e) => clock.setStemMix({ click: Number(e.target.value) })}
                className={styles.slider}
              />
            </label>
          </div>

          <div className={styles.fadersGroup}>
            <label className={styles.checkLabel}>
              <input
                type="checkbox"
                checked={clock.accentDownbeat}
                onChange={(e) => clock.setAccentDownbeat(e.target.checked)}
              />
              Accent Beat 1
            </label>
            <label className={styles.faderLabel}>
              <input
                type="checkbox"
                checked={clock.muteInFlaggedSilence}
                onChange={(e) => clock.setMuteInFlaggedSilence(e.target.checked)}
              />
              Mute in silence
            </label>
            <label className={styles.faderLabel}>
              Count-in
              <select
                aria-label="Count-in bars"
                value={countInBars}
                onChange={(e) => setCountInBars(Number(e.target.value) as 0 | 1 | 2)}
                className={styles.select}
              >
                <option value={0}>0</option>
                <option value={1}>1 bar</option>
                <option value={2}>2 bars</option>
              </select>
            </label>
          </div>
        </div>
      </div>
    </section>
  );
}
