import { INSTRUMENT_GROUPS, getInstrumentGroup, type InstrumentGroupId } from '../kit';
import { normalizeZero } from './quantizer';
import type {
  BeatPositionDynamics,
  DynamicLayerSplit,
  DynamicsAnalysis,
  DynamicsStats,
  GroupDynamicsBreakdown,
  PadDynamicsBreakdown,
  QuantizedHit,
  RawBeatHit,
  VelocityDynamicLayer,
  VelocityHistogramBin,
  VelocityHistogramData,
} from './types';

export const DEFAULT_VELOCITY_BIN_WIDTH = 4;
export const VELOCITY_HISTOGRAM_MAX = 128;
export const WITHIN_VEL_TOLERANCE = 10;
export const BIMODAL_MIN_HITS = 6;
export const BIMODAL_MIN_SEPARATION = 24;
export const BIMODAL_MIN_VARIANCE_EXPLAINED = 0.75;
export const BIMODAL_MAX_VALLEY_FRACTION = 0.1;

const MAX_CONTINUOUS_VELOCITY = 127.9921875; // ((127 << 7) | 127) / 128

export interface BuildVelocityHistogramOptions {
  readonly binWidth?: number;
  readonly layerSplit?: DynamicLayerSplit;
}

export function effectiveVelocity(hit: Pick<RawBeatHit, 'velocity7' | 'velocity14'>): number {
  if (hit.velocity14 > 0) {
    return Math.max(0, Math.min(MAX_CONTINUOUS_VELOCITY, hit.velocity14 / 128));
  }
  return Math.max(0, Math.min(127, hit.velocity7));
}

export function hasHiResVelocity(hit: Pick<RawBeatHit, 'velocity14'>): boolean {
  return hit.velocity14 > 0 && (hit.velocity14 & 0x7f) !== 0;
}

export function isOnBeatHit(qHit: QuantizedHit): boolean {
  const mod = ((qHit.gridIndex % qHit.subdivision) + qHit.subdivision) % qHit.subdivision;
  return mod === 0;
}

export function computeQuantile(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0] ?? 0;
  const clamped = Math.max(0, Math.min(1, p));
  const pos = clamped * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (pos - lo);
}

const EMPTY_DYNAMICS_STATS: DynamicsStats = {
  count: 0,
  hiResCount: 0,
  min: 0,
  max: 0,
  mean: 0,
  stdDev: 0,
  median: 0,
  q1: 0,
  q3: 0,
  iqr: 0,
  cvPct: 0,
  pctWithin10Vel: 0,
};

export function computeDynamicsStats(hits: readonly QuantizedHit[]): DynamicsStats {
  const count = hits.length;
  if (count === 0) {
    return EMPTY_DYNAMICS_STATS;
  }

  const values: number[] = [];
  let sum = 0;
  let hiResCount = 0;
  for (const qHit of hits) {
    const v = effectiveVelocity(qHit.hit);
    values.push(v);
    sum += v;
    if (hasHiResVelocity(qHit.hit)) {
      hiResCount += 1;
    }
  }

  values.sort((a, b) => a - b);
  const min = values[0] ?? 0;
  const max = values[count - 1] ?? 0;
  const mean = sum / count;

  let sqSum = 0;
  for (const v of values) {
    const diff = v - mean;
    sqSum += diff * diff;
  }
  const stdDev = Math.sqrt(sqSum / count);

  const q1 = computeQuantile(values, 0.25);
  const median = computeQuantile(values, 0.5);
  const q3 = computeQuantile(values, 0.75);
  const iqr = q3 - q1;
  const cvPct = mean > 0 ? (stdDev / mean) * 100 : 0;

  let withinCount = 0;
  for (const v of values) {
    if (Math.abs(v - median) <= WITHIN_VEL_TOLERANCE) {
      withinCount += 1;
    }
  }
  const pctWithin10Vel = (withinCount / count) * 100;

  return {
    count,
    hiResCount,
    min: normalizeZero(min),
    max: normalizeZero(max),
    mean: normalizeZero(mean),
    stdDev: normalizeZero(stdDev),
    median: normalizeZero(median),
    q1: normalizeZero(q1),
    q3: normalizeZero(q3),
    iqr: normalizeZero(iqr),
    cvPct: normalizeZero(cvPct),
    pctWithin10Vel: normalizeZero(pctWithin10Vel),
  };
}

const UNIMODAL_SPLIT: DynamicLayerSplit = {
  isBimodal: false,
  splitVelocity: null,
  separation: 0,
  varianceExplained: 0,
  ghostStats: null,
  accentStats: null,
};

/**
 * 1D Otsu-style optimal two-cluster split on effective velocity.
 * Enforces minimum separation, variance explained, and valley sparsity so a broad
 * uniform smear (e.g., an uneven roll) is not falsely labeled as ghost + accent layers.
 */
export function detectDynamicLayers(hits: readonly QuantizedHit[]): DynamicLayerSplit {
  const n = hits.length;
  if (n < BIMODAL_MIN_HITS) {
    return UNIMODAL_SPLIT;
  }

  const ordered = hits
    .map((qHit) => ({ qHit, vel: effectiveVelocity(qHit.hit) }))
    .sort((a, b) => a.vel - b.vel);

  const prefixSum: number[] = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i += 1) {
    const item = ordered[i];
    const prev = prefixSum[i] ?? 0;
    prefixSum[i + 1] = prev + (item?.vel ?? 0);
  }

  const totalSum = prefixSum[n] ?? 0;
  const totalMean = totalSum / n;
  let totalVarSum = 0;
  for (const item of ordered) {
    const d = item.vel - totalMean;
    totalVarSum += d * d;
  }
  const totalVar = totalVarSum / n;
  if (totalVar <= 0) {
    return UNIMODAL_SPLIT;
  }

  const minClusterCount = Math.max(2, Math.ceil(n * 0.15));
  let bestK = -1;
  let bestBetweenVar = -1;
  let bestMean0 = 0;
  let bestMean1 = 0;

  for (let k = minClusterCount; k <= n - minClusterCount; k += 1) {
    const leftVal = ordered[k - 1]?.vel;
    const rightVal = ordered[k]?.vel;
    if (leftVal === undefined || rightVal === undefined || leftVal >= rightVal) {
      continue;
    }

    const leftSum = prefixSum[k] ?? 0;
    const rightSum = totalSum - leftSum;
    const w0 = k / n;
    const w1 = (n - k) / n;
    const mean0 = leftSum / k;
    const mean1 = rightSum / (n - k);
    const diff = mean1 - mean0;
    const betweenVar = w0 * w1 * diff * diff;

    if (betweenVar > bestBetweenVar) {
      bestBetweenVar = betweenVar;
      bestK = k;
      bestMean0 = mean0;
      bestMean1 = mean1;
    }
  }

  if (bestK === -1) {
    return UNIMODAL_SPLIT;
  }

  const varianceExplained = bestBetweenVar / totalVar;
  const meanSep = bestMean1 - bestMean0;
  const midpoint = (bestMean0 + bestMean1) / 2;
  const halfValley = 0.15 * meanSep;

  let valleyCount = 0;
  for (const item of ordered) {
    if (item.vel >= midpoint - halfValley && item.vel <= midpoint + halfValley) {
      valleyCount += 1;
    }
  }
  const valleyFraction = valleyCount / n;

  if (
    meanSep < BIMODAL_MIN_SEPARATION ||
    varianceExplained < BIMODAL_MIN_VARIANCE_EXPLAINED ||
    valleyFraction > BIMODAL_MAX_VALLEY_FRACTION
  ) {
    return {
      isBimodal: false,
      splitVelocity: null,
      separation: 0,
      varianceExplained: normalizeZero(varianceExplained),
      ghostStats: null,
      accentStats: null,
    };
  }

  const leftEdge = ordered[bestK - 1]?.vel ?? bestMean0;
  const rightEdge = ordered[bestK]?.vel ?? bestMean1;
  const splitVelocity = normalizeZero((leftEdge + rightEdge) / 2);
  const ghostStats = computeDynamicsStats(ordered.slice(0, bestK).map((x) => x.qHit));
  const accentStats = computeDynamicsStats(ordered.slice(bestK).map((x) => x.qHit));
  const separation = normalizeZero(accentStats.median - ghostStats.median);

  return {
    isBimodal: true,
    splitVelocity,
    separation,
    varianceExplained: normalizeZero(varianceExplained),
    ghostStats,
    accentStats,
  };
}

export function computeBeatPositionDynamics(hits: readonly QuantizedHit[]): BeatPositionDynamics {
  const onBeatHits: QuantizedHit[] = [];
  const offBeatHits: QuantizedHit[] = [];

  for (const qHit of hits) {
    if (isOnBeatHit(qHit)) {
      onBeatHits.push(qHit);
    } else {
      offBeatHits.push(qHit);
    }
  }

  const onBeatStats = computeDynamicsStats(onBeatHits);
  const offBeatStats = computeDynamicsStats(offBeatHits);
  const medianDelta =
    onBeatStats.count >= 2 && offBeatStats.count >= 2
      ? normalizeZero(onBeatStats.median - offBeatStats.median)
      : null;

  return {
    onBeatStats,
    offBeatStats,
    medianDelta,
  };
}

export function buildVelocityHistogram(
  hits: readonly QuantizedHit[],
  options?: BuildVelocityHistogramOptions,
): VelocityHistogramData {
  const binWidth = Math.max(1, options?.binWidth ?? DEFAULT_VELOCITY_BIN_WIDTH);
  const binCount = Math.ceil(VELOCITY_HISTOGRAM_MAX / binWidth);
  const stats = computeDynamicsStats(hits);
  const layerSplit = options?.layerSplit ?? detectDynamicLayers(hits);

  const counts = new Array<number>(binCount).fill(0);
  const onBeatCounts = new Array<number>(binCount).fill(0);
  const offBeatCounts = new Array<number>(binCount).fill(0);

  for (const qHit of hits) {
    const vel = effectiveVelocity(qHit.hit);
    const idx = Math.min(binCount - 1, Math.max(0, Math.floor(vel / binWidth)));
    counts[idx] = (counts[idx] ?? 0) + 1;
    if (isOnBeatHit(qHit)) {
      onBeatCounts[idx] = (onBeatCounts[idx] ?? 0) + 1;
    } else {
      offBeatCounts[idx] = (offBeatCounts[idx] ?? 0) + 1;
    }
  }

  const totalCount = hits.length;
  let maxBinCount = 0;
  const bins: VelocityHistogramBin[] = [];

  for (let i = 0; i < binCount; i += 1) {
    const min = i * binWidth;
    const max = Math.min(VELOCITY_HISTOGRAM_MAX, min + binWidth);
    const center = (min + max) / 2;
    const count = counts[i] ?? 0;
    if (count > maxBinCount) {
      maxBinCount = count;
    }
    const layer: VelocityDynamicLayer =
      layerSplit.isBimodal && layerSplit.splitVelocity !== null
        ? center < layerSplit.splitVelocity
          ? 'ghost'
          : 'accent'
        : 'uniform';
    bins.push({
      min,
      max,
      center,
      count,
      fraction: totalCount > 0 ? count / totalCount : 0,
      onBeatCount: onBeatCounts[i] ?? 0,
      offBeatCount: offBeatCounts[i] ?? 0,
      layer,
    });
  }

  return {
    binWidth,
    bins,
    maxBinCount,
    totalCount,
    mean: stats.mean,
    stdDev: stats.stdDev,
    median: stats.median,
    q1: stats.q1,
    q3: stats.q3,
    layerSplit,
  };
}

function buildDynamicsInsights(
  overallStats: DynamicsStats,
  groups: readonly GroupDynamicsBreakdown[],
): string[] {
  const insights: string[] = [];

  for (const group of groups) {
    const split = group.histogram.layerSplit;
    if (
      group.stats.count >= BIMODAL_MIN_HITS &&
      split.isBimodal &&
      split.ghostStats &&
      split.accentStats
    ) {
      const label = getInstrumentGroup(group.groupId).label;
      insights.push(
        `${label} shows distinct ghost (median ${split.ghostStats.median.toFixed(1)}, IQR ${split.ghostStats.iqr.toFixed(1)}) and accent (median ${split.accentStats.median.toFixed(1)}, IQR ${split.accentStats.iqr.toFixed(1)}) layers.`,
      );
    }
  }

  for (const group of groups) {
    const bp = group.beatPosition;
    if (
      bp.onBeatStats.count >= 4 &&
      bp.offBeatStats.count >= 4 &&
      bp.medianDelta !== null &&
      Math.abs(bp.medianDelta) >= 12
    ) {
      const label = getInstrumentGroup(group.groupId).label;
      const louder = bp.medianDelta > 0 ? 'louder' : 'softer';
      const signedDelta = `${bp.medianDelta > 0 ? '+' : ''}${bp.medianDelta.toFixed(1)}`;
      insights.push(
        `${label} main beats sit ${signedDelta} vel ${louder} than off-beats (median ${bp.onBeatStats.median.toFixed(1)} vs. ${bp.offBeatStats.median.toFixed(1)}).`,
      );
    }
  }

  const unimodalGroups = groups.filter(
    (g) => g.stats.count >= BIMODAL_MIN_HITS && !g.histogram.layerSplit.isBimodal,
  );
  if (unimodalGroups.length >= 2) {
    let tightest = unimodalGroups[0]!;
    let widest = unimodalGroups[0]!;
    for (const g of unimodalGroups) {
      if (g.stats.iqr < tightest.stats.iqr) tightest = g;
      if (g.stats.iqr > widest.stats.iqr) widest = g;
    }
    if (widest.groupId !== tightest.groupId && widest.stats.iqr - tightest.stats.iqr >= 8) {
      insights.push(
        `${getInstrumentGroup(tightest.groupId).label} is most even (IQR ${tightest.stats.iqr.toFixed(1)}); ${getInstrumentGroup(widest.groupId).label} varies widest (IQR ${widest.stats.iqr.toFixed(1)}).`,
      );
    }
  }

  if (overallStats.hiResCount > 0) {
    insights.push(
      `14-bit CC#88 velocity captured on ${overallStats.hiResCount} of ${overallStats.count} hits.`,
    );
  }

  return insights;
}

export function analyzeDynamicsHits(
  hits: readonly QuantizedHit[],
  options?: { readonly binWidth?: number },
): DynamicsAnalysis {
  const binWidth = options?.binWidth ?? DEFAULT_VELOCITY_BIN_WIDTH;
  const stats = computeDynamicsStats(hits);
  const beatPosition = computeBeatPositionDynamics(hits);
  const histogram = buildVelocityHistogram(hits, { binWidth });

  const byGroup = new Map<InstrumentGroupId, QuantizedHit[]>();
  for (const qHit of hits) {
    const groupId: InstrumentGroupId = qHit.hit.groupId ?? 'other';
    const existing = byGroup.get(groupId);
    if (existing) {
      existing.push(qHit);
    } else {
      byGroup.set(groupId, [qHit]);
    }
  }

  const orderedGroupIds = INSTRUMENT_GROUPS.map((g) => g.id);
  const groups: GroupDynamicsBreakdown[] = [];

  for (const groupId of orderedGroupIds) {
    const groupHits = byGroup.get(groupId);
    if (!groupHits || groupHits.length === 0) {
      continue;
    }

    const byPad = new Map<
      string,
      { padLabel: string; midiNotes: Set<number>; hits: QuantizedHit[] }
    >();
    for (const qHit of groupHits) {
      const articulationId = qHit.hit.articulationId ?? `note-${qHit.hit.midiNote}`;
      const padLabel = qHit.hit.padLabel ?? `Note ${qHit.hit.midiNote}`;
      const existing = byPad.get(articulationId);
      if (existing) {
        existing.midiNotes.add(qHit.hit.midiNote);
        existing.hits.push(qHit);
      } else {
        byPad.set(articulationId, {
          padLabel,
          midiNotes: new Set([qHit.hit.midiNote]),
          hits: [qHit],
        });
      }
    }

    const pads: PadDynamicsBreakdown[] = Array.from(byPad.entries())
      .map(([articulationId, entry]) => ({
        articulationId,
        padLabel: entry.padLabel,
        midiNotes: Array.from(entry.midiNotes).sort((a, b) => a - b),
        groupId,
        stats: computeDynamicsStats(entry.hits),
        beatPosition: computeBeatPositionDynamics(entry.hits),
        histogram: buildVelocityHistogram(entry.hits, { binWidth }),
      }))
      .sort((a, b) => b.stats.count - a.stats.count || a.padLabel.localeCompare(b.padLabel));

    groups.push({
      groupId,
      stats: computeDynamicsStats(groupHits),
      beatPosition: computeBeatPositionDynamics(groupHits),
      histogram: buildVelocityHistogram(groupHits, { binWidth }),
      pads,
    });
  }

  const insights = buildDynamicsInsights(stats, groups);

  return {
    stats,
    beatPosition,
    histogram,
    groups,
    insights,
  };
}
