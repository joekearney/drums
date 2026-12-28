import { describe, expect, it } from 'vitest';
import { applyBeatOffset, detectBarAlignment } from './barAlignment';
import { quantizeHits } from './quantizer';
import type { RawBeatHit } from './types';

function makeHit(
  beatPosition: number,
  midiNote: number,
  velocity7 = 90,
  extra?: Partial<RawBeatHit>,
): RawBeatHit {
  return {
    timestampMs: beatPosition * 600,
    beatPosition,
    bpmAtHit: 100,
    midiNote,
    velocity7,
    velocity14: velocity7 << 7,
    hiHatCc4: null,
    ...extra,
  };
}

function makeGroove(startBeat: number, bars: number, crashBarOffset?: number): RawBeatHit[] {
  const hits: RawBeatHit[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const base = startBeat + bar * 4;
    if (crashBarOffset === bar) {
      hits.push(
        makeHit(base + 0.01, 55, 118, { groupId: 'cymbals', articulationId: 'crash1-edge' }),
      );
    } else {
      hits.push(makeHit(base + 0.01, 26, 85, { groupId: 'hihat-stick' }));
    }
    hits.push(makeHit(base + 0.02, 36, 70, { groupId: 'kick' }));
    hits.push(makeHit(base + 0.5, 26, 35, { groupId: 'hihat-stick' }));
    hits.push(makeHit(base + 1.01, 38, 92, { groupId: 'snare' }));
    hits.push(makeHit(base + 1.02, 26, 95, { groupId: 'hihat-stick' }));
    hits.push(makeHit(base + 1.5, 26, 35, { groupId: 'hihat-stick' }));
    hits.push(makeHit(base + 2.01, 36, 68, { groupId: 'kick' }));
    hits.push(makeHit(base + 2.02, 26, 82, { groupId: 'hihat-stick' }));
    hits.push(makeHit(base + 2.5, 26, 35, { groupId: 'hihat-stick' }));
    hits.push(makeHit(base + 3.01, 38, 90, { groupId: 'snare' }));
    hits.push(makeHit(base + 3.02, 26, 96, { groupId: 'hihat-stick' }));
    hits.push(makeHit(base + 3.5, 26, 35, { groupId: 'hihat-stick' }));
  }
  // Final landing hit on downbeat of bar N+1
  const end = startBeat + bars * 4;
  hits.push(makeHit(end - 0.01, 36, 64, { groupId: 'kick' }));
  hits.push(makeHit(end + 0.01, 26, 90, { groupId: 'hihat-stick' }));
  return hits;
}

describe('barAlignment', () => {
  it('applyBeatOffset shifts beatPosition non-destructively without changing timing errors', () => {
    const raw = makeGroove(4, 2);
    const shifted = applyBeatOffset(raw, 4);

    expect(raw[0]?.beatPosition).toBe(4.01);
    expect(shifted[0]?.beatPosition).toBeCloseTo(0.01, 6);

    const qRaw = quantizeHits(raw, 4, 4);
    const qShifted = quantizeHits(shifted, 4, 4);
    expect(qShifted.length).toBe(qRaw.length);
    for (let i = 0; i < qRaw.length; i += 1) {
      expect(qShifted[i]!.errorMs).toBeCloseTo(qRaw[i]!.errorMs, 6);
      expect(qShifted[i]!.errorPctOfSubdivision).toBeCloseTo(qRaw[i]!.errorPctOfSubdivision, 6);
      expect(qShifted[i]!.barIndex).toBe(qRaw[i]!.barIndex - 1);
    }
  });

  it('aligns demo-style groove with soft warmup bumps to beatOffset = 4', () => {
    const warmup = [
      makeHit(1.407, 46, 19, { groupId: 'hihat-stick' }),
      makeHit(2.862, 46, 5, { groupId: 'hihat-stick' }),
    ];
    const groove = makeGroove(4, 7, 4);
    const result = detectBarAlignment([...warmup, ...groove], 4);
    expect(result.beatOffset).toBe(4);
    expect(result.confidence).toBe('high');
    expect(result.grooveStartBeat).toBe(4);
  });

  it('detects groove starting on metronome beat 2', () => {
    const result = detectBarAlignment(makeGroove(1, 4, 0), 4);
    expect(result.beatOffset).toBe(1);
    expect(result.confidence).toBe('high');
  });

  it('detects groove starting on metronome beat 3 after 3 empty bars', () => {
    const result = detectBarAlignment(makeGroove(14, 5, 4), 4);
    expect(result.beatOffset).toBe(14);
    expect(result.confidence).toBe('high');
  });

  it('preserves loud 1-beat pickup fill before Beat 1 crash', () => {
    const pickup = [
      makeHit(19.0, 38, 95, { groupId: 'snare' }),
      makeHit(19.25, 38, 88, { groupId: 'snare' }),
      makeHit(19.5, 48, 100, { groupId: 'toms' }),
      makeHit(19.75, 45, 105, { groupId: 'toms' }),
    ];
    const groove = makeGroove(20, 4, 0);
    const result = detectBarAlignment([...pickup, ...groove], 4);
    expect(result.beatOffset).toBe(16);
    expect(result.confidence).toBe('high');
  });

  it('leaves already-aligned 4/4 groove at beatOffset = 0', () => {
    const result = detectBarAlignment(makeGroove(0, 4, 0), 4);
    expect(result.beatOffset).toBe(0);
    expect(result.confidence).toBe('high');
  });

  it('does not arbitrarily rotate phase on uniform single-pad snare rolls', () => {
    const roll: RawBeatHit[] = [];
    for (let i = 0; i < 16; i += 1) {
      roll.push(makeHit(1 + i * 0.25, 38, 80, { groupId: 'snare' }));
    }
    const result = detectBarAlignment(roll, 4);
    expect(result.beatOffset % 4).toBe(0);
    expect(result.confidence).toBe('low');
  });

  it('handles 6/8 groove with kick on 1 and snare on 4', () => {
    const hits: RawBeatHit[] = [];
    for (let bar = 0; bar < 3; bar += 1) {
      const base = 2 + bar * 6;
      hits.push(makeHit(base + 0, 36, 85, { groupId: 'kick' }));
      hits.push(makeHit(base + 1, 26, 60, { groupId: 'hihat-stick' }));
      hits.push(makeHit(base + 2, 26, 60, { groupId: 'hihat-stick' }));
      hits.push(makeHit(base + 3, 38, 95, { groupId: 'snare' }));
      hits.push(makeHit(base + 4, 26, 60, { groupId: 'hihat-stick' }));
      hits.push(makeHit(base + 5, 26, 60, { groupId: 'hihat-stick' }));
    }
    hits.push(makeHit(2 + 18, 36, 90, { groupId: 'kick' }));
    const result = detectBarAlignment(hits, 6);
    expect(result.beatOffset).toBe(2);
    expect(['high', 'medium']).toContain(result.confidence);
  });

  it('returns low confidence and 0 offset for empty or tiny hit lists', () => {
    expect(detectBarAlignment([], 4)).toMatchObject({
      beatOffset: 0,
      confidence: 'low',
      grooveStartBeat: null,
    });
    expect(detectBarAlignment([makeHit(0, 36), makeHit(1, 38)], 4)).toMatchObject({
      beatOffset: 0,
      confidence: 'low',
      grooveStartBeat: null,
    });
  });
});
