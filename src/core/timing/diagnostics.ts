import { INSTRUMENT_GROUPS, getInstrumentGroup, type InstrumentGroupId } from '../kit';
import { normalizeZero } from './quantizer';
import { buildTimingHistogram, computeTimingStats } from './stats';
import type {
  BarWrapFlag,
  DriftPoint,
  GrooveFillComparison,
  GroupBreakdown,
  HighDriftBar,
  PadBreakdown,
  QuantizedHit,
  WrapAroundReport,
  WrapAroundTransition,
  WrapDirection,
} from './types';

export const WRAP_EDGE_PCT = 35;
export const WRAP_SECONDARY_PCT = 22;
export const WRAP_JUMP_PCT = 65;
export const WRAP_BIMODAL_EDGE_PCT = 38;
export const WRAP_MAX_GAP_BEATS = 2.0;

const GROOVE_GROUP_IDS: ReadonlySet<InstrumentGroupId> = new Set(['kick', 'snare', 'hihat-stick']);
const FILL_GROUP_IDS: ReadonlySet<InstrumentGroupId> = new Set(['toms', 'cymbals']);

export interface GroupBreakdownOptions {
  readonly histogramRangeMs?: number;
  readonly histogramBinWidthMs?: number;
  readonly onTimeHalfWidthMs?: number;
  readonly onTimeHalfWidthPct?: number;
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

export function computeGroupBreakdowns(
  hits: readonly QuantizedHit[],
  options?: GroupBreakdownOptions,
): GroupBreakdown[] {
  if (hits.length === 0) {
    return [];
  }

  const byGroup = new Map<InstrumentGroupId, QuantizedHit[]>();
  for (const hit of hits) {
    const groupId: InstrumentGroupId = hit.hit.groupId ?? 'other';
    const existing = byGroup.get(groupId);
    if (existing) {
      existing.push(hit);
    } else {
      byGroup.set(groupId, [hit]);
    }
  }

  const histMsOptions = {
    unit: 'ms' as const,
    range: options?.histogramRangeMs,
    binWidth: options?.histogramBinWidthMs,
    onTimeHalfWidth: options?.onTimeHalfWidthMs,
  };
  const histPctOptions = {
    unit: 'pct' as const,
    onTimeHalfWidth: options?.onTimeHalfWidthPct,
  };

  const orderedGroupIds = INSTRUMENT_GROUPS.map((g) => g.id);
  const result: GroupBreakdown[] = [];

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

    const pads: PadBreakdown[] = Array.from(byPad.entries())
      .map(([articulationId, entry]) => ({
        articulationId,
        padLabel: entry.padLabel,
        midiNotes: Array.from(entry.midiNotes).sort((a, b) => a - b),
        groupId,
        stats: computeTimingStats(entry.hits),
        histogramMs: buildTimingHistogram(entry.hits, histMsOptions),
        histogramPct: buildTimingHistogram(entry.hits, histPctOptions),
      }))
      .sort((a, b) => b.stats.count - a.stats.count || a.padLabel.localeCompare(b.padLabel));

    result.push({
      groupId,
      stats: computeTimingStats(groupHits),
      histogramMs: buildTimingHistogram(groupHits, histMsOptions),
      histogramPct: buildTimingHistogram(groupHits, histPctOptions),
      pads,
    });
  }

  return result;
}

function buildWrapReason(direction: WrapDirection, snapBoundaryMs: number): string {
  const bound = Math.round(snapBoundaryMs);
  if (direction === 'rushing-wrap') {
    return `Rushing past −${bound} ms may have snapped onto the previous slot as +late errors.`;
  }
  if (direction === 'dragging-wrap') {
    return `Dragging past +${bound} ms may have snapped onto the next slot as −early errors.`;
  }
  return `Hits clustered on both ±${bound} ms snap-boundary edges, suggesting phase wrap-around.`;
}

export function detectWrapAround(hits: readonly QuantizedHit[]): WrapAroundReport {
  if (hits.length < 2) {
    return {
      hasWrapAround: false,
      flaggedBars: [],
      flaggedBarIndices: [],
      totalTransitions: 0,
    };
  }

  const ordered = hits
    .map((qHit, originalIndex) => ({ qHit, originalIndex }))
    .filter((item) => item.qHit.barIndex >= 0)
    .sort(
      (a, b) =>
        a.qHit.hit.beatPosition - b.qHit.hit.beatPosition ||
        a.qHit.hit.timestampMs - b.qHit.hit.timestampMs,
    );

  if (ordered.length < 2) {
    return {
      hasWrapAround: false,
      flaggedBars: [],
      flaggedBarIndices: [],
      totalTransitions: 0,
    };
  }

  const hitsByBar = new Map<number, Array<{ qHit: QuantizedHit; originalIndex: number }>>();
  for (const item of ordered) {
    const existing = hitsByBar.get(item.qHit.barIndex);
    if (existing) {
      existing.push(item);
    } else {
      hitsByBar.set(item.qHit.barIndex, [item]);
    }
  }

  const transitionsByBar = new Map<number, WrapAroundTransition[]>();
  let totalTransitions = 0;
  let lastTransition: WrapAroundTransition | null = null;

  for (let i = 1; i < ordered.length; i += 1) {
    const prev = ordered[i - 1];
    const next = ordered[i];
    if (!prev || !next) continue;

    const beatGap = next.qHit.hit.beatPosition - prev.qHit.hit.beatPosition;
    if (beatGap > WRAP_MAX_GAP_BEATS) continue;

    const prevPct = prev.qHit.errorPctOfSubdivision;
    const nextPct = next.qHit.errorPctOfSubdivision;
    if (prevPct * nextPct >= 0) continue;

    const linearJumpPct = Math.abs(nextPct - prevPct);
    const maxAbsPct = Math.max(Math.abs(prevPct), Math.abs(nextPct));
    const minAbsPct = Math.min(Math.abs(prevPct), Math.abs(nextPct));
    if (
      linearJumpPct < WRAP_JUMP_PCT ||
      maxAbsPct < WRAP_EDGE_PCT ||
      minAbsPct < WRAP_SECONDARY_PCT
    ) {
      continue;
    }

    const direction: 'rushing-wrap' | 'dragging-wrap' =
      prevPct < 0 && nextPct > 0 ? 'rushing-wrap' : 'dragging-wrap';

    // Suppress the exit edge of an isolated single-hit wrap so it does not emit a false
    // opposite-direction wrap warning on the following bar.
    if (
      lastTransition &&
      prev.originalIndex === lastTransition.nextHitIndex &&
      direction !== lastTransition.direction
    ) {
      lastTransition = null;
      continue;
    }

    const barIndex = next.qHit.barIndex;
    const transition: WrapAroundTransition = {
      prevHitIndex: prev.originalIndex,
      nextHitIndex: next.originalIndex,
      barIndex,
      prevErrorMs: prev.qHit.errorMs,
      nextErrorMs: next.qHit.errorMs,
      prevErrorPct: prevPct,
      nextErrorPct: nextPct,
      direction,
    };

    const existing = transitionsByBar.get(barIndex);
    if (existing) {
      existing.push(transition);
    } else {
      transitionsByBar.set(barIndex, [transition]);
    }
    totalTransitions += 1;
    lastTransition = transition;
  }

  const flaggedBars: BarWrapFlag[] = [];
  const sortedBarIndices = Array.from(hitsByBar.keys()).sort((a, b) => a - b);

  for (const barIndex of sortedBarIndices) {
    const barItems = hitsByBar.get(barIndex) ?? [];
    const barTransitions = transitionsByBar.get(barIndex) ?? [];

    let earlyEdgeCount = 0;
    let lateEdgeCount = 0;
    let firstEdgeSign: -1 | 1 | 0 = 0;

    for (const item of barItems) {
      const pct = item.qHit.errorPctOfSubdivision;
      if (pct <= -WRAP_BIMODAL_EDGE_PCT) {
        earlyEdgeCount += 1;
        if (firstEdgeSign === 0) firstEdgeSign = -1;
      } else if (pct >= WRAP_BIMODAL_EDGE_PCT) {
        lateEdgeCount += 1;
        if (firstEdgeSign === 0) firstEdgeSign = 1;
      }
    }

    const hasTransitionFlag = barTransitions.length > 0;
    const hasBimodalFlag = barItems.length >= 4 && earlyEdgeCount >= 1 && lateEdgeCount >= 1;
    if (!hasTransitionFlag && !hasBimodalFlag) {
      continue;
    }

    let direction: WrapDirection;
    if (hasTransitionFlag) {
      let rushingCount = 0;
      let draggingCount = 0;
      for (const tr of barTransitions) {
        if (tr.direction === 'rushing-wrap') rushingCount += 1;
        else draggingCount += 1;
      }
      direction =
        rushingCount > 0 && draggingCount > 0
          ? 'mixed'
          : rushingCount > 0
            ? 'rushing-wrap'
            : 'dragging-wrap';
    } else {
      direction =
        firstEdgeSign < 0 ? 'rushing-wrap' : firstEdgeSign > 0 ? 'dragging-wrap' : 'mixed';
    }

    const snapBoundaryMs = medianOf(barItems.map((item) => item.qHit.subdivisionDurationMs / 2));
    flaggedBars.push({
      barIndex,
      direction,
      transitionCount: barTransitions.length,
      edgeHitCount: earlyEdgeCount + lateEdgeCount,
      snapBoundaryMs,
      transitions: barTransitions,
      reason: buildWrapReason(direction, snapBoundaryMs),
    });
  }

  return {
    hasWrapAround: flaggedBars.length > 0,
    flaggedBars,
    flaggedBarIndices: flaggedBars.map((f) => f.barIndex),
    totalTransitions,
  };
}

export function computeGrooveFillDiagnostics(
  hits: readonly QuantizedHit[],
  groupBreakdowns: readonly GroupBreakdown[],
  driftByBar: readonly DriftPoint[],
): GrooveFillComparison {
  const grooveHits: QuantizedHit[] = [];
  const fillHits: QuantizedHit[] = [];
  const tomCountByBar = new Map<number, number>();

  for (const qHit of hits) {
    const groupId: InstrumentGroupId = qHit.hit.groupId ?? 'other';
    if (GROOVE_GROUP_IDS.has(groupId)) {
      grooveHits.push(qHit);
    } else if (FILL_GROUP_IDS.has(groupId)) {
      fillHits.push(qHit);
    }
    if (groupId === 'toms') {
      tomCountByBar.set(qHit.barIndex, (tomCountByBar.get(qHit.barIndex) ?? 0) + 1);
    }
  }

  const grooveStats = computeTimingStats(grooveHits);
  const fillStats = computeTimingStats(fillHits);
  const overallStats = computeTimingStats(hits);

  const grooveMedianDeltaMs =
    grooveStats.count >= 3 && fillStats.count >= 2
      ? normalizeZero(fillStats.medianMs - grooveStats.medianMs)
      : null;

  const qualifyingGroups = groupBreakdowns.filter((g) => g.stats.count >= 3);
  let groupSpreadMs = 0;
  let earliestGroup: GroupBreakdown | null = null;
  let latestGroup: GroupBreakdown | null = null;

  if (qualifyingGroups.length >= 2) {
    for (const g of qualifyingGroups) {
      if (!earliestGroup || g.stats.medianMs < earliestGroup.stats.medianMs) {
        earliestGroup = g;
      }
      if (!latestGroup || g.stats.medianMs > latestGroup.stats.medianMs) {
        latestGroup = g;
      }
    }
    if (earliestGroup && latestGroup) {
      groupSpreadMs = normalizeZero(latestGroup.stats.medianMs - earliestGroup.stats.medianMs);
    }
  }

  const highDriftBars: HighDriftBar[] = [];
  for (const bar of driftByBar) {
    if (bar.count < 2) continue;
    const deltaFromOverallMs = normalizeZero(bar.medianMs - overallStats.medianMs);
    const tomHitCount = tomCountByBar.get(bar.barIndex) ?? 0;
    const isLikelyFill = tomHitCount >= 2 || (tomHitCount >= 1 && tomHitCount / bar.count >= 0.35);

    if (Math.abs(deltaFromOverallMs) >= 10 || (isLikelyFill && Math.abs(deltaFromOverallMs) >= 6)) {
      highDriftBars.push({
        barIndex: bar.barIndex,
        medianMs: bar.medianMs,
        deltaFromOverallMs,
        tomHitCount,
        totalHitCount: bar.count,
        isLikelyFill,
      });
    }
  }

  const insights: string[] = [];

  if (grooveMedianDeltaMs !== null && Math.abs(grooveMedianDeltaMs) >= 8) {
    const relation = grooveMedianDeltaMs < 0 ? 'ahead of' : 'behind';
    insights.push(
      `Toms & cymbals median (${formatSignedMs(fillStats.medianMs)}) sits ${Math.abs(grooveMedianDeltaMs).toFixed(1)} ms ${relation} core groove (${formatSignedMs(grooveStats.medianMs)}).`,
    );
  }

  if (groupSpreadMs >= 10 && earliestGroup && latestGroup) {
    const earliestLabel = getInstrumentGroup(earliestGroup.groupId).label;
    const latestLabel = getInstrumentGroup(latestGroup.groupId).label;
    insights.push(
      `${earliestLabel} (${formatSignedMs(earliestGroup.stats.medianMs)}) and ${latestLabel} (${formatSignedMs(latestGroup.stats.medianMs)}) are separated by ${groupSpreadMs.toFixed(1)} ms.`,
    );
  }

  const driftedFillBars = highDriftBars.filter(
    (b) => b.isLikelyFill && Math.abs(b.deltaFromOverallMs) >= 10,
  );
  if (driftedFillBars.length > 0) {
    const barList = driftedFillBars
      .slice(0, 4)
      .map((b) => `Bar ${b.barIndex + 1}`)
      .join(', ');
    const suffix = driftedFillBars.length > 4 ? ` (+${driftedFillBars.length - 4} more)` : '';
    insights.push(`Likely tom fill bars with ≥10 ms drift vs. take median: ${barList}${suffix}.`);
  }

  return {
    grooveStats,
    fillStats,
    grooveMedianDeltaMs,
    highDriftBars,
    groupSpreadMs,
    insights,
  };
}
