import { useState } from 'react';
import { TIME_SIGNATURE_PRESETS, timeSignatureKey, type ClickSubdivision } from '../core/clock';
import { isPreferredAudioOutput, type ClockControllerState } from '../app/useClock';
import styles from './ClockControlBar.module.css';

const SUBDIVISION_OPTIONS: ReadonlyArray<{ value: ClickSubdivision; label: string }> = [
  { value: 1, label: 'Beats only (default)' },
  { value: 2, label: '8ths (×2)' },
  { value: 3, label: 'Triplets (×3)' },
  { value: 4, label: '16ths (×4)' },
];

export interface ClockControlBarProps {
  readonly clock: ClockControllerState;
  readonly displayBar?: number | null;
  readonly isCountingIn?: boolean;
  readonly countInEnabled?: boolean;
  readonly onToggleCountIn?: () => void;
}

export function ClockControlBar({
  clock,
  displayBar,
  isCountingIn = false,
  countInEnabled = false,
  onToggleCountIn,
}: ClockControlBarProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);

  const beats = Array.from({ length: clock.timeSignature.numerator }, (_, i) => i + 1);
  const activeKey = timeSignatureKey(clock.timeSignature);
  const isSixEight = clock.timeSignature.numerator === 6 && clock.timeSignature.denominator === 8;

  return (
    <section className={styles.panel}>
      <div className={styles.mainRow}>
        <div className={styles.beatCluster}>
          <div className={styles.barCounter}>
            <span className={styles.barLabel}>Bar</span>
            <span className={`${styles.barValue} ${isCountingIn ? styles.barValueCountIn : ''}`}>
              {isCountingIn ? 'IN' : (displayBar ?? clock.currentBar)}
            </span>
          </div>
          <div className={styles.beatsRow} aria-label="Beat indicator">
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
                <div key={beatNum} className={`${styles.beatSquare} ${stateClass}`}>
                  {beatNum}
                </div>
              );
            })}
          </div>
        </div>

        <div className={styles.transportCluster}>
          <div className={styles.bpmGroup}>
            <button type="button" onClick={() => clock.nudgeBpm(-5)} className={styles.nudgeBtn}>
              -5
            </button>
            <button type="button" onClick={() => clock.nudgeBpm(-1)} className={styles.nudgeBtn}>
              -1
            </button>
            <div className={styles.bpmReadout}>
              <span className={styles.bpmValue}>{clock.bpm}</span>
              <span className={styles.bpmUnit}>BPM</span>
            </div>
            <button type="button" onClick={() => clock.nudgeBpm(1)} className={styles.nudgeBtn}>
              +1
            </button>
            <button type="button" onClick={() => clock.nudgeBpm(5)} className={styles.nudgeBtn}>
              +5
            </button>
          </div>

          <button
            type="button"
            onClick={clock.toggle}
            className={`${styles.playBtn} ${clock.isRunning ? styles.playBtnRunning : ''}`}
          >
            {clock.isRunning ? 'Stop' : 'Start'}
            <span className={styles.spaceHint}>[Space]</span>
          </button>
        </div>
      </div>

      <div className={styles.controlsRow}>
        <div className={styles.controlsLeft}>
          <input
            type="range"
            aria-label="Tempo BPM"
            min={40}
            max={240}
            step={1}
            value={Math.max(40, Math.min(240, clock.bpm))}
            onChange={(e) => clock.setBpm(Number(e.target.value))}
            className={styles.bpmSlider}
          />

          <div className={styles.pillGroup} role="group" aria-label="Time signature">
            {TIME_SIGNATURE_PRESETS.map((ts) => {
              const key = timeSignatureKey(ts);
              const selected = key === activeKey;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => clock.setTimeSignature(ts)}
                  className={`${styles.pillBtn} ${styles.pillBtnMono} ${
                    selected ? styles.pillBtnAccentActive : ''
                  }`}
                >
                  {key}
                </button>
              );
            })}
          </div>

          {onToggleCountIn && (
            <button
              type="button"
              onClick={onToggleCountIn}
              aria-pressed={countInEnabled}
              className={`${styles.pillBtn} ${countInEnabled ? styles.pillBtnWarningActive : ''}`}
            >
              1-Bar Count-In
            </button>
          )}
        </div>

        <div className={styles.controlsRight}>
          <div className={styles.volumeGroup}>
            <button
              type="button"
              onClick={() => clock.setMuted(!clock.muted)}
              className={`${styles.muteBtn} ${clock.muted ? styles.muteBtnActive : ''}`}
            >
              {clock.muted ? 'Muted' : 'Click'}
            </button>
            <input
              type="range"
              aria-label="Click volume"
              min={0}
              max={1}
              step={0.05}
              value={clock.volume}
              onChange={(e) => clock.setVolume(Number(e.target.value))}
              className={styles.volumeSlider}
            />
          </div>

          <button
            type="button"
            onClick={() => setSettingsOpen((open) => !open)}
            className={styles.settingsToggleBtn}
          >
            {settingsOpen ? 'Hide Audio' : 'Audio & Latency'}
          </button>
        </div>
      </div>

      {settingsOpen && (
        <div className={styles.settingsPanel}>
          <div className={styles.settingsCol}>
            <div className={styles.settingsHeader}>
              <label htmlFor="audio-output-select" className={styles.settingsHeading}>
                Audio Output (V51 USB)
              </label>
              <button
                type="button"
                onClick={() => void clock.refreshAudioOutputs()}
                className={styles.linkBtn}
              >
                Refresh
              </button>
            </div>
            <select
              id="audio-output-select"
              value={clock.sinkId}
              disabled={!clock.supportsSetSinkId}
              onChange={(e) => void clock.setSinkId(e.target.value)}
              className={styles.select}
            >
              <option value="">System Default</option>
              {clock.audioOutputs.map((out) => (
                <option key={out.deviceId} value={out.deviceId}>
                  {out.label}
                  {isPreferredAudioOutput(out.label) ? ' ★' : ''}
                </option>
              ))}
            </select>
            {!clock.supportsSetSinkId && (
              <p className={styles.hintWarning}>
                This browser does not support <code>AudioContext.setSinkId()</code>. On Android
                Chrome, default USB audio routes directly to the V51 in <code>GENERIC</code> mode.
                On desktop, route audio via system sound settings or use Chrome/Edge/Brave.
              </p>
            )}
            {clock.sinkError && <p className={styles.hintError}>{clock.sinkError}</p>}
            <p className={styles.hint}>
              Default mode keeps your V51 permanently on{' '}
              <span className={styles.mono}>INTERNAL</span> sync (zero menu switching).
            </p>
            <div className={styles.offsetRow}>
              <label htmlFor="click-subdivision-select">Audible Subdivision (Playback Only)</label>
              <select
                id="click-subdivision-select"
                value={clock.subdivision}
                onChange={(e) => clock.setSubdivision(Number(e.target.value) as ClickSubdivision)}
                className={styles.select}
              >
                {SUBDIVISION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={styles.settingsCol}>
            <span className={styles.settingsHeading}>Latency Compensation</span>
            <div className={styles.latencyBox}>
              <span className={styles.latencyLabel}>Auto (base + output):</span>
              <span className={styles.latencyValue}>{clock.autoLatencyMs.toFixed(1)} ms</span>
            </div>
            <div className={styles.offsetRow}>
              <label htmlFor="manual-offset-input">Manual Offset (ms)</label>
              <div className={styles.offsetControls}>
                <input
                  id="manual-offset-input"
                  type="number"
                  min={-100}
                  max={100}
                  step={1}
                  value={clock.manualOffsetMs}
                  onChange={(e) => clock.setManualOffsetMs(Number(e.target.value))}
                  className={styles.offsetInput}
                />
                <button
                  type="button"
                  onClick={() => clock.setManualOffsetMs(0)}
                  className={styles.resetBtn}
                >
                  Reset
                </button>
              </div>
            </div>
            <p className={styles.hint}>
              No calibration wizard required. Use manual offset only if fine-tuning feel.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
