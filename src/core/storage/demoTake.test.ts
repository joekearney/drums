import { describe, expect, it } from 'vitest';
import { ROLAND_V51_TD516_PROFILE, resolveKitNote } from '../kit';
import { transcribeTakeToBars } from '../notation';
import {
  IncrementalPhaseUnwrapper,
  analyzeTimingHits,
  applyBeatOffset,
  computeDriftCompensation,
  computeLiveDrift,
  detectWrapAround,
  quantizeHits,
  unwrapQuantizedHits,
  type RawBeatHit,
} from '../timing';
import { DEMO_TAKE } from './demoTake';
import { decodeColumnsToRawHits } from './schema';

function prepareDemoHits(): RawBeatHit[] {
  const raw = decodeColumnsToRawHits(DEMO_TAKE);
  const included: RawBeatHit[] = [];
  for (const hit of raw) {
    const resolved = resolveKitNote(ROLAND_V51_TD516_PROFILE, hit.midiNote, {}, {});
    if (!resolved.isIncluded) continue;
    included.push({
      ...hit,
      groupId: resolved.group.id,
      padLabel: resolved.articulation.label,
      articulationId: resolved.articulation.id,
    });
  }
  return applyBeatOffset(included, DEMO_TAKE.beatOffset ?? 0);
}

describe('DEMO_TAKE adaptive placement & drift-compensated analysis', () => {
  it('reproduces wrap-around and missing Bars 6–7 in raw mode while suppressing bogus Bar 0 and Bar 7 dragging-wrap flags', () => {
    const hits = prepareDemoHits();
    const rawAnalysis = analyzeTimingHits(hits, {
      subdivisionMode: 'auto',
      beatsPerBar: 4,
      adaptivePlacement: false,
    });
    const rawWrap = detectWrapAround(rawAnalysis.hits);
    const rawBars = transcribeTakeToBars(rawAnalysis.hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: rawAnalysis.detection.subdivision,
      wrapReport: rawWrap,
      driftTolerant: false,
    });

    // Bug fixes: no bogus Bar 0 (barIndex -1) and no contradictory Bar 7 dragging-wrap flag
    expect(rawWrap.flaggedBarIndices).toEqual([5]);
    expect(rawWrap.flaggedBars[0]?.direction).toBe('rushing-wrap');

    const bar6Drift = rawAnalysis.driftByBar.find((d) => d.barIndex === 5);
    expect(bar6Drift?.stdDevMs ?? 0).toBeGreaterThan(25);
    const bar7Hits = rawAnalysis.hits.filter((h) => h.barIndex === 6);
    expect(bar7Hits).toHaveLength(10); // missing Beat 1 Kick

    const bar6Notation = rawBars.find((b) => b.barIndex === 5);
    const bar7Notation = rawBars.find((b) => b.barIndex === 6);
    expect(bar6Notation).toMatchObject({ kind: 'unknown-bar', reason: 'wrap-around' });
    expect(bar7Notation).toMatchObject({ kind: 'unknown-bar', reason: 'high-outliers' });
  });

  it('unwraps Beat 1 Kick into Bar 7, clears all wrap flags, and cleanly transcribes all 8 bars', () => {
    const hits = prepareDemoHits();
    const adaptive = analyzeTimingHits(hits, {
      subdivisionMode: 'auto',
      beatsPerBar: 4,
      adaptivePlacement: true,
    });
    const wrap = detectWrapAround(adaptive.hits);
    const bars = transcribeTakeToBars(adaptive.hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: adaptive.detection.subdivision,
      wrapReport: wrap,
      driftTolerant: true,
    });

    const unwrapped = adaptive.hits.filter((h) => (h.unwrapShift ?? 0) !== 0);
    expect(unwrapped).toHaveLength(1);
    expect(unwrapped[0]?.unwrapShift).toBe(1);
    expect(unwrapped[0]?.hit.groupId).toBe('kick');
    expect(unwrapped[0]?.barIndex).toBe(6); // Bar 7
    expect(unwrapped[0]?.gridBeatPosition).toBe(24); // Beat 1
    expect(unwrapped[0]?.errorMs).toBeCloseTo(-81.7, 0);
    expect(adaptive.histogramPct.range).toBeGreaterThan(50);

    // Zero wrap warnings remaining
    expect(wrap.hasWrapAround).toBe(false);
    expect(wrap.flaggedBarIndices).toEqual([]);

    // Bar 6 artificial spread drops dramatically
    const bar6Drift = adaptive.driftByBar.find((d) => d.barIndex === 5);
    expect(bar6Drift?.count).toBe(15);
    expect(bar6Drift?.stdDevMs ?? 99).toBeLessThan(15);

    // Bar 7 recovers its Beat 1 Kick alongside Hi-Hat
    const bar7Beat1Hits = adaptive.hits.filter(
      (h) => h.barIndex === 6 && h.gridBeatPosition === 24,
    );
    expect(bar7Beat1Hits.map((h) => h.hit.groupId).sort()).toEqual(['hihat-stick', 'kick']);

    // All 8 bars transcribe cleanly with zero unknown bars or unknown beats
    expect(bars).toHaveLength(8);
    for (const bar of bars) {
      expect(bar.kind).toBe('transcribed');
      if (bar.kind === 'transcribed') {
        expect(bar.hands.every((s) => s.kind !== 'unknown-beat')).toBe(true);
        expect(bar.feet.every((s) => s.kind !== 'unknown-beat')).toBe(true);
      }
    }

    // Drift-compensated analysis reveals strong rushing creep & tight internal pocket
    const comp = computeDriftCompensation(adaptive.hits, adaptive.driftByBar, {
      beatsPerBar: 4,
      histogramRangeMs: adaptive.histogramMs.range,
      histogramBinWidthMs: adaptive.histogramMs.binWidth,
    });
    expect(comp.hasSignificantDrift).toBe(true);
    expect(comp.unwrappedHitCount).toBe(1);
    expect(comp.segments.length).toBeGreaterThanOrEqual(1);
    const rushSeg = comp.segments[0]!;
    expect(rushSeg.direction).toBe('rushing');
    expect(rushSeg.startBarIndex).toBe(0);
    expect(rushSeg.endBarIndex).toBe(6);
    expect(rushSeg.deltaMs).toBeLessThan(-65);
    expect(rushSeg.effectiveBpm).toBeGreaterThan(100.4);
    expect(comp.rawStats.stdDevMs).toBeGreaterThan(23);
    expect(comp.compensatedStats.stdDevMs).toBeLessThan(13);
    expect(comp.compensatedStats.pctWithin10ms).toBeGreaterThan(60);
    expect(comp.compensatedStats.outlierCount).toBe(0);
  });

  it('produces exact parity between IncrementalPhaseUnwrapper and batch unwrapQuantizedHits on DEMO_TAKE', () => {
    const hits = prepareDemoHits();
    const qHits = quantizeHits(hits, 4, 4);
    const batch = unwrapQuantizedHits(qHits, { beatsPerBar: 4 });
    const inc = new IncrementalPhaseUnwrapper({ beatsPerBar: 4 });

    for (const q of qHits) {
      inc.push(q);
    }

    expect(inc.getHits()).toEqual(batch);
    expect(inc.getFrozenCount()).toBeGreaterThanOrEqual(85);
    expect(inc.getActiveTailLength()).toBeLessThanOrEqual(10);
  });

  it('flags DEMO_TAKE live drift as clearly non-green (rushing) from Bar 3 onward', () => {
    const hits = prepareDemoHits();
    const adaptive = analyzeTimingHits(hits, {
      subdivisionMode: 'auto',
      beatsPerBar: 4,
      adaptivePlacement: true,
    });

    for (let endBar = 0; endBar <= 1; endBar += 1) {
      const prefix = adaptive.hits.filter((h) => h.barIndex >= 0 && h.barIndex <= endBar);
      expect(computeLiveDrift(prefix, 4).status).toBe('insufficient');
    }

    for (let endBar = 2; endBar <= 7; endBar += 1) {
      const prefix = adaptive.hits.filter((h) => h.barIndex >= 0 && h.barIndex <= endBar);
      const drift = computeLiveDrift(prefix, 4);
      expect(drift.status).toBe('rushing');
      expect(drift.rateMsPerBar).toBeLessThanOrEqual(-9);
      expect(drift.impliedBpmDelta).toBeGreaterThanOrEqual(0.35);
    }
  });
});
