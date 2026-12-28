import {
  computeNiceAxisTicks,
  type HistogramData,
  type MusicalBoundary,
  type TimingZone,
} from '../../core/timing';
import styles from './TimingHistogramSvg.module.css';

export interface TimingHistogramSvgProps {
  readonly data: HistogramData;
  readonly boundaries?: readonly MusicalBoundary[];
  readonly ariaLabel?: string;
}

const VIEW_WIDTH = 560;
const VIEW_HEIGHT = 228;
const MARGIN_LEFT = 24;
const MARGIN_RIGHT = 24;
const MARGIN_TOP = 38;
const MARGIN_BOTTOM = 42;
const PLOT_WIDTH = VIEW_WIDTH - MARGIN_LEFT - MARGIN_RIGHT;
const PLOT_HEIGHT = VIEW_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM;
const PLOT_BOTTOM = MARGIN_TOP + PLOT_HEIGHT;

function formatSignedValue(value: number, unit: 'ms' | 'pct'): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  const suffix = unit === 'pct' ? '%' : ' ms';
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}${suffix}`;
}

function zoneBarClass(zone: TimingZone): string {
  switch (zone) {
    case 'early':
      return styles.barEarly ?? '';
    case 'on-time':
      return styles.barOnTime ?? '';
    case 'late':
      return styles.barLate ?? '';
  }
}

export function TimingHistogramSvg({
  data,
  boundaries = [],
  ariaLabel = 'Timing error distribution histogram',
}: TimingHistogramSvgProps) {
  const unitSuffix = data.unit === 'pct' ? '%' : 'ms';
  const range = Math.max(1, data.range);
  const binCount = data.bins.length;
  const xForValue = (val: number): number => {
    const clamped = Math.max(-range, Math.min(range, val));
    return MARGIN_LEFT + ((clamped + range) / (range * 2)) * PLOT_WIDTH;
  };

  const zeroX = xForValue(0);
  const meanX = xForValue(data.mean);
  const bandLeft = xForValue(data.mean - data.stdDev);
  const bandRight = xForValue(data.mean + data.stdDev);
  const bandWidth = Math.max(0, bandRight - bandLeft);

  const ticks = computeNiceAxisTicks(range);
  const barGap = 1.5;

  const positiveBoundaries = boundaries.filter((b) => b.offsetMs > 0);
  const boundaryKeyText = positiveBoundaries
    .map((b) => `${b.label} = ${Math.round(b.offsetMs)}ms`)
    .join(' · ');

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <span className={styles.title}>
          Timing Distribution ({data.unit === 'pct' ? '% of subdivision' : 'ms'})
        </span>
        <div className={styles.edgeCounts}>
          {data.unit === 'ms' && boundaryKeyText && (
            <span className={styles.boundaryKey}>{boundaryKeyText}</span>
          )}
          {data.underflowCount > 0 && (
            <span className={`${styles.edgePill} ${styles.edgePillEarly}`}>
              &lt;-{Math.round(range)}
              {unitSuffix}: {data.underflowCount}
            </span>
          )}
          {data.overflowCount > 0 && (
            <span className={`${styles.edgePill} ${styles.edgePillLate}`}>
              &gt;+{Math.round(range)}
              {unitSuffix}: {data.overflowCount}
            </span>
          )}
        </div>
      </div>

      <div className={styles.svgFrame}>
        <svg
          className={styles.svg}
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          role="img"
          aria-label={ariaLabel}
        >
          {/* Horizontal gridlines */}
          {[0.25, 0.5, 0.75, 1].map((frac) => {
            const y = MARGIN_TOP + PLOT_HEIGHT * (1 - frac);
            return (
              <line
                key={frac}
                x1={MARGIN_LEFT}
                y1={y}
                x2={MARGIN_LEFT + PLOT_WIDTH}
                y2={y}
                className={styles.gridLine}
              />
            );
          })}

          {/* Green ±10 ms good highlight band (matching Live Hit Strip) */}
          {data.unit === 'ms' && (
            <rect
              x={xForValue(-Math.min(10, range))}
              y={MARGIN_TOP}
              width={Math.max(0, xForValue(Math.min(10, range)) - xForValue(-Math.min(10, range)))}
              height={PLOT_HEIGHT}
              className={styles.goodBand}
            />
          )}

          {/* ±1σ band around mean */}
          {data.totalCount >= 2 && bandWidth > 0 && (
            <g>
              <rect
                x={bandLeft}
                y={MARGIN_TOP}
                width={bandWidth}
                height={PLOT_HEIGHT}
                className={styles.stdBand}
              />
              <line
                x1={bandLeft}
                y1={MARGIN_TOP}
                x2={bandLeft}
                y2={PLOT_BOTTOM}
                className={styles.stdBandEdge}
              />
              <line
                x1={bandRight}
                y1={MARGIN_TOP}
                x2={bandRight}
                y2={PLOT_BOTTOM}
                className={styles.stdBandEdge}
              />
            </g>
          )}

          {/* Histogram bars */}
          {data.totalCount > 0 &&
            binCount > 0 &&
            data.bins.map((bin) => {
              const x0 = xForValue(bin.min) + barGap / 2;
              const x1 = xForValue(bin.max) - barGap / 2;
              const barW = Math.max(1, x1 - x0);
              const barH =
                data.maxBinCount > 0 ? (bin.count / data.maxBinCount) * (PLOT_HEIGHT - 8) : 0;
              const y = PLOT_BOTTOM - barH;
              if (bin.count === 0) return null;
              return (
                <rect
                  key={bin.center}
                  x={x0}
                  y={y}
                  width={barW}
                  height={Math.max(2, barH)}
                  rx={2}
                  className={zoneBarClass(bin.zone)}
                >
                  <title>{`${bin.min.toFixed(0)} to ${bin.max.toFixed(0)} ${unitSuffix}: ${bin.count} hits`}</title>
                </rect>
              );
            })}

          {/* Musical subdivision boundary lines (ms view) */}
          {data.unit === 'ms' &&
            boundaries.map((boundary) => {
              if (Math.abs(boundary.offsetMs) > range) return null;
              const bx = xForValue(boundary.offsetMs);
              const signedMs = `${boundary.offsetMs > 0 ? '+' : ''}${Math.round(boundary.offsetMs)} ms`;
              return (
                <g key={boundary.shortLabel}>
                  <line
                    x1={bx}
                    y1={MARGIN_TOP}
                    x2={bx}
                    y2={PLOT_BOTTOM}
                    className={
                      boundary.offsetMs < 0
                        ? boundary.isSnapBoundary
                          ? styles.boundaryLineEarlySnap
                          : styles.boundaryLineEarly
                        : boundary.isSnapBoundary
                          ? styles.boundaryLineLateSnap
                          : styles.boundaryLineLate
                    }
                  >
                    <title>{`${boundary.label} (${signedMs})`}</title>
                  </line>
                  <text
                    x={bx}
                    y={MARGIN_TOP - 4}
                    textAnchor="middle"
                    className={
                      boundary.offsetMs < 0 ? styles.boundaryLabelEarly : styles.boundaryLabelLate
                    }
                  >
                    {boundary.shortLabel}
                  </text>
                </g>
              );
            })}

          {/* Zero line */}
          <line
            x1={zeroX}
            y1={MARGIN_TOP}
            x2={zeroX}
            y2={PLOT_BOTTOM}
            className={styles.zeroLine}
          />

          {/* Baseline */}
          <line
            x1={MARGIN_LEFT}
            y1={PLOT_BOTTOM}
            x2={MARGIN_LEFT + PLOT_WIDTH}
            y2={PLOT_BOTTOM}
            className={styles.baseline}
          />

          {/* Mean (μ) and std dev (σ) marker + label */}
          {data.totalCount > 0 && (
            <g>
              <line
                x1={meanX}
                y1={MARGIN_TOP}
                x2={meanX}
                y2={PLOT_BOTTOM}
                className={styles.meanLine}
              />
              <polygon
                points={`${meanX},${MARGIN_TOP + 2} ${meanX - 5},${MARGIN_TOP - 6} ${meanX + 5},${MARGIN_TOP - 6}`}
                className={styles.meanMarker}
              />
              <text
                x={Math.max(MARGIN_LEFT + 76, Math.min(VIEW_WIDTH - MARGIN_RIGHT - 76, meanX))}
                y={MARGIN_TOP - 20}
                textAnchor="middle"
                className={styles.meanLabel}
              >
                {data.totalCount >= 2
                  ? `μ ${formatSignedValue(data.mean, data.unit)} · σ ${(Math.round(data.stdDev * 10) / 10).toFixed(1)}${data.unit === 'pct' ? '%' : ' ms'}`
                  : `μ ${formatSignedValue(data.mean, data.unit)}`}
              </text>
            </g>
          )}

          {/* X-axis tick labels */}
          {ticks.map((tick) => {
            const x = xForValue(tick);
            const label = tick === 0 ? `0 ${unitSuffix}` : `${tick > 0 ? '+' : ''}${tick}`;
            return (
              <text
                key={tick}
                x={x}
                y={PLOT_BOTTOM + 16}
                textAnchor="middle"
                className={styles.axisLabel}
              >
                {label}
              </text>
            );
          })}

          {/* Early / Late captions */}
          <text
            x={MARGIN_LEFT}
            y={VIEW_HEIGHT - 8}
            textAnchor="start"
            className={styles.zoneCaption}
          >
            ← Early
          </text>
          <text
            x={VIEW_WIDTH - MARGIN_RIGHT}
            y={VIEW_HEIGHT - 8}
            textAnchor="end"
            className={styles.zoneCaption}
          >
            Late →
          </text>
        </svg>
      </div>
    </div>
  );
}
