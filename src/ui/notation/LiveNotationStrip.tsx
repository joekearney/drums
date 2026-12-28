import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TimeSignature } from '../../core/clock';
import { buildRollingNotationWindow, type DrumBar } from '../../core/notation';
import type { QuantizedHit, SubdivisionGrid } from '../../core/timing';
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
  readonly timeSignature: TimeSignature;
  readonly subdivision: SubdivisionGrid;
  readonly isRunning: boolean;
  readonly isCountingIn: boolean;
  readonly getTakeBeatAtTimeMs: (perfMs: number) => LiveNotationBeatSnapshot;
  readonly fallbackBpm: number;
}

const ACTIVE_BAR_THROTTLE_MS = 50;
const BARLINE_SETTLE_POLL_MS = 100;

function pickWindowBars(widthPx: number): 2 | 3 | 4 {
  if (widthPx >= 1024) return 4;
  if (widthPx >= 640) return 3;
  return 2;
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
  timeSignature,
  subdivision,
  isRunning,
  isCountingIn,
  getTakeBeatAtTimeMs,
  fallbackBpm,
}: LiveNotationStripProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const frozenCacheRef = useRef<Map<number, DrumBar>>(new Map());
  const cacheKeyRef = useRef<string>('');
  const geometriesRef = useRef<Map<number, BarMeasureGeometry>>(new Map());
  const playheadElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const hostWidthsRef = useRef<Map<number, number>>(new Map());
  const getBeatRef = useRef(getTakeBeatAtTimeMs);
  getBeatRef.current = getTakeBeatAtTimeMs;

  const [colorMode, setColorMode] = useState<NotationColorMode>('timing');
  const [windowBars, setWindowBars] = useState<2 | 3 | 4>(3);
  const [clockTick, setClockTick] = useState(0);
  const [throttledHits, setThrottledHits] = useState<readonly QuantizedHit[]>(hits);

  const lastHitFlushRef = useRef(0);
  const hitFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  const cacheKey = `${takeId}:${timeSignature.numerator}/${timeSignature.denominator}:${subdivision}`;
  if (cacheKeyRef.current !== cacheKey) {
    cacheKeyRef.current = cacheKey;
    frozenCacheRef.current.clear();
    geometriesRef.current.clear();
  }

  const rollingWindow = useMemo(() => {
    void clockTick;
    const snap = getBeatRef.current(performance.now());
    const beatDurationMs =
      snap.beatDurationMs > 0 ? snap.beatDurationMs : 60000 / Math.max(30, fallbackBpm);
    const windowResult = buildRollingNotationWindow(
      throttledHits,
      {
        timeSignature,
        subdivision,
        windowBars,
        currentTakeBeat: snap.takeBeatPosition,
        beatDurationMs,
        isRunning,
      },
      frozenCacheRef.current,
    );
    for (const slot of windowResult.slots) {
      if (slot.isFrozen && !frozenCacheRef.current.has(slot.barIndex)) {
        frozenCacheRef.current.set(slot.barIndex, slot.bar);
      }
    }
    return windowResult;
  }, [clockTick, fallbackBpm, isRunning, subdivision, throttledHits, timeSignature, windowBars]);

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

    if (!isRunning) {
      hideAll();
      return;
    }

    let rafId = 0;
    const tick = () => {
      const snap = getBeatRef.current(performance.now());
      const beatsPerBar = timeSignature.numerator;
      const inCountIn = snap.takeBeatPosition < 0;
      const targetBar = inCountIn ? 0 : Math.floor(snap.takeBeatPosition / beatsPerBar);
      const beatInBar = inCountIn ? 0 : snap.takeBeatPosition - targetBar * beatsPerBar;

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
        el.setAttribute('data-count-in', inCountIn ? 'true' : 'false');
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
  }, [isRunning, timeSignature.numerator]);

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
          <span className={styles.title}>Live sheet music</span>
          {isCountingIn && <span className={styles.countInBadge}>Count-in…</span>}
        </div>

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

      <div className={styles.sheet}>
        <div className={`${styles.grid} ${gridClass}`}>
          {rollingWindow.slots.map((slot, idx) => (
            <DrumBarSvg
              key={slot.barIndex}
              bar={slot.bar}
              colorMode={colorMode}
              showClef={idx === 0}
              showTimeSignature={idx === 0}
              isActiveBar={slot.isActive}
              isCountingIn={isCountingIn}
              compact
              showPlayheadLayer
              playheadRef={handlePlayheadRef}
              onGeometry={handleGeometry}
            />
          ))}
        </div>
      </div>
    </section>
  );
});
