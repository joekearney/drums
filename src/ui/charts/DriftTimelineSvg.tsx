import { classifyTimingZone, computeNiceAxisTicks, type DriftPoint } from '../../core/timing';
import styles from './DriftTimelineSvg.module.css';

export interface DriftTimelineSvgProps {
  readonly points: readonly DriftPoint[];
  readonly unit?: 'ms' | 'pct';
  readonly range?: number;
  readonly onTimeHalfWidth?: number;
  readonly selectedBarIndex?: number | null;
  readonly flaggedBarIndices?: readonly number[];
  readonly fillBarIndices?: readonly number[];
  readonly onSelectBar?: (barIndex: number) => void;
  readonly ariaLabel?: string;
}

const VIEW_WIDTH = 720;
const VIEW_HEIGHT = 220;
const MARGIN_LEFT = 54;
const MARGIN_RIGHT = 24;
const MARGIN_TOP = 26;
const MARGIN_BOTTOM = 38;
const PLOT_WIDTH = VIEW_WIDTH - MARGIN_LEFT - MARGIN_RIGHT;
const PLOT_HEIGHT = VIEW_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM;
const PLOT_BOTTOM = MARGIN_TOP + PLOT_HEIGHT;

const AUTO_RANGE_RUNGS: readonly number[] = [30, 40, 50, 60, 80, 100, 120, 160];

function formatSigned(value: number, unit: 'ms' | 'pct'): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}${unit === 'pct' ? '%' : ' ms'}`;
}

function computeAutoRange(points: readonly DriftPoint[], unit: 'ms' | 'pct'): number {
  let maxAbs = 25;
  for (const pt of points) {
    const q1 = unit === 'pct' ? pt.q1Pct : pt.q1Ms;
    const q3 = unit === 'pct' ? pt.q3Pct : pt.q3Ms;
    const med = unit === 'pct' ? pt.medianPct : pt.medianMs;
    maxAbs = Math.max(maxAbs, Math.abs(q1), Math.abs(q3), Math.abs(med));
  }
  const padded = maxAbs * 1.15;
  for (const rung of AUTO_RANGE_RUNGS) {
    if (rung >= padded) return rung;
  }
  return Math.max(50, Math.ceil(padded / 20) * 20);
}

function dotClass(value: number, onTimeHalfWidth: number): string {
  const zone = classifyTimingZone(value, onTimeHalfWidth);
  switch (zone) {
    case 'early':
      return styles.dotEarly ?? '';
    case 'on-time':
      return styles.dotOnTime ?? '';
    case 'late':
      return styles.dotLate ?? '';
  }
}

export function DriftTimelineSvg({
  points,
  unit = 'ms',
  range,
  onTimeHalfWidth = 10,
  selectedBarIndex = null,
  flaggedBarIndices = [],
  fillBarIndices = [],
  onSelectBar,
  ariaLabel = 'Bar-by-bar timing drift timeline',
}: DriftTimelineSvgProps) {
  if (points.length === 0) {
    return (
      <div className={styles.wrapper}>
        <div className={styles.header}>
          <span className={styles.title}>Bar-by-bar drift</span>
        </div>
        <div className={styles.emptyState}>No bars recorded yet.</div>
      </div>
    );
  }

  const unitSuffix = unit === 'pct' ? '%' : 'ms';
  const yRange =
    range !== undefined && Number.isFinite(range) && range > 0
      ? range
      : computeAutoRange(points, unit);
  const ticks = computeNiceAxisTicks(yRange);

  const flaggedSet = new Set(flaggedBarIndices);
  const fillSet = new Set(fillBarIndices);

  const yForValue = (val: number): number => {
    const clamped = Math.max(-yRange, Math.min(yRange, val));
    // Late (+) UP, Early (-) DOWN (matches HitStripCanvas).
    return MARGIN_TOP + ((yRange - clamped) / (yRange * 2)) * PLOT_HEIGHT;
  };

  const count = points.length;
  const slotWidth = PLOT_WIDTH / count;
  const xForIdx = (idx: number): number => MARGIN_LEFT + (idx + 0.5) * slotWidth;
  const labelStride = count <= 16 ? 1 : count <= 32 ? 2 : Math.ceil(count / 16);

  const zeroY = yForValue(0);
  const bandTop = yForValue(Math.min(onTimeHalfWidth, yRange));
  const bandBottom = yForValue(-Math.min(onTimeHalfWidth, yRange));

  const polylinePoints = points
    .map((pt, idx) => {
      const med = unit === 'pct' ? pt.medianPct : pt.medianMs;
      return `${xForIdx(idx).toFixed(1)},${yForValue(med).toFixed(1)}`;
    })
    .join(' ');

  const hasAnyFill = fillBarIndices.length > 0;
  const hasAnyWrap = flaggedBarIndices.length > 0;

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <span className={styles.title}>
          Bar-by-bar drift ({unit === 'pct' ? '% of subdivision' : 'ms'}) · click a bar to zoom
        </span>
        <div className={styles.legend}>
          {hasAnyFill && (
            <span className={styles.legendItem}>
              <span className={styles.legendSwatchFill} />
              Likely fill
            </span>
          )}
          {hasAnyWrap && (
            <span className={styles.legendItem}>
              <span className={styles.legendSwatchWrap} />
              Wrap-around flag
            </span>
          )}
          <span>Median + Q1–Q3</span>
        </div>
      </div>

      <div className={styles.svgFrame}>
        <svg
          className={styles.svg}
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          role="img"
          aria-label={ariaLabel}
        >
          {/* Horizontal gridlines + Y ticks */}
          {ticks.map((tick) => {
            const y = yForValue(tick);
            const label = tick === 0 ? `0 ${unitSuffix}` : `${tick > 0 ? '+' : ''}${tick}`;
            return (
              <g key={tick}>
                <line
                  x1={MARGIN_LEFT}
                  y1={y}
                  x2={VIEW_WIDTH - MARGIN_RIGHT}
                  y2={y}
                  className={tick === 0 ? styles.zeroLine : styles.gridLine}
                />
                <text x={MARGIN_LEFT - 8} y={y + 3.5} textAnchor="end" className={styles.axisLabel}>
                  {label}
                </text>
              </g>
            );
          })}

          {/* Green ±10 good band */}
          <rect
            x={MARGIN_LEFT}
            y={bandTop}
            width={PLOT_WIDTH}
            height={Math.max(0, bandBottom - bandTop)}
            className={styles.goodBand}
          />

          {/* Late / Early edge hints */}
          <text x={MARGIN_LEFT + 6} y={MARGIN_TOP + 10} className={styles.edgeCaption}>
            Late ↑
          </text>
          <text x={MARGIN_LEFT + 6} y={PLOT_BOTTOM - 4} className={styles.edgeCaption}>
            Early ↓
          </text>

          {/* Column highlights for likely fills & selected bar */}
          {points.map((pt, idx) => {
            const x = MARGIN_LEFT + idx * slotWidth;
            const isSelected = selectedBarIndex === pt.barIndex;
            const isFill = fillSet.has(pt.barIndex);
            if (!isSelected && !isFill) return null;
            return (
              <rect
                key={`bg-${pt.barIndex}`}
                x={x + 1}
                y={MARGIN_TOP}
                width={Math.max(2, slotWidth - 2)}
                height={PLOT_HEIGHT}
                rx={3}
                className={isSelected ? styles.selectedBand : styles.fillBand}
              />
            );
          })}

          {/* Connected median line */}
          {points.length >= 2 && <polyline points={polylinePoints} className={styles.medianLine} />}

          {/* Per-bar IQR whiskers, dots, wrap indicators, and click targets */}
          {points.map((pt, idx) => {
            const cx = xForIdx(idx);
            const med = unit === 'pct' ? pt.medianPct : pt.medianMs;
            const mean = unit === 'pct' ? pt.meanPct : pt.meanMs;
            const q1 = unit === 'pct' ? pt.q1Pct : pt.q1Ms;
            const q3 = unit === 'pct' ? pt.q3Pct : pt.q3Ms;
            const yMed = yForValue(med);
            const yQ1 = yForValue(q1);
            const yQ3 = yForValue(q3);
            const iqr = Math.max(0, q3 - q1);
            const isSelected = selectedBarIndex === pt.barIndex;
            const isFlagged = flaggedSet.has(pt.barIndex);
            const isFill = fillSet.has(pt.barIndex);
            const showLabel =
              idx % labelStride === 0 || idx === count - 1 || isSelected || isFlagged;

            const tooltipParts = [
              `Bar ${pt.barIndex + 1} (${pt.count} hits)`,
              `Median ${formatSigned(med, unit)}`,
              `Mean ${formatSigned(mean, unit)}`,
              `IQR ${iqr.toFixed(1)}${unit === 'pct' ? '%' : ' ms'}`,
            ];
            if (pt.outlierCount > 0) tooltipParts.push(`${pt.outlierCount} outlier(s)`);
            if (isFill) tooltipParts.push('Likely fill');
            if (isFlagged) tooltipParts.push('Wrap-around flag');

            return (
              <g key={pt.barIndex}>
                {/* Whisker [q1, q3] */}
                {pt.count >= 2 && (
                  <g>
                    <line x1={cx} y1={yQ1} x2={cx} y2={yQ3} className={styles.iqrWhisker} />
                    <line x1={cx - 4} y1={yQ1} x2={cx + 4} y2={yQ1} className={styles.iqrCap} />
                    <line x1={cx - 4} y1={yQ3} x2={cx + 4} y2={yQ3} className={styles.iqrCap} />
                  </g>
                )}

                {/* Wrap-around warning halo & triangle */}
                {isFlagged && (
                  <g>
                    <circle cx={cx} cy={yMed} r={9} className={styles.wrapHalo} />
                    <polygon
                      points={`${cx},${MARGIN_TOP - 13} ${cx - 4.5},${MARGIN_TOP - 5} ${cx + 4.5},${MARGIN_TOP - 5}`}
                      className={styles.wrapTriangle}
                    />
                  </g>
                )}

                {/* Median dot */}
                <circle
                  cx={cx}
                  cy={yMed}
                  r={isSelected ? 5.5 : 4.2}
                  className={`${dotClass(med, onTimeHalfWidth)} ${isSelected ? styles.dotSelected : ''}`}
                />

                {/* X-axis bar number */}
                {showLabel && (
                  <text
                    x={cx}
                    y={PLOT_BOTTOM + 16}
                    textAnchor="middle"
                    className={`${styles.barLabel} ${isSelected ? styles.barLabelSelected : ''}`}
                  >
                    {pt.barIndex + 1}
                  </text>
                )}

                {/* Full-column hit target for easy kit-side tapping */}
                <rect
                  x={MARGIN_LEFT + idx * slotWidth}
                  y={MARGIN_TOP - 14}
                  width={Math.max(8, slotWidth)}
                  height={PLOT_HEIGHT + 34}
                  className={styles.hitTarget}
                  onClick={onSelectBar ? () => onSelectBar(pt.barIndex) : undefined}
                >
                  <title>{tooltipParts.join(' · ')}</title>
                </rect>
              </g>
            );
          })}

          {/* Re-stroke faint zero reference over backgrounds only if empty */}
          {points.length === 0 && (
            <line
              x1={MARGIN_LEFT}
              y1={zeroY}
              x2={VIEW_WIDTH - MARGIN_RIGHT}
              y2={zeroY}
              className={styles.zeroLine}
            />
          )}

          {/* X-axis caption */}
          <text
            x={MARGIN_LEFT + PLOT_WIDTH / 2}
            y={VIEW_HEIGHT - 6}
            textAnchor="middle"
            className={styles.edgeCaption}
          >
            Bar number
          </text>
        </svg>
      </div>
    </div>
  );
}
