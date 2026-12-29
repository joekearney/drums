import styles from './HelpDrawer.module.css';

export interface HelpDrawerProps {
  readonly onClose: () => void;
}

export function HelpDrawer({ onClose }: HelpDrawerProps) {
  return (
    <section className={styles.drawer} aria-label="Help and legend">
      <div className={styles.header}>
        <h2 className={styles.title}>Help &amp; legend</h2>
        <button type="button" onClick={onClose} className={styles.closeBtn}>
          Close
        </button>
      </div>

      <div className={styles.grid}>
        <div className={styles.section}>
          <h3 className={styles.sectionHeading}>Colours &amp; symbols</h3>
          <ul className={styles.list}>
            <li className={styles.item}>
              <span className={styles.swatchWrap}>
                <span className={styles.dotEarly} />
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Early (&lt; −10 ms)</span>
                <span className={styles.itemDesc}>
                  Hits played ahead of the beat (rushing). Appear below the line on the hit strip
                  and left of 0 ms on the distribution.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.swatchWrap}>
                <span className={styles.bandGood} />
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Good (±10 ms)</span>
                <span className={styles.itemDesc}>
                  Hits tight in the pocket (close to burying the click). Shaded softly across both
                  charts.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.swatchWrap}>
                <span className={styles.dotLate} />
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Late (&gt; +10 ms)</span>
                <span className={styles.itemDesc}>
                  Hits played behind the beat (dragging). Appear above the line on the hit strip and
                  right of 0 ms on the distribution.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.swatchWrap}>
                <span className={styles.iqrSwatch}>
                  <span className={styles.iqrMedianTick} />
                </span>
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Q1–Q3 &amp; median (IQR)</span>
                <span className={styles.itemDesc}>
                  Horizontal bar above the distribution showing the middle 50% of hits (from the
                  25th to 75th percentile), with the vertical tick at the median. Unlike mean/std
                  dev, it stays steady when stray flams or wrapped hits occur.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.swatchWrap}>
                <span className={styles.boundarySwatch}>
                  <span className={styles.dashEarly} />
                  <span className={styles.dashLate} />
                </span>
              </span>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>1/32 boundary (early / late)</span>
                <span className={styles.itemDesc}>
                  Halfway to the neighbouring semiquaver at the current tempo. Hits beyond this snap
                  boundary normally wrap onto the adjacent grid slot (and switch sign); Adaptive
                  beat placement (on by default in Options) uses neighbouring hits &amp; chords to
                  keep drifted hits on their intended slot.
                </span>
              </span>
            </li>
          </ul>
        </div>

        <div className={styles.section}>
          <h3 className={styles.sectionHeading}>What each section shows</h3>
          <ul className={styles.list}>
            <li className={styles.item}>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Start / Stop beat button</span>
                <span className={styles.itemDesc}>
                  Click or press Space to toggle the metronome. Flashes on every beat (straight
                  pulse by default; turn on Accent beat 1 in Options for numbered bar squares).
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>
                  Target level (Beginner / Standard / Studio)
                </span>
                <span className={styles.itemDesc}>
                  First option in Options. Adjusts green pocket bands, outlier limits, and drift
                  tolerance without changing your raw recordings. Beginner simplifies live tiles to
                  Ahead / On / Behind feel, Within ±25 ms, and Steady / Speeding up / Slowing down.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Headline metrics</span>
                <span className={styles.itemDesc}>
                  Median (or Ahead / On / Behind feel in Beginner mode) shows whether you sit ahead
                  (−) or behind (+) the click. Within ±X ms shows the share of hits inside your
                  target pocket (green ≥70%, amber 40–69%, coral &lt;40%). Switch Pocket reference
                  in Options to Adaptive to evaluate tightness and green pocket bands around your
                  observed bar position while keeping hits at real clock offsets. Drift tracks the
                  last 4 bars: Steady when tempo is locked, or ±bpm (fast/slow) when creeping. Std
                  dev remains in Post-Take Analysis, and IQR is drawn above the distribution.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Live hit strip</span>
                <span className={styles.itemDesc}>
                  Scrolls right-to-left with vertical beat lines and pauses 1 s after your last hit.
                  A smoothed trend curve follows your local phase across bars (green = steady, blue
                  = rushing down, orange = dragging up). Hover (desktop) or tap (tablet) any dot to
                  inspect which pad it was, exact error, % of grid, velocity, and beat position.
                </span>
              </span>
            </li>
            <li className={styles.item}>
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>Timing distribution</span>
                <span className={styles.itemDesc}>
                  Shows how your hits cluster around 0 ms. The footer dropdown filters to recent
                  hits non-destructively (pausing when you stop) and shows the outlier percentage
                  and active quantisation grid.
                </span>
              </span>
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
