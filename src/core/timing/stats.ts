import { unwrapQuantizedHits } from './phaseUnwrap';
import {
  DEFAULT_BEATS_PER_BAR,
  DEFAULT_OUTLIER_PCT_THRESHOLD,
  DEFAULT_OUTLIER_THRESHOLD_MS,
  normalizeZero,
  quantizeHits,
} from './quantizer';
import { detectSubdivision } from './subdivisionDetector';
import type {
  DriftPoint,
  HistogramBin,
  HistogramData,
  MusicalBoundary,
  NoteTerminology,
  QuantizeOptions,
  QuantizedHit,
  RawBeatHit,
  SubdivisionDetectionResult,
  SubdivisionGrid,
  TimingAnalysis,
  TimingStats,
  TimingZone,
} from './types';

export const DEFAULT_HISTOGRAM_RANGE_MS = 50;
export const DEFAULT_HISTOGRAM_BIN_WIDTH_MS = 4;
export const DEFAULT_HISTOGRAM_RANGE_PCT = 50;
export const DEFAULT_HISTOGRAM_BIN_WIDTH_PCT = 4;
export const ON_TIME_ZONE_MS = 10;
export const ON_TIME_ZONE_PCT = 10;

/**
 * Linear interpolation quantile (R-7 definition) over a pre-sorted ascending array.
 */
function quantile(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0] ?? 0;

  const pos = (n - 1) * Math.max(0, Math.min(1, p));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  if (lo === hi) return loVal;
  return loVal + (hiVal - loVal) * (pos - lo);
}

function computeBasicSummary(values: readonly number[]): {
  mean: number;
  stdDev: number;
  median: number;
  q1: number;
  q3: number;
  iqr: number;
} {
  const n = values.length;
  if (n === 0) {
    return { mean: 0, stdDev: 0, median: 0, q1: 0, q3: 0, iqr: 0 };
  }

  let sum = 0;
  for (const v of values) {
    sum += v;
  }
  const mean = sum / n;

  let varianceSum = 0;
  for (const v of values) {
    const d = v - mean;
    varianceSum += d * d;
  }
  const stdDev = Math.sqrt(varianceSum / n);

  const sorted = [...values].sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);

  return {
    mean: normalizeZero(mean),
    stdDev: normalizeZero(stdDev),
    median: normalizeZero(median),
    q1: normalizeZero(q1),
    q3: normalizeZero(q3),
    iqr: normalizeZero(q3 - q1),
  };
}

export function classifyTimingZone(value: number, onTimeHalfWidth = ON_TIME_ZONE_MS): TimingZone {
  if (Math.abs(value) <= onTimeHalfWidth) {
    return 'on-time';
  }
  return value < 0 ? 'early' : 'late';
}

export function computePctWithinMs(hits: readonly QuantizedHit[], thresholdMs: number): number {
  const count = hits.length;
  if (count === 0) return 0;
  let within = 0;
  for (const h of hits) {
    if (Math.abs(h.errorMs) <= thresholdMs) {
      within += 1;
    }
  }
  return (within / count) * 100;
}

export function computeTimingStats(hits: readonly QuantizedHit[]): TimingStats {
  const count = hits.length;
  if (count === 0) {
    return {
      count: 0,
      meanMs: 0,
      stdDevMs: 0,
      medianMs: 0,
      q1Ms: 0,
      q3Ms: 0,
      iqrMs: 0,
      pctWithin10ms: 0,
      pctWithin20ms: 0,
      outlierCount: 0,
      meanPctOfSubdivision: 0,
      stdDevPctOfSubdivision: 0,
      medianPctOfSubdivision: 0,
      iqrPctOfSubdivision: 0,
    };
  }

  const msValues = hits.map((h) => h.errorMs);
  const pctValues = hits.map((h) => h.errorPctOfSubdivision);
  const msSummary = computeBasicSummary(msValues);
  const pctSummary = computeBasicSummary(pctValues);

  let within10 = 0;
  let within20 = 0;
  let outlierCount = 0;
  for (const h of hits) {
    const absMs = Math.abs(h.errorMs);
    if (absMs <= 10) within10 += 1;
    if (absMs <= 20) within20 += 1;
    if (h.isOutlier) outlierCount += 1;
  }

  return {
    count,
    meanMs: msSummary.mean,
    stdDevMs: msSummary.stdDev,
    medianMs: msSummary.median,
    q1Ms: msSummary.q1,
    q3Ms: msSummary.q3,
    iqrMs: msSummary.iqr,
    pctWithin10ms: (within10 / count) * 100,
    pctWithin20ms: (within20 / count) * 100,
    outlierCount,
    meanPctOfSubdivision: pctSummary.mean,
    stdDevPctOfSubdivision: pctSummary.stdDev,
    medianPctOfSubdivision: pctSummary.median,
    iqrPctOfSubdivision: pctSummary.iqr,
  };
}

export interface BuildHistogramOptions {
  readonly unit?: 'ms' | 'pct';
  readonly range?: number;
  readonly binWidth?: number;
  readonly onTimeHalfWidth?: number;
  readonly onTimeCenter?: number;
}

export function buildTimingHistogram(
  hits: readonly QuantizedHit[],
  options?: BuildHistogramOptions,
): HistogramData {
  const unit = options?.unit ?? 'ms';
  const defaultRange = unit === 'pct' ? DEFAULT_HISTOGRAM_RANGE_PCT : DEFAULT_HISTOGRAM_RANGE_MS;
  const defaultBinWidth =
    unit === 'pct' ? DEFAULT_HISTOGRAM_BIN_WIDTH_PCT : DEFAULT_HISTOGRAM_BIN_WIDTH_MS;
  const onTimeHalfWidth =
    options?.onTimeHalfWidth ?? (unit === 'pct' ? ON_TIME_ZONE_PCT : ON_TIME_ZONE_MS);
  const onTimeCenter =
    options?.onTimeCenter !== undefined && Number.isFinite(options.onTimeCenter)
      ? options.onTimeCenter
      : 0;

  const requestedRange =
    options?.range !== undefined && Number.isFinite(options.range) && options.range > 0
      ? options.range
      : defaultRange;
  const binWidth =
    options?.binWidth !== undefined && Number.isFinite(options.binWidth) && options.binWidth > 0
      ? options.binWidth
      : defaultBinWidth;

  const halfSteps = Math.max(1, Math.round((requestedRange - binWidth / 2) / binWidth));
  const actualRange = (halfSteps + 0.5) * binWidth;
  const binCount = halfSteps * 2 + 1;

  const counts = new Array<number>(binCount).fill(0);
  let underflowCount = 0;
  let overflowCount = 0;

  const values = hits.map((h) => (unit === 'pct' ? h.errorPctOfSubdivision : h.errorMs));
  const edgeEpsilon = 1e-9;
  for (const value of values) {
    if (value < -actualRange - edgeEpsilon) {
      underflowCount += 1;
      continue;
    }
    if (value > actualRange + edgeEpsilon) {
      overflowCount += 1;
      continue;
    }
    if (value >= actualRange - edgeEpsilon) {
      counts[binCount - 1] = (counts[binCount - 1] ?? 0) + 1;
      continue;
    }
    const idx = Math.floor((value + actualRange) / binWidth);
    const clampedIdx = Math.max(0, Math.min(binCount - 1, idx));
    counts[clampedIdx] = (counts[clampedIdx] ?? 0) + 1;
  }

  const totalCount = hits.length;
  let maxBinCount = 0;
  const bins: HistogramBin[] = [];

  for (let i = 0; i < binCount; i += 1) {
    const min = normalizeZero(-actualRange + i * binWidth);
    const max = normalizeZero(min + binWidth);
    const center = normalizeZero((min + max) / 2);
    const count = counts[i] ?? 0;
    if (count > maxBinCount) {
      maxBinCount = count;
    }
    const delta = center - onTimeCenter;
    const zone: TimingZone =
      Math.abs(delta) < onTimeHalfWidth ? 'on-time' : delta < 0 ? 'early' : 'late';

    bins.push({
      min,
      max,
      center,
      count,
      fraction: totalCount > 0 ? count / totalCount : 0,
      zone,
    });
  }

  const summary = computeBasicSummary(values);

  return {
    unit,
    range: actualRange,
    binWidth,
    bins,
    maxBinCount,
    totalCount,
    underflowCount,
    overflowCount,
    mean: summary.mean,
    stdDev: summary.stdDev,
    median: summary.median,
    q1: summary.q1,
    q3: summary.q3,
  };
}

export function computeDriftByBar(hits: readonly QuantizedHit[]): DriftPoint[] {
  if (hits.length === 0) {
    return [];
  }

  const byBar = new Map<number, QuantizedHit[]>();
  for (const hit of hits) {
    const existing = byBar.get(hit.barIndex);
    if (existing) {
      existing.push(hit);
    } else {
      byBar.set(hit.barIndex, [hit]);
    }
  }

  return Array.from(byBar.entries())
    .sort(([a], [b]) => a - b)
    .map(([barIndex, barHits]) => {
      const msValues = barHits.map((h) => h.errorMs);
      const pctValues = barHits.map((h) => h.errorPctOfSubdivision);
      const msSummary = computeBasicSummary(msValues);
      const pctSummary = computeBasicSummary(pctValues);
      let outlierCount = 0;
      for (const h of barHits) {
        if (h.isOutlier) outlierCount += 1;
      }
      return {
        barIndex,
        meanMs: msSummary.mean,
        stdDevMs: msSummary.stdDev,
        medianMs: msSummary.median,
        q1Ms: msSummary.q1,
        q3Ms: msSummary.q3,
        meanPct: pctSummary.mean,
        stdDevPct: pctSummary.stdDev,
        medianPct: pctSummary.median,
        q1Pct: pctSummary.q1,
        q3Pct: pctSummary.q3,
        outlierCount,
        count: barHits.length,
      };
    });
}

export function getSubdivisionLabel(
  subdivision: SubdivisionGrid,
  terminology: NoteTerminology = 'uk',
): string {
  if (terminology === 'us') {
    switch (subdivision) {
      case 1:
        return 'Quarter';
      case 2:
        return '8th';
      case 3:
        return 'Triplet';
      case 4:
        return '16th';
      case 6:
        return '6-tuplet';
    }
  }
  switch (subdivision) {
    case 1:
      return 'Crotchet';
    case 2:
      return 'Quaver';
    case 3:
      return 'Triplet';
    case 4:
      return 'Semiquaver';
    case 6:
      return 'Sextuplet';
  }
}

export function computeNiceAxisTicks(range: number): number[] {
  const safeRange = Number.isFinite(range) && range > 0 ? range : 50;
  const step =
    safeRange <= 35
      ? 10
      : safeRange <= 45
        ? 20
        : safeRange <= 55
          ? 25
          : safeRange <= 75
            ? 20
            : safeRange <= 115
              ? 25
              : 50;
  const maxK = Math.max(1, Math.floor(safeRange / step));
  const ticks: number[] = [];
  for (let k = -maxK; k <= maxK; k += 1) {
    ticks.push(normalizeZero(k * step));
  }
  return ticks;
}

const RANGE_RUNGS: readonly number[] = [40, 50, 60, 70, 80, 100, 120, 160];

/**
 * Trims hits to a rolling window anchored on the latest hit's timestamp.
 * Because the anchor is hit-driven rather than wall-clock-driven, trimming automatically
 * pauses when the player stops so recent data never vanishes.
 */
export function trimHitsToRecentWindow(
  hits: readonly RawBeatHit[],
  windowSec: number,
): readonly RawBeatHit[] {
  if (!Number.isFinite(windowSec) || windowSec <= 0 || hits.length === 0) {
    return hits;
  }
  let latestTs = -Infinity;
  for (const hit of hits) {
    if (hit.timestampMs > latestTs) {
      latestTs = hit.timestampMs;
    }
  }
  const cutoffTs = latestTs - windowSec * 1000;
  return hits.filter((h) => h.timestampMs >= cutoffTs);
}

/**
 * Computes a sensible tempo-relative starting chart range that includes the ±1/32 boundary
 * (capped at ±80 ms on startup so slow tempos never open at ±100+ ms) and grows cleanly
 * when wider hits arrive, up to ±160 ms or the active subdivision snap boundary.
 */
export function computeChartRangeMs(
  bpm: number,
  subdivision: SubdivisionGrid,
  absErrorsMs?: readonly number[],
): { readonly rangeMs: number; readonly binWidthMs: number } {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const beatMs = 60000 / safeBpm;
  const demisemiMs = beatMs / 8;
  const snapBoundaryMs = beatMs / (2 * subdivision);
  const tempoBase = Math.min(80, Math.max(40, demisemiMs * 1.08));
  const baseTarget = Math.min(Math.max(40, snapBoundaryMs * 1.08), tempoBase);

  let needed = baseTarget;
  if (absErrorsMs && absErrorsMs.length > 0) {
    const sorted = [...absErrorsMs].sort((a, b) => a - b);
    const observed =
      sorted.length >= 5 ? quantile(sorted, 0.95) * 1.2 : (sorted[sorted.length - 1] ?? 0) * 1.15;
    needed = Math.max(baseTarget, Math.min(160, observed));
  }

  let rangeMs = 160;
  for (const rung of RANGE_RUNGS) {
    if (rung >= needed) {
      rangeMs = rung;
      break;
    }
  }
  const binWidthMs = rangeMs <= 80 ? 4 : rangeMs <= 120 ? 6 : 8;
  return { rangeMs, binWidthMs };
}

export function computeMusicalBoundaries(
  bpm: number,
  subdivision: SubdivisionGrid,
  rangeMs: number,
  terminology: NoteTerminology = 'uk',
): MusicalBoundary[] {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const beatMs = 60000 / safeBpm;
  const snapBoundaryMs = beatMs / (2 * subdivision);

  const candidates =
    subdivision === 3 || subdivision === 6
      ? terminology === 'us'
        ? [
            { ms: beatMs / 3, shortLabel: '1/12', label: '8th Triplet (1/12)' },
            { ms: beatMs / 6, shortLabel: '1/24', label: '16th Triplet (1/24)' },
            { ms: beatMs / 12, shortLabel: '1/48', label: '½ 16th Triplet (1/48)' },
          ]
        : [
            { ms: beatMs / 3, shortLabel: '1/12', label: 'Quaver Triplet (1/12)' },
            { ms: beatMs / 6, shortLabel: '1/24', label: 'Sextuplet (1/24)' },
            { ms: beatMs / 12, shortLabel: '1/48', label: '½ Sextuplet (1/48)' },
          ]
      : terminology === 'us'
        ? [
            { ms: beatMs, shortLabel: '1/4', label: 'Quarter (1/4)' },
            { ms: beatMs / 2, shortLabel: '1/8', label: '8th (1/8)' },
            { ms: beatMs / 4, shortLabel: '1/16', label: '16th (1/16)' },
            { ms: beatMs / 8, shortLabel: '1/32', label: '32nd (1/32)' },
          ]
        : [
            { ms: beatMs, shortLabel: '1/4', label: 'Crotchet (1/4)' },
            { ms: beatMs / 2, shortLabel: '1/8', label: 'Quaver (1/8)' },
            { ms: beatMs / 4, shortLabel: '1/16', label: 'Semiquaver (1/16)' },
            { ms: beatMs / 8, shortLabel: '1/32', label: '1/32' },
          ];

  const boundaries: MusicalBoundary[] = [];
  for (const c of candidates) {
    if (c.ms < 12 || c.ms > rangeMs || c.ms > snapBoundaryMs + 0.5) {
      continue;
    }
    const isSnapBoundary = Math.abs(c.ms - snapBoundaryMs) < 0.5;
    boundaries.push(
      {
        offsetMs: normalizeZero(-c.ms),
        shortLabel: `-${c.shortLabel}`,
        label: c.label,
        isSnapBoundary,
      },
      {
        offsetMs: normalizeZero(c.ms),
        shortLabel: `+${c.shortLabel}`,
        label: c.label,
        isSnapBoundary,
      },
    );
  }

  return boundaries.sort((a, b) => a.offsetMs - b.offsetMs);
}

export function buildTimingAnalysisFromQuantized(
  quantized: readonly QuantizedHit[],
  detection: SubdivisionDetectionResult,
  options?: Pick<
    QuantizeOptions,
    'histogramRangeMs' | 'histogramBinWidthMs' | 'onTimeHalfWidthMs' | 'onTimeHalfWidthPct'
  > & { readonly centerOnTimeBandOnMedian?: boolean },
): TimingAnalysis {
  const stats = computeTimingStats(quantized);
  const centerOnMedian = Boolean(options?.centerOnTimeBandOnMedian && quantized.length >= 4);
  const histogramMs = buildTimingHistogram(quantized, {
    unit: 'ms',
    range: options?.histogramRangeMs,
    binWidth: options?.histogramBinWidthMs,
    onTimeHalfWidth: options?.onTimeHalfWidthMs,
    onTimeCenter: centerOnMedian ? stats.medianMs : 0,
  });

  let maxAbsPct = 0;
  for (const h of quantized) {
    maxAbsPct = Math.max(maxAbsPct, Math.abs(h.errorPctOfSubdivision));
  }
  const pctRange =
    maxAbsPct > DEFAULT_HISTOGRAM_RANGE_PCT
      ? Math.min(90, Math.ceil((maxAbsPct + 2) / 10) * 10)
      : DEFAULT_HISTOGRAM_RANGE_PCT;
  const histogramPct = buildTimingHistogram(quantized, {
    unit: 'pct',
    range: pctRange,
    onTimeHalfWidth: options?.onTimeHalfWidthPct,
    onTimeCenter: centerOnMedian ? stats.medianPctOfSubdivision : 0,
  });
  const driftByBar = computeDriftByBar(quantized);

  return {
    detection,
    hits: quantized,
    stats,
    histogramMs,
    histogramPct,
    driftByBar,
  };
}

export function analyzeTimingHits(
  hits: readonly RawBeatHit[],
  options?: QuantizeOptions,
): TimingAnalysis {
  const mode = options?.subdivisionMode ?? 'auto';
  const beatsPerBar = options?.beatsPerBar ?? DEFAULT_BEATS_PER_BAR;
  const outlierThresholdMs = options?.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS;
  const outlierPctThreshold = options?.outlierPctThreshold ?? DEFAULT_OUTLIER_PCT_THRESHOLD;
  const adaptivePlacement = options?.adaptivePlacement ?? true;

  const detection = detectSubdivision(hits, mode, options?.timeMap);
  const rawQuantized = quantizeHits(
    hits,
    detection.subdivision,
    beatsPerBar,
    outlierThresholdMs,
    outlierPctThreshold,
    options?.timeMap,
    options?.meterMap,
  );
  const quantized = adaptivePlacement
    ? unwrapQuantizedHits(rawQuantized, {
        beatsPerBar,
        outlierThresholdMs,
        outlierPctThreshold,
        minVelocity: options?.minVelocity,
        flamMaxGapMs: options?.flamMaxGapMs,
        timeMap: options?.timeMap,
        meterMap: options?.meterMap,
      })
    : rawQuantized;

  return buildTimingAnalysisFromQuantized(quantized, detection, options);
}
