import type { BeatMeterMap, BeatTimeMap, QuantizedHit, RawBeatHit, SubdivisionGrid } from './types';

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
 * When `timeMap` / `meterMap` are supplied, computes timing errors against exact variable-tempo
 * beat intervals and variable-meter bar boundaries.
 */
export function quantizeHit(
  hit: RawBeatHit,
  subdivision: SubdivisionGrid,
  beatsPerBar = DEFAULT_BEATS_PER_BAR,
  outlierThresholdMs = DEFAULT_OUTLIER_THRESHOLD_MS,
  outlierPctThreshold = DEFAULT_OUTLIER_PCT_THRESHOLD,
  timeMap?: BeatTimeMap,
  meterMap?: BeatMeterMap,
): QuantizedHit {
  const safeBpm = Number.isFinite(hit.bpmAtHit) && hit.bpmAtHit > 0 ? hit.bpmAtHit : 120;
  const safeBeatsPerBar =
    Number.isFinite(beatsPerBar) && beatsPerBar > 0 ? beatsPerBar : DEFAULT_BEATS_PER_BAR;

  const gridIndex = normalizeZero(Math.round(hit.beatPosition * subdivision));
  const gridBeatPosition = normalizeZero(gridIndex / subdivision);
  const errorBeats = hit.beatPosition - gridBeatPosition;
  const beatDurationMs = timeMap ? timeMap.getBeatDurationMsAtBeat(gridBeatPosition) : 60000 / safeBpm;
  const subdivisionDurationMs = beatDurationMs / subdivision;
  const errorMs = normalizeZero(
    timeMap
      ? timeMap.getTimeMsForBeat(hit.beatPosition) - timeMap.getTimeMsForBeat(gridBeatPosition)
      : errorBeats * beatDurationMs,
  );
  const errorPctOfSubdivision = normalizeZero(
    timeMap
      ? subdivisionDurationMs > 0
        ? (errorMs / subdivisionDurationMs) * 100
        : 0
      : errorBeats * subdivision * 100,
  );
  const barIndex = meterMap
    ? meterMap.getBarIndexForBeat(gridBeatPosition)
    : Math.floor(gridBeatPosition / safeBeatsPerBar);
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
  timeMap?: BeatTimeMap,
  meterMap?: BeatMeterMap,
): QuantizedHit[] {
  return hits.map((hit) =>
    quantizeHit(
      hit,
      subdivision,
      beatsPerBar,
      outlierThresholdMs,
      outlierPctThreshold,
      timeMap,
      meterMap,
    ),
  );
}
