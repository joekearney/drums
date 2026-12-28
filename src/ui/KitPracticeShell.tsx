import { useState, type ReactNode } from 'react';
import type { MidiSessionState } from '../app/useMidiSession';
import { MidiInspectorDrawer } from './MidiInspectorDrawer';
import styles from './KitPracticeShell.module.css';

function statusClassName(state: MidiSessionState['connectionState']): string {
  switch (state) {
    case 'connected':
      return styles.statusConnected ?? '';
    case 'connecting':
      return styles.statusConnecting ?? '';
    case 'unsupported':
    case 'error':
      return styles.statusError ?? '';
    default:
      return styles.statusIdle ?? '';
  }
}

export interface KitPracticeShellProps {
  readonly midi: MidiSessionState;
  readonly headerSlot?: ReactNode;
  readonly practiceSlot?: ReactNode;
}

export function KitPracticeShell({ midi, headerSlot, practiceSlot }: KitPracticeShellProps) {
  const [inspectorOpen, setInspectorOpen] = useState(false);

  const velPct = midi.lastHit ? Math.round((midi.lastHit.velocity7 / 127) * 100) : 0;
  const hhPct = midi.hiHatCc4 !== null ? Math.round((midi.hiHatCc4 / 127) * 100) : 0;

  return (
    <div className={styles.page}>
      <div className={styles.container}>
        <header className={styles.header}>
          <div className={styles.titleRow}>
            <h1 className={styles.title}>Drums — Timing Coach</h1>
            <span className={`${styles.statusBadge} ${statusClassName(midi.connectionState)}`}>
              <span className={styles.statusDot} />
              MIDI {midi.connectionState}
            </span>
          </div>

          <div className={styles.toolbar}>
            <select
              aria-label="Kit profile"
              value={midi.activeProfile.id}
              onChange={(e) => midi.selectProfile(e.target.value)}
              className={styles.select}
            >
              {midi.availableProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void midi.syncFromV51()}
              disabled={midi.syncStatus === 'syncing'}
              title="Reads active kit name, pad notes, and channels from Roland V51 via RQ1 SysEx (requires Receive Exclusive = ON and standalone Chromium)"
              className={`${styles.btn} ${styles.btnSuccess}`}
            >
              {midi.syncStatus === 'syncing' ? 'Syncing V51...' : 'Sync V51 Kit'}
            </button>

            <button
              type="button"
              onClick={() => setInspectorOpen((open) => !open)}
              className={`${styles.btn} ${
                inspectorOpen || midi.learningTarget ? styles.btnPrimary : styles.btnSurface
              }`}
            >
              {inspectorOpen ? 'Hide Inspector & Learn' : 'Inspector & Learn'}
              {midi.learningTarget ? ' ●' : ''}
            </button>

            <button type="button" onClick={midi.reconnect} className={styles.btn}>
              Reconnect
            </button>
          </div>
        </header>

        {headerSlot}

        {midi.error && <div className={`${styles.banner} ${styles.bannerError}`}>{midi.error}</div>}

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

        {practiceSlot}

        <section className={styles.groupBar}>
          <span className={styles.groupBarLabel}>Included Groups</span>
          {midi.groupToggles.map((group) => (
            <button
              key={group.id}
              type="button"
              onClick={() => midi.toggleGroupInclusion(group.id)}
              className={`${styles.groupPill} ${
                group.included ? styles.groupPillIncluded : styles.groupPillExcluded
              }`}
            >
              {group.shortLabel}
            </button>
          ))}
        </section>

        <section className={styles.liveGrid}>
          <div
            key={midi.lastHit?.hitSeq ?? 'empty'}
            className={`${styles.card} ${styles.lastHitCard} ${
              midi.lastHit && !midi.lastHit.isIncluded ? styles.cardMuted : ''
            }`}
          >
            <div className={styles.cardHeader}>
              <span className={styles.eyebrow}>Last Hit</span>
              <span className={styles.totalHits}>
                Total Hits: <span className={styles.totalHitsValue}>{midi.totalHits}</span>
              </span>
            </div>

            {midi.lastHit ? (
              <div className={styles.hitBody}>
                <div className={styles.hitTopRow}>
                  <div className={styles.hitTitleGroup}>
                    <span className={styles.padLabel}>{midi.lastHit.padLabel}</span>
                    <span className={`${styles.badge} ${styles.badgeGroup}`}>
                      {midi.lastHit.groupLabel}
                    </span>
                    {!midi.lastHit.isIncluded && (
                      <span className={`${styles.badge} ${styles.badgeExcluded}`}>Excluded</span>
                    )}
                    {midi.lastHit.isOverride && (
                      <span className={`${styles.badge} ${styles.badgeCustom}`}>Custom</span>
                    )}
                  </div>
                  <div className={styles.noteMeta}>
                    <span className={styles.noteMetaNumber}>{midi.lastHit.note}</span>
                    <span>({midi.lastHit.noteName})</span>
                    <span>Ch {midi.lastHit.channel}</span>
                  </div>
                </div>

                <div className={styles.meterSection}>
                  <div className={styles.meterLabels}>
                    <span>
                      Velocity 7-bit:{' '}
                      <span className={styles.meterValueStrong}>{midi.lastHit.velocity7}</span> /
                      127
                    </span>
                    <span>
                      14-bit:{' '}
                      <span
                        className={
                          midi.lastHit.hasHiResVelocity
                            ? styles.meterValueHiRes
                            : styles.meterValueDim
                        }
                      >
                        {midi.lastHit.velocity14}
                      </span>
                      {midi.lastHit.hasHiResVelocity ? ' (CC#88)' : ''}
                    </span>
                  </div>
                  <div className={styles.meterTrack}>
                    <div
                      className={`${styles.meterFill} ${
                        midi.lastHit.isIncluded ? styles.meterFillAccent : styles.meterFillMuted
                      }`}
                      style={{ width: `${velPct}%` }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className={styles.emptyHit}>
                <p className={styles.emptyHitText}>
                  Hit a pad on your V51 (verify{' '}
                  <span className={styles.inlineCode}>MIDI Tx/Rx Sw = ON</span>) to see live pad
                  detection.
                </p>
                <button
                  type="button"
                  onClick={midi.simulateSampleHit}
                  className={`${styles.btn} ${styles.btnPrimary}`}
                >
                  Simulate Hit
                </button>
              </div>
            )}
          </div>

          <div className={`${styles.card} ${styles.hhCard}`}>
            <div>
              <span className={styles.eyebrow}>Hi-Hat Pedal (CC#4)</span>
              <div className={styles.hhReadout}>
                <span className={styles.hhValue}>
                  {midi.hiHatCc4 !== null ? midi.hiHatCc4 : '—'}
                </span>
                <span className={styles.hhMax}>/ 127</span>
              </div>
            </div>
            <div className={styles.meterSection}>
              <div className={styles.hhScale}>
                <span>Open (0)</span>
                <span>Closed (127)</span>
              </div>
              <div className={styles.meterTrack}>
                <div
                  className={`${styles.meterFill} ${styles.meterFillSuccess}`}
                  style={{ width: `${hhPct}%` }}
                />
              </div>
            </div>
          </div>
        </section>

        {inspectorOpen && <MidiInspectorDrawer state={midi} />}
      </div>
    </div>
  );
}
