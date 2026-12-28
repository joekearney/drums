import { describe, expect, it } from 'vitest';
import type { TimeSignature } from '../clock';
import type { QuantizedHit, SubdivisionGrid } from '../timing';
import {
  DEFAULT_SETTLE_GRACE_MS,
  buildRollingNotationWindow,
  computeRollingWindowBounds,
  getBarTotalTicks,
  type DrumBar,
  type DrumBeatSlot,
  type TranscribedDrumBar,
} from './index';

function sumVoiceTicks(slots: readonly DrumBeatSlot[]): number {
  return slots.reduce((sum, slot) => {
    if (slot.kind === 'unknown-beat') return sum + slot.ticks;
    return sum + slot.events.reduce((s, ev) => s + ev.ticks, 0);
  }, 0);
}

function makeHit(options: {
  barIndex: number;
  beatInBar?: number;
  subSlot?: number;
  subdivision?: SubdivisionGrid;
  beatsPerBar?: number;
  midiNote?: number;
  articulationId?: string;
  groupId?: 'kick' | 'snare' | 'hihat-stick';
  errorMs?: number;
}): QuantizedHit {
  const subdivision = options.subdivision ?? 4;
  const beatsPerBar = options.beatsPerBar ?? 4;
  const beatInBar = options.beatInBar ?? 0;
  const subSlot = options.subSlot ?? 0;
  const gridIndex = (options.barIndex * beatsPerBar + beatInBar) * subdivision + subSlot;
  const gridBeatPosition = gridIndex / subdivision;
  const subDurationMs = 500 / subdivision;
  const errorMs = options.errorMs ?? 0;

  return {
    hit: {
      timestampMs: 1000 + gridBeatPosition * 500 + errorMs,
      beatPosition: gridBeatPosition + errorMs / 500,
      bpmAtHit: 120,
      midiNote: options.midiNote ?? 38,
      velocity7: 95,
      velocity14: 95 << 7,
      hiHatCc4: null,
      groupId: options.groupId ?? 'snare',
      padLabel: options.groupId === 'kick' ? 'Kick' : 'Snare Head',
      articulationId:
        options.articulationId ?? (options.groupId === 'kick' ? 'kick' : 'snare-head'),
    },
    subdivision,
    gridIndex,
    gridBeatPosition,
    errorBeats: errorMs / 500,
    errorMs,
    errorPctOfSubdivision: (errorMs / subDurationMs) * 100,
    subdivisionDurationMs: subDurationMs,
    barIndex: options.barIndex,
    isOutlier: false,
  };
}

describe('computeRollingWindowBounds', () => {
  const ts44: TimeSignature = { numerator: 4, denominator: 4 };

  it('selects the trailing N bars across early and scrolled positions', () => {
    expect(
      computeRollingWindowBounds({
        timeSignature: ts44,
        windowBars: 3,
        currentTakeBeat: 1.5,
        beatDurationMs: 500,
        isRunning: true,
      }),
    ).toEqual({
      isCountingIn: false,
      activeBarIndex: 0,
      startBarIndex: 0,
      maxStartBarIndex: 0,
      isFollowingLive: true,
      windowBars: 3,
      frozenBeforeBarIndex: 0,
    });

    expect(
      computeRollingWindowBounds({
        timeSignature: ts44,
        windowBars: 2,
        currentTakeBeat: 22.0, // Bar 5 (0-indexed)
        beatDurationMs: 500,
        isRunning: true,
      }),
    ).toEqual({
      isCountingIn: false,
      activeBarIndex: 5,
      startBarIndex: 4,
      maxStartBarIndex: 4,
      isFollowingLive: true,
      windowBars: 2,
      frozenBeforeBarIndex: 5,
    });

    expect(
      computeRollingWindowBounds({
        timeSignature: ts44,
        windowBars: 4,
        currentTakeBeat: 22.0,
        beatDurationMs: 500,
        isRunning: true,
      }),
    ).toEqual({
      isCountingIn: false,
      activeBarIndex: 5,
      startBarIndex: 2,
      maxStartBarIndex: 2,
      isFollowingLive: true,
      windowBars: 4,
      frozenBeforeBarIndex: 5,
    });
  });

  it('respects the 150 ms settling grace window before freezing a completed bar', () => {
    // At 120 BPM (500 ms/beat), 150 ms = 0.300 beats.
    expect(DEFAULT_SETTLE_GRACE_MS).toBe(150);

    // 149 ms into Bar 2 (beat 4.298) -> Bar 1 (index 0) is NOT frozen yet.
    const beforeGrace = computeRollingWindowBounds({
      timeSignature: ts44,
      windowBars: 3,
      currentTakeBeat: 4 + 149 / 500,
      beatDurationMs: 500,
      isRunning: true,
    });
    expect(beforeGrace.activeBarIndex).toBe(1);
    expect(beforeGrace.frozenBeforeBarIndex).toBe(0);

    // 150 ms into Bar 2 (beat 4.300) -> Bar 1 (index 0) IS now frozen!
    const atGrace = computeRollingWindowBounds({
      timeSignature: ts44,
      windowBars: 3,
      currentTakeBeat: 4 + 150 / 500,
      beatDurationMs: 500,
      isRunning: true,
    });
    expect(atGrace.activeBarIndex).toBe(1);
    expect(atGrace.frozenBeforeBarIndex).toBe(1);
  });

  it('handles count-in negative beats and stopped state cleanly', () => {
    expect(
      computeRollingWindowBounds({
        timeSignature: ts44,
        windowBars: 3,
        currentTakeBeat: -2.5,
        beatDurationMs: 500,
        isRunning: true,
      }),
    ).toEqual({
      isCountingIn: true,
      activeBarIndex: 0,
      startBarIndex: 0,
      maxStartBarIndex: 0,
      isFollowingLive: true,
      windowBars: 3,
      frozenBeforeBarIndex: 0,
    });

    expect(
      computeRollingWindowBounds({
        timeSignature: ts44,
        windowBars: 3,
        currentTakeBeat: 0,
        beatDurationMs: 500,
        isRunning: false,
        lastHitBarIndex: 6,
      }),
    ).toEqual({
      isCountingIn: false,
      activeBarIndex: 6,
      startBarIndex: 4,
      maxStartBarIndex: 4,
      isFollowingLive: true,
      windowBars: 3,
      frozenBeforeBarIndex: 7,
    });
  });

  it('handles 3/4, 4/4, 5/4, and 6/8 (6 eighth-note pulses/bar) bar boundaries', () => {
    const cases: Array<{ ts: TimeSignature; beat: number; expectedBar: number }> = [
      { ts: { numerator: 3, denominator: 4 }, beat: 6.5, expectedBar: 2 },
      { ts: { numerator: 4, denominator: 4 }, beat: 8.5, expectedBar: 2 },
      { ts: { numerator: 5, denominator: 4 }, beat: 10.5, expectedBar: 2 },
      { ts: { numerator: 6, denominator: 8 }, beat: 12.5, expectedBar: 2 },
    ];

    for (const c of cases) {
      const bounds = computeRollingWindowBounds({
        timeSignature: c.ts,
        windowBars: 3,
        currentTakeBeat: c.beat,
        beatDurationMs: 500,
        isRunning: true,
      });
      expect(bounds.activeBarIndex).toBe(c.expectedBar);
      expect(bounds.frozenBeforeBarIndex).toBe(c.expectedBar);

      const window = buildRollingNotationWindow([], {
        timeSignature: c.ts,
        subdivision: 4,
        windowBars: 3,
        currentTakeBeat: c.beat,
        beatDurationMs: 500,
        isRunning: true,
      });
      const expectedTicks = getBarTotalTicks(c.ts);
      expect(window.slots).toHaveLength(3);
      for (const slot of window.slots) {
        const bar = slot.bar as TranscribedDrumBar;
        expect(bar.totalTicks).toBe(expectedTicks);
        expect(sumVoiceTicks(bar.hands)).toBe(expectedTicks);
        expect(sumVoiceTicks(bar.feet)).toBe(expectedTicks);
      }
    }
  });
});

describe('buildRollingNotationWindow caching & late end-of-bar hits', () => {
  it('accepts a late Beat 4 hit during grace window, then freezes and reuses cached DrumBar', () => {
    const ts44: TimeSignature = { numerator: 4, denominator: 4 };
    const cache = new Map<number, DrumBar>();

    // Early hit in bar 0 + late Beat 4 hit arriving ~100 ms past barline.
    const hitsBeforeGrace = [
      makeHit({ barIndex: 0, beatInBar: 0, groupId: 'kick' }),
      makeHit({ barIndex: 0, beatInBar: 3, subSlot: 3, errorMs: 25 }),
    ];

    const w1 = buildRollingNotationWindow(
      hitsBeforeGrace,
      {
        timeSignature: ts44,
        subdivision: 4,
        windowBars: 3,
        currentTakeBeat: 4.2, // 100 ms into Bar 1 (< 150 ms grace)
        beatDurationMs: 500,
        isRunning: true,
      },
      cache,
    );
    expect(w1.slots[0]?.isFrozen).toBe(false);
    expect(w1.slots[0]?.bar.hitCount).toBe(2);
    expect(w1.slots[1]?.isActive).toBe(true);

    // Past 150 ms grace window -> Bar 0 freezes and gets cached.
    const w2 = buildRollingNotationWindow(
      hitsBeforeGrace,
      {
        timeSignature: ts44,
        subdivision: 4,
        windowBars: 3,
        currentTakeBeat: 4.35, // 175 ms into Bar 1 (> 150 ms grace)
        beatDurationMs: 500,
        isRunning: true,
      },
      cache,
    );
    const frozenBar0 = w2.slots[0]!;
    expect(frozenBar0.isFrozen).toBe(true);
    cache.set(frozenBar0.barIndex, frozenBar0.bar);

    // Subsequent update in Bar 1 reuses the exact cached DrumBar object reference.
    const w3 = buildRollingNotationWindow(
      [...hitsBeforeGrace, makeHit({ barIndex: 1, beatInBar: 0, groupId: 'kick' })],
      {
        timeSignature: ts44,
        subdivision: 4,
        windowBars: 3,
        currentTakeBeat: 5.0,
        beatDurationMs: 500,
        isRunning: true,
      },
      cache,
    );
    expect(w3.slots[0]?.bar).toBe(frozenBar0.bar);
    expect(w3.slots[1]?.bar.hitCount).toBe(1);
  });

  it('keeps early Beat 1 pickups in Bar 0 during count-in', () => {
    const ts44: TimeSignature = { numerator: 4, denominator: 4 };
    const pickupHit = makeHit({ barIndex: 0, beatInBar: 0, errorMs: -25, groupId: 'kick' });
    const window = buildRollingNotationWindow([pickupHit], {
      timeSignature: ts44,
      subdivision: 4,
      windowBars: 2,
      currentTakeBeat: -0.2,
      beatDurationMs: 500,
      isRunning: true,
    });
    expect(window.isCountingIn).toBe(true);
    expect(window.slots[0]?.barIndex).toBe(0);
    expect(window.slots[0]?.bar.hitCount).toBe(1);
    expect(window.slots[0]?.isFrozen).toBe(false);
  });

  it('supports scrolling back to earlier bars via startBarOverride clamped to [0, maxStartBarIndex]', () => {
    const ts44: TimeSignature = { numerator: 4, denominator: 4 };
    const hits = [
      makeHit({ barIndex: 0, beatInBar: 0, groupId: 'kick' }),
      makeHit({ barIndex: 1, beatInBar: 1, groupId: 'snare' }),
      makeHit({ barIndex: 5, beatInBar: 0, groupId: 'kick' }),
    ];

    const scrolled = buildRollingNotationWindow(hits, {
      timeSignature: ts44,
      subdivision: 4,
      windowBars: 2,
      currentTakeBeat: 22.0, // live active bar = 5, maxStartBarIndex = 4
      beatDurationMs: 500,
      isRunning: true,
      startBarOverride: 0,
    });
    expect(scrolled.isFollowingLive).toBe(false);
    expect(scrolled.startBarIndex).toBe(0);
    expect(scrolled.maxStartBarIndex).toBe(4);
    expect(scrolled.slots.map((s) => s.barIndex)).toEqual([0, 1]);
    expect(scrolled.slots[0]?.bar.hitCount).toBe(1);
    expect(scrolled.slots[1]?.bar.hitCount).toBe(1);

    const clampedHigh = computeRollingWindowBounds({
      timeSignature: ts44,
      windowBars: 2,
      currentTakeBeat: 22.0,
      beatDurationMs: 500,
      isRunning: true,
      startBarOverride: 99,
    });
    expect(clampedHigh.startBarIndex).toBe(4);
    expect(clampedHigh.isFollowingLive).toBe(false);

    const clampedLow = computeRollingWindowBounds({
      timeSignature: ts44,
      windowBars: 2,
      currentTakeBeat: 22.0,
      beatDurationMs: 500,
      isRunning: true,
      startBarOverride: -5,
    });
    expect(clampedLow.startBarIndex).toBe(0);
  });
});
