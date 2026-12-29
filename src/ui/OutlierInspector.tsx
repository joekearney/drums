import { useEffect, useMemo, useState } from 'react';
import type { InstrumentGroupId } from '../core/kit';
import type { DrumBar } from '../core/notation';
import {
  classifyTimingZone,
  computeNiceAxisTicks,
  type QuantizedHit,
  type SubdivisionGrid,
  type WrapAroundReport,
} from '../core/timing';
import { DrumBarSvg, type NotationColorMode } from './notation';
import styles from './OutlierInspector.module.css';

export interface OutlierInspectorProps {
  readonly hits: readonly QuantizedHit[];
  readonly beatsPerBar: number;
  readonly subdivision: SubdivisionGrid;
  readonly unit: 'ms' | 'pct';
  readonly chartRangeMs: number;
  readonly onTimeHalfWidthMs?: number;
  readonly onTimeHalfWidthPct?: number;
  readonly wrapReport: WrapAroundReport;
  readonly selectedBarIndex: number | null;
  readonly onSelectBar: (barIndex: number | null) => void;
  readonly transcribedBars?: readonly DrumBar[];
  readonly notationColorMode?: NotationColorMode;
  readonly onChangeNotationColorMode?: (mode: NotationColorMode) => void;
}

type InspectorMode = 'outliers' | 'bar-zoom' | 'all';
type RegionFilter = 'all' | 'early' | 'late';
type BarSpan = 1 | 2 | 4;

const MAX_TABLE_ROWS = 120;
const SCATTER_W = 720;
const SCATTER_H = 196;
const SCATTER_L = 52;
const SCATTER_R = 20;
const SCATTER_T = 18;
const SCATTER_B = 34;
const SCATTER_PW = SCATTER_W - SCATTER_L - SCATTER_R;
const SCATTER_PH = SCATTER_H - SCATTER_T - SCATTER_B;

function groupDotClass(groupId: InstrumentGroupId | undefined): string {
  switch (groupId) {
    case 'kick':
      return styles.groupDotKick ?? '';
    case 'snare':
      return styles.groupDotSnare ?? '';
    case 'hihat-stick':
      return styles.groupDotHiHatStick ?? '';
    case 'hihat-foot':
      return styles.groupDotHiHatFoot ?? '';
    case 'toms':
      return styles.groupDotToms ?? '';
    case 'cymbals':
      return styles.groupDotCymbals ?? '';
    default:
      return styles.groupDotOther ?? '';
  }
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

function formatSlotLabel(
  beatInBarZeroIdx: number,
  subSlot: number,
  subdivision: SubdivisionGrid,
): string {
  const beatNum = beatInBarZeroIdx + 1;
  if (subSlot === 0) return String(beatNum);
  if (subdivision === 2 && subSlot === 1) return `${beatNum}&`;
  if (subdivision === 4) {
    const names = ['', 'e', '&', 'a'];
    return `${beatNum}${names[subSlot] ?? ''}`;
  }
  return '';
}

export function OutlierInspector({
  hits,
  beatsPerBar,
  subdivision,
  unit,
  chartRangeMs,
  onTimeHalfWidthMs = 10,
  onTimeHalfWidthPct = 10,
  wrapReport,
  selectedBarIndex,
  onSelectBar,
  transcribedBars,
  notationColorMode = 'timing',
  onChangeNotationColorMode,
}: OutlierInspectorProps) {
  const [mode, setMode] = useState<InspectorMode>(() => {
    if (selectedBarIndex !== null) return 'bar-zoom';
    return hits.some((h) => h.isOutlier) ? 'outliers' : 'all';
  });
  const [regionFilter, setRegionFilter] = useState<RegionFilter>('all');
  const [barSpan, setBarSpan] = useState<BarSpan>(1);
  const [activeHitIndex, setActiveHitIndex] = useState<number | null>(null);

  useEffect(() => {
    if (selectedBarIndex !== null) {
      setMode('bar-zoom');
    }
  }, [selectedBarIndex]);

  const indexedHits = useMemo(
    () => hits.map((qHit, originalIndex) => ({ qHit, originalIndex })),
    [hits],
  );

  const outlierCount = useMemo(() => hits.filter((h) => h.isOutlier).length, [hits]);

  const wrapHitIndices = useMemo(() => {
    const set = new Set<number>();
    for (const flag of wrapReport.flaggedBars) {
      for (const tr of flag.transitions) {
        set.add(tr.prevHitIndex);
        set.add(tr.nextHitIndex);
      }
    }
    return set;
  }, [wrapReport]);

  const flaggedBarSet = useMemo(
    () => new Set(wrapReport.flaggedBarIndices),
    [wrapReport.flaggedBarIndices],
  );

  const barList = useMemo(() => {
    const map = new Map<number, { barIndex: number; count: number; outliers: number }>();
    for (const h of hits) {
      const existing = map.get(h.barIndex);
      if (existing) {
        existing.count += 1;
        if (h.isOutlier) existing.outliers += 1;
      } else {
        map.set(h.barIndex, {
          barIndex: h.barIndex,
          count: 1,
          outliers: h.isOutlier ? 1 : 0,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.barIndex - b.barIndex);
  }, [hits]);

  const quickJumpBars = useMemo(
    () => barList.filter((b) => b.outliers > 0 || flaggedBarSet.has(b.barIndex)).slice(0, 12),
    [barList, flaggedBarSet],
  );

  const zoomStartBar = useMemo(() => {
    if (selectedBarIndex !== null) return selectedBarIndex;
    const firstWrap = wrapReport.flaggedBarIndices[0];
    if (firstWrap !== undefined) return firstWrap;
    const firstOutlierBar = barList.find((b) => b.outliers > 0)?.barIndex;
    if (firstOutlierBar !== undefined) return firstOutlierBar;
    return barList[0]?.barIndex ?? 0;
  }, [barList, selectedBarIndex, wrapReport.flaggedBarIndices]);

  const zoomEndBarExclusive = zoomStartBar + barSpan;
  const zoomStartBeat = zoomStartBar * beatsPerBar;
  const zoomEndBeat = zoomEndBarExclusive * beatsPerBar;

  const zoomPosIdx = barList.findIndex((b) => b.barIndex === zoomStartBar);
  const canPrevBar = zoomPosIdx > 0;
  const canNextBar = zoomPosIdx >= 0 && zoomPosIdx < barList.length - 1;

  const zoomedHits = useMemo(() => {
    if (mode !== 'bar-zoom') return [];
    return indexedHits.filter(
      (item) => item.qHit.barIndex >= zoomStartBar && item.qHit.barIndex < zoomEndBarExclusive,
    );
  }, [indexedHits, mode, zoomEndBarExclusive, zoomStartBar]);

  const zoomedNotationBars = useMemo(() => {
    if (mode !== 'bar-zoom' || !transcribedBars) return [];
    return transcribedBars.filter(
      (b) => b.barIndex >= zoomStartBar && b.barIndex < zoomEndBarExclusive,
    );
  }, [mode, transcribedBars, zoomEndBarExclusive, zoomStartBar]);

  const tableRows = useMemo(() => {
    if (mode === 'bar-zoom') {
      return [...zoomedHits].sort((a, b) => a.qHit.hit.beatPosition - b.qHit.hit.beatPosition);
    }
    let filtered = indexedHits;
    if (mode === 'outliers') {
      filtered = filtered.filter(
        (item) =>
          item.qHit.isOutlier ||
          wrapHitIndices.has(item.originalIndex) ||
          (item.qHit.unwrapShift ?? 0) !== 0,
      );
    }
    if (regionFilter === 'early') {
      filtered = filtered.filter((item) => item.qHit.errorMs < 0);
    } else if (regionFilter === 'late') {
      filtered = filtered.filter((item) => item.qHit.errorMs > 0);
    }
    return filtered;
  }, [indexedHits, mode, regionFilter, wrapHitIndices, zoomedHits]);

  const visibleRows = tableRows.slice(0, MAX_TABLE_ROWS);

  // Compute zoomed scatter plot Y scale & snap boundary.
  const scatterScale = useMemo(() => {
    const suffix = unit === 'pct' ? '%' : 'ms';
    if (unit === 'pct') {
      let maxAbsPct = 55;
      for (const item of zoomedHits) {
        maxAbsPct = Math.max(maxAbsPct, Math.abs(item.qHit.errorPctOfSubdivision));
      }
      const yRange = maxAbsPct > 55 ? Math.ceil((maxAbsPct * 1.15) / 10) * 10 : 60;
      return {
        yRange,
        snapBound: 50,
        goodHalf: onTimeHalfWidthPct,
        suffix,
      };
    }
    let maxSnap = 0;
    let maxErr = Math.max(45, chartRangeMs);
    for (const item of zoomedHits) {
      maxSnap = Math.max(maxSnap, item.qHit.subdivisionDurationMs / 2);
      maxErr = Math.max(maxErr, Math.abs(item.qHit.errorMs));
    }
    const target = Math.max(maxErr, maxSnap) * 1.12;
    const yRange = Math.max(40, Math.ceil(target / 20) * 20);
    return {
      yRange,
      snapBound: maxSnap > 0 ? maxSnap : 0,
      goodHalf: onTimeHalfWidthMs,
      suffix,
    };
  }, [chartRangeMs, onTimeHalfWidthMs, onTimeHalfWidthPct, unit, zoomedHits]);

  const xForBeat = (beatPos: number): number => {
    const clamped = Math.max(zoomStartBeat - 0.15, Math.min(zoomEndBeat + 0.15, beatPos));
    return SCATTER_L + ((clamped - zoomStartBeat) / (zoomEndBeat - zoomStartBeat)) * SCATTER_PW;
  };

  const yForErr = (err: number): number => {
    const clamped = Math.max(-scatterScale.yRange, Math.min(scatterScale.yRange, err));
    return SCATTER_T + ((scatterScale.yRange - clamped) / (scatterScale.yRange * 2)) * SCATTER_PH;
  };

  const zoomedHitByIndex = useMemo(() => {
    const map = new Map<number, QuantizedHit>();
    for (const item of zoomedHits) {
      map.set(item.originalIndex, item.qHit);
    }
    return map;
  }, [zoomedHits]);

  const visibleWrapLinks = useMemo(() => {
    const links: Array<{ prev: QuantizedHit; next: QuantizedHit; key: string }> = [];
    for (const flag of wrapReport.flaggedBars) {
      for (const tr of flag.transitions) {
        const prevHit = zoomedHitByIndex.get(tr.prevHitIndex);
        const nextHit = zoomedHitByIndex.get(tr.nextHitIndex);
        if (prevHit && nextHit) {
          links.push({
            prev: prevHit,
            next: nextHit,
            key: `${tr.prevHitIndex}-${tr.nextHitIndex}`,
          });
        }
      }
    }
    return links;
  }, [wrapReport.flaggedBars, zoomedHitByIndex]);

  const totalZoomBeats = barSpan * beatsPerBar;
  const gridTicks: Array<{ beatPos: number; isBar: boolean; isBeat: boolean; label: string }> = [];
  for (let b = 0; b <= totalZoomBeats; b += 1) {
    const absBeat = zoomStartBeat + b;
    const isBar = b % beatsPerBar === 0;
    const beatInBarZero = b % beatsPerBar;
    const label =
      isBar && b < totalZoomBeats
        ? `Bar ${zoomStartBar + b / beatsPerBar + 1}`
        : formatSlotLabel(beatInBarZero, 0, subdivision);
    gridTicks.push({ beatPos: absBeat, isBar, isBeat: true, label });
    if (b < totalZoomBeats && barSpan <= 2) {
      for (let s = 1; s < subdivision; s += 1) {
        gridTicks.push({
          beatPos: absBeat + s / subdivision,
          isBar: false,
          isBeat: false,
          label: barSpan === 1 ? formatSlotLabel(beatInBarZero, s, subdivision) : '',
        });
      }
    }
  }

  return (
    <section className={styles.panel} aria-label="Outlier inspection and bar zoom">
      <div className={styles.header}>
        <h3 className={styles.heading}>Outlier inspection &amp; bar zoom</h3>

        <div className={styles.controls}>
          <div className={styles.segmented} role="group" aria-label="Inspector mode">
            <button
              type="button"
              aria-pressed={mode === 'outliers'}
              onClick={() => {
                setMode('outliers');
                onSelectBar(null);
              }}
              className={`${styles.segBtn} ${mode === 'outliers' ? styles.segBtnActive : ''}`}
            >
              Outliers ({outlierCount})
            </button>
            <button
              type="button"
              aria-pressed={mode === 'bar-zoom'}
              onClick={() => {
                setMode('bar-zoom');
                if (selectedBarIndex === null && barList.length > 0) {
                  onSelectBar(zoomStartBar);
                }
              }}
              className={`${styles.segBtn} ${mode === 'bar-zoom' ? styles.segBtnActive : ''}`}
            >
              Bar zoom
            </button>
            <button
              type="button"
              aria-pressed={mode === 'all'}
              onClick={() => {
                setMode('all');
                onSelectBar(null);
              }}
              className={`${styles.segBtn} ${mode === 'all' ? styles.segBtnActive : ''}`}
            >
              All hits ({hits.length})
            </button>
          </div>

          {mode !== 'bar-zoom' && (
            <div className={styles.segmented} role="group" aria-label="Error direction filter">
              {(['all', 'early', 'late'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={regionFilter === r}
                  onClick={() => setRegionFilter(r)}
                  className={`${styles.segBtn} ${regionFilter === r ? styles.segBtnActive : ''}`}
                >
                  {r === 'all' ? 'All' : r === 'early' ? 'Early' : 'Late'}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {quickJumpBars.length > 0 && (
        <div className={styles.jumpRow}>
          <span className={styles.jumpLabel}>Jump to bar:</span>
          {quickJumpBars.map((b) => {
            const isWrap = flaggedBarSet.has(b.barIndex);
            const isActive = mode === 'bar-zoom' && zoomStartBar === b.barIndex;
            return (
              <button
                key={b.barIndex}
                type="button"
                onClick={() => {
                  setMode('bar-zoom');
                  onSelectBar(b.barIndex);
                }}
                className={`${styles.jumpPill} ${isWrap ? styles.jumpPillWrap : ''} ${
                  isActive ? styles.jumpPillActive : ''
                }`}
              >
                Bar {b.barIndex + 1}
                {isWrap ? ' ⚠' : ` (${b.outliers})`}
              </button>
            );
          })}
        </div>
      )}

      {mode === 'bar-zoom' && barList.length > 0 && (
        <>
          <div className={styles.zoomBar}>
            <button
              type="button"
              disabled={!canPrevBar}
              onClick={() => {
                const prev = barList[zoomPosIdx - 1];
                if (prev) onSelectBar(prev.barIndex);
              }}
              className={styles.navBtn}
            >
              ← Prev
            </button>
            <select
              aria-label="Zoomed bar"
              value={zoomStartBar}
              onChange={(e) => onSelectBar(Number(e.target.value))}
              className={styles.select}
            >
              {barList.map((b) => (
                <option key={b.barIndex} value={b.barIndex}>
                  Bar {b.barIndex + 1} ({b.count} hits
                  {flaggedBarSet.has(b.barIndex) ? ', wrap' : ''}
                  {b.outliers > 0 ? `, ${b.outliers} outlier` : ''})
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!canNextBar}
              onClick={() => {
                const next = barList[zoomPosIdx + 1];
                if (next) onSelectBar(next.barIndex);
              }}
              className={styles.navBtn}
            >
              Next →
            </button>

            <div className={styles.segmented} role="group" aria-label="Zoom span">
              {([1, 2, 4] as const).map((span) => (
                <button
                  key={span}
                  type="button"
                  aria-pressed={barSpan === span}
                  onClick={() => setBarSpan(span)}
                  className={`${styles.segBtn} ${barSpan === span ? styles.segBtnActive : ''}`}
                >
                  {span === 1 ? '1 bar' : `${span} bars`}
                </button>
              ))}
            </div>

            {onChangeNotationColorMode && zoomedNotationBars.length > 0 && (
              <div className={styles.segmented} role="group" aria-label="Zoom notation colours">
                <button
                  type="button"
                  aria-pressed={notationColorMode === 'timing'}
                  onClick={() => onChangeNotationColorMode('timing')}
                  className={`${styles.segBtn} ${
                    notationColorMode === 'timing' ? styles.segBtnActive : ''
                  }`}
                >
                  Timing
                </button>
                <button
                  type="button"
                  aria-pressed={notationColorMode === 'monochrome'}
                  onClick={() => onChangeNotationColorMode('monochrome')}
                  className={`${styles.segBtn} ${
                    notationColorMode === 'monochrome' ? styles.segBtnActive : ''
                  }`}
                >
                  Mono
                </button>
              </div>
            )}
          </div>

          {zoomedNotationBars.length > 0 && (
            <div className={styles.notationSheet}>
              <div
                className={`${styles.notationGrid} ${
                  zoomedNotationBars.length === 1 ? styles.notationGridSingle : ''
                }`}
              >
                {zoomedNotationBars.map((nBar, idx) => (
                  <DrumBarSvg
                    key={nBar.barIndex}
                    bar={nBar}
                    colorMode={notationColorMode}
                    showClef={zoomedNotationBars.length === 1 ? true : idx % 2 === 0}
                    showTimeSignature={idx === 0}
                    compact={zoomedNotationBars.length > 1}
                  />
                ))}
              </div>
            </div>
          )}

          <div className={styles.scatterFrame}>
            <svg
              className={styles.scatterSvg}
              viewBox={`0 0 ${SCATTER_W} ${SCATTER_H}`}
              role="img"
              aria-label={`Timing scatter for bar ${zoomStartBar + 1}`}
            >
              {/* ±10 good band */}
              <rect
                x={SCATTER_L}
                y={yForErr(Math.min(scatterScale.goodHalf, scatterScale.yRange))}
                width={SCATTER_PW}
                height={Math.max(
                  0,
                  yForErr(-Math.min(scatterScale.goodHalf, scatterScale.yRange)) -
                    yForErr(Math.min(scatterScale.goodHalf, scatterScale.yRange)),
                )}
                className={styles.scatterGoodBand}
              />

              {/* Y ticks & grid */}
              {computeNiceAxisTicks(scatterScale.yRange).map((tick) => {
                const y = yForErr(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={SCATTER_L}
                      y1={y}
                      x2={SCATTER_W - SCATTER_R}
                      y2={y}
                      className={tick === 0 ? styles.scatterZeroLine : styles.scatterGridSub}
                    />
                    <text
                      x={SCATTER_L - 8}
                      y={y + 3}
                      textAnchor="end"
                      className={styles.scatterAxisText}
                    >
                      {tick === 0 ? `0 ${scatterScale.suffix}` : `${tick > 0 ? '+' : ''}${tick}`}
                    </text>
                  </g>
                );
              })}

              {/* ±snapBoundary dashed guides */}
              {scatterScale.snapBound > 0 && scatterScale.snapBound <= scatterScale.yRange && (
                <>
                  <line
                    x1={SCATTER_L}
                    y1={yForErr(scatterScale.snapBound)}
                    x2={SCATTER_W - SCATTER_R}
                    y2={yForErr(scatterScale.snapBound)}
                    className={styles.scatterSnapLate}
                  />
                  <line
                    x1={SCATTER_L}
                    y1={yForErr(-scatterScale.snapBound)}
                    x2={SCATTER_W - SCATTER_R}
                    y2={yForErr(-scatterScale.snapBound)}
                    className={styles.scatterSnapEarly}
                  />
                </>
              )}

              {/* Vertical beat & subdivision gridlines */}
              {gridTicks.map((tick, idx) => {
                const x = xForBeat(tick.beatPos);
                return (
                  <g key={`${tick.beatPos}-${idx}`}>
                    <line
                      x1={x}
                      y1={SCATTER_T}
                      x2={x}
                      y2={SCATTER_T + SCATTER_PH}
                      className={
                        tick.isBar
                          ? styles.scatterGridBar
                          : tick.isBeat
                            ? styles.scatterGridBeat
                            : styles.scatterGridSub
                      }
                    />
                    {tick.label && (
                      <text
                        x={x}
                        y={SCATTER_H - 12}
                        textAnchor="middle"
                        className={styles.scatterAxisText}
                      >
                        {tick.label}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Wrap-around dashed connectors */}
              {visibleWrapLinks.map((link) => {
                const x1 = xForBeat(link.prev.hit.beatPosition);
                const y1 = yForErr(
                  unit === 'pct' ? link.prev.errorPctOfSubdivision : link.prev.errorMs,
                );
                const x2 = xForBeat(link.next.hit.beatPosition);
                const y2 = yForErr(
                  unit === 'pct' ? link.next.errorPctOfSubdivision : link.next.errorMs,
                );
                return (
                  <line
                    key={link.key}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    className={styles.scatterWrapLink}
                  />
                );
              })}

              {/* Hit markers */}
              {zoomedHits.map(({ qHit, originalIndex }) => {
                const cx = xForBeat(qHit.hit.beatPosition);
                const errVal = unit === 'pct' ? qHit.errorPctOfSubdivision : qHit.errorMs;
                const cy = yForErr(errVal);
                const radius = 3.5 + (Math.max(1, qHit.hit.velocity7) / 127) * 3.8;
                const isActive = activeHitIndex === originalIndex;
                const isWrapped = wrapHitIndices.has(originalIndex);
                const pad = qHit.hit.padLabel ?? `Note ${qHit.hit.midiNote}`;
                return (
                  <g
                    key={originalIndex}
                    onMouseEnter={() => setActiveHitIndex(originalIndex)}
                    onMouseLeave={() => setActiveHitIndex(null)}
                    onClick={() =>
                      setActiveHitIndex((prev) => (prev === originalIndex ? null : originalIndex))
                    }
                  >
                    {(qHit.isOutlier || isWrapped) && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={radius + 3}
                        className={styles.scatterOutlierRing}
                      />
                    )}
                    {isActive && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={radius + 4.5}
                        className={styles.scatterActiveRing}
                      />
                    )}
                    <circle
                      cx={cx}
                      cy={cy}
                      r={radius}
                      className={`${styles.scatterDot} ${groupDotClass(qHit.hit.groupId)}`}
                    >
                      <title>{`${pad} · Bar ${qHit.barIndex + 1} beat ${formatBeatInBar(
                        qHit.gridBeatPosition,
                        beatsPerBar,
                      )} · ${formatSigned(qHit.errorMs, ' ms')} (${formatSigned(
                        qHit.errorPctOfSubdivision,
                        '%',
                      )}) · vel ${qHit.hit.velocity7}${
                        (qHit.unwrapShift ?? 0) !== 0 && qHit.rawErrorMs !== undefined
                          ? ` · unwrapped ${(qHit.unwrapShift ?? 0) > 0 ? '+1' : '−1'} slot (raw ${formatSigned(
                              qHit.rawErrorMs,
                              ' ms',
                            )})`
                          : ''
                      }`}</title>
                    </circle>
                  </g>
                );
              })}
            </svg>
          </div>
        </>
      )}

      <div className={styles.tableWrap}>
        {visibleRows.length === 0 ? (
          <div className={styles.emptyRow}>
            {mode === 'outliers'
              ? 'No outliers match the current filter.'
              : 'No hits match the current view.'}
          </div>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.th}>Bar &amp; beat</th>
                <th className={styles.th}>Pad / instrument</th>
                <th className={styles.th}>Error</th>
                <th className={styles.th}>Velocity</th>
                <th className={styles.th}>Flags</th>
                <th className={styles.th}>Inspect</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ qHit, originalIndex }) => {
                const zone = classifyTimingZone(qHit.errorMs, onTimeHalfWidthMs);
                const errClass =
                  zone === 'early'
                    ? styles.errEarly
                    : zone === 'late'
                      ? styles.errLate
                      : styles.errOnTime;
                const isWrap = wrapHitIndices.has(originalIndex);
                const isHiRes = (qHit.hit.velocity14 & 0x7f) !== 0;
                const isActive = activeHitIndex === originalIndex;
                return (
                  <tr
                    key={originalIndex}
                    onMouseEnter={() => setActiveHitIndex(originalIndex)}
                    onMouseLeave={() => setActiveHitIndex(null)}
                    className={`${styles.tr} ${isActive ? styles.trActive : ''}`}
                  >
                    <td className={`${styles.td} ${styles.mono}`}>
                      Bar {qHit.barIndex + 1} ·{' '}
                      {formatBeatInBar(qHit.gridBeatPosition, beatsPerBar)}
                    </td>
                    <td className={styles.td}>
                      <span className={styles.padCell}>
                        <span className={`${styles.swatch} ${groupDotClass(qHit.hit.groupId)}`} />
                        {qHit.hit.padLabel ?? `Note ${qHit.hit.midiNote}`}
                      </span>
                    </td>
                    <td className={`${styles.td} ${styles.mono}`}>
                      <span className={errClass}>{formatSigned(qHit.errorMs, ' ms')}</span>
                      <span className={styles.errSub}>
                        {formatSigned(qHit.errorPctOfSubdivision, '%')}
                      </span>
                    </td>
                    <td className={`${styles.td} ${styles.mono}`}>
                      {qHit.hit.velocity7}
                      {isHiRes && <span className={styles.hiResPill}>14-bit</span>}
                    </td>
                    <td className={styles.td}>
                      <span className={styles.flagRow}>
                        {qHit.isOutlier && <span className={styles.flagOutlier}>Outlier</span>}
                        {isWrap && <span className={styles.flagWrap}>Wrap</span>}
                        {(qHit.unwrapShift ?? 0) !== 0 && (
                          <span
                            className={styles.flagUnwrapped}
                            title={`Shifted ${(qHit.unwrapShift ?? 0) > 0 ? '+1' : '−1'} slot${
                              qHit.rawErrorMs !== undefined
                                ? ` (raw ${formatSigned(qHit.rawErrorMs, ' ms')} → ${formatSigned(
                                    qHit.errorMs,
                                    ' ms',
                                  )})`
                                : ''
                            }`}
                          >
                            Unwrapped
                          </span>
                        )}
                      </span>
                    </td>
                    <td className={styles.td}>
                      <button
                        type="button"
                        onClick={() => {
                          setMode('bar-zoom');
                          onSelectBar(qHit.barIndex);
                          setActiveHitIndex(originalIndex);
                        }}
                        className={styles.zoomActionBtn}
                      >
                        Zoom
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {tableRows.length > MAX_TABLE_ROWS && (
        <div className={styles.truncatedNote}>
          Showing first {MAX_TABLE_ROWS} of {tableRows.length} hits. Use Bar zoom to inspect
          specific bars.
        </div>
      )}
    </section>
  );
}
