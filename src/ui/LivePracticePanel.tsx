import { useCallback } from 'react';
import { getSubdivisionLabel } from '../core/timing';
import type { ClockControllerState } from '../app/useClock';
import type { RollingWindowSec } from '../app/practicePreferencesStorage';
import type { PracticeSessionState } from '../app/usePracticeSession';
import { HitStripCanvas, TimingHistogramSvg, type HitStripBeatSnapshot } from './charts';
import styles from './LivePracticePanel.module.css';

export interface LivePracticePanelProps {
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
}

export function LivePracticePanel({ clock, practice }: LivePracticePanelProps) {
  const { analysis, lastQuantizedHit, stripPoints, terminology } = practice;
  const { stats, detection, histogramMs } = analysis;
  const hasHits = stats.count > 0;
  const detectedLabel = getSubdivisionLabel(detection.subdivision, terminology);

  const getBeatAtTimeMs = useCallback(
    (perfMs: number): HitStripBeatSnapshot => {
      const snap = clock.getBeatAtTimestamp(perfMs);
      return {
        beatPosition: snap.beatPosition,
        beatDurationMs: snap.beatDurationMs,
        beatsPerBar: snap.timeSignature.numerator,
        isRunning: snap.isRunning,
      };
    },
    [clock],
  );

  return (
    <section className={styles.panel} aria-label="Live timing visualizations">
      {practice.showHitStrip && (
        <HitStripCanvas
          points={stripPoints}
          isRunning={clock.isRunning}
          rangeMs={practice.chartRangeMs}
          boundaries={practice.musicalBoundaries}
          getBeatAtTimeMs={getBeatAtTimeMs}
          fallbackBpm={clock.bpm}
          fallbackBeatsPerBar={clock.timeSignature.numerator}
          accentDownbeat={clock.accentDownbeat}
          referenceTimeMs={practice.stopTimeMs}
          lastHitReadout={
            lastQuantizedHit
              ? {
                  errorMs: lastQuantizedHit.errorMs,
                  padLabel:
                    lastQuantizedHit.hit.padLabel ?? `Note ${lastQuantizedHit.hit.midiNote}`,
                  groupId: lastQuantizedHit.hit.groupId ?? 'other',
                }
              : null
          }
        />
      )}

      <div className={styles.histBlock}>
        <TimingHistogramSvg data={histogramMs} boundaries={practice.musicalBoundaries} />
        <div className={styles.footer}>
          <span>
            Outliers{' '}
            <span className={styles.footerValue}>
              {hasHits ? `${Math.round((stats.outlierCount / stats.count) * 100)}%` : '—'}
            </span>
          </span>
          <div className={styles.footerRight}>
            <select
              aria-label="Rolling window"
              value={practice.rollingWindowSec}
              onChange={(e) =>
                practice.setRollingWindowSec(Number(e.target.value) as RollingWindowSec)
              }
              className={styles.windowSelect}
            >
              <option value={15}>Last 15s</option>
              <option value={30}>Last 30s</option>
              <option value={60}>Last 60s</option>
              <option value={0}>All hits</option>
            </select>
            <span className={styles.gridTag}>
              {detection.isAuto ? 'Auto' : 'Manual'} · {detectedLabel}
            </span>
          </div>
        </div>

        {practice.showLegend && (
          <div className={styles.legend} aria-label="Chart legend">
            <span className={styles.legendItem}>
              <span className={styles.dotEarly} />
              Early (&lt; −10 ms)
            </span>
            <span className={styles.legendItem}>
              <span className={styles.bandGood} />
              Good (±10 ms)
            </span>
            <span className={styles.legendItem}>
              <span className={styles.dotLate} />
              Late (&gt; +10 ms)
            </span>
            <span className={styles.legendItem}>
              <span className={styles.spreadSwatch}>
                <span className={styles.spreadMeanTick} />
              </span>
              ±1σ spread around μ (~68% of hits)
            </span>
            <span className={styles.legendItem}>
              <span className={styles.boundarySwatch}>
                <span className={styles.dashEarly} />
                <span className={styles.dashLate} />
              </span>
              1/32 boundary (early / late)
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
