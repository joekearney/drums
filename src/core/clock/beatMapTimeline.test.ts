import { describe, expect, it } from 'vitest';
import { TakeReplayMidiTransport } from '../midi';
import { buildRollingNotationWindow, transcribeTakeToBars } from '../notation';
import {
  exportTakeToJson,
  importTakesFromJson,
  summarizeTake,
  validateStoredTake,
} from '../storage';
import {
  analyzeTimingHits,
  computeLiveDrift,
  quantizeHits,
  unwrapQuantizedHits,
  type RawBeatHit,
} from '../timing';
import {
  BeatMapTimeline,
  DEFAULT_BEATMAP_CLICK_STYLE,
  clampPlaybackRate,
  computeCountInStartSec,
  validateBeatMapV1,
  type BeatMapBeat,
  type BeatMapTimeSignature,
  type BeatMapV1,
} from './index';

function buildFixture(opts: {
  id: string;
  trackId: string;
  beatTimesSec: number[];
  medianBpm: number;
  timeSignatures?: BeatMapTimeSignature[];
  globalOffsetMs?: number;
  meter?: number;
}): BeatMapV1 {
  const meter = opts.meter ?? 4;
  const tss: BeatMapTimeSignature[] = opts.timeSignatures ?? [
    { startBeatIndex: 0, numerator: meter, denominator: 4 },
  ];
  const beats: BeatMapBeat[] = [];
  let barIdx = -1;
  let beatInBar = 0;
  let curMeter = tss[0]?.numerator ?? meter;
  let tsIdx = 0;
  let barStartBeat = 0;

  for (let i = 0; i < opts.beatTimesSec.length; i += 1) {
    while (tsIdx + 1 < tss.length && (tss[tsIdx + 1]?.startBeatIndex ?? Infinity) <= i) {
      tsIdx += 1;
      curMeter = tss[tsIdx]?.numerator ?? curMeter;
    }
    const isDownbeat = i === 0 || i - barStartBeat >= curMeter;
    if (isDownbeat) {
      barIdx += 1;
      beatInBar = 0;
      barStartBeat = i;
    } else {
      beatInBar += 1;
    }
    beats.push({
      timeSec: opts.beatTimesSec[i]!,
      confidence: 0.95,
      isDownbeat,
      barIndex: Math.max(0, barIdx),
      beatInBar,
    });
  }

  const dur = (opts.beatTimesSec[opts.beatTimesSec.length - 1] ?? 0) + 1.0;
  return {
    schemaVersion: 1,
    id: opts.id,
    trackId: opts.trackId,
    revision: 1,
    status: 'approved',
    durationSec: dur,
    globalOffsetMs: opts.globalOffsetMs ?? 0,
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
      autoMode: 'adaptive-tempo',
      chosenMode: 'adaptive-tempo',
      snappedBpm: null,
      snappedToInteger: false,
      medianBpm: opts.medianBpm,
      hcResMedMs: 5.0,
      hcResP95Ms: 14.0,
      driftBpmPerMin: 0.4,
    },
    downbeatInfo: {
      meter,
      phase: 0,
      phaseMargin: 0.9,
      meterScores: { '4': 0.9 },
      ambiguousBars: [],
    },
    tempoCandidates: [{ bpm: opts.medianBpm, label: `${opts.medianBpm} BPM`, octaveFactor: 1 }],
    sectionSplits: [],
    timeSignatures: tss,
    beats,
    anchors: [],
    flaggedRegions: [],
    localBpmCurve1Hz: [opts.medianBpm],
  };
}

function makeQueenBeeAccelerando(): BeatMapV1 {
  const times: number[] = [];
  let t = 1.0;
  // 48 beats accelerating smoothly from 114.8 BPM to 120.1 BPM
  for (let i = 0; i < 48; i += 1) {
    times.push(t);
    const bpm = 114.8 + (120.1 - 114.8) * (i / 47);
    t += 60 / bpm;
  }
  return buildFixture({
    id: 'qb-rev-0001',
    trackId: 'trk-qb',
    beatTimesSec: times,
    medianBpm: 117.4,
  });
}

function makeFourJazz(): BeatMapV1 {
  const times: number[] = [];
  let t = 0.5;
  for (let i = 0; i < 32; i += 1) {
    times.push(t);
    t += 60 / 180.4;
  }
  return buildFixture({
    id: 'four-rev-0001',
    trackId: 'trk-four',
    beatTimesSec: times,
    medianBpm: 180.4,
    globalOffsetMs: 25,
  });
}

function makeTwoManyKicksModulation(): BeatMapV1 {
  const times: number[] = [];
  let t = 0.0;
  // Bar 0: 4/4 at 130.4 BPM (beats 0..3)
  // Bar 1: 3/4 at 130.4 BPM (beats 4..6)
  // Bar 2+: 4/4 at 83.3 BPM (beats 7..18)
  for (let i = 0; i < 7; i += 1) {
    times.push(t);
    t += 60 / 130.4;
  }
  for (let i = 7; i < 23; i += 1) {
    times.push(t);
    t += 60 / 83.3;
  }
  return buildFixture({
    id: 'tmk-rev-0001',
    trackId: 'trk-tmk',
    beatTimesSec: times,
    medianBpm: 130.4,
    timeSignatures: [
      { startBeatIndex: 0, numerator: 4, denominator: 4 },
      { startBeatIndex: 4, numerator: 3, denominator: 4 },
      { startBeatIndex: 7, numerator: 4, denominator: 4 },
    ],
  });
}

describe('BeatMapTimeline & validateBeatMapV1', () => {
  it('validates valid BeatMapV1 and rejects non-monotonic beats', () => {
    const bm = makeQueenBeeAccelerando();
    const ok = validateBeatMapV1(bm);
    expect(ok.ok).toBe(true);
    expect(bm.solverKnobs.defaultClickStyle.accentDownbeat).toBe(false);

    const bad = {
      ...bm,
      beats: [
        { ...bm.beats[0]!, timeSec: 2.0 },
        { ...bm.beats[1]!, timeSec: 1.5 },
      ],
    };
    const err = validateBeatMapV1(bad);
    expect(err.ok).toBe(false);
  });

  it('round-trips beat↔time cleanly including sequential cursor, negative count-in, and tail', () => {
    const bm = makeQueenBeeAccelerando();
    const tl = new BeatMapTimeline(bm);

    // Negative count-in
    const openingSec = bm.beats[1]!.timeSec - bm.beats[0]!.timeSec;
    expect(tl.getBeatAtTimeSec(bm.beats[0]!.timeSec - 2 * openingSec)).toBeCloseTo(-2, 6);
    expect(tl.getTimeSecForBeat(-2)).toBeCloseTo(bm.beats[0]!.timeSec - 2 * openingSec, 6);
    expect(tl.getSnapshotAtTrackTimeSec(0.1).isCountIn).toBe(true);

    // Sequential forward scan + random jumps (exercises cursor and binary search)
    for (let b = 0; b <= 47; b += 0.25) {
      const t = tl.getTimeSecForBeat(b);
      expect(tl.getBeatAtTimeSec(t)).toBeCloseTo(b, 6);
    }
    for (const b of [40.5, 3.2, 46.9, 0.0, 22.75, 50.5]) {
      const t = tl.getTimeSecForBeat(b);
      expect(tl.getBeatAtTimeSec(t)).toBeCloseTo(b, 6);
    }
  });

  it('applies globalOffsetMs and playbackRate scaling cleanly', () => {
    const bm = makeFourJazz();
    const tl1 = new BeatMapTimeline(bm, 1.0);
    expect(tl1.getTimeSecForBeat(0)).toBeCloseTo(0.525, 6);
    expect(tl1.getBpmAtBeat(0)).toBeCloseTo(180.4, 2);

    const tlSlow = new BeatMapTimeline(bm, 0.5);
    expect(tlSlow.getBpmAtBeat(0)).toBeCloseTo(90.2, 2);
    expect(tlSlow.getTimeMsForBeat(4)).toBeCloseTo(tl1.getTimeMsForBeat(4) * 2, 4);

    const tlFast = new BeatMapTimeline(bm, 1.25);
    expect(tlFast.getBpmAtBeat(0)).toBeCloseTo(180.4 * 1.25, 2);
    expect(clampPlaybackRate(2.0)).toBe(1.25);
    expect(clampPlaybackRate(0.1)).toBe(0.5);
  });

  it('tracks cumulative variable-meter bar boundaries (4/4 -> 3/4 -> 4/4)', () => {
    const bm = makeTwoManyKicksModulation();
    const tl = new BeatMapTimeline(bm);

    expect(tl.getBarIndexForBeat(0)).toBe(0);
    expect(tl.getBarIndexForBeat(3.9)).toBe(0);
    expect(tl.getBarIndexForBeat(4)).toBe(1);
    expect(tl.getBarIndexForBeat(6.9)).toBe(1);
    expect(tl.getBarIndexForBeat(7)).toBe(2);
    expect(tl.getBarIndexForBeat(10.9)).toBe(2);
    expect(tl.getBarIndexForBeat(11)).toBe(3);

    expect(tl.getBarStartBeat(0)).toBe(0);
    expect(tl.getBarStartBeat(1)).toBe(4);
    expect(tl.getBarStartBeat(2)).toBe(7);
    expect(tl.getBarStartBeat(3)).toBe(11);

    expect(tl.getTimeSignatureForBar(0)).toEqual({ numerator: 4, denominator: 4 });
    expect(tl.getTimeSignatureForBar(1)).toEqual({ numerator: 3, denominator: 4 });
    expect(tl.getTimeSignatureForBar(2)).toEqual({ numerator: 4, denominator: 4 });
    expect(tl.getBeatInBar(7.5)).toBeCloseTo(1.5, 6);
  });
});

describe('Variable-tempo timing, notation, replay & storage integration', () => {
  it('measures ~0 ms error and steady drift for exact playing on a Queen Bee accelerando', () => {
    const tl = new BeatMapTimeline(makeQueenBeeAccelerando());
    const hits: RawBeatHit[] = [];
    for (let i = 0; i < 40; i += 1) {
      const beat = i * 0.5;
      hits.push({
        timestampMs: tl.getTimeMsForBeat(beat),
        beatPosition: beat,
        bpmAtHit: tl.getBpmAtBeat(beat),
        midiNote: 36,
        velocity7: 100,
        velocity14: 100 << 7,
        hiHatCc4: null,
      });
    }

    const analysis = analyzeTimingHits(hits, {
      subdivisionMode: 2,
      timeMap: tl,
      meterMap: tl,
    });
    expect(Math.abs(analysis.stats.medianMs)).toBeLessThan(0.01);
    expect(analysis.stats.stdDevMs).toBeLessThan(0.01);

    const liveDrift = computeLiveDrift(analysis.hits, 4, { meterMap: tl });
    expect(liveDrift.status).toBe('steady');
  });

  it('quantizes and phase-unwraps accurately across a tempo modulation and meter change', () => {
    const tl = new BeatMapTimeline(makeTwoManyKicksModulation());
    const hits: RawBeatHit[] = [
      // Late beat 6.0 (in 3/4 Bar 1) pushed by 20 ms
      {
        timestampMs: tl.getTimeMsForBeat(6) + 20,
        beatPosition: tl.getBeatAtTimeSec((tl.getTimeMsForBeat(6) + 20) / 1000),
        bpmAtHit: tl.getBpmAtBeat(6),
        midiNote: 38,
        velocity7: 100,
        velocity14: 100 << 7,
        hiHatCc4: null,
      },
      // Exact beat 7.0 (downbeat of 4/4 Bar 2, after modulation to 83.3 BPM)
      {
        timestampMs: tl.getTimeMsForBeat(7),
        beatPosition: 7,
        bpmAtHit: tl.getBpmAtBeat(7),
        midiNote: 36,
        velocity7: 100,
        velocity14: 100 << 7,
        hiHatCc4: null,
      },
    ];
    const q = quantizeHits(hits, 4, 4, 45, 40, tl, tl);
    expect(q[0]!.barIndex).toBe(1);
    expect(q[0]!.errorMs).toBeCloseTo(20, 2);
    expect(q[1]!.barIndex).toBe(2);
    expect(q[1]!.errorMs).toBeCloseTo(0, 2);

    const unwrapped = unwrapQuantizedHits(q, { timeMap: tl, meterMap: tl });
    expect(unwrapped[0]!.barIndex).toBe(1);
    expect(unwrapped[1]!.barIndex).toBe(2);
  });

  it('transcribes variable-meter bars using cumulative barStartBeat (Bar 2 starts at beat 7)', () => {
    const tl = new BeatMapTimeline(makeTwoManyKicksModulation());
    const hits: RawBeatHit[] = [
      { timestampMs: 0, beatPosition: 0, bpmAtHit: 130.4, midiNote: 36, velocity7: 100, velocity14: 100 << 7, hiHatCc4: null },
      { timestampMs: tl.getTimeMsForBeat(4), beatPosition: 4, bpmAtHit: 130.4, midiNote: 38, velocity7: 100, velocity14: 100 << 7, hiHatCc4: null },
      { timestampMs: tl.getTimeMsForBeat(7), beatPosition: 7, bpmAtHit: 83.3, midiNote: 36, velocity7: 100, velocity14: 100 << 7, hiHatCc4: null },
    ];
    const q = quantizeHits(hits, 4, 4, 45, 40, tl, tl);
    const bars = transcribeTakeToBars(q, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      getTimeSignatureForBar: (barIdx) => tl.getTimeSignatureForBar(barIdx),
      getBarStartBeat: (barIdx) => tl.getBarStartBeat(barIdx),
    });

    expect(bars.length).toBe(3);
    expect(bars[0]!.timeSignature).toEqual({ numerator: 4, denominator: 4 });
    expect(bars[1]!.timeSignature).toEqual({ numerator: 3, denominator: 4 });
    expect(bars[2]!.timeSignature).toEqual({ numerator: 4, denominator: 4 });
    expect(bars[2]!.hitCount).toBe(1);

    const win = buildRollingNotationWindow(q, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      windowBars: 3,
      currentTakeBeat: 7.5,
      beatDurationMs: tl.getBeatDurationMsAtBeat(7.5),
      isRunning: true,
      getTimeSignatureForBar: (barIdx) => tl.getTimeSignatureForBar(barIdx),
      getBarStartBeat: (barIdx) => tl.getBarStartBeat(barIdx),
      getBarIndexForBeat: (b) => tl.getBarIndexForBeat(b),
    });
    expect(win.activeBarIndex).toBe(2);
    expect(win.slots[1]!.bar.timeSignature).toEqual({ numerator: 3, denominator: 4 });
  });

  it('honors getPerfTimeForBeat in TakeReplayMidiTransport for variable-tempo replay', () => {
    const scheduled: Array<{ delayMs: number; cb: () => void }> = [];
    let fakeNow = 1000;
    const transport = new TakeReplayMidiTransport({
      timers: {
        now: () => fakeNow,
        setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
        clearInterval: () => {},
        setTimeout: ((cb: () => void, ms?: number) => {
          scheduled.push({ delayMs: ms ?? 0, cb });
          return scheduled.length as unknown as ReturnType<typeof setTimeout>;
        }) as unknown as typeof setTimeout,
        clearTimeout: () => {},
      },
    });

    const emittedTs: number[] = [];
    transport.subscribeEvents((ev) => {
      if (ev.type === 'note-hit') emittedTs.push(ev.timestampMs);
    });

    transport.start(
      {
        id: 'var-seq',
        title: 'Var',
        beatsPerBar: 4,
        hits: [
          { beatPosition: 0, bpmAtHit: 120, timestampMs: 0, note: 36, velocity7: 100, velocity14: 100 << 7, hiHatCc4: null },
          { beatPosition: 0.1, bpmAtHit: 120, timestampMs: 50, note: 38, velocity7: 100, velocity14: 100 << 7, hiHatCc4: null },
        ],
      },
      {
        clockAnchor: () => ({ isRunning: true, beatPosition: 0, beatDurationMs: 500 }),
        // Custom non-linear curve: beat 0.1 maps to 1042 ms (not 1050 ms!)
        getPerfTimeForBeat: (beat) => 1000 + beat * 420,
      },
    );

    for (const s of scheduled) {
      fakeNow = 1000 + s.delayMs;
      s.cb();
    }
    transport.stop();
    expect(emittedTs).toEqual([1000, 1042]);
  });

  it('validates optional StoredTakeV1.trackRef and preserves backwards compatibility', () => {
    const base = {
      schemaVersion: 1 as const,
      id: 'take-var-1',
      createdAt: '2027-01-01T12:00:00.000Z',
      title: 'Queen Bee Practice',
      kitProfileId: 'roland-v51-td516',
      clockMode: 'backing-track' as const,
      timeSignature: [4, 4] as const,
      subdivisionOverride: null,
      t: [1000, 1500],
      b: [0, 1],
      bpm: [115, 116],
      n: [36, 38],
      v7: [96, 104],
      v14: [96 << 7, 104 << 7],
      hh: [null, null],
    };

    // Without trackRef
    const noRef = validateStoredTake(base);
    expect(noRef.ok).toBe(true);
    if (noRef.ok) expect(noRef.value.trackRef).toBeUndefined();

    // With valid trackRef + JSON export/import round-trip
    const withRef = {
      ...base,
      trackRef: {
        trackId: 'trk-qb',
        trackTitle: 'Queen Bee',
        trackArtist: 'Joshua Milo',
        beatMapId: 'qb-rev-0001',
        beatMapRevision: 1,
        beatMapStatus: 'approved' as const,
        playbackRate: 0.9,
      },
    };
    const res = validateStoredTake(withRef);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(summarizeTake(res.value).trackRef?.trackId).toBe('trk-qb');
      const roundTrip = importTakesFromJson(exportTakeToJson(res.value));
      expect(roundTrip.ok).toBe(true);
      if (roundTrip.ok) {
        expect(roundTrip.value[0]?.trackRef?.playbackRate).toBe(0.9);
      }
    }

    // Invalid trackRef rejected
    const badRef = validateStoredTake({
      ...base,
      trackRef: { ...withRef.trackRef, playbackRate: -1 },
    });
    expect(badRef.ok).toBe(false);
  });

  it('computes count-in pre-roll start time in 0, 1, and 2 bar modes', () => {
    const bm = makeQueenBeeAccelerando();
    const tl = new BeatMapTimeline(bm);
    const openingSec = bm.beats[1]!.timeSec - bm.beats[0]!.timeSec;
    const firstBeat = bm.beats[0]!.timeSec;

    expect(computeCountInStartSec(tl, 0, 0)).toBe(0);
    expect(computeCountInStartSec(tl, 5, 0)).toBe(5);
    // 1 bar (4 beats) before 0.0 s uses opening beat duration.
    const beatAtZero = tl.getBeatAtTimeSec(0);
    expect(computeCountInStartSec(tl, 0, 1)).toBeCloseTo(
      firstBeat + (beatAtZero - 4) * openingSec,
      5,
    );
    // 2 bars (8 beats) before beat 0.
    expect(computeCountInStartSec(tl, firstBeat, 2)).toBeCloseTo(firstBeat - 8 * openingSec, 5);
  });
});
