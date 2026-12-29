import { useCallback } from 'react';
import { getSubdivisionLabel } from '../core/timing';
import type { ClockControllerState } from '../app/useClock';
import type { RollingWindowSec } from '../core/storage';
import type { PracticeSessionState } from '../app/usePracticeSession';
import { HitStripCanvas, TimingHistogramSvg, type HitStripBeatSnapshot } from './charts';
import { LiveNotationStrip } from './notation';
import styles from './LivePracticePanel.module.css';

export interface LivePracticePanelProps {
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
  readonly isTakeSaved?: boolean;
}

export function LivePracticePanel({
  clock,
  practice,
  isTakeSaved = false,
}: LivePracticePanelProps) {
  const {
    analysis,
    lastQuantizedHit,
    stripPoints,
    terminology,
    targetPresetConfig: preset,
  } = practice;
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
          onTimeHalfWidthMs={preset.onTimeHalfWidthMs}
          adaptiveReference={practice.timingReference === 'adaptive'}
          pocketCenterMs={practice.pocketCenterMs}
          driftSteadyMsPerBar={preset.driftSteadyMsPerBar}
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
                  zone: stripPoints[stripPoints.length - 1]?.zone,
                }
              : null
          }
        />
      )}

      {practice.showLiveNotation && (
        <LiveNotationStrip
          hits={practice.liveNotationHits}
          takeId={practice.currentTakeId}
          timeSignature={clock.timeSignature}
          subdivision={detection.subdivision}
          isRunning={clock.isRunning}
          isCountingIn={practice.isCountingIn}
          driftTolerant={practice.adaptivePlacement}
          minVelocity={practice.minVelocity}
          flamMaxGapMs={practice.flamMaxGapMs}
          onTimeHalfWidthMs={preset.onTimeHalfWidthMs}
          outlierThresholdMs={preset.outlierThresholdMs}
          outlierPctThreshold={preset.outlierPctThreshold}
          getTakeBeatAtTimeMs={practice.getTakeBeatAtTimeMs}
          fallbackBpm={clock.bpm}
        />
      )}

      <div className={styles.histBlock}>
        <TimingHistogramSvg
          data={histogramMs}
          boundaries={practice.musicalBoundaries}
          onTimeHalfWidth={preset.onTimeHalfWidthMs}
          onTimeCenter={practice.pocketCenterMs}
        />
        <div className={styles.footer}>
          <span>
            Outliers{' '}
            <span className={styles.footerValue}>
              {hasHits ? `${Math.round((stats.outlierCount / stats.count) * 100)}%` : '—'}
            </span>
            {!clock.isRunning && isTakeSaved && hasHits && (
              <span className={styles.savedTag}>Saved</span>
            )}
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
      </div>
    </section>
  );
}
