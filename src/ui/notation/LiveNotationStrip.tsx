import { memo, useCallback, useEffect, useMemo, useRef, useState, type WheelEvent } from 'react';
import type { TimeSignature } from '../../core/clock';
import { buildRollingNotationWindow, isDenseNotationBar, type DrumBar } from '../../core/notation';
import { classifyTimingZone, type QuantizedHit, type SubdivisionGrid } from '../../core/timing';
import { DrumBarSvg, type BarMeasureGeometry, type NotationColorMode } from './DrumBarSvg';
import styles from './LiveNotationStrip.module.css';

export interface LiveNotationBeatSnapshot {
  readonly takeBeatPosition: number;
  readonly beatDurationMs: number;
  readonly beatsPerBar: number;
  readonly isRunning: boolean;
}

export interface LiveNotationStripProps {
  readonly hits: readonly QuantizedHit[];
  readonly takeId: string;
  readonly beatMapKey?: string | null;
  readonly timeSignature: TimeSignature;
  readonly getTimeSignatureForBar?: (barIndex: number) => TimeSignature;
  readonly getBarStartBeat?: (barIndex: number) => number;
  readonly getBarIndexForBeat?: (beatPosition: number) => number;
  readonly subdivision: SubdivisionGrid;
  readonly isRunning: boolean;
  readonly isCountingIn: boolean;
  readonly driftTolerant?: boolean;
  readonly minVelocity?: number;
  readonly flamMaxGapMs?: number;
  readonly onTimeHalfWidthMs?: number;
  readonly outlierThresholdMs?: number;
  readonly outlierPctThreshold?: number;
  readonly getTakeBeatAtTimeMs: (perfMs: number) => LiveNotationBeatSnapshot;
  readonly fallbackBpm: number;
}

const ACTIVE_BAR_THROTTLE_MS = 50;
const BARLINE_SETTLE_POLL_MS = 100;
const IDLE_PAUSE_MS = 1000;
const WHEEL_STEP_THRESHOLD_PX = 40;

function pickWindowBars(widthPx: number): 2 | 3 | 4 {
  if (widthPx >= 1024) return 4;
  if (widthPx >= 640) return 3;
  return 2;
}

function formatSigned(value: number, suffix: string): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}${suffix}`;
}

function formatBeatInBar(gridBeatPosition: number, beatsPerBar: number): string {
  const wrapped = ((gridBeatPosition % beatsPerBar) + beatsPerBar) % beatsPerBar;
  return (wrapped + 1).toFixed(2);
}

function interpolateBeatX(geometry: BarMeasureGeometry, beatInBar: number): number {
  const anchors = geometry.beatAnchorsX;
  const maxBeat = anchors.length - 1;
  if (maxBeat <= 0) return geometry.noteStartX;
  const clamped = Math.max(0, Math.min(maxBeat, beatInBar));
  const lo = Math.floor(clamped);
  const hi = Math.min(maxBeat, lo + 1);
  const loX = anchors[lo] ?? geometry.noteStartX;
  const hiX = anchors[hi] ?? geometry.noteEndX;
  return loX + (hiX - loX) * (clamped - lo);
}

export const LiveNotationStrip = memo(function LiveNotationStrip({
  hits,
  takeId,
  beatMapKey = null,
  timeSignature,
  getTimeSignatureForBar,
  getBarStartBeat,
  getBarIndexForBeat,
  subdivision,
  isRunning,
  isCountingIn,
  driftTolerant = true,
  minVelocity = 8,
  flamMaxGapMs = 45,
  onTimeHalfWidthMs = 10,
  outlierThresholdMs,
  outlierPctThreshold,
  getTakeBeatAtTimeMs,
  fallbackBpm,
}: LiveNotationStripProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const frozenCacheRef = useRef<Map<number, DrumBar>>(new Map());
  const cacheKeyRef = useRef<string>('');
  const geometriesRef = useRef<Map<number, BarMeasureGeometry>>(new Map());
  const playheadElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const hostWidthsRef = useRef<Map<number, number>>(new Map());
  const wheelAccumRef = useRef(0);
  const getBeatRef = useRef(getTakeBeatAtTimeMs);
  getBeatRef.current = getTakeBeatAtTimeMs;
  const isCountingInRef = useRef(isCountingIn);
  isCountingInRef.current = isCountingIn;

  const [colorMode, setColorMode] = useState<NotationColorMode>('timing');
  const [windowBars, setWindowBars] = useState<2 | 3 | 4>(3);
  const [clockTick, setClockTick] = useState(0);
  const [manualStartBar, setManualStartBar] = useState<number | null>(null);
  const [inspectedBarIndex, setInspectedBarIndex] = useState<number | null>(null);
  const [throttledHits, setThrottledHits] = useState<readonly QuantizedHit[]>(hits);

  const lastHitTsMs = hits.length > 0 ? (hits[hits.length - 1]?.hit.timestampMs ?? null) : null;
  const lastHitTsRef = useRef<number | null>(lastHitTsMs);
  lastHitTsRef.current = lastHitTsMs;

  const lastHitFlushRef = useRef(0);
  const hitFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset manual history scroll and open bar drawer whenever a new take begins.
  useEffect(() => {
    setManualStartBar(null);
    setInspectedBarIndex(null);
  }, [takeId]);

  // Coalesce rapid incoming fill hits to ~50 ms so active-bar re-engraving stays smooth.
  useEffect(() => {
    const now = performance.now();
    const elapsed = now - lastHitFlushRef.current;
    if (!isRunning || elapsed >= ACTIVE_BAR_THROTTLE_MS) {
      if (hitFlushTimerRef.current !== null) {
        clearTimeout(hitFlushTimerRef.current);
        hitFlushTimerRef.current = null;
      }
      lastHitFlushRef.current = now;
      setThrottledHits(hits);
      return;
    }
    if (hitFlushTimerRef.current === null) {
      hitFlushTimerRef.current = setTimeout(() => {
        hitFlushTimerRef.current = null;
        lastHitFlushRef.current = performance.now();
        setThrottledHits(hits);
      }, ACTIVE_BAR_THROTTLE_MS - elapsed);
    }
  }, [hits, isRunning]);

  useEffect(() => {
    return () => {
      if (hitFlushTimerRef.current !== null) {
        clearTimeout(hitFlushTimerRef.current);
      }
    };
  }, []);

  // Responsive bar window count (2 portrait/narrow, 3 tablet, 4 desktop).
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setWindowBars(pickWindowBars(el.clientWidth));
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const next = pickWindowBars(entry.contentRect.width);
      setWindowBars((prev) => (prev === next ? prev : next));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Periodic low-frequency tick while running so completed bars settle & freeze ~150 ms after barlines.
  useEffect(() => {
    if (!isRunning) return;
    const id = setInterval(() => {
      setClockTick((t) => t + 1);
    }, BARLINE_SETTLE_POLL_MS);
    return () => clearInterval(id);
  }, [isRunning]);

  const cacheKey = `${takeId}:${beatMapKey ?? ''}:${timeSignature.numerator}/${timeSignature.denominator}:${subdivision}:${driftTolerant ? 'dt' : 'raw'}:${minVelocity}:${flamMaxGapMs}:${onTimeHalfWidthMs}:${outlierThresholdMs ?? ''}:${outlierPctThreshold ?? ''}`;
  if (cacheKeyRef.current !== cacheKey) {
    cacheKeyRef.current = cacheKey;
    frozenCacheRef.current.clear();
    geometriesRef.current.clear();
  }

  const { rollingWindow, isIdlePaused } = useMemo(() => {
    void clockTick;
    const rawNowMs = performance.now();
    const lastTs =
      throttledHits.length > 0
        ? (throttledHits[throttledHits.length - 1]?.hit.timestampMs ?? null)
        : null;

    let idlePaused = false;
    let effectiveNowMs = rawNowMs;
    if (isRunning && !isCountingIn) {
      if (lastTs === null) {
        idlePaused = true;
      } else if (rawNowMs > lastTs + IDLE_PAUSE_MS) {
        idlePaused = true;
        effectiveNowMs = lastTs + IDLE_PAUSE_MS;
      }
    }

    const snap = getBeatRef.current(effectiveNowMs);
    const effectiveBeat = isRunning && !isCountingIn && lastTs === null ? 0 : snap.takeBeatPosition;
    const beatDurationMs =
      snap.beatDurationMs > 0 ? snap.beatDurationMs : 60000 / Math.max(30, fallbackBpm);

    const windowResult = buildRollingNotationWindow(
      throttledHits,
      {
        timeSignature,
        subdivision,
        windowBars,
        currentTakeBeat: effectiveBeat,
        beatDurationMs,
        isRunning,
        driftTolerant,
        minVelocity,
        flamMaxGapMs,
        onTimeHalfWidthMs,
        outlierThresholdMs,
        outlierPctThreshold,
        startBarOverride: manualStartBar,
        getTimeSignatureForBar,
        getBarStartBeat,
        getBarIndexForBeat,
      },
      frozenCacheRef.current,
    );
    for (const slot of windowResult.slots) {
      if (slot.isFrozen && !frozenCacheRef.current.has(slot.barIndex)) {
        frozenCacheRef.current.set(slot.barIndex, slot.bar);
      }
    }
    return { rollingWindow: windowResult, isIdlePaused: idlePaused };
  }, [
    clockTick,
    driftTolerant,
    fallbackBpm,
    flamMaxGapMs,
    getBarIndexForBeat,
    getBarStartBeat,
    getTimeSignatureForBar,
    isCountingIn,
    isRunning,
    manualStartBar,
    minVelocity,
    onTimeHalfWidthMs,
    outlierPctThreshold,
    outlierThresholdMs,
    subdivision,
    throttledHits,
    timeSignature,
    windowBars,
  ]);

  const handleGeometry = useCallback((geometry: BarMeasureGeometry) => {
    geometriesRef.current.set(geometry.barIndex, geometry);
    const playheadEl = playheadElsRef.current.get(geometry.barIndex);
    if (playheadEl?.parentElement) {
      hostWidthsRef.current.set(geometry.barIndex, playheadEl.parentElement.clientWidth);
    }
  }, []);

  const handlePlayheadRef = useCallback((barIndex: number, el: HTMLDivElement | null) => {
    if (el) {
      playheadElsRef.current.set(barIndex, el);
      hostWidthsRef.current.set(barIndex, el.parentElement?.clientWidth ?? 0);
    } else {
      playheadElsRef.current.delete(barIndex);
      hostWidthsRef.current.delete(barIndex);
    }
  }, []);

  // Refresh cached playhead parent widths on window resize.
  useEffect(() => {
    const updateWidths = () => {
      for (const [barIndex, el] of playheadElsRef.current.entries()) {
        hostWidthsRef.current.set(barIndex, el.parentElement?.clientWidth ?? 0);
      }
    };
    window.addEventListener('resize', updateWidths);
    return () => window.removeEventListener('resize', updateWidths);
  }, [rollingWindow.slots]);

  // 60 fps GPU-composited beat playhead driven directly via requestAnimationFrame (zero React churn).
  useEffect(() => {
    const hideAll = () => {
      for (const el of playheadElsRef.current.values()) {
        el.style.opacity = '0';
      }
    };

    if (!isRunning || !rollingWindow.isFollowingLive) {
      hideAll();
      return;
    }

    let rafId = 0;
    const tick = () => {
      const nowMs = performance.now();
      const lastTs = lastHitTsRef.current;
      const inCountIn = isCountingInRef.current;

      if (!inCountIn && (lastTs === null || nowMs > lastTs + IDLE_PAUSE_MS)) {
        hideAll();
        rafId = requestAnimationFrame(tick);
        return;
      }

      const snap = getBeatRef.current(nowMs);
      const beatsPerBar = timeSignature.numerator;
      const countInBeat = snap.takeBeatPosition < 0 || inCountIn;
      const targetBar = countInBeat
        ? 0
        : getBarIndexForBeat
          ? getBarIndexForBeat(snap.takeBeatPosition)
          : Math.floor(snap.takeBeatPosition / beatsPerBar);
      const barStartBeat = getBarStartBeat ? getBarStartBeat(targetBar) : targetBar * beatsPerBar;
      const beatInBar = countInBeat ? 0 : snap.takeBeatPosition - barStartBeat;

      for (const [barIndex, el] of playheadElsRef.current.entries()) {
        if (barIndex !== targetBar) {
          if (el.style.opacity !== '0') el.style.opacity = '0';
          continue;
        }
        const geom = geometriesRef.current.get(barIndex);
        if (!geom || geom.viewBoxWidth <= 0) {
          if (el.style.opacity !== '0') el.style.opacity = '0';
          continue;
        }
        const svgX = interpolateBeatX(geom, beatInBar);
        const liveWidth = el.parentElement?.clientWidth ?? 0;
        const hostWidth = liveWidth > 0 ? liveWidth : (hostWidthsRef.current.get(barIndex) ?? 0);
        if (liveWidth > 0) hostWidthsRef.current.set(barIndex, liveWidth);
        const px = (svgX / geom.viewBoxWidth) * hostWidth;
        el.setAttribute('data-count-in', countInBeat ? 'true' : 'false');
        el.style.transform = `translate3d(${px.toFixed(1)}px, 0, 0)`;
        if (el.style.opacity !== '1') el.style.opacity = '1';
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      hideAll();
    };
  }, [getBarIndexForBeat, getBarStartBeat, isRunning, rollingWindow.isFollowingLive, timeSignature.numerator]);

  const stepBars = useCallback(
    (delta: number) => {
      const next = Math.max(
        0,
        Math.min(rollingWindow.maxStartBarIndex, rollingWindow.startBarIndex + delta),
      );
      if (delta > 0 && next >= rollingWindow.maxStartBarIndex) {
        setManualStartBar(null);
      } else {
        setManualStartBar(next);
      }
    },
    [rollingWindow.maxStartBarIndex, rollingWindow.startBarIndex],
  );

  const handleSheetWheel = useCallback(
    (e: WheelEvent<HTMLDivElement>) => {
      if (rollingWindow.maxStartBarIndex <= 0) return;
      const isHorizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (!isHorizontal && !e.shiftKey) return;
      e.preventDefault();
      const delta = isHorizontal ? e.deltaX : e.deltaY;
      wheelAccumRef.current += delta;
      if (Math.abs(wheelAccumRef.current) >= WHEEL_STEP_THRESHOLD_PX) {
        const steps = Math.trunc(wheelAccumRef.current / WHEEL_STEP_THRESHOLD_PX);
        wheelAccumRef.current -= steps * WHEEL_STEP_THRESHOLD_PX;
        stepBars(steps);
      }
    },
    [rollingWindow.maxStartBarIndex, stepBars],
  );

  const handleSelectBar = useCallback((barIndex: number) => {
    setInspectedBarIndex((prev) => (prev === barIndex ? null : barIndex));
  }, []);

  const inspectedBarHits = useMemo(() => {
    if (inspectedBarIndex === null) return [];
    return hits
      .filter((h) => h.barIndex === inspectedBarIndex)
      .sort((a, b) => a.hit.beatPosition - b.hit.beatPosition);
  }, [hits, inspectedBarIndex]);

  const canScroll = rollingWindow.maxStartBarIndex > 0 || !rollingWindow.isFollowingLive;
  const visibleStart = rollingWindow.startBarIndex + 1;
  const visibleEnd = rollingWindow.startBarIndex + rollingWindow.slots.length;

  const hasDenseBars = rollingWindow.slots.some((s) => isDenseNotationBar(s.bar));
  const gridClass =
    windowBars === 4 ? styles.grid4 : windowBars === 3 ? styles.grid3 : styles.grid2;

  return (
    <section
      ref={containerRef}
      className={styles.panel}
      aria-label="Live played-rhythm drum notation"
    >
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <span className={styles.title}>Transcription</span>
          {isCountingIn && <span className={styles.countInBadge}>Count-in…</span>}
          {!isCountingIn && !rollingWindow.isFollowingLive && (
            <span className={styles.historyBadge}>History</span>
          )}
          {isRunning &&
            !isCountingIn &&
            rollingWindow.isFollowingLive &&
            isIdlePaused &&
            lastHitTsMs !== null && <span className={styles.pausedBadge}>Paused</span>}
        </div>

        <div className={styles.headerControls}>
          {canScroll && (
            <div className={styles.scrollGroup} role="group" aria-label="Scroll notation bars">
              <button
                type="button"
                aria-label="Previous bar"
                disabled={rollingWindow.startBarIndex <= 0}
                onClick={() => stepBars(-1)}
                className={styles.navBtn}
              >
                ‹
              </button>
              <span className={styles.rangeLabel}>
                Bars {visibleStart}–{visibleEnd}
              </span>
              <button
                type="button"
                aria-label="Next bar"
                disabled={rollingWindow.isFollowingLive}
                onClick={() => stepBars(1)}
                className={styles.navBtn}
              >
                ›
              </button>
              {!rollingWindow.isFollowingLive && (
                <button
                  type="button"
                  onClick={() => setManualStartBar(null)}
                  className={styles.liveBtn}
                >
                  {isRunning ? 'Live' : 'Latest'}
                </button>
              )}
            </div>
          )}

          <div className={styles.segmented} role="group" aria-label="Live notation note colours">
            <button
              type="button"
              aria-pressed={colorMode === 'timing'}
              onClick={() => setColorMode('timing')}
              className={`${styles.segBtn} ${colorMode === 'timing' ? styles.segBtnActive : ''}`}
            >
              Timing colours
            </button>
            <button
              type="button"
              aria-pressed={colorMode === 'monochrome'}
              onClick={() => setColorMode('monochrome')}
              className={`${styles.segBtn} ${colorMode === 'monochrome' ? styles.segBtnActive : ''}`}
            >
              Monochrome
            </button>
          </div>
        </div>
      </div>

      <div className={styles.sheet} onWheel={handleSheetWheel}>
        <div className={`${styles.grid} ${gridClass}`}>
          {rollingWindow.slots.map((slot, idx) => (
            <DrumBarSvg
              key={slot.barIndex}
              bar={slot.bar}
              colorMode={colorMode}
              showClef={idx === 0}
              showTimeSignature={idx === 0}
              isSelected={inspectedBarIndex === slot.barIndex}
              isActiveBar={slot.isActive && !isIdlePaused && rollingWindow.isFollowingLive}
              isCountingIn={isCountingIn}
              compact
              svgWidth={hasDenseBars ? 350 : undefined}
              showPlayheadLayer
              playheadRef={handlePlayheadRef}
              onGeometry={handleGeometry}
              onSelectBar={handleSelectBar}
            />
          ))}
        </div>
      </div>

      {inspectedBarIndex !== null && (
        <div
          className={styles.inspectDrawer}
          role="region"
          aria-label={`Bar ${inspectedBarIndex + 1} raw hits`}
        >
          <div className={styles.inspectHeader}>
            <span className={styles.inspectTitle}>
              Bar {inspectedBarIndex + 1} raw hits ({inspectedBarHits.length})
            </span>
            <button
              type="button"
              onClick={() => setInspectedBarIndex(null)}
              className={styles.inspectCloseBtn}
            >
              Close
            </button>
          </div>
          {inspectedBarHits.length === 0 ? (
            <div className={styles.inspectEmpty}>
              No hits recorded in Bar {inspectedBarIndex + 1}.
            </div>
          ) : (
            <div className={styles.inspectTableWrap}>
              <table className={styles.inspectTable}>
                <thead>
                  <tr>
                    <th className={styles.inspectTh}>Beat</th>
                    <th className={styles.inspectTh}>Pad</th>
                    <th className={styles.inspectTh}>Error</th>
                    <th className={styles.inspectTh}>Vel</th>
                    <th className={styles.inspectTh}>Flag</th>
                  </tr>
                </thead>
                <tbody>
                  {inspectedBarHits.map((qHit, idx) => {
                    const zone = classifyTimingZone(qHit.errorMs, onTimeHalfWidthMs);
                    const errClass =
                      zone === 'early'
                        ? styles.errEarly
                        : zone === 'late'
                          ? styles.errLate
                          : styles.errOnTime;
                    return (
                      <tr key={`${qHit.hit.timestampMs}-${idx}`} className={styles.inspectTr}>
                        <td className={`${styles.inspectTd} ${styles.inspectMono}`}>
                          {formatBeatInBar(qHit.gridBeatPosition, timeSignature.numerator)}
                        </td>
                        <td className={styles.inspectTd}>
                          {qHit.hit.padLabel ?? `Note ${qHit.hit.midiNote}`}
                        </td>
                        <td className={`${styles.inspectTd} ${styles.inspectMono}`}>
                          <span className={errClass}>{formatSigned(qHit.errorMs, ' ms')}</span>{' '}
                          <span className={styles.errSub}>
                            ({formatSigned(qHit.errorPctOfSubdivision, '%')})
                          </span>
                        </td>
                        <td className={`${styles.inspectTd} ${styles.inspectMono}`}>
                          {qHit.hit.velocity7}
                        </td>
                        <td className={styles.inspectTd}>
                          {qHit.isOutlier && <span className={styles.outlierPill}>Outlier</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
});
