import { useEffect, useRef, type MouseEvent, type WheelEvent } from 'react';
import type { BeatMapFlaggedRegion, BeatMapV1 } from '../../core/clock';
import { clampViewWindow, type ViewWindow } from '../../app/clickApprovalHelpers';

export interface WaveformBeatCanvasProps {
  readonly beatMap: BeatMapV1;
  readonly peaks: Int8Array | null;
  readonly visibleFlags: readonly BeatMapFlaggedRegion[];
  readonly activeFlagId: string | null;
  readonly viewWindow: ViewWindow;
  readonly playheadSec: number;
  readonly loopStartSec: number | null;
  readonly loopEndSec: number | null;
  readonly accentDownbeat: boolean;
  readonly pinMode: boolean;
  readonly onSeek: (timeSec: number) => void;
  readonly onToggleAnchor: (timeSec: number) => void;
  readonly onDeleteAnchor: (timeSec: number) => void;
  readonly onChangeViewWindow: (next: ViewWindow) => void;
}

const CANVAS_HEIGHT = 232;
const PAD_X = 12;
const SPARK_TOP = 14;
const SPARK_H = 44;
const WAVE_TOP = SPARK_TOP + SPARK_H + 20;
const AXIS_H = 22;

function formatAxisTime(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function readToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = style.getPropertyValue(name).trim();
  return val || fallback;
}

export function WaveformBeatCanvas({
  beatMap,
  peaks,
  visibleFlags,
  activeFlagId,
  viewWindow,
  playheadSec,
  loopStartSec,
  loopEndSec,
  accentDownbeat,
  pinMode,
  onSeek,
  onToggleAnchor,
  onDeleteAnchor,
  onChangeViewWindow,
}: WaveformBeatCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const themeVersionRef = useRef(0);

  const timeFromEvent = (ev: MouseEvent<HTMLCanvasElement>): number => {
    const canvas = canvasRef.current;
    if (!canvas) return 0;
    const rect = canvas.getBoundingClientRect();
    const plotW = Math.max(1, rect.width - PAD_X * 2);
    const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left - PAD_X) / plotW));
    const span = Math.max(1, viewWindow.endSec - viewWindow.startSec);
    return Math.max(0, Math.min(beatMap.durationSec, viewWindow.startSec + frac * span));
  };

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const draw = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.max(280, Math.floor(rect.width));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(CANVAS_HEIGHT * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${CANVAS_HEIGHT}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const cs = getComputedStyle(document.documentElement);
      const fg = readToken(cs, '--color-text-primary', 'currentColor');
      const muted = readToken(cs, '--color-text-muted', 'gray');
      const border = readToken(cs, '--color-border-subtle', 'gray');
      const accent = readToken(cs, '--color-accent', 'deepskyblue');
      const warning = readToken(cs, '--color-warning', 'orange');
      const success = readToken(cs, '--color-success', 'mediumseagreen');
      const custom = readToken(cs, '--color-custom', 'mediumpurple');

      ctx.clearRect(0, 0, width, CANVAS_HEIGHT);

      const waveH = CANVAS_HEIGHT - WAVE_TOP - AXIS_H;
      const waveMid = WAVE_TOP + waveH / 2;
      const plotW = width - PAD_X * 2;
      const span = Math.max(1, viewWindow.endSec - viewWindow.startSec);
      const xForTime = (t: number) => PAD_X + ((t - viewWindow.startSec) / span) * plotW;

      // Divider between BPM sparkline and waveform.
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD_X, WAVE_TOP - 8);
      ctx.lineTo(width - PAD_X, WAVE_TOP - 8);
      ctx.stroke();

      // Flagged regions shading.
      for (const flag of visibleFlags) {
        if (flag.endSec < viewWindow.startSec || flag.startSec > viewWindow.endSec) continue;
        const x1 = Math.max(PAD_X, xForTime(flag.startSec));
        const x2 = Math.min(width - PAD_X, xForTime(flag.endSec));
        ctx.save();
        ctx.fillStyle = flag.severity === 'info' ? muted : warning;
        ctx.globalAlpha = flag.id === activeFlagId ? 0.25 : 0.12;
        ctx.fillRect(x1, WAVE_TOP, Math.max(2, x2 - x1), waveH);
        ctx.restore();
      }

      // Loop region highlight.
      if (loopStartSec !== null && loopEndSec !== null && loopEndSec > loopStartSec) {
        const lx1 = Math.max(PAD_X, xForTime(loopStartSec));
        const lx2 = Math.min(width - PAD_X, xForTime(loopEndSec));
        if (lx2 > lx1) {
          ctx.save();
          ctx.fillStyle = accent;
          ctx.globalAlpha = 0.12;
          ctx.fillRect(lx1, SPARK_TOP, lx2 - lx1, CANVAS_HEIGHT - SPARK_TOP - AXIS_H);
          ctx.globalAlpha = 0.85;
          ctx.strokeStyle = accent;
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(lx1, SPARK_TOP, lx2 - lx1, CANVAS_HEIGHT - SPARK_TOP - AXIS_H);
          ctx.restore();
        }
      }

      // Top localBpmCurve1Hz sparkline.
      const curve = beatMap.localBpmCurve1Hz;
      const medBpm = beatMap.gridInfo.snappedBpm ?? beatMap.gridInfo.medianBpm ?? 120;
      let bMin = medBpm;
      let bMax = medBpm;
      if (curve.length > 0) {
        bMin = Infinity;
        bMax = -Infinity;
        for (const v of curve) {
          if (Number.isFinite(v) && v > 0) {
            if (v < bMin) bMin = v;
            if (v > bMax) bMax = v;
          }
        }
        if (!Number.isFinite(bMin)) {
          bMin = medBpm;
          bMax = medBpm;
        }
      }
      const padBpm = Math.max(3, (bMax - bMin) * 0.2);
      const yMin = Math.floor(bMin - padBpm);
      const yMax = Math.ceil(bMax + padBpm);
      const yRange = Math.max(1, yMax - yMin);

      ctx.save();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      if (curve.length > 1) {
        const steps = Math.max(40, Math.floor(plotW / 3));
        for (let i = 0; i <= steps; i += 1) {
          const t = viewWindow.startSec + (i / steps) * span;
          const idx = Math.max(0, Math.min(curve.length - 1, t));
          const i0 = Math.floor(idx);
          const i1 = Math.min(curve.length - 1, i0 + 1);
          const frac = idx - i0;
          const bpm = (curve[i0] ?? medBpm) * (1 - frac) + (curve[i1] ?? medBpm) * frac;
          const x = PAD_X + (i / steps) * plotW;
          const y = SPARK_TOP + SPARK_H - ((bpm - yMin) / yRange) * SPARK_H;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      } else {
        const y = SPARK_TOP + SPARK_H - ((medBpm - yMin) / yRange) * SPARK_H;
        ctx.moveTo(PAD_X, y);
        ctx.lineTo(width - PAD_X, y);
      }
      ctx.stroke();
      ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = muted;
      ctx.textAlign = 'left';
      ctx.fillText(`${yMax} bpm`, PAD_X + 2, SPARK_TOP + 10);
      ctx.fillText(`${yMin} bpm`, PAD_X + 2, SPARK_TOP + SPARK_H - 1);
      ctx.restore();

      // Waveform peaks (Int8 min/max @ 100 Hz).
      ctx.save();
      if (peaks && peaks.length >= 2) {
        const totalPeaks = Math.floor(peaks.length / 2);
        const peaksPerSec = 100;
        ctx.fillStyle = muted;
        ctx.globalAlpha = 0.55;
        const barStep = 2;
        for (let px = PAD_X; px < width - PAD_X; px += barStep) {
          const t0 = viewWindow.startSec + ((px - PAD_X) / plotW) * span;
          const t1 = viewWindow.startSec + ((px + barStep - PAD_X) / plotW) * span;
          const p0 = Math.max(0, Math.min(totalPeaks - 1, Math.floor(t0 * peaksPerSec)));
          const p1 = Math.max(p0 + 1, Math.min(totalPeaks, Math.ceil(t1 * peaksPerSec)));
          let minV = 127;
          let maxV = -128;
          for (let p = p0; p < p1; p += 1) {
            const lo = peaks[p * 2]!;
            const hi = peaks[p * 2 + 1]!;
            if (lo < minV) minV = lo;
            if (hi > maxV) maxV = hi;
          }
          const yLo = waveMid - (maxV / 127) * (waveH * 0.45);
          const yHi = waveMid - (minV / 127) * (waveH * 0.45);
          ctx.fillRect(px, Math.min(yLo, yHi), 1.5, Math.max(1.5, Math.abs(yHi - yLo)));
        }
      } else {
        ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillStyle = muted;
        ctx.textAlign = 'center';
        ctx.fillText('Waveform peaks unavailable', width / 2, waveMid + 4);
      }
      ctx.restore();

      // Beat ticks (auto-thinned cleanly when zoomed out).
      const beats = beatMap.beats;
      const avgBeatSec = 60 / Math.max(30, medBpm);
      const visibleBeats = span / avgBeatSec;
      const stepBeat = visibleBeats > 260 ? 16 : visibleBeats > 120 ? 8 : visibleBeats > 55 ? 4 : 1;
      ctx.save();
      for (let i = 0; i < beats.length; i += 1) {
        const b = beats[i]!;
        if (b.timeSec < viewWindow.startSec || b.timeSec > viewWindow.endSec) continue;
        if (i % stepBeat !== 0 && !(accentDownbeat && b.isDownbeat && visibleBeats <= 260)) {
          continue;
        }
        const x = xForTime(b.timeSec);
        const isBar = b.isDownbeat;
        ctx.strokeStyle = isBar && accentDownbeat ? warning : fg;
        ctx.globalAlpha = isBar && accentDownbeat ? 0.72 : isBar ? 0.34 : 0.16;
        ctx.lineWidth = isBar && accentDownbeat ? 1.5 : 1;
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP);
        ctx.lineTo(x, WAVE_TOP + waveH);
        ctx.stroke();
      }
      ctx.restore();

      // Section split markers.
      ctx.save();
      for (const split of beatMap.sectionSplits) {
        if (split.timeSec < viewWindow.startSec || split.timeSec > viewWindow.endSec) continue;
        const x = xForTime(split.timeSec);
        ctx.strokeStyle = custom;
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x, SPARK_TOP);
        ctx.lineTo(x, WAVE_TOP + waveH);
        ctx.stroke();
      }
      ctx.restore();

      // Pinned anchor diamonds.
      ctx.save();
      for (const anchor of beatMap.anchors) {
        if (anchor.timeSec < viewWindow.startSec || anchor.timeSec > viewWindow.endSec) continue;
        const x = xForTime(anchor.timeSec);
        ctx.strokeStyle = success;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP);
        ctx.lineTo(x, WAVE_TOP + waveH);
        ctx.stroke();
        ctx.fillStyle = success;
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP - 5);
        ctx.lineTo(x + 5, WAVE_TOP + 1);
        ctx.lineTo(x, WAVE_TOP + 7);
        ctx.lineTo(x - 5, WAVE_TOP + 1);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();

      // Playhead.
      if (playheadSec >= viewWindow.startSec && playheadSec <= viewWindow.endSec) {
        const px = xForTime(playheadSec);
        ctx.save();
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px, SPARK_TOP);
        ctx.lineTo(px, WAVE_TOP + waveH);
        ctx.stroke();
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.moveTo(px - 5, SPARK_TOP);
        ctx.lineTo(px + 5, SPARK_TOP);
        ctx.lineTo(px, SPARK_TOP + 7);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      // Time axis labels.
      ctx.save();
      ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = muted;
      const tickCount = width < 480 ? 3 : 6;
      for (let i = 0; i <= tickCount; i += 1) {
        const frac = i / tickCount;
        const t = viewWindow.startSec + frac * span;
        const x = PAD_X + frac * plotW;
        ctx.textAlign = i === 0 ? 'left' : i === tickCount ? 'right' : 'center';
        ctx.fillText(formatAxisTime(t), x, CANVAS_HEIGHT - 5);
      }
      ctx.restore();
    };

    draw();

    const ro = new ResizeObserver(draw);
    ro.observe(container);

    const mo = new MutationObserver(() => {
      themeVersionRef.current += 1;
      draw();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [
    accentDownbeat,
    activeFlagId,
    beatMap,
    loopEndSec,
    loopStartSec,
    peaks,
    playheadSec,
    viewWindow,
    visibleFlags,
  ]);

  const handleWheel = (ev: WheelEvent<HTMLCanvasElement>) => {
    const span = Math.max(1, viewWindow.endSec - viewWindow.startSec);
    const dur = Math.max(1, beatMap.durationSec);
    if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
      const deltaPx = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
      const shiftSec = (deltaPx / 400) * span;
      onChangeViewWindow(clampViewWindow(viewWindow.startSec + shiftSec, viewWindow.endSec + shiftSec, dur));
      return;
    }
    const anchorSec = timeFromEvent(ev as unknown as MouseEvent<HTMLCanvasElement>);
    const factor = ev.deltaY > 0 ? 1.25 : 0.8;
    const nextSpan = Math.max(8, Math.min(dur, span * factor));
    const frac = (anchorSec - viewWindow.startSec) / span;
    const nextStart = anchorSec - frac * nextSpan;
    onChangeViewWindow(clampViewWindow(nextStart, nextStart + nextSpan, dur));
  };

  return (
    <div ref={containerRef} style={{ width: '100%' }}>
      <canvas
        ref={canvasRef}
        aria-label="Tempo curve and waveform beat editor"
        style={{ display: 'block', width: '100%', cursor: pinMode ? 'cell' : 'crosshair' }}
        onClick={(ev) => {
          const t = timeFromEvent(ev);
          if (pinMode && !ev.shiftKey) {
            onToggleAnchor(t);
          } else {
            onSeek(t);
          }
        }}
        onDoubleClick={(ev) => {
          onToggleAnchor(timeFromEvent(ev));
        }}
        onContextMenu={(ev) => {
          ev.preventDefault();
          onDeleteAnchor(timeFromEvent(ev));
        }}
        onWheel={handleWheel}
      />
    </div>
  );
}
