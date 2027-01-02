import {
  DEFAULT_BEATS_PER_BAR,
  DEFAULT_OUTLIER_PCT_THRESHOLD,
  DEFAULT_OUTLIER_THRESHOLD_MS,
  normalizeZero,
} from './quantizer';
import type { BeatMeterMap, BeatTimeMap, QuantizedHit } from './types';

export const UNWRAP_MAX_PCT = 90;
export const UNWRAP_ANCHOR_WEIGHT = 1.2;
export const UNWRAP_SHIFT_PENALTY = 0.08;
export const UNWRAP_DENSE_SUBDIV_MS = 95;
export const UNWRAP_MAX_GAP_BEATS = 2.5;
export const UNWRAP_PROX_WEIGHT = 2.6;
export const UNWRAP_PROX_DECAY_BEATS = 0.85;
export const UNWRAP_CHORD_GAP_MS = 32;
export const UNWRAP_CHORD_SPLIT_PENALTY = 1.6;
export const UNWRAP_COLLISION_MIN_MS = 45;
export const UNWRAP_COLLISION_PENALTY = 1.8;
export const UNWRAP_MAX_ACTIVE_TAIL = 128;
export const DEFAULT_MIN_UNWRAP_VELOCITY = 8;

const SHIFTS: readonly (-1 | 0 | 1)[] = [-1, 0, 1];
const ZERO_SHIFT_INDEX = 1;

type DpRow = [number, number, number];
type BackRow = [number, number, number];

export interface PhaseUnwrapOptions {
  readonly beatsPerBar?: number;
  readonly outlierThresholdMs?: number;
  readonly outlierPctThreshold?: number;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly timeMap?: BeatTimeMap;
  readonly meterMap?: BeatMeterMap;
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

function initialDpRow(qHit: QuantizedHit): DpRow {
  return [unaryCost(qHit, -1), unaryCost(qHit, 0), unaryCost(qHit, 1)];
}

function computeTransitionStep(
  prev: QuantizedHit,
  cur: QuantizedHit,
  prevDp: readonly number[],
  collisionMinMs: number,
): { readonly dp: DpRow; readonly back: BackRow } {
  const dtBeats = Math.max(0, cur.hit.beatPosition - prev.hit.beatPosition);
  const dtMs = Math.max(0, cur.hit.timestampMs - prev.hit.timestampMs);
  const proxWeight =
    dtBeats > UNWRAP_MAX_GAP_BEATS
      ? 0
      : UNWRAP_PROX_WEIGHT * Math.exp(-dtBeats / UNWRAP_PROX_DECAY_BEATS);
  const samePad = padKey(prev) === padKey(cur);
  const isCrossLimbChord = dtMs <= UNWRAP_CHORD_GAP_MS && !samePad;
  const isSamePadNonFlam = dtMs > collisionMinMs && samePad;

  const dp: DpRow = [Infinity, Infinity, Infinity];
  const back: BackRow = [ZERO_SHIFT_INDEX, ZERO_SHIFT_INDEX, ZERO_SHIFT_INDEX];

  for (let kc = 0; kc < SHIFTS.length; kc += 1) {
    const sc = SHIFTS[kc] ?? 0;
    const u = unaryCost(cur, sc);
    if (!Number.isFinite(u)) continue;
    const epC = candidatePct(cur, sc);
    const gC = cur.gridIndex + sc;

    let bestCost = Infinity;
    let bestKp = ZERO_SHIFT_INDEX;
    for (let kp = 0; kp < SHIFTS.length; kp += 1) {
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
    dp[kc] = bestCost + u;
    back[kc] = bestKp;
  }

  return { dp, back };
}

function pickBestState(dpRow: readonly number[]): number {
  let bestK = ZERO_SHIFT_INDEX;
  let bestCost = dpRow[ZERO_SHIFT_INDEX] ?? Infinity;
  for (let k = 0; k < SHIFTS.length; k += 1) {
    const cost = dpRow[k] ?? Infinity;
    if (cost < bestCost) {
      bestCost = cost;
      bestK = k;
    }
  }
  return bestK;
}

function applyUnwrapShift(
  q: QuantizedHit,
  shift: -1 | 0 | 1,
  beatsPerBar: number,
  outlierThresholdMs: number,
  outlierPctThreshold: number,
  timeMap?: BeatTimeMap,
  meterMap?: BeatMeterMap,
): QuantizedHit {
  if (shift === 0) {
    return q;
  }
  const gridIndex = normalizeZero(q.gridIndex + shift);
  const gridBeatPosition = normalizeZero(gridIndex / q.subdivision);
  const errorBeats = q.hit.beatPosition - gridBeatPosition;
  const beatDurationMs = timeMap
    ? timeMap.getBeatDurationMsAtBeat(gridBeatPosition)
    : q.subdivisionDurationMs * q.subdivision;
  const subdivisionDurationMs = beatDurationMs / q.subdivision;
  const errorMs = normalizeZero(
    timeMap
      ? timeMap.getTimeMsForBeat(q.hit.beatPosition) - timeMap.getTimeMsForBeat(gridBeatPosition)
      : errorBeats * beatDurationMs,
  );
  const errorPctOfSubdivision = normalizeZero(
    timeMap
      ? subdivisionDurationMs > 0
        ? (errorMs / subdivisionDurationMs) * 100
        : 0
      : errorBeats * q.subdivision * 100,
  );
  const barIndex = meterMap
    ? meterMap.getBarIndexForBeat(gridBeatPosition)
    : Math.floor(gridBeatPosition / beatsPerBar);
  const isOutlier =
    Math.abs(errorMs) > outlierThresholdMs ||
    Math.abs(errorPctOfSubdivision) >= outlierPctThreshold;

  return {
    ...q,
    gridIndex,
    gridBeatPosition,
    errorBeats,
    errorMs,
    errorPctOfSubdivision,
    subdivisionDurationMs,
    barIndex,
    isOutlier,
    unwrapShift: shift,
    rawGridIndex: q.gridIndex,
    rawErrorMs: q.errorMs,
  };
}

function normalizeOptions(options?: PhaseUnwrapOptions): {
  readonly beatsPerBar: number;
  readonly outlierThresholdMs: number;
  readonly outlierPctThreshold: number;
  readonly minVelocity: number;
  readonly flamMaxGapMs: number;
  readonly timeMap?: BeatTimeMap;
  readonly meterMap?: BeatMeterMap;
} {
  const beatsPerBar =
    options?.beatsPerBar !== undefined &&
    Number.isFinite(options.beatsPerBar) &&
    options.beatsPerBar > 0
      ? options.beatsPerBar
      : DEFAULT_BEATS_PER_BAR;
  const outlierThresholdMs = options?.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS;
  const outlierPctThreshold = options?.outlierPctThreshold ?? DEFAULT_OUTLIER_PCT_THRESHOLD;
  const minVelocity =
    options?.minVelocity !== undefined && Number.isFinite(options.minVelocity)
      ? Math.max(0, options.minVelocity)
      : DEFAULT_MIN_UNWRAP_VELOCITY;
  const flamMaxGapMs =
    options?.flamMaxGapMs !== undefined && Number.isFinite(options.flamMaxGapMs)
      ? Math.max(0, options.flamMaxGapMs)
      : UNWRAP_COLLISION_MIN_MS;
  return {
    beatsPerBar,
    outlierThresholdMs,
    outlierPctThreshold,
    minVelocity,
    flamMaxGapMs,
    timeMap: options?.timeMap,
    meterMap: options?.meterMap,
  };
}

/**
 * 3-state Viterbi DP phase unwrapper over discrete grid shifts `s in {-1, 0, +1}`.
 * Combines local error smoothness, cross-limb chord cohesion, and same-pad non-flam
 * collision avoidance to recover intended grid slots when drifted hits cross ±50%.
 * Ultra-soft grazes below `minVelocity` are left unshifted (`s = 0`) and excluded
 * from DP transitions so crosstalk cannot pull neighboring real hits.
 */
export function unwrapQuantizedHits(
  hits: readonly QuantizedHit[],
  options?: PhaseUnwrapOptions,
): QuantizedHit[] {
  if (hits.length < 2) {
    return hits.slice();
  }

  const {
    beatsPerBar,
    outlierThresholdMs,
    outlierPctThreshold,
    minVelocity,
    flamMaxGapMs,
    timeMap,
    meterMap,
  } = normalizeOptions(options);

  const activeOrder = hits
    .map((qHit, originalIndex) => ({ qHit, originalIndex }))
    .filter((item) => item.qHit.hit.velocity7 >= minVelocity)
    .sort(
      (a, b) =>
        a.qHit.hit.beatPosition - b.qHit.hit.beatPosition ||
        a.qHit.hit.timestampMs - b.qHit.hit.timestampMs,
    );

  const n = activeOrder.length;
  if (n < 2) {
    return hits.slice();
  }
  const firstItem = activeOrder[0];
  if (!firstItem) {
    return hits.slice();
  }

  const dp: DpRow[] = new Array<DpRow>(n);
  const back: BackRow[] = new Array<BackRow>(n);
  dp[0] = initialDpRow(firstItem.qHit);
  back[0] = [ZERO_SHIFT_INDEX, ZERO_SHIFT_INDEX, ZERO_SHIFT_INDEX];

  for (let i = 1; i < n; i += 1) {
    const prevItem = activeOrder[i - 1];
    const curItem = activeOrder[i];
    const prevDp = dp[i - 1];
    if (!prevItem || !curItem || !prevDp) continue;

    const step = computeTransitionStep(prevItem.qHit, curItem.qHit, prevDp, flamMaxGapMs);
    dp[i] = step.dp;
    back[i] = step.back;
  }

  const lastDp = dp[n - 1];
  let curK = lastDp ? pickBestState(lastDp) : ZERO_SHIFT_INDEX;
  const chosenShifts = new Array<-1 | 0 | 1>(n).fill(0);
  chosenShifts[n - 1] = SHIFTS[curK] ?? 0;
  for (let i = n - 1; i >= 1; i -= 1) {
    curK = back[i]?.[curK] ?? ZERO_SHIFT_INDEX;
    chosenShifts[i - 1] = SHIFTS[curK] ?? 0;
  }

  const output = hits.slice();
  for (let i = 0; i < n; i += 1) {
    const item = activeOrder[i];
    const shift = chosenShifts[i] ?? 0;
    if (!item || shift === 0) continue;
    output[item.originalIndex] = applyUnwrapShift(
      item.qHit,
      shift,
      beatsPerBar,
      outlierThresholdMs,
      outlierPctThreshold,
      timeMap,
      meterMap,
    );
  }

  return output;
}

/**
 * Incremental 3-state Viterbi DP phase unwrapper for live sessions.
 * Uses exact Viterbi path coalescence to permanently freeze converged prefixes so incoming
 * hits run in O(1) amortized DP work instead of O(N) per hit (avoiding O(N^2) cumulative cost).
 * Falls back to a bounded prefix cut past `UNWRAP_MAX_ACTIVE_TAIL` and handles out-of-order
 * hits cleanly by rebuilding from sorted raw history.
 */
export class IncrementalPhaseUnwrapper {
  private readonly beatsPerBar: number;
  private readonly outlierThresholdMs: number;
  private readonly outlierPctThreshold: number;
  private readonly minVelocity: number;
  private readonly flamMaxGapMs: number;
  private readonly timeMap?: BeatTimeMap;
  private readonly meterMap?: BeatMeterMap;
  private seqCounter = 0;
  private frozenEntries: Array<{ seq: number; hit: QuantizedHit }> = [];
  private bypassedEntries: Array<{ seq: number; hit: QuantizedHit }> = [];
  private hasFrozenAnchor = false;
  private tailRaw: QuantizedHit[] = [];
  private tailSeq: number[] = [];
  private tailDp: DpRow[] = [];
  private tailBack: BackRow[] = [];
  private allRaw: QuantizedHit[] = [];
  private lastBeatPosition = -Infinity;
  private lastTimestampMs = -Infinity;

  constructor(options?: PhaseUnwrapOptions) {
    const normalized = normalizeOptions(options);
    this.beatsPerBar = normalized.beatsPerBar;
    this.outlierThresholdMs = normalized.outlierThresholdMs;
    this.outlierPctThreshold = normalized.outlierPctThreshold;
    this.minVelocity = normalized.minVelocity;
    this.flamMaxGapMs = normalized.flamMaxGapMs;
    this.timeMap = normalized.timeMap;
    this.meterMap = normalized.meterMap;
  }

  push(qHit: QuantizedHit): void {
    const isOutOfOrder =
      this.allRaw.length > 0 &&
      (qHit.hit.beatPosition < this.lastBeatPosition ||
        (qHit.hit.beatPosition === this.lastBeatPosition &&
          qHit.hit.timestampMs < this.lastTimestampMs));

    this.allRaw.push(qHit);
    if (isOutOfOrder) {
      this.rebuildFromAllRaw();
      return;
    }

    this.lastBeatPosition = qHit.hit.beatPosition;
    this.lastTimestampMs = qHit.hit.timestampMs;
    this.pushInOrder(qHit);
  }

  pushMany(qHits: readonly QuantizedHit[]): void {
    for (const qHit of qHits) {
      this.push(qHit);
    }
  }

  getHits(): QuantizedHit[] {
    if (this.tailRaw.length === 0 && this.bypassedEntries.length === 0) {
      return [];
    }

    const active: Array<{ seq: number; hit: QuantizedHit }> = this.frozenEntries.slice();
    if (this.tailRaw.length > 0) {
      const tailLen = this.tailRaw.length;
      const lastDp = this.tailDp[tailLen - 1];
      let curK = lastDp ? pickBestState(lastDp) : ZERO_SHIFT_INDEX;
      const states = new Array<number>(tailLen);
      states[tailLen - 1] = curK;
      for (let i = tailLen - 1; i >= 1; i -= 1) {
        curK = this.tailBack[i]?.[curK] ?? ZERO_SHIFT_INDEX;
        states[i - 1] = curK;
      }

      const startIdx = this.hasFrozenAnchor ? 1 : 0;
      for (let i = startIdx; i < tailLen; i += 1) {
        const q = this.tailRaw[i];
        const seq = this.tailSeq[i];
        if (!q || seq === undefined) continue;
        const shift = SHIFTS[states[i] ?? ZERO_SHIFT_INDEX] ?? 0;
        active.push({
          seq,
          hit: applyUnwrapShift(
            q,
            shift,
            this.beatsPerBar,
            this.outlierThresholdMs,
            this.outlierPctThreshold,
            this.timeMap,
            this.meterMap,
          ),
        });
      }
    }

    if (this.bypassedEntries.length === 0) {
      return active.map((entry) => entry.hit);
    }

    const merged: QuantizedHit[] = [];
    let a = 0;
    let b = 0;
    while (a < active.length && b < this.bypassedEntries.length) {
      const act = active[a]!;
      const byp = this.bypassedEntries[b]!;
      if (act.seq <= byp.seq) {
        merged.push(act.hit);
        a += 1;
      } else {
        merged.push(byp.hit);
        b += 1;
      }
    }
    while (a < active.length) {
      merged.push(active[a]!.hit);
      a += 1;
    }
    while (b < this.bypassedEntries.length) {
      merged.push(this.bypassedEntries[b]!.hit);
      b += 1;
    }
    return merged;
  }

  getFrozenCount(): number {
    return this.frozenEntries.length;
  }

  getActiveTailLength(): number {
    return this.hasFrozenAnchor ? Math.max(0, this.tailRaw.length - 1) : this.tailRaw.length;
  }

  reset(): void {
    this.seqCounter = 0;
    this.frozenEntries = [];
    this.bypassedEntries = [];
    this.hasFrozenAnchor = false;
    this.tailRaw = [];
    this.tailSeq = [];
    this.tailDp = [];
    this.tailBack = [];
    this.allRaw = [];
    this.lastBeatPosition = -Infinity;
    this.lastTimestampMs = -Infinity;
  }

  private rebuildFromAllRaw(): void {
    const sorted = this.allRaw
      .slice()
      .sort(
        (a, b) => a.hit.beatPosition - b.hit.beatPosition || a.hit.timestampMs - b.hit.timestampMs,
      );
    this.seqCounter = 0;
    this.frozenEntries = [];
    this.bypassedEntries = [];
    this.hasFrozenAnchor = false;
    this.tailRaw = [];
    this.tailSeq = [];
    this.tailDp = [];
    this.tailBack = [];
    this.allRaw = sorted;

    const last = sorted[sorted.length - 1];
    this.lastBeatPosition = last ? last.hit.beatPosition : -Infinity;
    this.lastTimestampMs = last ? last.hit.timestampMs : -Infinity;

    for (const qHit of sorted) {
      this.pushInOrder(qHit);
    }
  }

  private pushInOrder(qHit: QuantizedHit): void {
    const seq = this.seqCounter;
    this.seqCounter += 1;

    if (qHit.hit.velocity7 < this.minVelocity) {
      this.bypassedEntries.push({ seq, hit: qHit });
      return;
    }

    if (this.tailRaw.length === 0) {
      this.tailRaw.push(qHit);
      this.tailSeq.push(seq);
      this.tailDp.push(initialDpRow(qHit));
      this.tailBack.push([ZERO_SHIFT_INDEX, ZERO_SHIFT_INDEX, ZERO_SHIFT_INDEX]);
      return;
    }

    const prev = this.tailRaw[this.tailRaw.length - 1];
    const prevDp = this.tailDp[this.tailDp.length - 1];
    if (!prev || !prevDp) {
      return;
    }

    const step = computeTransitionStep(prev, qHit, prevDp, this.flamMaxGapMs);
    this.tailRaw.push(qHit);
    this.tailSeq.push(seq);
    this.tailDp.push(step.dp);
    this.tailBack.push(step.back);

    const active: number[] = [];
    for (let k = 0; k < SHIFTS.length; k += 1) {
      if (Number.isFinite(step.dp[k] ?? Infinity)) {
        active.push(k);
      }
    }
    if (active.length === 0) {
      return;
    }

    const ancestors = active.slice();
    let coalesceIdx = -1;
    let commonK = ZERO_SHIFT_INDEX;
    for (let i = this.tailRaw.length - 1; i >= 1; i -= 1) {
      const backRow = this.tailBack[i];
      if (!backRow) break;
      for (let a = 0; a < ancestors.length; a += 1) {
        const stateIdx = ancestors[a] ?? ZERO_SHIFT_INDEX;
        ancestors[a] = backRow[stateIdx] ?? ZERO_SHIFT_INDEX;
      }
      const firstAncestor = ancestors[0];
      if (firstAncestor !== undefined && ancestors.every((k) => k === firstAncestor)) {
        coalesceIdx = i - 1;
        commonK = firstAncestor;
        break;
      }
    }

    if (coalesceIdx > 0) {
      this.freezeExactAt(coalesceIdx, commonK);
      return;
    }

    if (this.tailRaw.length > UNWRAP_MAX_ACTIVE_TAIL) {
      this.freezeCappedTail();
    }
  }

  private freezeExactAt(coalesceIdx: number, commonK: number): void {
    const lockedStates = new Array<number>(coalesceIdx + 1);
    let curK = commonK;
    lockedStates[coalesceIdx] = curK;
    for (let i = coalesceIdx; i >= 1; i -= 1) {
      curK = this.tailBack[i]?.[curK] ?? ZERO_SHIFT_INDEX;
      lockedStates[i - 1] = curK;
    }

    const startIdx = this.hasFrozenAnchor ? 1 : 0;
    for (let j = startIdx; j <= coalesceIdx; j += 1) {
      const q = this.tailRaw[j];
      const seq = this.tailSeq[j];
      if (!q || seq === undefined) continue;
      const shift = SHIFTS[lockedStates[j] ?? ZERO_SHIFT_INDEX] ?? 0;
      this.frozenEntries.push({
        seq,
        hit: applyUnwrapShift(
          q,
          shift,
          this.beatsPerBar,
          this.outlierThresholdMs,
          this.outlierPctThreshold,
        ),
      });
    }
    this.hasFrozenAnchor = true;

    const offset = this.tailDp[coalesceIdx]?.[commonK] ?? 0;
    const nextRaw = this.tailRaw.slice(coalesceIdx);
    const nextSeq = this.tailSeq.slice(coalesceIdx);
    const nextDp = this.tailDp
      .slice(coalesceIdx)
      .map((row): DpRow => [
        Number.isFinite(row[0]) ? row[0] - offset : Infinity,
        Number.isFinite(row[1]) ? row[1] - offset : Infinity,
        Number.isFinite(row[2]) ? row[2] - offset : Infinity,
      ]);
    const nextBack = this.tailBack.slice(coalesceIdx);

    const anchorDp = nextDp[0];
    if (anchorDp) {
      anchorDp[0] = commonK === 0 ? 0 : Infinity;
      anchorDp[1] = commonK === 1 ? 0 : Infinity;
      anchorDp[2] = commonK === 2 ? 0 : Infinity;
    }
    const anchorBack = nextBack[0];
    if (anchorBack) {
      anchorBack[0] = commonK;
      anchorBack[1] = commonK;
      anchorBack[2] = commonK;
    }

    this.tailRaw = nextRaw;
    this.tailSeq = nextSeq;
    this.tailDp = nextDp;
    this.tailBack = nextBack;
  }

  private freezeCappedTail(): void {
    const tailLen = this.tailRaw.length;
    const cutIdx = tailLen - UNWRAP_MAX_ACTIVE_TAIL;
    if (cutIdx <= 0) {
      return;
    }

    const lastDp = this.tailDp[tailLen - 1];
    let curK = lastDp ? pickBestState(lastDp) : ZERO_SHIFT_INDEX;
    const bestStates = new Array<number>(tailLen);
    bestStates[tailLen - 1] = curK;
    for (let i = tailLen - 1; i >= 1; i -= 1) {
      curK = this.tailBack[i]?.[curK] ?? ZERO_SHIFT_INDEX;
      bestStates[i - 1] = curK;
    }

    const startIdx = this.hasFrozenAnchor ? 1 : 0;
    for (let j = startIdx; j <= cutIdx; j += 1) {
      const q = this.tailRaw[j];
      const seq = this.tailSeq[j];
      if (!q || seq === undefined) continue;
      const shift = SHIFTS[bestStates[j] ?? ZERO_SHIFT_INDEX] ?? 0;
      this.frozenEntries.push({
        seq,
        hit: applyUnwrapShift(
          q,
          shift,
          this.beatsPerBar,
          this.outlierThresholdMs,
          this.outlierPctThreshold,
        ),
      });
    }
    this.hasFrozenAnchor = true;

    const commonK = bestStates[cutIdx] ?? ZERO_SHIFT_INDEX;
    const remainingRaw = this.tailRaw.slice(cutIdx);
    const remainingSeq = this.tailSeq.slice(cutIdx);
    const anchorRaw = remainingRaw[0];
    const anchorSeq = remainingSeq[0];
    if (!anchorRaw || anchorSeq === undefined) {
      return;
    }

    this.tailRaw = [anchorRaw];
    this.tailSeq = [anchorSeq];
    this.tailDp = [
      [commonK === 0 ? 0 : Infinity, commonK === 1 ? 0 : Infinity, commonK === 2 ? 0 : Infinity],
    ];
    this.tailBack = [[commonK, commonK, commonK]];

    for (let i = 1; i < remainingRaw.length; i += 1) {
      const prev = this.tailRaw[this.tailRaw.length - 1];
      const cur = remainingRaw[i];
      const curSeq = remainingSeq[i];
      const prevDp = this.tailDp[this.tailDp.length - 1];
      if (!prev || !cur || curSeq === undefined || !prevDp) continue;
      const step = computeTransitionStep(prev, cur, prevDp, this.flamMaxGapMs);
      this.tailRaw.push(cur);
      this.tailSeq.push(curSeq);
      this.tailDp.push(step.dp);
      this.tailBack.push(step.back);
    }
  }
}
