import type {
  DynamicsStats,
  VelocityHistogramColorMode,
  VelocityHistogramData,
} from '../../core/timing';
import styles from './VelocityHistogramSvg.module.css';

export interface VelocityHistogramSvgProps {
  readonly data: VelocityHistogramData;
  readonly colorMode?: VelocityHistogramColorMode;
  readonly ariaLabel?: string;
  readonly compact?: boolean;
  readonly hideHeader?: boolean;
  readonly title?: string;
}

const VIEW_WIDTH = 560;
const FULL_VIEW_HEIGHT = 224;
const COMPACT_VIEW_HEIGHT = 172;
const MARGIN_LEFT = 24;
const MARGIN_RIGHT = 24;
const MARGIN_TOP = 26;
const MARGIN_BOTTOM = 42;
const PLOT_WIDTH = VIEW_WIDTH - MARGIN_LEFT - MARGIN_RIGHT;
const MAX_VELOCITY = 128;

const AXIS_TICKS: readonly number[] = [0, 16, 32, 48, 64, 80, 96, 112, 127];
const DYNAMIC_MARKINGS: ReadonlyArray<{ vel: number; label: string }> = [
  { vel: 20, label: 'pp' },
  { vel: 40, label: 'p' },
  { vel: 60, label: 'mp' },
  { vel: 80, label: 'mf' },
  { vel: 100, label: 'f' },
  { vel: 118, label: 'ff' },
];

function xForVelocity(vel: number): number {
  const clamped = Math.max(0, Math.min(MAX_VELOCITY, vel));
  return MARGIN_LEFT + (clamped / MAX_VELOCITY) * PLOT_WIDTH;
}

function renderWhisker(
  stats: Pick<DynamicsStats, 'count' | 'q1' | 'median' | 'q3'>,
  y: number,
  label: string,
  dotClassName: string,
) {
  if (stats.count === 0) return null;
  const q1X = xForVelocity(stats.q1);
  const q3X = xForVelocity(stats.q3);
  const medianX = xForVelocity(stats.median);
  const iqr = Math.max(0, stats.q3 - stats.q1);
  const labelX = Math.max(
    MARGIN_LEFT + 44,
    Math.min(VIEW_WIDTH - MARGIN_RIGHT - 44, (q1X + q3X) / 2),
  );
  return (
    <g>
      {stats.count >= 2 && (
        <g>
          <title>{`${label}: Q1 ${stats.q1.toFixed(1)} · Median ${stats.median.toFixed(1)} · Q3 ${stats.q3.toFixed(1)} (IQR ${iqr.toFixed(1)})`}</title>
          <line x1={q1X} y1={y} x2={q3X} y2={y} className={styles.iqrLine} />
          <line x1={q1X} y1={y - 3} x2={q1X} y2={y + 3} className={styles.iqrCap} />
          <line x1={q3X} y1={y - 3} x2={q3X} y2={y + 3} className={styles.iqrCap} />
          <text x={labelX} y={y - 6} textAnchor="middle" className={styles.iqrLabel}>
            {`${label} IQR ${iqr.toFixed(1)}`}
          </text>
        </g>
      )}
      <circle cx={medianX} cy={y} r={3} className={dotClassName}>
        <title>{`${label} Median ${stats.median.toFixed(1)}`}</title>
      </circle>
    </g>
  );
}

export function VelocityHistogramSvg({
  data,
  colorMode = 'default',
  ariaLabel = 'Velocity distribution histogram',
  compact = false,
  hideHeader = false,
  title = 'Velocity Distribution (MIDI 0–127)',
}: VelocityHistogramSvgProps) {
  const viewHeight = compact ? COMPACT_VIEW_HEIGHT : FULL_VIEW_HEIGHT;
  const plotHeight = viewHeight - MARGIN_TOP - MARGIN_BOTTOM;
  const plotBottom = MARGIN_TOP + plotHeight;
  const maxBarH = Math.max(16, plotHeight - (compact ? 22 : 28));
  const barGap = 1.5;
  const iqrY = MARGIN_TOP + (compact ? 14 : 20);

  const { layerSplit } = data;
  const showLayers =
    colorMode === 'dynamic-layer' &&
    layerSplit.isBimodal &&
    layerSplit.splitVelocity !== null &&
    layerSplit.ghostStats !== null &&
    layerSplit.accentStats !== null;
  const showBeatRole = colorMode === 'beat-role';

  return (
    <div className={styles.wrapper}>
      {!hideHeader && (
        <div className={styles.header}>
          <span className={styles.title}>{title}</span>
          {showLayers && layerSplit.splitVelocity !== null && (
            <span className={styles.splitReadout}>
              Split at {layerSplit.splitVelocity.toFixed(1)} vel
            </span>
          )}
        </div>
      )}

      <div className={`${styles.svgFrame} ${compact ? styles.svgFrameCompact : ''}`}>
        <svg
          className={styles.svg}
          viewBox={`0 0 ${VIEW_WIDTH} ${viewHeight}`}
          role="img"
          aria-label={ariaLabel}
        >
          {/* Horizontal gridlines */}
          {[0.25, 0.5, 0.75, 1].map((frac) => {
            const y = MARGIN_TOP + plotHeight * (1 - frac);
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

          {/* Histogram bars */}
          {data.totalCount > 0 &&
            data.maxBinCount > 0 &&
            data.bins.map((bin) => {
              if (bin.count === 0) return null;
              const x0 = xForVelocity(bin.min) + barGap / 2;
              const x1 = xForVelocity(bin.max) - barGap / 2;
              const barW = Math.max(1, x1 - x0);
              const totalBarH = Math.max(2, (bin.count / data.maxBinCount) * maxBarH);

              if (showBeatRole) {
                const onH = (bin.onBeatCount / bin.count) * totalBarH;
                const offH = Math.max(0, totalBarH - onH);
                const onY = plotBottom - onH;
                const offY = onY - offH;
                return (
                  <g key={bin.min}>
                    <title>{`Vel ${bin.min}–${bin.max - 1}: ${bin.count} hits (${bin.onBeatCount} on-beat, ${bin.offBeatCount} off-beat)`}</title>
                    {bin.onBeatCount > 0 && (
                      <rect
                        x={x0}
                        y={onY}
                        width={barW}
                        height={Math.max(1.5, onH)}
                        rx={bin.offBeatCount > 0 ? 0 : 2}
                        className={styles.barOnBeat}
                      />
                    )}
                    {bin.offBeatCount > 0 && (
                      <rect
                        x={x0}
                        y={offY}
                        width={barW}
                        height={Math.max(1.5, offH)}
                        rx={2}
                        className={styles.barOffBeat}
                      />
                    )}
                  </g>
                );
              }

              const barClass = showLayers
                ? bin.layer === 'ghost'
                  ? styles.barGhost
                  : styles.barAccent
                : styles.barDefault;
              return (
                <rect
                  key={bin.min}
                  x={x0}
                  y={plotBottom - totalBarH}
                  width={barW}
                  height={totalBarH}
                  rx={2}
                  className={barClass}
                >
                  <title>{`Vel ${bin.min}–${bin.max - 1}: ${bin.count} hits`}</title>
                </rect>
              );
            })}

          {/* Bimodal split line */}
          {showLayers && layerSplit.splitVelocity !== null && (
            <line
              x1={xForVelocity(layerSplit.splitVelocity)}
              y1={MARGIN_TOP}
              x2={xForVelocity(layerSplit.splitVelocity)}
              y2={plotBottom}
              className={styles.splitLine}
            >
              <title>{`Ghost / Accent split at ${layerSplit.splitVelocity.toFixed(1)}`}</title>
            </line>
          )}

          {/* Baseline */}
          <line
            x1={MARGIN_LEFT}
            y1={plotBottom}
            x2={MARGIN_LEFT + PLOT_WIDTH}
            y2={plotBottom}
            className={styles.baseline}
          />

          {/* Whiskers: dual Ghost/Accent when bimodal, single overall otherwise */}
          {data.totalCount > 0 &&
            (showLayers && layerSplit.ghostStats && layerSplit.accentStats ? (
              <>
                {renderWhisker(layerSplit.ghostStats, iqrY, 'Ghost', styles.medianDotGhost ?? '')}
                {renderWhisker(
                  layerSplit.accentStats,
                  iqrY,
                  'Accent',
                  styles.medianDotAccent ?? '',
                )}
              </>
            ) : (
              <>
                <line
                  x1={xForVelocity(data.median)}
                  y1={iqrY}
                  x2={xForVelocity(data.median)}
                  y2={plotBottom}
                  className={styles.medianDropLine}
                />
                {renderWhisker(
                  { count: data.totalCount, q1: data.q1, median: data.median, q3: data.q3 },
                  iqrY,
                  'Median',
                  styles.medianDot ?? '',
                )}
              </>
            ))}

          {/* X-axis tick labels */}
          {AXIS_TICKS.map((tick) => (
            <text
              key={tick}
              x={xForVelocity(tick)}
              y={plotBottom + 16}
              textAnchor="middle"
              className={styles.axisLabel}
            >
              {tick}
            </text>
          ))}

          {/* Musical dynamic markings */}
          {DYNAMIC_MARKINGS.map((mark) => (
            <text
              key={mark.label}
              x={xForVelocity(mark.vel)}
              y={viewHeight - 8}
              textAnchor="middle"
              className={styles.dynamicCaption}
            >
              {mark.label}
            </text>
          ))}
        </svg>
      </div>
    </div>
  );
}
