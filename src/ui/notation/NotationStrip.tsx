import { memo, useState } from 'react';
import type { DrumBar } from '../../core/notation';
import { DrumBarSvg, type NotationColorMode } from './DrumBarSvg';
import styles from './NotationStrip.module.css';

export interface NotationStripProps {
  readonly bars: readonly DrumBar[];
  readonly colorMode: NotationColorMode;
  readonly onChangeColorMode: (mode: NotationColorMode) => void;
  readonly selectedBarIndex: number | null;
  readonly onSelectBar: (barIndex: number) => void;
}

export const NotationStrip = memo(function NotationStrip({
  bars,
  colorMode,
  onChangeColorMode,
  selectedBarIndex,
  onSelectBar,
}: NotationStripProps) {
  const [expanded, setExpanded] = useState(false);

  if (bars.length === 0) {
    return null;
  }

  const unknownCount = bars.filter((b) => b.kind === 'unknown-bar').length;

  return (
    <section className={styles.panel} aria-label="Played-rhythm drum notation">
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <h3 className={styles.heading}>Sheet music (played rhythm)</h3>
          <span className={styles.meta}>
            {bars.length} {bars.length === 1 ? 'bar' : 'bars'}
            {unknownCount > 0 ? ` · ${unknownCount} untranscribed` : ''}
          </span>
        </div>

        <div className={styles.actions}>
          {expanded && (
            <div className={styles.segmented} role="group" aria-label="Notation note colours">
              <button
                type="button"
                aria-pressed={colorMode === 'timing'}
                onClick={() => onChangeColorMode('timing')}
                className={`${styles.segBtn} ${colorMode === 'timing' ? styles.segBtnActive : ''}`}
              >
                Timing colours
              </button>
              <button
                type="button"
                aria-pressed={colorMode === 'monochrome'}
                onClick={() => onChangeColorMode('monochrome')}
                className={`${styles.segBtn} ${
                  colorMode === 'monochrome' ? styles.segBtnActive : ''
                }`}
              >
                Monochrome
              </button>
            </div>
          )}

          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className={styles.toggleBtn}
          >
            {expanded ? 'Hide notation' : `Show notation (${bars.length})`}
          </button>
        </div>
      </div>

      {expanded && (
        <>
          {colorMode === 'timing' && (
            <div className={styles.legend}>
              <span className={styles.legendItem}>
                <span className={`${styles.dot} ${styles.dotEarly}`} />
                Early (&lt; −10 ms)
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.dot} ${styles.dotOnTime}`} />
                On time (±10 ms)
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.dot} ${styles.dotLate}`} />
                Late (&gt; +10 ms)
              </span>
              <span className={styles.legendHint}>
                Hover or tap any notehead for timing details · Click a bar to zoom
              </span>
            </div>
          )}

          <div className={styles.grid}>
            {bars.map((bar, idx) => (
              <DrumBarSvg
                key={bar.barIndex}
                bar={bar}
                colorMode={colorMode}
                showClef={idx === 0 || idx % 4 === 0}
                showTimeSignature={idx === 0}
                isSelected={selectedBarIndex === bar.barIndex}
                onSelectBar={onSelectBar}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
});
