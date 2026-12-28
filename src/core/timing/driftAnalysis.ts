import {
  DEFAULT_BEATS_PER_BAR,
  DEFAULT_OUTLIER_PCT_THRESHOLD,
  DEFAULT_OUTLIER_THRESHOLD_MS,
  normalizeZero,
} from './quantizer';
import { DEFAULT_HISTOGRAM_RANGE_PCT, buildTimingHistogram, computeTimingStats } from './stats';
import type {
  DriftCompensationSummary,
  DriftDirection,
  DriftPhaseAnchor,
  DriftPoint,
  DriftSegment,
  QuantizedHit,
} from './types';

export const DRIFT_REVERSAL_TOLERANCE_MS = 4.0;
export const DRIFT_MIN_MULTI_BAR_DELTA_MS = 20.0;
export const DRIFT_MIN_RATE_MS_PER_BAR = 5.0;
export const DRIFT_MIN_SINGLE_BAR_DELTA_MS = 25.0;
export const DRIFT_MIN_BAR_HITS = 2;
const MAX_BAR_GAP = 2;

export interface DriftCompensationOptions {
  readonly beatsPerBar?: number;
  readonly outlierThresholdMs?: number;
  readonly histogramRangeMs?: number;
  readonly histogramBinWidthMs?: number;
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function formatSignedMs(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = normalizeZero(rounded);
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)} ms`;
}

function interpolatePhaseMs(anchors: readonly DriftPhaseAnchor[], beatPosition: number): number {
  if (anchors.length === 0) return 0;
  const first = anchors[0];
  if (!first) return 0;
  if (anchors.length === 1 || beatPosition <= first.centerBeat) {
    return first.medianMs;
  }
  const last = anchors[anchors.length - 1];
  if (!last || beatPosition >= last.centerBeat) {
    return last?.medianMs ?? first.medianMs;
  }
  for (let i = 1; i < anchors.length; i += 1) {
    const prev = anchors[i - 1];
    const cur = anchors[i];
    if (!prev || !cur) continue;
    if (beatPosition <= cur.centerBeat) {
      const span = cur.centerBeat - prev.centerBeat;
      if (span <= 0) return cur.medianMs;
      const t = (beatPosition - prev.centerBeat) / span;
      return prev.medianMs + t * (cur.medianMs - prev.medianMs);
    }
  }
  return last.medianMs;
}

function buildSegmentFromRange(
  bars: readonly DriftPoint[],
  startIdx: number,
  endIdx: number,
  direction: DriftDirection,
  hits: readonly QuantizedHit[],
  beatsPerBar: number,
): DriftSegment | null {
  const startBar = bars[startIdx];
  const endBar = bars[endIdx];
  if (!startBar || !endBar || endBar.barIndex <= startBar.barIndex) {
    return null;
  }

  const spanBars = endBar.barIndex - startBar.barIndex;
  const deltaMs = normalizeZero(endBar.medianMs - startBar.medianMs);
  const absDelta = Math.abs(deltaMs);
  const rateMsPerBar = normalizeZero(deltaMs / spanBars);
  const absRate = Math.abs(rateMsPerBar);

  if (direction === 'rushing' && deltaMs >= 0) return null;
  if (direction === 'dragging' && deltaMs <= 0) return null;

  const qualifiesMulti =
    spanBars >= 2 &&
    absDelta >= DRIFT_MIN_MULTI_BAR_DELTA_MS &&
    absRate >= DRIFT_MIN_RATE_MS_PER_BAR;
  const qualifiesSingle = spanBars === 1 && absDelta >= DRIFT_MIN_SINGLE_BAR_DELTA_MS;
  if (!qualifiesMulti && !qualifiesSingle) {
    return null;
  }

  const bpmsInRange = hits
    .filter(
      (h) =>
        h.barIndex >= startBar.barIndex &&
        h.barIndex <= endBar.barIndex &&
        Number.isFinite(h.hit.bpmAtHit) &&
        h.hit.bpmAtHit > 0,
    )
    .map((h) => h.hit.bpmAtHit);
  const nominalBpm = bpmsInRange.length > 0 ? medianOf(bpmsInRange) : 120;
  const barDurationMs = (60000 / nominalBpm) * beatsPerBar;
  const nominalSpanMs = spanBars * barDurationMs;
  const actualSpanMs = nominalSpanMs + deltaMs;
  const effectiveBpm = actualSpanMs > 0 ? nominalBpm * (nominalSpanMs / actualSpanMs) : nominalBpm;
  const impliedBpmDelta = normalizeZero(effectiveBpm - nominalBpm);

  return {
    startBarIndex: startBar.barIndex,
    endBarIndex: endBar.barIndex,
    barCount: spanBars + 1,
    direction,
    startMedianMs: startBar.medianMs,
    endMedianMs: endBar.medianMs,
    deltaMs,
    rateMsPerBar,
    nominalBpm,
    effectiveBpm,
    impliedBpmDelta,
  };
}

function scanDirectionRuns(
  bars: readonly DriftPoint[],
  direction: DriftDirection,
  hits: readonly QuantizedHit[],
  beatsPerBar: number,
): DriftSegment[] {
  const candidates: DriftSegment[] = [];
  const sign = direction === 'rushing' ? -1 : 1;

  let runStart = 0;
  while (runStart < bars.length - 1) {
    let runEnd = runStart;
    for (let i = runStart + 1; i < bars.length; i += 1) {
      const prev = bars[i - 1];
      const cur = bars[i];
      if (!prev || !cur) break;
      if (cur.barIndex - prev.barIndex > MAX_BAR_GAP) break;
      const stepDelta = (cur.medianMs - prev.medianMs) * sign;
      if (stepDelta < -DRIFT_REVERSAL_TOLERANCE_MS) break;
      runEnd = i;
    }

    if (runEnd > runStart) {
      // Trim flat/opposite bookends by picking the extremal start and end within the run.
      let bestStart = runStart;
      let bestEnd = runEnd;
      let maxAbsDelta = -1;
      for (let s = runStart; s < runEnd; s += 1) {
        const sBar = bars[s];
        if (!sBar) continue;
        for (let e = s + 1; e <= runEnd; e += 1) {
          const eBar = bars[e];
          if (!eBar) continue;
          const dirDelta = (eBar.medianMs - sBar.medianMs) * sign;
          if (dirDelta > maxAbsDelta) {
            maxAbsDelta = dirDelta;
            bestStart = s;
            bestEnd = e;
          }
        }
      }
      const segment = buildSegmentFromRange(bars, bestStart, bestEnd, direction, hits, beatsPerBar);
      if (segment) {
        candidates.push(segment);
      }
    }

    runStart = runEnd + 1;
  }

  return candidates;
}

/**
 * Detects sustained monotonic-ish rushing or dragging bar segments across a take.
 */
export function detectDriftSegments(
  hits: readonly QuantizedHit[],
  driftByBar: readonly DriftPoint[],
  beatsPerBar = DEFAULT_BEATS_PER_BAR,
): DriftSegment[] {
  const safeBeatsPerBar =
    Number.isFinite(beatsPerBar) && beatsPerBar > 0 ? beatsPerBar : DEFAULT_BEATS_PER_BAR;

  const eligibleBars = driftByBar
    .filter((d) => d.barIndex >= 0 && d.count >= DRIFT_MIN_BAR_HITS)
    .sort((a, b) => a.barIndex - b.barIndex);

  if (eligibleBars.length < 2) {
    return [];
  }

  const allCandidates = [
    ...scanDirectionRuns(eligibleBars, 'rushing', hits, safeBeatsPerBar),
    ...scanDirectionRuns(eligibleBars, 'dragging', hits, safeBeatsPerBar),
  ].sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs) || a.startBarIndex - b.startBarIndex);

  const selected: DriftSegment[] = [];
  for (const cand of allCandidates) {
    const overlaps = selected.some(
      (existing) =>
        cand.startBarIndex < existing.endBarIndex && cand.endBarIndex > existing.startBarIndex,
    );
    if (!overlaps) {
      selected.push(cand);
    }
  }

  return selected.sort((a, b) => a.startBarIndex - b.startBarIndex);
}

/**
 * Computes sustained drift segments plus drift-compensated "internal pocket" statistics
 * by subtracting piecewise-linear bar-median phase from each hit's clock-relative error.
 */
export function computeDriftCompensation(
  hits: readonly QuantizedHit[],
  driftByBar: readonly DriftPoint[],
  options?: DriftCompensationOptions,
): DriftCompensationSummary {
  const safeBeatsPerBar =
    options?.beatsPerBar !== undefined &&
    Number.isFinite(options.beatsPerBar) &&
    options.beatsPerBar > 0
      ? options.beatsPerBar
      : DEFAULT_BEATS_PER_BAR;
  const outlierThresholdMs = options?.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS;

  const barHits = hits.filter((h) => h.barIndex >= 0);
  const mainHits = barHits.length > 0 ? barHits : hits;

  const anchors: DriftPhaseAnchor[] = driftByBar
    .filter((d) => d.barIndex >= 0 && d.count >= DRIFT_MIN_BAR_HITS)
    .sort((a, b) => a.barIndex - b.barIndex)
    .map((d) => ({
      barIndex: d.barIndex,
      centerBeat: d.barIndex * safeBeatsPerBar + safeBeatsPerBar / 2,
      medianMs: d.medianMs,
    }));

  const compensatedHits: QuantizedHit[] = mainHits.map((q) => {
    if (anchors.length === 0) {
      return q;
    }
    const phaseMs = interpolatePhaseMs(anchors, q.gridBeatPosition);
    const beatDurationMs = q.subdivisionDurationMs * q.subdivision;
    const compErrorMs = normalizeZero(q.errorMs - phaseMs);
    const compErrorBeats = beatDurationMs > 0 ? compErrorMs / beatDurationMs : 0;
    const compErrorPct = normalizeZero(
      q.subdivisionDurationMs > 0 ? (compErrorMs / q.subdivisionDurationMs) * 100 : 0,
    );
    const isOutlier =
      Math.abs(compErrorMs) > outlierThresholdMs ||
      Math.abs(compErrorPct) >= DEFAULT_OUTLIER_PCT_THRESHOLD;

    return {
      ...q,
      errorBeats: compErrorBeats,
      errorMs: compErrorMs,
      errorPctOfSubdivision: compErrorPct,
      isOutlier,
    };
  });

  const rawStats = computeTimingStats(mainHits);
  const compensatedStats = computeTimingStats(compensatedHits);
  const compensatedHistogramMs = buildTimingHistogram(compensatedHits, {
    unit: 'ms',
    range: options?.histogramRangeMs,
    binWidth: options?.histogramBinWidthMs,
  });

  let maxAbsCompPct = 0;
  for (const h of compensatedHits) {
    maxAbsCompPct = Math.max(maxAbsCompPct, Math.abs(h.errorPctOfSubdivision));
  }
  const compPctRange =
    maxAbsCompPct > DEFAULT_HISTOGRAM_RANGE_PCT
      ? Math.min(90, Math.ceil((maxAbsCompPct + 2) / 10) * 10)
      : DEFAULT_HISTOGRAM_RANGE_PCT;
  const compensatedHistogramPct = buildTimingHistogram(compensatedHits, {
    unit: 'pct',
    range: compPctRange,
  });

  const stdDevReductionMs = normalizeZero(rawStats.stdDevMs - compensatedStats.stdDevMs);
  const within10msGainPct = normalizeZero(compensatedStats.pctWithin10ms - rawStats.pctWithin10ms);
  const segments = detectDriftSegments(mainHits, driftByBar, safeBeatsPerBar);
  const unwrappedHitCount = hits.reduce(
    (count, h) => count + ((h.unwrapShift ?? 0) !== 0 ? 1 : 0),
    0,
  );

  const hasSignificantDrift =
    segments.length > 0 ||
    (anchors.length >= 2 &&
      rawStats.count >= 8 &&
      (stdDevReductionMs >= 5 || within10msGainPct >= 10));

  const insights: string[] = [];
  for (const seg of segments.slice(0, 3)) {
    const dirLabel = seg.direction === 'rushing' ? 'early (rushed)' : 'late (dragged)';
    const paceLabel = seg.direction === 'rushing' ? 'fast' : 'slow';
    const absBpmDelta = Math.abs(seg.impliedBpmDelta).toFixed(1);
    insights.push(
      `You drifted ${dirLabel} across Bars ${seg.startBarIndex + 1}–${seg.endBarIndex + 1}: ${formatSignedMs(seg.startMedianMs)} → ${formatSignedMs(seg.endMedianMs)} (${formatSignedMs(seg.deltaMs)} total, ${formatSignedMs(seg.rateMsPerBar)}/bar ≈ ${absBpmDelta} BPM ${paceLabel}).`,
    );
  }

  if (hasSignificantDrift && rawStats.count >= 6) {
    insights.push(
      `Compensating for bar-to-bar drift tightens your internal pocket: std dev drops ${rawStats.stdDevMs.toFixed(1)} → ${compensatedStats.stdDevMs.toFixed(1)} ms, IQR ${rawStats.iqrMs.toFixed(1)} → ${compensatedStats.iqrMs.toFixed(1)} ms, and ±10 ms rises ${Math.round(rawStats.pctWithin10ms)}% → ${Math.round(compensatedStats.pctWithin10ms)}%.`,
    );
  } else if (
    anchors.length >= 2 &&
    rawStats.count >= 8 &&
    rawStats.stdDevMs >= 15 &&
    stdDevReductionMs < 4
  ) {
    insights.push(
      'Minimal bar-to-bar tempo drift — timing spread comes mainly from hit-to-hit variance within bars rather than tempo creep.',
    );
  }

  if (unwrappedHitCount > 0) {
    insights.push(
      `Adaptive placement unwrapped ${unwrappedHitCount} ${unwrappedHitCount === 1 ? 'hit' : 'hits'} that crossed the snap boundary so ${unwrappedHitCount === 1 ? 'it stays' : 'they stay'} on ${unwrappedHitCount === 1 ? 'its' : 'their'} intended slot instead of wrapping onto the opposite side.`,
    );
  }

  return {
    anchors,
    segments,
    unwrappedHitCount,
    rawStats,
    compensatedStats,
    compensatedHistogramMs,
    compensatedHistogramPct,
    compensatedHits,
    stdDevReductionMs,
    within10msGainPct,
    hasSignificantDrift,
    insights,
  };
}
