import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveKitNote, type InstrumentGroupId } from '../core/kit';
import {
  analyzeTimingHits,
  classifyTimingZone,
  type QuantizedHit,
  type RawBeatHit,
  type SubdivisionMode,
  type TimingAnalysis,
  type TimingZone,
} from '../core/timing';
import type { ClockControllerState } from './useClock';
import type { MidiSessionState } from './useMidiSession';
import { loadPracticePreferences, savePracticePreferences } from './practicePreferencesStorage';
import { useWakeLock, type WakeLockState } from './useWakeLock';

export interface RecordedTakeHit {
  readonly id: number;
  readonly timestampMs: number;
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
  readonly velocity7: number;
  readonly groupId: InstrumentGroupId;
  readonly padLabel: string;
  readonly zone: TimingZone;
  readonly isOutlier: boolean;
}

export interface PracticeSessionState {
  readonly subdivisionMode: SubdivisionMode;
  readonly setSubdivisionMode: (mode: SubdivisionMode) => void;
  readonly countInEnabled: boolean;
  readonly setCountInEnabled: (enabled: boolean) => void;
  readonly isCountingIn: boolean;
  readonly displayBar: number | null;
  readonly analysis: TimingAnalysis;
  readonly stripPoints: readonly PracticeStripPoint[];
  readonly lastQuantizedHit: QuantizedHit | null;
  readonly totalRecordedHits: number;
  readonly excludedHitCount: number;
  readonly stopTimeMs: number | null;
  readonly wakeLock: WakeLockState;
  readonly clearTake: () => void;
}

export function usePracticeSession(
  midi: MidiSessionState,
  clock: ClockControllerState,
): PracticeSessionState {
  const initialPrefs = useMemo(() => loadPracticePreferences(), []);
  const [subdivisionMode, setSubdivisionMode] = useState<SubdivisionMode>(
    initialPrefs.subdivisionMode,
  );
  const [countInEnabled, setCountInEnabled] = useState<boolean>(initialPrefs.countInEnabled);
  const [recordedHits, setRecordedHits] = useState<readonly RecordedTakeHit[]>([]);
  const [activeCountInBeats, setActiveCountInBeats] = useState<number>(0);
  const [stopTimeMs, setStopTimeMs] = useState<number | null>(null);

  const wakeLock = useWakeLock(clock.isRunning);

  const prevRunningRef = useRef(clock.isRunning);
  const activeCountInBeatsRef = useRef(activeCountInBeats);
  activeCountInBeatsRef.current = activeCountInBeats;

  const getBeatAtTimestampRef = useRef(clock.getBeatAtTimestamp);
  getBeatAtTimestampRef.current = clock.getBeatAtTimestamp;

  const hitIdRef = useRef(0);

  useEffect(() => {
    savePracticePreferences({
      schemaVersion: 1,
      subdivisionMode,
      countInEnabled,
    });
  }, [subdivisionMode, countInEnabled]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = clock.isRunning;

    if (!wasRunning && clock.isRunning) {
      const nextCountInBeats = countInEnabled ? clock.timeSignature.numerator : 0;
      activeCountInBeatsRef.current = nextCountInBeats;
      setActiveCountInBeats(nextCountInBeats);
      setRecordedHits([]);
      setStopTimeMs(null);
    } else if (wasRunning && !clock.isRunning) {
      setStopTimeMs(performance.now());
    }
  }, [clock.isRunning, clock.timeSignature.numerator, countInEnabled]);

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

  const { analysis, stripPoints, excludedHitCount, lastQuantizedHit } = useMemo(() => {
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

    const nextAnalysis = analyzeTimingHits(includedRawHits, {
      subdivisionMode,
      beatsPerBar: clock.timeSignature.numerator,
    });

    const points: PracticeStripPoint[] = nextAnalysis.hits.map((q, index) => ({
      id: includedIds[index] ?? index,
      timestampMs: q.hit.timestampMs,
      errorMs: q.errorMs,
      velocity7: q.hit.velocity7,
      groupId: q.hit.groupId ?? 'other',
      padLabel: q.hit.padLabel ?? `Note ${q.hit.midiNote}`,
      zone: classifyTimingZone(q.errorMs),
      isOutlier: q.isOutlier,
    }));

    const latest =
      nextAnalysis.hits.length > 0
        ? (nextAnalysis.hits[nextAnalysis.hits.length - 1] ?? null)
        : null;

    return {
      analysis: nextAnalysis,
      stripPoints: points,
      excludedHitCount: excludedCount,
      lastQuantizedHit: latest,
    };
  }, [
    recordedHits,
    midi.activeProfile,
    midi.activeOverrides,
    midi.groupInclusionOverrides,
    subdivisionMode,
    clock.timeSignature.numerator,
  ]);

  const clearTake = useCallback(() => {
    setRecordedHits([]);
    setStopTimeMs(null);
  }, []);

  return {
    subdivisionMode,
    setSubdivisionMode,
    countInEnabled,
    setCountInEnabled,
    isCountingIn,
    displayBar,
    analysis,
    stripPoints,
    lastQuantizedHit,
    totalRecordedHits: recordedHits.length,
    excludedHitCount,
    stopTimeMs,
    wakeLock,
    clearTake,
  };
}
