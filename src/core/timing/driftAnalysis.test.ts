import { describe, expect, it } from 'vitest';
import {
  computeDriftByBar,
  computeDriftCompensation,
  detectDriftSegments,
  quantizeHits,
  type RawBeatHit,
} from './index';

function makeBarHits(barIndex: number, offsetMs: number, bpm = 100): RawBeatHit[] {
  const beatMs = 60000 / bpm;
  const startBeat = barIndex * 4;
  return [0, 1, 2, 3].map((beat) => ({
    timestampMs: (startBeat + beat) * beatMs + offsetMs,
    beatPosition: startBeat + beat + offsetMs / beatMs,
    bpmAtHit: bpm,
    midiNote: beat % 2 === 0 ? 36 : 38,
    velocity7: 90,
    velocity14: 11520,
    hiHatCc4: null,
    groupId: beat % 2 === 0 ? 'kick' : 'snare',
    padLabel: beat % 2 === 0 ? 'Kick' : 'Snare',
    articulationId: beat % 2 === 0 ? 'kick' : 'snare-head',
  }));
}

describe('detectDriftSegments & computeDriftCompensation', () => {
  it('detects sustained rushing drift and reports effective BPM and pocket tightening', () => {
    const offsets = [18, 2, -14, -28, -42, -56];
    const raw: RawBeatHit[] = [];
    for (let bar = 0; bar < offsets.length; bar += 1) {
      const base = offsets[bar] ?? 0;
      const barHits = makeBarHits(bar, base, 100).map((h, i) => {
        const jitter = i % 2 === 0 ? -3 : 3;
        return {
          ...h,
          timestampMs: h.timestampMs + jitter,
          beatPosition: h.beatPosition + jitter / 600,
        };
      });
      raw.push(...barHits);
    }

    const q = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(q);
    const segments = detectDriftSegments(q, drift, 4);

    expect(segments).toHaveLength(1);
    const seg = segments[0]!;
    expect(seg.direction).toBe('rushing');
    expect(seg.startBarIndex).toBe(0);
    expect(seg.endBarIndex).toBe(5);
    expect(seg.deltaMs).toBeLessThan(-65);
    expect(seg.rateMsPerBar).toBeLessThan(-10);
    expect(seg.effectiveBpm).toBeGreaterThan(100.4);
    expect(seg.impliedBpmDelta).toBeGreaterThan(0.4);

    const comp = computeDriftCompensation(q, drift, { beatsPerBar: 4 });
    expect(comp.hasSignificantDrift).toBe(true);
    expect(comp.stdDevReductionMs).toBeGreaterThan(15);
    expect(comp.compensatedStats.stdDevMs).toBeLessThan(8);
    expect(comp.within10msGainPct).toBeGreaterThan(50);
    expect(comp.insights.some((s) => s.includes('rushed'))).toBe(true);
    expect(comp.insights.some((s) => s.includes('internal pocket'))).toBe(true);
  });

  it('detects sustained dragging drift and ignores pre-Bar-1 warmup hits', () => {
    const raw: RawBeatHit[] = [
      // Pre-Bar-1 warmup hit (barIndex = -1) should be ignored
      ...makeBarHits(-1, 50, 100),
      ...makeBarHits(0, -10, 100),
      ...makeBarHits(1, 5, 100),
      ...makeBarHits(2, 20, 100),
      ...makeBarHits(3, 35, 100),
    ];

    const q = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(q);
    const segments = detectDriftSegments(q, drift, 4);

    expect(segments).toHaveLength(1);
    expect(segments[0]?.direction).toBe('dragging');
    expect(segments[0]?.startBarIndex).toBe(0);
    expect(segments[0]?.endBarIndex).toBe(3);
    expect(segments[0]?.deltaMs).toBeCloseTo(45, 2);
    expect(segments[0]?.effectiveBpm).toBeLessThan(100);
  });

  it('reports minimal drift on a zero-drift noisy groove', () => {
    const raw: RawBeatHit[] = [];
    for (let bar = 0; bar < 4; bar += 1) {
      const jitter = [-24, 22, -20, 26];
      const beatMs = 600;
      const startBeat = bar * 4;
      for (let i = 0; i < 4; i += 1) {
        const off = jitter[i] ?? 0;
        raw.push({
          timestampMs: (startBeat + i) * beatMs + off,
          beatPosition: startBeat + i + off / beatMs,
          bpmAtHit: 100,
          midiNote: 38,
          velocity7: 90,
          velocity14: 11520,
          hiHatCc4: null,
          groupId: 'snare',
          padLabel: 'Snare',
          articulationId: 'snare-head',
        });
      }
    }

    const q = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(q);
    const comp = computeDriftCompensation(q, drift, { beatsPerBar: 4 });

    expect(comp.segments).toEqual([]);
    expect(comp.hasSignificantDrift).toBe(false);
    expect(comp.stdDevReductionMs).toBeLessThan(4);
    expect(comp.insights.some((s) => s.includes('hit-to-hit variance'))).toBe(true);
  });

  it('splits rushing and dragging reversals cleanly into separate segments', () => {
    const offsets = [20, 0, -20, -40, -15, 10, 35];
    const raw: RawBeatHit[] = [];
    for (let bar = 0; bar < offsets.length; bar += 1) {
      raw.push(...makeBarHits(bar, offsets[bar] ?? 0, 100));
    }

    const q = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(q);
    const segments = detectDriftSegments(q, drift, 4);

    expect(segments.length).toBe(2);
    expect(segments[0]?.direction).toBe('rushing');
    expect(segments[0]?.startBarIndex).toBe(0);
    expect(segments[0]?.endBarIndex).toBe(3);
    expect(segments[1]?.direction).toBe('dragging');
    expect(segments[1]?.startBarIndex).toBe(3);
    expect(segments[1]?.endBarIndex).toBe(6);
  });
});
