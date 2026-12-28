import { describe, expect, it } from 'vitest';
import {
  analyzeTimingHits,
  buildTimingHistogram,
  classifyTimingZone,
  computeDriftByBar,
  computeTimingStats,
  detectSubdivision,
  quantizeHit,
  quantizeHits,
  type RawBeatHit,
  type SubdivisionGrid,
} from './index';

function makeHit(
  beatPosition: number,
  bpmAtHit = 120,
  overrides?: Partial<RawBeatHit>,
): RawBeatHit {
  const beatDurationMs = 60000 / bpmAtHit;
  return {
    timestampMs: beatPosition * beatDurationMs,
    beatPosition,
    bpmAtHit,
    midiNote: 38,
    velocity7: 100,
    velocity14: 12800,
    hiHatCc4: 80,
    groupId: 'snare',
    padLabel: 'Snare Head',
    ...overrides,
  };
}

function makeGridHits(
  subdivision: SubdivisionGrid,
  beats = 4,
  bpm = 120,
  offsetsMs: readonly number[] = [0],
): RawBeatHit[] {
  const beatDurationMs = 60000 / bpm;
  const totalSlots = beats * subdivision;
  const hits: RawBeatHit[] = [];
  for (let i = 0; i < totalSlots; i += 1) {
    const offsetMs = offsetsMs[i % offsetsMs.length] ?? 0;
    const beatPosition = i / subdivision + offsetMs / beatDurationMs;
    hits.push(makeHit(beatPosition, bpm));
  }
  return hits;
}

describe('quantizeHit / quantizeHits', () => {
  it('quantizes exact hits on 1/4, 8th, 16th, triplet, and sextuplet grids to 0 ms error', () => {
    const grids: readonly SubdivisionGrid[] = [1, 2, 3, 4, 6];
    for (const grid of grids) {
      const hits = makeGridHits(grid, 2, 120);
      const quantized = quantizeHits(hits, grid);
      expect(quantized).toHaveLength(2 * grid);
      for (const q of quantized) {
        expect(q.errorMs).toBeCloseTo(0, 10);
        expect(q.errorPctOfSubdivision).toBeCloseTo(0, 10);
        expect(q.isOutlier).toBe(false);
        expect(Object.is(q.errorMs, -0)).toBe(false);
      }
      const stats = computeTimingStats(quantized);
      expect(stats.meanMs).toBeCloseTo(0, 10);
      expect(stats.stdDevMs).toBeCloseTo(0, 10);
      expect(stats.pctWithin10ms).toBe(100);
      const hist = buildTimingHistogram(quantized);
      const centerBin = hist.bins.find((b) => b.center === 0);
      expect(centerBin?.count).toBe(quantized.length);
    }
  });

  it('handles uniform early and late bias with zero spread', () => {
    const earlyHits = quantizeHits(makeGridHits(4, 2, 120, [-12]), 4);
    const earlyStats = computeTimingStats(earlyHits);
    expect(earlyStats.meanMs).toBeCloseTo(-12, 6);
    expect(earlyStats.medianMs).toBeCloseTo(-12, 6);
    expect(earlyStats.stdDevMs).toBeCloseTo(0, 6);
    expect(earlyStats.iqrMs).toBeCloseTo(0, 6);
    expect(earlyStats.pctWithin10ms).toBe(0);
    expect(earlyStats.pctWithin20ms).toBe(100);

    const earlyHist = buildTimingHistogram(earlyHits);
    const targetEarlyBin = earlyHist.bins.find((b) => b.min <= -12 && -12 < b.max);
    expect(targetEarlyBin?.count).toBe(earlyHits.length);
    expect(targetEarlyBin?.zone).toBe('early');

    const lateHits = quantizeHits(makeGridHits(4, 2, 120, [15]), 4);
    const lateStats = computeTimingStats(lateHits);
    expect(lateStats.meanMs).toBeCloseTo(15, 6);
    expect(lateStats.medianMs).toBeCloseTo(15, 6);
    expect(lateStats.stdDevMs).toBeCloseTo(0, 6);
    expect(lateStats.pctWithin10ms).toBe(0);
    expect(lateStats.pctWithin20ms).toBe(100);

    const lateHist = buildTimingHistogram(lateHits);
    const targetLateBin = lateHist.bins.find((b) => b.min <= 15 && 15 < b.max);
    expect(targetLateBin?.count).toBe(lateHits.length);
    expect(targetLateBin?.zone).toBe('late');
  });

  it('assigns negative early Beat 1 hits and bar wrap-around hits to the snapped bar', () => {
    // At 120 BPM, 1 beat = 500 ms. -0.02 beats = -10 ms before Beat 1 of Bar 1.
    const pickup = quantizeHit(makeHit(-0.02, 120), 4, 4);
    expect(pickup.gridBeatPosition).toBe(0);
    expect(pickup.barIndex).toBe(0);
    expect(pickup.errorMs).toBeCloseTo(-10, 6);
    expect(pickup.isOutlier).toBe(false);

    // 3.98 beats in 4/4 is 10 ms early for beat 4.0 (Beat 1 of Bar 2 -> barIndex 1).
    const wrap = quantizeHit(makeHit(3.98, 120), 4, 4);
    expect(wrap.gridBeatPosition).toBe(4);
    expect(wrap.barIndex).toBe(1);
    expect(wrap.errorMs).toBeCloseTo(-10, 6);
    expect(wrap.isOutlier).toBe(false);
  });

  it('flags outliers by both absolute ms threshold and relative % threshold', () => {
    // At 120 BPM, 16th = 125 ms. 52 ms is > 45 ms and > 40%.
    const slowOutlier = quantizeHit(makeHit(52 / 500, 120), 4, 4);
    expect(slowOutlier.isOutlier).toBe(true);

    // At 200 BPM, 16th = 75 ms. 32 ms is < 45 ms, but 32/75 = 42.7% >= 40%.
    const fastOutlier = quantizeHit(makeHit(32 / 300, 200), 4, 4);
    expect(fastOutlier.errorMs).toBeCloseTo(32, 6);
    expect(fastOutlier.errorPctOfSubdivision).toBeCloseTo((32 / 75) * 100, 5);
    expect(fastOutlier.isOutlier).toBe(true);
  });

  it('computes errorMs against each hit bpmAtHit across mid-take tempo changes', () => {
    const slowHit = quantizeHit(makeHit(1.02, 100), 4, 4); // 600 ms/beat -> +12 ms
    const fastHit = quantizeHit(makeHit(2.02, 150), 4, 4); // 400 ms/beat -> +8 ms
    expect(slowHit.errorMs).toBeCloseTo(12, 6);
    expect(fastHit.errorMs).toBeCloseTo(8, 6);
    const stats = computeTimingStats([slowHit, fastHit]);
    expect(stats.meanMs).toBeCloseTo(10, 6);
    expect(stats.pctWithin10ms).toBe(50);
    expect(stats.pctWithin20ms).toBe(100);
  });
});

describe('detectSubdivision', () => {
  it('defaults to straight 16ths for empty input and pure quarter/8th notes (mild straight prior)', () => {
    expect(detectSubdivision([]).subdivision).toBe(4);
    expect(detectSubdivision([]).isAuto).toBe(true);

    const quarters = makeGridHits(1, 4, 120);
    expect(detectSubdivision(quarters).subdivision).toBe(4);
    expect(detectSubdivision(quarters).feel).toBe('straight');

    const eighths = makeGridHits(2, 4, 120);
    expect(detectSubdivision(eighths).subdivision).toBe(4);
    expect(detectSubdivision(eighths).feel).toBe('straight');
  });

  it('detects straight 16ths, triplets, and sextuplets accurately', () => {
    const straight16 = makeGridHits(4, 4, 120, [-4, 3, 5, -2]);
    const r4 = detectSubdivision(straight16);
    expect(r4.subdivision).toBe(4);
    expect(r4.feel).toBe('straight');

    const triplets = makeGridHits(3, 4, 120, [-3, 4, -2]);
    const r3 = detectSubdivision(triplets);
    expect(r3.subdivision).toBe(3);
    expect(r3.feel).toBe('triplet');

    const sextuplets = makeGridHits(6, 4, 110, [-2, 3, -1, 2, -3, 1]);
    const r6 = detectSubdivision(sextuplets);
    expect(r6.subdivision).toBe(6);
    expect(r6.feel).toBe('triplet');
  });

  it('keeps high-jitter straight fills on straight 4 instead of falsely snapping to 6', () => {
    const highJitterStraight = makeGridHits(
      4,
      4,
      120,
      [-34, 32, -28, 30, 36, -33, 29, -35, 31, -30, 34, -27, -32, 35, -29, 33],
    );
    const detection = detectSubdivision(highJitterStraight);
    expect(detection.subdivision).toBe(4);
    expect(detection.feel).toBe('straight');

    const analysis = analyzeTimingHits(highJitterStraight);
    expect(analysis.stats.stdDevMs).toBeGreaterThan(25);
    expect(analysis.stats.iqrMs).toBeGreaterThan(50);
    expect(analysis.stats.outlierCount).toBe(0);
  });

  it('honors manual subdivision overrides for all supported grids', () => {
    const triplets = makeGridHits(3, 2, 120);
    const grids: readonly SubdivisionGrid[] = [1, 2, 3, 4, 6];
    for (const grid of grids) {
      const result = detectSubdivision(triplets, grid);
      expect(result.subdivision).toBe(grid);
      expect(result.isAuto).toBe(false);
      expect(result.mode).toBe(grid);
      expect(result.feel).toBe(grid === 3 || grid === 6 ? 'triplet' : 'straight');
    }
  });
});

describe('histogram, stats, drift, and empty input handling', () => {
  it('returns zeroed stats, symmetric empty bins, and empty drift for empty input', () => {
    const analysis = analyzeTimingHits([]);
    expect(analysis.hits).toEqual([]);
    expect(analysis.driftByBar).toEqual([]);
    expect(analysis.stats).toEqual({
      count: 0,
      meanMs: 0,
      stdDevMs: 0,
      medianMs: 0,
      iqrMs: 0,
      pctWithin10ms: 0,
      pctWithin20ms: 0,
      outlierCount: 0,
      meanPctOfSubdivision: 0,
      stdDevPctOfSubdivision: 0,
      medianPctOfSubdivision: 0,
      iqrPctOfSubdivision: 0,
    });
    expect(analysis.histogramMs.bins.length % 2).toBe(1);
    expect(analysis.histogramMs.range).toBe(50);
    expect(analysis.histogramMs.maxBinCount).toBe(0);
    expect(analysis.histogramMs.totalCount).toBe(0);
    expect(analysis.histogramMs.underflowCount).toBe(0);
    expect(analysis.histogramMs.overflowCount).toBe(0);
    const first = analysis.histogramMs.bins[0];
    const last = analysis.histogramMs.bins[analysis.histogramMs.bins.length - 1];
    expect(first?.min).toBe(-50);
    expect(last?.max).toBe(50);
    expect(classifyTimingZone(-11)).toBe('early');
    expect(classifyTimingZone(0)).toBe('on-time');
    expect(classifyTimingZone(10)).toBe('on-time');
    expect(classifyTimingZone(11)).toBe('late');
  });

  it('tracks histogram underflow and overflow counts cleanly', () => {
    const hits = [
      quantizeHit(makeHit(-60 / 500, 120), 4), // -60 ms -> underflow
      quantizeHit(makeHit(1 + 50 / 500, 120), 4), // +50 ms -> last bin edge (included)
      quantizeHit(makeHit(2 + 58 / 500, 120), 4), // +58 ms -> overflow
      quantizeHit(makeHit(3, 120), 4), // 0 ms -> center bin
    ];
    const hist = buildTimingHistogram(hits, { unit: 'ms', range: 50, binWidth: 4 });
    expect(hist.totalCount).toBe(4);
    expect(hist.underflowCount).toBe(1);
    expect(hist.overflowCount).toBe(1);
    const lastBin = hist.bins[hist.bins.length - 1];
    expect(lastBin?.count).toBe(1);
    const centerBin = hist.bins.find((b) => b.center === 0);
    expect(centerBin?.count).toBe(1);
  });

  it('computes per-bar drift points sorted by barIndex', () => {
    const bar0 = makeGridHits(1, 4, 120, [-10]).map((h) => ({ ...h }));
    const bar1 = makeGridHits(1, 4, 120, [0]).map((h) => ({
      ...h,
      beatPosition: h.beatPosition + 4,
    }));
    const bar2 = makeGridHits(1, 4, 120, [14]).map((h) => ({
      ...h,
      beatPosition: h.beatPosition + 8,
    }));
    const quantized = quantizeHits([...bar2, ...bar0, ...bar1], 4, 4);
    const drift = computeDriftByBar(quantized);
    expect(drift).toHaveLength(3);
    expect(drift[0]?.barIndex).toBe(0);
    expect(drift[0]?.meanMs).toBeCloseTo(-10, 6);
    expect(drift[1]?.barIndex).toBe(1);
    expect(drift[1]?.meanMs).toBeCloseTo(0, 6);
    expect(drift[2]?.barIndex).toBe(2);
    expect(drift[2]?.meanMs).toBeCloseTo(14, 6);
  });
});
