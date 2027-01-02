import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import {
  classifyTimingZone,
  computeNiceAxisTicks,
  type MusicalBoundary,
  type TimingZone,
} from '../../core/timing';
import {
  getTimingZoneColor,
  readChartPalette,
  type HitStripPoint,
  type ResolvedChartPalette,
} from './themeColors';
import styles from './HitStripCanvas.module.css';

export interface HitStripLastReadout {
  readonly errorMs: number;
  readonly padLabel: string;
  readonly groupId: HitStripPoint['groupId'];
  readonly zone?: TimingZone;
}

export interface HitStripBeatSnapshot {
  readonly beatPosition: number;
  readonly beatDurationMs: number;
  readonly beatsPerBar: number;
  readonly isRunning: boolean;
}

export interface HitStripCanvasProps {
  readonly points: readonly HitStripPoint[];
  readonly isRunning: boolean;
  readonly windowMs?: number;
  readonly rangeMs?: number;
  readonly onTimeHalfWidthMs?: number;
  readonly adaptiveReference?: boolean;
  readonly pocketCenterMs?: number;
  readonly driftSteadyMsPerBar?: number;
  readonly boundaries?: readonly MusicalBoundary[];
  readonly getBeatAtTimeMs?: (perfMs: number) => HitStripBeatSnapshot | null;
  readonly getBeatPerfTimeMs?: (beatIndex: number) => number | null;
  readonly isBarDownbeat?: (beatIndex: number) => boolean;
  readonly fallbackBpm?: number;
  readonly fallbackBeatsPerBar?: number;
  readonly accentDownbeat?: boolean;
  readonly referenceTimeMs?: number | null;
  readonly lastHitReadout?: HitStripLastReadout | null;
}

interface RenderedHitMarker {
  readonly point: HitStripPoint;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

const DEFAULT_WINDOW_MS = 8000;
const DEFAULT_RANGE_MS = 50;
const IDLE_PAUSE_MS = 1000;
const HOVER_HIT_RADIUS_PX = 18;
const CLICK_HIT_RADIUS_PX = 24;
const PADDING_LEFT = 76;
const PADDING_RIGHT = 52;
const PADDING_TOP = 18;
const PADDING_BOTTOM = 18;

function formatSignedMs(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)} ms`;
}

function formatSignedPct(value: number): string {
  const rounded = Math.round(value);
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe}%`;
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  palette: ResolvedChartPalette,
  points: readonly HitStripPoint[],
  nowMs: number,
  windowMs: number,
  rangeMs: number,
  onTimeHalfWidthMs: number,
  adaptiveReference: boolean,
  pocketCenterMs: number,
  driftSteadyMsPerBar: number,
  boundaries: readonly MusicalBoundary[],
  beatSnapshot: HitStripBeatSnapshot | null,
  getBeatPerfTimeMs: ((beatIndex: number) => number | null) | undefined,
  isBarDownbeatFn: ((beatIndex: number) => boolean) | undefined,
  fallbackBpm: number,
  fallbackBeatsPerBar: number,
  accentDownbeat: boolean,
  activeHitId: number | null,
): RenderedHitMarker[] {
  const rendered: RenderedHitMarker[] = [];

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.bgInset;
  ctx.fillRect(0, 0, width, height);

  const plotLeft = PADDING_LEFT;
  const plotRight = Math.max(plotLeft + 20, width - PADDING_RIGHT);
  const plotWidth = plotRight - plotLeft;
  const plotTop = PADDING_TOP;
  const plotBottom = Math.max(plotTop + 20, height - PADDING_BOTTOM);
  const plotHeight = plotBottom - plotTop;
  const centerY = plotTop + plotHeight / 2;

  const yForError = (errorMs: number): number => {
    const clamped = Math.max(-rangeMs, Math.min(rangeMs, errorMs));
    // Positive (late) goes UP; negative (early) goes DOWN.
    return centerY - (clamped / rangeMs) * (plotHeight / 2);
  };

  // Pre-compute time window, beat anchor, and smoothed local-phase trend anchors so both
  // the adaptive pocket ribbon and the slope-colored trend curve share the exact same curve.
  const startMs = nowMs - windowMs;
  const hasLiveAnchor =
    beatSnapshot !== null &&
    Number.isFinite(beatSnapshot.beatDurationMs) &&
    beatSnapshot.beatDurationMs > 0 &&
    (beatSnapshot.isRunning || beatSnapshot.beatPosition !== 0);

  const trendBeatMs =
    hasLiveAnchor && beatSnapshot
      ? beatSnapshot.beatDurationMs
      : 60000 / (Number.isFinite(fallbackBpm) && fallbackBpm > 0 ? fallbackBpm : 120);
  const trendBeatsPerBar =
    hasLiveAnchor && beatSnapshot
      ? Math.max(1, beatSnapshot.beatsPerBar)
      : Math.max(1, fallbackBeatsPerBar);
  const trendBarMs = trendBeatMs * trendBeatsPerBar;
  const trendBucketMs = Math.max(350, trendBeatMs);
  const trendCandidates = points
    .filter((p) => p.timestampMs >= startMs - trendBucketMs && p.timestampMs <= nowMs + 100)
    .sort((a, b) => a.timestampMs - b.timestampMs);

  let smoothedTrend: Array<{ tsMs: number; errorMs: number }> = [];
  if (trendCandidates.length >= 4) {
    const firstTs = trendCandidates[0]!.timestampMs;
    const lastTs = trendCandidates[trendCandidates.length - 1]!.timestampMs;
    if (lastTs - firstTs >= Math.max(1500, trendBeatMs * 2)) {
      const buckets = new Map<number, { ts: number[]; err: number[] }>();
      for (const p of trendCandidates) {
        const key = Math.floor(p.timestampMs / trendBucketMs);
        const existing = buckets.get(key);
        if (existing) {
          existing.ts.push(p.timestampMs);
          existing.err.push(p.errorMs);
        } else {
          buckets.set(key, { ts: [p.timestampMs], err: [p.errorMs] });
        }
      }

      const medianVal = (vals: readonly number[]): number => {
        const s = [...vals].sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
      };

      const rawAnchors = Array.from(buckets.entries())
        .sort(([a], [b]) => a - b)
        .map(([, b]) => ({
          tsMs: medianVal(b.ts),
          errorMs: medianVal(b.err),
        }));

      if (rawAnchors.length >= 3) {
        smoothedTrend = rawAnchors.map((anchor, idx) => {
          if (idx === 0 || idx === rawAnchors.length - 1) return anchor;
          const prev = rawAnchors[idx - 1]!;
          const next = rawAnchors[idx + 1]!;
          return {
            tsMs: anchor.tsMs,
            errorMs: 0.25 * prev.errorMs + 0.5 * anchor.errorMs + 0.25 * next.errorMs,
          };
        });
      }
    }
  }

  // Sweet-spot pocket band (static around 0 ms in Click mode; follows observed phase in Adaptive mode).
  ctx.fillStyle = palette.timingBand;
  if (!adaptiveReference) {
    const bandTop = yForError(Math.min(onTimeHalfWidthMs, rangeMs));
    const bandBottom = yForError(-Math.min(onTimeHalfWidthMs, rangeMs));
    ctx.fillRect(plotLeft, bandTop, plotWidth, bandBottom - bandTop);
  } else if (smoothedTrend.length >= 3) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, plotTop, plotWidth, plotHeight);
    ctx.clip();

    const runs: Array<Array<{ tsMs: number; errorMs: number }>> = [];
    let currentRun: Array<{ tsMs: number; errorMs: number }> = [smoothedTrend[0]!];
    for (let i = 1; i < smoothedTrend.length; i += 1) {
      const prev = smoothedTrend[i - 1]!;
      const cur = smoothedTrend[i]!;
      if (cur.tsMs - prev.tsMs > trendBarMs * 1.5) {
        if (currentRun.length >= 2) runs.push(currentRun);
        currentRun = [cur];
      } else {
        currentRun.push(cur);
      }
    }
    if (currentRun.length >= 2) runs.push(currentRun);

    for (const run of runs) {
      ctx.beginPath();
      const first = run[0]!;
      ctx.moveTo(
        plotLeft + ((first.tsMs - startMs) / windowMs) * plotWidth,
        yForError(first.errorMs + onTimeHalfWidthMs),
      );
      for (let i = 1; i < run.length; i += 1) {
        const pt = run[i]!;
        ctx.lineTo(
          plotLeft + ((pt.tsMs - startMs) / windowMs) * plotWidth,
          yForError(pt.errorMs + onTimeHalfWidthMs),
        );
      }
      for (let i = run.length - 1; i >= 0; i -= 1) {
        const pt = run[i]!;
        ctx.lineTo(
          plotLeft + ((pt.tsMs - startMs) / windowMs) * plotWidth,
          yForError(pt.errorMs - onTimeHalfWidthMs),
        );
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  } else {
    const bandTop = yForError(pocketCenterMs + onTimeHalfWidthMs);
    const bandBottom = yForError(pocketCenterMs - onTimeHalfWidthMs);
    ctx.fillRect(plotLeft, bandTop, plotWidth, Math.max(0, bandBottom - bandTop));
  }

  // Horizontal musical subdivision boundaries (or fallback ±20/±40 ms guides).
  if (boundaries.length > 0) {
    ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const boundary of boundaries) {
      if (Math.abs(boundary.offsetMs) > rangeMs) continue;
      const y = Math.round(yForError(boundary.offsetMs)) + 0.5;
      const boundaryColor = boundary.offsetMs < 0 ? palette.timingEarly : palette.timingLate;
      ctx.strokeStyle = boundaryColor;
      ctx.globalAlpha = boundary.isSnapBoundary ? 0.92 : 0.75;
      ctx.lineWidth = boundary.isSnapBoundary ? 1.5 : 1.25;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = boundary.isSnapBoundary ? 0.95 : 0.85;
      ctx.fillStyle = boundaryColor;
      ctx.fillText(boundary.shortLabel, plotRight + 5, y);
      ctx.globalAlpha = 1;
    }
  } else {
    ctx.strokeStyle = palette.borderSubtle;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    for (const guide of [-40, -20, 20, 40]) {
      if (Math.abs(guide) >= rangeMs) continue;
      const y = Math.round(yForError(guide)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // Vertical beat gridlines scrolling left with time.
  if (hasLiveAnchor && beatSnapshot) {
    const safeBeatsPerBar = Math.max(1, beatSnapshot.beatsPerBar);
    const startBeat = Math.floor(beatSnapshot.beatPosition);
    for (let b = startBeat; ; b -= 1) {
      const mappedMs = getBeatPerfTimeMs ? getBeatPerfTimeMs(b) : null;
      const beatPerfMs =
        mappedMs !== null && Number.isFinite(mappedMs)
          ? mappedMs
          : nowMs - (beatSnapshot.beatPosition - b) * beatSnapshot.beatDurationMs;
      if (beatPerfMs < startMs) break;
      if (beatPerfMs > nowMs + 10) continue;
      const x = Math.round(plotLeft + ((beatPerfMs - startMs) / windowMs) * plotWidth) + 0.5;
      const isDownbeat =
        accentDownbeat &&
        (isBarDownbeatFn
          ? isBarDownbeatFn(b)
          : ((b % safeBeatsPerBar) + safeBeatsPerBar) % safeBeatsPerBar === 0);
      ctx.strokeStyle = isDownbeat ? palette.borderDefault : palette.borderSubtle;
      ctx.lineWidth = isDownbeat ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(x, plotTop);
      ctx.lineTo(x, plotBottom);
      ctx.stroke();
    }
  } else {
    const safeBpm = Number.isFinite(fallbackBpm) && fallbackBpm > 0 ? fallbackBpm : 120;
    const beatMs = 60000 / safeBpm;
    const safeBeatsPerBar = Math.max(1, fallbackBeatsPerBar);
    for (let idx = 0; ; idx += 1) {
      const beatPerfMs = nowMs - idx * beatMs;
      if (beatPerfMs < startMs) break;
      const x = Math.round(plotLeft + ((beatPerfMs - startMs) / windowMs) * plotWidth) + 0.5;
      const isDownbeat = accentDownbeat && idx % safeBeatsPerBar === 0;
      ctx.strokeStyle = isDownbeat ? palette.borderDefault : palette.borderSubtle;
      ctx.lineWidth = isDownbeat ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(x, plotTop);
      ctx.lineTo(x, plotBottom);
      ctx.stroke();
    }
  }

  // Zero line (on-time center).
  ctx.strokeStyle = palette.timingZeroLine;
  ctx.globalAlpha = 0.7;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(plotLeft, Math.round(centerY) + 0.5);
  ctx.lineTo(plotRight, Math.round(centerY) + 0.5);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Axis labels on left edge (round numbers matching histogram axis).
  const axisTicks = computeNiceAxisTicks(rangeMs);
  const maxAxisTick = axisTicks[axisTicks.length - 1] ?? Math.round(rangeMs);
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = palette.timingLate;
  ctx.fillText(`+${maxAxisTick}ms`, plotLeft - 8, yForError(maxAxisTick));
  ctx.fillStyle = palette.textMuted;
  ctx.fillText('0 ms', plotLeft - 8, centerY);
  ctx.fillStyle = palette.timingEarly;
  ctx.fillText(`-${maxAxisTick}ms`, plotLeft - 8, yForError(-maxAxisTick));

  // Subtle top/bottom captions.
  ctx.font = '600 9px -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillStyle = palette.textFaint;
  ctx.fillText('Late', plotLeft + 4, plotTop - 8);
  ctx.fillText('Early', plotLeft + 4, plotBottom + 9);

  // Draw visible hits (with smoothed local-phase drift trend curve behind them).
  ctx.save();
  ctx.beginPath();
  ctx.rect(plotLeft - 6, plotTop - 8, plotWidth + 12, plotHeight + 16);
  ctx.clip();

  if (smoothedTrend.length >= 3) {
    ctx.save();
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = 0.72;
    for (let i = 1; i < smoothedTrend.length; i += 1) {
      const a = smoothedTrend[i - 1]!;
      const b = smoothedTrend[i]!;
      const dtMs = b.tsMs - a.tsMs;
      if (dtMs > trendBarMs * 1.5) continue;
      const slopeMsPerBar = ((b.errorMs - a.errorMs) / Math.max(100, dtMs)) * trendBarMs;
      ctx.strokeStyle =
        Math.abs(slopeMsPerBar) < driftSteadyMsPerBar
          ? palette.timingOnTime
          : slopeMsPerBar < 0
            ? palette.timingEarly
            : palette.timingLate;
      const xA = plotLeft + ((a.tsMs - startMs) / windowMs) * plotWidth;
      const xB = plotLeft + ((b.tsMs - startMs) / windowMs) * plotWidth;
      ctx.beginPath();
      ctx.moveTo(xA, yForError(a.errorMs));
      ctx.lineTo(xB, yForError(b.errorMs));
      ctx.stroke();
    }
    ctx.restore();
  }

  for (const point of points) {
    if (point.timestampMs < startMs || point.timestampMs > nowMs + 100) {
      continue;
    }
    const x = plotLeft + ((point.timestampMs - startMs) / windowMs) * plotWidth;
    const isClamped = Math.abs(point.errorMs) > rangeMs;
    const y = yForError(point.errorMs);
    const zoneColor = getTimingZoneColor(palette, point.zone);
    const groupColor = palette.groups[point.groupId];
    const radius = 4.5 + (Math.max(0, Math.min(127, point.velocity7)) / 127) * 3;
    const isSelected = activeHitId !== null && point.id === activeHitId;

    // Stem from 0 ms center line to hit point.
    ctx.strokeStyle = zoneColor;
    ctx.globalAlpha = isSelected ? 0.95 : 0.55;
    ctx.lineWidth = isSelected ? 2 : 1.5;
    ctx.beginPath();
    ctx.moveTo(x, centerY);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.globalAlpha = 1;

    if (isClamped) {
      // Hollow diamond for out-of-range outliers so they remain visible.
      const d = radius + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, y - d);
      ctx.lineTo(x + d, y);
      ctx.lineTo(x, y + d);
      ctx.lineTo(x - d, y);
      ctx.closePath();
      ctx.fillStyle = palette.bgInset;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = zoneColor;
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = zoneColor;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = groupColor;
      ctx.stroke();
    }

    if (isSelected) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 4, 0, Math.PI * 2);
      ctx.strokeStyle = palette.timingZeroLine;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    rendered.push({ point, x, y, radius });
  }

  ctx.restore();

  // Right playhead marker.
  ctx.strokeStyle = palette.borderDefault;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(plotRight + 0.5, plotTop);
  ctx.lineTo(plotRight + 0.5, plotBottom);
  ctx.stroke();

  return rendered;
}

function findNearestMarker(
  markers: readonly RenderedHitMarker[],
  x: number,
  y: number,
  maxDistPx: number,
): RenderedHitMarker | null {
  let best: RenderedHitMarker | null = null;
  let bestDistSq = maxDistPx * maxDistPx;
  for (const m of markers) {
    const dx = m.x - x;
    const dy = m.y - y;
    const distSq = dx * dx + dy * dy;
    if (distSq <= bestDistSq) {
      bestDistSq = distSq;
      best = m;
    }
  }
  return best;
}

export function HitStripCanvas({
  points,
  isRunning,
  windowMs = DEFAULT_WINDOW_MS,
  rangeMs = DEFAULT_RANGE_MS,
  onTimeHalfWidthMs = 10,
  adaptiveReference = false,
  pocketCenterMs = 0,
  driftSteadyMsPerBar = 5,
  boundaries = [],
  getBeatAtTimeMs,
  getBeatPerfTimeMs,
  isBarDownbeat,
  fallbackBpm = 120,
  fallbackBeatsPerBar = 4,
  accentDownbeat = false,
  referenceTimeMs = null,
  lastHitReadout = null,
}: HitStripCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const paletteRef = useRef<ResolvedChartPalette | null>(null);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const boundariesRef = useRef(boundaries);
  boundariesRef.current = boundaries;
  const getBeatRef = useRef(getBeatAtTimeMs);
  getBeatRef.current = getBeatAtTimeMs;
  const getBeatPerfTimeRef = useRef(getBeatPerfTimeMs);
  getBeatPerfTimeRef.current = getBeatPerfTimeMs;
  const isBarDownbeatRef = useRef(isBarDownbeat);
  isBarDownbeatRef.current = isBarDownbeat;
  const sizeRef = useRef({ width: 0, height: 0 });
  const referenceTimeRef = useRef(referenceTimeMs);
  referenceTimeRef.current = referenceTimeMs;
  const renderedMarkersRef = useRef<RenderedHitMarker[]>([]);

  const [hovered, setHovered] = useState<RenderedHitMarker | null>(null);
  const [pinned, setPinned] = useState<RenderedHitMarker | null>(null);
  const activeMarker = pinned ?? hovered;
  const activeHitIdRef = useRef<number | null>(null);
  activeHitIdRef.current = activeMarker?.point.id ?? null;

  useEffect(() => {
    if (!pinned) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pinned]);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const refreshPalette = () => {
      paletteRef.current = readChartPalette(host);
    };

    const resize = () => {
      const rect = host.getBoundingClientRect();
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      sizeRef.current = { width, height };
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const renderStatic = () => {
      const palette = paletteRef.current ?? readChartPalette(host);
      paletteRef.current = palette;
      const { width, height } = sizeRef.current;
      if (width <= 0 || height <= 0) return;

      const lastPoint = pointsRef.current[pointsRef.current.length - 1];
      const rawNowMs = referenceTimeRef.current ?? lastPoint?.timestampMs ?? performance.now();
      const nowMs = lastPoint
        ? Math.min(rawNowMs, lastPoint.timestampMs + IDLE_PAUSE_MS)
        : rawNowMs;
      const beatSnapshot = getBeatRef.current ? getBeatRef.current(nowMs) : null;
      renderedMarkersRef.current = drawFrame(
        ctx,
        width,
        height,
        palette,
        pointsRef.current,
        nowMs,
        windowMs,
        rangeMs,
        onTimeHalfWidthMs,
        adaptiveReference,
        pocketCenterMs,
        driftSteadyMsPerBar,
        boundariesRef.current,
        beatSnapshot,
        getBeatPerfTimeRef.current,
        isBarDownbeatRef.current,
        fallbackBpm,
        fallbackBeatsPerBar,
        accentDownbeat,
        activeHitIdRef.current,
      );
    };

    refreshPalette();
    resize();
    renderStatic();

    const resizeObserver = new ResizeObserver(() => {
      resize();
      if (!isRunning) {
        renderStatic();
      }
    });
    resizeObserver.observe(host);

    const themeObserver = new MutationObserver(() => {
      refreshPalette();
      if (!isRunning) {
        renderStatic();
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    let rafId: number | null = null;
    if (isRunning) {
      const tick = () => {
        const palette = paletteRef.current ?? readChartPalette(host);
        paletteRef.current = palette;
        const { width, height } = sizeRef.current;
        if (width > 0 && height > 0) {
          const lastPoint = pointsRef.current[pointsRef.current.length - 1];
          const rawNowMs = performance.now();
          const nowMs = lastPoint
            ? Math.min(rawNowMs, lastPoint.timestampMs + IDLE_PAUSE_MS)
            : rawNowMs;
          const beatSnapshot = getBeatRef.current ? getBeatRef.current(nowMs) : null;
          renderedMarkersRef.current = drawFrame(
            ctx,
            width,
            height,
            palette,
            pointsRef.current,
            nowMs,
            windowMs,
            rangeMs,
            onTimeHalfWidthMs,
            adaptiveReference,
            pocketCenterMs,
            driftSteadyMsPerBar,
            boundariesRef.current,
            beatSnapshot,
            getBeatPerfTimeRef.current,
            isBarDownbeatRef.current,
            fallbackBpm,
            fallbackBeatsPerBar,
            accentDownbeat,
            activeHitIdRef.current,
          );
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      resizeObserver.disconnect();
      themeObserver.disconnect();
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [
    isRunning,
    windowMs,
    rangeMs,
    onTimeHalfWidthMs,
    adaptiveReference,
    pocketCenterMs,
    driftSteadyMsPerBar,
    boundaries,
    fallbackBpm,
    fallbackBeatsPerBar,
    accentDownbeat,
    points,
    referenceTimeMs,
    activeMarker?.point.id,
  ]);

  const handlePointerMove = useCallback((e: PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== 'mouse') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const nearest = findNearestMarker(renderedMarkersRef.current, x, y, HOVER_HIT_RADIUS_PX);
    setHovered((prev) => (prev?.point.id === nearest?.point.id ? prev : nearest));
  }, []);

  const handlePointerLeave = useCallback(() => {
    setHovered(null);
  }, []);

  const handleClick = useCallback((e: MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const nearest = findNearestMarker(renderedMarkersRef.current, x, y, CLICK_HIT_RADIUS_PX);
    if (!nearest) {
      setPinned(null);
      return;
    }
    setPinned((prev) => (prev?.point.id === nearest.point.id ? null : nearest));
  }, []);

  const readoutZone = lastHitReadout
    ? (lastHitReadout.zone ?? classifyTimingZone(lastHitReadout.errorMs, onTimeHalfWidthMs))
    : null;
  const readoutToneClass =
    readoutZone === 'early'
      ? styles.readoutEarly
      : readoutZone === 'late'
        ? styles.readoutLate
        : styles.readoutOnTime;

  const tooltipZoneClass =
    activeMarker?.point.zone === 'early'
      ? styles.readoutEarly
      : activeMarker?.point.zone === 'late'
        ? styles.readoutLate
        : styles.readoutOnTime;

  const hostWidth = sizeRef.current.width;
  const hostHeight = sizeRef.current.height;
  const tooltipStyle = activeMarker
    ? {
        left:
          hostWidth > 0 && activeMarker.x > hostWidth * 0.62
            ? Math.max(8, activeMarker.x - 210)
            : Math.min(Math.max(8, hostWidth - 220), activeMarker.x + 14),
        top:
          hostHeight > 0 && activeMarker.y > hostHeight * 0.55
            ? Math.max(8, activeMarker.y - 86)
            : Math.min(Math.max(8, hostHeight - 92), activeMarker.y + 12),
      }
    : undefined;

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <span className={styles.title}>Live hit strip</span>

        <div className={styles.readout}>
          {lastHitReadout ? (
            <>
              <span className={styles.readoutPad}>{lastHitReadout.padLabel}</span>
              <span className={`${styles.readoutValue} ${readoutToneClass ?? ''}`}>
                {formatSignedMs(lastHitReadout.errorMs)}
              </span>
            </>
          ) : (
            <span className={styles.readoutIdle}>Waiting for hits…</span>
          )}
        </div>
      </div>

      <div ref={hostRef} className={styles.canvasHost}>
        <canvas
          ref={canvasRef}
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
          onClick={handleClick}
          className={`${styles.canvas} ${hovered ? styles.canvasInteractive : ''}`}
          role="img"
          aria-label="Live scrolling timing hit strip"
        />

        {activeMarker && (
          <div className={styles.tooltip} style={tooltipStyle}>
            <div className={styles.tooltipTop}>
              <span className={styles.tooltipPad}>{activeMarker.point.padLabel}</span>
              {activeMarker.point.isOutlier ? (
                <span className={styles.tooltipOutlier}>Outlier</span>
              ) : (
                <span className={styles.tooltipGroup}>{activeMarker.point.groupLabel}</span>
              )}
            </div>
            <div className={styles.tooltipErrorRow}>
              <span className={`${styles.tooltipError} ${tooltipZoneClass ?? ''}`}>
                {formatSignedMs(activeMarker.point.errorMs)}
              </span>
              <span className={styles.tooltipPct}>
                {formatSignedPct(activeMarker.point.errorPctOfSubdivision)} of grid
              </span>
            </div>
            <div className={styles.tooltipMeta}>
              vel {activeMarker.point.velocity7} · {activeMarker.point.bpmAtHit} bpm · beat{' '}
              {(Math.round(activeMarker.point.gridBeatPosition * 100) / 100).toString()}
            </div>
            {pinned && (
              <span className={styles.tooltipHint}>Pinned · click empty area to close</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
