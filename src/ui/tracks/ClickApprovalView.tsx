import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BeatMapFlagKind,
  BeatMapFlagReviewStatus,
  BeatMapMeterOverride,
  BeatMapModeOverride,
  BeatMapOctaveMode,
  BeatMapV1,
} from '../../core/clock';
import {
  addUserFlag,
  computeAuditionPresetMix,
  computeFlagZoomWindow,
  computeTapBpm,
  deleteAnchorNear,
  deleteUserFlag,
  filterVisibleFlags,
  formatFlagKindLabel,
  formatMeterOptionLabel,
  getFlagReviewStatus,
  hasWarningFlags,
  mergeFlagAnnotations,
  setBeatAsDownbeatAnchor,
  setFlagReviewStatus,
  toggleAnchorList,
  updateFlagBounds,
  upsertDraggedBeatAnchor,
  zoomViewWindow,
  type AuditionPreset,
  type ViewWindow,
  type WaveformToolMode,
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
const FLAG_KIND_OPTIONS: readonly BeatMapFlagKind[] = [
  'user_note',
  'tempo_change',
  'tempo_jump',
  'low_confidence',
  'octave_ambiguity',
  'phase_mismatch',
  'downbeat_uncertainty',
  'intro_silence',
  'trailing_silence',
];

function formatTime(sec: number, tenths = false): string {
  const isNeg = Number.isFinite(sec) && sec < -0.05;
  const s = Math.max(0, Number.isFinite(sec) ? Math.abs(sec) : 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  const sign = isNeg ? '-' : '';
  if (tenths) {
    return `${sign}${m}:${r.toFixed(1).padStart(4, '0')}`;
  }
  return `${sign}${m}:${String(Math.floor(r)).padStart(2, '0')}`;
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

  const [helpEnabled, setHelpEnabled] = useState(false);
  const [fineTuneOpen, setFineTuneOpen] = useState(false);
  const [toolMode, setToolMode] = useState<WaveformToolMode>('seek');
  const [showAllFlags, setShowAllFlags] = useState(false);
  const [flagComposerOpen, setFlagComposerOpen] = useState(false);
  const [newFlagKind, setNewFlagKind] = useState<BeatMapFlagKind>('user_note');
  const [newFlagReason, setNewFlagReason] = useState('');
  const [activeFlagId, setActiveFlagId] = useState<string | null>(null);
  const [viewWindow, setViewWindow] = useState<ViewWindow>({ startSec: 0, endSec: 60 });
  const [undoStack, setUndoStack] = useState<readonly BeatMapV1[]>([]);
  const [activePreset, setActivePreset] = useState<AuditionPreset>('drumless');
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
        setFineTuneOpen(hasWarningFlags(bm.flaggedRegions));
        clockRef.current.setCountInBars(bm.solverKnobs.defaultClickStyle.countInBars);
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
        const mergedResolved: BeatMapV1 = {
          ...resolved,
          flaggedRegions: mergeFlagAnnotations(prev.flaggedRegions, resolved.flaggedRegions),
        };
        applyResolvedBeatMap(prev, mergedResolved, label);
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
              countInBars: clockRef.current.countInBars,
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
    [beatMap, isSaving, library, onApprovedAndPractice, showToast],
  );

  const visibleFlags = useMemo(() => {
    if (!beatMap) return [];
    return filterVisibleFlags(beatMap.flaggedRegions, clock.accentDownbeat, showAllFlags);
  }, [beatMap, clock.accentDownbeat, showAllFlags]);

  const hiddenFlagCount = useMemo(() => {
    if (!beatMap) return 0;
    return Math.max(0, beatMap.flaggedRegions.length - visibleFlags.length);
  }, [beatMap, visibleFlags.length]);

  const activeFlag = useMemo(() => {
    if (!activeFlagId) return null;
    return visibleFlags.find((f) => f.id === activeFlagId) ?? null;
  }, [activeFlagId, visibleFlags]);

  const applyLocalFlagEdit = useCallback(
    (prev: BeatMapV1, nextFlags: BeatMapV1['flaggedRegions'], label: string) => {
      const next: BeatMapV1 = { ...prev, flaggedRegions: nextFlags };
      setUndoStack((stack) => [...stack.slice(-(MAX_UNDO - 1)), prev]);
      setBeatMap(next);
      setIsDirty(true);
      void clockRef.current.updateActiveTrackBeatMap(next);
      showToast(label);
    },
    [showToast],
  );

  const handleSetFlagStatus = useCallback(
    (flagId: string, status: BeatMapFlagReviewStatus) => {
      if (!beatMap) return;
      const nextFlags = setFlagReviewStatus(beatMap.flaggedRegions, flagId, status);
      const label =
        status === 'approved'
          ? 'Approved flag'
          : status === 'dismissed'
            ? 'Dismissed flag'
            : 'Reopened flag';
      applyLocalFlagEdit(beatMap, nextFlags, label);
      if (status !== 'open' && !showAllFlags) {
        const remaining = filterVisibleFlags(nextFlags, clock.accentDownbeat, showAllFlags);
        const curIdx = visibleFlags.findIndex((f) => f.id === flagId);
        if (remaining.length === 0) {
          setActiveFlagId(null);
        } else {
          const nextIdx = Math.min(Math.max(0, curIdx), remaining.length - 1);
          setActiveFlagId(remaining[nextIdx]?.id ?? null);
        }
      }
    },
    [applyLocalFlagEdit, beatMap, clock.accentDownbeat, showAllFlags, visibleFlags],
  );

  const handleDeleteFlag = useCallback(
    (flagId: string) => {
      if (!beatMap) return;
      const nextFlags = deleteUserFlag(beatMap.flaggedRegions, flagId);
      applyLocalFlagEdit(beatMap, nextFlags, 'Deleted custom flag');
      if (activeFlagId === flagId) {
        setActiveFlagId(null);
      }
    },
    [activeFlagId, applyLocalFlagEdit, beatMap],
  );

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
    },
    [beatMap, visibleFlags],
  );

  const stepFlag = useCallback(
    (delta: 1 | -1) => {
      if (visibleFlags.length === 0) return;
      const curIdx = visibleFlags.findIndex((f) => f.id === activeFlagId);
      const nextIdx =
        curIdx < 0
          ? delta === 1
            ? 0
            : visibleFlags.length - 1
          : (curIdx + delta + visibleFlags.length) % visibleFlags.length;
      const target = visibleFlags[nextIdx];
      if (target) jumpToFlag(target.id);
    },
    [activeFlagId, jumpToFlag, visibleFlags],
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

  const handleSetLoopRange = useCallback(
    (startSec: number, endSec: number, reason: 'create' | 'resize') => {
      const tl = clockRef.current.backingTimeline;
      if (!tl) return;
      const startBeat = tl.getBeatAtTimeSec(startSec);
      const endBeat = tl.getBeatAtTimeSec(endSec);
      if (!(endBeat > startBeat)) return;
      clockRef.current.setLoop({ startBeat, endBeat });
      const curSec = clockRef.current.trackTimeSec;
      if (curSec < startSec || curSec > endSec) {
        clockRef.current.seek(startSec);
      }

      if (reason === 'resize' && activeFlagId && beatMap) {
        const exists = beatMap.flaggedRegions.some((f) => f.id === activeFlagId);
        if (exists) {
          const nextFlags = updateFlagBounds(
            beatMap.flaggedRegions,
            activeFlagId,
            startSec,
            endSec,
            beatMap.durationSec,
          );
          if (nextFlags !== beatMap.flaggedRegions) {
            applyLocalFlagEdit(
              beatMap,
              nextFlags,
              `Updated flag bounds · ${formatTime(startSec)}–${formatTime(endSec)}`,
            );
          }
        }
      } else if (reason === 'create') {
        setActiveFlagId(null);
      }
    },
    [activeFlagId, applyLocalFlagEdit, beatMap],
  );

  const handleMoveBeat = useCallback(
    (beatIndex: number, origTimeSec: number, newTimeSec: number) => {
      if (!beatMap) return;
      const anchors = upsertDraggedBeatAnchor(beatMap.anchors, origTimeSec, newTimeSec, beatIndex);
      const deltaMs = Math.round((newTimeSec - origTimeSec) * 1000);
      const sign = deltaMs > 0 ? '+' : '';
      void runResolve({ anchors }, `Shifted beat ${sign}${deltaMs} ms`);
    },
    [beatMap, runResolve],
  );

  const handleSetBeatDownbeat = useCallback(
    (beatIndex: number, timeSec: number, mode: 'replace' | 'add') => {
      if (!beatMap) return;
      const anchors = setBeatAsDownbeatAnchor(beatMap.anchors, timeSec, beatIndex, mode);
      if (!clockRef.current.accentDownbeat) {
        clockRef.current.setAccentDownbeat(true);
      }
      const label =
        mode === 'replace'
          ? `Set Beat 1 at ${formatTime(timeSec, true)} (propagated)`
          : `Reset Beat 1 from ${formatTime(timeSec, true)}`;
      void runResolve({ anchors, downbeatPhaseOffset: 0 }, label);
    },
    [beatMap, runResolve],
  );

  const findNearestBeatToPlayhead = useCallback(() => {
    if (!beatMap || beatMap.beats.length === 0) return null;
    const t = clockRef.current.trackTimeSec;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < beatMap.beats.length; i += 1) {
      const d = Math.abs(beatMap.beats[i]!.timeSec - t);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return { beatIndex: bestIdx, timeSec: beatMap.beats[bestIdx]!.timeSec };
  }, [beatMap]);

  const handleAddUserFlag = useCallback(() => {
    if (!beatMap) return;
    const startSec =
      loopBoundsSec.startSec !== null ? loopBoundsSec.startSec : clockRef.current.trackTimeSec;
    const endSec =
      loopBoundsSec.endSec !== null
        ? loopBoundsSec.endSec
        : Math.min(beatMap.durationSec, startSec + 8);
    const result = addUserFlag(
      beatMap.flaggedRegions,
      { startSec, endSec, kind: newFlagKind, reason: newFlagReason },
      beatMap.durationSec,
    );
    if (!result) {
      showToast('Select a range at least 0.25 s long to add a flag.', true);
      return;
    }
    applyLocalFlagEdit(
      beatMap,
      result.flags,
      `Added flag: ${result.created.reason} · ${formatTime(result.created.startSec)}`,
    );
    setActiveFlagId(result.created.id);
    setFlagComposerOpen(false);
    setNewFlagKind('user_note');
    setNewFlagReason('');
  }, [
    applyLocalFlagEdit,
    beatMap,
    loopBoundsSec.endSec,
    loopBoundsSec.startSec,
    newFlagKind,
    newFlagReason,
    showToast,
  ]);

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

  // Keyboard shortcuts: Space, L, P, [, ], ?, Cmd/Ctrl+Z.
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (shouldIgnoreShortcut(ev.target)) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') {
        ev.preventDefault();
        handleUndo();
        return;
      }
      if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key === '?') {
        ev.preventDefault();
        setHelpEnabled((prev) => !prev);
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
      } else if (k === '1') {
        const nearest = findNearestBeatToPlayhead();
        if (nearest) {
          ev.preventDefault();
          handleSetBeatDownbeat(nearest.beatIndex, nearest.timeSec, 'replace');
        }
      } else if (ev.key === '[' || ev.key === ']') {
        if (visibleFlags.length === 0) return;
        ev.preventDefault();
        stepFlag(ev.key === ']' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    findNearestBeatToPlayhead,
    handleSetBeatDownbeat,
    handleToggleAnchor,
    handleToggleLoop,
    handleUndo,
    stepFlag,
    visibleFlags.length,
  ]);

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
    { value: 'constant-grid', label: 'Studio Grid' },
    { value: 'adaptive-tempo', label: 'Live Tempo' },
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
      {/* Zone 1: Document Header */}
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
            </div>
            <p className={styles.subtitle}>
              {manifest?.artist ? `${manifest.artist} · ` : ''}
              {formatTime(beatMap.durationSec)} ·{' '}
              {hasNoDrums
                ? 'Drumless ready'
                : sepRunning
                  ? `Separating stems ${sepPct}%`
                  : 'Original only'}
            </p>
          </div>
        </div>

        <div className={styles.headerActions}>
          <button
            type="button"
            aria-pressed={helpEnabled}
            onClick={() => setHelpEnabled((prev) => !prev)}
            title="Toggle contextual help (?)"
            className={`${styles.btn} ${helpEnabled ? styles.btnPrimary : ''}`}
          >
            ? Help
          </button>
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

      {helpEnabled && (
        <div className={styles.helpBanner} role="note">
          <strong>30-Second Verify:</strong> 1. Press <kbd className={styles.kbd}>Space</kbd> to
          audition the click against the track &nbsp;→&nbsp; 2. Click amber flags below to jump &amp;
          loop tricky spots &nbsp;→&nbsp; 3. Hit <strong>Approve &amp; Practice</strong> when it
          locks in.
        </div>
      )}

      {/* Zone 2: Tempo & Click Setup */}
      <div className={styles.tempoZone}>
        <div className={styles.tempoPrimaryRow}>
          <div className={styles.controlGroup}>
            <div className={styles.segmented} role="group" aria-label="Tempo tracking mode">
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
            <span className={styles.bpmSummary}>
              {isAdaptive
                ? `~${baseBpm.toFixed(1)} BPM (${Math.round(bpmMin)}–${Math.round(bpmMax)})`
                : `${baseBpm.toFixed(1)} BPM`}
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

          <div className={styles.controlGroup}>
            <button
              type="button"
              aria-pressed={clock.accentDownbeat}
              onClick={() => clock.setAccentDownbeat(!clock.accentDownbeat)}
              className={`${styles.chip} ${clock.accentDownbeat ? styles.chipActive : ''}`}
            >
              Accent Beat 1
            </button>
            <button
              type="button"
              aria-expanded={fineTuneOpen}
              onClick={() => setFineTuneOpen((open) => !open)}
              className={styles.btn}
            >
              {fineTuneOpen ? 'Fine-tune ▴' : 'Fine-tune ▾'}
            </button>
          </div>
        </div>

        {helpEnabled && (
          <p className={styles.helpInline}>
            <strong>Studio Grid</strong> locks to one steady BPM (programmed or click-tracked songs).{' '}
            <strong>Live Tempo</strong> follows natural human push and pull. Use{' '}
            <strong>½× / 2×</strong> chips if the click feels twice as fast or half as slow.{' '}
            <strong>Accent Beat 1</strong> is off by default for uniform, unaccented clicks.
          </p>
        )}

        {fineTuneOpen && (
          <div className={styles.fineTuneDrawer}>
            <div className={styles.fineTuneGrid}>
              {/* Sub-group 1: Timing & Feel */}
              <div className={styles.fineTuneSection}>
                <span className={styles.sectionLabel}>Timing &amp; Feel</span>
                <div className={styles.fineTuneRow}>
                  <span className={styles.mutedLabel}>Offset</span>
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
                <div className={styles.fineTuneRow}>
                  <label className={styles.inlineSliderLabel}>
                    <span className={styles.mutedLabel}>Stiffness</span>
                    {helpEnabled && <span className={styles.hintTag}>Loose</span>}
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
                    {helpEnabled && <span className={styles.hintTag}>Rigid</span>}
                    <span className={styles.monoValue}>{beatMap.solverKnobs.stiffness}</span>
                  </label>
                  <button
                    type="button"
                    disabled={isResolving}
                    onClick={handleTapBpm}
                    className={`${styles.btn} ${styles.btnSmall}`}
                    title="Tap 4–8 beats to set a soft tempo prior"
                  >
                    Tap BPM
                    {tapTimestamps.length > 0 && tapTimestamps.length < 4
                      ? ` (${tapTimestamps.length}/4)`
                      : ''}
                  </button>
                </div>
              </div>

              {/* Sub-group 2: Bar & Meter */}
              <div className={styles.fineTuneSection}>
                <span className={styles.sectionLabel}>Bar &amp; Meter</span>
                {clock.accentDownbeat ? (
                  <div className={styles.fineTuneRow}>
                    <select
                      aria-label="Meter override"
                      disabled={isResolving}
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
                          {formatMeterOptionLabel(m, beatMap.downbeatInfo.meter)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={isResolving}
                      title="Mark nearest beat to playhead as Beat 1 and propagate across the whole song"
                      onClick={() => {
                        const nearest = findNearestBeatToPlayhead();
                        if (nearest) {
                          handleSetBeatDownbeat(nearest.beatIndex, nearest.timeSec, 'replace');
                        }
                      }}
                      className={`${styles.btn} ${styles.btnSmall}`}
                    >
                      Set Beat 1 at Playhead
                    </button>
                    <button
                      type="button"
                      disabled={isResolving}
                      title="Restart bar numbering at the beat nearest playhead (keeps earlier Beat 1 markers)"
                      onClick={() => {
                        const nearest = findNearestBeatToPlayhead();
                        if (nearest) {
                          handleSetBeatDownbeat(nearest.beatIndex, nearest.timeSec, 'add');
                        }
                      }}
                      className={`${styles.btn} ${styles.btnSmall}`}
                    >
                      Reset Beat 1 Here
                    </button>
                    <button
                      type="button"
                      disabled={isResolving}
                      title="Shift Beat 1 left"
                      onClick={() =>
                        void runResolve(
                          { downbeatPhaseOffset: beatMap.solverKnobs.downbeatPhaseOffset - 1 },
                          'Shifted Beat 1 left',
                        )
                      }
                      className={`${styles.btn} ${styles.btnSmall}`}
                    >
                      Shift Beat 1 ←
                    </button>
                    <button
                      type="button"
                      disabled={isResolving}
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
                  </div>
                ) : (
                  <div className={styles.fineTuneRow}>
                    <span className={styles.mutedLabel}>Meter &amp; Beat 1 hidden</span>
                    <button
                      type="button"
                      onClick={() => clock.setAccentDownbeat(true)}
                      className={`${styles.btn} ${styles.btnSmall}`}
                    >
                      Enable Accent Beat 1
                    </button>
                  </div>
                )}
              </div>

              {/* Sub-group 3: Playback Defaults */}
              <div className={styles.fineTuneSection}>
                <span className={styles.sectionLabel}>Playback Defaults</span>
                <div className={styles.fineTuneRow}>
                  <label className={styles.checkLabel}>
                    <input
                      type="checkbox"
                      checked={clock.muteInFlaggedSilence}
                      onChange={(e) => clock.setMuteInFlaggedSilence(e.target.checked)}
                    />
                    Mute in silence
                  </label>
                  <label className={styles.inlineSliderLabel}>
                    <span className={styles.mutedLabel}>Count-in</span>
                    <select
                      aria-label="Count-in bars"
                      value={clock.countInBars}
                      onChange={(e) => clock.setCountInBars(Number(e.target.value) as 0 | 1 | 2)}
                      className={styles.select}
                    >
                      <option value={0}>0 bars</option>
                      <option value={1}>1 bar</option>
                      <option value={2}>2 bars</option>
                    </select>
                  </label>
                </div>
              </div>
            </div>

            {helpEnabled && (
              <p className={styles.helpInline}>
                <strong>Offset</strong> nudges the entire click earlier/later if it consistently
                leads or drags. <strong>Stiffness</strong> controls how tightly Live Tempo smooths
                over fills (higher = steadier). <strong>Tap BPM</strong> only needs 4–8 taps to
                nudge the tempo estimate—no need to tap the whole song. <strong>Mute in silence</strong>{' '}
                silences clicks during intro/outro dead air.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Zone 3: Timeline & Flag Review */}
      <div className={styles.mainBody}>
        {isTrackLoading && clock.backingLoadProgress && (
          <div className={styles.loadBar} role="progressbar">
            <div className={styles.progressTrack}>
              <div
                className={styles.progressFill}
                style={{
                  width: `${Math.round(Math.max(2, clock.backingLoadProgress.progress01 * 100))}%`,
                }}
              />
            </div>
            <span>
              {clock.backingLoadProgress.phase}{' '}
              {Math.round(clock.backingLoadProgress.progress01 * 100)}%
            </span>
          </div>
        )}

        {/* Flag Review Strip */}
        <div className={styles.flagBar}>
          <span className={styles.mutedLabel}>Review spots:</span>
          {visibleFlags.length === 0 ? (
            <span className={`${styles.pill} ${styles.pillApproved}`}>
              {beatMap.flaggedRegions.length > 0 ? 'All flags reviewed' : 'No flagged spots'}
            </span>
          ) : (
            visibleFlags.map((flag) => {
              const status = getFlagReviewStatus(flag);
              const chipStateClass =
                activeFlagId === flag.id
                  ? styles.chipActive
                  : status === 'approved'
                    ? styles.chipApproved
                    : status === 'dismissed'
                      ? styles.chipDismissed
                      : flag.severity !== 'info'
                        ? styles.chipWarning
                        : '';
              return (
                <button
                  key={flag.id}
                  type="button"
                  onClick={() => jumpToFlag(flag.id)}
                  title={flag.reason}
                  className={`${styles.chip} ${chipStateClass}`}
                >
                  {status === 'approved' ? '✓ ' : ''}
                  {formatFlagKindLabel(flag.kind)} · {formatTime(flag.startSec)}
                </button>
              );
            })
          )}
          <div className={styles.flagBarRight}>
            <button
              type="button"
              aria-expanded={flagComposerOpen}
              onClick={() => setFlagComposerOpen((open) => !open)}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              + Add Flag
            </button>
            <label className={styles.flagCheck}>
              <input
                type="checkbox"
                checked={showAllFlags}
                onChange={(e) => setShowAllFlags(e.target.checked)}
              />
              {!showAllFlags && hiddenFlagCount > 0
                ? `Show all (${hiddenFlagCount} hidden)`
                : `Show all (${beatMap.flaggedRegions.length})`}
            </label>
          </div>
        </div>

        {flagComposerOpen && (
          <form
            className={styles.flagComposer}
            onSubmit={(e) => {
              e.preventDefault();
              handleAddUserFlag();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setFlagComposerOpen(false);
              }
            }}
          >
            <span className={styles.pill}>
              {loopBoundsSec.startSec !== null && loopBoundsSec.endSec !== null
                ? `Using loop: ${formatTime(loopBoundsSec.startSec)}–${formatTime(loopBoundsSec.endSec)}`
                : `Around playhead: ${formatTime(clock.trackTimeSec)}–${formatTime(Math.min(beatMap.durationSec, clock.trackTimeSec + 8))}`}
            </span>
            <select
              aria-label="Flag category"
              value={newFlagKind}
              onChange={(e) => setNewFlagKind(e.target.value as BeatMapFlagKind)}
              className={styles.select}
            >
              {FLAG_KIND_OPTIONS.map((k) => (
                <option key={k} value={k}>
                  {formatFlagKindLabel(k)}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={newFlagReason}
              onChange={(e) => setNewFlagReason(e.target.value)}
              placeholder="Note (e.g. tempo drags in bridge)…"
              className={styles.flagInput}
            />
            <button type="submit" className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSmall}`}>
              Add Flag
            </button>
            <button
              type="button"
              onClick={() => setFlagComposerOpen(false)}
              className={`${styles.btn} ${styles.btnSmall}`}
            >
              Cancel
            </button>
            {loopBoundsSec.startSec === null && (
              <span className={styles.hintTag}>Drag Loop Range on waveform to pick exact bounds</span>
            )}
          </form>
        )}

        {activeFlag && (() => {
          const activeStatus = getFlagReviewStatus(activeFlag);
          return (
            <div className={styles.activeFlagBar} role="region" aria-label="Selected flag details">
              <div className={styles.controlGroup}>
                <span
                  className={`${styles.pill} ${
                    activeStatus === 'approved'
                      ? styles.pillApproved
                      : activeStatus === 'dismissed'
                        ? styles.pillDismissed
                        : activeFlag.severity === 'info'
                          ? ''
                          : styles.pillDraft
                  }`}
                >
                  {formatFlagKindLabel(activeFlag.kind)}
                </span>
                {activeFlag.source === 'user' && (
                  <span className={`${styles.pill} ${styles.pillCustom}`}>Custom</span>
                )}
                {activeStatus === 'approved' && (
                  <span className={`${styles.pill} ${styles.pillApproved}`}>Approved</span>
                )}
                {activeStatus === 'dismissed' && (
                  <span className={`${styles.pill} ${styles.pillDismissed}`}>Dismissed</span>
                )}
                <span className={styles.monoValue}>
                  {formatTime(activeFlag.startSec)} – {formatTime(activeFlag.endSec)}
                </span>
                <span className={styles.flagReason}>{activeFlag.reason}</span>
              </div>
              <div className={styles.controlGroup}>
                {activeStatus === 'open' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => handleSetFlagStatus(activeFlag.id, 'approved')}
                      className={`${styles.btn} ${styles.btnApprove} ${styles.btnSmall}`}
                    >
                      ✓ Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSetFlagStatus(activeFlag.id, 'dismissed')}
                      className={`${styles.btn} ${styles.btnSmall}`}
                    >
                      Dismiss
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleSetFlagStatus(activeFlag.id, 'open')}
                    className={`${styles.btn} ${styles.btnSmall}`}
                  >
                    Reopen
                  </button>
                )}
                {activeFlag.source === 'user' && (
                  <button
                    type="button"
                    onClick={() => handleDeleteFlag(activeFlag.id)}
                    className={`${styles.btn} ${styles.btnDanger} ${styles.btnSmall}`}
                  >
                    Delete
                  </button>
                )}
                <button
                  type="button"
                  disabled={visibleFlags.length < 2}
                  onClick={() => stepFlag(-1)}
                  className={`${styles.btn} ${styles.btnSmall}`}
                >
                  Prev [
                </button>
                <button
                  type="button"
                  disabled={visibleFlags.length < 2}
                  onClick={() => stepFlag(1)}
                  className={`${styles.btn} ${styles.btnSmall}`}
                >
                  Next ]
                </button>
                <button
                  type="button"
                  disabled={clock.loopRange === null}
                  onClick={() => clock.setLoop(null)}
                  className={`${styles.btn} ${styles.btnSmall}`}
                >
                  Clear Loop
                </button>
              </div>
            </div>
          );
        })()}

        {helpEnabled && (
          <p className={styles.helpInline}>
            <strong>Amber flags</strong> mark spots worth checking (tempo shifts, dropouts, possible
            half/double-time). <strong>Approve</strong> or <strong>Dismiss</strong> each flag as you
            verify it, or add your own with <strong>+ Add Flag</strong> / <strong>+ Flag Loop</strong>.
            Toggle <strong>Show all</strong> to see approved, dismissed, and Beat 1 flags.
          </p>
        )}

        {/* Waveform Card */}
        <div className={styles.canvasCard}>
          <div className={styles.canvasHeader}>
            <div className={styles.controlGroup}>
              <div className={styles.segmented} role="group" aria-label="Waveform click tool">
                <button
                  type="button"
                  aria-pressed={toolMode === 'seek'}
                  onClick={() => setToolMode('seek')}
                  className={`${styles.segBtn} ${toolMode === 'seek' ? styles.segBtnActive : ''}`}
                >
                  Seek
                </button>
                <button
                  type="button"
                  aria-pressed={toolMode === 'loop'}
                  onClick={() => setToolMode('loop')}
                  className={`${styles.segBtn} ${toolMode === 'loop' ? styles.segBtnActive : ''}`}
                >
                  Loop Range
                </button>
                <button
                  type="button"
                  aria-pressed={toolMode === 'pin'}
                  onClick={() => setToolMode('pin')}
                  className={`${styles.segBtn} ${toolMode === 'pin' ? styles.segBtnActive : ''}`}
                >
                  Edit Beats
                </button>
              </div>
              {loopBoundsSec.startSec !== null && loopBoundsSec.endSec !== null && (
                <>
                  <button
                    type="button"
                    onClick={() => clock.setLoop(null)}
                    title="Clear active loop range"
                    className={`${styles.chip} ${styles.chipMono} ${styles.chipActive}`}
                  >
                    Loop: {formatTime(loopBoundsSec.startSec)}–{formatTime(loopBoundsSec.endSec)} ×
                  </button>
                  <button
                    type="button"
                    onClick={() => setFlagComposerOpen(true)}
                    className={`${styles.btn} ${styles.btnSmall}`}
                  >
                    + Flag Loop
                  </button>
                </>
              )}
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

            <div className={styles.controlGroup}>
              <span className={styles.monoValue}>
                View: {formatTime(viewWindow.startSec)} – {formatTime(viewWindow.endSec)}
              </span>
              <button
                type="button"
                aria-label="Zoom out waveform"
                onClick={() => {
                  const center = (viewWindow.startSec + viewWindow.endSec) / 2;
                  setViewWindow(zoomViewWindow(viewWindow, center, 2, beatMap.durationSec, 2));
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
                  const center = Math.max(
                    viewWindow.startSec,
                    Math.min(
                      viewWindow.endSec,
                      clock.trackTimeSec || (viewWindow.startSec + viewWindow.endSec) / 2,
                    ),
                  );
                  setViewWindow(zoomViewWindow(viewWindow, center, 0.5, beatMap.durationSec, 2));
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
            toolMode={toolMode}
            onSeek={(t) => clock.seek(t)}
            onSetLoopRange={handleSetLoopRange}
            onMoveBeat={handleMoveBeat}
            onSetBeatDownbeat={handleSetBeatDownbeat}
            onToggleAnchor={handleToggleAnchor}
            onDeleteAnchor={handleDeleteAnchor}
            onChangeViewWindow={setViewWindow}
          />

          {helpEnabled && (
            <div className={styles.canvasHelpStrip}>
              <div className={styles.legendRow}>
                <span className={styles.legendItem}>
                  <span className={`${styles.swatch} ${styles.swatchAccent}`} />
                  Tempo curve
                </span>
                <span className={styles.legendItem}>
                  <span className={`${styles.swatch} ${styles.swatchSuccess}`} />
                  Pinned anchor
                </span>
                <span className={styles.legendItem}>
                  <span className={`${styles.swatch} ${styles.swatchCustom}`} />
                  Section split
                </span>
                <span className={styles.legendItem}>
                  <span className={`${styles.swatch} ${styles.swatchWarning}`} />
                  Flagged region
                </span>
                <span className={styles.legendItem}>
                  <span className={`${styles.swatch} ${styles.swatchMuted}`} />
                  Silence / info
                </span>
              </div>
              <span>
                Drag in Seek mode (or Alt+Drag / middle-drag / bottom overview bar) to pan · Drag in
                Loop Range mode (or Shift+Drag in Seek mode) to set a loop · Drag loop edge tabs to
                resize (updates the selected flag&apos;s bounds too) · In Edit Beats mode, drag any
                beat line left/right to shift &amp; recompute everything after it (or drag green
                anchor diamonds in any mode) · Right-click a beat line to <strong>Set as Beat 1</strong>{' '}
                (or press <kbd className={styles.kbd}>1</kbd> at the playhead) or{' '}
                <strong>Reset Beat 1 from here</strong> · Scroll or pinch to zoom · Double-click to
                pin/unpin
              </span>
            </div>
          )}

          <div className={styles.canvasFooter}>
            <span>
              {toolMode === 'loop'
                ? 'Loop Range: drag across waveform to set a loop · Drag loop edges to resize (syncs selected flag) · Drag overview bar to pan'
                : toolMode === 'pin'
                  ? 'Edit Beats: drag any beat line left/right to shift everything after it · Right-click to set Beat 1 · Scroll to zoom'
                  : 'Seek: click to seek · Drag to pan · Shift+Drag to loop · Right-click beat to set Beat 1 · Double-click to pin'}
            </span>
            <div className={styles.monoStats}>
              <span>Pins: {beatMap.anchors.length}</span>
              <span>Splits: {beatMap.sectionSplits.length}</span>
              {lastSolveMs !== null && isDirty && (
                <span>Resolved in {lastSolveMs.toFixed(1)} ms</span>
              )}
              <span>
                {clock.trackTimeSec < -0.05
                  ? `Count-in ${formatTime(clock.trackTimeSec, true)}`
                  : formatTime(clock.trackTimeSec, true)}
              </span>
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

      {/* Zone 4: Audition Transport & Mix */}
      <div className={styles.mixerDock}>
        <div className={styles.transportRow}>
          <div className={styles.controlGroup}>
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

          <div className={styles.controlGroup}>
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
        </div>

        {helpEnabled && (
          <div className={styles.mixerHelp}>
            <p className={styles.helpInline}>
              Compare <strong>Orig + Click</strong> or <strong>Drums + Click</strong> first to
              confirm the click matches the real drummer, then switch to{' '}
              <strong>Drumless + Click</strong> to preview your practice track.
            </p>
            <div className={styles.shortcutStrip}>
              <span>
                <kbd className={styles.kbd}>Space</kbd> Play/Stop
              </span>
              <span>
                <kbd className={styles.kbd}>L</kbd> Loop
              </span>
              <span>
                <kbd className={styles.kbd}>P</kbd> Pin at playhead
              </span>
              <span>
                <kbd className={styles.kbd}>[</kbd> / <kbd className={styles.kbd}>]</kbd> Prev/Next
                flag
              </span>
              <span>
                <kbd className={styles.kbd}>⌘Z</kbd> Undo
              </span>
              <span>
                <kbd className={styles.kbd}>?</kbd> Help
              </span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
