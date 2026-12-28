import {
  DEFAULT_BEATS_PER_BAR,
  DEFAULT_OUTLIER_PCT_THRESHOLD,
  DEFAULT_OUTLIER_THRESHOLD_MS,
  normalizeZero,
} from './quantizer';
import type { QuantizedHit } from './types';

export const UNWRAP_MAX_PCT = 90;
export const UNWRAP_ANCHOR_WEIGHT = 1.2;
export const UNWRAP_SHIFT_PENALTY = 0.08;
export const UNWRAP_DENSE_SUBDIV_MS = 95;
export const UNWRAP_MAX_GAP_BEATS = 2.5;
export const UNWRAP_PROX_WEIGHT = 2.6;
export const UNWRAP_PROX_DECAY_BEATS = 0.85;
export const UNWRAP_CHORD_GAP_MS = 32;
export const UNWRAP_CHORD_SPLIT_PENALTY = 1.6;
export const UNWRAP_COLLISION_MIN_MS = 35;
export const UNWRAP_COLLISION_PENALTY = 1.8;

const SHIFTS: readonly (-1 | 0 | 1)[] = [-1, 0, 1];
const ZERO_SHIFT_INDEX = 1;

export interface PhaseUnwrapOptions {
  readonly beatsPerBar?: number;
  readonly outlierThresholdMs?: number;
}

function padKey(qHit: QuantizedHit): string {
  return qHit.hit.articulationId ?? `note-${qHit.hit.midiNote}`;
}

function candidatePct(qHit: QuantizedHit, shift: -1 | 0 | 1): number {
  return qHit.errorPctOfSubdivision - shift * 100;
}

function unaryCost(qHit: QuantizedHit, shift: -1 | 0 | 1): number {
  const ep = candidatePct(qHit, shift);
  if (shift !== 0 && Math.abs(ep) > UNWRAP_MAX_PCT) {
    return Infinity;
  }
  const subScale = qHit.subdivisionDurationMs < UNWRAP_DENSE_SUBDIV_MS ? 1.5 : 1.0;
  const frac = ep / 100;
  return UNWRAP_ANCHOR_WEIGHT * frac * frac + (shift !== 0 ? UNWRAP_SHIFT_PENALTY * subScale : 0);
}

/**
 * 3-state Viterbi DP phase unwrapper over discrete grid shifts `s in {-1, 0, +1}`.
 * Combines local error smoothness, cross-limb chord cohesion, and same-pad non-flam
 * collision avoidance to recover intended grid slots when drifted hits cross ±50%.
 */
export function unwrapQuantizedHits(
  hits: readonly QuantizedHit[],
  options?: PhaseUnwrapOptions,
): QuantizedHit[] {
  if (hits.length < 2) {
    return hits.slice();
  }

  const safeBeatsPerBar =
    options?.beatsPerBar !== undefined &&
    Number.isFinite(options.beatsPerBar) &&
    options.beatsPerBar > 0
      ? options.beatsPerBar
      : DEFAULT_BEATS_PER_BAR;
  const outlierThresholdMs = options?.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS;

  const order = hits
    .map((qHit, originalIndex) => ({ qHit, originalIndex }))
    .sort(
      (a, b) =>
        a.qHit.hit.beatPosition - b.qHit.hit.beatPosition ||
        a.qHit.hit.timestampMs - b.qHit.hit.timestampMs,
    );

  const n = order.length;
  const kCount = SHIFTS.length;
  const dp: number[][] = Array.from({ length: n }, () => new Array<number>(kCount).fill(Infinity));
  const back: number[][] = Array.from({ length: n }, () =>
    new Array<number>(kCount).fill(ZERO_SHIFT_INDEX),
  );

  const firstItem = order[0];
  const firstDp = dp[0];
  if (firstItem && firstDp) {
    for (let k = 0; k < kCount; k += 1) {
      const shift = SHIFTS[k] ?? 0;
      firstDp[k] = unaryCost(firstItem.qHit, shift);
    }
  }

  for (let i = 1; i < n; i += 1) {
    const prevItem = order[i - 1];
    const curItem = order[i];
    const prevDp = dp[i - 1];
    const curDp = dp[i];
    const curBack = back[i];
    if (!prevItem || !curItem || !prevDp || !curDp || !curBack) continue;

    const prev = prevItem.qHit;
    const cur = curItem.qHit;
    const dtBeats = Math.max(0, cur.hit.beatPosition - prev.hit.beatPosition);
    const dtMs = Math.max(0, cur.hit.timestampMs - prev.hit.timestampMs);
    const proxWeight =
      dtBeats > UNWRAP_MAX_GAP_BEATS
        ? 0
        : UNWRAP_PROX_WEIGHT * Math.exp(-dtBeats / UNWRAP_PROX_DECAY_BEATS);
    const samePad = padKey(prev) === padKey(cur);
    const isCrossLimbChord = dtMs <= UNWRAP_CHORD_GAP_MS && !samePad;
    const isSamePadNonFlam = dtMs > UNWRAP_COLLISION_MIN_MS && samePad;

    for (let kc = 0; kc < kCount; kc += 1) {
      const sc = SHIFTS[kc] ?? 0;
      const u = unaryCost(cur, sc);
      if (!Number.isFinite(u)) continue;
      const epC = candidatePct(cur, sc);
      const gC = cur.gridIndex + sc;

      let bestCost = Infinity;
      let bestKp = ZERO_SHIFT_INDEX;
      for (let kp = 0; kp < kCount; kp += 1) {
        const prevCost = prevDp[kp] ?? Infinity;
        if (!Number.isFinite(prevCost)) continue;
        const sp = SHIFTS[kp] ?? 0;
        const epP = candidatePct(prev, sp);
        const gP = prev.gridIndex + sp;

        const dFrac = Math.abs(epC - epP) / 100;
        const smoothCost = proxWeight * (dFrac <= 0.6 ? dFrac * dFrac : 0.36 + 1.2 * (dFrac - 0.6));
        const chordCost = isCrossLimbChord && gC !== gP ? UNWRAP_CHORD_SPLIT_PENALTY : 0;
        const collisionCost = isSamePadNonFlam && gC === gP ? UNWRAP_COLLISION_PENALTY : 0;

        const total = prevCost + smoothCost + chordCost + collisionCost;
        if (total < bestCost) {
          bestCost = total;
          bestKp = kp;
        }
      }
      curDp[kc] = bestCost + u;
      curBack[kc] = bestKp;
    }
  }

  const chosenShifts = new Array<-1 | 0 | 1>(n).fill(0);
  const lastDp = dp[n - 1];
  let bestLastK = ZERO_SHIFT_INDEX;
  let bestLastCost = lastDp?.[ZERO_SHIFT_INDEX] ?? Infinity;
  if (lastDp) {
    for (let k = 0; k < kCount; k += 1) {
      const cost = lastDp[k] ?? Infinity;
      if (cost < bestLastCost) {
        bestLastCost = cost;
        bestLastK = k;
      }
    }
  }

  let curK = bestLastK;
  chosenShifts[n - 1] = SHIFTS[curK] ?? 0;
  for (let i = n - 1; i >= 1; i -= 1) {
    curK = back[i]?.[curK] ?? ZERO_SHIFT_INDEX;
    chosenShifts[i - 1] = SHIFTS[curK] ?? 0;
  }

  const output = hits.slice();
  for (let i = 0; i < n; i += 1) {
    const item = order[i];
    const shift = chosenShifts[i] ?? 0;
    if (!item || shift === 0) continue;

    const q = item.qHit;
    const beatDurationMs = q.subdivisionDurationMs * q.subdivision;
    const gridIndex = normalizeZero(q.gridIndex + shift);
    const gridBeatPosition = normalizeZero(gridIndex / q.subdivision);
    const errorBeats = q.hit.beatPosition - gridBeatPosition;
    const errorMs = normalizeZero(errorBeats * beatDurationMs);
    const errorPctOfSubdivision = normalizeZero(errorBeats * q.subdivision * 100);
    const barIndex = Math.floor(gridBeatPosition / safeBeatsPerBar);
    const isOutlier =
      Math.abs(errorMs) > outlierThresholdMs ||
      Math.abs(errorPctOfSubdivision) >= DEFAULT_OUTLIER_PCT_THRESHOLD;

    output[item.originalIndex] = {
      ...q,
      gridIndex,
      gridBeatPosition,
      errorBeats,
      errorMs,
      errorPctOfSubdivision,
      barIndex,
      isOutlier,
      unwrapShift: shift,
      rawGridIndex: q.gridIndex,
      rawErrorMs: q.errorMs,
    };
  }

  return output;
}
