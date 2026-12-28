import { describe, expect, it } from 'vitest';
import type { InstrumentGroupId } from '../kit';
import {
  VELOCITY_HISTOGRAM_MAX,
  analyzeDynamicsHits,
  buildVelocityHistogram,
  computeBeatPositionDynamics,
  computeDynamicsStats,
  detectDynamicLayers,
  effectiveVelocity,
  hasHiResVelocity,
  isOnBeatHit,
  type QuantizedHit,
  type SubdivisionGrid,
} from './index';

function makeHit(options: {
  gridIndex: number;
  subdivision?: SubdivisionGrid;
  velocity7: number;
  velocity14?: number;
  groupId?: InstrumentGroupId;
  padLabel?: string;
  articulationId?: string;
  midiNote?: number;
}): QuantizedHit {
  const subdivision = options.subdivision ?? 4;
  const velocity14 = options.velocity14 ?? options.velocity7 << 7;
  const gridBeatPosition = options.gridIndex / subdivision;
  return {
    hit: {
      timestampMs: 1000 + gridBeatPosition * 500,
      beatPosition: gridBeatPosition,
      bpmAtHit: 120,
      midiNote: options.midiNote ?? 38,
      velocity7: options.velocity7,
      velocity14,
      hiHatCc4: null,
      groupId: options.groupId ?? 'snare',
      padLabel: options.padLabel ?? 'Snare Head',
      articulationId: options.articulationId ?? 'snare-head',
    },
    subdivision,
    gridIndex: options.gridIndex,
    gridBeatPosition,
    errorBeats: 0,
    errorMs: 0,
    errorPctOfSubdivision: 0,
    subdivisionDurationMs: 500 / subdivision,
    barIndex: Math.floor(gridBeatPosition / 4),
    isOutlier: false,
  };
}

describe('velocity dynamics helpers', () => {
  it('computes 14-bit effectiveVelocity, fallback to 7-bit, and hi-res detection', () => {
    expect(effectiveVelocity({ velocity7: 100, velocity14: (100 << 7) | 64 })).toBeCloseTo(
      100.5,
      5,
    );
    expect(effectiveVelocity({ velocity7: 88, velocity14: 0 })).toBe(88);
    expect(effectiveVelocity({ velocity7: 127, velocity14: (127 << 7) | 127 })).toBeCloseTo(
      127.9921875,
      6,
    );
    expect(hasHiResVelocity({ velocity14: (100 << 7) | 1 })).toBe(true);
    expect(hasHiResVelocity({ velocity14: 100 << 7 })).toBe(false);
    expect(hasHiResVelocity({ velocity14: 0 })).toBe(false);
  });

  it('classifies main beats vs off-beats accurately including negative pickup gridIndex', () => {
    expect(isOnBeatHit(makeHit({ gridIndex: 0, subdivision: 4, velocity7: 90 }))).toBe(true);
    expect(isOnBeatHit(makeHit({ gridIndex: 4, subdivision: 4, velocity7: 90 }))).toBe(true);
    expect(isOnBeatHit(makeHit({ gridIndex: -4, subdivision: 4, velocity7: 90 }))).toBe(true);
    expect(isOnBeatHit(makeHit({ gridIndex: 2, subdivision: 4, velocity7: 90 }))).toBe(false);
    expect(isOnBeatHit(makeHit({ gridIndex: -1, subdivision: 4, velocity7: 90 }))).toBe(false);
  });

  it('computes dynamics stats cleanly for empty and tight uniform hits', () => {
    expect(computeDynamicsStats([])).toMatchObject({
      count: 0,
      hiResCount: 0,
      median: 0,
      iqr: 0,
      cvPct: 0,
      pctWithin10Vel: 0,
    });

    const tight = [
      makeHit({ gridIndex: 0, velocity7: 100, velocity14: (100 << 7) | 64 }),
      makeHit({ gridIndex: 4, velocity7: 102, velocity14: 102 << 7 }),
      makeHit({ gridIndex: 8, velocity7: 101, velocity14: (101 << 7) | 32 }),
      makeHit({ gridIndex: 12, velocity7: 99, velocity14: 99 << 7 }),
    ];
    const stats = computeDynamicsStats(tight);
    expect(stats.count).toBe(4);
    expect(stats.hiResCount).toBe(2);
    expect(stats.pctWithin10Vel).toBe(100);
    expect(stats.median).toBeCloseTo(100.875, 2);
    expect(stats.iqr).toBeLessThan(3);
    expect(stats.cvPct).toBeLessThan(2);
  });
});

describe('detectDynamicLayers & beat-position contrast', () => {
  it('stays unimodal for steady backbeats and broad uniform smears', () => {
    const steady = [104, 106, 107, 108, 105, 109, 106, 110].map((v, i) =>
      makeHit({ gridIndex: i * 4, velocity7: v }),
    );
    expect(detectDynamicLayers(steady).isBimodal).toBe(false);

    // Broad evenly spaced smear (45..105) must NOT trigger a false bimodal split.
    const smear = [45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100, 105].map((v, i) =>
      makeHit({ gridIndex: i * 2, velocity7: v }),
    );
    expect(detectDynamicLayers(smear).isBimodal).toBe(false);
  });

  it('detects ghost notes vs accents in funk snare patterns', () => {
    const ghosts = [24, 26, 28, 30, 32, 34].map((v, i) =>
      makeHit({ gridIndex: i * 4 + 1, velocity7: v }),
    );
    const accents = [106, 108, 110, 112, 114, 116].map((v, i) =>
      makeHit({ gridIndex: i * 4, velocity7: v }),
    );
    const split = detectDynamicLayers([...ghosts, ...accents]);
    expect(split.isBimodal).toBe(true);
    expect(split.splitVelocity).not.toBeNull();
    expect(split.splitVelocity ?? 0).toBeGreaterThan(34);
    expect(split.splitVelocity ?? 0).toBeLessThan(106);
    expect(split.ghostStats?.median).toBeCloseTo(29, 1);
    expect(split.accentStats?.median).toBeCloseTo(111, 1);
    expect(split.separation).toBeCloseTo(82, 1);
  });

  it('computes main-beat vs off-beat velocity contrast accurately', () => {
    const onBeats = [84, 86, 88, 90].map((v, i) =>
      makeHit({ gridIndex: i * 4, velocity7: v, groupId: 'hihat-stick', padLabel: 'Hi-Hat Edge' }),
    );
    const offBeats = [52, 54, 56, 58].map((v, i) =>
      makeHit({
        gridIndex: i * 4 + 2,
        velocity7: v,
        groupId: 'hihat-stick',
        padLabel: 'Hi-Hat Edge',
      }),
    );
    const combined = [...onBeats, ...offBeats];
    const bp = computeBeatPositionDynamics(combined);
    expect(bp.onBeatStats.median).toBeCloseTo(87, 1);
    expect(bp.offBeatStats.median).toBeCloseTo(55, 1);
    expect(bp.medianDelta).toBeCloseTo(32, 1);
    expect(detectDynamicLayers(combined).isBimodal).toBe(true);
  });
});

describe('buildVelocityHistogram & analyzeDynamicsHits', () => {
  it('bins velocities into 32 bins covering 0..128 with exact beat-role and layer counts', () => {
    const hits = [
      ...[24, 26, 28, 30].map((v, i) => makeHit({ gridIndex: i * 4 + 2, velocity7: v })),
      ...[106, 108, 110, 112].map((v, i) => makeHit({ gridIndex: i * 4, velocity7: v })),
    ];
    const hist = buildVelocityHistogram(hits);
    expect(hist.bins).toHaveLength(32);
    expect(hist.bins[0]?.min).toBe(0);
    expect(hist.bins[hist.bins.length - 1]?.max).toBe(VELOCITY_HISTOGRAM_MAX);
    expect(hist.totalCount).toBe(8);
    expect(hist.bins.reduce((s, b) => s + b.count, 0)).toBe(8);
    for (const bin of hist.bins) {
      expect(bin.onBeatCount + bin.offBeatCount).toBe(bin.count);
    }
    expect(hist.layerSplit.isBimodal).toBe(true);
    expect(hist.bins.some((b) => b.count > 0 && b.layer === 'ghost')).toBe(true);
    expect(hist.bins.some((b) => b.count > 0 && b.layer === 'accent')).toBe(true);
  });

  it('produces canonical group breakdowns, per-pad drill-down, and factual insights', () => {
    const snareGhosts = [24, 26, 28, 30].map((v, i) =>
      makeHit({
        gridIndex: i * 4 + 1,
        velocity7: v,
        velocity14: (v << 7) | 12,
        groupId: 'snare',
        padLabel: 'Snare Head',
        articulationId: 'snare-head',
        midiNote: 38,
      }),
    );
    const snareAccents = [108, 110, 112, 114].map((v, i) =>
      makeHit({
        gridIndex: i * 4,
        velocity7: v,
        groupId: 'snare',
        padLabel: 'Snare Rim',
        articulationId: 'snare-rim',
        midiNote: 40,
      }),
    );
    const kicks = [90, 92, 91, 93, 92, 91].map((v, i) =>
      makeHit({
        gridIndex: i * 4,
        velocity7: v,
        groupId: 'kick',
        padLabel: 'Kick',
        articulationId: 'kick',
        midiNote: 36,
      }),
    );
    const hihat = [
      ...[84, 86, 88, 90].map((v, i) =>
        makeHit({
          gridIndex: i * 4,
          velocity7: v,
          groupId: 'hihat-stick',
          padLabel: 'Hi-Hat Edge',
          articulationId: 'hihat-edge',
          midiNote: 26,
        }),
      ),
      ...[52, 54, 56, 58].map((v, i) =>
        makeHit({
          gridIndex: i * 4 + 2,
          velocity7: v,
          groupId: 'hihat-stick',
          padLabel: 'Hi-Hat Edge',
          articulationId: 'hihat-edge',
          midiNote: 26,
        }),
      ),
    ];

    const result = analyzeDynamicsHits([...snareGhosts, ...snareAccents, ...kicks, ...hihat]);
    expect(result.groups.map((g) => g.groupId)).toEqual(['kick', 'snare', 'hihat-stick']);

    const snareGroup = result.groups.find((g) => g.groupId === 'snare');
    expect(snareGroup?.pads.map((p) => p.padLabel)).toEqual(['Snare Head', 'Snare Rim']);
    expect(snareGroup?.histogram.layerSplit.isBimodal).toBe(true);

    expect(result.insights.some((s) => s.includes('ghost') && s.includes('accent'))).toBe(true);
    expect(result.insights.some((s) => s.includes('main beats sit'))).toBe(true);
    expect(result.insights.some((s) => s.includes('14-bit CC#88'))).toBe(true);
  });
});
