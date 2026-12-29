import { describe, expect, it } from 'vitest';
import {
  IncrementalPhaseUnwrapper,
  UNWRAP_MAX_ACTIVE_TAIL,
  analyzeTimingHits,
  applyBeatOffset,
  quantizeHits,
  unwrapQuantizedHits,
  type RawBeatHit,
} from './index';

function makeHit(beatPosition: number, bpm = 100, overrides?: Partial<RawBeatHit>): RawBeatHit {
  const beatMs = 60000 / bpm;
  return {
    timestampMs: beatPosition * beatMs,
    beatPosition,
    bpmAtHit: bpm,
    midiNote: 38,
    velocity7: 90,
    velocity14: 11520,
    hiHatCc4: null,
    groupId: 'snare',
    padLabel: 'Snare Head',
    articulationId: 'snare-head',
    ...overrides,
  };
}

describe('unwrapQuantizedHits', () => {
  it('unwraps a single rushing hit using neighbor continuity, cross-limb chord, and collision avoidance', () => {
    const bpm = 100;
    const beatMs = 600;
    // Mirrors the Bar 6 -> Bar 7 kick pickup crossing -75 ms onto 4a (+68.3 ms raw)
    const raw: RawBeatHit[] = [
      makeHit(23.0 - 48 / beatMs, bpm, {
        midiNote: 38,
        groupId: 'snare',
        articulationId: 'snare-head',
      }),
      makeHit(23.5 - 18 / beatMs, bpm, {
        midiNote: 26,
        groupId: 'hihat-stick',
        articulationId: 'hihat-open-edge',
      }),
      makeHit(23.75 - 53 / beatMs, bpm, {
        midiNote: 36,
        groupId: 'kick',
        articulationId: 'kick',
      }),
      makeHit(24.0 - 82 / beatMs, bpm, {
        midiNote: 36,
        groupId: 'kick',
        articulationId: 'kick',
      }),
      makeHit(24.0 - 68 / beatMs, bpm, {
        midiNote: 26,
        groupId: 'hihat-stick',
        articulationId: 'hihat-open-edge',
      }),
      makeHit(25.0 - 74 / beatMs, bpm, {
        midiNote: 26,
        groupId: 'hihat-stick',
        articulationId: 'hihat-open-edge',
      }),
    ];

    const rawQ = quantizeHits(raw, 4, 4);
    expect(rawQ[3]?.gridIndex).toBe(95); // wrapped onto 4a
    expect(rawQ[3]?.barIndex).toBe(5);
    expect(rawQ[3]?.errorMs).toBeGreaterThan(60);

    const unwrapped = unwrapQuantizedHits(rawQ, { beatsPerBar: 4 });
    expect(unwrapped[3]?.unwrapShift).toBe(1);
    expect(unwrapped[3]?.gridIndex).toBe(96);
    expect(unwrapped[3]?.barIndex).toBe(6);
    expect(unwrapped[3]?.rawGridIndex).toBe(95);
    expect(unwrapped[3]?.rawErrorMs).toBeCloseTo(rawQ[3]?.errorMs ?? 0, 6);
    expect(unwrapped[3]?.errorMs).toBeCloseTo(-82, 4);
    expect(unwrapped[3]?.errorPctOfSubdivision).toBeCloseTo((-82 / 150) * 100, 3);
    expect(unwrapped[3]?.isOutlier).toBe(true);

    // Non-shifted hits remain untouched with unwrapShift omitted
    expect(unwrapped[0]?.unwrapShift).toBeUndefined();
    expect(unwrapped[4]?.unwrapShift).toBeUndefined();
  });

  it('recovers a multi-hit rushing tom fill peaking at -105 ms (-70%) and returns to 0', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(0.0, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
      makeHit(0.5, bpm, { groupId: 'hihat-stick', articulationId: 'hh', midiNote: 26 }),
      makeHit(1.0, bpm, { groupId: 'snare', articulationId: 'snare-head', midiNote: 38 }),
      makeHit(1.5, bpm, { groupId: 'hihat-stick', articulationId: 'hh', midiNote: 26 }),
      makeHit(2.0 - 45 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom1', midiNote: 48 }),
      makeHit(2.25 - 65 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom1', midiNote: 48 }),
      makeHit(2.5 - 82 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom2', midiNote: 45 }),
      makeHit(2.75 - 95 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom2', midiNote: 45 }),
      makeHit(3.0 - 105 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom3', midiNote: 43 }),
      makeHit(3.25 - 88 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom3', midiNote: 43 }),
      makeHit(3.5 - 65 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom3', midiNote: 43 }),
      makeHit(4.0 - 25 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
    ];

    const unwrapped = unwrapQuantizedHits(quantizeHits(raw, 4, 4), { beatsPerBar: 4 });
    expect(unwrapped[6]?.unwrapShift).toBe(1);
    expect(unwrapped[6]?.errorMs).toBeCloseTo(-82, 4);
    expect(unwrapped[7]?.unwrapShift).toBe(1);
    expect(unwrapped[7]?.errorMs).toBeCloseTo(-95, 4);
    expect(unwrapped[8]?.unwrapShift).toBe(1);
    expect(unwrapped[8]?.errorMs).toBeCloseTo(-105, 4);
    expect(unwrapped[9]?.unwrapShift).toBe(1);
    expect(unwrapped[9]?.errorMs).toBeCloseTo(-88, 4);
    expect(unwrapped[10]?.unwrapShift).toBeUndefined();
    expect(unwrapped[11]?.unwrapShift).toBeUndefined();
  });

  it('recovers a dragging fill peaking at +94 ms (+63%) with negative shift', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(0.0 + 30 / beatMs, bpm),
      makeHit(0.25 + 62 / beatMs, bpm),
      makeHit(0.5 + 86 / beatMs, bpm),
      makeHit(0.75 + 94 / beatMs, bpm),
      makeHit(1.0 + 60 / beatMs, bpm),
    ];

    const unwrapped = unwrapQuantizedHits(quantizeHits(raw, 4, 4), { beatsPerBar: 4 });
    expect(unwrapped[2]?.unwrapShift).toBe(-1);
    expect(unwrapped[2]?.errorMs).toBeCloseTo(86, 4);
    expect(unwrapped[3]?.unwrapShift).toBe(-1);
    expect(unwrapped[3]?.errorMs).toBeCloseTo(94, 4);
    expect(unwrapped[0]?.unwrapShift).toBeUndefined();
    expect(unwrapped[4]?.unwrapShift).toBeUndefined();
  });

  it('avoids false positives on tight grooves, syncopation, isolated outliers, and rests', () => {
    const bpm = 100;
    const beatMs = 600;

    // Tight groove with intentional syncopated 16th ghost & early kick pickup
    const syncopated: RawBeatHit[] = [
      makeHit(0.0 - 5 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
      makeHit(0.5 + 2 / beatMs, bpm, {
        groupId: 'hihat-stick',
        articulationId: 'hh',
        midiNote: 26,
      }),
      makeHit(0.75 + 15 / beatMs, bpm, { groupId: 'snare', articulationId: 'snare', midiNote: 38 }),
      makeHit(1.0 - 8 / beatMs, bpm, { groupId: 'snare', articulationId: 'snare', midiNote: 38 }),
      makeHit(1.5 + 4 / beatMs, bpm, {
        groupId: 'hihat-stick',
        articulationId: 'hh',
        midiNote: 26,
      }),
      makeHit(1.75 - 22 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
      makeHit(2.0 - 10 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
    ];
    const syncU = unwrapQuantizedHits(quantizeHits(syncopated, 4, 4), { beatsPerBar: 4 });
    expect(syncU.every((h) => (h.unwrapShift ?? 0) === 0)).toBe(true);

    // Isolated single bad hit surrounded by dead-on 0 ms groove
    const isolated: RawBeatHit[] = [
      makeHit(0.0, bpm, { articulationId: 'kick', midiNote: 36 }),
      makeHit(1.0, bpm, { articulationId: 'snare', midiNote: 38 }),
      makeHit(2.0 + 70 / beatMs, bpm, { articulationId: 'tom1', midiNote: 48 }),
      makeHit(3.0, bpm, { articulationId: 'snare', midiNote: 38 }),
      makeHit(4.0, bpm, { articulationId: 'kick', midiNote: 36 }),
    ];
    const isoU = unwrapQuantizedHits(quantizeHits(isolated, 4, 4), { beatsPerBar: 4 });
    expect(isoU.every((h) => (h.unwrapShift ?? 0) === 0)).toBe(true);

    // Rest gap > 2.5 beats resets continuity so a late phrase start does not pull across the rest
    const acrossRest: RawBeatHit[] = [
      makeHit(0.0 - 70 / beatMs, bpm, { articulationId: 'snare', midiNote: 38 }),
      makeHit(4.0 + 70 / beatMs, bpm, { articulationId: 'kick', midiNote: 36 }),
    ];
    const restU = unwrapQuantizedHits(quantizeHits(acrossRest, 4, 4), { beatsPerBar: 4 });
    expect(restU.every((h) => (h.unwrapShift ?? 0) === 0)).toBe(true);
  });

  it('stays conservative on dense/fast grids and preserves integer beatOffset invariance', () => {
    // At 180 BPM 16ths: subMs = 83.3 ms (< 95 ms dense threshold)
    const fastBpm = 180;
    const fastBeatMs = 60000 / fastBpm;
    const fastJitter: RawBeatHit[] = [
      makeHit(0.0 - 5 / fastBeatMs, fastBpm, { articulationId: 'kick', midiNote: 36 }),
      makeHit(0.25 + 12 / fastBeatMs, fastBpm, { articulationId: 'snare', midiNote: 38 }),
      makeHit(0.5 - 10 / fastBeatMs, fastBpm, { articulationId: 'kick', midiNote: 36 }),
      makeHit(0.75 + 28 / fastBeatMs, fastBpm, { articulationId: 'snare', midiNote: 38 }),
      makeHit(1.0 - 8 / fastBeatMs, fastBpm, { articulationId: 'kick', midiNote: 36 }),
    ];
    const fastU = unwrapQuantizedHits(quantizeHits(fastJitter, 4, 4), { beatsPerBar: 4 });
    expect(fastU.every((h) => (h.unwrapShift ?? 0) === 0)).toBe(true);

    // Integer beatOffset invariance
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(4.0 - 50 / beatMs, bpm, { articulationId: 'kick', midiNote: 36 }),
      makeHit(4.25 - 65 / beatMs, bpm, { articulationId: 'tom1', midiNote: 48 }),
      makeHit(4.5 - 82 / beatMs, bpm, { articulationId: 'tom2', midiNote: 45 }),
      makeHit(4.75 - 65 / beatMs, bpm, { articulationId: 'tom3', midiNote: 43 }),
    ];
    const u0 = unwrapQuantizedHits(quantizeHits(raw, 4, 4), { beatsPerBar: 4 });
    const uShifted = unwrapQuantizedHits(quantizeHits(applyBeatOffset(raw, 4), 4, 4), {
      beatsPerBar: 4,
    });
    expect(uShifted.map((h) => h.unwrapShift)).toEqual(u0.map((h) => h.unwrapShift));
    expect(uShifted.map((h) => h.errorMs)).toEqual(u0.map((h) => h.errorMs));
  });

  it('expands % histogram range past ±50% when adaptivePlacement unwraps hits, and respects false', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(0.0 - 45 / beatMs, bpm),
      makeHit(0.25 - 65 / beatMs, bpm),
      makeHit(0.5 - 85 / beatMs, bpm),
      makeHit(0.75 - 65 / beatMs, bpm),
      makeHit(1.0 - 45 / beatMs, bpm),
    ];

    const adaptive = analyzeTimingHits(raw, {
      subdivisionMode: 4,
      beatsPerBar: 4,
      adaptivePlacement: true,
    });
    expect(adaptive.hits[2]?.unwrapShift).toBe(1);
    expect(adaptive.hits[2]?.errorPctOfSubdivision).toBeLessThan(-50);
    expect(adaptive.histogramPct.range).toBeGreaterThan(50);

    const rawOnly = analyzeTimingHits(raw, {
      subdivisionMode: 4,
      beatsPerBar: 4,
      adaptivePlacement: false,
    });
    expect(rawOnly.hits[2]?.unwrapShift).toBeUndefined();
    expect(rawOnly.hits[2]?.errorPctOfSubdivision).toBeGreaterThan(0);
    expect(rawOnly.histogramPct.range).toBe(50);
  });
});

describe('IncrementalPhaseUnwrapper', () => {
  it('matches batch unwrapQuantizedHits exactly when streaming single wraps, fills, drags, syncopation, and rests', () => {
    const bpm = 100;
    const beatMs = 600;
    const scenarios: RawBeatHit[][] = [
      // Single rushing kick pickup + cross-limb chord + same-pad collision
      [
        makeHit(23.0 - 48 / beatMs, bpm, {
          midiNote: 38,
          groupId: 'snare',
          articulationId: 'snare-head',
        }),
        makeHit(23.5 - 18 / beatMs, bpm, {
          midiNote: 26,
          groupId: 'hihat-stick',
          articulationId: 'hihat-open-edge',
        }),
        makeHit(23.75 - 53 / beatMs, bpm, {
          midiNote: 36,
          groupId: 'kick',
          articulationId: 'kick',
        }),
        makeHit(24.0 - 82 / beatMs, bpm, {
          midiNote: 36,
          groupId: 'kick',
          articulationId: 'kick',
        }),
        makeHit(24.0 - 68 / beatMs, bpm, {
          midiNote: 26,
          groupId: 'hihat-stick',
          articulationId: 'hihat-open-edge',
        }),
        makeHit(25.0 - 74 / beatMs, bpm, {
          midiNote: 26,
          groupId: 'hihat-stick',
          articulationId: 'hihat-open-edge',
        }),
      ],
      // Multi-hit rushing tom fill peaking at -105 ms
      [
        makeHit(0.0, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
        makeHit(0.5, bpm, { groupId: 'hihat-stick', articulationId: 'hh', midiNote: 26 }),
        makeHit(1.0, bpm, { groupId: 'snare', articulationId: 'snare-head', midiNote: 38 }),
        makeHit(1.5, bpm, { groupId: 'hihat-stick', articulationId: 'hh', midiNote: 26 }),
        makeHit(2.0 - 45 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom1', midiNote: 48 }),
        makeHit(2.25 - 65 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom1', midiNote: 48 }),
        makeHit(2.5 - 82 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom2', midiNote: 45 }),
        makeHit(2.75 - 95 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom2', midiNote: 45 }),
        makeHit(3.0 - 105 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom3', midiNote: 43 }),
        makeHit(3.25 - 88 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom3', midiNote: 43 }),
        makeHit(3.5 - 65 / beatMs, bpm, { groupId: 'toms', articulationId: 'tom3', midiNote: 43 }),
        makeHit(4.0 - 25 / beatMs, bpm, { groupId: 'kick', articulationId: 'kick', midiNote: 36 }),
      ],
      // Dragging fill peaking at +94 ms
      [
        makeHit(0.0 + 30 / beatMs, bpm),
        makeHit(0.25 + 62 / beatMs, bpm),
        makeHit(0.5 + 86 / beatMs, bpm),
        makeHit(0.75 + 94 / beatMs, bpm),
        makeHit(1.0 + 60 / beatMs, bpm),
      ],
      // Long rest reset
      [
        makeHit(0.0 - 70 / beatMs, bpm, { articulationId: 'snare', midiNote: 38 }),
        makeHit(4.0 + 70 / beatMs, bpm, { articulationId: 'kick', midiNote: 36 }),
      ],
    ];

    for (const raw of scenarios) {
      const qHits = quantizeHits(raw, 4, 4);
      const batch = unwrapQuantizedHits(qHits, { beatsPerBar: 4 });
      const inc = new IncrementalPhaseUnwrapper({ beatsPerBar: 4 });
      for (const q of qHits) {
        inc.push(q);
      }
      expect(inc.getHits()).toEqual(batch);
    }
  });

  it('freezes coalesced prefixes and bounds the active tail across 500 streamed hits', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [];
    for (let i = 0; i < 500; i += 1) {
      const beat = i * 0.25;
      const inFill = i % 32 >= 20 && i % 32 <= 26;
      const offsetMs = inFill ? -82 + Math.abs((i % 32) - 23) * 14 : i % 2 === 0 ? -6 : 6;
      raw.push(
        makeHit(beat + offsetMs / beatMs, bpm, {
          midiNote: inFill ? 48 : 38,
          groupId: inFill ? 'toms' : 'snare',
          articulationId: inFill ? 'tom1' : 'snare-head',
        }),
      );
    }

    const qHits = quantizeHits(raw, 4, 4);
    const batch = unwrapQuantizedHits(qHits, { beatsPerBar: 4 });
    const inc = new IncrementalPhaseUnwrapper({ beatsPerBar: 4 });
    let maxTail = 0;
    for (const q of qHits) {
      inc.push(q);
      maxTail = Math.max(maxTail, inc.getActiveTailLength());
    }

    expect(maxTail).toBeLessThanOrEqual(UNWRAP_MAX_ACTIVE_TAIL);
    expect(inc.getFrozenCount()).toBeGreaterThan(450);
    expect(inc.getHits()).toEqual(batch);
  });

  it('handles out-of-order hits and reset() cleanly', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(0.0 - 45 / beatMs, bpm),
      makeHit(0.25 - 65 / beatMs, bpm),
      makeHit(0.5 - 85 / beatMs, bpm),
      makeHit(0.75 - 65 / beatMs, bpm),
      makeHit(1.0 - 45 / beatMs, bpm),
    ];
    const qHits = quantizeHits(raw, 4, 4);
    const batch = unwrapQuantizedHits(qHits, { beatsPerBar: 4 });

    const inc = new IncrementalPhaseUnwrapper({ beatsPerBar: 4 });
    inc.push(qHits[0]!);
    inc.push(qHits[1]!);
    inc.push(qHits[3]!); // out of order (before qHits[2])
    inc.push(qHits[2]!);
    inc.push(qHits[4]!);

    expect(inc.getHits()).toEqual(batch);

    inc.reset();
    expect(inc.getFrozenCount()).toBe(0);
    expect(inc.getActiveTailLength()).toBe(0);
    expect(inc.getHits()).toEqual([]);
  });

  it('ignores ultra-soft grazes below minVelocity without breaking continuity and keeps streaming parity', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(23.0 - 48 / beatMs, bpm, {
        midiNote: 38,
        groupId: 'snare',
        articulationId: 'snare-head',
        velocity7: 96,
      }),
      // Crosstalk graze (v7 = 6 < 8) sitting between real hits: must stay unshifted
      makeHit(23.337, bpm, {
        midiNote: 38,
        groupId: 'snare',
        articulationId: 'snare-head',
        velocity7: 6,
      }),
      makeHit(23.75 - 53 / beatMs, bpm, {
        midiNote: 36,
        groupId: 'kick',
        articulationId: 'kick',
        velocity7: 100,
      }),
      makeHit(24.0 - 82 / beatMs, bpm, {
        midiNote: 36,
        groupId: 'kick',
        articulationId: 'kick',
        velocity7: 104,
      }),
      makeHit(24.0 - 68 / beatMs, bpm, {
        midiNote: 26,
        groupId: 'hihat-stick',
        articulationId: 'hihat-open-edge',
        velocity7: 88,
      }),
      makeHit(25.0 - 74 / beatMs, bpm, {
        midiNote: 26,
        groupId: 'hihat-stick',
        articulationId: 'hihat-open-edge',
        velocity7: 84,
      }),
    ];

    const qHits = quantizeHits(raw, 4, 4);
    const batch = unwrapQuantizedHits(qHits, { beatsPerBar: 4, minVelocity: 8 });
    expect(batch[1]?.unwrapShift).toBeUndefined();
    expect(batch[3]?.unwrapShift).toBe(1);
    expect(batch[3]?.barIndex).toBe(6);

    const inc = new IncrementalPhaseUnwrapper({ beatsPerBar: 4, minVelocity: 8 });
    // Push out of order including the bypassed graze
    inc.push(qHits[0]!);
    inc.push(qHits[2]!);
    inc.push(qHits[1]!);
    inc.push(qHits[3]!);
    inc.push(qHits[4]!);
    inc.push(qHits[5]!);
    expect(inc.getHits()).toEqual(batch);
  });

  it('respects configurable flamMaxGapMs for same-pad collision avoidance', () => {
    const bpm = 100;
    const beatMs = 600;
    const raw: RawBeatHit[] = [
      makeHit(0.0 - 18 / beatMs, bpm, { articulationId: 'snare-head', midiNote: 38 }),
      makeHit(0.0 + 19 / beatMs, bpm, { articulationId: 'snare-head', midiNote: 38 }), // 37 ms apart
      makeHit(0.25 + 68 / beatMs, bpm, { articulationId: 'snare-head', midiNote: 38 }),
    ];
    const qHits = quantizeHits(raw, 4, 4);
    const withWideFlam = unwrapQuantizedHits(qHits, { beatsPerBar: 4, flamMaxGapMs: 45 });
    const withTightFlam = unwrapQuantizedHits(qHits, { beatsPerBar: 4, flamMaxGapMs: 35 });
    expect(withWideFlam[0]?.unwrapShift).toBeUndefined();
    expect(withTightFlam).toHaveLength(3);
  });
});
