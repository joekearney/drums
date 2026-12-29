import type { TimeSignature } from '../clock';
import type { SubdivisionGrid } from '../timing';
import type {
  DrumBar,
  DrumBeatSlot,
  DrumNoteHead,
  DrumRhythmEvent,
  NoteDurationCode,
  TranscribedDrumBar,
  TupletSpec,
} from './types';
import { compareStaffKeyAsc } from './voiceMap';

/** 12 integer ticks per BeatTimeline beat (LCM of 1, 2, 3, 4, 6). */
export const TICKS_PER_QUARTER = 12;
export const TICKS_PER_EIGHTH = 6;
export const TICKS_PER_DOTTED_QUARTER = 18;

export interface BitmaskEntry {
  readonly kind: 'note' | 'rest';
  /** Slot offset within the bitmask pattern (only meaningful when `kind === 'note'`). */
  readonly slot: number;
  readonly duration: NoteDurationCode;
  readonly dots: 0 | 1;
  readonly ticks: number;
  readonly tuplet?: TupletSpec;
}

const TRIPLET_3_2: TupletSpec = { numNotes: 3, notesOccupied: 2 };

function n(
  slot: number,
  duration: NoteDurationCode,
  dots: 0 | 1,
  ticks: number,
  tuplet?: TupletSpec,
): BitmaskEntry {
  return tuplet
    ? { kind: 'note', slot, duration, dots, ticks, tuplet }
    : { kind: 'note', slot, duration, dots, ticks };
}

function r(
  duration: NoteDurationCode,
  dots: 0 | 1,
  ticks: number,
  tuplet?: TupletSpec,
): BitmaskEntry {
  return tuplet
    ? { kind: 'rest', slot: -1, duration, dots, ticks, tuplet }
    : { kind: 'rest', slot: -1, duration, dots, ticks };
}

/**
 * Exhaustive 16-entry lookup table for 4-slot straight sixteenth-note quarter beats.
 * Bit 3 (8) = slot 0 (beat), Bit 2 (4) = slot 1 ('e'), Bit 1 (2) = slot 2 ('&'), Bit 0 (1) = slot 3 ('a').
 * Every entry sums to exactly 12 ticks.
 */
export const STRAIGHT_4_SLOT_TABLE: readonly (readonly BitmaskEntry[])[] = [
  /* 0000 */ [r('q', 0, 12)],
  /* 0001 */ [r('8', 1, 9), n(3, '16', 0, 3)],
  /* 0010 */ [r('8', 0, 6), n(2, '8', 0, 6)],
  /* 0011 */ [r('8', 0, 6), n(2, '16', 0, 3), n(3, '16', 0, 3)],
  /* 0100 */ [r('16', 0, 3), n(1, '8', 1, 9)],
  /* 0101 */ [r('16', 0, 3), n(1, '8', 0, 6), n(3, '16', 0, 3)],
  /* 0110 */ [r('16', 0, 3), n(1, '16', 0, 3), n(2, '8', 0, 6)],
  /* 0111 */ [r('16', 0, 3), n(1, '16', 0, 3), n(2, '16', 0, 3), n(3, '16', 0, 3)],
  /* 1000 */ [n(0, 'q', 0, 12)],
  /* 1001 */ [n(0, '8', 1, 9), n(3, '16', 0, 3)],
  /* 1010 */ [n(0, '8', 0, 6), n(2, '8', 0, 6)],
  /* 1011 */ [n(0, '8', 0, 6), n(2, '16', 0, 3), n(3, '16', 0, 3)],
  /* 1100 */ [n(0, '16', 0, 3), n(1, '8', 1, 9)],
  /* 1101 */ [n(0, '16', 0, 3), n(1, '8', 0, 6), n(3, '16', 0, 3)],
  /* 1110 */ [n(0, '16', 0, 3), n(1, '16', 0, 3), n(2, '8', 0, 6)],
  /* 1111 */ [n(0, '16', 0, 3), n(1, '16', 0, 3), n(2, '16', 0, 3), n(3, '16', 0, 3)],
];

/**
 * Exhaustive 8-entry lookup table for 3-slot eighth-note triplets in a quarter beat.
 * Bit 2 (4) = slot 0, Bit 1 (2) = slot 1, Bit 0 (1) = slot 2.
 * Every entry sums to exactly 12 ticks (each triplet eighth = 4 ticks, triplet quarter = 8 ticks).
 */
export const TRIPLET_3_SLOT_TABLE: readonly (readonly BitmaskEntry[])[] = [
  /* 000 */ [r('q', 0, 12)],
  /* 001 */ [r('q', 0, 8, TRIPLET_3_2), n(2, '8', 0, 4, TRIPLET_3_2)],
  /* 010 */ [r('8', 0, 4, TRIPLET_3_2), n(1, 'q', 0, 8, TRIPLET_3_2)],
  /* 011 */ [r('8', 0, 4, TRIPLET_3_2), n(1, '8', 0, 4, TRIPLET_3_2), n(2, '8', 0, 4, TRIPLET_3_2)],
  /* 100 */ [n(0, 'q', 0, 12)],
  /* 101 */ [n(0, 'q', 0, 8, TRIPLET_3_2), n(2, '8', 0, 4, TRIPLET_3_2)],
  /* 110 */ [n(0, '8', 0, 4, TRIPLET_3_2), n(1, 'q', 0, 8, TRIPLET_3_2)],
  /* 111 */ [
    n(0, '8', 0, 4, TRIPLET_3_2),
    n(1, '8', 0, 4, TRIPLET_3_2),
    n(2, '8', 0, 4, TRIPLET_3_2),
  ],
];

/**
 * Exhaustive 8-entry lookup table for 3-slot sixteenth-note triplets in a half-beat (6 ticks).
 * Used to split sextuplets (`subdivision = 6`) cleanly into two 3-slot sub-groups.
 * Every entry sums to exactly 6 ticks (each triplet 16th = 2 ticks, triplet 8th = 4 ticks).
 */
export const HALF_BEAT_TRIPLET_3_SLOT_TABLE: readonly (readonly BitmaskEntry[])[] = [
  /* 000 */ [r('8', 0, 6)],
  /* 001 */ [r('8', 0, 4, TRIPLET_3_2), n(2, '16', 0, 2, TRIPLET_3_2)],
  /* 010 */ [r('16', 0, 2, TRIPLET_3_2), n(1, '8', 0, 4, TRIPLET_3_2)],
  /* 011 */ [
    r('16', 0, 2, TRIPLET_3_2),
    n(1, '16', 0, 2, TRIPLET_3_2),
    n(2, '16', 0, 2, TRIPLET_3_2),
  ],
  /* 100 */ [n(0, '8', 0, 6)],
  /* 101 */ [n(0, '8', 0, 4, TRIPLET_3_2), n(2, '16', 0, 2, TRIPLET_3_2)],
  /* 110 */ [n(0, '16', 0, 2, TRIPLET_3_2), n(1, '8', 0, 4, TRIPLET_3_2)],
  /* 111 */ [
    n(0, '16', 0, 2, TRIPLET_3_2),
    n(1, '16', 0, 2, TRIPLET_3_2),
    n(2, '16', 0, 2, TRIPLET_3_2),
  ],
];

/**
 * Exhaustive 8-entry lookup table for a 6/8 dotted-quarter group (3 eighth-note pulses = 18 ticks).
 * Bit 2 (4) = pulse 0, Bit 1 (2) = pulse 1, Bit 0 (1) = pulse 2.
 */
export const SIX_EIGHT_3_SLOT_TABLE: readonly (readonly BitmaskEntry[])[] = [
  /* 000 */ [r('q', 1, 18)],
  /* 001 */ [r('q', 0, 12), n(2, '8', 0, 6)],
  /* 010 */ [r('8', 0, 6), n(1, 'q', 0, 12)],
  /* 011 */ [r('8', 0, 6), n(1, '8', 0, 6), n(2, '8', 0, 6)],
  /* 100 */ [n(0, 'q', 1, 18)],
  /* 101 */ [n(0, 'q', 0, 12), n(2, '8', 0, 6)],
  /* 110 */ [n(0, '8', 0, 6), n(1, 'q', 0, 12)],
  /* 111 */ [n(0, '8', 0, 6), n(1, '8', 0, 6), n(2, '8', 0, 6)],
];

/**
 * Exhaustive 4-entry lookup table for 2 sixteenth notes inside a single eighth pulse (6 ticks).
 */
export const EIGHTH_2_SLOT_TABLE: readonly (readonly BitmaskEntry[])[] = [
  /* 00 */ [r('8', 0, 6)],
  /* 01 */ [r('16', 0, 3), n(1, '16', 0, 3)],
  /* 10 */ [n(0, '8', 0, 6)],
  /* 11 */ [n(0, '16', 0, 3), n(1, '16', 0, 3)],
];

/**
 * Exhaustive 16-entry lookup table for 4 thirty-second notes inside a single eighth pulse (6 ticks).
 * Exact halved durations of `STRAIGHT_4_SLOT_TABLE`.
 */
export const EIGHTH_4_SLOT_TABLE: readonly (readonly BitmaskEntry[])[] = [
  /* 0000 */ [r('8', 0, 6)],
  /* 0001 */ [r('16', 1, 4.5), n(3, '32', 0, 1.5)],
  /* 0010 */ [r('16', 0, 3), n(2, '16', 0, 3)],
  /* 0011 */ [r('16', 0, 3), n(2, '32', 0, 1.5), n(3, '32', 0, 1.5)],
  /* 0100 */ [r('32', 0, 1.5), n(1, '16', 1, 4.5)],
  /* 0101 */ [r('32', 0, 1.5), n(1, '16', 0, 3), n(3, '32', 0, 1.5)],
  /* 0110 */ [r('32', 0, 1.5), n(1, '32', 0, 1.5), n(2, '16', 0, 3)],
  /* 0111 */ [r('32', 0, 1.5), n(1, '32', 0, 1.5), n(2, '32', 0, 1.5), n(3, '32', 0, 1.5)],
  /* 1000 */ [n(0, '8', 0, 6)],
  /* 1001 */ [n(0, '16', 1, 4.5), n(3, '32', 0, 1.5)],
  /* 1010 */ [n(0, '16', 0, 3), n(2, '16', 0, 3)],
  /* 1011 */ [n(0, '16', 0, 3), n(2, '32', 0, 1.5), n(3, '32', 0, 1.5)],
  /* 1100 */ [n(0, '32', 0, 1.5), n(1, '16', 1, 4.5)],
  /* 1101 */ [n(0, '32', 0, 1.5), n(1, '16', 0, 3), n(3, '32', 0, 1.5)],
  /* 1110 */ [n(0, '32', 0, 1.5), n(1, '32', 0, 1.5), n(2, '16', 0, 3)],
  /* 1111 */ [n(0, '32', 0, 1.5), n(1, '32', 0, 1.5), n(2, '32', 0, 1.5), n(3, '32', 0, 1.5)],
];

export function getBarTotalTicks(ts: TimeSignature): number {
  return ts.denominator === 8 ? ts.numerator * TICKS_PER_EIGHTH : ts.numerator * TICKS_PER_QUARTER;
}

function isBeamableDuration(duration: NoteDurationCode): boolean {
  return duration === '8' || duration === '16' || duration === '32';
}

function mergeSlotHeads(heads: readonly DrumNoteHead[]): DrumNoteHead[] {
  const byVoice = new Map<string, DrumNoteHead>();
  for (const h of heads) {
    const existing = byVoice.get(h.voiceId);
    if (!existing || h.velocity7 > existing.velocity7) {
      byVoice.set(h.voiceId, h);
    }
  }
  return Array.from(byVoice.values()).sort(
    (a, b) => compareStaffKeyAsc(a.staffKey, b.staffKey) || a.midiNote - b.midiNote,
  );
}

function instantiateEntries(
  entries: readonly BitmaskEntry[],
  slotHits: ReadonlyMap<number, readonly DrumNoteHead[]>,
  slotOffset: number,
  beamGroupId: string | null,
  tupletGroupId: string | null,
): DrumRhythmEvent[] {
  const events: DrumRhythmEvent[] = [];
  for (const entry of entries) {
    const hasTuplet = entry.tuplet !== undefined;
    if (entry.kind === 'rest') {
      events.push({
        kind: 'rest',
        duration: entry.duration,
        dots: entry.dots,
        ticks: entry.ticks,
        tupletGroupId: hasTuplet ? tupletGroupId : null,
        ...(entry.tuplet ? { tuplet: entry.tuplet } : {}),
      });
    } else {
      const rawHeads = slotHits.get(slotOffset + entry.slot) ?? [];
      const heads = mergeSlotHeads(rawHeads);
      events.push({
        kind: 'note',
        duration: entry.duration,
        dots: entry.dots,
        ticks: entry.ticks,
        heads,
        beamGroupId: isBeamableDuration(entry.duration) ? beamGroupId : null,
        tupletGroupId: hasTuplet ? tupletGroupId : null,
        ...(entry.tuplet ? { tuplet: entry.tuplet } : {}),
      });
    }
  }
  return events;
}

function applyBeamGroupIds(events: DrumRhythmEvent[], baseBeamId: string): DrumRhythmEvent[] {
  // Only assign a beamGroupId to contiguous runs of 2+ beamable notes inside a beat group.
  const out = [...events];
  let runStart = -1;
  let runIndex = 0;

  const flushRun = (endExclusive: number) => {
    const len = endExclusive - runStart;
    if (len < 2) {
      if (len === 1) {
        const single = out[runStart];
        if (single && single.kind === 'note') {
          out[runStart] = { ...single, beamGroupId: null };
        }
      }
      return;
    }
    const id = runIndex === 0 ? baseBeamId : `${baseBeamId}-b${runIndex}`;
    runIndex += 1;
    for (let i = runStart; i < endExclusive; i += 1) {
      const ev = out[i];
      if (ev && ev.kind === 'note') {
        out[i] = { ...ev, beamGroupId: id };
      }
    }
  };

  for (let i = 0; i < out.length; i += 1) {
    const ev = out[i];
    if (ev && ev.kind === 'note' && isBeamableDuration(ev.duration)) {
      if (runStart === -1) runStart = i;
    } else if (runStart !== -1) {
      flushRun(i);
      runStart = -1;
    }
  }
  if (runStart !== -1) {
    flushRun(out.length);
  }
  return out;
}

function buildMask(
  slotHits: ReadonlyMap<number, readonly DrumNoteHead[]>,
  count: number,
  offset = 0,
): number {
  let mask = 0;
  for (let s = 0; s < count; s += 1) {
    const heads = slotHits.get(offset + s);
    if (heads && heads.length > 0) {
      mask |= 1 << (count - 1 - s);
    }
  }
  return mask;
}

function remapToFourSlots(
  slotHits: ReadonlyMap<number, readonly DrumNoteHead[]>,
  subdivision: 1 | 2 | 4,
): Map<number, readonly DrumNoteHead[]> {
  if (subdivision === 4) {
    return new Map(slotHits);
  }
  const remapped = new Map<number, readonly DrumNoteHead[]>();
  const scale = 4 / subdivision;
  for (const [slot, heads] of slotHits.entries()) {
    if (heads.length === 0) continue;
    remapped.set(slot * scale, heads);
  }
  return remapped;
}

export function spellQuarterBeat(
  slotHits: ReadonlyMap<number, readonly DrumNoteHead[]>,
  subdivision: SubdivisionGrid,
  groupKey: string,
): DrumRhythmEvent[] {
  if (subdivision === 1 || subdivision === 2 || subdivision === 4) {
    const remapped = remapToFourSlots(slotHits, subdivision);
    const mask = buildMask(remapped, 4);
    const pattern = STRAIGHT_4_SLOT_TABLE[mask] ?? STRAIGHT_4_SLOT_TABLE[0]!;
    return applyBeamGroupIds(instantiateEntries(pattern, remapped, 0, groupKey, null), groupKey);
  }

  if (subdivision === 3) {
    const mask = buildMask(slotHits, 3);
    const pattern = TRIPLET_3_SLOT_TABLE[mask] ?? TRIPLET_3_SLOT_TABLE[0]!;
    const hasTuplet = pattern.some((e) => e.tuplet !== undefined);
    return applyBeamGroupIds(
      instantiateEntries(pattern, slotHits, 0, groupKey, hasTuplet ? `${groupKey}-t` : null),
      groupKey,
    );
  }

  // Sextuplet (subdivision === 6): simplify straight downbeat/offbeat masks first.
  const mask6 = buildMask(slotHits, 6);
  if (mask6 === 0) {
    return instantiateEntries(STRAIGHT_4_SLOT_TABLE[0]!, new Map(), 0, null, null);
  }
  if (mask6 === 0b100000) {
    return instantiateEntries(
      STRAIGHT_4_SLOT_TABLE[0b1000]!,
      new Map([[0, slotHits.get(0) ?? []]]),
      0,
      null,
      null,
    );
  }
  if (mask6 === 0b100100) {
    const remapped = new Map<number, readonly DrumNoteHead[]>([
      [0, slotHits.get(0) ?? []],
      [2, slotHits.get(3) ?? []],
    ]);
    return applyBeamGroupIds(
      instantiateEntries(STRAIGHT_4_SLOT_TABLE[0b1010]!, remapped, 0, groupKey, null),
      groupKey,
    );
  }
  if (mask6 === 0b000100) {
    const remapped = new Map<number, readonly DrumNoteHead[]>([[2, slotHits.get(3) ?? []]]);
    return instantiateEntries(STRAIGHT_4_SLOT_TABLE[0b0010]!, remapped, 0, null, null);
  }

  // Split into two 3-slot sixteenth-triplet half-beats (6 + 6 = 12 ticks).
  const firstMask = buildMask(slotHits, 3, 0);
  const secondMask = buildMask(slotHits, 3, 3);
  const p1 = HALF_BEAT_TRIPLET_3_SLOT_TABLE[firstMask] ?? HALF_BEAT_TRIPLET_3_SLOT_TABLE[0]!;
  const p2 = HALF_BEAT_TRIPLET_3_SLOT_TABLE[secondMask] ?? HALF_BEAT_TRIPLET_3_SLOT_TABLE[0]!;

  const e1 = instantiateEntries(
    p1,
    slotHits,
    0,
    groupKey,
    p1.some((e) => e.tuplet !== undefined) ? `${groupKey}-t0` : null,
  );
  const e2 = instantiateEntries(
    p2,
    slotHits,
    3,
    groupKey,
    p2.some((e) => e.tuplet !== undefined) ? `${groupKey}-t1` : null,
  );

  return applyBeamGroupIds([...e1, ...e2], groupKey);
}

export function spellSixEightGroup(
  slotHits: ReadonlyMap<number, readonly DrumNoteHead[]>,
  subdivision: SubdivisionGrid,
  groupKey: string,
): DrumRhythmEvent[] {
  // Check if all occupied slots fall cleanly on the 3 eighth-note pulses (subSlot === 0).
  let allOnEighths = true;
  let allOnSixteenths = true;
  for (const [slot, heads] of slotHits.entries()) {
    if (heads.length === 0) continue;
    const subSlot = slot % subdivision;
    if (subSlot !== 0) {
      allOnEighths = false;
      if (subdivision === 4) {
        if (subSlot !== 2) allOnSixteenths = false;
      } else if (subdivision === 6) {
        if (subSlot !== 3) allOnSixteenths = false;
      } else if (subdivision !== 2) {
        allOnSixteenths = false;
      }
    }
  }

  if (allOnEighths) {
    const pulseHits = new Map<number, readonly DrumNoteHead[]>();
    for (let p = 0; p < 3; p += 1) {
      const heads = slotHits.get(p * subdivision);
      if (heads && heads.length > 0) pulseHits.set(p, heads);
    }
    const mask = buildMask(pulseHits, 3);
    const pattern = SIX_EIGHT_3_SLOT_TABLE[mask] ?? SIX_EIGHT_3_SLOT_TABLE[0]!;
    return applyBeamGroupIds(instantiateEntries(pattern, pulseHits, 0, groupKey, null), groupKey);
  }

  const events: DrumRhythmEvent[] = [];
  for (let p = 0; p < 3; p += 1) {
    const pulseOffset = p * subdivision;
    if (allOnSixteenths && (subdivision === 2 || subdivision === 4 || subdivision === 6)) {
      const halfStep = subdivision / 2;
      const local2 = new Map<number, readonly DrumNoteHead[]>();
      const h0 = slotHits.get(pulseOffset);
      const h1 = slotHits.get(pulseOffset + halfStep);
      if (h0 && h0.length > 0) local2.set(0, h0);
      if (h1 && h1.length > 0) local2.set(1, h1);
      const mask = buildMask(local2, 2);
      const pattern = EIGHTH_2_SLOT_TABLE[mask] ?? EIGHTH_2_SLOT_TABLE[0]!;
      events.push(...instantiateEntries(pattern, local2, 0, groupKey, null));
      continue;
    }

    if (subdivision === 4) {
      const mask = buildMask(slotHits, 4, pulseOffset);
      const pattern = EIGHTH_4_SLOT_TABLE[mask] ?? EIGHTH_4_SLOT_TABLE[0]!;
      events.push(...instantiateEntries(pattern, slotHits, pulseOffset, groupKey, null));
      continue;
    }

    if (subdivision === 3) {
      const mask = buildMask(slotHits, 3, pulseOffset);
      const pattern = HALF_BEAT_TRIPLET_3_SLOT_TABLE[mask] ?? HALF_BEAT_TRIPLET_3_SLOT_TABLE[0]!;
      const hasTuplet = pattern.some((e) => e.tuplet !== undefined);
      events.push(
        ...instantiateEntries(
          pattern,
          slotHits,
          pulseOffset,
          groupKey,
          hasTuplet ? `${groupKey}-t${p}` : null,
        ),
      );
      continue;
    }

    // subdivision === 6 inside a single eighth pulse: fold into triplet half-beat slots cleanly.
    const folded = new Map<number, DrumNoteHead[]>();
    for (let s = 0; s < 6; s += 1) {
      const heads = slotHits.get(pulseOffset + s);
      if (!heads || heads.length === 0) continue;
      const target = Math.floor(s / 2);
      const existing = folded.get(target);
      if (existing) existing.push(...heads);
      else folded.set(target, [...heads]);
    }
    const mask = buildMask(folded, 3);
    const pattern = HALF_BEAT_TRIPLET_3_SLOT_TABLE[mask] ?? HALF_BEAT_TRIPLET_3_SLOT_TABLE[0]!;
    const hasTuplet = pattern.some((e) => e.tuplet !== undefined);
    events.push(
      ...instantiateEntries(pattern, folded, 0, groupKey, hasTuplet ? `${groupKey}-t${p}` : null),
    );
  }

  return applyBeamGroupIds(events, groupKey);
}

function isEmptyBeatSlot(slot: DrumBeatSlot): boolean {
  return slot.kind === 'spelled' && slot.events.length === 1 && slot.events[0]?.kind === 'rest';
}

/**
 * True when both voices in a transcribed bar contain only rest events (zero hits).
 * Renderers use this to collapse whole-bar rests onto a single middle-line voice
 * instead of stacking duplicate hands/feet rests.
 */
export function isWholeBarRest(bar: TranscribedDrumBar): boolean {
  if (bar.hitCount > 0) return false;
  const allRests = (slots: readonly DrumBeatSlot[]) =>
    slots.every((slot) => slot.kind === 'spelled' && slot.events.every((ev) => ev.kind === 'rest'));
  return allRests(bar.hands) && allRests(bar.feet);
}

/**
 * True when a transcribed bar has 10 or more spelled events in either voice
 * (e.g., dense 16th-note bars) so renderers can widen the row uniformly.
 */
export function isDenseNotationBar(bar: DrumBar): boolean {
  if (bar.kind !== 'transcribed') return false;
  const countEvents = (slots: readonly DrumBeatSlot[]) =>
    slots.reduce((sum, slot) => sum + (slot.kind === 'spelled' ? slot.events.length : 1), 0);
  return Math.max(countEvents(bar.hands), countEvents(bar.feet)) >= 10;
}

/**
 * Merges adjacent empty full-beat rests without crossing `unknown-beat` placeholders
 * or the mid-bar boundary in 4/4 (beats 2 -> 3).
 */
export function mergeEmptyBeatRests(
  slots: readonly DrumBeatSlot[],
  timeSignature: TimeSignature,
): DrumBeatSlot[] {
  if (slots.length === 0) {
    return [];
  }

  if (timeSignature.denominator === 8 && timeSignature.numerator === 6) {
    if (slots.length === 2 && isEmptyBeatSlot(slots[0]!) && isEmptyBeatSlot(slots[1]!)) {
      return [
        {
          kind: 'spelled',
          beatStart: 0,
          beatSpan: 6,
          ticks: 36,
          events: [{ kind: 'rest', duration: 'h', dots: 1, ticks: 36, tupletGroupId: null }],
        },
      ];
    }
    return [...slots];
  }

  const allEmpty = slots.every(isEmptyBeatSlot);
  if (allEmpty) {
    if (timeSignature.numerator === 4) {
      return [
        {
          kind: 'spelled',
          beatStart: 0,
          beatSpan: 4,
          ticks: 48,
          events: [{ kind: 'rest', duration: 'w', dots: 0, ticks: 48, tupletGroupId: null }],
        },
      ];
    }
    if (timeSignature.numerator === 3) {
      return [
        {
          kind: 'spelled',
          beatStart: 0,
          beatSpan: 3,
          ticks: 36,
          events: [{ kind: 'rest', duration: 'h', dots: 1, ticks: 36, tupletGroupId: null }],
        },
      ];
    }
    if (timeSignature.numerator === 5) {
      return [
        {
          kind: 'spelled',
          beatStart: 0,
          beatSpan: 3,
          ticks: 36,
          events: [{ kind: 'rest', duration: 'h', dots: 1, ticks: 36, tupletGroupId: null }],
        },
        {
          kind: 'spelled',
          beatStart: 3,
          beatSpan: 2,
          ticks: 24,
          events: [{ kind: 'rest', duration: 'h', dots: 0, ticks: 24, tupletGroupId: null }],
        },
      ];
    }
  }

  const merged: DrumBeatSlot[] = [];
  let i = 0;
  while (i < slots.length) {
    const current = slots[i]!;
    const next = slots[i + 1];
    const crosses44MidBar =
      timeSignature.numerator === 4 && current.beatStart === 1 && next?.beatStart === 2;

    if (
      next &&
      !crosses44MidBar &&
      isEmptyBeatSlot(current) &&
      isEmptyBeatSlot(next) &&
      current.ticks === TICKS_PER_QUARTER &&
      next.ticks === TICKS_PER_QUARTER
    ) {
      merged.push({
        kind: 'spelled',
        beatStart: current.beatStart,
        beatSpan: current.beatSpan + next.beatSpan,
        ticks: 24,
        events: [{ kind: 'rest', duration: 'h', dots: 0, ticks: 24, tupletGroupId: null }],
      });
      i += 2;
    } else {
      merged.push(current);
      i += 1;
    }
  }

  return merged;
}
