import {
  TIME_SIGNATURE_PRESETS,
  timeSignatureKey,
  type ClickChannelAssignment,
  type ClickSubdivision,
  type ClockMode,
} from '../core/clock';
import { findPreferredDrumPort } from '../core/midi';
import { TIMING_TARGET_PRESETS, getSubdivisionLabel, type SubdivisionMode } from '../core/timing';
import { isPreferredAudioOutput, type ClockControllerState } from '../app/useClock';
import type { MidiSessionState } from '../app/useMidiSession';
import type { PracticeSessionState } from '../app/usePracticeSession';
import styles from './OptionsDrawer.module.css';

export interface OptionsDrawerProps {
  readonly clock: ClockControllerState;
  readonly practice: PracticeSessionState;
  readonly midi: MidiSessionState;
  readonly onClose: () => void;
}

const QUANT_MODES: readonly SubdivisionMode[] = ['auto', 1, 2, 3, 4, 6];
const CROSSTALK_VELOCITY_OPTIONS: readonly number[] = [0, 4, 8, 12, 16];
const FLAM_GAP_OPTIONS: readonly number[] = [30, 35, 45, 55];

const CLOCK_MODE_OPTIONS: ReadonlyArray<{ value: ClockMode; label: string; hint: string }> = [
  {
    value: 'web-audio',
    label: 'Web Audio Click',
    hint: 'Default. Plays click via Web Audio; V51 stays in Sync Mode = INTERNAL.',
  },
  {
    value: 'midi-clock-out',
    label: 'V51 External Sync (MIDI Out)',
    hint: 'Sends 0xFA Start + 0xF8 Clock (24 PPQN). On V51: set Sync Mode = EXTERNAL and arm CLICK (V51 ignores Stop and locks its tempo knob).',
  },
  {
    value: 'midi-clock-in',
    label: 'MIDI Clock In',
    hint: 'Follows standard MIDI 1.0 (0xFA Start + 0xF8 Clock + 0xFC Stop). Free-running 0xF8 (V51 INTERNAL) shows live BPM only without beat phase lock.',
  },
];

export function OptionsDrawer({ clock, practice, midi, onClose }: OptionsDrawerProps) {
  const activeTsKey = timeSignatureKey(clock.timeSignature);
  const detectedLabel = getSubdivisionLabel(
    practice.analysis.detection.subdivision,
    practice.terminology,
  );
  const usesBars = clock.accentDownbeat || practice.countInEnabled;
  const clockModeOptions: ReadonlyArray<{ value: ClockMode; label: string; hint: string }> =
    CLOCK_MODE_OPTIONS.map((opt) =>
      opt.value === 'web-audio' && clock.isDesktop
        ? {
            value: 'web-audio',
            label: 'CoreAudio Click',
            hint: 'Default. Plays click natively via CoreAudio on mach_absolute_time; V51 stays in Sync Mode = INTERNAL.',
          }
        : opt,
    );
  const activeClockOption =
    clockModeOptions.find((opt) => opt.value === clock.mode) ?? clockModeOptions[0]!;
  const connectedOutputs = midi.outputs.filter((p) => p.state === 'connected');
  const preferredOutputId = findPreferredDrumPort(connectedOutputs)?.id ?? null;

  const activeAudioDevice =
    clock.audioOutputs.find((d) => d.deviceId === clock.sinkId) ??
    clock.audioOutputs.find((d) => d.isDefault) ??
    clock.audioOutputs[0] ??
    null;
  const activeDeviceChannels = Math.max(
    1,
    activeAudioDevice?.channelCount ?? clock.resolvedAudioDeviceChannelCount ?? 2,
  );
  const currentAssignment: ClickChannelAssignment = clock.clickChannelAssignment ?? {
    mode: 'stereo',
    left: 0,
    right: 1,
  };
  const currentBackingAssignment: ClickChannelAssignment = clock.backingChannelAssignment ?? {
    mode: 'stereo',
    left: 0,
    right: 1,
  };
  const resolvedClickAssign = clock.resolvedClickChannelAssignment ?? currentAssignment;
  const resolvedBackingAssign = clock.resolvedBackingChannelAssignment ?? currentBackingAssignment;
  const getChannels = (a: ClickChannelAssignment): number[] =>
    a.mode === 'mono' ? [a.channel] : a.left === a.right ? [a.left] : [a.left, a.right];
  const busesOverlap =
    activeDeviceChannels >= 4 &&
    getChannels(resolvedBackingAssign).some((ch) => getChannels(resolvedClickAssign).includes(ch));
  const stereoPairCount = Math.floor(activeDeviceChannels / 2);
  const canUseStereoPairs = stereoPairCount >= 1;
  const channelNames = activeAudioDevice?.channelNames ?? [];

  const formatStereoLabel = (pairIdx: number): string => {
    const left = pairIdx * 2;
    const right = left + 1;
    const leftName = channelNames[left];
    const rightName = channelNames[right];
    if (leftName && rightName && leftName !== `Playback ${left + 1}`) {
      return `${left + 1}–${right + 1} (${leftName} / ${rightName})`;
    }
    return `Playback ${left + 1}–${right + 1}`;
  };

  const formatMonoLabel = (chIdx: number): string => {
    const name = channelNames[chIdx];
    if (name && name !== `Playback ${chIdx + 1}`) {
      return `Ch ${chIdx + 1} (${name})`;
    }
    return `Ch ${chIdx + 1}`;
  };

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
        {/* First entry: Skill-level target preset */}
        <div className={`${styles.section} ${styles.sectionFull}`}>
          <h3 className={styles.sectionHeading}>Target level</h3>
          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Timing target</span>
              <span className={styles.hint}>{practice.targetPresetConfig.description}</span>
            </div>
            <div className={styles.segmented} role="group" aria-label="Timing target level">
              {TIMING_TARGET_PRESETS.map((preset) => {
                const selected = practice.targetPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => practice.setTargetPreset(preset.id)}
                    className={`${styles.segBtn} ${selected ? styles.segBtnActive : ''}`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Section 1: Metronome */}
        <div className={styles.section}>
          <h3 className={styles.sectionHeading}>Metronome</h3>

          <div className={styles.rowStack}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Clock mode</span>
              <span className={styles.hint}>{activeClockOption.hint}</span>
            </div>
            <div className={styles.pillWrap} role="group" aria-label="Clock mode">
              {clockModeOptions.map((opt) => {
                const selected = clock.mode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => clock.setClockMode(opt.value)}
                    className={`${styles.pillBtn} ${selected ? styles.pillBtnActive : ''}`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {clock.mode === 'midi-clock-out' && (
            <div className={styles.row}>
              <div className={styles.labelGroup}>
                <span className={styles.label}>MIDI output port</span>
                <span className={clock.resolvedMidiOutputName ? styles.hint : styles.hintWarning}>
                  {clock.resolvedMidiOutputName
                    ? `Sending to ${clock.resolvedMidiOutputName}`
                    : 'No connected MIDI output port found'}
                </span>
              </div>
              <select
                aria-label="MIDI output port"
                value={clock.midiOutputId}
                onChange={(e) => clock.setMidiOutputId(e.target.value)}
                className={styles.select}
              >
                <option value="">Auto (prefer V51 / Roland)</option>
                {connectedOutputs.map((out) => (
                  <option key={out.id} value={out.id}>
                    {out.name}
                    {out.id === preferredOutputId ? ' ★' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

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

          {clock.mode === 'web-audio' && (
            <>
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
            </>
          )}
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
              <span className={styles.label}>Adaptive beat placement</span>
              <span className={styles.hint}>
                Uses neighbouring hits &amp; chords to avoid snap-boundary wrap-around
              </span>
            </div>
            <button
              type="button"
              aria-pressed={practice.adaptivePlacement}
              onClick={() => practice.setAdaptivePlacement(!practice.adaptivePlacement)}
              className={`${styles.toggleBtn} ${
                practice.adaptivePlacement ? styles.toggleBtnOn : ''
              }`}
            >
              {practice.adaptivePlacement ? 'On' : 'Off'}
            </button>
          </div>

          <div className={styles.row}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Pocket reference</span>
              <span className={styles.hint}>
                {practice.timingReference === 'adaptive'
                  ? 'Within ±X ms and green pocket bands follow your observed bar position; hits keep real clock positions'
                  : 'Median and Within ±X ms measure against the 0 ms click'}
              </span>
            </div>
            <div className={styles.segmented} role="group" aria-label="Pocket reference mode">
              <button
                type="button"
                aria-pressed={practice.timingReference === 'clock'}
                onClick={() => practice.setTimingReference('clock')}
                className={`${styles.segBtn} ${practice.timingReference === 'clock' ? styles.segBtnActive : ''}`}
              >
                Click
              </button>
              <button
                type="button"
                aria-pressed={practice.timingReference === 'adaptive'}
                onClick={() => practice.setTimingReference('adaptive')}
                className={`${styles.segBtn} ${practice.timingReference === 'adaptive' ? styles.segBtnActive : ''}`}
              >
                Adaptive
              </button>
            </div>
          </div>

          <div className={styles.rowStack}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Crosstalk filter</span>
              <span className={styles.hint}>
                Ignores ultra-soft pad grazes in notation &amp; adaptive placement; real ghost notes
                stay visible
              </span>
            </div>
            <div className={styles.pillWrap} role="group" aria-label="Crosstalk velocity threshold">
              {CROSSTALK_VELOCITY_OPTIONS.map((vel) => {
                const selected = practice.minVelocity === vel;
                return (
                  <button
                    key={vel}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => practice.setMinVelocity(vel)}
                    className={`${styles.pillBtn} ${selected ? styles.pillBtnActive : ''}`}
                  >
                    {vel === 0 ? 'Off' : `vel ${vel}`}
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.rowStack}>
            <div className={styles.labelGroup}>
              <span className={styles.label}>Flam max gap</span>
              <span className={styles.hint}>
                Same-pad pairs within this gap collapse as a flam instead of scattering
              </span>
            </div>
            <div className={styles.pillWrap} role="group" aria-label="Flam maximum gap">
              {FLAM_GAP_OPTIONS.map((gap) => {
                const selected = practice.flamMaxGapMs === gap;
                return (
                  <button
                    key={gap}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => practice.setFlamMaxGapMs(gap)}
                    className={`${styles.pillBtn} ${selected ? styles.pillBtnActive : ''}`}
                  >
                    {gap} ms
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
              <span className={styles.label}>Transcription</span>
              <span className={styles.hint}>
                Rolling 2–4 bar played notation with beat playhead
              </span>
            </div>
            <button
              type="button"
              aria-pressed={practice.showLiveNotation}
              onClick={() => practice.setShowLiveNotation(!practice.showLiveNotation)}
              className={`${styles.toggleBtn} ${
                practice.showLiveNotation ? styles.toggleBtnOn : ''
              }`}
            >
              {practice.showLiveNotation ? 'On' : 'Off'}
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

        {/* Dedicated Audio Output Routing (Drumless Audio + Click) */}
        {(clock.multiChannelAudio || clock.supportsSetSinkId) && (
          <div className={`${styles.section} ${styles.sectionFull}`}>
            <h3 className={styles.sectionHeading}>Audio Output Routing</h3>

            <div className={styles.rowStack}>
              <div className={styles.labelGroup}>
                <span className={styles.label}>Output device</span>
                <span className={styles.hint}>
                  {clock.multiChannelAudio
                    ? 'Drumless audio and Click share one CoreAudio interface clock so they stay locked (macOS system audio stays Stereo)'
                    : 'Select the browser audio output device for Drumless audio and Click'}
                </span>
              </div>
              <div className={styles.kitRow}>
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
                      {out.channelCount ? ` (${out.channelCount} ch)` : ''}
                      {isPreferredAudioOutput(out.label) ? ' ★' : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void clock.refreshAudioOutputs()}
                  className={styles.closeBtn}
                >
                  Refresh
                </button>
              </div>
            </div>

            {clock.multiChannelAudio && (
              <div className={styles.routingGrid}>
                {/* Drumless / Backing Audio */}
                <div className={styles.routingCard}>
                  <div className={styles.labelGroup}>
                    <span className={styles.label}>Drumless audio</span>
                    <span className={styles.hint}>
                      Backing track / stems (recommended: Playback 1–2)
                    </span>
                  </div>
                  <div className={styles.kitRow}>
                    {canUseStereoPairs && (
                      <div
                        className={styles.segmented}
                        role="group"
                        aria-label="Drumless audio channel mode"
                      >
                        <button
                          type="button"
                          aria-pressed={currentBackingAssignment.mode === 'stereo'}
                          onClick={() =>
                            void clock.setBackingChannelAssignment(clock.sinkId, {
                              mode: 'stereo',
                              left: 0,
                              right: 1,
                            })
                          }
                          className={`${styles.segBtn} ${
                            currentBackingAssignment.mode === 'stereo' ? styles.segBtnActive : ''
                          }`}
                        >
                          Stereo pair
                        </button>
                        <button
                          type="button"
                          aria-pressed={currentBackingAssignment.mode === 'mono'}
                          onClick={() =>
                            void clock.setBackingChannelAssignment(clock.sinkId, {
                              mode: 'mono',
                              channel:
                                currentBackingAssignment.mode === 'stereo'
                                  ? currentBackingAssignment.left
                                  : currentBackingAssignment.channel,
                            })
                          }
                          className={`${styles.segBtn} ${
                            currentBackingAssignment.mode === 'mono' ? styles.segBtnActive : ''
                          }`}
                        >
                          Mono
                        </button>
                      </div>
                    )}

                    <select
                      aria-label="Drumless audio output channel"
                      value={
                        currentBackingAssignment.mode === 'stereo' && canUseStereoPairs
                          ? Math.min(
                              stereoPairCount - 1,
                              Math.floor(currentBackingAssignment.left / 2),
                            )
                          : Math.min(
                              activeDeviceChannels - 1,
                              currentBackingAssignment.mode === 'mono'
                                ? currentBackingAssignment.channel
                                : currentBackingAssignment.left,
                            )
                      }
                      onChange={(e) => {
                        const idx = Number(e.target.value);
                        if (currentBackingAssignment.mode === 'stereo' && canUseStereoPairs) {
                          void clock.setBackingChannelAssignment(clock.sinkId, {
                            mode: 'stereo',
                            left: idx * 2,
                            right: idx * 2 + 1,
                          });
                        } else {
                          void clock.setBackingChannelAssignment(clock.sinkId, {
                            mode: 'mono',
                            channel: idx,
                          });
                        }
                      }}
                      className={styles.select}
                    >
                      {currentBackingAssignment.mode === 'stereo' && canUseStereoPairs
                        ? Array.from({ length: stereoPairCount }, (_, i) => (
                            <option key={`bk-st-${i}`} value={i}>
                              {formatStereoLabel(i)}
                            </option>
                          ))
                        : Array.from({ length: activeDeviceChannels }, (_, i) => (
                            <option key={`bk-mo-${i}`} value={i}>
                              {formatMonoLabel(i)}
                            </option>
                          ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => void clock.playTestTone('backingTrack')}
                      disabled={Boolean(clock.testTonePlaying)}
                      className={styles.syncBtn}
                    >
                      {clock.testTonePlaying ? 'Playing…' : 'Test Tone'}
                    </button>
                  </div>
                  {clock.backingRoutingFallbackReason && (
                    <div className={`${styles.syncBanner} ${styles.syncBannerInfo}`}>
                      {clock.backingRoutingFallbackReason}
                    </div>
                  )}
                </div>

                {/* Click */}
                <div className={styles.routingCard}>
                  <div className={styles.labelGroup}>
                    <span className={styles.label}>Click</span>
                    <span className={styles.hint}>
                      Metronome click (recommended: Playback 3–4 or mono Ch 3)
                    </span>
                  </div>
                  <div className={styles.kitRow}>
                    {canUseStereoPairs && (
                      <div
                        className={styles.segmented}
                        role="group"
                        aria-label="Click channel mode"
                      >
                        <button
                          type="button"
                          aria-pressed={currentAssignment.mode === 'stereo'}
                          onClick={() =>
                            void clock.setClickChannelAssignment(clock.sinkId, {
                              mode: 'stereo',
                              left: activeDeviceChannels >= 4 ? 2 : 0,
                              right: activeDeviceChannels >= 4 ? 3 : 1,
                            })
                          }
                          className={`${styles.segBtn} ${
                            currentAssignment.mode === 'stereo' ? styles.segBtnActive : ''
                          }`}
                        >
                          Stereo pair
                        </button>
                        <button
                          type="button"
                          aria-pressed={currentAssignment.mode === 'mono'}
                          onClick={() =>
                            void clock.setClickChannelAssignment(clock.sinkId, {
                              mode: 'mono',
                              channel:
                                currentAssignment.mode === 'stereo'
                                  ? currentAssignment.left
                                  : currentAssignment.channel,
                            })
                          }
                          className={`${styles.segBtn} ${
                            currentAssignment.mode === 'mono' ? styles.segBtnActive : ''
                          }`}
                        >
                          Mono
                        </button>
                      </div>
                    )}

                    <select
                      aria-label="Click output channel"
                      value={
                        currentAssignment.mode === 'stereo' && canUseStereoPairs
                          ? Math.min(stereoPairCount - 1, Math.floor(currentAssignment.left / 2))
                          : Math.min(
                              activeDeviceChannels - 1,
                              currentAssignment.mode === 'mono'
                                ? currentAssignment.channel
                                : currentAssignment.left,
                            )
                      }
                      onChange={(e) => {
                        const idx = Number(e.target.value);
                        if (currentAssignment.mode === 'stereo' && canUseStereoPairs) {
                          void clock.setClickChannelAssignment(clock.sinkId, {
                            mode: 'stereo',
                            left: idx * 2,
                            right: idx * 2 + 1,
                          });
                        } else {
                          void clock.setClickChannelAssignment(clock.sinkId, {
                            mode: 'mono',
                            channel: idx,
                          });
                        }
                      }}
                      className={styles.select}
                    >
                      {currentAssignment.mode === 'stereo' && canUseStereoPairs
                        ? Array.from({ length: stereoPairCount }, (_, i) => (
                            <option key={`st-${i}`} value={i}>
                              {formatStereoLabel(i)}
                            </option>
                          ))
                        : Array.from({ length: activeDeviceChannels }, (_, i) => (
                            <option key={`mo-${i}`} value={i}>
                              {formatMonoLabel(i)}
                            </option>
                          ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => void clock.playTestTone('click')}
                      disabled={Boolean(clock.testTonePlaying)}
                      className={styles.syncBtn}
                    >
                      {clock.testTonePlaying ? 'Playing…' : 'Test Tone'}
                    </button>
                  </div>
                  {clock.audioRoutingFallbackReason && (
                    <div className={`${styles.syncBanner} ${styles.syncBannerInfo}`}>
                      {clock.audioRoutingFallbackReason}
                    </div>
                  )}
                </div>
              </div>
            )}

            {clock.multiChannelAudio && busesOverlap && (
              <div className={`${styles.syncBanner} ${styles.syncBannerInfo}`}>
                Drumless audio and Click share physical channels — assign Click to a separate output
                (e.g. Playback 3–4) to keep it out of room monitors.
              </div>
            )}
            {clock.sinkError && (
              <div className={`${styles.syncBanner} ${styles.syncBannerError}`}>
                {clock.sinkError}
              </div>
            )}
          </div>
        )}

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
