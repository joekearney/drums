import { describe, expect, it } from 'vitest';
import {
  BeatTimeline,
  TIME_SIGNATURE_PRESETS,
  bpmToBeatDurationMs,
  clampBpm,
  classifyBeatAccent,
  computeAutoLatencyMs,
} from './beatTimeline';

describe('clock helpers', () => {
  it('clamps BPM and converts to beat duration accurately', () => {
    expect(clampBpm(10)).toBe(30);
    expect(clampBpm(400)).toBe(300);
    expect(clampBpm(120.46)).toBe(120.5);
    expect(bpmToBeatDurationMs(120)).toBe(500);
    expect(bpmToBeatDurationMs(60)).toBe(1000);
  });

  it('computes auto latency in ms from seconds safely', () => {
    expect(computeAutoLatencyMs(0.005, 0.0075)).toBe(12.5);
    expect(computeAutoLatencyMs(undefined, 0.01)).toBe(10);
    expect(computeAutoLatencyMs(-0.1, Number.NaN)).toBe(0);
  });

  it('classifies accents for downbeats, 6/8 secondary pulse, beats, and subdivisions', () => {
    const ts44 = { numerator: 4 as const, denominator: 4 as const };
    const ts68 = { numerator: 6 as const, denominator: 8 as const };

    expect(classifyBeatAccent(1, 0, ts44)).toBe('downbeat');
    expect(classifyBeatAccent(2, 0, ts44)).toBe('beat');
    expect(classifyBeatAccent(1, 1, ts44)).toBe('subdivision');

    expect(classifyBeatAccent(1, 0, ts68)).toBe('downbeat');
    expect(classifyBeatAccent(4, 0, ts68)).toBe('secondary');
    expect(classifyBeatAccent(2, 0, ts68)).toBe('beat');
    expect(classifyBeatAccent(4, 1, ts68)).toBe('subdivision');
  });

  it('provides 3/4, 4/4, 5/4, and 6/8 presets', () => {
    expect(TIME_SIGNATURE_PRESETS.map((t) => `${t.numerator}/${t.denominator}`)).toEqual([
      '3/4',
      '4/4',
      '5/4',
      '6/8',
    ]);
  });
});

describe('BeatTimeline', () => {
  it('computes exact beat and bar positions across time signatures at 120 BPM', () => {
    const timeline = new BeatTimeline();
    timeline.start(1000, 120, { numerator: 4, denominator: 4 });

    expect(timeline.getBeatAtTimestamp(1000)).toMatchObject({
      isRunning: true,
      beatPosition: 0,
      barIndex: 0,
      beatInBar: 1,
      bpm: 120,
      beatDurationMs: 500,
    });

    expect(timeline.getBeatAtTimestamp(2250)).toMatchObject({
      beatPosition: 2.5,
      barIndex: 0,
      beatInBar: 3.5,
    });

    expect(timeline.getBeatAtTimestamp(3000)).toMatchObject({
      beatPosition: 4,
      barIndex: 1,
      beatInBar: 1,
    });

    timeline.setTimeSignature({ numerator: 3, denominator: 4 });
    expect(timeline.getBeatAtTimestamp(2500)).toMatchObject({
      beatPosition: 3,
      barIndex: 1,
      beatInBar: 1,
    });

    timeline.setTimeSignature({ numerator: 5, denominator: 4 });
    expect(timeline.getBeatAtTimestamp(3500)).toMatchObject({
      beatPosition: 5,
      barIndex: 1,
      beatInBar: 1,
    });

    timeline.setTimeSignature({ numerator: 6, denominator: 8 });
    expect(timeline.getBeatAtTimestamp(4000)).toMatchObject({
      beatPosition: 6,
      barIndex: 1,
      beatInBar: 1,
    });
  });

  it('preserves exact phase across mid-session BPM changes', () => {
    const timeline = new BeatTimeline();
    timeline.start(1000, 120, { numerator: 4, denominator: 4 }); // 500 ms/beat
    // At t = 3000 ms, beatPosition is exactly 4.0. Switch to 150 BPM (400 ms/beat).
    timeline.setBpm(3000, 150);

    // Hit before change still resolves at 120 BPM.
    const before = timeline.getBeatAtTimestamp(2000);
    expect(before.bpm).toBe(120);
    expect(before.beatPosition).toBeCloseTo(2.0, 6);

    // At change boundary, no phase jump.
    const atChange = timeline.getBeatAtTimestamp(3000);
    expect(atChange.bpm).toBe(150);
    expect(atChange.beatPosition).toBeCloseTo(4.0, 6);

    // 400 ms later -> beat 5.0.
    const after = timeline.getBeatAtTimestamp(3400);
    expect(after.bpm).toBe(150);
    expect(after.beatPosition).toBeCloseTo(5.0, 6);

    // Inverse lookup matches.
    expect(timeline.getPerfTimeForBeat(2)).toBeCloseTo(2000, 6);
    expect(timeline.getPerfTimeForBeat(5)).toBeCloseTo(3400, 6);
  });

  it('handles negative pre-downbeat hits and manual latency offset cleanly', () => {
    const timeline = new BeatTimeline();
    timeline.start(1000, 120, { numerator: 4, denominator: 4 });

    // 10 ms early before beat 1
    const early = timeline.getBeatAtTimestamp(990);
    expect(early.beatPosition).toBeCloseTo(-0.02, 6);
    expect(early.barIndex).toBe(-1);

    // Manual offset of +15 ms means audible click is 15 ms later -> hit at 1015 ms is on beat 0.0
    const offset = timeline.getBeatAtTimestamp(1015, 15);
    expect(offset.beatPosition).toBeCloseTo(0, 6);
  });
});
