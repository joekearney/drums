import type {
  BeatTimeMap,
  RawBeatHit,
  SubdivisionDetectionResult,
  SubdivisionGrid,
  SubdivisionMode,
} from './types';

/** Mild Straight prior: triplet `3` must beat Straight `4` by at least 15% RMS. */
export const TRIPLET_3_PRIOR_FACTOR = 0.85;
/** Slightly stronger Straight prior for denser sextuplet `6` grid. */
export const TRIPLET_6_PRIOR_FACTOR = 0.78;
/** Sextuplet `6` must beat triplet `3` by at least 20% RMS so plain triplets stay on `3`. */
export const SEXTUPLET_OVER_TRIPLET_FACTOR = 0.8;
/** Prevents uniform random / high-jitter straight hits (~28.9% pct RMS) from snapping to `6`. */
export const SEXTUPLET_MAX_PCT_RMS = 22;

function computeGridRms(
  hits: readonly RawBeatHit[],
  subdivision: SubdivisionGrid,
  timeMap?: BeatTimeMap,
): { rmsMs: number; rmsPct: number } {
  if (hits.length === 0) {
    return { rmsMs: 0, rmsPct: 0 };
  }
  let sumSqMs = 0;
  let sumSqPct = 0;
  for (const hit of hits) {
    const safeBpm = Number.isFinite(hit.bpmAtHit) && hit.bpmAtHit > 0 ? hit.bpmAtHit : 120;
    const gridIndex = Math.round(hit.beatPosition * subdivision);
    const gridBeat = gridIndex / subdivision;
    const errorBeats = hit.beatPosition - gridBeat;
    const beatDurationMs = timeMap ? timeMap.getBeatDurationMsAtBeat(gridBeat) : 60000 / safeBpm;
    const errorMs = timeMap
      ? timeMap.getTimeMsForBeat(hit.beatPosition) - timeMap.getTimeMsForBeat(gridBeat)
      : errorBeats * beatDurationMs;
    const subMs = beatDurationMs / subdivision;
    const errorPct = timeMap ? (subMs > 0 ? (errorMs / subMs) * 100 : 0) : errorBeats * subdivision * 100;
    sumSqMs += errorMs * errorMs;
    sumSqPct += errorPct * errorPct;
  }
  return {
    rmsMs: Math.sqrt(sumSqMs / hits.length),
    rmsPct: Math.sqrt(sumSqPct / hits.length),
  };
}

/**
 * Compares Straight (`4`/beat) against Triplet (`3`/beat) and Sextuplet (`6`/beat) using RMS error
 * with a mild Straight prior. Honors manual overrides (`1 | 2 | 3 | 4 | 6`).
 */
export function detectSubdivision(
  hits: readonly RawBeatHit[],
  mode: SubdivisionMode = 'auto',
  timeMap?: BeatTimeMap,
): SubdivisionDetectionResult {
  const rms4 = computeGridRms(hits, 4, timeMap);
  const rms3 = computeGridRms(hits, 3, timeMap);
  const rms6 = computeGridRms(hits, 6, timeMap);

  if (mode !== 'auto') {
    return {
      subdivision: mode,
      feel: mode === 3 || mode === 6 ? 'triplet' : 'straight',
      mode,
      isAuto: false,
      straightRmsMs: rms4.rmsMs,
      triplet3RmsMs: rms3.rmsMs,
      triplet6RmsMs: rms6.rmsMs,
    };
  }

  if (hits.length === 0) {
    return {
      subdivision: 4,
      feel: 'straight',
      mode,
      isAuto: true,
      straightRmsMs: 0,
      triplet3RmsMs: 0,
      triplet6RmsMs: 0,
    };
  }

  if (
    rms6.rmsMs < rms4.rmsMs * TRIPLET_6_PRIOR_FACTOR &&
    rms6.rmsMs < rms3.rmsMs * SEXTUPLET_OVER_TRIPLET_FACTOR &&
    rms6.rmsPct < SEXTUPLET_MAX_PCT_RMS
  ) {
    return {
      subdivision: 6,
      feel: 'triplet',
      mode,
      isAuto: true,
      straightRmsMs: rms4.rmsMs,
      triplet3RmsMs: rms3.rmsMs,
      triplet6RmsMs: rms6.rmsMs,
    };
  }

  if (rms3.rmsMs < rms4.rmsMs * TRIPLET_3_PRIOR_FACTOR) {
    return {
      subdivision: 3,
      feel: 'triplet',
      mode,
      isAuto: true,
      straightRmsMs: rms4.rmsMs,
      triplet3RmsMs: rms3.rmsMs,
      triplet6RmsMs: rms6.rmsMs,
    };
  }

  return {
    subdivision: 4,
    feel: 'straight',
    mode,
    isAuto: true,
    straightRmsMs: rms4.rmsMs,
    triplet3RmsMs: rms3.rmsMs,
    triplet6RmsMs: rms6.rmsMs,
  };
}
