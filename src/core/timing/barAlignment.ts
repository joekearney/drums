import { DEFAULT_BEATS_PER_BAR, normalizeZero } from './quantizer';
import type { RawBeatHit } from './types';

/** Maximum distance (beats) from an integer beat to count as an on-beat hit for phase scoring. */
export const ON_BEAT_TOLERANCE_BEATS = 0.2;

export type BarAlignmentConfidence = 'high' | 'medium' | 'low';

export interface BarAlignmentResult {
  readonly beatOffset: number;
  readonly confidence: BarAlignmentConfidence;
  readonly reason: string;
  readonly grooveStartBeat: number | null;
}

const CRASH_ARTICULATION_PATTERN = /^(crash|splash|china)/i;
const CRASH_MIDI_NOTES = new Set([49, 52, 55, 57]);
const SNARE_MIDI_NOTES = new Set([37, 38, 40]);
const KICK_MIDI_NOTES = new Set([35, 36]);

function modBar(beat: number, beatsPerBar: number): number {
  return ((beat % beatsPerBar) + beatsPerBar) % beatsPerBar;
}

function isCrashHit(hit: RawBeatHit): boolean {
  if (hit.articulationId && CRASH_ARTICULATION_PATTERN.test(hit.articulationId)) {
    return true;
  }
  return CRASH_MIDI_NOTES.has(hit.midiNote);
}

function isSnareBackbeatHit(hit: RawBeatHit): boolean {
  const isSnare = hit.groupId === 'snare' || SNARE_MIDI_NOTES.has(hit.midiNote);
  return isSnare && hit.velocity7 >= 50;
}

function isKickHit(hit: RawBeatHit): boolean {
  const isKick = hit.groupId === 'kick' || KICK_MIDI_NOTES.has(hit.midiNote);
  return isKick && hit.velocity7 >= 35;
}

function findGrooveOnsetBeat(sortedHits: readonly RawBeatHit[], beatsPerBar: number): number {
  const minWindowHits = Math.min(4, sortedHits.length);

  // First pass: look for a confident musical onset followed by sustained activity.
  for (let i = 0; i < sortedHits.length; i += 1) {
    const candidate = sortedHits[i];
    if (!candidate) continue;
    const strongStart =
      candidate.velocity7 >= 35 ||
      isKickHit(candidate) ||
      isSnareBackbeatHit(candidate) ||
      isCrashHit(candidate);
    if (!strongStart) continue;

    const windowEnd = candidate.beatPosition + beatsPerBar;
    const distinctBeats = new Set<number>();
    let activeCount = 0;
    for (let j = i; j < sortedHits.length; j += 1) {
      const h = sortedHits[j];
      if (!h || h.beatPosition > windowEnd) break;
      if (h.velocity7 >= 30 || isKickHit(h) || isSnareBackbeatHit(h) || isCrashHit(h)) {
        activeCount += 1;
        distinctBeats.add(Math.round(h.beatPosition));
      }
    }
    if (activeCount >= minWindowHits && distinctBeats.size >= 2) {
      return normalizeZero(Math.round(candidate.beatPosition));
    }
  }

  // Fallback for very soft takes (e.g., brushes): first hit with 2+ distinct beats in the next bar.
  for (let i = 0; i < sortedHits.length; i += 1) {
    const candidate = sortedHits[i];
    if (!candidate) continue;
    const windowEnd = candidate.beatPosition + beatsPerBar;
    const distinctBeats = new Set<number>();
    for (let j = i; j < sortedHits.length; j += 1) {
      const h = sortedHits[j];
      if (!h || h.beatPosition > windowEnd) break;
      distinctBeats.add(Math.round(h.beatPosition));
    }
    if (distinctBeats.size >= 2) {
      return normalizeZero(Math.round(candidate.beatPosition));
    }
  }

  return normalizeZero(Math.round(sortedHits[0]?.beatPosition ?? 0));
}

export function applyBeatOffset(hits: readonly RawBeatHit[], beatOffset: number): RawBeatHit[] {
  if (!Number.isFinite(beatOffset) || beatOffset === 0) {
    return hits.slice();
  }
  return hits.map((hit) => ({
    ...hit,
    beatPosition: normalizeZero(hit.beatPosition - beatOffset),
  }));
}

/**
 * Infers an integer `beatOffset` (to subtract from `hit.beatPosition`) that aligns
 * Bar 1 Beat 1 with the musical groove start and downbeat phase using onset density,
 * snare backbeats, crash accents, kick placement, and final landing beat.
 *
 * Shifting by an integer number of beats never changes `errorMs`, `% of subdivision`,
 * histograms, summary stats, or dynamics.
 */
export function detectBarAlignment(
  hits: readonly RawBeatHit[],
  beatsPerBar = DEFAULT_BEATS_PER_BAR,
): BarAlignmentResult {
  if (hits.length < 4 || !Number.isFinite(beatsPerBar) || beatsPerBar < 1) {
    return {
      beatOffset: 0,
      confidence: 'low',
      reason: 'Too few hits to infer bar alignment.',
      grooveStartBeat: null,
    };
  }

  const bpb = Math.max(1, Math.round(beatsPerBar));
  const sorted = [...hits].sort((a, b) => a.beatPosition - b.beatPosition);
  const grooveStartBeat = findGrooveOnsetBeat(sorted, bpb);

  const lastHit = sorted[sorted.length - 1];
  const finalLandingBeat =
    lastHit &&
    Math.abs(lastHit.beatPosition - Math.round(lastHit.beatPosition)) <= ON_BEAT_TOLERANCE_BEATS
      ? Math.round(lastHit.beatPosition)
      : null;

  const onBeatHits = sorted.filter(
    (h) => Math.abs(h.beatPosition - Math.round(h.beatPosition)) <= ON_BEAT_TOLERANCE_BEATS,
  );

  const candidates: Array<{ r: number; score: number; roleScore: number }> = [];
  for (let r = 0; r < bpb; r += 1) {
    let roleScore = 0;

    for (const hit of onBeatHits) {
      const slot = modBar(Math.round(hit.beatPosition), bpb);
      const beatInBar = modBar(slot - r, bpb);

      if (isCrashHit(hit) && beatInBar === 0) {
        roleScore += 6.0;
      }

      if (bpb === 4) {
        if (isSnareBackbeatHit(hit)) {
          roleScore += beatInBar === 1 || beatInBar === 3 ? 3.0 : -2.5;
        }
        if (isKickHit(hit)) {
          if (beatInBar === 0) roleScore += 1.5;
          else if (beatInBar === 2) roleScore += 0.5;
        }
      } else if (bpb === 6) {
        if (isSnareBackbeatHit(hit) && beatInBar === 3) {
          roleScore += 2.0;
        }
        if (isKickHit(hit) && beatInBar === 0) {
          roleScore += 1.5;
        }
      } else if (isKickHit(hit) && beatInBar === 0) {
        roleScore += 1.5;
      }
    }

    let score = roleScore + (r === 0 ? 0.25 : 0);
    if (modBar(grooveStartBeat, bpb) === r) {
      score += 4.0;
    }
    if (finalLandingBeat !== null && modBar(finalLandingBeat, bpb) === r) {
      score += 2.0;
    }

    candidates.push({ r, score, roleScore });
  }

  candidates.sort((a, b) => b.score - a.score || a.r - b.r);
  const best = candidates[0] ?? { r: 0, score: 0, roleScore: 0 };
  const second = candidates[1] ?? { r: 0, score: 0, roleScore: 0 };
  const margin = best.score - second.score;
  const maxRoleScore = Math.max(...candidates.map((c) => c.roleScore));
  const minRoleScore = Math.min(...candidates.map((c) => c.roleScore));
  const hasRoleSignal = maxRoleScore - minRoleScore > 0;

  let confidence: BarAlignmentConfidence = 'low';
  if (hasRoleSignal) {
    if (margin >= 6.0 || (best.r === 0 && grooveStartBeat >= bpb && margin >= 3.0)) {
      confidence = 'high';
    } else if (margin >= 2.5) {
      confidence = 'medium';
    }
  }

  if (confidence === 'low') {
    const wholeBarTrim = grooveStartBeat >= bpb ? Math.floor(grooveStartBeat / bpb) * bpb : 0;
    return {
      beatOffset: normalizeZero(wholeBarTrim),
      confidence: 'low',
      reason:
        wholeBarTrim > 0
          ? `Phase uncertain; trimmed ${wholeBarTrim} leading beat(s) to bar boundary.`
          : 'Bar phase is ambiguous — keeping original alignment.',
      grooveStartBeat,
    };
  }

  const rem = modBar(grooveStartBeat - best.r, bpb);
  const beatOffset = normalizeZero(grooveStartBeat - rem);
  const reason =
    beatOffset === 0
      ? `Already aligned with Bar 1 Beat 1 (${confidence} confidence).`
      : `Aligned Bar 1 Beat 1 by ${beatOffset > 0 ? '-' : '+'}${Math.abs(beatOffset)} beat(s) (${confidence} confidence${rem > 0 ? ', preserving pickup fill' : ''}).`;

  return {
    beatOffset,
    confidence,
    reason,
    grooveStartBeat,
  };
}
