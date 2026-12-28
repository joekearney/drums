import { useCallback, useEffect, useRef, useState } from 'react';
import type { TimeSignature } from '../core/clock';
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
  return {
    id: take.id,
    title: take.title,
    beatsPerBar: take.timeSignature[0],
    hits: rawHits.map((hit) => ({
      beatPosition: hit.beatPosition,
      bpmAtHit: hit.bpmAtHit,
      timestampMs: hit.timestampMs,
      note: hit.midiNote,
      velocity7: hit.velocity7,
      velocity14: hit.velocity14,
      hiHatCc4: hit.hiHatCc4,
    })),
  };
}

export interface UseTakeSimulationOptions {
  readonly replayTransport: TakeReplayMidiTransport;
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
}

export interface TakeSimulationState extends TakeReplayStatus {
  readonly canSimulate: boolean;
  readonly blockedReason: string | null;
  readonly startSimulation: (take: StoredTake) => Promise<void>;
  readonly startDemoSimulation: () => Promise<void>;
  readonly stopSimulation: () => void;
  readonly isTakeSimulated: (takeId: string) => boolean;
}

export function useTakeSimulation({
  replayTransport,
  clock,
  practice,
}: UseTakeSimulationOptions): TakeSimulationState {
  const [status, setStatus] = useState<TakeReplayStatus>(() => replayTransport.getReplayStatus());
  const simulatedTakeIdRef = useRef<string | null>(null);
  const pendingSimStartRef = useRef(false);
  const prevRunningRef = useRef(clock.isRunning);
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const practiceRef = useRef(practice);
  practiceRef.current = practice;

  useEffect(() => {
    setStatus(replayTransport.getReplayStatus());
    return replayTransport.subscribeReplayStatus((next) => {
      setStatus(next);
    });
  }, [replayTransport]);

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
      await currentClock.start();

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
    [replayTransport],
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
    startSimulation,
    startDemoSimulation,
    stopSimulation,
    isTakeSimulated,
  };
}
