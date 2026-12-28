import { useCallback, useEffect, useRef, useState } from 'react';
import { isPreferredAudioOutput, type ClockControllerState } from '../app/useClock';
import type { MidiSessionState } from '../app/useMidiSession';
import type { PracticeSessionState } from '../app/usePracticeSession';
import { MidiInspectorDrawer } from './MidiInspectorDrawer';
import styles from './DebugDrawer.module.css';

export interface DebugDrawerProps {
  readonly clock: ClockControllerState;
  readonly midi: MidiSessionState;
  readonly practice: PracticeSessionState;
  readonly onClose: () => void;
}

export function DebugDrawer({ clock, midi, practice, onClose }: DebugDrawerProps) {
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
            <span className={styles.eyebrow}>Audio &amp; Latency</span>
            <button
              type="button"
              onClick={() => void clock.refreshAudioOutputs()}
              className={styles.linkBtn}
            >
              Refresh Outputs
            </button>
          </div>

          <select
            aria-label="Audio output device"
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
            </p>
          )}
          {clock.sinkError && <p className={styles.hintError}>{clock.sinkError}</p>}

          <div className={styles.latencyRow}>
            <span className={styles.monoMuted}>Auto (base + output):</span>
            <span className={styles.latencyValue}>{clock.autoLatencyMs.toFixed(1)} ms</span>
          </div>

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
            Clock aligns live via <code>AudioContext.getOutputTimestamp()</code>; use manual offset
            only for fine-tuning hardware delay.
          </p>
        </div>
      </div>

      <MidiInspectorDrawer state={midi} />
    </section>
  );
}
