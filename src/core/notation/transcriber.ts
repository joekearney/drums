import type { TimeSignature } from '../clock';
import {
  DEFAULT_OUTLIER_PCT_THRESHOLD,
  DEFAULT_OUTLIER_THRESHOLD_MS,
  type BarWrapFlag,
  type QuantizedHit,
  type SubdivisionGrid,
} from '../timing';
import {
  TICKS_PER_DOTTED_QUARTER,
  TICKS_PER_QUARTER,
  getBarTotalTicks,
  mergeEmptyBeatRests,
  spellQuarterBeat,
  spellSixEightGroup,
} from './speller';
import type {
  DrumBar,
  DrumBeatSlot,
  DrumNoteHead,
  TranscribeOptions,
  TranscribedDrumBar,
  UnknownBeatReason,
} from './types';
import { resolveHitVoice } from './voiceMap';

export const FLAM_MIN_GAP_MS = 10;
export const DEFAULT_FLAM_MAX_GAP_MS = 45;
export const FLAM_MAX_GAP_MS = DEFAULT_FLAM_MAX_GAP_MS;
export const DEFAULT_MIN_NOTATION_VELOCITY = 8;
export const DEFAULT_MAX_BAR_OUTLIER_RATIO = 0.4;
export const COHERENT_DRIFT_MIN_OFFSET_MS = 20;
const MAX_CONTIGUOUS_SPAN_BARS = 256;

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function countRelativeOutliers(
  hits: readonly QuantizedHit[],
  refMs: number,
  refPct: number,
  outlierThresholdMs: number,
  outlierPctThreshold: number,
): number {
  let count = 0;
  for (const h of hits) {
    if (
      Math.abs(h.errorMs - refMs) > outlierThresholdMs ||
      Math.abs(h.errorPctOfSubdivision - refPct) >= outlierPctThreshold
    ) {
      count += 1;
    }
  }
  return count;
}

interface ResolvedGroupHit {
  readonly qHit: QuantizedHit;
  readonly localSlot: number;
  readonly isFlam: boolean;
}

function padCollisionKey(qHit: QuantizedHit): string {
  return qHit.hit.articulationId ?? `note-${qHit.hit.midiNote}`;
}

function isHeavyWrapBar(flag: BarWrapFlag | undefined, outlierRatio: number): boolean {
  if (!flag) return false;
  return (
    flag.transitionCount >= 2 ||
    flag.edgeHitCount >= 4 ||
    (flag.transitionCount >= 1 && outlierRatio > 0.25)
  );
}

function resolveGroupCollisions(
  groupHits: readonly QuantizedHit[],
  barStartGridIndex: number,
  groupStartBeat: number,
  subdivision: number,
  driftTolerant: boolean,
  barMedianMs: number,
  barMedianPct: number,
  outlierThresholdMs: number,
  outlierPctThreshold: number,
  flamMaxGapMs: number,
):
  | { readonly ok: true; readonly hits: readonly ResolvedGroupHit[] }
  | { readonly ok: false; readonly reason: UnknownBeatReason } {
  const groupOutliers = groupHits.filter((h) => h.isOutlier).length;
  if (groupHits.length >= 4) {
    let effectiveOutliers = groupOutliers;
    if (driftTolerant) {
      const beatMedianMs = medianOf(groupHits.map((h) => h.errorMs));
      const beatMedianPct = medianOf(groupHits.map((h) => h.errorPctOfSubdivision));
      if (
        Math.abs(beatMedianMs) >= COHERENT_DRIFT_MIN_OFFSET_MS ||
        Math.abs(barMedianMs) >= COHERENT_DRIFT_MIN_OFFSET_MS
      ) {
        const refMs =
          Math.abs(beatMedianMs) >= COHERENT_DRIFT_MIN_OFFSET_MS ? beatMedianMs : barMedianMs;
        const refPct =
          Math.abs(beatMedianMs) >= COHERENT_DRIFT_MIN_OFFSET_MS ? beatMedianPct : barMedianPct;
        const relOutliers = countRelativeOutliers(
          groupHits,
          refMs,
          refPct,
          outlierThresholdMs,
          outlierPctThreshold,
        );
        effectiveOutliers = Math.min(groupOutliers, relOutliers);
      }
    }
    if (effectiveOutliers / groupHits.length > 0.5) {
      return { ok: false, reason: 'scatter' };
    }
  }

  const groupStartGridIndex = barStartGridIndex + groupStartBeat * subdivision;
  const buckets = new Map<string, { localSlot: number; hits: QuantizedHit[] }>();

  for (const qHit of groupHits) {
    const localSlot = Math.max(0, qHit.gridIndex - groupStartGridIndex);
    const key = `${padCollisionKey(qHit)}:${localSlot}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.hits.push(qHit);
    } else {
      buckets.set(key, { localSlot, hits: [qHit] });
    }
  }

  const resolved: ResolvedGroupHit[] = [];
  for (const bucket of buckets.values()) {
    const count = bucket.hits.length;
    if (count >= 3) {
      return { ok: false, reason: 'collision' };
    }
    if (count === 2) {
      const sorted = [...bucket.hits].sort((a, b) => a.hit.timestampMs - b.hit.timestampMs);
      const first = sorted[0];
      const second = sorted[1];
      if (!first || !second) continue;
      const gapMs = second.hit.timestampMs - first.hit.timestampMs;
      if (gapMs > flamMaxGapMs) {
        return { ok: false, reason: 'scatter' };
      }
      const primary = second.hit.velocity7 > first.hit.velocity7 ? second : first;
      resolved.push({
        qHit: primary,
        localSlot: bucket.localSlot,
        isFlam: gapMs >= FLAM_MIN_GAP_MS,
      });
    } else if (bucket.hits[0]) {
      resolved.push({
        qHit: bucket.hits[0],
        localSlot: bucket.localSlot,
        isFlam: false,
      });
    }
  }

  return { ok: true, hits: resolved };
}

export function createEmptyTranscribedBar(
  barIndex: number,
  timeSignature: TimeSignature,
  subdivision: SubdivisionGrid,
): TranscribedDrumBar {
  const isSixEight = timeSignature.denominator === 8 && timeSignature.numerator === 6;
  const groupSpan = isSixEight ? 3 : 1;
  const groupTicks = isSixEight ? TICKS_PER_DOTTED_QUARTER : TICKS_PER_QUARTER;
  const groupCount = isSixEight ? 2 : timeSignature.numerator;
  const totalTicks = getBarTotalTicks(timeSignature);

  const emptySlots: DrumBeatSlot[] = [];
  for (let g = 0; g < groupCount; g += 1) {
    const groupStartBeat = g * groupSpan;
    emptySlots.push({
      kind: 'spelled',
      beatStart: groupStartBeat,
      beatSpan: groupSpan,
      ticks: groupTicks,
      events: isSixEight
        ? spellSixEightGroup(new Map(), subdivision, `b${barIndex}-e-${g}`)
        : spellQuarterBeat(new Map(), subdivision, `b${barIndex}-e-${g}`),
    });
  }

  const merged = mergeEmptyBeatRests(emptySlots, timeSignature);
  return {
    kind: 'transcribed',
    barIndex,
    timeSignature,
    subdivision,
    totalTicks,
    hands: merged,
    feet: merged,
    hitCount: 0,
    outlierRatio: 0,
    isWrapFlagged: false,
  };
}

export function transcribeSingleBar(
  barIndex: number,
  barHits: readonly QuantizedHit[],
  options: TranscribeOptions,
): DrumBar {
  const { subdivision, wrapReport } = options;
  const timeSignature = options.getTimeSignatureForBar
    ? options.getTimeSignatureForBar(barIndex)
    : options.timeSignature;
  const minVelocity =
    options.minVelocity !== undefined && Number.isFinite(options.minVelocity)
      ? Math.max(0, options.minVelocity)
      : DEFAULT_MIN_NOTATION_VELOCITY;
  const flamMaxGapMs =
    options.flamMaxGapMs !== undefined && Number.isFinite(options.flamMaxGapMs)
      ? Math.max(0, options.flamMaxGapMs)
      : DEFAULT_FLAM_MAX_GAP_MS;

  const filteredHits =
    minVelocity > 0 ? barHits.filter((h) => h.hit.velocity7 >= minVelocity) : barHits;
  if (filteredHits.length === 0) {
    return createEmptyTranscribedBar(barIndex, timeSignature, subdivision);
  }

  const maxBarOutlierRatio = options.maxBarOutlierRatio ?? DEFAULT_MAX_BAR_OUTLIER_RATIO;
  const driftTolerant = options.driftTolerant ?? true;
  const outlierThresholdMs = options.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS;
  const outlierPctThreshold = options.outlierPctThreshold ?? DEFAULT_OUTLIER_PCT_THRESHOLD;
  const beatsPerBar = timeSignature.numerator;
  const isSixEight = timeSignature.denominator === 8 && timeSignature.numerator === 6;
  const totalTicks = getBarTotalTicks(timeSignature);
  const groupSpan = isSixEight ? 3 : 1;
  const groupTicks = isSixEight ? TICKS_PER_DOTTED_QUARTER : TICKS_PER_QUARTER;
  const groupCount = isSixEight ? 2 : beatsPerBar;

  const hitCount = filteredHits.length;
  const outlierCount = filteredHits.reduce((acc, h) => acc + (h.isOutlier ? 1 : 0), 0);
  const outlierRatio = hitCount > 0 ? outlierCount / hitCount : 0;
  const barMedianMs = medianOf(filteredHits.map((h) => h.errorMs));
  const barMedianPct = medianOf(filteredHits.map((h) => h.errorPctOfSubdivision));
  const wrapFlag = wrapReport?.flaggedBars.find((f) => f.barIndex === barIndex);

  if (isHeavyWrapBar(wrapFlag, outlierRatio)) {
    return {
      kind: 'unknown-bar',
      barIndex,
      timeSignature,
      hitCount,
      outlierRatio,
      reason: 'wrap-around',
    };
  }

  let effectiveBarOutlierRatio = outlierRatio;
  if (driftTolerant && Math.abs(barMedianMs) >= COHERENT_DRIFT_MIN_OFFSET_MS) {
    const relativeOutlierCount = countRelativeOutliers(
      filteredHits,
      barMedianMs,
      barMedianPct,
      outlierThresholdMs,
      outlierPctThreshold,
    );
    const relativeOutlierRatio = hitCount > 0 ? relativeOutlierCount / hitCount : 0;
    effectiveBarOutlierRatio = Math.min(outlierRatio, relativeOutlierRatio);
  }

  if (hitCount >= 3 && effectiveBarOutlierRatio > maxBarOutlierRatio) {
    return {
      kind: 'unknown-bar',
      barIndex,
      timeSignature,
      hitCount,
      outlierRatio,
      reason: 'high-outliers',
    };
  }

  const barStartBeat = options.getBarStartBeat
    ? options.getBarStartBeat(barIndex)
    : barIndex * beatsPerBar;
  const barStartGridIndex = Math.round(barStartBeat * subdivision);
  const handsSlots: DrumBeatSlot[] = [];
  const feetSlots: DrumBeatSlot[] = [];
  let unknownBeatCount = 0;

  for (let g = 0; g < groupCount; g += 1) {
    const groupStartBeat = g * groupSpan;
    const groupStartGrid = barStartGridIndex + groupStartBeat * subdivision;
    const groupEndGrid = groupStartGrid + groupSpan * subdivision;

    const groupHits = filteredHits.filter(
      (h) => h.gridIndex >= groupStartGrid && h.gridIndex < groupEndGrid,
    );

    const resolved = resolveGroupCollisions(
      groupHits,
      barStartGridIndex,
      groupStartBeat,
      subdivision,
      driftTolerant,
      barMedianMs,
      barMedianPct,
      outlierThresholdMs,
      outlierPctThreshold,
      flamMaxGapMs,
    );
    if (!resolved.ok) {
      unknownBeatCount += 1;
      handsSlots.push({
        kind: 'unknown-beat',
        beatStart: groupStartBeat,
        beatSpan: groupSpan,
        ticks: groupTicks,
        hitCount: groupHits.length,
        reason: resolved.reason,
      });
      feetSlots.push({
        kind: 'unknown-beat',
        beatStart: groupStartBeat,
        beatSpan: groupSpan,
        ticks: groupTicks,
        hitCount: groupHits.length,
        reason: resolved.reason,
      });
      continue;
    }

    const handsMap = new Map<number, DrumNoteHead[]>();
    const feetMap = new Map<number, DrumNoteHead[]>();

    let hitCounter = 0;
    for (const item of resolved.hits) {
      const noteId = `b${barIndex}-g${g}-h${hitCounter}`;
      hitCounter += 1;
      const { spec, noteHead } = resolveHitVoice(
        item.qHit,
        noteId,
        item.isFlam,
        options.onTimeHalfWidthMs,
      );
      const targetMap = spec.stemVoice === 'feet' ? feetMap : handsMap;
      const existing = targetMap.get(item.localSlot);
      if (existing) existing.push(noteHead);
      else targetMap.set(item.localSlot, [noteHead]);
    }

    const handsKey = `b${barIndex}-h-${g}`;
    const feetKey = `b${barIndex}-f-${g}`;

    handsSlots.push({
      kind: 'spelled',
      beatStart: groupStartBeat,
      beatSpan: groupSpan,
      ticks: groupTicks,
      events: isSixEight
        ? spellSixEightGroup(handsMap, subdivision, handsKey)
        : spellQuarterBeat(handsMap, subdivision, handsKey),
    });

    feetSlots.push({
      kind: 'spelled',
      beatStart: groupStartBeat,
      beatSpan: groupSpan,
      ticks: groupTicks,
      events: isSixEight
        ? spellSixEightGroup(feetMap, subdivision, feetKey)
        : spellQuarterBeat(feetMap, subdivision, feetKey),
    });
  }

  if (unknownBeatCount === groupCount) {
    return {
      kind: 'unknown-bar',
      barIndex,
      timeSignature,
      hitCount,
      outlierRatio,
      reason: 'unresolvable',
    };
  }

  return {
    kind: 'transcribed',
    barIndex,
    timeSignature,
    subdivision,
    totalTicks,
    hands: mergeEmptyBeatRests(handsSlots, timeSignature),
    feet: mergeEmptyBeatRests(feetSlots, timeSignature),
    hitCount,
    outlierRatio,
    isWrapFlagged: wrapFlag !== undefined,
  };
}

export function transcribeTakeToBars(
  hits: readonly QuantizedHit[],
  options: TranscribeOptions,
): DrumBar[] {
  if (hits.length === 0) {
    return [];
  }

  const hitsByBar = new Map<number, QuantizedHit[]>();
  let minBar = Infinity;
  let maxBar = -Infinity;
  for (const qHit of hits) {
    if (qHit.barIndex < 0) continue;
    if (qHit.barIndex < minBar) minBar = qHit.barIndex;
    if (qHit.barIndex > maxBar) maxBar = qHit.barIndex;
    const existing = hitsByBar.get(qHit.barIndex);
    if (existing) existing.push(qHit);
    else hitsByBar.set(qHit.barIndex, [qHit]);
  }

  if (!Number.isFinite(minBar) || !Number.isFinite(maxBar)) {
    return [];
  }

  const barIndices: number[] = [];
  if (maxBar - minBar <= MAX_CONTIGUOUS_SPAN_BARS) {
    for (let b = minBar; b <= maxBar; b += 1) {
      barIndices.push(b);
    }
  } else {
    barIndices.push(...Array.from(hitsByBar.keys()).sort((a, b) => a - b));
  }

  return barIndices.map((barIndex) =>
    transcribeSingleBar(barIndex, hitsByBar.get(barIndex) ?? [], options),
  );
}
