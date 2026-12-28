import { detectWrapAround, type QuantizedHit } from '../timing';
import { createEmptyTranscribedBar, transcribeSingleBar } from './transcriber';
import type {
  DrumBar,
  RollingNotationBarSlot,
  RollingNotationOptions,
  RollingNotationWindow,
} from './types';

export const DEFAULT_SETTLE_GRACE_MS = 150;

export interface RollingWindowBoundsInput extends Omit<
  RollingNotationOptions,
  'subdivision' | 'maxBarOutlierRatio'
> {
  readonly lastHitBarIndex?: number | null;
}

export interface RollingWindowBounds {
  readonly isCountingIn: boolean;
  readonly activeBarIndex: number;
  readonly startBarIndex: number;
  readonly windowBars: number;
  readonly frozenBeforeBarIndex: number;
}

/**
 * Computes which bars are visible, active, and eligible to freeze in a live rolling strip.
 * Applies a settling grace window (~150 ms) after each barline so slightly late end-of-bar
 * hits land cleanly in the completed bar before it freezes.
 */
export function computeRollingWindowBounds(input: RollingWindowBoundsInput): RollingWindowBounds {
  const beatsPerBar = input.timeSignature.numerator;
  const safeWindowBars = Math.max(1, Math.floor(input.windowBars));
  const settleGraceMs = input.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;

  if (!input.isRunning) {
    const activeBarIndex = Math.max(0, input.lastHitBarIndex ?? 0);
    const startBarIndex = Math.max(0, activeBarIndex - safeWindowBars + 1);
    return {
      isCountingIn: false,
      activeBarIndex,
      startBarIndex,
      windowBars: safeWindowBars,
      frozenBeforeBarIndex: startBarIndex + safeWindowBars,
    };
  }

  if (input.currentTakeBeat < 0) {
    return {
      isCountingIn: true,
      activeBarIndex: 0,
      startBarIndex: 0,
      windowBars: safeWindowBars,
      frozenBeforeBarIndex: 0,
    };
  }

  const activeBarIndex = Math.floor(input.currentTakeBeat / beatsPerBar);
  const beatWithinBar = input.currentTakeBeat - activeBarIndex * beatsPerBar;
  const msWithinBar =
    input.beatDurationMs > 0 && Number.isFinite(input.beatDurationMs)
      ? beatWithinBar * input.beatDurationMs
      : 0;
  const frozenBeforeBarIndex =
    msWithinBar + 1e-6 >= settleGraceMs ? activeBarIndex : Math.max(0, activeBarIndex - 1);
  const startBarIndex = Math.max(0, activeBarIndex - safeWindowBars + 1);

  return {
    isCountingIn: false,
    activeBarIndex,
    startBarIndex,
    windowBars: safeWindowBars,
    frozenBeforeBarIndex,
  };
}

/**
 * Partitions live quantized hits into a rolling window of `N` bars, reusing cached frozen
 * `DrumBar` instances so completed measures never re-engrave once settled.
 */
export function buildRollingNotationWindow(
  hits: readonly QuantizedHit[],
  options: RollingNotationOptions,
  frozenBarCache?: ReadonlyMap<number, DrumBar>,
): RollingNotationWindow {
  let lastHitBarIndex: number | null = null;
  for (const h of hits) {
    if (h.barIndex >= 0 && (lastHitBarIndex === null || h.barIndex > lastHitBarIndex)) {
      lastHitBarIndex = h.barIndex;
    }
  }

  const bounds = computeRollingWindowBounds({
    timeSignature: options.timeSignature,
    windowBars: options.windowBars,
    currentTakeBeat: options.currentTakeBeat,
    beatDurationMs: options.beatDurationMs,
    isRunning: options.isRunning,
    settleGraceMs: options.settleGraceMs,
    lastHitBarIndex,
  });

  const endBarExclusive = bounds.startBarIndex + bounds.windowBars;
  const hitsByBar = new Map<number, QuantizedHit[]>();
  for (const h of hits) {
    if (h.barIndex < bounds.startBarIndex || h.barIndex >= endBarExclusive) continue;
    const existing = hitsByBar.get(h.barIndex);
    if (existing) existing.push(h);
    else hitsByBar.set(h.barIndex, [h]);
  }

  const slots: RollingNotationBarSlot[] = [];
  for (let barIndex = bounds.startBarIndex; barIndex < endBarExclusive; barIndex += 1) {
    const isFrozen = barIndex < bounds.frozenBeforeBarIndex;
    const isActive =
      options.isRunning && !bounds.isCountingIn && barIndex === bounds.activeBarIndex;

    const cached = isFrozen ? frozenBarCache?.get(barIndex) : undefined;
    if (cached) {
      slots.push({ barIndex, isFrozen, isActive, bar: cached });
      continue;
    }

    const barHits = hitsByBar.get(barIndex) ?? [];
    let bar: DrumBar;
    if (barHits.length === 0) {
      bar = createEmptyTranscribedBar(barIndex, options.timeSignature, options.subdivision);
    } else {
      const wrapReport = detectWrapAround(barHits);
      bar = transcribeSingleBar(barIndex, barHits, {
        timeSignature: options.timeSignature,
        subdivision: options.subdivision,
        wrapReport,
        maxBarOutlierRatio: options.maxBarOutlierRatio,
      });
    }
    slots.push({ barIndex, isFrozen, isActive, bar });
  }

  return {
    ...bounds,
    slots,
  };
}
