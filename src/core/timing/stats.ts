import {
  DEFAULT_BEATS_PER_BAR,
  DEFAULT_OUTLIER_THRESHOLD_MS,
  normalizeZero,
  quantizeHits,
} from './quantizer';
import { detectSubdivision } from './subdivisionDetector';
import type {
  DriftPoint,
  HistogramBin,
  HistogramData,
  QuantizeOptions,
  QuantizedHit,
  RawBeatHit,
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
  iqr: number;
} {
  const n = values.length;
  if (n === 0) {
    return { mean: 0, stdDev: 0, median: 0, iqr: 0 };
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
    iqr: normalizeZero(q3 - q1),
  };
}

export function classifyTimingZone(value: number, onTimeHalfWidth = ON_TIME_ZONE_MS): TimingZone {
  if (Math.abs(value) <= onTimeHalfWidth) {
    return 'on-time';
  }
  return value < 0 ? 'early' : 'late';
}

export function computeTimingStats(hits: readonly QuantizedHit[]): TimingStats {
  const count = hits.length;
  if (count === 0) {
    return {
      count: 0,
      meanMs: 0,
      stdDevMs: 0,
      medianMs: 0,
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
}

export function buildTimingHistogram(
  hits: readonly QuantizedHit[],
  options?: BuildHistogramOptions,
): HistogramData {
  const unit = options?.unit ?? 'ms';
  const defaultRange = unit === 'pct' ? DEFAULT_HISTOGRAM_RANGE_PCT : DEFAULT_HISTOGRAM_RANGE_MS;
  const defaultBinWidth =
    unit === 'pct' ? DEFAULT_HISTOGRAM_BIN_WIDTH_PCT : DEFAULT_HISTOGRAM_BIN_WIDTH_MS;
  const onTimeHalfWidth = unit === 'pct' ? ON_TIME_ZONE_PCT : ON_TIME_ZONE_MS;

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
    const zone: TimingZone =
      Math.abs(center) < onTimeHalfWidth ? 'on-time' : center < 0 ? 'early' : 'late';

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
  };
}

export function computeDriftByBar(hits: readonly QuantizedHit[]): DriftPoint[] {
  if (hits.length === 0) {
    return [];
  }

  const byBar = new Map<number, number[]>();
  for (const hit of hits) {
    const existing = byBar.get(hit.barIndex);
    if (existing) {
      existing.push(hit.errorMs);
    } else {
      byBar.set(hit.barIndex, [hit.errorMs]);
    }
  }

  return Array.from(byBar.entries())
    .sort(([a], [b]) => a - b)
    .map(([barIndex, values]) => {
      const summary = computeBasicSummary(values);
      return {
        barIndex,
        meanMs: summary.mean,
        stdDevMs: summary.stdDev,
        medianMs: summary.median,
        count: values.length,
      };
    });
}

export function analyzeTimingHits(
  hits: readonly RawBeatHit[],
  options?: QuantizeOptions,
): TimingAnalysis {
  const mode = options?.subdivisionMode ?? 'auto';
  const beatsPerBar = options?.beatsPerBar ?? DEFAULT_BEATS_PER_BAR;
  const outlierThresholdMs = options?.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS;

  const detection = detectSubdivision(hits, mode);
  const quantized = quantizeHits(hits, detection.subdivision, beatsPerBar, outlierThresholdMs);
  const stats = computeTimingStats(quantized);
  const histogramMs = buildTimingHistogram(quantized, {
    unit: 'ms',
    range: options?.histogramRangeMs,
    binWidth: options?.histogramBinWidthMs,
  });
  const histogramPct = buildTimingHistogram(quantized, {
    unit: 'pct',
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
