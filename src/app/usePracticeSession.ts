import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getInstrumentGroup, resolveKitNote, type InstrumentGroupId } from '../core/kit';
import {
  ADAPTIVE_REF_MIN_HITS,
  IncrementalPhaseUnwrapper,
  buildDriftPhaseAnchors,
  buildTimingAnalysisFromQuantized,
  classifyTimingZone,
  computeAdaptivePctWithinMs,
  computeChartRangeMs,
  computeLiveDrift,
  computeMusicalBoundaries,
  computePctWithinMs,
  detectBarAlignment,
  detectSubdivision,
  evaluatePhaseOffsetMs,
  getTimingTargetPreset,
  quantizeHit,
  trimHitsToRecentWindow,
  type LiveDriftMetrics,
  type MusicalBoundary,
  type NoteTerminology,
  type QuantizedHit,
  type RawBeatHit,
  type SubdivisionGrid,
  type SubdivisionMode,
  type TimingAnalysis,
  type TimingReferenceMode,
  type TimingTargetPreset,
  type TimingTargetPresetId,
  type TimingZone,
} from '../core/timing';
import type { ClockControllerState } from './useClock';
import type { MidiSessionState } from './useMidiSession';
import {
  SESSION_SCHEMA_VERSION,
  createTakeId,
  encodeRawHitsToColumns,
  generateTakeTitle,
  type RollingWindowSec,
  type StoredTake,
  type TimeSignatureTuple,
} from '../core/storage';
import { usePlatform } from '../platform';
import { useWakeLock, type WakeLockState } from './useWakeLock';

const AUTO_SAVE_MIN_HITS = 4;

export interface UsePracticeSessionOptions {
  readonly onAutoSaveTake?: (take: StoredTake) => void;
}

export interface RecordedTakeHit {
  readonly id: number;
  readonly timestampMs: number;
  readonly arrivalPerfMs: number;
  readonly beatPosition: number;
  readonly bpmAtHit: number;
  readonly midiNote: number;
  readonly velocity7: number;
  readonly velocity14: number;
  readonly hiHatCc4: number | null;
}

export interface PracticeStripPoint {
  readonly id: number;
  readonly timestampMs: number;
  readonly errorMs: number;
  readonly errorPctOfSubdivision: number;
  readonly bpmAtHit: number;
  readonly gridBeatPosition: number;
  readonly velocity7: number;
  readonly groupId: InstrumentGroupId;
  readonly groupLabel: string;
  readonly padLabel: string;
  readonly zone: TimingZone;
  readonly isOutlier: boolean;
}

export interface PracticeSessionState {
  readonly targetPreset: TimingTargetPresetId;
  readonly setTargetPreset: (preset: TimingTargetPresetId) => void;
  readonly targetPresetConfig: TimingTargetPreset;
  readonly subdivisionMode: SubdivisionMode;
  readonly setSubdivisionMode: (mode: SubdivisionMode) => void;
  readonly adaptivePlacement: boolean;
  readonly setAdaptivePlacement: (enabled: boolean) => void;
  readonly timingReference: TimingReferenceMode;
  readonly setTimingReference: (mode: TimingReferenceMode) => void;
  readonly minVelocity: number;
  readonly setMinVelocity: (velocity: number) => void;
  readonly flamMaxGapMs: number;
  readonly setFlamMaxGapMs: (gapMs: number) => void;
  readonly countInEnabled: boolean;
  readonly setCountInEnabled: (enabled: boolean) => void;
  readonly showHitStrip: boolean;
  readonly setShowHitStrip: (show: boolean) => void;
  readonly showLiveNotation: boolean;
  readonly setShowLiveNotation: (show: boolean) => void;
  readonly terminology: NoteTerminology;
  readonly setTerminology: (terminology: NoteTerminology) => void;
  readonly rollingWindowSec: RollingWindowSec;
  readonly setRollingWindowSec: (windowSec: RollingWindowSec) => void;
  readonly isCountingIn: boolean;
  readonly displayBar: number | null;
  readonly analysis: TimingAnalysis;
  readonly liveDrift: LiveDriftMetrics;
  readonly pocketWithinPct: number;
  readonly pocketCenterMs: number;
  readonly liveNotationHits: readonly QuantizedHit[];
  readonly chartRangeMs: number;
  readonly musicalBoundaries: readonly MusicalBoundary[];
  readonly stripPoints: readonly PracticeStripPoint[];
  readonly lastQuantizedHit: QuantizedHit | null;
  readonly totalRecordedHits: number;
  readonly excludedHitCount: number;
  readonly stopTimeMs: number | null;
  readonly wakeLock: WakeLockState;
  readonly currentTakeId: string;
  readonly activeBeatMapKey: string | null;
  readonly getTakeBeatAtTimeMs: (perfMs: number) => {
    readonly takeBeatPosition: number;
    readonly beatDurationMs: number;
    readonly beatsPerBar: number;
    readonly isRunning: boolean;
  };
  readonly buildStoredTakeSnapshot: () => StoredTake | null;
  readonly clearTake: () => void;
  readonly buildDebugReport: () => string;
}

function round2(value: number): number {
  const r = Math.round(value * 100) / 100;
  return r === 0 ? 0 : r;
}

function round4(value: number): number {
  const r = Math.round(value * 10000) / 10000;
  return r === 0 ? 0 : r;
}

function summarizeDeltas(deltas: readonly number[]): {
  count: number;
  min: number | null;
  median: number | null;
  max: number | null;
} {
  if (deltas.length === 0) {
    return { count: 0, min: null, median: null, max: null };
  }
  const sorted = [...deltas].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return {
    count: sorted.length,
    min: round2(sorted[0] ?? 0),
    median: round2(median),
    max: round2(sorted[sorted.length - 1] ?? 0),
  };
}

export function usePracticeSession(
  midi: MidiSessionState,
  clock: ClockControllerState,
  options?: UsePracticeSessionOptions,
): PracticeSessionState {
  const platform = usePlatform();
  const initialPrefs = useMemo(
    () => platform.settings.loadPracticePreferences(),
    [platform.settings],
  );
  const [targetPreset, setTargetPreset] = useState<TimingTargetPresetId>(initialPrefs.targetPreset);
  const targetPresetConfig = useMemo(() => getTimingTargetPreset(targetPreset), [targetPreset]);
  const [subdivisionMode, setSubdivisionMode] = useState<SubdivisionMode>(
    initialPrefs.subdivisionMode,
  );
  const [adaptivePlacement, setAdaptivePlacement] = useState<boolean>(
    initialPrefs.adaptivePlacement,
  );
  const [timingReference, setTimingReference] = useState<TimingReferenceMode>(
    initialPrefs.timingReference,
  );
  const [minVelocity, setMinVelocity] = useState<number>(initialPrefs.minVelocity);
  const [flamMaxGapMs, setFlamMaxGapMs] = useState<number>(initialPrefs.flamMaxGapMs);
  const [countInEnabled, setCountInEnabled] = useState<boolean>(initialPrefs.countInEnabled);
  const [showHitStrip, setShowHitStrip] = useState<boolean>(initialPrefs.showHitStrip);
  const [showLiveNotation, setShowLiveNotation] = useState<boolean>(initialPrefs.showLiveNotation);
  const [terminology, setTerminology] = useState<NoteTerminology>(initialPrefs.terminology);
  const [rollingWindowSec, setRollingWindowSec] = useState<RollingWindowSec>(
    initialPrefs.rollingWindowSec,
  );
  const [recordedHits, setRecordedHits] = useState<readonly RecordedTakeHit[]>([]);
  const [activeCountInBeats, setActiveCountInBeats] = useState<number>(0);
  const [stopTimeMs, setStopTimeMs] = useState<number | null>(null);
  const [currentTakeId, setCurrentTakeId] = useState<string>(() => createTakeId());

  const wakeLock = useWakeLock(clock.isRunning);

  const prevRunningRef = useRef(clock.isRunning);
  const activeTakeIdRef = useRef(currentTakeId);
  activeTakeIdRef.current = currentTakeId;
  const recordedHitsRef = useRef(recordedHits);
  recordedHitsRef.current = recordedHits;
  const activeCountInBeatsRef = useRef(activeCountInBeats);
  activeCountInBeatsRef.current = activeCountInBeats;

  const getBeatAtTimestampRef = useRef(clock.getBeatAtTimestamp);
  getBeatAtTimestampRef.current = clock.getBeatAtTimestamp;

  const onAutoSaveTakeRef = useRef(options?.onAutoSaveTake);
  onAutoSaveTakeRef.current = options?.onAutoSaveTake;

  const subdivisionModeRef = useRef(subdivisionMode);
  subdivisionModeRef.current = subdivisionMode;
  const terminologyRef = useRef(terminology);
  terminologyRef.current = terminology;
  const kitProfileIdRef = useRef(midi.activeProfile.id);
  kitProfileIdRef.current = midi.activeProfile.id;
  const clockModeRef = useRef(clock.mode);
  clockModeRef.current = clock.mode;
  const timeSignatureRef = useRef<TimeSignatureTuple>([
    clock.timeSignature.numerator,
    clock.timeSignature.denominator,
  ]);
  timeSignatureRef.current = [clock.timeSignature.numerator, clock.timeSignature.denominator];
  const accentDownbeatRef = useRef(clock.accentDownbeat);
  accentDownbeatRef.current = clock.accentDownbeat;
  const activeProfileRef = useRef(midi.activeProfile);
  activeProfileRef.current = midi.activeProfile;
  const activeOverridesRef = useRef(midi.activeOverrides);
  activeOverridesRef.current = midi.activeOverrides;
  const groupInclusionOverridesRef = useRef(midi.groupInclusionOverrides);
  groupInclusionOverridesRef.current = midi.groupInclusionOverrides;

  const activeTrackRef = useRef(clock.activeTrack);
  activeTrackRef.current = clock.activeTrack;
  const playbackRateRef = useRef(clock.playbackRate);
  playbackRateRef.current = clock.playbackRate;
  const activeBeatMapKey = clock.activeTrack
    ? `${clock.activeTrack.beatMap.id}:r${clock.activeTrack.beatMap.revision}:${clock.playbackRate}`
    : null;

  const hitIdRef = useRef(0);
  const unwrapCacheRef = useRef<{
    takeId: string;
    beatMapKey: string | null;
    targetPreset: TimingTargetPresetId;
    subdivision: SubdivisionGrid;
    beatsPerBar: number;
    adaptivePlacement: boolean;
    minVelocity: number;
    flamMaxGapMs: number;
    profile: MidiSessionState['activeProfile'] | null;
    overrides: MidiSessionState['activeOverrides'] | null;
    groupOverrides: MidiSessionState['groupInclusionOverrides'] | null;
    processedCount: number;
    rawFull: QuantizedHit[];
    unwrapper: IncrementalPhaseUnwrapper;
  } | null>(null);

  const buildStoredTakeSnapshot = useCallback((): StoredTake | null => {
    const hits = recordedHitsRef.current;
    if (hits.length === 0) {
      return null;
    }
    const rawHits: RawBeatHit[] = hits.map((h) => ({
      timestampMs: h.timestampMs,
      beatPosition: h.beatPosition,
      bpmAtHit: h.bpmAtHit,
      midiNote: h.midiNote,
      velocity7: h.velocity7,
      velocity14: h.velocity14,
      hiHatCc4: h.hiHatCc4,
    }));
    const currentSubMode = subdivisionModeRef.current;
    const detectedSub = detectSubdivision(rawHits, currentSubMode).subdivision;
    const columns = encodeRawHitsToColumns(rawHits);

    const activeTrack = activeTrackRef.current;
    const rate = playbackRateRef.current;
    let inferredBeatOffset: number | undefined;
    if (!activeTrack && !accentDownbeatRef.current && activeCountInBeatsRef.current === 0) {
      const includedForAlign: RawBeatHit[] = [];
      for (const hit of rawHits) {
        const resolved = resolveKitNote(
          activeProfileRef.current,
          hit.midiNote,
          activeOverridesRef.current,
          groupInclusionOverridesRef.current,
        );
        if (!resolved.isIncluded) continue;
        includedForAlign.push({
          ...hit,
          groupId: resolved.group.id,
          padLabel: resolved.articulation.label,
          articulationId: resolved.articulation.id,
        });
      }
      const alignment = detectBarAlignment(includedForAlign, timeSignatureRef.current[0]);
      if (
        (alignment.confidence === 'high' || alignment.confidence === 'medium') &&
        alignment.beatOffset !== 0
      ) {
        inferredBeatOffset = alignment.beatOffset;
      }
    }

    const trackRef = activeTrack
      ? {
          trackId: activeTrack.trackId,
          trackTitle: activeTrack.trackTitle,
          ...(activeTrack.trackArtist ? { trackArtist: activeTrack.trackArtist } : {}),
          beatMapId: activeTrack.beatMap.id,
          beatMapRevision: activeTrack.beatMap.revision,
          beatMapStatus: activeTrack.beatMap.status,
          playbackRate: rate,
          ...(activeTrack.contentHash ? { contentHash: activeTrack.contentHash } : {}),
        }
      : undefined;

    const title = activeTrack
      ? Math.abs(rate - 1) >= 0.01
        ? `${activeTrack.trackTitle} (${Math.round(rate * 100)}%)`
        : activeTrack.trackTitle
      : generateTakeTitle(rawHits, detectedSub, terminologyRef.current);

    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      id: activeTakeIdRef.current,
      createdAt: new Date().toISOString(),
      title,
      kitProfileId: kitProfileIdRef.current,
      clockMode: clockModeRef.current,
      timeSignature: timeSignatureRef.current,
      subdivisionOverride: currentSubMode === 'auto' ? null : currentSubMode,
      ...(inferredBeatOffset !== undefined ? { beatOffset: inferredBeatOffset } : {}),
      ...(trackRef ? { trackRef } : {}),
      t: columns.t,
      b: columns.b,
      bpm: columns.bpm,
      n: columns.n,
      v7: columns.v7,
      v14: columns.v14,
      hh: columns.hh,
    };
  }, []);

  useEffect(() => {
    platform.settings.savePracticePreferences({
      schemaVersion: 1,
      targetPreset,
      subdivisionMode,
      adaptivePlacement,
      timingReference,
      minVelocity,
      flamMaxGapMs,
      countInEnabled,
      showHitStrip,
      showLiveNotation,
      terminology,
      rollingWindowSec,
    });
  }, [
    platform.settings,
    targetPreset,
    subdivisionMode,
    adaptivePlacement,
    timingReference,
    minVelocity,
    flamMaxGapMs,
    countInEnabled,
    showHitStrip,
    showLiveNotation,
    terminology,
    rollingWindowSec,
  ]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = clock.isRunning;

    if (!wasRunning && clock.isRunning) {
      const nextCountInBeats = countInEnabled ? clock.timeSignature.numerator : 0;
      activeCountInBeatsRef.current = nextCountInBeats;
      setActiveCountInBeats(nextCountInBeats);
      const nextId = createTakeId();
      activeTakeIdRef.current = nextId;
      setCurrentTakeId(nextId);
      recordedHitsRef.current = [];
      setRecordedHits([]);
      setStopTimeMs(null);
    } else if (wasRunning && !clock.isRunning) {
      setStopTimeMs(performance.now());
      if (recordedHitsRef.current.length >= AUTO_SAVE_MIN_HITS) {
        const snapshot = buildStoredTakeSnapshot();
        if (snapshot) {
          onAutoSaveTakeRef.current?.(snapshot);
        }
      }
    }
  }, [buildStoredTakeSnapshot, clock.isRunning, clock.timeSignature.numerator, countInEnabled]);

  const { subscribeNoteHits } = midi;

  useEffect(() => {
    return subscribeNoteHits((hit) => {
      const snapshot = getBeatAtTimestampRef.current(hit.timestampMs);
      if (!snapshot.isRunning) {
        return;
      }
      const countInOffset = activeCountInBeatsRef.current;
      const takeBeatPosition = snapshot.beatPosition - countInOffset;
      if (countInOffset > 0 && takeBeatPosition < -0.5) {
        // Ignore hits played during the count-in bar (keep early Beat 1 pickups >= -0.5).
        return;
      }

      hitIdRef.current += 1;
      const nextRecord: RecordedTakeHit = {
        id: hitIdRef.current,
        timestampMs: hit.timestampMs,
        arrivalPerfMs: performance.now(),
        beatPosition: takeBeatPosition,
        bpmAtHit: snapshot.bpm,
        midiNote: hit.note,
        velocity7: hit.velocity7,
        velocity14: hit.velocity14,
        hiHatCc4: hit.hiHatCc4,
      };
      setRecordedHits((prev) => [...prev, nextRecord]);
    });
  }, [subscribeNoteHits]);

  const isCountingIn = clock.isRunning && activeCountInBeats > 0 && clock.currentBar <= 1;
  const displayBar = !clock.isRunning
    ? 1
    : activeCountInBeats > 0
      ? clock.currentBar <= 1
        ? null
        : clock.currentBar - 1
      : clock.currentBar;

  const {
    analysis,
    liveDrift,
    pocketWithinPct,
    pocketCenterMs,
    liveNotationHits,
    chartRangeMs,
    musicalBoundaries,
    stripPoints,
    excludedHitCount,
    lastQuantizedHit,
  } = useMemo(() => {
    const includedRawHits: RawBeatHit[] = [];
    const includedIds: number[] = [];
    let excludedCount = 0;

    for (const rec of recordedHits) {
      const resolved = resolveKitNote(
        midi.activeProfile,
        rec.midiNote,
        midi.activeOverrides,
        midi.groupInclusionOverrides,
      );
      if (!resolved.isIncluded) {
        excludedCount += 1;
        continue;
      }
      includedIds.push(rec.id);
      includedRawHits.push({
        timestampMs: rec.timestampMs,
        beatPosition: rec.beatPosition,
        bpmAtHit: rec.bpmAtHit,
        midiNote: rec.midiNote,
        velocity7: rec.velocity7,
        velocity14: rec.velocity14,
        hiHatCc4: rec.hiHatCc4,
        groupId: resolved.group.id,
        padLabel: resolved.articulation.label,
        articulationId: resolved.articulation.id,
      });
    }

    const timeline = clock.backingTimeline ?? undefined;
    const activeRawHits = trimHitsToRecentWindow(includedRawHits, rollingWindowSec);
    const detection = detectSubdivision(activeRawHits, subdivisionMode, timeline);
    const beatsPerBar = clock.timeSignature.numerator;

    let cache = unwrapCacheRef.current;
    const needsReset =
      !cache ||
      cache.takeId !== currentTakeId ||
      cache.beatMapKey !== activeBeatMapKey ||
      cache.targetPreset !== targetPreset ||
      cache.subdivision !== detection.subdivision ||
      cache.beatsPerBar !== beatsPerBar ||
      cache.adaptivePlacement !== adaptivePlacement ||
      cache.minVelocity !== minVelocity ||
      cache.flamMaxGapMs !== flamMaxGapMs ||
      cache.profile !== midi.activeProfile ||
      cache.overrides !== midi.activeOverrides ||
      cache.groupOverrides !== midi.groupInclusionOverrides ||
      includedRawHits.length < cache.processedCount;

    if (needsReset) {
      cache = {
        takeId: currentTakeId,
        beatMapKey: activeBeatMapKey,
        targetPreset,
        subdivision: detection.subdivision,
        beatsPerBar,
        adaptivePlacement,
        minVelocity,
        flamMaxGapMs,
        profile: midi.activeProfile,
        overrides: midi.activeOverrides,
        groupOverrides: midi.groupInclusionOverrides,
        processedCount: 0,
        rawFull: [],
        unwrapper: new IncrementalPhaseUnwrapper({
          beatsPerBar,
          outlierThresholdMs: targetPresetConfig.outlierThresholdMs,
          outlierPctThreshold: targetPresetConfig.outlierPctThreshold,
          minVelocity,
          flamMaxGapMs,
          timeMap: timeline,
          meterMap: timeline,
        }),
      };
      unwrapCacheRef.current = cache;
    }

    if (cache) {
      for (let i = cache.processedCount; i < includedRawHits.length; i += 1) {
        const hit = includedRawHits[i];
        if (!hit) continue;
        const q = quantizeHit(
          hit,
          detection.subdivision,
          beatsPerBar,
          targetPresetConfig.outlierThresholdMs,
          targetPresetConfig.outlierPctThreshold,
          timeline,
          timeline,
        );
        cache.rawFull.push(q);
        if (adaptivePlacement) {
          cache.unwrapper.push(q);
        }
      }
      cache.processedCount = includedRawHits.length;
    }

    const fullQuantized = cache
      ? adaptivePlacement
        ? cache.unwrapper.getHits()
        : cache.rawFull.slice()
      : [];

    let activeQuantized: QuantizedHit[];
    let activeIds: number[];
    if (rollingWindowSec === 0 || fullQuantized.length === 0) {
      activeQuantized = fullQuantized;
      activeIds = includedIds;
    } else {
      let latestTs = -Infinity;
      for (const q of fullQuantized) {
        if (q.hit.timestampMs > latestTs) {
          latestTs = q.hit.timestampMs;
        }
      }
      const cutoffTs = latestTs - rollingWindowSec * 1000;
      activeQuantized = [];
      activeIds = [];
      for (let i = 0; i < fullQuantized.length; i += 1) {
        const q = fullQuantized[i];
        if (q && q.hit.timestampMs >= cutoffTs) {
          activeQuantized.push(q);
          activeIds.push(includedIds[i] ?? i);
        }
      }
    }

    const absErrorsMs = activeQuantized.map((h) => Math.abs(h.errorMs));
    const { rangeMs, binWidthMs } = computeChartRangeMs(
      clock.bpm,
      detection.subdivision,
      absErrorsMs,
    );

    const nextAnalysis = buildTimingAnalysisFromQuantized(activeQuantized, detection, {
      histogramRangeMs: rangeMs,
      histogramBinWidthMs: binWidthMs,
      onTimeHalfWidthMs: targetPresetConfig.onTimeHalfWidthMs,
      onTimeHalfWidthPct: targetPresetConfig.onTimeHalfWidthPct,
      centerOnTimeBandOnMedian: timingReference === 'adaptive',
    });
    const nextLiveDrift = computeLiveDrift(nextAnalysis.hits, beatsPerBar, {
      steadyMsPerBar: targetPresetConfig.driftSteadyMsPerBar,
      steadyBpm: targetPresetConfig.driftSteadyBpm,
      meterMap: timeline,
    });

    const phaseAnchors = buildDriftPhaseAnchors(nextAnalysis.driftByBar, beatsPerBar, timeline);
    const useAdaptiveRef =
      timingReference === 'adaptive' &&
      nextAnalysis.hits.length >= ADAPTIVE_REF_MIN_HITS &&
      phaseAnchors.length > 0;
    const nextPocketCenterMs = useAdaptiveRef ? nextAnalysis.stats.medianMs : 0;
    const nextPocketWithinPct =
      timingReference === 'adaptive'
        ? computeAdaptivePctWithinMs(
            nextAnalysis.hits,
            nextAnalysis.driftByBar,
            beatsPerBar,
            targetPresetConfig.pocketTargetMs,
            timeline,
          )
        : computePctWithinMs(nextAnalysis.hits, targetPresetConfig.pocketTargetMs);

    const nextBoundaries = computeMusicalBoundaries(
      clock.bpm,
      nextAnalysis.detection.subdivision,
      nextAnalysis.histogramMs.range,
      terminology,
    );

    const points: PracticeStripPoint[] = nextAnalysis.hits.map((q, index) => {
      const gid = q.hit.groupId ?? 'other';
      const phaseMs = useAdaptiveRef ? evaluatePhaseOffsetMs(phaseAnchors, q.gridBeatPosition) : 0;
      return {
        id: activeIds[index] ?? index,
        timestampMs: q.hit.timestampMs,
        errorMs: q.errorMs,
        errorPctOfSubdivision: q.errorPctOfSubdivision,
        bpmAtHit: q.hit.bpmAtHit,
        gridBeatPosition: q.gridBeatPosition,
        velocity7: q.hit.velocity7,
        groupId: gid,
        groupLabel: getInstrumentGroup(gid).label,
        padLabel: q.hit.padLabel ?? `Note ${q.hit.midiNote}`,
        zone: classifyTimingZone(q.errorMs - phaseMs, targetPresetConfig.onTimeHalfWidthMs),
        isOutlier: q.isOutlier,
      };
    });

    const latest =
      nextAnalysis.hits.length > 0
        ? (nextAnalysis.hits[nextAnalysis.hits.length - 1] ?? null)
        : null;

    const nextLiveNotationHits = showLiveNotation ? fullQuantized : [];

    return {
      analysis: nextAnalysis,
      liveDrift: nextLiveDrift,
      pocketWithinPct: nextPocketWithinPct,
      pocketCenterMs: nextPocketCenterMs,
      liveNotationHits: nextLiveNotationHits,
      chartRangeMs: nextAnalysis.histogramMs.range,
      musicalBoundaries: nextBoundaries,
      stripPoints: points,
      excludedHitCount: excludedCount,
      lastQuantizedHit: latest,
    };
  }, [
    recordedHits,
    currentTakeId,
    midi.activeProfile,
    midi.activeOverrides,
    midi.groupInclusionOverrides,
    subdivisionMode,
    targetPreset,
    targetPresetConfig,
    adaptivePlacement,
    timingReference,
    minVelocity,
    flamMaxGapMs,
    terminology,
    rollingWindowSec,
    showLiveNotation,
    clock.bpm,
    clock.timeSignature.numerator,
    clock.backingTimeline,
    activeBeatMapKey,
  ]);

  const getTakeBeatAtTimeMs = useCallback((perfMs: number) => {
    const snap = getBeatAtTimestampRef.current(perfMs);
    return {
      takeBeatPosition: snap.beatPosition - activeCountInBeatsRef.current,
      beatDurationMs: snap.beatDurationMs,
      beatsPerBar: snap.timeSignature.numerator,
      isRunning: snap.isRunning,
    };
  }, []);

  const clearTake = useCallback(() => {
    const nextId = createTakeId();
    activeTakeIdRef.current = nextId;
    setCurrentTakeId(nextId);
    recordedHitsRef.current = [];
    setRecordedHits([]);
    setStopTimeMs(null);
  }, []);

  const buildDebugReport = useCallback(() => {
    const arrivalByTs = new Map<number, number>();
    const allArrivalDeltas: number[] = [];
    for (const rec of recordedHits) {
      const delta = rec.arrivalPerfMs - rec.timestampMs;
      allArrivalDeltas.push(delta);
      arrivalByTs.set(rec.timestampMs, delta);
    }

    const groupInclusion: Record<string, boolean> = {};
    for (const g of midi.groupToggles) {
      groupInclusion[g.id] = g.included;
    }

    const report = {
      capturedAtIso: new Date().toISOString(),
      clockDiagnostics: clock.getDiagnostics(),
      clockState: {
        mode: clock.mode,
        isRunning: clock.isRunning,
        bpm: clock.bpm,
        timeSignature: `${clock.timeSignature.numerator}/${clock.timeSignature.denominator}`,
        subdivision: clock.subdivision,
        currentBar: clock.currentBar,
        currentBeatInBar: clock.currentBeatInBar,
        midiOutputId: clock.midiOutputId,
        resolvedMidiOutputName: clock.resolvedMidiOutputName,
        externalSyncStatus: clock.externalSyncStatus,
        detectedBpm: clock.detectedBpm,
      },
      midi: {
        connectionState: midi.connectionState,
        selectedInputId: midi.selectedInputId,
        connectedInputs: midi.inputs.map((p) => p.name),
        activeProfileId: midi.activeProfile.id,
        activeProfileName: midi.activeProfile.name,
        groupInclusion,
      },
      midiArrivalDeltaMs: summarizeDeltas(allArrivalDeltas),
      practice: {
        targetPreset,
        subdivisionMode,
        adaptivePlacement,
        timingReference,
        minVelocity,
        flamMaxGapMs,
        countInEnabled,
        showLiveNotation,
        totalRecordedHits: recordedHits.length,
        excludedHitCount,
        detection: {
          subdivision: analysis.detection.subdivision,
          feel: analysis.detection.feel,
          isAuto: analysis.detection.isAuto,
          straightRmsMs: round2(analysis.detection.straightRmsMs),
          triplet3RmsMs: round2(analysis.detection.triplet3RmsMs),
          triplet6RmsMs: round2(analysis.detection.triplet6RmsMs),
        },
        stats: {
          count: analysis.stats.count,
          meanMs: round2(analysis.stats.meanMs),
          medianMs: round2(analysis.stats.medianMs),
          stdDevMs: round2(analysis.stats.stdDevMs),
          iqrMs: round2(analysis.stats.iqrMs),
          pctWithin10ms: round2(analysis.stats.pctWithin10ms),
          pctWithin20ms: round2(analysis.stats.pctWithin20ms),
          outlierCount: analysis.stats.outlierCount,
        },
        liveDrift: {
          status: liveDrift.status,
          rateMsPerBar: round2(liveDrift.rateMsPerBar),
          impliedBpmDelta: round2(liveDrift.impliedBpmDelta),
          effectiveBpm: round2(liveDrift.effectiveBpm),
          spanBeats: round2(liveDrift.spanBeats),
          hitCount: liveDrift.hitCount,
        },
        histogramMs: {
          range: analysis.histogramMs.range,
          binWidth: analysis.histogramMs.binWidth,
          underflowCount: analysis.histogramMs.underflowCount,
          overflowCount: analysis.histogramMs.overflowCount,
          nonZeroBins: analysis.histogramMs.bins
            .filter((b) => b.count > 0)
            .map((b) => ({ center: b.center, count: b.count })),
        },
        driftByBar: analysis.driftByBar.slice(-16).map((d) => ({
          bar: d.barIndex + 1,
          meanMs: round2(d.meanMs),
          medianMs: round2(d.medianMs),
          stdDevMs: round2(d.stdDevMs),
          count: d.count,
        })),
      },
      recentHits: analysis.hits.slice(-40).map((q) => {
        const arrDelta = arrivalByTs.get(q.hit.timestampMs);
        return {
          note: q.hit.midiNote,
          pad: q.hit.padLabel ?? `Note ${q.hit.midiNote}`,
          vel7: q.hit.velocity7,
          beat: round4(q.hit.beatPosition),
          grid: round4(q.gridBeatPosition),
          errMs: round2(q.errorMs),
          errPct: round2(q.errorPctOfSubdivision),
          bpm: q.hit.bpmAtHit,
          bar: q.barIndex + 1,
          outlier: q.isOutlier,
          tsMs: round2(q.hit.timestampMs),
          arrDeltaMs: arrDelta !== undefined ? round2(arrDelta) : null,
        };
      }),
    };

    return JSON.stringify(report, null, 2);
  }, [
    analysis,
    clock,
    countInEnabled,
    excludedHitCount,
    liveDrift,
    midi.activeProfile.id,
    midi.activeProfile.name,
    midi.connectionState,
    midi.groupToggles,
    midi.inputs,
    midi.selectedInputId,
    recordedHits,
    showLiveNotation,
    subdivisionMode,
    targetPreset,
    adaptivePlacement,
    timingReference,
    minVelocity,
    flamMaxGapMs,
  ]);

  return {
    targetPreset,
    setTargetPreset,
    targetPresetConfig,
    subdivisionMode,
    setSubdivisionMode,
    adaptivePlacement,
    setAdaptivePlacement,
    timingReference,
    setTimingReference,
    minVelocity,
    setMinVelocity,
    flamMaxGapMs,
    setFlamMaxGapMs,
    countInEnabled,
    setCountInEnabled,
    showHitStrip,
    setShowHitStrip,
    showLiveNotation,
    setShowLiveNotation,
    terminology,
    setTerminology,
    rollingWindowSec,
    setRollingWindowSec,
    isCountingIn,
    displayBar,
    analysis,
    liveDrift,
    pocketWithinPct,
    pocketCenterMs,
    liveNotationHits,
    chartRangeMs,
    musicalBoundaries,
    stripPoints,
    lastQuantizedHit,
    totalRecordedHits: recordedHits.length,
    excludedHitCount,
    stopTimeMs,
    wakeLock,
    currentTakeId,
    activeBeatMapKey,
    getTakeBeatAtTimeMs,
    buildStoredTakeSnapshot,
    clearTake,
    buildDebugReport,
  };
}
