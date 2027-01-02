import { useState } from 'react';
import { classifyTimingZone } from '../core/timing';
import type { ClockControllerState } from '../app/useClock';
import type { PracticeSessionState } from '../app/usePracticeSession';
import type { TakeSimulationState } from '../app/useTakeSimulation';
import styles from './ClockControlBar.module.css';

function formatEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0.05) return '';
  if (sec < 10) return ` · ~${sec.toFixed(1)} s`;
  return ` · ~${Math.round(sec)} s`;
}

function formatTrackTime(sec: number): string {
  const isNeg = Number.isFinite(sec) && sec < -0.05;
  const safe = Math.max(0, Number.isFinite(sec) ? Math.abs(sec) : 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${isNeg ? '-' : ''}${m}:${String(s).padStart(2, '0')}`;
}

export interface ClockControlBarProps {
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
  readonly simulation?: TakeSimulationState;
  readonly onAnalyseTake?: () => void;
  readonly onOpenDemoSimulation?: () => void;
}

const BPM_SLIDER_MIN = 40;
const BPM_SLIDER_MAX = 240;
const BPM_TICKS: readonly number[] = [40, 60, 80, 100, 120, 140, 160, 180, 200, 220, 240];

function formatSignedNum(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}`;
}

function formatSignedBpmDelta(value: number): string {
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.1) {
    const rounded = Math.round(value * 100) / 100;
    const safe = rounded === 0 ? 0 : rounded;
    return `${safe > 0 ? '+' : ''}${safe.toFixed(2)}`;
  }
  const rounded = Math.round(value * 10) / 10;
  const safe = rounded === 0 ? 0 : rounded;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}`;
}

export function ClockControlBar({
  clock,
  practice,
  simulation,
  onAnalyseTake,
  onOpenDemoSimulation,
}: ClockControlBarProps) {
  const [mixOpen, setMixOpen] = useState(false);
  const { stats } = practice.analysis;
  const { liveDrift, targetPresetConfig: preset } = practice;
  const isAdaptiveRef = practice.timingReference === 'adaptive';
  const isBackingTrack = clock.mode === 'backing-track' && clock.activeTrack !== null;
  const hasHits = stats.count > 0;
  const pocketPct = hasHits ? practice.pocketWithinPct : 0;
  const pocketToneClass = !hasHits
    ? styles.toneIdle
    : pocketPct >= 70
      ? styles.toneOnTime
      : pocketPct >= 40
        ? styles.toneWarning
        : styles.toneDanger;
  const medianZone = hasHits ? classifyTimingZone(stats.medianMs, preset.onTimeHalfWidthMs) : null;
  const medianToneClass = isAdaptiveRef
    ? hasHits
      ? ''
      : styles.toneIdle
    : medianZone === 'early'
      ? styles.toneEarly
      : medianZone === 'late'
        ? styles.toneLate
        : medianZone === 'on-time'
          ? styles.toneOnTime
          : styles.toneIdle;

  const beats = Array.from({ length: clock.timeSignature.numerator }, (_, i) => i + 1);
  const isSixEight = clock.timeSignature.numerator === 6 && clock.timeSignature.denominator === 8;
  const pulseKey = clock.isRunning && clock.lastBeatEvent ? clock.lastBeatEvent.beatIndex : 'idle';
  const isExternalClock = clock.mode === 'midi-clock-in';
  const isMidiOut = clock.mode === 'midi-clock-out';

  let syncBannerClass = styles.syncBannerMuted ?? '';
  let syncBannerText: string | null = null;
  let syncBannerHint: string | null = null;

  if (isMidiOut) {
    if (clock.clockError) {
      syncBannerClass = styles.syncBannerDanger ?? '';
      syncBannerText = clock.clockError;
    } else if (clock.resolvedMidiOutputName) {
      syncBannerClass = styles.syncBannerAccent ?? '';
      syncBannerText = `MIDI Clock Out → ${clock.resolvedMidiOutputName}`;
      if (!clock.isRunning) {
        syncBannerHint = 'V51: Sync Mode = EXTERNAL, arm CLICK';
      }
    } else {
      syncBannerClass = styles.syncBannerWarning ?? '';
      syncBannerText = 'MIDI Clock Out — no connected MIDI output port';
    }
  } else if (isExternalClock) {
    if (clock.externalSyncStatus === 'free-running') {
      syncBannerClass = styles.syncBannerWarning ?? '';
      syncBannerText = 'Waiting for MIDI Start (0xFA) — live BPM only';
    } else if (clock.externalSyncStatus === 'locked') {
      syncBannerClass = styles.syncBannerSuccess ?? '';
      syncBannerText = 'MIDI Clock In · Phase locked (0xFA + 0xF8)';
    } else {
      syncBannerClass = styles.syncBannerMuted ?? '';
      syncBannerText = 'MIDI Clock In · Waiting for MIDI Start (0xFA) + Clock (0xF8)';
    }
  }

  const isArmedSimulation = Boolean(simulation?.armedTake);
  const isTrackLoading = Boolean(isBackingTrack && clock.backingLoadProgress?.isLoading);
  const beaconAction = isArmedSimulation ? simulation!.toggleSimulation : clock.toggle;
  const beaconDisabled = (isArmedSimulation && !simulation!.canSimulate) || isTrackLoading;

  const baseBpm =
    isBackingTrack && clock.activeTrack
      ? (clock.activeTrack.beatMap.gridInfo.snappedBpm ??
        clock.activeTrack.beatMap.gridInfo.medianBpm ??
        120)
      : 120;
  const isAdaptiveTrack =
    isBackingTrack && clock.activeTrack?.beatMap.gridInfo.chosenMode === 'adaptive-tempo';
  const targetBpm = Math.max(1, Math.round(baseBpm * clock.playbackRate));
  const minTargetBpm = Math.max(20, Math.round(baseBpm * 0.5));
  const maxTargetBpm = Math.round(baseBpm * 1.25);
  const ratePct = Math.round(clock.playbackRate * 100);
  const setTargetBpm = (nextBpm: number) => {
    if (!Number.isFinite(nextBpm) || nextBpm <= 0 || baseBpm <= 0) return;
    clock.setPlaybackRate(nextBpm / baseBpm);
  };

  return (
    <section className={styles.panel} aria-label="Metronome and live timing cockpit">
      {simulation?.armedTakeLoading && (
        <div className={`${styles.syncBanner} ${styles.syncBannerMuted}`} role="status">
          <span>Loading simulation take…</span>
          <div className={styles.simBannerActions}>
            <button
              type="button"
              onClick={simulation.exitSimulation}
              className={styles.simSoundBtn}
            >
              Exit
            </button>
          </div>
        </div>
      )}

      {!simulation?.armedTakeLoading && simulation?.armedTakeNotFoundId && (
        <div className={`${styles.syncBanner} ${styles.syncBannerWarning}`} role="status">
          <span>
            Take &ldquo;{simulation.armedTakeNotFoundId}&rdquo; not found in local history.
          </span>
          <div className={styles.simBannerActions}>
            {onOpenDemoSimulation && (
              <button type="button" onClick={onOpenDemoSimulation} className={styles.simSoundBtn}>
                Open Demo
              </button>
            )}
            <button type="button" onClick={simulation.exitSimulation} className={styles.simStopBtn}>
              Exit
            </button>
          </div>
        </div>
      )}

      {!simulation?.armedTakeLoading &&
        !simulation?.armedTakeNotFoundId &&
        simulation?.isPlaying && (
          <div className={`${styles.syncBanner} ${styles.syncBannerAccent}`} role="status">
            <span>
              Simulating · {simulation.sequenceTitle} ({simulation.emittedHits}/
              {simulation.totalHits} hits)
            </span>
            <div className={styles.simBannerActions}>
              <button
                type="button"
                aria-pressed={!simulation.synthMuted}
                onClick={simulation.toggleSynthMuted}
                className={styles.simSoundBtn}
              >
                {simulation.synthMuted ? 'Sound: Off' : 'Sound: On'}
              </button>
              <button
                type="button"
                onClick={simulation.stopSimulation}
                className={styles.simStopBtn}
              >
                Stop
              </button>
              <button
                type="button"
                onClick={simulation.exitSimulation}
                className={styles.simSoundBtn}
              >
                Exit
              </button>
            </div>
          </div>
        )}

      {!simulation?.armedTakeLoading &&
        !simulation?.armedTakeNotFoundId &&
        !simulation?.isPlaying &&
        simulation?.armedTake && (
          <div className={`${styles.syncBanner} ${styles.syncBannerAccent}`} role="status">
            <span>
              Simulation ready · {simulation.armedTake.title} ({simulation.armedTake.t.length} hits)
              — Space or {simulation.hasRunCurrentArmedTake ? 'Replay' : 'Start'}
            </span>
            <div className={styles.simBannerActions}>
              <button
                type="button"
                aria-pressed={!simulation.synthMuted}
                onClick={simulation.toggleSynthMuted}
                className={styles.simSoundBtn}
              >
                {simulation.synthMuted ? 'Sound: Off' : 'Sound: On'}
              </button>
              <button
                type="button"
                disabled={!simulation.canSimulate}
                title={simulation.blockedReason ?? undefined}
                onClick={simulation.toggleSimulation}
                className={styles.simStartBtn}
              >
                {simulation.hasRunCurrentArmedTake ? 'Replay' : 'Start'}
              </button>
              <button
                type="button"
                onClick={simulation.exitSimulation}
                className={styles.simSoundBtn}
              >
                Exit
              </button>
            </div>
          </div>
        )}

      {syncBannerText && (
        <div className={`${styles.syncBanner} ${syncBannerClass}`} role="status">
          <span>{syncBannerText}</span>
          {syncBannerHint && <span className={styles.syncBannerHint}>{syncBannerHint}</span>}
        </div>
      )}

      {isBackingTrack && clock.activeTrack && (
        <div className={styles.trackBannerWrap}>
          <div className={`${styles.syncBanner} ${styles.syncBannerAccent}`} role="status">
            <div className={styles.trackBannerInfo}>
              <span>
                <strong>{clock.activeTrack.trackTitle}</strong>
                {clock.activeTrack.trackArtist ? ` · ${clock.activeTrack.trackArtist}` : ''}
              </span>
              <span
                className={`${styles.trackStatusPill} ${
                  clock.activeTrack.beatMap.status === 'approved'
                    ? styles.trackStatusApproved
                    : styles.trackStatusDraft
                }`}
              >
                {clock.activeTrack.beatMap.status.toUpperCase()}
              </span>
              {!isTrackLoading && clock.backingLoadProgress?.secondaryLoading && (
                <span className={styles.loadingPill}>Loading other stems…</span>
              )}
            </div>
            <div className={styles.simBannerActions}>
              <button
                type="button"
                onClick={() => setMixOpen((open) => !open)}
                aria-expanded={mixOpen}
                className={styles.simSoundBtn}
              >
                Mix
              </button>
              <button
                type="button"
                onClick={clock.unloadBackingTrack}
                className={styles.simSoundBtn}
              >
                Exit Track
              </button>
            </div>
          </div>
          {isTrackLoading && clock.backingLoadProgress && (
            <div className={styles.trackLoadBar} role="progressbar" aria-valuenow={Math.round(clock.backingLoadProgress.progress01 * 100)}>
              <div className={styles.trackLoadTrack}>
                <div
                  className={styles.trackLoadFill}
                  style={{ width: `${Math.round(Math.max(2, clock.backingLoadProgress.progress01 * 100))}%` }}
                />
              </div>
              <span className={styles.trackLoadText}>
                {clock.backingLoadProgress.phase}{' '}
                {Math.round(clock.backingLoadProgress.progress01 * 100)}%
                {formatEta(clock.backingLoadProgress.etaSec)}
              </span>
            </div>
          )}
        </div>
      )}

      <div className={styles.heroRow}>
        {/* Left: Unified Start/Stop + flashing beat indicator */}
        <div className={styles.beatZone}>
          {isExternalClock && !clock.isRunning ? (
            <button
              type="button"
              disabled
              aria-label="Waiting for external MIDI Start"
              className={`${styles.beaconBtn} ${styles.beaconBtnWaiting}`}
            >
              <span className={styles.beaconLabel}>
                {clock.externalSyncStatus === 'free-running' ? 'BPM' : 'Wait'}
              </span>
            </button>
          ) : clock.accentDownbeat ? (
            <button
              type="button"
              disabled={beaconDisabled}
              onClick={beaconAction}
              aria-label={clock.isRunning ? 'Stop metronome' : 'Start metronome'}
              title={
                beaconDisabled
                  ? (simulation?.blockedReason ?? undefined)
                  : clock.isRunning
                    ? 'Stop [Space]'
                    : 'Start [Space]'
              }
              className={`${styles.multiBeatBtn} ${clock.isRunning ? styles.multiBeatBtnRunning : ''}`}
            >
              {beats.map((beatNum) => {
                const isActive = clock.isRunning && clock.currentBeatInBar === beatNum;
                const isDownbeat = beatNum === 1;
                const isSecondary = isSixEight && beatNum === 4;

                let stateClass = '';
                if (isActive) {
                  stateClass = isDownbeat
                    ? (styles.beatDownbeatActive ?? '')
                    : isSecondary
                      ? (styles.beatSecondaryActive ?? '')
                      : (styles.beatNormalActive ?? '');
                } else if (isDownbeat) {
                  stateClass = styles.beatDownbeatIdle ?? '';
                } else if (isSecondary) {
                  stateClass = styles.beatSecondaryIdle ?? '';
                }

                return (
                  <span key={beatNum} className={`${styles.beatSquare} ${stateClass}`}>
                    {beatNum}
                  </span>
                );
              })}
            </button>
          ) : (
            <button
              type="button"
              disabled={beaconDisabled}
              onClick={beaconAction}
              aria-label={clock.isRunning ? 'Stop metronome' : 'Start metronome'}
              title={
                beaconDisabled
                  ? (simulation?.blockedReason ?? undefined)
                  : clock.isRunning
                    ? 'Stop [Space]'
                    : 'Start [Space]'
              }
              className={`${styles.beaconBtn} ${clock.isRunning ? styles.beaconBtnRunning : ''}`}
            >
              {clock.isRunning && (
                <span
                  key={pulseKey}
                  className={practice.isCountingIn ? styles.beaconFlashCountIn : styles.beaconFlash}
                  aria-hidden="true"
                />
              )}
              <span className={styles.beaconLabel}>
                {clock.isRunning ? (practice.isCountingIn ? 'IN' : 'Stop') : 'Start'}
              </span>
            </button>
          )}
        </div>

        {/* Center: Hero Live Timing Metrics */}
        <div className={styles.metricsZone}>
          {practice.isCountingIn ? (
            <span className={styles.countInBadge}>Count-in…</span>
          ) : preset.simplifiedLiveDisplay ? (
            <>
              <div
                className={styles.metricBlock}
                title={
                  hasHits
                    ? `Median ${formatSignedNum(stats.medianMs)} ms (±${preset.onTimeHalfWidthMs} ms pocket)`
                    : `Target pocket: ±${preset.onTimeHalfWidthMs} ms`
                }
              >
                <span className={styles.metricLabel}>Feel</span>
                {hasHits ? (
                  <span className={`${styles.metricWord} ${medianToneClass ?? ''}`}>
                    {medianZone === 'early' ? 'Ahead' : medianZone === 'late' ? 'Behind' : 'On'}
                  </span>
                ) : (
                  <span className={`${styles.metricValue} ${styles.toneIdle}`}>—</span>
                )}
              </div>
              <div
                className={styles.metricBlock}
                title={
                  isAdaptiveRef
                    ? `Share of hits within ±${preset.pocketTargetMs} ms of your observed local bar position`
                    : undefined
                }
              >
                <span className={styles.metricLabel}>Within ±{preset.pocketTargetMs} ms</span>
                <span className={`${styles.metricValue} ${pocketToneClass ?? ''}`}>
                  {hasHits ? (
                    <>
                      {Math.round(pocketPct)}
                      <span className={styles.metricUnit}>%</span>
                    </>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              <div
                className={styles.metricBlock}
                title={
                  liveDrift.status === 'insufficient'
                    ? 'Play at least 2 bars (8+ hits) to check tempo stability'
                    : `${formatSignedBpmDelta(liveDrift.impliedBpmDelta)} bpm (${formatSignedNum(
                        liveDrift.rateMsPerBar,
                      )} ms/bar)`
                }
              >
                <span className={styles.metricLabel}>Drift</span>
                {liveDrift.status === 'insufficient' ? (
                  <span className={`${styles.metricValue} ${styles.toneIdle}`}>—</span>
                ) : liveDrift.status === 'steady' ? (
                  <span className={`${styles.metricWord} ${styles.toneOnTime}`}>Steady</span>
                ) : liveDrift.status === 'rushing' ? (
                  <span className={`${styles.metricWordCompact} ${styles.toneEarly}`}>
                    Speeding up
                  </span>
                ) : (
                  <span className={`${styles.metricWordCompact} ${styles.toneLate}`}>
                    Slowing down
                  </span>
                )}
              </div>
            </>
          ) : (
            <>
              <div
                className={styles.metricBlock}
                title={
                  isAdaptiveRef
                    ? `Observed pocket offset vs. click · Within ±${preset.pocketTargetMs} ms grades tightness around your observed bar position`
                    : undefined
                }
              >
                <span className={styles.metricLabel}>{isAdaptiveRef ? 'Pocket' : 'Median'}</span>
                <span className={`${styles.metricValue} ${medianToneClass ?? ''}`}>
                  {hasHits ? (
                    <>
                      {formatSignedNum(stats.medianMs)}
                      <span className={styles.metricUnit}>ms</span>
                    </>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              <div
                className={styles.metricBlock}
                title={
                  isAdaptiveRef
                    ? `Share of hits within ±${preset.pocketTargetMs} ms of your observed local bar position`
                    : undefined
                }
              >
                <span className={styles.metricLabel}>Within ±{preset.pocketTargetMs} ms</span>
                <span className={`${styles.metricValue} ${pocketToneClass ?? ''}`}>
                  {hasHits ? (
                    <>
                      {Math.round(pocketPct)}
                      <span className={styles.metricUnit}>%</span>
                    </>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              <div
                className={styles.metricBlock}
                title={
                  liveDrift.status === 'insufficient'
                    ? 'Play at least 2 bars (8+ hits) to estimate live tempo drift'
                    : `${formatSignedNum(liveDrift.rateMsPerBar)} ms/bar (~${liveDrift.effectiveBpm.toFixed(1)} bpm effective)`
                }
              >
                <span className={styles.metricLabel}>Drift</span>
                {liveDrift.status === 'insufficient' ? (
                  <span className={`${styles.metricValue} ${styles.toneIdle}`}>—</span>
                ) : liveDrift.status === 'steady' ? (
                  <span className={`${styles.metricWord} ${styles.toneOnTime}`}>Steady</span>
                ) : (
                  <>
                    <span
                      className={`${styles.metricValue} ${
                        liveDrift.status === 'rushing' ? styles.toneEarly : styles.toneLate
                      }`}
                    >
                      {formatSignedBpmDelta(liveDrift.impliedBpmDelta)}
                      <span className={styles.metricUnit}>bpm</span>
                    </span>
                    <span
                      className={`${styles.metricSub} ${
                        liveDrift.status === 'rushing' ? styles.toneEarly : styles.toneLate
                      }`}
                    >
                      {liveDrift.status === 'rushing' ? 'fast' : 'slow'}
                    </span>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {/* Right: Editable bpm (read-only detected/instantaneous bpm in external or backing-track mode) */}
        <div className={styles.bpmZone}>
          {isBackingTrack ? (
            <>
              <div className={styles.bpmTargetWrap}>
                {isAdaptiveTrack && (
                  <span className={styles.bpmApprox} title="Adaptive-tempo track (scales proportionally around median BPM)">
                    ~
                  </span>
                )}
                <input
                  type="number"
                  aria-label="Target track tempo bpm"
                  min={minTargetBpm}
                  max={maxTargetBpm}
                  step={1}
                  value={targetBpm}
                  onChange={(e) => setTargetBpm(Number(e.target.value))}
                  className={styles.bpmInput}
                />
              </div>
              <div className={styles.backingRateRow}>
                <button
                  type="button"
                  onClick={() => setTargetBpm(targetBpm - 5)}
                  className={styles.rateStepBtn}
                  aria-label="Decrease target BPM by 5"
                >
                  −5
                </button>
                <button
                  type="button"
                  onClick={() => setTargetBpm(targetBpm - 1)}
                  className={styles.rateStepBtn}
                  aria-label="Decrease target BPM by 1"
                >
                  −1
                </button>
                <button
                  type="button"
                  onClick={() => clock.setPlaybackRate(1)}
                  className={`${styles.ratePctBtn} ${ratePct !== 100 ? styles.ratePctBtnModified : ''}`}
                  title={ratePct !== 100 ? 'Click to reset to 100%' : 'Original track speed'}
                >
                  {ratePct}%
                </button>
                <button
                  type="button"
                  onClick={() => setTargetBpm(targetBpm + 1)}
                  className={styles.rateStepBtn}
                  aria-label="Increase target BPM by 1"
                >
                  +1
                </button>
                <button
                  type="button"
                  onClick={() => setTargetBpm(targetBpm + 5)}
                  className={styles.rateStepBtn}
                  aria-label="Increase target BPM by 5"
                >
                  +5
                </button>
              </div>
              {isAdaptiveTrack && (
                <span className={styles.bpmUnit} title="Current instantaneous tempo at playhead">
                  now {clock.bpm.toFixed(1)} bpm
                </span>
              )}
            </>
          ) : isExternalClock ? (
            <>
              <span
                aria-label="External tempo bpm"
                className={`${styles.bpmReadout} ${clock.detectedBpm === null ? styles.toneIdle : ''}`}
              >
                {clock.detectedBpm !== null ? clock.detectedBpm.toFixed(1) : '—'}
              </span>
              <span className={styles.bpmUnit}>bpm (ext)</span>
            </>
          ) : (
            <>
              <input
                type="number"
                aria-label="Tempo bpm"
                min={30}
                max={300}
                step={1}
                value={clock.bpm}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (Number.isFinite(val) && val > 0) {
                    clock.setBpm(val);
                  }
                }}
                className={styles.bpmInput}
              />
              <span className={styles.bpmUnit}>bpm</span>
            </>
          )}
        </div>
      </div>

      {/* Backing-track transport row */}
      {isBackingTrack && clock.activeTrack && (
        <div className={styles.backingTransportWrap}>
          <div className={styles.backingTransportRow}>
            <span className={styles.timeReadout}>
              {formatTrackTime(clock.trackTimeSec)} /{' '}
              {formatTrackTime(clock.activeTrack.beatMap.durationSec)}
            </span>
            <input
              type="range"
              aria-label="Track position"
              min={0}
              max={Math.max(1, clock.activeTrack.beatMap.durationSec)}
              step={0.1}
              value={Math.max(
                0,
                Math.min(clock.activeTrack.beatMap.durationSec, clock.trackTimeSec),
              )}
              onChange={(e) => clock.seek(Number(e.target.value))}
              className={styles.bpmSlider}
            />
            <button
              type="button"
              aria-pressed={clock.loopRange !== null}
              onClick={() => {
                if (clock.loopRange !== null) {
                  clock.setLoop(null);
                  return;
                }
                const tl = clock.backingTimeline;
                if (!tl) return;
                const curBeat = tl.getBeatAtTimeSec(clock.trackTimeSec);
                const curBar = Math.max(0, tl.getBarIndexForBeat(curBeat));
                const startBeat = tl.getBarStartBeat(curBar);
                const endBeat = tl.getBarStartBeat(curBar + 4);
                clock.setLoop({ startBeat, endBeat });
              }}
              className={`${styles.loopBtn} ${clock.loopRange !== null ? styles.loopBtnActive : ''}`}
            >
              {clock.loopRange !== null ? 'Loop On' : 'Loop 4 bars'}
            </button>
            {practice.totalRecordedHits > 0 && (
              <div className={styles.utilityActions}>
                {!clock.isRunning && onAnalyseTake && (
                  <button type="button" onClick={onAnalyseTake} className={styles.analyseBtn}>
                    Analyse
                  </button>
                )}
                <button type="button" onClick={practice.clearTake} className={styles.resetBtn}>
                  Reset
                </button>
              </div>
            )}
          </div>

          {mixOpen && (
            <div className={styles.stemMixRow}>
              <label className={styles.stemSliderLabel}>
                <span>Drumless</span>
                <input
                  type="range"
                  min={0}
                  max={1.25}
                  step={0.05}
                  value={clock.stemMix.noDrums}
                  onChange={(e) => clock.setStemMix({ noDrums: Number(e.target.value) })}
                />
              </label>
              <label className={styles.stemSliderLabel}>
                <span>Original</span>
                <input
                  type="range"
                  min={0}
                  max={1.25}
                  step={0.05}
                  value={clock.stemMix.original}
                  onChange={(e) => clock.setStemMix({ original: Number(e.target.value) })}
                />
              </label>
              <label className={styles.stemSliderLabel}>
                <span>Drums</span>
                <input
                  type="range"
                  min={0}
                  max={1.25}
                  step={0.05}
                  value={clock.stemMix.drums}
                  onChange={(e) => clock.setStemMix({ drums: Number(e.target.value) })}
                />
              </label>
              <label className={styles.stemSliderLabel}>
                <span>Click</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={clock.stemMix.click}
                  onChange={(e) => clock.setStemMix({ click: Number(e.target.value) })}
                />
              </label>
              <label className={styles.accentCheckLabel}>
                <input
                  type="checkbox"
                  checked={clock.accentDownbeat}
                  onChange={(e) => clock.setAccentDownbeat(e.target.checked)}
                />
                <span>Accent Beat 1</span>
              </label>
              <label className={styles.accentCheckLabel}>
                <span>Count-in</span>
                <select
                  aria-label="Count-in bars"
                  value={clock.countInBars}
                  onChange={(e) => clock.setCountInBars(Number(e.target.value) as 0 | 1 | 2)}
                >
                  <option value={0}>0</option>
                  <option value={1}>1 bar</option>
                  <option value={2}>2 bars</option>
                </select>
              </label>
            </div>
          )}
        </div>
      )}

      {/* Slim tempo slider row */}
      {!isBackingTrack && (!isExternalClock || practice.totalRecordedHits > 0) && (
        <div className={`${styles.utilityRow} ${isExternalClock ? styles.utilityRowCompact : ''}`}>
          {!isExternalClock && (
            <div className={styles.sliderSection}>
              <button
                type="button"
                onClick={() => clock.nudgeBpm(-5)}
                className={styles.nudgeBtn}
                aria-label="Decrease tempo by 5 BPM"
              >
                -5
              </button>

              <div className={styles.sliderWrap}>
                <input
                  type="range"
                  aria-label="Tempo slider"
                  min={BPM_SLIDER_MIN}
                  max={BPM_SLIDER_MAX}
                  step={1}
                  value={Math.max(BPM_SLIDER_MIN, Math.min(BPM_SLIDER_MAX, clock.bpm))}
                  onChange={(e) => clock.setBpm(Number(e.target.value))}
                  className={styles.bpmSlider}
                />
                <div className={styles.tickRow} aria-label="Tempo presets">
                  {BPM_TICKS.map((tick, idx) => {
                    const fraction = (tick - BPM_SLIDER_MIN) / (BPM_SLIDER_MAX - BPM_SLIDER_MIN);
                    return (
                      <button
                        key={tick}
                        type="button"
                        onClick={() => clock.setBpm(tick)}
                        style={{ left: `calc(8px + (100% - 16px) * ${fraction})` }}
                        className={`${styles.tickBtn} ${
                          Math.round(clock.bpm) === tick ? styles.tickBtnActive : ''
                        } ${idx % 2 === 1 ? styles.tickAlt : ''}`}
                      >
                        <span className={styles.tickMark} />
                        <span>{tick}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                onClick={() => clock.nudgeBpm(5)}
                className={styles.nudgeBtn}
                aria-label="Increase tempo by 5 BPM"
              >
                +5
              </button>
            </div>
          )}

          {practice.totalRecordedHits > 0 && (
            <div className={styles.utilityActions}>
              {!clock.isRunning && onAnalyseTake && (
                <button type="button" onClick={onAnalyseTake} className={styles.analyseBtn}>
                  Analyse
                </button>
              )}
              <button type="button" onClick={practice.clearTake} className={styles.resetBtn}>
                Reset
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
