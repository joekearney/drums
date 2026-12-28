import { classifyTimingZone, type SubdivisionGrid, type SubdivisionMode } from '../core/timing';
import type { PracticeSessionState } from '../app/usePracticeSession';
import { HitStripCanvas, TimingHistogramSvg } from './charts';
import styles from './LivePracticePanel.module.css';

export interface LivePracticePanelProps {
  readonly practice: PracticeSessionState;
  readonly clockIsRunning: boolean;
  readonly onSimulateHit: () => void;
}

const GRID_SHORT_LABELS: Readonly<Record<SubdivisionGrid, string>> = {
  1: '1/4',
  2: '8th',
  3: 'Triplet',
  4: '16th',
  6: '6-tuplet',
};

const SUBDIVISION_BUTTONS: ReadonlyArray<{ mode: SubdivisionMode; label: string }> = [
  { mode: 'auto', label: 'Auto' },
  { mode: 1, label: '1/4' },
  { mode: 2, label: '8th' },
  { mode: 3, label: 'Triplet' },
  { mode: 4, label: '16th' },
  { mode: 6, label: '6-tuplet' },
];

function formatSignedMs(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)} ms`;
}

function formatMs(value: number): string {
  return `${(Math.round(value * 10) / 10).toFixed(1)} ms`;
}

function formatPct(value: number): string {
  return `${Math.round(value)}%`;
}

export function LivePracticePanel({
  practice,
  clockIsRunning,
  onSimulateHit,
}: LivePracticePanelProps) {
  const { analysis, lastQuantizedHit, stripPoints, subdivisionMode } = practice;
  const { stats, detection, histogramMs } = analysis;
  const hasHits = stats.count > 0;
  const detectedLabel = GRID_SHORT_LABELS[detection.subdivision];

  const meanZone = hasHits ? classifyTimingZone(stats.meanMs) : null;
  const meanToneClass =
    meanZone === 'early'
      ? styles.toneEarly
      : meanZone === 'late'
        ? styles.toneLate
        : meanZone === 'on-time'
          ? styles.toneOnTime
          : styles.toneIdle;

  let statusClass = '';
  let statusText = 'Ready';
  if (practice.isCountingIn) {
    statusClass = styles.statusCountIn ?? '';
    statusText = 'Count-In…';
  } else if (clockIsRunning) {
    statusClass = styles.statusRecording ?? '';
    statusText = `Recording · ${stats.count} ${stats.count === 1 ? 'hit' : 'hits'}`;
  } else if (practice.totalRecordedHits > 0) {
    statusClass = styles.statusSummary ?? '';
    statusText = `Take Summary · ${stats.count} ${stats.count === 1 ? 'hit' : 'hits'}`;
  }

  return (
    <section className={styles.panel} aria-label="Live practice timing feedback">
      <div className={styles.controlStrip}>
        <div className={styles.statusCluster}>
          <span className={`${styles.statusPill} ${statusClass}`}>
            <span className={styles.statusDot} />
            {statusText}
          </span>
          {practice.wakeLock.active && <span className={styles.awakePill}>Screen Awake</span>}
          {practice.excludedHitCount > 0 && (
            <span className={styles.excludedNote}>{practice.excludedHitCount} excluded</span>
          )}
        </div>

        <div className={styles.controlsRight}>
          <div className={styles.subdivGroup} role="group" aria-label="Quantizer subdivision">
            {SUBDIVISION_BUTTONS.map(({ mode, label }) => {
              const selected = subdivisionMode === mode;
              const displayLabel = mode === 'auto' ? `Auto (${detectedLabel})` : label;
              return (
                <button
                  key={String(mode)}
                  type="button"
                  onClick={() => practice.setSubdivisionMode(mode)}
                  aria-pressed={selected}
                  className={`${styles.subdivBtn} ${selected ? styles.subdivBtnActive : ''}`}
                >
                  {displayLabel}
                </button>
              );
            })}
          </div>

          {practice.totalRecordedHits > 0 && (
            <button type="button" onClick={practice.clearTake} className={styles.actionBtn}>
              Reset Take
            </button>
          )}

          <button type="button" onClick={onSimulateHit} className={styles.actionBtn}>
            Simulate Hit
          </button>
        </div>
      </div>

      <HitStripCanvas
        points={stripPoints}
        isRunning={clockIsRunning}
        referenceTimeMs={practice.stopTimeMs}
        lastHitReadout={
          lastQuantizedHit
            ? {
                errorMs: lastQuantizedHit.errorMs,
                padLabel: lastQuantizedHit.hit.padLabel ?? `Note ${lastQuantizedHit.hit.midiNote}`,
                groupId: lastQuantizedHit.hit.groupId ?? 'other',
              }
            : null
        }
      />

      <div className={styles.analysisGrid}>
        <div className={styles.card}>
          <TimingHistogramSvg data={histogramMs} />
        </div>

        <div className={`${styles.card} ${styles.statsCard}`}>
          <div className={styles.statsHeader}>
            <span className={styles.eyebrow}>Live Timing Summary</span>
            <span className={styles.gridTag}>
              {detection.isAuto ? 'Auto' : 'Manual'} · {detectedLabel}
            </span>
          </div>

          <div className={styles.heroRow}>
            <div className={styles.heroMetric}>
              <span className={styles.metricLabel}>Mean Error</span>
              <span className={`${styles.heroValue} ${meanToneClass ?? ''}`}>
                {hasHits ? formatSignedMs(stats.meanMs) : '—'}
              </span>
            </div>
            <div className={styles.heroMetric}>
              <span className={styles.metricLabel}>Std Dev (σ)</span>
              <span className={`${styles.heroValue} ${hasHits ? '' : styles.toneIdle}`}>
                {hasHits ? formatMs(stats.stdDevMs) : '—'}
              </span>
            </div>
          </div>

          <div className={styles.subMetricsGrid}>
            <div className={styles.subMetric}>
              <span className={styles.metricLabel}>Within ±10 ms</span>
              <span className={styles.subValue}>
                {hasHits ? formatPct(stats.pctWithin10ms) : '—'}
              </span>
            </div>
            <div className={styles.subMetric}>
              <span className={styles.metricLabel}>Within ±20 ms</span>
              <span className={styles.subValue}>
                {hasHits ? formatPct(stats.pctWithin20ms) : '—'}
              </span>
            </div>
            <div className={styles.subMetric}>
              <span className={styles.metricLabel}>Median</span>
              <span className={styles.subValue}>
                {hasHits ? formatSignedMs(stats.medianMs) : '—'}
              </span>
            </div>
            <div className={styles.subMetric}>
              <span className={styles.metricLabel}>IQR</span>
              <span className={styles.subValue}>{hasHits ? formatMs(stats.iqrMs) : '—'}</span>
            </div>
          </div>

          <div className={styles.footerStats}>
            <span>
              Included Hits: <span className={styles.footerValue}>{stats.count}</span>
            </span>
            <span>
              Outliers: <span className={styles.footerValue}>{stats.outlierCount}</span>
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
