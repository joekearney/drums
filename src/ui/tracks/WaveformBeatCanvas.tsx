import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { BeatMapFlaggedRegion, BeatMapV1 } from '../../core/clock';
import {
  normalizeLoopRangeSec,
  panViewWindow,
  zoomViewWindow,
  type ViewWindow,
  type WaveformToolMode,
} from '../../app/clickApprovalHelpers';
import styles from './WaveformBeatCanvas.module.css';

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
  readonly toolMode: WaveformToolMode;
  readonly onSeek: (timeSec: number) => void;
  readonly onSetLoopRange: (startSec: number, endSec: number, reason: 'create' | 'resize') => void;
  readonly onMoveBeat: (beatIndex: number, origTimeSec: number, newTimeSec: number) => void;
  readonly onSetBeatDownbeat: (beatIndex: number, timeSec: number, mode: 'replace' | 'add') => void;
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
const DRAG_THRESHOLD_PX = 4;
const LOOP_EDGE_HIT_PX = 7;
const BEAT_LINE_HIT_PX = 6;
const DIAMOND_HIT_X_PX = 8;
const HANDLE_W = 6;
const HANDLE_H = 14;
const MIN_LOOP_SPAN_SEC = 0.5;
const MIN_ZOOM_SPAN_SEC = 2;

type DragCursor = 'grab' | 'grabbing' | 'ew-resize' | 'crosshair' | 'cell';

interface DraftLoop {
  readonly startSec: number;
  readonly endSec: number;
}

interface DraftBeatDrag {
  readonly beatIndex: number;
  readonly origTimeSec: number;
  readonly curTimeSec: number;
  readonly nextPinTimeSec: number | null;
}

type DragSession =
  | {
      readonly kind: 'pan';
      readonly pointerId: number;
      readonly button: number;
      readonly startClientX: number;
      readonly startSec: number;
      readonly startWindow: ViewWindow;
      moved: boolean;
    }
  | {
      readonly kind: 'loop-create';
      readonly pointerId: number;
      readonly startClientX: number;
      readonly anchorSec: number;
      moved: boolean;
    }
  | {
      readonly kind: 'loop-resize-start' | 'loop-resize-end';
      readonly pointerId: number;
      readonly startClientX: number;
      readonly fixedSec: number;
      moved: boolean;
    }
  | {
      readonly kind: 'beat-move';
      readonly pointerId: number;
      readonly startClientX: number;
      readonly beatIndex: number;
      readonly origTimeSec: number;
      readonly minTimeSec: number;
      readonly maxTimeSec: number;
      readonly nextPinTimeSec: number | null;
      moved: boolean;
    }
  | {
      readonly kind: 'pin';
      readonly pointerId: number;
      readonly startClientX: number;
      readonly timeSec: number;
      readonly shiftKey: boolean;
      moved: boolean;
    };

function computeBeatStep(span: number, medBpm: number, toolMode: WaveformToolMode): number {
  const avgBeatSec = 60 / Math.max(30, medBpm);
  const visibleBeats = span / avgBeatSec;
  if (toolMode === 'pin') {
    return visibleBeats > 260 ? 16 : visibleBeats > 160 ? 8 : visibleBeats > 90 ? 4 : 1;
  }
  return visibleBeats > 260 ? 16 : visibleBeats > 120 ? 8 : visibleBeats > 55 ? 4 : 1;
}

interface ContextMenuState {
  readonly xPx: number;
  readonly yPx: number;
  readonly beatIndex: number;
  readonly timeSec: number;
  readonly hasAnchor: boolean;
}

const CONTEXT_MENU_HIT_PX = 10;

interface OverviewDragSession {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startWindow: ViewWindow;
}

function formatAxisTime(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatRangeTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const m = Math.floor(safe / 60);
  const r = safe % 60;
  return `${m}:${r.toFixed(1).padStart(4, '0')}`;
}

function readToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = style.getPropertyValue(name).trim();
  return val || fallback;
}

function defaultCursorForMode(toolMode: WaveformToolMode): DragCursor {
  switch (toolMode) {
    case 'seek':
      return 'grab';
    case 'loop':
      return 'crosshair';
    case 'pin':
      return 'cell';
  }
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
  toolMode,
  onSeek,
  onSetLoopRange,
  onMoveBeat,
  onSetBeatDownbeat,
  onToggleAnchor,
  onDeleteAnchor,
  onChangeViewWindow,
}: WaveformBeatCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overviewRef = useRef<HTMLDivElement | null>(null);
  const themeVersionRef = useRef(0);
  const dragRef = useRef<DragSession | null>(null);
  const overviewDragRef = useRef<OverviewDragSession | null>(null);
  const lastDragEndedAtRef = useRef(0);

  const [draftLoop, setDraftLoop] = useState<DraftLoop | null>(null);
  const [draftBeatDrag, setDraftBeatDrag] = useState<DraftBeatDrag | null>(null);
  const [hoveredBeatIdx, setHoveredBeatIdx] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [hoverCursor, setHoverCursor] = useState<DragCursor>(() => defaultCursorForMode(toolMode));
  const [isOverviewDragging, setIsOverviewDragging] = useState(false);

  useEffect(() => {
    if (!contextMenu) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setContextMenu(null);
    };
    const onPointerDown = (ev: PointerEvent) => {
      if (ev.target instanceof Element && ev.target.closest('[data-beat-context-menu]')) return;
      setContextMenu(null);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [contextMenu]);

  // Keep latest values in a ref for the non-passive native wheel listener.
  const latestRef = useRef({
    viewWindow,
    durationSec: beatMap.durationSec,
    onChangeViewWindow,
  });
  latestRef.current = {
    viewWindow,
    durationSec: beatMap.durationSec,
    onChangeViewWindow,
  };

  useEffect(() => {
    if (!dragRef.current) {
      setHoverCursor(defaultCursorForMode(toolMode));
    }
  }, [toolMode]);

  const timeFromClientX = useCallback(
    (clientX: number, win: ViewWindow = viewWindow): number => {
      const canvas = canvasRef.current;
      if (!canvas) return 0;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - PAD_X * 2);
      const frac = Math.max(0, Math.min(1, (clientX - rect.left - PAD_X) / plotW));
      const span = Math.max(0.5, win.endSec - win.startSec);
      return Math.max(0, Math.min(beatMap.durationSec, win.startSec + frac * span));
    },
    [beatMap.durationSec, viewWindow],
  );

  const hitTestLoopEdge = useCallback(
    (clientX: number): 'start' | 'end' | null => {
      if (loopStartSec === null || loopEndSec === null || loopEndSec <= loopStartSec) return null;
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - PAD_X * 2);
      const span = Math.max(0.5, viewWindow.endSec - viewWindow.startSec);
      const xStart = rect.left + PAD_X + ((loopStartSec - viewWindow.startSec) / span) * plotW;
      const xEnd = rect.left + PAD_X + ((loopEndSec - viewWindow.startSec) / span) * plotW;
      const dStart = Math.abs(clientX - xStart);
      const dEnd = Math.abs(clientX - xEnd);
      const nearStart = dStart <= LOOP_EDGE_HIT_PX;
      const nearEnd = dEnd <= LOOP_EDGE_HIT_PX;
      if (!nearStart && !nearEnd) return null;
      if (nearStart && nearEnd) {
        return dStart <= dEnd ? 'start' : 'end';
      }
      return nearStart ? 'start' : 'end';
    },
    [loopEndSec, loopStartSec, viewWindow.endSec, viewWindow.startSec],
  );

  const hitTestBeatLine = useCallback(
    (clientX: number, clientY: number): { readonly beatIndex: number; readonly timeSec: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const beats = beatMap.beats;
      if (beats.length === 0) return null;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - PAD_X * 2);
      const span = Math.max(0.5, viewWindow.endSec - viewWindow.startSec);
      const relX = clientX - rect.left;
      const relY = clientY - rect.top;
      const xForTime = (t: number) => PAD_X + ((t - viewWindow.startSec) / span) * plotW;

      if (toolMode === 'pin') {
        const medBpm = beatMap.gridInfo.snappedBpm ?? beatMap.gridInfo.medianBpm ?? 120;
        const stepBeat = computeBeatStep(span, medBpm, toolMode);
        const avgBeatSec = 60 / Math.max(30, medBpm);
        const visibleBeats = span / avgBeatSec;
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < beats.length; i += 1) {
          const b = beats[i]!;
          if (b.timeSec < viewWindow.startSec || b.timeSec > viewWindow.endSec) continue;
          if (i % stepBeat !== 0 && !(accentDownbeat && b.isDownbeat && visibleBeats <= 260)) {
            continue;
          }
          const d = Math.abs(relX - xForTime(b.timeSec));
          if (d <= BEAT_LINE_HIT_PX && d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        return bestIdx >= 0 ? { beatIndex: bestIdx, timeSec: beats[bestIdx]!.timeSec } : null;
      }

      // In Seek / Loop modes, only grab pinned anchor diamonds at the top of the waveform.
      if (relY < WAVE_TOP - 10 || relY > WAVE_TOP + 12) return null;
      let bestAnchorTime: number | null = null;
      let bestDist = Infinity;
      for (const anchor of beatMap.anchors) {
        if (anchor.timeSec < viewWindow.startSec || anchor.timeSec > viewWindow.endSec) continue;
        const d = Math.abs(relX - xForTime(anchor.timeSec));
        if (d <= DIAMOND_HIT_X_PX && d < bestDist) {
          bestDist = d;
          bestAnchorTime = anchor.timeSec;
        }
      }
      if (bestAnchorTime === null) return null;
      let nearestIdx = 0;
      let nearestDelta = Infinity;
      for (let i = 0; i < beats.length; i += 1) {
        const dt = Math.abs(beats[i]!.timeSec - bestAnchorTime);
        if (dt < nearestDelta) {
          nearestDelta = dt;
          nearestIdx = i;
        }
      }
      return { beatIndex: nearestIdx, timeSec: beats[nearestIdx]!.timeSec };
    },
    [
      accentDownbeat,
      beatMap.anchors,
      beatMap.beats,
      beatMap.gridInfo.medianBpm,
      beatMap.gridInfo.snappedBpm,
      toolMode,
      viewWindow.endSec,
      viewWindow.startSec,
    ],
  );

  // Native non-passive wheel listener for smooth exponential zoom & trackpad pan.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const { viewWindow: win, durationSec, onChangeViewWindow: changeWin } = latestRef.current;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - PAD_X * 2);
      const span = Math.max(0.5, win.endSec - win.startSec);

      const scale = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 240 : 1;
      const dx = ev.deltaX * scale;
      const dy = ev.deltaY * scale;

      if (ev.ctrlKey || (!ev.shiftKey && Math.abs(dy) >= Math.abs(dx))) {
        const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left - PAD_X) / plotW));
        const anchorSec = Math.max(0, Math.min(durationSec, win.startSec + frac * span));
        const sensitivity = ev.ctrlKey ? 0.01 : 0.0025;
        const clamped = Math.max(-180, Math.min(180, dy));
        const factor = Math.exp(clamped * sensitivity);
        changeWin(zoomViewWindow(win, anchorSec, factor, durationSec, MIN_ZOOM_SPAN_SEC));
      } else {
        const deltaPx = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        const deltaSec = (deltaPx / plotW) * span;
        changeWin(panViewWindow(win, deltaSec, durationSec));
      }
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', handleWheel);
    };
  }, []);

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
      const accentText = readToken(cs, '--color-accent-text', fg);
      const surface = readToken(cs, '--color-bg-surface-elevated', 'black');
      const warning = readToken(cs, '--color-warning', 'orange');
      const success = readToken(cs, '--color-success', 'mediumseagreen');
      const custom = readToken(cs, '--color-custom', 'mediumpurple');

      ctx.clearRect(0, 0, width, CANVAS_HEIGHT);

      const waveH = CANVAS_HEIGHT - WAVE_TOP - AXIS_H;
      const waveMid = WAVE_TOP + waveH / 2;
      const plotW = width - PAD_X * 2;
      const span = Math.max(0.5, viewWindow.endSec - viewWindow.startSec);
      const xForTime = (t: number) => PAD_X + ((t - viewWindow.startSec) / span) * plotW;

      // Divider between BPM sparkline and waveform.
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD_X, WAVE_TOP - 8);
      ctx.lineTo(width - PAD_X, WAVE_TOP - 8);
      ctx.stroke();

      // Flagged regions shading (live-sync active flag bounds while resizing loop handles).
      const isResizingLoop =
        draftLoop !== null &&
        (dragRef.current?.kind === 'loop-resize-start' || dragRef.current?.kind === 'loop-resize-end');
      for (const flag of visibleFlags) {
        const isActive = flag.id === activeFlagId;
        const fStart = isActive && isResizingLoop && draftLoop ? draftLoop.startSec : flag.startSec;
        const fEnd = isActive && isResizingLoop && draftLoop ? draftLoop.endSec : flag.endSec;
        if (fEnd < viewWindow.startSec || fStart > viewWindow.endSec) continue;
        const x1 = Math.max(PAD_X, xForTime(fStart));
        const x2 = Math.min(width - PAD_X, xForTime(fEnd));
        const status = flag.reviewStatus ?? 'open';
        ctx.save();
        if (status === 'approved') {
          ctx.fillStyle = success;
          ctx.globalAlpha = isActive ? 0.26 : 0.16;
        } else if (status === 'dismissed') {
          ctx.fillStyle = muted;
          ctx.globalAlpha = isActive ? 0.14 : 0.06;
        } else {
          ctx.fillStyle = flag.severity === 'info' ? muted : warning;
          ctx.globalAlpha = isActive ? 0.25 : 0.12;
        }
        ctx.fillRect(x1, WAVE_TOP, Math.max(2, x2 - x1), waveH);
        ctx.restore();
      }

      // Loop region highlight (live draft preview takes priority).
      const displayLoop =
        draftLoop ??
        (loopStartSec !== null && loopEndSec !== null && loopEndSec > loopStartSec
          ? { startSec: loopStartSec, endSec: loopEndSec }
          : null);
      if (displayLoop && displayLoop.endSec > displayLoop.startSec) {
        const rawX1 = xForTime(displayLoop.startSec);
        const rawX2 = xForTime(displayLoop.endSec);
        const lx1 = Math.max(PAD_X, rawX1);
        const lx2 = Math.min(width - PAD_X, rawX2);
        if (lx2 > lx1) {
          ctx.save();
          ctx.fillStyle = accent;
          ctx.globalAlpha = draftLoop ? 0.18 : 0.12;
          ctx.fillRect(lx1, SPARK_TOP, lx2 - lx1, CANVAS_HEIGHT - SPARK_TOP - AXIS_H);
          ctx.globalAlpha = draftLoop ? 0.95 : 0.85;
          ctx.strokeStyle = accent;
          ctx.lineWidth = draftLoop ? 1.5 : 1;
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(lx1, SPARK_TOP, lx2 - lx1, CANVAS_HEIGHT - SPARK_TOP - AXIS_H);
          ctx.restore();
        }

        // Draggable handle tabs at both loop edges when visible.
        ctx.save();
        ctx.fillStyle = accent;
        if (rawX1 >= PAD_X - HANDLE_W && rawX1 <= width - PAD_X + HANDLE_W) {
          ctx.fillRect(rawX1 - HANDLE_W / 2, SPARK_TOP, HANDLE_W, HANDLE_H);
        }
        if (rawX2 >= PAD_X - HANDLE_W && rawX2 <= width - PAD_X + HANDLE_W) {
          ctx.fillRect(rawX2 - HANDLE_W / 2, SPARK_TOP, HANDLE_W, HANDLE_H);
        }
        ctx.restore();

        // Compact time-range pill while dragging a loop selection or resize.
        if (draftLoop) {
          const durLabel = `${(displayLoop.endSec - displayLoop.startSec).toFixed(1)}s`;
          const text = `${formatRangeTime(displayLoop.startSec)} – ${formatRangeTime(displayLoop.endSec)} (${durLabel})`;
          ctx.save();
          ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
          const tw = ctx.measureText(text).width;
          const pillW = tw + 12;
          const pillH = 18;
          const center = (lx1 + lx2) / 2;
          const px = Math.max(PAD_X + 2, Math.min(width - PAD_X - pillW - 2, center - pillW / 2));
          const py = SPARK_TOP + 2;
          ctx.fillStyle = surface;
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1;
          ctx.fillRect(px, py, pillW, pillH);
          ctx.strokeRect(px, py, pillW, pillH);
          ctx.fillStyle = accentText;
          ctx.textAlign = 'left';
          ctx.fillText(text, px + 6, py + 12.5);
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

      // Beat ticks (auto-thinned cleanly when zoomed out; live shift preview while dragging a beat).
      const beats = beatMap.beats;
      const avgBeatSec = 60 / Math.max(30, medBpm);
      const visibleBeats = span / avgBeatSec;
      const stepBeat = computeBeatStep(span, medBpm, toolMode);
      const dragDeltaSec = draftBeatDrag ? draftBeatDrag.curTimeSec - draftBeatDrag.origTimeSec : 0;
      ctx.save();
      for (let i = 0; i < beats.length; i += 1) {
        const b = beats[i]!;
        let drawTime = b.timeSec;
        let isDraggedPreview = false;
        if (
          draftBeatDrag &&
          i >= draftBeatDrag.beatIndex &&
          (draftBeatDrag.nextPinTimeSec === null || b.timeSec < draftBeatDrag.nextPinTimeSec - 0.02)
        ) {
          drawTime = b.timeSec + dragDeltaSec;
          isDraggedPreview = true;
        }
        if (drawTime < viewWindow.startSec || drawTime > viewWindow.endSec) continue;
        const isDraggedTarget = draftBeatDrag !== null && i === draftBeatDrag.beatIndex;
        const isHovered = !draftBeatDrag && hoveredBeatIdx === i;
        if (
          !isDraggedTarget &&
          !isHovered &&
          i % stepBeat !== 0 &&
          !(accentDownbeat && b.isDownbeat && visibleBeats <= 260)
        ) {
          continue;
        }
        const x = xForTime(drawTime);
        const isBar = b.isDownbeat;
        if (isDraggedTarget) {
          ctx.strokeStyle = success;
          ctx.globalAlpha = 0.98;
          ctx.lineWidth = 2;
        } else if (isHovered) {
          ctx.strokeStyle = accent;
          ctx.globalAlpha = 0.95;
          ctx.lineWidth = 2;
        } else if (isDraggedPreview) {
          ctx.strokeStyle = success;
          ctx.globalAlpha = isBar ? 0.65 : 0.42;
          ctx.lineWidth = isBar ? 1.5 : 1;
        } else {
          ctx.strokeStyle = isBar && accentDownbeat ? warning : fg;
          if (toolMode === 'pin') {
            ctx.globalAlpha = isBar && accentDownbeat ? 0.8 : isBar ? 0.48 : 0.26;
          } else {
            ctx.globalAlpha = isBar && accentDownbeat ? 0.72 : isBar ? 0.34 : 0.16;
          }
          ctx.lineWidth = isBar && accentDownbeat ? 1.5 : 1;
        }
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP);
        ctx.lineTo(x, WAVE_TOP + waveH);
        ctx.stroke();

        if (isHovered) {
          ctx.fillStyle = accent;
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.arc(x, WAVE_TOP + 1, 4, 0, Math.PI * 2);
          ctx.fill();
        } else if (isDraggedTarget) {
          ctx.fillStyle = success;
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.moveTo(x, WAVE_TOP - 5);
          ctx.lineTo(x + 5, WAVE_TOP + 1);
          ctx.lineTo(x, WAVE_TOP + 7);
          ctx.lineTo(x - 5, WAVE_TOP + 1);
          ctx.closePath();
          ctx.fill();
        }
      }
      ctx.restore();

      // Compact delta pill while dragging a beat line.
      if (draftBeatDrag) {
        const deltaMs = Math.round((draftBeatDrag.curTimeSec - draftBeatDrag.origTimeSec) * 1000);
        const sign = deltaMs > 0 ? '+' : '';
        const text = `${sign}${deltaMs} ms · ${formatRangeTime(draftBeatDrag.curTimeSec)}`;
        ctx.save();
        ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
        const tw = ctx.measureText(text).width;
        const pillW = tw + 12;
        const pillH = 18;
        const bx = xForTime(draftBeatDrag.curTimeSec);
        const px = Math.max(PAD_X + 2, Math.min(width - PAD_X - pillW - 2, bx - pillW / 2));
        const py = WAVE_TOP + 10;
        ctx.fillStyle = surface;
        ctx.strokeStyle = success;
        ctx.lineWidth = 1;
        ctx.fillRect(px, py, pillW, pillH);
        ctx.strokeRect(px, py, pillW, pillH);
        ctx.fillStyle = success;
        ctx.textAlign = 'left';
        ctx.fillText(text, px + 6, py + 12.5);
        ctx.restore();
      }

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

      // Pinned anchor diamonds (amber + "1" for explicit downbeat markers, green for timing pins).
      ctx.save();
      for (const anchor of beatMap.anchors) {
        if (anchor.timeSec < viewWindow.startSec || anchor.timeSec > viewWindow.endSec) continue;
        const x = xForTime(anchor.timeSec);
        const isDb = anchor.isDownbeat === true;
        const color = isDb ? warning : success;
        ctx.strokeStyle = color;
        ctx.lineWidth = isDb ? 2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP);
        ctx.lineTo(x, WAVE_TOP + waveH);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x, WAVE_TOP - 6);
        ctx.lineTo(x + 6, WAVE_TOP + 1);
        ctx.lineTo(x, WAVE_TOP + 8);
        ctx.lineTo(x - 6, WAVE_TOP + 1);
        ctx.closePath();
        ctx.fill();
        if (isDb) {
          ctx.font = 'bold 9px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.fillStyle = surface;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('1', x, WAVE_TOP + 1);
        }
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
    draftBeatDrag,
    draftLoop,
    hoveredBeatIdx,
    loopEndSec,
    loopStartSec,
    peaks,
    playheadSec,
    toolMode,
    viewWindow,
    visibleFlags,
  ]);

  const safeCapture = (target: Element, pointerId: number) => {
    try {
      target.setPointerCapture(pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }
  };

  const safeRelease = (target: Element, pointerId: number) => {
    try {
      if (target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore already-released pointers.
    }
  };

  const handlePointerDown = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (ev.button === 2) return;
    const canvas = ev.currentTarget;
    const t = timeFromClientX(ev.clientX);

    // 1. Loop edge resize handles work in any tool mode.
    if (ev.button === 0 && loopStartSec !== null && loopEndSec !== null) {
      const edge = hitTestLoopEdge(ev.clientX);
      if (edge) {
        dragRef.current = {
          kind: edge === 'start' ? 'loop-resize-start' : 'loop-resize-end',
          pointerId: ev.pointerId,
          startClientX: ev.clientX,
          fixedSec: edge === 'start' ? loopEndSec : loopStartSec,
          moved: true,
        };
        setDraftLoop({ startSec: loopStartSec, endSec: loopEndSec });
        setHoverCursor('ew-resize');
        safeCapture(canvas, ev.pointerId);
        return;
      }
    }

    // 2. Beat-line drag (Edit Beats) or pinned anchor diamond drag (any mode).
    if (ev.button === 0 && !ev.altKey && !ev.shiftKey) {
      const hitBeat = hitTestBeatLine(ev.clientX, ev.clientY);
      if (hitBeat) {
        const beats = beatMap.beats;
        const prevBeatTime = hitBeat.beatIndex > 0 ? beats[hitBeat.beatIndex - 1]!.timeSec : -0.08;
        let nextPinTimeSec: number | null = null;
        for (const a of beatMap.anchors) {
          if (a.beatIndex !== undefined && a.beatIndex === hitBeat.beatIndex) continue;
          if (a.timeSec > hitBeat.timeSec + 0.05) {
            if (nextPinTimeSec === null || a.timeSec < nextPinTimeSec) {
              nextPinTimeSec = a.timeSec;
            }
          }
        }
        const minTimeSec = Math.max(0, prevBeatTime + 0.08);
        const maxTimeSec = Math.max(
          minTimeSec,
          nextPinTimeSec !== null ? nextPinTimeSec - 0.08 : beatMap.durationSec - 0.05,
        );
        dragRef.current = {
          kind: 'beat-move',
          pointerId: ev.pointerId,
          startClientX: ev.clientX,
          beatIndex: hitBeat.beatIndex,
          origTimeSec: hitBeat.timeSec,
          minTimeSec,
          maxTimeSec,
          nextPinTimeSec,
          moved: false,
        };
        setHoveredBeatIdx(hitBeat.beatIndex);
        setHoverCursor('ew-resize');
        safeCapture(canvas, ev.pointerId);
        return;
      }
    }

    // 3. Drag-to-pan: middle button, Alt+Drag, or Seek mode without Shift.
    if (ev.button === 1 || ev.altKey || (toolMode === 'seek' && !ev.shiftKey)) {
      if (ev.button === 1) ev.preventDefault();
      dragRef.current = {
        kind: 'pan',
        pointerId: ev.pointerId,
        button: ev.button,
        startClientX: ev.clientX,
        startSec: t,
        startWindow: viewWindow,
        moved: false,
      };
      setHoverCursor('grabbing');
      safeCapture(canvas, ev.pointerId);
      return;
    }

    // 3. Drag-to-select loop range: Loop tool or Shift+Drag in Seek mode.
    if (toolMode === 'loop' || (toolMode === 'seek' && ev.shiftKey)) {
      dragRef.current = {
        kind: 'loop-create',
        pointerId: ev.pointerId,
        startClientX: ev.clientX,
        anchorSec: t,
        moved: false,
      };
      setHoverCursor('crosshair');
      safeCapture(canvas, ev.pointerId);
      return;
    }

    // 4. Pin mode.
    dragRef.current = {
      kind: 'pin',
      pointerId: ev.pointerId,
      startClientX: ev.clientX,
      timeSec: t,
      shiftKey: ev.shiftKey,
      moved: false,
    };
    safeCapture(canvas, ev.pointerId);
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) {
      if (hitTestLoopEdge(ev.clientX)) {
        setHoveredBeatIdx(null);
        setHoverCursor('ew-resize');
      } else if (!ev.altKey && !ev.shiftKey) {
        const hitBeat = hitTestBeatLine(ev.clientX, ev.clientY);
        if (hitBeat) {
          setHoveredBeatIdx(hitBeat.beatIndex);
          setHoverCursor('ew-resize');
        } else {
          setHoveredBeatIdx(null);
          setHoverCursor(defaultCursorForMode(toolMode));
        }
      } else if (ev.altKey) {
        setHoveredBeatIdx(null);
        setHoverCursor('grab');
      } else if (toolMode === 'seek' && ev.shiftKey) {
        setHoveredBeatIdx(null);
        setHoverCursor('crosshair');
      } else {
        setHoveredBeatIdx(null);
        setHoverCursor(defaultCursorForMode(toolMode));
      }
      return;
    }
    if (drag.pointerId !== ev.pointerId) return;

    const dx = ev.clientX - drag.startClientX;
    if (!drag.moved && Math.abs(dx) >= DRAG_THRESHOLD_PX) {
      drag.moved = true;
    }

    if (drag.kind === 'pan' && drag.moved) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(1, rect.width - PAD_X * 2);
      const startSpan = Math.max(0.5, drag.startWindow.endSec - drag.startWindow.startSec);
      const deltaSec = -(dx / plotW) * startSpan;
      onChangeViewWindow(panViewWindow(drag.startWindow, deltaSec, beatMap.durationSec));
      return;
    }

    if (drag.kind === 'loop-create' && drag.moved) {
      const curT = timeFromClientX(ev.clientX);
      setDraftLoop({
        startSec: Math.min(drag.anchorSec, curT),
        endSec: Math.max(drag.anchorSec, curT),
      });
      return;
    }

    if (drag.kind === 'beat-move' && drag.moved) {
      const curT = Math.max(drag.minTimeSec, Math.min(drag.maxTimeSec, timeFromClientX(ev.clientX)));
      setDraftBeatDrag({
        beatIndex: drag.beatIndex,
        origTimeSec: drag.origTimeSec,
        curTimeSec: curT,
        nextPinTimeSec: drag.nextPinTimeSec,
      });
      return;
    }

    if (drag.kind === 'loop-resize-start' || drag.kind === 'loop-resize-end') {
      const curT = timeFromClientX(ev.clientX);
      setDraftLoop({
        startSec: Math.min(drag.fixedSec, curT),
        endSec: Math.max(drag.fixedSec, curT),
      });
    }
  };

  const finishCanvasDrag = (ev: ReactPointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    dragRef.current = null;
    safeRelease(ev.currentTarget, ev.pointerId);

    if (drag.moved) {
      lastDragEndedAtRef.current = performance.now();
    }

    if (!cancelled) {
      if (drag.kind === 'pan') {
        if (!drag.moved && drag.button === 0) {
          onSeek(drag.startSec);
        }
      } else if (drag.kind === 'loop-create') {
        if (drag.moved) {
          const curT = timeFromClientX(ev.clientX);
          const normalized = normalizeLoopRangeSec(
            drag.anchorSec,
            curT,
            beatMap.durationSec,
            MIN_LOOP_SPAN_SEC,
          );
          if (normalized) {
            onSetLoopRange(normalized.startSec, normalized.endSec, 'create');
          }
        } else {
          onSeek(drag.anchorSec);
        }
      } else if (drag.kind === 'loop-resize-start' || drag.kind === 'loop-resize-end') {
        const curT = timeFromClientX(ev.clientX);
        const normalized = normalizeLoopRangeSec(
          drag.fixedSec,
          curT,
          beatMap.durationSec,
          MIN_LOOP_SPAN_SEC,
        );
        if (normalized) {
          onSetLoopRange(normalized.startSec, normalized.endSec, 'resize');
        }
      } else if (drag.kind === 'beat-move') {
        if (drag.moved) {
          const curT = Math.max(
            drag.minTimeSec,
            Math.min(drag.maxTimeSec, timeFromClientX(ev.clientX)),
          );
          if (Math.abs(curT - drag.origTimeSec) > 0.002) {
            onMoveBeat(drag.beatIndex, drag.origTimeSec, curT);
          }
        } else if (toolMode === 'pin') {
          onToggleAnchor(drag.origTimeSec);
        }
      } else if (drag.kind === 'pin' && !drag.moved) {
        if (drag.shiftKey) {
          onSeek(drag.timeSec);
        } else {
          onToggleAnchor(drag.timeSec);
        }
      }
    }

    setDraftLoop(null);
    setDraftBeatDrag(null);
    setHoverCursor(hitTestLoopEdge(ev.clientX) ? 'ew-resize' : defaultCursorForMode(toolMode));
  };

  const handleDoubleClick = (ev: MouseEvent<HTMLCanvasElement>) => {
    if (toolMode === 'loop') return;
    if (performance.now() - lastDragEndedAtRef.current <= 250) return;
    onToggleAnchor(timeFromClientX(ev.clientX));
  };

  // Overview pan bar handlers.
  const safeDur = Math.max(1, beatMap.durationSec);
  const thumbLeftPct = Math.max(0, Math.min(100, (viewWindow.startSec / safeDur) * 100));
  const thumbWidthPct = Math.max(
    1.5,
    Math.min(100 - thumbLeftPct, ((viewWindow.endSec - viewWindow.startSec) / safeDur) * 100),
  );
  const playheadPct = Math.max(0, Math.min(100, (playheadSec / safeDur) * 100));
  const displayLoopForBar =
    draftLoop ??
    (loopStartSec !== null && loopEndSec !== null && loopEndSec > loopStartSec
      ? { startSec: loopStartSec, endSec: loopEndSec }
      : null);

  const handleOverviewPointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    const bar = overviewRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const clickSec = Math.max(0, Math.min(safeDur, ((ev.clientX - rect.left) / width) * safeDur));
    const span = Math.min(safeDur, Math.max(0.5, viewWindow.endSec - viewWindow.startSec));

    let nextWin = viewWindow;
    if (clickSec < viewWindow.startSec || clickSec > viewWindow.endSec) {
      nextWin = panViewWindow(
        { startSec: clickSec - span / 2, endSec: clickSec + span / 2 },
        0,
        safeDur,
      );
      onChangeViewWindow(nextWin);
    }

    overviewDragRef.current = {
      pointerId: ev.pointerId,
      startClientX: ev.clientX,
      startWindow: nextWin,
    };
    setIsOverviewDragging(true);
    safeCapture(bar, ev.pointerId);
  };

  const handleOverviewPointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = overviewDragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    const bar = overviewRef.current;
    if (!bar) return;
    const width = Math.max(1, bar.getBoundingClientRect().width);
    const deltaSec = ((ev.clientX - drag.startClientX) / width) * safeDur;
    onChangeViewWindow(panViewWindow(drag.startWindow, deltaSec, safeDur));
  };

  const finishOverviewDrag = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const drag = overviewDragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    overviewDragRef.current = null;
    setIsOverviewDragging(false);
    safeRelease(ev.currentTarget, ev.pointerId);
  };

  return (
    <div ref={containerRef} className={styles.wrapper}>
      <canvas
        ref={canvasRef}
        aria-label="Tempo curve and waveform beat editor"
        className={styles.canvas}
        style={{ cursor: hoverCursor }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(ev) => finishCanvasDrag(ev, false)}
        onPointerCancel={(ev) => finishCanvasDrag(ev, true)}
        onDoubleClick={handleDoubleClick}
        onContextMenu={(ev) => {
          ev.preventDefault();
          const canvas = canvasRef.current;
          const beats = beatMap.beats;
          if (!canvas || beats.length === 0) {
            onDeleteAnchor(timeFromClientX(ev.clientX));
            return;
          }
          const rect = canvas.getBoundingClientRect();
          const plotW = Math.max(1, rect.width - PAD_X * 2);
          const span = Math.max(0.5, viewWindow.endSec - viewWindow.startSec);
          const relX = ev.clientX - rect.left;
          const relY = ev.clientY - rect.top;
          const xForTime = (t: number) => PAD_X + ((t - viewWindow.startSec) / span) * plotW;

          let bestIdx = -1;
          let bestDist = Infinity;
          for (let i = 0; i < beats.length; i += 1) {
            const b = beats[i]!;
            if (b.timeSec < viewWindow.startSec || b.timeSec > viewWindow.endSec) continue;
            const d = Math.abs(relX - xForTime(b.timeSec));
            if (d <= CONTEXT_MENU_HIT_PX && d < bestDist) {
              bestDist = d;
              bestIdx = i;
            }
          }
          if (bestIdx < 0 && toolMode === 'pin') {
            const clickT = timeFromClientX(ev.clientX);
            let nearestDelta = Infinity;
            for (let i = 0; i < beats.length; i += 1) {
              const dt = Math.abs(beats[i]!.timeSec - clickT);
              if (dt < nearestDelta) {
                nearestDelta = dt;
                bestIdx = i;
              }
            }
          }
          if (bestIdx >= 0) {
            const targetBeat = beats[bestIdx]!;
            const tol = Math.max(0.8, span * 0.02);
            const hasAnchor = beatMap.anchors.some(
              (a) => Math.abs(a.timeSec - targetBeat.timeSec) <= tol,
            );
            setContextMenu({
              xPx: Math.max(8, Math.min(rect.width - 208, relX)),
              yPx: Math.max(8, Math.min(CANVAS_HEIGHT - 108, relY)),
              beatIndex: bestIdx,
              timeSec: targetBeat.timeSec,
              hasAnchor,
            });
          } else {
            onDeleteAnchor(timeFromClientX(ev.clientX));
          }
        }}
      />

      {contextMenu && (
        <div
          data-beat-context-menu=""
          role="menu"
          className={styles.contextMenu}
          style={{ left: `${contextMenu.xPx}px`, top: `${contextMenu.yPx}px` }}
        >
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              onSetBeatDownbeat(contextMenu.beatIndex, contextMenu.timeSec, 'replace');
              setContextMenu(null);
            }}
          >
            Set as Beat 1 (propagate)
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              onSetBeatDownbeat(contextMenu.beatIndex, contextMenu.timeSec, 'add');
              setContextMenu(null);
            }}
          >
            Reset Beat 1 from here
          </button>
          {contextMenu.hasAnchor && (
            <button
              type="button"
              role="menuitem"
              className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
              onClick={() => {
                onDeleteAnchor(contextMenu.timeSec);
                setContextMenu(null);
              }}
            >
              Delete pin
            </button>
          )}
        </div>
      )}

      <div
        ref={overviewRef}
        role="slider"
        tabIndex={-1}
        aria-label="Waveform overview window navigator"
        aria-valuemin={0}
        aria-valuemax={Math.round(safeDur)}
        aria-valuenow={Math.round(viewWindow.startSec)}
        title="Drag to pan window · Double-click to fit full track"
        className={styles.overviewBar}
        onPointerDown={handleOverviewPointerDown}
        onPointerMove={handleOverviewPointerMove}
        onPointerUp={finishOverviewDrag}
        onPointerCancel={finishOverviewDrag}
        onDoubleClick={() => onChangeViewWindow({ startSec: 0, endSec: beatMap.durationSec })}
      >
        {visibleFlags.map((flag) => {
          const left = Math.max(0, Math.min(100, (flag.startSec / safeDur) * 100));
          const widthPct = Math.max(0.4, Math.min(100 - left, ((flag.endSec - flag.startSec) / safeDur) * 100));
          const status = flag.reviewStatus ?? 'open';
          const statusClass =
            status === 'approved'
              ? styles.overviewFlagApproved
              : status === 'dismissed'
                ? styles.overviewFlagDismissed
                : flag.severity === 'info'
                  ? styles.overviewFlagInfo
                  : '';
          return (
            <div
              key={flag.id}
              className={`${styles.overviewFlag} ${statusClass}`}
              style={{ left: `${left}%`, width: `${widthPct}%` }}
            />
          );
        })}

        {displayLoopForBar && displayLoopForBar.endSec > displayLoopForBar.startSec && (
          <div
            className={styles.overviewLoop}
            style={{
              left: `${Math.max(0, Math.min(100, (displayLoopForBar.startSec / safeDur) * 100))}%`,
              width: `${Math.max(0.5, Math.min(100, ((displayLoopForBar.endSec - displayLoopForBar.startSec) / safeDur) * 100))}%`,
            }}
          />
        )}

        <div
          className={`${styles.overviewThumb} ${isOverviewDragging ? styles.overviewThumbDragging : ''}`}
          style={{ left: `${thumbLeftPct}%`, width: `${thumbWidthPct}%` }}
        />

        <div className={styles.overviewPlayhead} style={{ left: `${playheadPct}%` }} />
      </div>
    </div>
  );
}
