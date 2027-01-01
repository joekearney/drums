import { useCallback, useEffect, useRef, useState } from 'react';
import { isPreferredAudioOutput, type ClockControllerState } from '../app/useClock';
import type { MidiSessionState } from '../app/useMidiSession';
import type { PracticeSessionState } from '../app/usePracticeSession';
import type { TakeSimulationState } from '../app/useTakeSimulation';
import { MidiInspectorDrawer } from './MidiInspectorDrawer';
import styles from './DebugDrawer.module.css';

export interface DebugDrawerProps {
  readonly clock: ClockControllerState;
  readonly midi: MidiSessionState;
  readonly practice: PracticeSessionState;
  readonly simulation?: TakeSimulationState;
  readonly onOpenDemoSimulation?: () => void;
  readonly onClose: () => void;
}

export function DebugDrawer({
  clock,
  midi,
  practice,
  simulation,
  onOpenDemoSimulation,
  onClose,
}: DebugDrawerProps) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyDebug = useCallback(async () => {
    const text = practice.buildDebugReport();
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {
        ok = false;
      }
    }
    setCopyStatus(ok ? 'copied' : 'error');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopyStatus('idle');
      copyTimerRef.current = null;
    }, 2000);
  }, [practice]);

  const velPct = midi.lastHit ? Math.round((midi.lastHit.velocity7 / 127) * 100) : 0;
  const hhPct = midi.hiHatCc4 !== null ? Math.round((midi.hiHatCc4 / 127) * 100) : 0;

  return (
    <section className={styles.drawer} aria-label="Debug and hardware diagnostics">
      <div className={styles.header}>
        <h2 className={styles.title}>
          Debug &amp; Hardware · <span className={styles.monoMuted}>{midi.activeProfile.name}</span>
        </h2>
        <div className={styles.actions}>
          <button
            type="button"
            onClick={() => void handleCopyDebug()}
            className={`${styles.btn} ${styles.btnPrimary}`}
          >
            {copyStatus === 'copied'
              ? 'Copied!'
              : copyStatus === 'error'
                ? 'Copy failed'
                : 'Copy Debug'}
          </button>
          <button type="button" onClick={midi.simulateSampleHit} className={styles.btn}>
            Simulate Hit
          </button>
          {simulation && (
            <>
              {simulation.isPlaying ? (
                <button
                  type="button"
                  onClick={simulation.stopSimulation}
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  Stop Simulation
                </button>
              ) : simulation.armedTake ? (
                <button
                  type="button"
                  onClick={simulation.toggleSimulation}
                  disabled={!simulation.canSimulate}
                  title={simulation.blockedReason ?? 'Start simulating the loaded take'}
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  {simulation.hasRunCurrentArmedTake ? 'Replay Simulation' : 'Start Simulation'}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenDemoSimulation) {
                      onOpenDemoSimulation();
                    } else {
                      void simulation.startDemoSimulation();
                    }
                  }}
                  disabled={!simulation.canSimulate}
                  title={simulation.blockedReason ?? 'Open the demo take in simulation mode'}
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  Simulate Demo
                </button>
              )}
              <button
                type="button"
                aria-pressed={!simulation.synthMuted}
                onClick={simulation.toggleSynthMuted}
                className={styles.btn}
              >
                {simulation.synthMuted ? 'Sim Sound: Off' : 'Sim Sound: On'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void midi.syncFromV51()}
            disabled={midi.syncStatus === 'syncing'}
            className={`${styles.btn} ${styles.btnSuccess}`}
          >
            {midi.syncStatus === 'syncing' ? 'Syncing…' : 'Sync V51 Kit'}
          </button>
          <button type="button" onClick={midi.reconnect} className={styles.btn}>
            Reconnect MIDI
          </button>
          <button type="button" onClick={onClose} className={styles.btn}>
            Close
          </button>
        </div>
      </div>

      {simulation?.isPlaying && (
        <div className={`${styles.banner} ${styles.bannerInfo}`}>
          Simulating {simulation.sequenceTitle} — {simulation.emittedHits}/{simulation.totalHits}{' '}
          hits
        </div>
      )}

      {midi.syncMessage && (
        <div
          className={`${styles.banner} ${
            midi.syncStatus === 'error'
              ? styles.bannerError
              : midi.syncStatus === 'success'
                ? styles.bannerSuccess
                : styles.bannerInfo
          }`}
        >
          {midi.syncMessage}
        </div>
      )}

      <div className={styles.cardsGrid}>
        <div className={styles.card}>
          <div className={styles.cardHeader}>
            <span className={styles.eyebrow}>Last Hit &amp; Hi-Hat Pedal (CC#4)</span>
            <span className={styles.monoMuted}>Total: {midi.totalHits}</span>
          </div>

          {midi.lastHit ? (
            <>
              <div className={styles.hitTitleRow}>
                <span className={styles.padLabel}>{midi.lastHit.padLabel}</span>
                <div className={styles.actions}>
                  <span className={styles.badgeGroup}>{midi.lastHit.groupLabel}</span>
                  {!midi.lastHit.isIncluded && (
                    <span className={styles.badgeExcluded}>Excluded</span>
                  )}
                </div>
              </div>
              <div className={styles.hhRow}>
                <span>
                  Note {midi.lastHit.note} ({midi.lastHit.noteName}) · Ch {midi.lastHit.channel}
                </span>
                <span>
                  vel7: {midi.lastHit.velocity7} · vel14: {midi.lastHit.velocity14}
                  {midi.lastHit.hasHiResVelocity ? ' (CC#88)' : ''}
                </span>
              </div>
              <div className={styles.meterTrack}>
                <div
                  className={`${styles.meterFill} ${styles.meterFillAccent}`}
                  style={{ width: `${velPct}%` }}
                />
              </div>
            </>
          ) : (
            <p className={styles.hint}>
              Hit a pad on your V51 or click Simulate Hit to verify incoming MIDI.
            </p>
          )}

          <div className={styles.hhRow}>
            <span>Hi-Hat Pedal (CC#4)</span>
            <span>{midi.hiHatCc4 !== null ? `${midi.hiHatCc4} / 127` : '—'}</span>
          </div>
          <div className={styles.meterTrack}>
            <div
              className={`${styles.meterFill} ${styles.meterFillSuccess}`}
              style={{ width: `${hhPct}%` }}
            />
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.cardHeader}>
            <span className={styles.eyebrow}>
              {clock.mode === 'web-audio' ? 'Audio & Latency' : 'Clock & Latency'}
            </span>
            {clock.mode === 'web-audio' && clock.supportsSetSinkId && (
              <button
                type="button"
                onClick={() => void clock.refreshAudioOutputs()}
                className={styles.linkBtn}
              >
                Refresh Outputs
              </button>
            )}
          </div>

          {clock.mode === 'web-audio' ? (
            <>
              {clock.supportsSetSinkId && clock.audioOutputs.length > 0 ? (
                <select
                  aria-label="Audio output device"
                  value={clock.sinkId}
                  onChange={(e) => void clock.setSinkId(e.target.value)}
                  className={styles.select}
                >
                  <option value="">System Default</option>
                  {clock.audioOutputs.map((out) => (
                    <option key={out.deviceId} value={out.deviceId}>
                      {out.label}
                      {clock.multiChannelAudio && out.channelCount
                        ? ` (${out.channelCount} ch)`
                        : ''}
                      {isPreferredAudioOutput(out.label) ? ' ★' : ''}
                    </option>
                  ))}
                </select>
              ) : clock.supportsSetSinkId ? (
                <p className={styles.hint}>
                  Browser output enumeration is redacted without mic permission. Clicks use the
                  system default audio output (route V51 via macOS/Android audio settings).
                </p>
              ) : (
                <p className={styles.hintWarning}>
                  This browser does not support <code>AudioContext.setSinkId()</code>. On Android
                  Chrome, default USB audio routes directly to the V51 in <code>GENERIC</code> mode.
                </p>
              )}
              {clock.sinkError && <p className={styles.hintError}>{clock.sinkError}</p>}

              <div className={styles.latencyRow}>
                <span className={styles.monoMuted}>
                  {clock.multiChannelAudio ? 'Hardware latency:' : 'Auto (base + output):'}
                </span>
                <span className={styles.latencyValue}>{clock.autoLatencyMs.toFixed(1)} ms</span>
              </div>
              {clock.multiChannelAudio && (
                <div className={styles.latencyRow}>
                  <span className={styles.monoMuted}>
                    Click bus:{' '}
                    {clock.resolvedClickChannelAssignment?.mode === 'mono'
                      ? `Mono Ch ${clock.resolvedClickChannelAssignment.channel + 1}`
                      : `Stereo ${(clock.resolvedClickChannelAssignment?.left ?? 0) + 1}–${(clock.resolvedClickChannelAssignment?.right ?? 1) + 1}`}
                    {clock.resolvedAudioDeviceName ? ` · ${clock.resolvedAudioDeviceName}` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => void clock.playTestTone()}
                    disabled={Boolean(clock.testTonePlaying)}
                    className={styles.btn}
                  >
                    {clock.testTonePlaying ? 'Playing…' : 'Test Tone'}
                  </button>
                </div>
              )}
            </>
          ) : clock.mode === 'midi-clock-out' ? (
            <>
              <div className={styles.latencyRow}>
                <span className={styles.monoMuted}>Clock mode:</span>
                <span className={styles.monoMuted}>MIDI Clock Out (0xFA + 0xF8)</span>
              </div>
              <div className={styles.latencyRow}>
                <span className={styles.monoMuted}>Output port:</span>
                <span className={styles.latencyValue}>
                  {clock.resolvedMidiOutputName ?? 'None connected'}
                </span>
              </div>
              {clock.clockError && <p className={styles.hintError}>{clock.clockError}</p>}
            </>
          ) : (
            <>
              <div className={styles.latencyRow}>
                <span className={styles.monoMuted}>Clock mode:</span>
                <span className={styles.monoMuted}>MIDI Clock In (strict MIDI 1.0)</span>
              </div>
              <div className={styles.latencyRow}>
                <span className={styles.monoMuted}>Sync status:</span>
                <span className={styles.latencyValue}>
                  {clock.externalSyncStatus === 'locked'
                    ? 'Phase locked'
                    : clock.externalSyncStatus === 'free-running'
                      ? 'Free-running (no 0xFA)'
                      : 'Idle'}
                </span>
              </div>
              <div className={styles.latencyRow}>
                <span className={styles.monoMuted}>Detected BPM:</span>
                <span className={styles.latencyValue}>
                  {clock.detectedBpm !== null ? `${clock.detectedBpm.toFixed(1)} bpm` : '—'}
                </span>
              </div>
            </>
          )}

          <div className={styles.latencyRow}>
            <label htmlFor="debug-manual-offset">Manual Offset (ms)</label>
            <div className={styles.offsetControls}>
              <input
                id="debug-manual-offset"
                type="number"
                min={-250}
                max={250}
                step={1}
                value={clock.manualOffsetMs}
                onChange={(e) => clock.setManualOffsetMs(Number(e.target.value))}
                className={styles.offsetInput}
              />
              <button
                type="button"
                onClick={() => clock.setManualOffsetMs(0)}
                className={styles.btn}
              >
                Reset
              </button>
            </div>
          </div>

          <p className={styles.hint}>
            {clock.mode === 'web-audio'
              ? clock.multiChannelAudio
                ? 'CoreAudio and CoreMIDI share mach_absolute_time inside drums-engine; use manual offset only for external hardware delay.'
                : 'Clock aligns live via AudioContext.getOutputTimestamp(); use manual offset only for fine-tuning hardware delay.'
              : 'Use manual offset only for fine-tuning USB/hardware latency.'}
          </p>
        </div>
      </div>

      <MidiInspectorDrawer state={midi} />
    </section>
  );
}
