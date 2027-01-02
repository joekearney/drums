import type { ReactNode } from 'react';
import type { MidiSessionState } from '../app/useMidiSession';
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
  readonly wakeLockActive?: boolean;
  readonly tracksOpen?: boolean;
  readonly trackCount?: number;
  readonly historyOpen: boolean;
  readonly savedTakeCount: number;
  readonly helpOpen: boolean;
  readonly optionsOpen: boolean;
  readonly debugOpen: boolean;
  readonly onToggleTracks?: () => void;
  readonly onToggleHistory: () => void;
  readonly onToggleHelp: () => void;
  readonly onToggleOptions: () => void;
  readonly onToggleDebug: () => void;
  readonly headerSlot?: ReactNode;
  readonly tracksSlot?: ReactNode;
  readonly historySlot?: ReactNode;
  readonly helpSlot?: ReactNode;
  readonly optionsSlot?: ReactNode;
  readonly debugSlot?: ReactNode;
  readonly practiceSlot?: ReactNode;
}

export function KitPracticeShell({
  midi,
  wakeLockActive = false,
  tracksOpen = false,
  trackCount = 0,
  historyOpen,
  savedTakeCount,
  helpOpen,
  optionsOpen,
  debugOpen,
  onToggleTracks,
  onToggleHistory,
  onToggleHelp,
  onToggleOptions,
  onToggleDebug,
  headerSlot,
  tracksSlot,
  historySlot,
  helpSlot,
  optionsSlot,
  debugSlot,
  practiceSlot,
}: KitPracticeShellProps) {
  const connectedPort =
    midi.inputs.find((p) => p.id === midi.selectedInputId) ??
    midi.inputs.find((p) => p.state === 'connected');
  const statusLabel =
    midi.connectionState === 'connected' && connectedPort
      ? connectedPort.name
      : `MIDI ${midi.connectionState}`;

  return (
    <div className={styles.page}>
      <div
        className={`${styles.container} ${historyOpen || tracksOpen ? styles.containerWide : ''}`}
      >
        <header className={styles.header}>
          <div className={styles.titleRow}>
            <span className={`${styles.statusBadge} ${statusClassName(midi.connectionState)}`}>
              <span className={styles.statusDot} />
              {statusLabel}
            </span>
            {wakeLockActive && <span className={styles.awakePill}>Screen Awake</span>}
          </div>

          <div className={styles.toolbar}>
            {onToggleTracks && (
              <button
                type="button"
                aria-expanded={tracksOpen}
                onClick={onToggleTracks}
                className={`${styles.btn} ${tracksOpen ? styles.btnActive : ''}`}
              >
                Tracks{trackCount > 0 ? ` (${trackCount})` : ''}
              </button>
            )}
            <button
              type="button"
              aria-expanded={historyOpen}
              onClick={onToggleHistory}
              className={`${styles.btn} ${historyOpen ? styles.btnActive : ''}`}
            >
              History{savedTakeCount > 0 ? ` (${savedTakeCount})` : ''}
            </button>
            <button
              type="button"
              aria-expanded={helpOpen}
              onClick={onToggleHelp}
              className={`${styles.btn} ${helpOpen ? styles.btnActive : ''}`}
            >
              Help
            </button>
            <button
              type="button"
              aria-expanded={optionsOpen}
              onClick={onToggleOptions}
              className={`${styles.btn} ${optionsOpen ? styles.btnActive : ''}`}
            >
              Options
            </button>
            <button
              type="button"
              aria-expanded={debugOpen}
              onClick={onToggleDebug}
              className={`${styles.btn} ${debugOpen || midi.learningTarget ? styles.btnActive : ''}`}
            >
              Debug{midi.learningTarget ? ' ●' : ''}
            </button>
          </div>
        </header>

        {midi.error && <div className={styles.bannerError}>{midi.error}</div>}

        {helpOpen && helpSlot}
        {optionsOpen && optionsSlot}
        {debugOpen && debugSlot}

        {historyOpen ? (
          historySlot
        ) : tracksOpen ? (
          tracksSlot
        ) : (
          <>
            {headerSlot}
            {practiceSlot}
          </>
        )}
      </div>
    </div>
  );
}
