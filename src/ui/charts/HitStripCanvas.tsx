import { useEffect, useRef } from 'react';
import type { InstrumentGroupId } from '../../core/kit';
import { classifyTimingZone, computeNiceAxisTicks, type MusicalBoundary } from '../../core/timing';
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
  readonly groupId: InstrumentGroupId;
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
  readonly boundaries?: readonly MusicalBoundary[];
  readonly getBeatAtTimeMs?: (perfMs: number) => HitStripBeatSnapshot | null;
  readonly fallbackBpm?: number;
  readonly fallbackBeatsPerBar?: number;
  readonly accentDownbeat?: boolean;
  readonly referenceTimeMs?: number | null;
  readonly lastHitReadout?: HitStripLastReadout | null;
}

const DEFAULT_WINDOW_MS = 8000;
const DEFAULT_RANGE_MS = 50;
const IDLE_PAUSE_MS = 1000;
const PADDING_LEFT = 76;
const PADDING_RIGHT = 52;
const PADDING_TOP = 18;
const PADDING_BOTTOM = 18;

function formatSignedMs(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)} ms`;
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
  boundaries: readonly MusicalBoundary[],
  beatSnapshot: HitStripBeatSnapshot | null,
  fallbackBpm: number,
  fallbackBeatsPerBar: number,
  accentDownbeat: boolean,
): void {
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

  // Sweet-spot ±10 ms band.
  const bandTop = yForError(Math.min(10, rangeMs));
  const bandBottom = yForError(-Math.min(10, rangeMs));
  ctx.fillStyle = palette.timingBand;
  ctx.fillRect(plotLeft, bandTop, plotWidth, bandBottom - bandTop);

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
      ctx.globalAlpha = boundary.isSnapBoundary ? 0.85 : 0.55;
      ctx.lineWidth = boundary.isSnapBoundary ? 1.25 : 1;
      ctx.setLineDash(boundary.isSnapBoundary ? [4, 3] : [3, 4]);
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = boundary.isSnapBoundary ? 0.95 : 0.7;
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
  const startMs = nowMs - windowMs;
  const hasLiveAnchor =
    beatSnapshot !== null &&
    Number.isFinite(beatSnapshot.beatDurationMs) &&
    beatSnapshot.beatDurationMs > 0 &&
    (beatSnapshot.isRunning || beatSnapshot.beatPosition !== 0);

  if (hasLiveAnchor && beatSnapshot) {
    const safeBeatsPerBar = Math.max(1, beatSnapshot.beatsPerBar);
    const startBeat = Math.floor(beatSnapshot.beatPosition);
    for (let b = startBeat; ; b -= 1) {
      const beatPerfMs = nowMs - (beatSnapshot.beatPosition - b) * beatSnapshot.beatDurationMs;
      if (beatPerfMs < startMs) break;
      if (beatPerfMs > nowMs + 10) continue;
      const x = Math.round(plotLeft + ((beatPerfMs - startMs) / windowMs) * plotWidth) + 0.5;
      const isDownbeat =
        accentDownbeat && ((b % safeBeatsPerBar) + safeBeatsPerBar) % safeBeatsPerBar === 0;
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
  ctx.fillText('LATE', plotLeft + 4, plotTop - 8);
  ctx.fillText('EARLY', plotLeft + 4, plotBottom + 9);

  // Draw visible hits.
  ctx.save();
  ctx.beginPath();
  ctx.rect(plotLeft - 6, plotTop - 8, plotWidth + 12, plotHeight + 16);
  ctx.clip();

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

    // Stem from 0 ms center line to hit point.
    ctx.strokeStyle = zoneColor;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.5;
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
  }

  ctx.restore();

  // Right playhead marker.
  ctx.strokeStyle = palette.borderDefault;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(plotRight + 0.5, plotTop);
  ctx.lineTo(plotRight + 0.5, plotBottom);
  ctx.stroke();
}

export function HitStripCanvas({
  points,
  isRunning,
  windowMs = DEFAULT_WINDOW_MS,
  rangeMs = DEFAULT_RANGE_MS,
  boundaries = [],
  getBeatAtTimeMs,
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
  const sizeRef = useRef({ width: 0, height: 0 });
  const referenceTimeRef = useRef(referenceTimeMs);
  referenceTimeRef.current = referenceTimeMs;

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
      drawFrame(
        ctx,
        width,
        height,
        palette,
        pointsRef.current,
        nowMs,
        windowMs,
        rangeMs,
        boundariesRef.current,
        beatSnapshot,
        fallbackBpm,
        fallbackBeatsPerBar,
        accentDownbeat,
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
          drawFrame(
            ctx,
            width,
            height,
            palette,
            pointsRef.current,
            nowMs,
            windowMs,
            rangeMs,
            boundariesRef.current,
            beatSnapshot,
            fallbackBpm,
            fallbackBeatsPerBar,
            accentDownbeat,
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
    boundaries,
    fallbackBpm,
    fallbackBeatsPerBar,
    accentDownbeat,
    points,
    referenceTimeMs,
  ]);

  const readoutZone = lastHitReadout ? classifyTimingZone(lastHitReadout.errorMs) : null;
  const readoutToneClass =
    readoutZone === 'early'
      ? styles.readoutEarly
      : readoutZone === 'late'
        ? styles.readoutLate
        : styles.readoutOnTime;

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <span className={styles.title}>Live Hit Strip</span>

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
          className={styles.canvas}
          role="img"
          aria-label="Live scrolling timing hit strip"
        />
      </div>
    </div>
  );
}
