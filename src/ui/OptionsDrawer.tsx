import { TIME_SIGNATURE_PRESETS, timeSignatureKey, type ClickSubdivision } from '../core/clock';
import { getSubdivisionLabel, type SubdivisionMode } from '../core/timing';
import type { ClockControllerState } from '../app/useClock';
import type { MidiSessionState } from '../app/useMidiSession';
import type { RollingWindowSec } from '../app/practicePreferencesStorage';
import type { PracticeSessionState } from '../app/usePracticeSession';
import styles from './OptionsDrawer.module.css';

export interface OptionsDrawerProps {
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
  readonly midi: MidiSessionState;
  readonly onClose: () => void;
}

const QUANT_MODES: readonly SubdivisionMode[] = ['auto', 1, 2, 3, 4, 6];
const ROLLING_WINDOW_OPTIONS: ReadonlyArray<{ value: RollingWindowSec; label: string }> = [
  { value: 0, label: 'Off' },
  { value: 15, label: '15 s' },
  { value: 30, label: '30 s' },
  { value: 60, label: '60 s' },
];

export function OptionsDrawer({ clock, practice, midi, onClose }: OptionsDrawerProps) {
  const activeTsKey = timeSignatureKey(clock.timeSignature);
  const detectedLabel = getSubdivisionLabel(
    practice.analysis.detection.subdivision,
    practice.terminology,
  );
  const usesBars = clock.accentDownbeat || practice.countInEnabled;

  const clickSubdivOptions: ReadonlyArray<{ value: ClickSubdivision; label: string }> = [
    { value: 1, label: 'Beats only' },
    { value: 2, label: `${getSubdivisionLabel(2, practice.terminology)} (×2)` },
    { value: 3, label: 'Triplets (×3)' },
    { value: 4, label: `${getSubdivisionLabel(4, practice.terminology)} (×4)` },
  ];

  return (
    <section className={styles.drawer} aria-label="Practice options">
      <div className={styles.header}>
        <h2 className={styles.title}>Options</h2>
        <button type="button" onClick={onClose} className={styles.closeBtn}>
          Close
        </button>
      </div>

      <div className={styles.sectionsGrid}>
        {/* Section 1: Metronome */}
        <div className={styles.section}>
          <h3 className={styles.sectionHeading}>Metronome</h3>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Accent beat 1</span>
              <span className={styles.hint}>Off = straight pulse, no bars</span>
            </div>
            <button
              type="button"
              aria-pressed={clock.accentDownbeat}
              onClick={() => clock.setAccentDownbeat(!clock.accentDownbeat)}
              className={`${styles.toggleBtn} ${clock.accentDownbeat ? styles.toggleBtnOn : ''}`}
            >
              {clock.accentDownbeat ? 'On' : 'Off'}
            </button>
          </div>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>1-bar count-in</span>
              <span className={styles.hint}>Skip first bar before recording</span>
            </div>
            <button
              type="button"
              aria-pressed={practice.countInEnabled}
              onClick={() => practice.setCountInEnabled(!practice.countInEnabled)}
              className={`${styles.toggleBtn} ${practice.countInEnabled ? styles.toggleBtnOn : ''}`}
            >
              {practice.countInEnabled ? 'On' : 'Off'}
            </button>
          </div>

          {usesBars && (
            <div className={styles.row}>
              <div className={styles.labelGroup}>
                <span className={styles.label}>Time signature</span>
                <span className={styles.hint}>Beats per bar</span>
              </div>
              <div className={styles.pillWrap} role="group" aria-label="Time signature">
                {TIME_SIGNATURE_PRESETS.map((ts) => {
                  const key = timeSignatureKey(ts);
                  const selected = key === activeTsKey;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => clock.setTimeSignature(ts)}
                      className={`${styles.pillBtn} ${styles.pillBtnMono} ${selected ? styles.pillBtnActive : ''}`}
                    >
                      {key}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Click subdivision</span>
              <span className={styles.hint}>Audible click only</span>
            </div>
            <select
              aria-label="Click subdivision"
              value={clock.subdivision}
              onChange={(e) => clock.setSubdivision(Number(e.target.value) as ClickSubdivision)}
              className={styles.select}
            >
              {clickSubdivOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Click volume</span>
              <span className={styles.hint}>Set to 0% to mute</span>
            </div>
            <div className={styles.volumeControl}>
              <input
                type="range"
                aria-label="Click volume"
                min={0}
                max={1}
                step={0.05}
                value={clock.muted ? 0 : clock.volume}
                onChange={(e) => {
                  const vol = Number(e.target.value);
                  clock.setVolume(vol);
                  if (vol > 0 && clock.muted) {
                    clock.setMuted(false);
                  }
                }}
                className={styles.volumeSlider}
              />
              <span className={styles.volumeValue}>
                {Math.round((clock.muted ? 0 : clock.volume) * 100)}%
              </span>
            </div>
          </div>
        </div>

        {/* Section 2: Timing & Display */}
        <div className={styles.section}>
          <h3 className={styles.sectionHeading}>Timing &amp; Display</h3>

          <div className={styles.rowStack}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Quantisation</span>
              <span className={styles.hint}>Defaults to Auto detection</span>
            </div>
            <div className={styles.pillWrap} role="group" aria-label="Quantisation grid">
              {QUANT_MODES.map((mode) => {
                const selected = practice.subdivisionMode === mode;
                const label =
                  mode === 'auto'
                    ? `Auto (${detectedLabel})`
                    : getSubdivisionLabel(mode, practice.terminology);
                return (
                  <button
                    key={String(mode)}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => practice.setSubdivisionMode(mode)}
                    className={`${styles.pillBtn} ${selected ? styles.pillBtnActive : ''}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Rolling window</span>
              <span className={styles.hint}>Trims on each new hit; pauses when stopped</span>
            </div>
            <div className={styles.pillWrap} role="group" aria-label="Rolling window">
              {ROLLING_WINDOW_OPTIONS.map((opt) => {
                const selected = practice.rollingWindowSec === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => practice.setRollingWindowSec(opt.value)}
                    className={`${styles.pillBtn} ${styles.pillBtnMono} ${selected ? styles.pillBtnActive : ''}`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Live hit strip</span>
              <span className={styles.hint}>Scrolling beat-grid chart</span>
            </div>
            <button
              type="button"
              aria-pressed={practice.showHitStrip}
              onClick={() => practice.setShowHitStrip(!practice.showHitStrip)}
              className={`${styles.toggleBtn} ${practice.showHitStrip ? styles.toggleBtnOn : ''}`}
            >
              {practice.showHitStrip ? 'On' : 'Off'}
            </button>
          </div>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Terminology</span>
              <span className={styles.hint}>Quaver / Semiquaver vs 8th / 16th</span>
            </div>
            <div className={styles.segmented} role="group" aria-label="Note terminology">
              <button
                type="button"
                aria-pressed={practice.terminology === 'uk'}
                onClick={() => practice.setTerminology('uk')}
                className={`${styles.segBtn} ${practice.terminology === 'uk' ? styles.segBtnActive : ''}`}
              >
                UK
              </button>
              <button
                type="button"
                aria-pressed={practice.terminology === 'us'}
                onClick={() => practice.setTerminology('us')}
                className={`${styles.segBtn} ${practice.terminology === 'us' ? styles.segBtnActive : ''}`}
              >
                US
              </button>
            </div>
          </div>
        </div>

        {/* Section 3: Drum Kit */}
        <div className={`${styles.section} ${styles.sectionFull}`}>
          <h3 className={styles.sectionHeading}>Drum Kit</h3>

          <div className={styles.kitGrid}>
            <div className={styles.kitCol}>
              <div className={styles.labelGroup}>
                <span className={styles.label}>Included groups</span>
                <span className={styles.hint}>Hi-Hat Foot is excluded by default</span>
              </div>
              <div className={styles.pillWrap}>
                {midi.groupToggles.map((group) => (
                  <button
                    key={group.id}
                    type="button"
                    aria-pressed={group.included}
                    onClick={() => midi.toggleGroupInclusion(group.id)}
                    className={`${styles.groupPill} ${
                      group.included ? styles.groupPillIncluded : styles.groupPillExcluded
                    }`}
                  >
                    {group.shortLabel}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.kitCol}>
              <span className={styles.label}>Kit profile</span>
              <div className={styles.kitRow}>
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
                  className={styles.syncBtn}
                >
                  {midi.syncStatus === 'syncing' ? 'Syncing…' : 'Sync V51 Kit'}
                </button>
              </div>
              {midi.syncMessage && (
                <div
                  className={`${styles.syncBanner} ${
                    midi.syncStatus === 'error'
                      ? styles.syncBannerError
                      : midi.syncStatus === 'success'
                        ? styles.syncBannerSuccess
                        : styles.syncBannerInfo
                  }`}
                >
                  {midi.syncMessage}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
