import { describe, expect, it } from 'vitest';
import type { TimeSignature } from '../clock';
import {
  GENERAL_MIDI_DRUMS_PROFILE,
  ROLAND_V51_TD516_PROFILE,
  type InstrumentGroupId,
} from '../kit';
import type { QuantizedHit, SubdivisionGrid, WrapAroundReport } from '../timing';
import {
  DRUM_VOICE_SPECS,
  EIGHTH_2_SLOT_TABLE,
  EIGHTH_4_SLOT_TABLE,
  HALF_BEAT_TRIPLET_3_SLOT_TABLE,
  SIX_EIGHT_3_SLOT_TABLE,
  STRAIGHT_4_SLOT_TABLE,
  TICKS_PER_DOTTED_QUARTER,
  TICKS_PER_EIGHTH,
  TICKS_PER_QUARTER,
  TRIPLET_3_SLOT_TABLE,
  createEmptyTranscribedBar,
  getBarTotalTicks,
  isWholeBarRest,
  mapArticulationToVoiceId,
  mergeEmptyBeatRests,
  transcribeTakeToBars,
  type BitmaskEntry,
  type DrumBeatSlot,
  type DrumNoteEvent,
  type DrumNoteHead,
  type TranscribedDrumBar,
} from './index';

function sumEntries(entries: readonly BitmaskEntry[]): number {
  return entries.reduce((sum, e) => sum + e.ticks, 0);
}

function sumVoiceTicks(slots: readonly DrumBeatSlot[]): number {
  return slots.reduce((sum, slot) => {
    if (slot.kind === 'unknown-beat') return sum + slot.ticks;
    return sum + slot.events.reduce((s, ev) => s + ev.ticks, 0);
  }, 0);
}

function makeHit(options: {
  barIndex?: number;
  beatInBar?: number;
  subSlot?: number;
  subdivision?: SubdivisionGrid;
  beatsPerBar?: number;
  midiNote?: number;
  articulationId?: string;
  groupId?: InstrumentGroupId;
  padLabel?: string;
  velocity7?: number;
  hiHatCc4?: number | null;
  errorMs?: number;
  isOutlier?: boolean;
  timestampMs?: number;
}): QuantizedHit {
  const subdivision = options.subdivision ?? 4;
  const beatsPerBar = options.beatsPerBar ?? 4;
  const barIndex = options.barIndex ?? 0;
  const beatInBar = options.beatInBar ?? 0;
  const subSlot = options.subSlot ?? 0;
  const gridIndex = (barIndex * beatsPerBar + beatInBar) * subdivision + subSlot;
  const gridBeatPosition = gridIndex / subdivision;
  const subdivisionDurationMs = 500 / subdivision;
  const errorMs = options.errorMs ?? 0;

  return {
    hit: {
      timestampMs: options.timestampMs ?? 1000 + gridBeatPosition * 500 + errorMs,
      beatPosition: gridBeatPosition + errorMs / 500,
      bpmAtHit: 120,
      midiNote: options.midiNote ?? 38,
      velocity7: options.velocity7 ?? 90,
      velocity14: (options.velocity7 ?? 90) << 7,
      hiHatCc4: options.hiHatCc4 ?? null,
      groupId: options.groupId ?? 'snare',
      padLabel: options.padLabel ?? 'Snare Head',
      articulationId: options.articulationId ?? 'snare-head',
    },
    subdivision,
    gridIndex,
    gridBeatPosition,
    errorBeats: errorMs / 500,
    errorMs,
    errorPctOfSubdivision: (errorMs / subdivisionDurationMs) * 100,
    subdivisionDurationMs,
    barIndex,
    isOutlier: options.isOutlier ?? false,
  };
}

describe('bitmask lookup table tick-sum invariants', () => {
  it('sums every entry in every lookup table to the exact expected tick count', () => {
    expect(STRAIGHT_4_SLOT_TABLE).toHaveLength(16);
    for (const pattern of STRAIGHT_4_SLOT_TABLE) {
      expect(sumEntries(pattern)).toBe(TICKS_PER_QUARTER);
    }

    expect(TRIPLET_3_SLOT_TABLE).toHaveLength(8);
    for (const pattern of TRIPLET_3_SLOT_TABLE) {
      expect(sumEntries(pattern)).toBe(TICKS_PER_QUARTER);
    }

    expect(HALF_BEAT_TRIPLET_3_SLOT_TABLE).toHaveLength(8);
    for (const pattern of HALF_BEAT_TRIPLET_3_SLOT_TABLE) {
      expect(sumEntries(pattern)).toBe(TICKS_PER_EIGHTH);
    }

    expect(SIX_EIGHT_3_SLOT_TABLE).toHaveLength(8);
    for (const pattern of SIX_EIGHT_3_SLOT_TABLE) {
      expect(sumEntries(pattern)).toBe(TICKS_PER_DOTTED_QUARTER);
    }

    expect(EIGHTH_2_SLOT_TABLE).toHaveLength(4);
    for (const pattern of EIGHTH_2_SLOT_TABLE) {
      expect(sumEntries(pattern)).toBe(TICKS_PER_EIGHTH);
    }

    expect(EIGHTH_4_SLOT_TABLE).toHaveLength(16);
    for (const pattern of EIGHTH_4_SLOT_TABLE) {
      expect(sumEntries(pattern)).toBe(TICKS_PER_EIGHTH);
    }
  });

  it('preserves exact bar tick sums across 3/4, 4/4, 5/4, 6/8 and all subdivisions', () => {
    const meters: TimeSignature[] = [
      { numerator: 3, denominator: 4 },
      { numerator: 4, denominator: 4 },
      { numerator: 5, denominator: 4 },
      { numerator: 6, denominator: 8 },
    ];
    const subdivisions: SubdivisionGrid[] = [1, 2, 3, 4, 6];

    for (const ts of meters) {
      const expectedTicks = getBarTotalTicks(ts);
      for (const subdivision of subdivisions) {
        const hits: QuantizedHit[] = [
          makeHit({
            barIndex: 0,
            beatInBar: 0,
            subSlot: 0,
            subdivision,
            beatsPerBar: ts.numerator,
            midiNote: 36,
            articulationId: 'kick',
            groupId: 'kick',
          }),
          makeHit({
            barIndex: 0,
            beatInBar: Math.min(1, ts.numerator - 1),
            subSlot: Math.min(1, subdivision - 1),
            subdivision,
            beatsPerBar: ts.numerator,
            midiNote: 38,
            articulationId: 'snare-head',
            groupId: 'snare',
          }),
          makeHit({
            barIndex: 0,
            beatInBar: ts.numerator - 1,
            subSlot: subdivision - 1,
            subdivision,
            beatsPerBar: ts.numerator,
            midiNote: 42,
            articulationId: 'hihat-closed-bow',
            groupId: 'hihat-stick',
          }),
        ];

        const bars = transcribeTakeToBars(hits, { timeSignature: ts, subdivision });
        expect(bars).toHaveLength(1);
        const bar = bars[0] as TranscribedDrumBar;
        expect(bar.kind).toBe('transcribed');
        expect(bar.totalTicks).toBe(expectedTicks);
        expect(sumVoiceTicks(bar.hands)).toBe(expectedTicks);
        expect(sumVoiceTicks(bar.feet)).toBe(expectedTicks);
      }
    }
  });
});

describe('mergeEmptyBeatRests', () => {
  it('merges empty beats cleanly without crossing the 4/4 mid-bar boundary', () => {
    const emptyBeat = (beatStart: number): DrumBeatSlot => ({
      kind: 'spelled',
      beatStart,
      beatSpan: 1,
      ticks: 12,
      events: [{ kind: 'rest', duration: 'q', dots: 0, ticks: 12, tupletGroupId: null }],
    });
    const noteBeat = (beatStart: number): DrumBeatSlot => ({
      kind: 'spelled',
      beatStart,
      beatSpan: 1,
      ticks: 12,
      events: [
        {
          kind: 'note',
          duration: 'q',
          dots: 0,
          ticks: 12,
          heads: [],
          beamGroupId: null,
          tupletGroupId: null,
        },
      ],
    });

    const ts44: TimeSignature = { numerator: 4, denominator: 4 };

    // Full empty bar -> single whole rest.
    const fullBar = mergeEmptyBeatRests([0, 1, 2, 3].map(emptyBeat), ts44);
    expect(fullBar).toHaveLength(1);
    expect(fullBar[0]?.kind).toBe('spelled');
    if (fullBar[0]?.kind === 'spelled') {
      expect(fullBar[0].events[0]?.duration).toBe('w');
      expect(fullBar[0].ticks).toBe(48);
    }

    // Beats [1, 2] empty -> MUST stay as two separate quarter rests (do not cross mid-bar).
    const middleEmpty = mergeEmptyBeatRests(
      [noteBeat(0), emptyBeat(1), emptyBeat(2), noteBeat(3)],
      ts44,
    );
    expect(middleEmpty).toHaveLength(4);
    expect(middleEmpty[1]?.ticks).toBe(12);
    expect(middleEmpty[2]?.ticks).toBe(12);

    // Beats [0, 1] empty -> merges into half rest; [2, 3] stay separate if beat 2 has note.
    const firstHalfEmpty = mergeEmptyBeatRests(
      [emptyBeat(0), emptyBeat(1), noteBeat(2), noteBeat(3)],
      ts44,
    );
    expect(firstHalfEmpty).toHaveLength(3);
    expect(firstHalfEmpty[0]?.ticks).toBe(24);
  });
});

describe('kit-to-PAS voice mapping & velocity/CC inference', () => {
  it('maps every articulation in Roland V51 and General MIDI presets cleanly', () => {
    for (const art of Object.values(ROLAND_V51_TD516_PROFILE.noteMap)) {
      const voiceId = mapArticulationToVoiceId(art.id, art.groupId, null);
      const spec = DRUM_VOICE_SPECS[voiceId];
      expect(spec.staffKey).toMatch(/^[a-g]\/[45]$/);
    }

    for (const art of Object.values(GENERAL_MIDI_DRUMS_PROFILE.noteMap)) {
      const voiceId = mapArticulationToVoiceId(art.id, art.groupId, null);
      const spec = DRUM_VOICE_SPECS[voiceId];
      expect(spec.staffKey).toMatch(/^[a-g]\/[45]$/);
    }

    // Explicit spot checks matching docs/NOTATION.md table
    expect(DRUM_VOICE_SPECS[mapArticulationToVoiceId('kick', 'kick', null)]).toMatchObject({
      staffKey: 'f/4',
      notehead: 'normal',
      stemVoice: 'feet',
    });
    expect(
      DRUM_VOICE_SPECS[mapArticulationToVoiceId('hihat-pedal', 'hihat-foot', null)],
    ).toMatchObject({
      staffKey: 'd/4',
      notehead: 'x',
      stemVoice: 'feet',
    });
    expect(DRUM_VOICE_SPECS[mapArticulationToVoiceId('snare-rim', 'snare', null)]).toMatchObject({
      staffKey: 'c/5',
      notehead: 'diamond',
      stemVoice: 'hands',
    });
    expect(DRUM_VOICE_SPECS[mapArticulationToVoiceId('snare-xstick', 'snare', null)]).toMatchObject(
      {
        staffKey: 'c/5',
        notehead: 'circle-x',
        stemVoice: 'hands',
      },
    );
    expect(DRUM_VOICE_SPECS[mapArticulationToVoiceId('ride-bell', 'cymbals', null)]).toMatchObject({
      staffKey: 'f/5',
      notehead: 'diamond',
      stemVoice: 'hands',
    });
  });

  it('infers ghost notes, accents, and open/closed hi-hat from velocity7 & hiHatCc4', () => {
    const hits: QuantizedHit[] = [
      makeHit({
        beatInBar: 0,
        articulationId: 'snare-head',
        groupId: 'snare',
        velocity7: 25, // Ghost
      }),
      makeHit({
        beatInBar: 1,
        articulationId: 'snare-head',
        groupId: 'snare',
        velocity7: 118, // Accent
      }),
      makeHit({
        beatInBar: 2,
        articulationId: 'kick',
        groupId: 'kick',
        velocity7: 20, // Non-snare soft hit MUST NOT be marked ghost
      }),
      makeHit({
        beatInBar: 3,
        articulationId: 'hihat-open-bow',
        groupId: 'hihat-stick',
        hiHatCc4: 95, // Pedal closed -> resolves to closed hi-hat
      }),
    ];

    const bars = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    const bar = bars[0] as TranscribedDrumBar;
    const handHeads: DrumNoteHead[] = [];
    const feetHeads: DrumNoteHead[] = [];
    for (const s of bar.hands) {
      if (s.kind === 'spelled') {
        for (const ev of s.events) if (ev.kind === 'note') handHeads.push(...ev.heads);
      }
    }
    for (const s of bar.feet) {
      if (s.kind === 'spelled') {
        for (const ev of s.events) if (ev.kind === 'note') feetHeads.push(...ev.heads);
      }
    }

    expect(handHeads.find((h) => h.velocity7 === 25)?.isGhost).toBe(true);
    expect(handHeads.find((h) => h.velocity7 === 118)?.isAccent).toBe(true);
    expect(feetHeads.find((h) => h.velocity7 === 20)?.isGhost).toBe(false);
    expect(handHeads.find((h) => h.hiHatCc4 === 95)?.voiceId).toBe('hihat-closed');
    expect(handHeads.find((h) => h.hiHatCc4 === 95)?.openHiHat).toBe(false);
  });

  it('splits hands/feet voices and merges simultaneous hand hits into mixed-notehead chords', () => {
    const hits: QuantizedHit[] = [
      makeHit({
        beatInBar: 0,
        midiNote: 36,
        articulationId: 'kick',
        groupId: 'kick',
      }),
      makeHit({
        beatInBar: 0,
        midiNote: 38,
        articulationId: 'snare-head',
        groupId: 'snare',
      }),
      makeHit({
        beatInBar: 0,
        midiNote: 42,
        articulationId: 'hihat-closed-bow',
        groupId: 'hihat-stick',
      }),
    ];

    const bars = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    const bar = bars[0] as TranscribedDrumBar;
    const beat0Hands = bar.hands[0];
    const beat0Feet = bar.feet[0];

    expect(beat0Hands?.kind).toBe('spelled');
    if (beat0Hands?.kind === 'spelled') {
      const note = beat0Hands.events[0] as DrumNoteEvent;
      expect(note.heads).toHaveLength(2);
      expect(note.heads.map((h) => `${h.staffKey}:${h.notehead}`)).toEqual(['c/5:normal', 'g/5:x']);
    }

    expect(beat0Feet?.kind).toBe('spelled');
    if (beat0Feet?.kind === 'spelled') {
      const note = beat0Feet.events[0] as DrumNoteEvent;
      expect(note.heads).toHaveLength(1);
      expect(note.heads[0]?.voiceId).toBe('kick');
    }
  });
});

describe('collision collapsing & [unknown] fallbacks', () => {
  it('collapses tight 10-35 ms same-pad pairs as flams and emits unknown-beat for 3+ collisions', () => {
    const hits: QuantizedHit[] = [
      // Beat 0: tight 18 ms snare pair -> flam collapse
      makeHit({
        beatInBar: 0,
        articulationId: 'snare-head',
        velocity7: 50,
        timestampMs: 1000,
      }),
      makeHit({
        beatInBar: 0,
        articulationId: 'snare-head',
        velocity7: 102,
        timestampMs: 1018,
      }),
      // Beat 1: 3 snare hits on same slot -> unknown-beat (collision)
      makeHit({ beatInBar: 1, articulationId: 'snare-head', timestampMs: 1500 }),
      makeHit({ beatInBar: 1, articulationId: 'snare-head', timestampMs: 1520 }),
      makeHit({ beatInBar: 1, articulationId: 'snare-head', timestampMs: 1540 }),
      // Beat 2: clean kick
      makeHit({ beatInBar: 2, articulationId: 'kick', groupId: 'kick', midiNote: 36 }),
    ];

    const bars = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    const bar = bars[0] as TranscribedDrumBar;
    expect(bar.kind).toBe('transcribed');
    expect(sumVoiceTicks(bar.hands)).toBe(48);
    expect(sumVoiceTicks(bar.feet)).toBe(48);

    const beat0 = bar.hands[0];
    expect(beat0?.kind).toBe('spelled');
    if (beat0?.kind === 'spelled') {
      const note = beat0.events[0] as DrumNoteEvent;
      expect(note.heads[0]?.isFlam).toBe(true);
      expect(note.heads[0]?.velocity7).toBe(102);
    }

    const beat1 = bar.hands[1];
    expect(beat1).toMatchObject({ kind: 'unknown-beat', reason: 'collision', hitCount: 3 });
  });

  it('emits unknown-bar for heavy wrap-around and >40% outlier density bars', () => {
    const cleanHits = [
      makeHit({ barIndex: 0, beatInBar: 0, isOutlier: false }),
      makeHit({ barIndex: 0, beatInBar: 1, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 2, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 3, isOutlier: false }),
    ];
    // 2/4 = 50% outliers > 40% -> high-outliers fallback
    const highOutlierBars = transcribeTakeToBars(cleanHits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    expect(highOutlierBars[0]).toMatchObject({
      kind: 'unknown-bar',
      barIndex: 0,
      reason: 'high-outliers',
      hitCount: 4,
    });

    const wrapHits = [
      makeHit({ barIndex: 0, beatInBar: 0 }),
      makeHit({ barIndex: 0, beatInBar: 1 }),
      makeHit({ barIndex: 0, beatInBar: 2 }),
      makeHit({ barIndex: 0, beatInBar: 3 }),
    ];
    const wrapReport: WrapAroundReport = {
      hasWrapAround: true,
      flaggedBarIndices: [0],
      totalTransitions: 2,
      flaggedBars: [
        {
          barIndex: 0,
          direction: 'rushing-wrap',
          transitionCount: 2,
          edgeHitCount: 3,
          snapBoundaryMs: 62.5,
          transitions: [],
          reason: 'wrap test',
        },
      ],
    };
    const wrapBars = transcribeTakeToBars(wrapHits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      wrapReport,
    });
    expect(wrapBars[0]).toMatchObject({
      kind: 'unknown-bar',
      barIndex: 0,
      reason: 'wrap-around',
      hitCount: 4,
    });
  });

  it('transcribes coherently drifted bars when driftTolerant is true while still rejecting scattered bars', () => {
    const driftedBar = [
      makeHit({ barIndex: 0, beatInBar: 0, errorMs: -52, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 1, errorMs: -58, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 2, errorMs: -48, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 3, errorMs: -60, isOutlier: true }),
    ];

    const tolerated = transcribeTakeToBars(driftedBar, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      driftTolerant: true,
    });
    expect(tolerated[0]?.kind).toBe('transcribed');
    if (tolerated[0]?.kind === 'transcribed') {
      // Clock-relative outlierRatio remains preserved for transparency
      expect(tolerated[0].outlierRatio).toBe(1);
    }

    const strict = transcribeTakeToBars(driftedBar, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      driftTolerant: false,
    });
    expect(strict[0]).toMatchObject({ kind: 'unknown-bar', reason: 'high-outliers' });

    const scatteredBar = [
      makeHit({ barIndex: 0, beatInBar: 0, errorMs: -55, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 1, errorMs: 52, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 2, errorMs: -49, isOutlier: true }),
      makeHit({ barIndex: 0, beatInBar: 3, errorMs: 56, isOutlier: true }),
    ];
    const scatteredResult = transcribeTakeToBars(scatteredBar, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      driftTolerant: true,
    });
    expect(scatteredResult[0]).toMatchObject({ kind: 'unknown-bar', reason: 'high-outliers' });
  });

  it('detects whole-bar rest measures across all meters so renderers collapse double rests', () => {
    const meters: TimeSignature[] = [
      { numerator: 3, denominator: 4 },
      { numerator: 4, denominator: 4 },
      { numerator: 5, denominator: 4 },
      { numerator: 6, denominator: 8 },
    ];
    for (const ts of meters) {
      const emptyBar = createEmptyTranscribedBar(0, ts, 4);
      expect(isWholeBarRest(emptyBar)).toBe(true);
    }

    const nonEmpty = transcribeTakeToBars([makeHit({ barIndex: 0, beatInBar: 0 })], {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    expect(isWholeBarRest(nonEmpty[0] as TranscribedDrumBar)).toBe(false);
  });

  it('filters ultra-soft crosstalk grazes below minVelocity while preserving real ghost notes', () => {
    const hits: QuantizedHit[] = [
      makeHit({ barIndex: 0, beatInBar: 0, velocity7: 96 }),
      makeHit({ barIndex: 0, beatInBar: 1, velocity7: 25 }), // Real ghost note
      makeHit({ barIndex: 0, beatInBar: 2, velocity7: 6 }), // Crosstalk graze
      makeHit({ barIndex: 0, beatInBar: 3, velocity7: 2 }), // Crosstalk graze
    ];

    const filtered = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    const fBar = filtered[0] as TranscribedDrumBar;
    expect(fBar.kind).toBe('transcribed');
    expect(fBar.hitCount).toBe(2);

    const unfiltered = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      minVelocity: 0,
    });
    const uBar = unfiltered[0] as TranscribedDrumBar;
    expect(uBar.hitCount).toBe(4);
  });

  it('collapses 37 ms same-pad pairs with default 45 ms flamMaxGapMs and scatters at 35 ms', () => {
    const hits: QuantizedHit[] = [
      makeHit({
        barIndex: 0,
        beatInBar: 3,
        articulationId: 'snare-head',
        velocity7: 113,
        timestampMs: 2500,
      }),
      makeHit({
        barIndex: 0,
        beatInBar: 3,
        articulationId: 'snare-head',
        velocity7: 113,
        timestampMs: 2537,
      }),
    ];

    const defaultBars = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
    });
    const defaultBar = defaultBars[0] as TranscribedDrumBar;
    expect(defaultBar.kind).toBe('transcribed');
    const beat3Default = defaultBar.hands.find((s) => s.beatStart === 3);
    expect(beat3Default?.kind).toBe('spelled');
    if (beat3Default?.kind === 'spelled') {
      const note = beat3Default.events[0] as DrumNoteEvent;
      expect(note.heads[0]?.isFlam).toBe(true);
    }

    const strictBars = transcribeTakeToBars(hits, {
      timeSignature: { numerator: 4, denominator: 4 },
      subdivision: 4,
      flamMaxGapMs: 35,
    });
    const strictBar = strictBars[0] as TranscribedDrumBar;
    expect(strictBar.kind).toBe('transcribed');
    const beat3Strict = strictBar.hands.find((s) => s.beatStart === 3);
    expect(beat3Strict).toMatchObject({ kind: 'unknown-beat', reason: 'scatter', hitCount: 2 });
  });
});
