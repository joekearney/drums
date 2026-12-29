import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { isDenseNotationBar, type DrumBar } from '../../core/notation';
import { DrumBarSvg, type NotationColorMode } from './DrumBarSvg';
import styles from './NotationStrip.module.css';

function pickBarsPerRow(widthPx: number, dense: boolean): 1 | 2 | 3 | 4 {
  if (dense) {
    if (widthPx >= 1360) return 3;
    if (widthPx >= 820) return 2;
    return 1;
  }
  if (widthPx >= 1240) return 4;
  if (widthPx >= 900) return 3;
  if (widthPx >= 560) return 2;
  return 1;
}

export interface NotationStripProps {
  readonly bars: readonly DrumBar[];
  readonly colorMode: NotationColorMode;
  readonly onChangeColorMode: (mode: NotationColorMode) => void;
  readonly selectedBarIndex: number | null;
  readonly onSelectBar: (barIndex: number) => void;
  readonly onTimeHalfWidthMs?: number;
}

export const NotationStrip = memo(function NotationStrip({
  bars,
  colorMode,
  onChangeColorMode,
  selectedBarIndex,
  onSelectBar,
  onTimeHalfWidthMs = 10,
}: NotationStripProps) {
  const [expanded, setExpanded] = useState(false);
  const [barsPerRow, setBarsPerRow] = useState<1 | 2 | 3 | 4>(3);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const hasDenseBars = useMemo(() => bars.some(isDenseNotationBar), [bars]);

  useEffect(() => {
    if (!expanded) return;
    const el = sheetRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    setBarsPerRow(pickBarsPerRow(el.clientWidth, hasDenseBars));
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const next = pickBarsPerRow(entry.contentRect.width, hasDenseBars);
      setBarsPerRow((prev) => (prev === next ? prev : next));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [expanded, hasDenseBars]);

  if (bars.length === 0) {
    return null;
  }

  const unknownCount = bars.filter((b) => b.kind === 'unknown-bar').length;
  const gridColsClass =
    barsPerRow === 4
      ? styles.grid4
      : barsPerRow === 3
        ? styles.grid3
        : barsPerRow === 2
          ? styles.grid2
          : styles.grid1;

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
                Early (&lt; −{onTimeHalfWidthMs} ms)
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.dot} ${styles.dotOnTime}`} />
                On time (±{onTimeHalfWidthMs} ms)
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.dot} ${styles.dotLate}`} />
                Late (&gt; +{onTimeHalfWidthMs} ms)
              </span>
              <span className={styles.legendHint}>
                Hover or tap any notehead for timing details · Click a bar to zoom
              </span>
            </div>
          )}

          <div ref={sheetRef} className={styles.sheet}>
            <div className={`${styles.grid} ${gridColsClass}`}>
              {bars.map((bar, idx) => (
                <DrumBarSvg
                  key={bar.barIndex}
                  bar={bar}
                  colorMode={colorMode}
                  showClef={idx % barsPerRow === 0}
                  showTimeSignature={idx === 0}
                  svgWidth={hasDenseBars ? 380 : undefined}
                  isSelected={selectedBarIndex === bar.barIndex}
                  onSelectBar={onSelectBar}
                />
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
});
