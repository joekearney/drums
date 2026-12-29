import { describe, expect, it } from 'vitest';
import {
  computeAdaptivePctWithinMs,
  computeDriftByBar,
  computeDriftCompensation,
  computeLiveDrift,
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

describe('computeLiveDrift', () => {
  it('returns insufficient until at least 8 hits span 2 bars', () => {
    const shortRaw = makeBarHits(0, 0, 100);
    expect(computeLiveDrift(quantizeHits(shortRaw, 4, 4), 4).status).toBe('insufficient');

    // 8 hits inside < 8 beats span (0..7 beats = 7.0 < 8.0)
    const underTwoBars = [...makeBarHits(0, 0, 100), ...makeBarHits(1, 0, 100)];
    expect(computeLiveDrift(quantizeHits(underTwoBars, 4, 4), 4).status).toBe('insufficient');
  });

  it('reports steady for both 0 ms and constant -22 ms ahead-of-the-beat grooves', () => {
    const centered: RawBeatHit[] = [];
    const earlySteady: RawBeatHit[] = [];
    for (let bar = 0; bar < 4; bar += 1) {
      centered.push(...makeBarHits(bar, bar % 2 === 0 ? -2 : 2, 100));
      earlySteady.push(...makeBarHits(bar, -22 + (bar % 2 === 0 ? -2 : 2), 100));
    }

    expect(computeLiveDrift(quantizeHits(centered, 4, 4), 4).status).toBe('steady');
    expect(computeLiveDrift(quantizeHits(earlySteady, 4, 4), 4).status).toBe('steady');
  });

  it('detects rushing drift robustly even with a stray outlier, and dragging drift with negative bpm delta', () => {
    const rushing: RawBeatHit[] = [
      ...makeBarHits(0, 18, 100),
      ...makeBarHits(1, 4, 100),
      ...makeBarHits(2, -10, 100),
      ...makeBarHits(3, -24, 100),
    ];
    // Inject a single stray +55 ms outlier in Bar 3
    rushing[8] = {
      ...rushing[8]!,
      timestampMs: rushing[8]!.timestampMs + 65,
      beatPosition: rushing[8]!.beatPosition + 65 / 600,
    };

    const rushMetrics = computeLiveDrift(quantizeHits(rushing, 4, 4), 4);
    expect(rushMetrics.status).toBe('rushing');
    expect(rushMetrics.rateMsPerBar).toBeLessThan(-10);
    expect(rushMetrics.impliedBpmDelta).toBeGreaterThan(0.4);

    const dragging: RawBeatHit[] = [
      ...makeBarHits(0, -10, 100),
      ...makeBarHits(1, 10, 100),
      ...makeBarHits(2, 30, 100),
      ...makeBarHits(3, 50, 100),
    ];
    const dragMetrics = computeLiveDrift(quantizeHits(dragging, 4, 4), 4);
    expect(dragMetrics.status).toBe('dragging');
    expect(dragMetrics.rateMsPerBar).toBeGreaterThan(15);
    expect(dragMetrics.impliedBpmDelta).toBeLessThan(-0.6);
  });

  it('uses a recent 4-bar horizon so oscillating waves do not cancel out to steady', () => {
    const offsets = [20, 0, -20, -40, -20, 0, 20, 40, 20, 0, -20, -40];
    const oscillating: RawBeatHit[] = [];
    for (let bar = 0; bar < offsets.length; bar += 1) {
      oscillating.push(...makeBarHits(bar, offsets[bar] ?? 0, 100));
    }

    const q = quantizeHits(oscillating, 4, 4);
    const recent = computeLiveDrift(q, 4);
    expect(recent.status).toBe('rushing');
    expect(recent.rateMsPerBar).toBeLessThan(-15);
    expect(recent.impliedBpmDelta).toBeGreaterThan(0.6);

    // Explicit full-window override reproduces the old cancellation behavior.
    const fullWindow = computeLiveDrift(q, 4, { maxWindowBars: 0 });
    expect(fullWindow.status).toBe('steady');
  });
});

describe('computeAdaptivePctWithinMs', () => {
  it('grades tightness relative to a steady laid-back +22 ms pocket instead of 0 ms click', () => {
    const raw: RawBeatHit[] = [];
    for (let bar = 0; bar < 4; bar += 1) {
      raw.push(
        ...makeBarHits(bar, 22, 100).map((h, idx) => {
          const jitter = idx % 2 === 0 ? -4 : 4;
          return {
            ...h,
            timestampMs: h.timestampMs + jitter,
            beatPosition: h.beatPosition + jitter / 600,
          };
        }),
      );
    }

    const q = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(q);
    expect(computeAdaptivePctWithinMs(q, drift, 4, 10)).toBe(100);
  });

  it('tracks a steadily drifting groove with tight internal pocket and falls back below 4 hits', () => {
    const raw: RawBeatHit[] = [
      ...makeBarHits(0, 15, 100),
      ...makeBarHits(1, 0, 100),
      ...makeBarHits(2, -15, 100),
      ...makeBarHits(3, -30, 100),
    ];
    const q = quantizeHits(raw, 4, 4);
    const drift = computeDriftByBar(q);
    expect(computeAdaptivePctWithinMs(q, drift, 4, 10)).toBe(100);

    // Below ADAPTIVE_REF_MIN_HITS (4): falls back to clock-relative ±10 ms (0% at +25 ms)
    const tiny = quantizeHits(makeBarHits(0, 25, 100).slice(0, 3), 4, 4);
    expect(computeAdaptivePctWithinMs(tiny, computeDriftByBar(tiny), 4, 10)).toBe(0);
    expect(computeAdaptivePctWithinMs([], [], 4, 10)).toBe(0);
  });
});
