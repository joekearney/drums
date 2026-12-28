import { useCallback, useEffect, useRef, useState } from 'react';
import { WebAudioDrumSynth } from '../core/audio';
import type { TimeSignature } from '../core/clock';
import { resolveKitNote } from '../core/kit';
import {
  CompositeMidiTransport,
  TakeReplayMidiTransport,
  WebMidiTransport,
  type MidiReplaySequence,
  type MidiTransport,
  type TakeReplayStatus,
} from '../core/midi';
import { DEMO_TAKE, decodeColumnsToRawHits, summarizeTake, type StoredTake } from '../core/storage';
import type { ClockControllerState } from './useClock';
import type { MidiSessionState } from './useMidiSession';
import type { PracticeSessionState } from './usePracticeSession';

export interface AppMidiTransportBundle {
  readonly transport: MidiTransport;
  readonly replayTransport: TakeReplayMidiTransport;
}

export function useAppMidiTransport(): AppMidiTransportBundle {
  const bundleRef = useRef<{
    readonly transport: CompositeMidiTransport;
    readonly replayTransport: TakeReplayMidiTransport;
  } | null>(null);

  if (!bundleRef.current) {
    const webMidi = new WebMidiTransport();
    const replayTransport = new TakeReplayMidiTransport({ portVisibility: 'while-playing' });
    const transport = new CompositeMidiTransport(webMidi, [replayTransport]);
    bundleRef.current = { transport, replayTransport };
  }

  useEffect(() => {
    const bundle = bundleRef.current;
    return () => {
      bundle?.replayTransport.stop();
      bundle?.transport.disconnect();
    };
  }, []);

  return bundleRef.current;
}

export function storedTakeToReplaySequence(take: StoredTake): MidiReplaySequence {
  const rawHits = decodeColumnsToRawHits(take);
  const beatOffset = take.beatOffset ?? 0;

  let mappedHits = rawHits.map((hit) => ({
    beatPosition: hit.beatPosition - beatOffset,
    bpmAtHit: hit.bpmAtHit,
    timestampMs: hit.timestampMs,
    note: hit.midiNote,
    velocity7: hit.velocity7,
    velocity14: hit.velocity14,
    hiHatCc4: hit.hiHatCc4,
  }));

  if (beatOffset !== 0) {
    const trimmed = mappedHits.filter((h) => h.beatPosition >= -0.25);
    if (trimmed.length > 0) {
      mappedHits = trimmed;
    } else {
      mappedHits = rawHits.map((hit) => ({
        beatPosition: hit.beatPosition,
        bpmAtHit: hit.bpmAtHit,
        timestampMs: hit.timestampMs,
        note: hit.midiNote,
        velocity7: hit.velocity7,
        velocity14: hit.velocity14,
        hiHatCc4: hit.hiHatCc4,
      }));
    }
  }

  return {
    id: take.id,
    title: take.title,
    beatsPerBar: take.timeSignature[0],
    hits: mappedHits,
  };
}

export interface UseTakeSimulationOptions {
  readonly replayTransport: TakeReplayMidiTransport;
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
  readonly midi: MidiSessionState;
}

export interface TakeSimulationState extends TakeReplayStatus {
  readonly canSimulate: boolean;
  readonly blockedReason: string | null;
  readonly synthMuted: boolean;
  readonly setSynthMuted: (muted: boolean) => void;
  readonly toggleSynthMuted: () => void;
  readonly startSimulation: (take: StoredTake) => Promise<void>;
  readonly startDemoSimulation: () => Promise<void>;
  readonly stopSimulation: () => void;
  readonly isTakeSimulated: (takeId: string) => boolean;
}

export function useTakeSimulation({
  replayTransport,
  clock,
  practice,
  midi,
}: UseTakeSimulationOptions): TakeSimulationState {
  const [status, setStatus] = useState<TakeReplayStatus>(() => replayTransport.getReplayStatus());
  const [synthMuted, setSynthMutedState] = useState(false);
  const simulatedTakeIdRef = useRef<string | null>(null);
  const pendingSimStartRef = useRef(false);
  const prevRunningRef = useRef(clock.isRunning);
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const practiceRef = useRef(practice);
  practiceRef.current = practice;
  const midiRef = useRef(midi);
  midiRef.current = midi;
  const synthRef = useRef<WebAudioDrumSynth | null>(null);
  const synthMutedRef = useRef(synthMuted);
  synthMutedRef.current = synthMuted;

  const ensureSynth = useCallback((): WebAudioDrumSynth => {
    if (!synthRef.current) {
      synthRef.current = new WebAudioDrumSynth({
        muted: synthMutedRef.current,
        volume: 0.75,
        sinkId: clockRef.current.sinkId,
      });
    }
    return synthRef.current;
  }, []);

  const setSynthMuted = useCallback(
    (muted: boolean) => {
      synthMutedRef.current = muted;
      setSynthMutedState(muted);
      ensureSynth().setMuted(muted);
    },
    [ensureSynth],
  );

  const toggleSynthMuted = useCallback(() => {
    setSynthMuted(!synthMutedRef.current);
  }, [setSynthMuted]);

  useEffect(() => {
    setStatus(replayTransport.getReplayStatus());
    return replayTransport.subscribeReplayStatus((next) => {
      setStatus(next);
    });
  }, [replayTransport]);

  useEffect(() => {
    const synth = ensureSynth();
    void synth.setSinkId(clock.sinkId);
  }, [clock.sinkId, ensureSynth]);

  useEffect(() => {
    return replayTransport.subscribeEvents((event) => {
      if (event.type !== 'note-hit') {
        return;
      }
      const synth = ensureSynth();
      if (synth.isMuted()) {
        return;
      }
      const currentMidi = midiRef.current;
      const resolved = resolveKitNote(
        currentMidi.activeProfile,
        event.note,
        currentMidi.activeOverrides,
        currentMidi.groupInclusionOverrides,
      );
      synth.trigger({
        note: event.note,
        velocity7: event.velocity7,
        hiHatCc4: event.hiHatCc4,
        groupId: resolved.group.id,
        articulationId: resolved.articulation.id,
      });
    });
  }, [ensureSynth, replayTransport]);

  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = clock.isRunning;

    if (clock.isRunning && (status.isPlaying || pendingSimStartRef.current)) {
      simulatedTakeIdRef.current = practice.currentTakeId;
      pendingSimStartRef.current = false;
    }

    if (wasRunning && !clock.isRunning && replayTransport.getReplayStatus().isPlaying) {
      replayTransport.stop();
    }
  }, [clock.isRunning, practice.currentTakeId, replayTransport, status.isPlaying]);

  useEffect(() => {
    return () => {
      replayTransport.stop();
      synthRef.current?.dispose();
      synthRef.current = null;
    };
  }, [replayTransport]);

  const canSimulate = clock.mode !== 'midi-clock-in';
  const blockedReason = canSimulate
    ? null
    : 'Switch clock mode away from MIDI Clock In to run a live simulation.';

  const startSimulation = useCallback(
    async (take: StoredTake) => {
      const currentClock = clockRef.current;
      const currentPractice = practiceRef.current;
      if (currentClock.mode === 'midi-clock-in') {
        return;
      }

      replayTransport.stop();

      if (currentClock.isRunning) {
        currentClock.stop();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }

      pendingSimStartRef.current = true;
      currentPractice.clearTake();

      const summary = summarizeTake(take);
      const targetBpm = Math.round(summary.medianBpm) || 100;
      const targetTs: TimeSignature = {
        numerator: take.timeSignature[0],
        denominator: take.timeSignature[1],
      };

      currentClock.setBpm(targetBpm);
      currentClock.setTimeSignature(targetTs);
      await Promise.all([currentClock.start(), ensureSynth().prepare()]);

      const expectedCountInBeats = currentPractice.countInEnabled ? targetTs.numerator : 0;
      replayTransport.start(storedTakeToReplaySequence(take), {
        trimLeadingEmptyBars: true,
        tailBeats: 0.5,
        clockAnchor: (perfMs) => {
          const snap = clockRef.current.getBeatAtTimestamp(perfMs);
          return {
            isRunning: snap.isRunning,
            beatPosition: snap.beatPosition - expectedCountInBeats,
            beatDurationMs: snap.beatDurationMs,
          };
        },
        onComplete: () => {
          clockRef.current.stop();
        },
      });
    },
    [ensureSynth, replayTransport],
  );

  const startDemoSimulation = useCallback(async () => {
    await startSimulation(DEMO_TAKE);
  }, [startSimulation]);

  const stopSimulation = useCallback(() => {
    replayTransport.stop();
    if (clockRef.current.isRunning) {
      clockRef.current.stop();
    }
  }, [replayTransport]);

  const isTakeSimulated = useCallback((takeId: string) => {
    return pendingSimStartRef.current || simulatedTakeIdRef.current === takeId;
  }, []);

  return {
    ...status,
    canSimulate,
    blockedReason,
    synthMuted,
    setSynthMuted,
    toggleSynthMuted,
    startSimulation,
    startDemoSimulation,
    stopSimulation,
    isTakeSimulated,
  };
}
