import type { QuantizedHit, RawBeatHit, SubdivisionGrid } from './types';

export const DEFAULT_OUTLIER_THRESHOLD_MS = 45;
export const DEFAULT_OUTLIER_PCT_THRESHOLD = 40;
export const DEFAULT_BEATS_PER_BAR = 4;
export const SUBDIVISION_GRIDS: readonly SubdivisionGrid[] = [1, 2, 3, 4, 6];

export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * Quantizes a single beat-relative hit to the nearest slot on the requested subdivision grid.
 * Uses `gridBeatPosition` when assigning `barIndex` so early Beat 1 hits (e.g. `-0.02`) stay in bar `0`.
 */
export function quantizeHit(
  hit: RawBeatHit,
  subdivision: SubdivisionGrid,
  beatsPerBar = DEFAULT_BEATS_PER_BAR,
  outlierThresholdMs = DEFAULT_OUTLIER_THRESHOLD_MS,
  outlierPctThreshold = DEFAULT_OUTLIER_PCT_THRESHOLD,
): QuantizedHit {
  const safeBpm = Number.isFinite(hit.bpmAtHit) && hit.bpmAtHit > 0 ? hit.bpmAtHit : 120;
  const safeBeatsPerBar =
    Number.isFinite(beatsPerBar) && beatsPerBar > 0 ? beatsPerBar : DEFAULT_BEATS_PER_BAR;

  const beatDurationMs = 60000 / safeBpm;
  const subdivisionDurationMs = beatDurationMs / subdivision;
  const gridIndex = normalizeZero(Math.round(hit.beatPosition * subdivision));
  const gridBeatPosition = normalizeZero(gridIndex / subdivision);
  const errorBeats = hit.beatPosition - gridBeatPosition;
  const errorMs = normalizeZero(errorBeats * beatDurationMs);
  const errorPctOfSubdivision = normalizeZero(errorBeats * subdivision * 100);
  const barIndex = Math.floor(gridBeatPosition / safeBeatsPerBar);
  const isOutlier =
    Math.abs(errorMs) > outlierThresholdMs ||
    Math.abs(errorPctOfSubdivision) >= outlierPctThreshold;

  return {
    hit,
    subdivision,
    gridIndex,
    gridBeatPosition,
    errorBeats,
    errorMs,
    errorPctOfSubdivision,
    subdivisionDurationMs,
    barIndex,
    isOutlier,
  };
}

export function quantizeHits(
  hits: readonly RawBeatHit[],
  subdivision: SubdivisionGrid,
  beatsPerBar = DEFAULT_BEATS_PER_BAR,
  outlierThresholdMs = DEFAULT_OUTLIER_THRESHOLD_MS,
  outlierPctThreshold = DEFAULT_OUTLIER_PCT_THRESHOLD,
): QuantizedHit[] {
  return hits.map((hit) =>
    quantizeHit(hit, subdivision, beatsPerBar, outlierThresholdMs, outlierPctThreshold),
  );
}
