import { describe, expect, it } from 'vitest';
import {
  computeDriftByBar,
  computeGrooveFillDiagnostics,
  computeGroupBreakdowns,
  detectWrapAround,
  quantizeHits,
  type RawBeatHit,
} from './index';

function makeHit(beatPosition: number, bpm = 100, overrides?: Partial<RawBeatHit>): RawBeatHit {
  const beatDurationMs = 60000 / bpm;
  return {
    timestampMs: beatPosition * beatDurationMs,
    beatPosition,
    bpmAtHit: bpm,
    midiNote: 38,
    velocity7: 100,
    velocity14: 12800,
    hiHatCc4: 80,
    groupId: 'snare',
    padLabel: 'Snare Head',
    articulationId: 'snare-head',
    ...overrides,
  };
}

describe('computeGroupBreakdowns', () => {
  it('groups hits canonically and separates per-pad articulations for drill-down', () => {
    const raw: RawBeatHit[] = [
      makeHit(0, 120, {
        midiNote: 36,
        groupId: 'kick',
        padLabel: 'Kick',
        articulationId: 'kick',
      }),
      makeHit(1, 120, {
        midiNote: 38,
        groupId: 'snare',
        padLabel: 'Snare Head',
        articulationId: 'snare-head',
      }),
      makeHit(2, 120, {
        midiNote: 38,
        groupId: 'snare',
        padLabel: 'Snare Head',
        articulationId: 'snare-head',
      }),
      makeHit(3, 120, {
        midiNote: 37,
        groupId: 'snare',
        padLabel: 'Snare Cross-Stick',
        articulationId: 'snare-xstick',
      }),
      makeHit(4, 120, {
        midiNote: 48,
        groupId: 'toms',
        padLabel: 'Tom 1',
        articulationId: 'tom-1-head',
      }),
    ];

    const quantized = quantizeHits(raw, 4, 4);
    const breakdowns = computeGroupBreakdowns(quantized, {
      histogramRangeMs: 80,
      histogramBinWidthMs: 4,
    });

    expect(breakdowns.map((g) => g.groupId)).toEqual(['kick', 'snare', 'toms']);

    const snare = breakdowns.find((g) => g.groupId === 'snare');
    expect(snare).toBeDefined();
    expect(snare?.stats.count).toBe(3);
    expect(snare?.histogramMs.range).toBe(82);
    expect(snare?.pads).toHaveLength(2);
    expect(snare?.pads[0]?.padLabel).toBe('Snare Head');
    expect(snare?.pads[0]?.midiNotes).toEqual([38]);
    expect(snare?.pads[0]?.stats.count).toBe(2);
    expect(snare?.pads[1]?.padLabel).toBe('Snare Cross-Stick');
    expect(snare?.pads[1]?.midiNotes).toEqual([37]);
    expect(snare?.pads[1]?.stats.count).toBe(1);
  });

  it('returns an empty array for empty input', () => {
    expect(computeGroupBreakdowns([])).toEqual([]);
  });
});

describe('detectWrapAround', () => {
  it('flags rushing wrap-around past -75 ms in Bar 6 at 100 BPM semiquavers', () => {
    // At 100 BPM: 1 beat = 600 ms, 16th = 150 ms, snap boundary = ±75 ms.
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      // Tight Bar 5 groove (barIndex = 4)
      makeHit(16.0, bpm),
      makeHit(17.0, bpm),
      makeHit(18.0, bpm),
      makeHit(19.0, bpm),
      // Bar 6 (barIndex = 5): rushes past -75 ms and wraps to +60..+72 ms on previous slots
      makeHit(20.0 - 58 / beatMs, bpm, { groupId: 'toms', padLabel: 'Tom 1' }),
      makeHit(20.25 - 66 / beatMs, bpm, { groupId: 'toms', padLabel: 'Tom 1' }),
      makeHit(20.5 - 78 / beatMs, bpm, { groupId: 'toms', padLabel: 'Tom 2' }), // wraps to 20.25 +72ms
      makeHit(20.75 - 88 / beatMs, bpm, { groupId: 'toms', padLabel: 'Tom 3' }), // wraps to 20.50 +62ms
    ];

    const quantized = quantizeHits(raw, 4, 4);
    const report = detectWrapAround(quantized);

    expect(report.hasWrapAround).toBe(true);
    expect(report.flaggedBarIndices).toEqual([5]);
    expect(report.totalTransitions).toBeGreaterThanOrEqual(1);
    const flag = report.flaggedBars[0];
    expect(flag?.direction).toBe('rushing-wrap');
    expect(flag?.snapBoundaryMs).toBeCloseTo(75, 4);
    expect(flag?.reason).toContain('75 ms');
  });

  it('catches bimodal wrap-around even when a steady hi-hat lands between fill hits', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      // Bar 1 (barIndex = 0) with interleaved steady hi-hats near 0 ms
      makeHit(0.0, bpm, { groupId: 'hihat-stick', padLabel: 'Hi-Hat' }),
      makeHit(0.25 - 65 / beatMs, bpm, { groupId: 'toms', padLabel: 'Tom 1' }), // -43.3%
      makeHit(0.5, bpm, { groupId: 'hihat-stick', padLabel: 'Hi-Hat' }),
      makeHit(0.75 - 82 / beatMs, bpm, { groupId: 'toms', padLabel: 'Tom 2' }), // wraps to +68 ms (+45.3%)
      makeHit(1.0, bpm, { groupId: 'hihat-stick', padLabel: 'Hi-Hat' }),
    ];

    const quantized = quantizeHits(raw, 4, 4);
    const report = detectWrapAround(quantized);

    expect(report.hasWrapAround).toBe(true);
    expect(report.flaggedBarIndices).toEqual([0]);
    expect(report.flaggedBars[0]?.direction).toBe('rushing-wrap');
    expect(report.flaggedBars[0]?.edgeHitCount).toBe(2);
  });

  it('flags dragging wrap-around (+65 ms -> -65 ms)', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(4.0 + 62 / beatMs, bpm),
      makeHit(4.25 + 88 / beatMs, bpm), // wraps to 4.50 -62ms
    ];

    const quantized = quantizeHits(raw, 4, 4);
    const report = detectWrapAround(quantized);

    expect(report.hasWrapAround).toBe(true);
    expect(report.flaggedBarIndices).toEqual([1]);
    expect(report.flaggedBars[0]?.direction).toBe('dragging-wrap');
  });

  it('produces zero false positives on tight or consistently early playing', () => {
    const bpm = 100;
    const beatMs = 600;
    const tight: RawBeatHit[] = [];
    const earlySteady: RawBeatHit[] = [];
    for (let i = 0; i < 16; i += 1) {
      const sign = i % 2 === 0 ? -1 : 1;
      tight.push(makeHit(i * 0.25 + (sign * 14) / beatMs, bpm));
      earlySteady.push(makeHit(i * 0.25 - 35 / beatMs, bpm));
    }

    expect(detectWrapAround(quantizeHits(tight, 4, 4)).hasWrapAround).toBe(false);
    expect(detectWrapAround(quantizeHits(earlySteady, 4, 4)).hasWrapAround).toBe(false);
  });

  it('ignores pre-Bar-1 warmup hits (barIndex < 0) so Bar 0 never appears in wrap warnings', () => {
    const bpm = 100;
    const raw: RawBeatHit[] = [
      // Pre-Bar-1 hits (barIndex = -1) with huge phase jump
      makeHit(-2.593, bpm),
      makeHit(-1.1382, bpm),
      // Clean Bar 1 hits
      makeHit(0.0, bpm),
      makeHit(1.0, bpm),
    ];

    const report = detectWrapAround(quantizeHits(raw, 4, 4));
    expect(report.hasWrapAround).toBe(false);
    expect(report.flaggedBarIndices).toEqual([]);
  });

  it('does not emit a false opposite-direction dragging-wrap on the exit edge of a single rushing wrap', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      // Bar 6 rushing into wrap (-53 ms -> +68 ms)
      makeHit(23.75 - 53 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick' }),
      makeHit(24.0 - 82 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick' }), // wraps to 23.75 +68ms
      // Bar 7 continues early (-68 ms, -74 ms, -55 ms, -50 ms)
      makeHit(24.0 - 68 / beatMs, bpm, { groupId: 'hihat-stick', articulationId: 'hh' }),
      makeHit(25.0 - 74 / beatMs, bpm, { groupId: 'hihat-stick', articulationId: 'hh' }),
      makeHit(25.5 - 55 / beatMs, bpm, { groupId: 'hihat-stick', articulationId: 'hh' }),
      makeHit(26.0 - 50 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick' }),
    ];

    const report = detectWrapAround(quantizeHits(raw, 4, 4));
    expect(report.hasWrapAround).toBe(true);
    expect(report.flaggedBarIndices).toEqual([5]);
    expect(report.flaggedBars[0]?.direction).toBe('rushing-wrap');
    expect(report.totalTransitions).toBe(1);
  });
});

describe('computeGrooveFillDiagnostics & enriched drift', () => {
  it('separates laid-back groove from rushing tom fills and surfaces insights', () => {
    const bpm = 120;
    const beatMs = 500;
    const raw: RawBeatHit[] = [
      // Bar 1 (barIndex = 0): laid-back groove around +4 ms (enough hits per group for >= 3)
      makeHit(0.0 + 4 / beatMs, bpm, { groupId: 'kick', padLabel: 'Kick', articulationId: 'kick' }),
      makeHit(0.5 + 3 / beatMs, bpm, {
        groupId: 'hihat-stick',
        padLabel: 'Hi-Hat',
        articulationId: 'hh-closed',
      }),
      makeHit(1.0 + 5 / beatMs, bpm, {
        groupId: 'snare',
        padLabel: 'Snare Head',
        articulationId: 'snare-head',
      }),
      makeHit(1.5 + 4 / beatMs, bpm, {
        groupId: 'hihat-stick',
        padLabel: 'Hi-Hat',
        articulationId: 'hh-closed',
      }),
      makeHit(2.0 + 4 / beatMs, bpm, { groupId: 'kick', padLabel: 'Kick', articulationId: 'kick' }),
      makeHit(2.5 + 3 / beatMs, bpm, {
        groupId: 'hihat-stick',
        padLabel: 'Hi-Hat',
        articulationId: 'hh-closed',
      }),
      makeHit(3.0 + 5 / beatMs, bpm, {
        groupId: 'snare',
        padLabel: 'Snare Head',
        articulationId: 'snare-head',
      }),
      makeHit(3.5 + 4 / beatMs, bpm, {
        groupId: 'hihat-stick',
        padLabel: 'Hi-Hat',
        articulationId: 'hh-closed',
      }),
      // Bar 2 (barIndex = 1): rushing tom fill around -18 ms
      makeHit(4.0 - 18 / beatMs, bpm, {
        groupId: 'toms',
        padLabel: 'Tom 1',
        articulationId: 'tom-1',
      }),
      makeHit(4.25 - 16 / beatMs, bpm, {
        groupId: 'toms',
        padLabel: 'Tom 2',
        articulationId: 'tom-2',
      }),
      makeHit(4.5 - 20 / beatMs, bpm, {
        groupId: 'toms',
        padLabel: 'Tom 3',
        articulationId: 'tom-3',
      }),
      makeHit(4.75 - 18 / beatMs, bpm, {
        groupId: 'toms',
        padLabel: 'Tom 3',
        articulationId: 'tom-3',
      }),
    ];

    const quantized = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(quantized);
    expect(drift).toHaveLength(2);
    expect(drift[0]?.medianMs).toBeCloseTo(4, 5);
    expect(drift[0]?.q1Ms).toBeLessThanOrEqual(drift[0]?.medianMs ?? 0);
    expect(drift[0]?.q3Ms).toBeGreaterThanOrEqual(drift[0]?.medianMs ?? 0);
    expect(drift[0]?.medianPct).toBeCloseTo((4 / 125) * 100, 4);
    expect(drift[0]?.outlierCount).toBe(0);

    const breakdowns = computeGroupBreakdowns(quantized);
    const comparison = computeGrooveFillDiagnostics(quantized, breakdowns, drift);

    expect(comparison.grooveStats.medianMs).toBeCloseTo(4, 5);
    expect(comparison.fillStats.medianMs).toBeCloseTo(-18, 5);
    expect(comparison.grooveMedianDeltaMs).toBeCloseTo(-22, 5);
    expect(comparison.groupSpreadMs).toBeGreaterThanOrEqual(20);
    expect(comparison.highDriftBars.some((b) => b.barIndex === 1 && b.isLikelyFill)).toBe(true);
    expect(comparison.insights.length).toBeGreaterThanOrEqual(2);
  });
});
