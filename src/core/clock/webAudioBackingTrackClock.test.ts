import { describe, expect, it } from 'vitest';
import { DEFAULT_BEATMAP_CLICK_STYLE, type BeatMapV1 } from './beatMapTypes';
import { WebAudioBackingTrackClock } from './webAudioBackingTrackClock';

function makeBeatMap(): BeatMapV1 {
  const times = [0.5, 1.0, 1.5, 2.0, 2.5, 3.0];
  return {
    schemaVersion: 1,
    id: 'test-bm-1',
    trackId: 'trk-1',
    revision: 1,
    status: 'approved',
    durationSec: 6.0,
    globalOffsetMs: 0,
    extractionConfig: {
      tracker: 'beat-this-final0',
      solver: 'drift-guard-v1',
      inputSource: 'full_mix',
      resampler: 'soxr_hq',
    },
    solverKnobs: {
      modeOverride: 'auto',
      bpmHint: null,
      octaveMode: 'auto',
      meterOverride: 'auto',
      downbeatPhaseOffset: 0,
      stiffness: 140,
      defaultClickStyle: DEFAULT_BEATMAP_CLICK_STYLE,
    },
    gridInfo: {
      autoMode: 'constant-grid',
      chosenMode: 'constant-grid',
      snappedBpm: 120,
      snappedToInteger: true,
      medianBpm: 120,
      hcResMedMs: 2,
      hcResP95Ms: 5,
      driftBpmPerMin: 0,
    },
    downbeatInfo: {
      meter: 4,
      phase: 0,
      phaseMargin: 0.9,
      meterScores: { '4': 0.9 },
      ambiguousBars: [],
    },
    tempoCandidates: [{ bpm: 120, label: '120.0 BPM', octaveFactor: 1 }],
    sectionSplits: [],
    timeSignatures: [{ startBeatIndex: 0, numerator: 4, denominator: 4 }],
    beats: times.map((timeSec, i) => ({
      timeSec,
      confidence: 0.95,
      isDownbeat: i % 4 === 0,
      barIndex: Math.floor(i / 4),
      beatInBar: i % 4,
    })),
    anchors: [],
    flaggedRegions: [
      {
        id: 'f1',
        kind: 'trailing_silence',
        severity: 'info',
        startSec: 4.0,
        endSec: 6.0,
        reason: 'silence',
      },
    ],
    localBpmCurve1Hz: [120, 120, 120, 120, 120, 120],
  };
}

describe('WebAudioBackingTrackClock', () => {
  it('defaults to unaccented click, supports seek, playbackRate, loop, and stem mix without AudioContext', () => {
    const clock = new WebAudioBackingTrackClock();
    clock.loadBeatMap(makeBeatMap());

    const st = clock.getState();
    expect(st.mode).toBe('backing-track');
    expect(st.accentDownbeat).toBe(false);
    expect(st.bpm).toBeCloseTo(120, 1);

    clock.seek(1.5);
    expect(clock.getTrackTimeSec()).toBeCloseTo(1.5, 5);
    expect(clock.getBeatAtTimestamp(0).beatPosition).toBeCloseTo(2.0, 5);

    clock.setPlaybackRate(0.5);
    expect(clock.getPlaybackRate()).toBe(0.5);
    expect(clock.getBeatAtTimestamp(0).bpm).toBeCloseTo(60, 1);

    clock.setStemMix({ noDrums: 0.7, drums: 0.3, click: 0.5 });
    expect(clock.getStemMix()).toEqual({ original: 0, noDrums: 0.7, drums: 0.3, click: 0.5 });

    clock.setLoop({ startBeat: 0, endBeat: 4 });
    expect(clock.getLoop()).toEqual({ startBeat: 0, endBeat: 4 });

    clock.setMuteInFlaggedSilence(false);
    clock.dispose();
  });

  it('starts at negative pre-roll time and schedules count-in clicks when countInBars = 1', async () => {
    const scheduledOscTimes: number[] = [];
    const fakeCtx = {
      currentTime: 10.0,
      state: 'running',
      destination: {},
      baseLatency: 0,
      outputLatency: 0,
      resume: async () => {},
      close: async () => {},
      createOscillator: () => {
        const osc = {
          type: 'triangle',
          frequency: {
            setValueAtTime: () => {},
            exponentialRampToValueAtTime: () => {},
          },
          connect: () => {},
          start: (t: number) => {
            scheduledOscTimes.push(t);
          },
          stop: () => {},
          disconnect: () => {},
        };
        return osc;
      },
      createGain: () => ({
        gain: {
          setValueAtTime: () => {},
          linearRampToValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
        disconnect: () => {},
      }),
      getOutputTimestamp: () => ({ contextTime: 10.0, performanceTime: 0 }),
    };

    const g = globalThis as unknown as { AudioContext?: unknown };
    const origCtx = g.AudioContext;
    g.AudioContext = function FakeAudioContext() {
      return fakeCtx;
    };
    try {
      const bm = makeBeatMap();
      const clock = new WebAudioBackingTrackClock();
      clock.loadBeatMap(bm);
      clock.setCountInBars(1);
      clock.seek(0.5); // beat 0 @ 120 BPM; 1 bar (4 beats) = 2.0 s pre-roll -> -1.5 s.
      await clock.start();

      expect(clock.getTrackTimeSec()).toBeCloseTo(-1.5, 4);
      expect(scheduledOscTimes.length).toBeGreaterThan(0);

      clock.stop();
      // Stopped playhead clamps to >= 0.0 s.
      expect(clock.getTrackTimeSec()).toBe(0);
      clock.dispose();
    } finally {
      if (origCtx === undefined) {
        delete g.AudioContext;
      } else {
        g.AudioContext = origCtx;
      }
    }
  });
});
