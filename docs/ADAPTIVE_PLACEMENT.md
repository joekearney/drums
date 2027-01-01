# Adaptive Beat Placement, Drift-Tolerant Notation & Drift-Compensated Analysis

> **Status:** Implemented (default **on** via `adaptivePlacement` in Options and toggleable **Adaptive | Raw** in Post-Take Analysis).

## 1. Problem Statement

Memoryless nearest-slot quantization snaps every hit independently to the closest grid slot:

```ts
gridIndex = Math.round(hit.beatPosition * subdivision);
```

This creates three compounding failure modes whenever a drummer rushes or drags near the halfway point (`±50%` of one subdivision, e.g. `±75 ms` at 100 BPM semiquavers):

1. **Wrap-around discontinuity:** A hit rushing `1 ms` past `-50%` teleports to the previous grid slot as `+49%` late. That corrupts `meanMs`, inflates `stdDevMs`, breaks downbeat ownership across barlines, and creates phantom same-pad collisions.
2. **Contradictory wrap warnings:** In raw mode, a single rushing hit wrapping backward (`-35% → +46%`) followed by the next normal early hit (`-45%`) creates an apparent jump in the opposite direction — falsely flagging the _next_ bar as a `dragging-wrap`. Pre-take warmup hits (`barIndex < 0`) also triggered spurious `"Bar 0"` warnings.
3. **Conflation of coherent drift with rhythmic scatter in notation:** Gating `unknown-bar` / `unknown-beat` fallbacks purely on absolute error from `0 ms` (`|errorMs| > 45 ms || |errorPct| >= 40%`) marks tightly grooved, coherently rushed/dragged bars as unreadable `[untranscribed]` or `[?]` even when internal hit-to-hit timing is steady.

## 2. Architecture & Data Flow

```mermaid
flowchart LR
    Raw["RawBeatHit[] (StoredTakeV1, immutable)"]
    Q["quantizeHits() — nearest slot"]
    U["unwrapQuantizedHits() — 3-state Viterbi DP"]
    D["detectWrapAround() — non-destructive warnings"]
    N["transcribeTakeToBars() — drift-tolerant gating"]
    C["computeDriftCompensation() — runs & internal pocket"]

    Raw --> Q
    Q -->|"adaptivePlacement = true"| U
    Q -->|"adaptivePlacement = false (Raw)"| D
    U --> D
    U --> N
    U --> C
    Q -->|"Raw"| N
    Q -->|"Raw"| C
```

- **Raw takes remain immutable:** `StoredTakeV1` stores untouched timestamps and beat positions (`t[]`, `b[]`). Unwrapping is strictly a deterministic, reversible read-time layer in pure TypeScript (`src/core/timing/phaseUnwrap.ts`).
- **Full transparency:** Shifted hits carry `unwrapShift` (`-1` or `+1`), `rawGridIndex`, and `rawErrorMs`, and are surfaced with an `Unwrapped` badge in `OutlierInspector`. Unshifted hits omit these fields for clean backwards compatibility.
- **Zero extra storage/browser deps:** Both `phaseUnwrap.ts` and `driftAnalysis.ts` live inside `src/core/timing/` under the repo's strict pure-TS ESLint rules.

## 3. Adaptive Phase-Continuous Placement (`src/core/timing/phaseUnwrap.ts`)

### State Space

For time-ordered hits $i = 0 \dots N-1$, each hit considers discrete grid shifts $s_i \in \{-1, 0, +1\}$ around its nearest slot $g_{0,i} = \mathrm{round}(b_i \cdot \text{sub})$:

- Candidate percentage error: $e_i(s_i) = e_{0,i} - 100 \cdot s_i$
- Candidate grid slot: $g_i(s_i) = g_{0,i} + s_i$
- Hard cap: shifts $s_i \neq 0$ with $|e_i(s_i)| > 90\%$ of one subdivision are forbidden (`Infinity` cost) so ambiguous passages can never slip across an entire subdivision.

### Objective Function (3-State Viterbi DP)

The DP minimizes total path cost across time-ordered hits:

$$\text{cost}(s_{0..N-1}) = \sum_i U_i(s_i) + \sum_{i \ge 1} T_i(s_{i-1}, s_i)$$

### Complexity & Live Incremental Caching

- **Batch (`unwrapQuantizedHits`, post-take):** The Viterbi DP forward pass and backtrack are strictly $O(N \cdot 3^2) = O(N)$ time and $O(N)$ memory (9 constant-time transitions per hit, `< 0.5 ms` for 1,000 hits). A defensive pre-sort runs in $O(N \log N)$ worst-case on unsorted input, or $O(N)$ on already-sorted takes under V8 TimSort.
- **Live (`IncrementalPhaseUnwrapper`, `usePracticeSession.ts`):** Re-running batch DP from scratch on every incoming hit would cost $O(N^2)$ cumulative DP work during a long live session when `rollingWindowSec = 0` or **Live sheet music** keeps untrimmed history. Instead, `IncrementalPhaseUnwrapper` performs **exact Viterbi path coalescence**: after each pushed hit, it walks the surviving finite tail states backward through backpointers; as soon as all surviving states merge to a single ancestor, that prefix is mathematically final and permanently moved into `frozen[]`. A hard `UNWRAP_MAX_ACTIVE_TAIL = 128` cap bounds worst-case tail length. This gives **$O(1)$ amortized DP work per incoming hit** ($O(N)$ cumulative across a full take), while sharing one incremental hit stream across live stats, chart range scaling, and `LiveNotationStrip` (eliminating the redundant preliminary quantization pass). `getHits()` still returns a shallow array copy of hit references for React immutability — negligible pointer copying compared with quantization/DP work.

**Unary grid-anchor cost $U_i(s)$:**

$$U_i(s) = 1.2 \cdot \left(\frac{e_i(s)}{100}\right)^2 + \mathbb{1}[s \neq 0] \cdot 0.08 \cdot \text{subScale}$$

- `subScale = 1.5` when `subdivisionDurationMs < 95 ms` (fast tempos / sextuplets) to stay extra conservative when adjacent slots sit close together; `1.0` otherwise.
- Mild prior favoring $s = 0$ whenever neighboring evidence is weak.

**Pairwise transition cost** $T_i(s_{i-1}, s_i)$:

1. **Proximity-weighted error smoothness:**
   - Decay weight: $w(\Delta b) = 2.6 \cdot e^{-\Delta b / 0.85}$, dropping to `0` for gaps $> 2.5$ beats so continuity resets cleanly across rests.
   - Huber-like residual penalty on $\Delta f = |e_i(s_i) - e_{i-1}(s_{i-1})| / 100$: quadratic for $\Delta f \le 0.6$, linear beyond `0.6`.
   - Naturally handles **both single wrapped hits and multi-hit runs** (e.g., an entire tom fill rushing to `-105 ms / -70%` and returning smoothly to `0`).
2. **Cross-limb chord cohesion (`+1.6` penalty):**
   - Different pads within `≤ 32 ms` strongly prefer sharing the exact same `gridIndex`.
3. **Same-pad non-flam collision avoidance (`+1.8` penalty):**
   - Identical pads spaced `> flamMaxGapMs` (default `45 ms`) apart strongly penalize sharing the same `gridIndex`.

| Constant                      |  Value | Purpose                                            |
| :---------------------------- | -----: | :------------------------------------------------- |
| `UNWRAP_MAX_PCT`              |   `90` | Hard cap on inferred error magnitude (`%` of grid) |
| `UNWRAP_ANCHOR_WEIGHT`        |  `1.2` | Keeps phase anchored toward metronome grid         |
| `UNWRAP_SHIFT_PENALTY`        | `0.08` | Mild tie-breaking prior for unshifted `s = 0`      |
| `UNWRAP_DENSE_SUBDIV_MS`      |   `95` | Tightens prior `1.5×` on fast / sextuplet grids    |
| `UNWRAP_MAX_GAP_BEATS`        |  `2.5` | Resets phase continuity across longer rests        |
| `UNWRAP_PROX_WEIGHT`          |  `2.6` | Strength of pairwise smoothness term               |
| `UNWRAP_PROX_DECAY_BEATS`     | `0.85` | Exponential decay length for neighbor influence    |
| `UNWRAP_CHORD_GAP_MS`         |   `32` | Max gap for cross-limb unison cohesion             |
| `UNWRAP_CHORD_SPLIT_PENALTY`  |  `1.6` | Cost of splitting a tight cross-limb chord         |
| `UNWRAP_COLLISION_MIN_MS`     |   `45` | Default min gap (`flamMaxGapMs`) for non-flam hits |
| `UNWRAP_COLLISION_PENALTY`    |  `1.8` | Cost of colliding two non-flam same-pad hits       |
| `UNWRAP_MAX_ACTIVE_TAIL`      |  `128` | Hard cap on unfrozen live tail length              |
| `DEFAULT_MIN_UNWRAP_VELOCITY` |    `8` | Default crosstalk velocity bypass threshold        |

## 4. Drift-Tolerant Notation Transcription (`src/core/notation/transcriber.ts`)

Unwrapping fixes slot assignment, but **coherent tempo drift** can still push an entire bar past the `45 ms / 40%` clock-relative outlier threshold. When `driftTolerant` is enabled (synced with `adaptivePlacement`, default `true`):

- **Bar-level `high-outliers` gate:** If `|barMedianMs| ≥ 20 ms`, evaluate the bar's outlier ratio relative to `(barMedianMs, barMedianPct)` and compare `min(clockOutlierRatio, relativeOutlierRatio) > maxBarOutlierRatio (0.40)`.
- **Beat-level `scatter` gate:** For beats with `≥ 4` hits where `|beatMedianMs| ≥ 20 ms` or `|barMedianMs| ≥ 20 ms`, evaluate outlier density relative to local median rather than `0 ms`.
- **Clock honesty preserved:** `DrumBar.outlierRatio` still records the true clock-relative outlier ratio, and every notehead is still colored against the **true `0 ms` metronome clock** (so coherently rushed bars render legibly in **blue / early** ink instead of disappearing as `[untranscribed]`).
- **True scatter & collisions still trigger fallbacks:** Scattered bars centered near `0 ms` (e.g., `-55 / +52 ms` alternation), unresolved `3+` same-pad collisions, and heavy wrap-around bars continue to emit `[?]` / `[untranscribed]` fallbacks.

## 5. Tempo Drift & Internal Pocket Analysis (`src/core/timing/driftAnalysis.ts`)

As a teaching aid inside **Post-Take Analysis → Tempo drift & internal pocket**, the app separates **tempo creep against the click** from **internal rhythmic pocket consistency**:

1. **Sustained drift run detection (`detectDriftSegments`):**
   - Scans eligible bars (`barIndex ≥ 0`, `count ≥ 2`) for maximal monotonic-ish rushing or dragging runs allowing `≤ 4.0 ms` step reversals and bar gaps `≤ 2`.
   - Trims flat bookend bars, deduplicates overlapping candidates, and requires either:
     - Multi-bar run (`spanBars ≥ 2`): `|deltaMs| ≥ 20 ms` and `|rateMsPerBar| ≥ 5 ms/bar`, or
     - Single-bar jump (`spanBars === 1`): `|deltaMs| ≥ 25 ms`.
   - Estimates implied tempo over the segment:
     $$\text{effectiveBpm} = \text{nominalBpm} \cdot \frac{\text{nominalSpanMs}}{\text{nominalSpanMs} + \Delta\text{ms}}$$
2. **Piecewise-linear drift compensation (`computeDriftCompensation`):**
   - Anchors each eligible bar's median error at its bar center (`barIndex * beatsPerBar + beatsPerBar / 2`), clamped at the outer edges.
   - Subtracts the interpolated local phase from each hit's `errorMs` to compute `compensatedStats`, `compensatedHistogramMs`, and `compensatedHistogramPct` on the exact same axis range as the clock-relative distribution.
   - Emits concise, factual coaching insights (e.g. which bars drifted early/late, implied BPM error, and whether timing spread is caused by tempo creep vs. hit-to-hit variance within bars).
3. **Live dashboard drift tile (`computeLiveDrift`):**
   - Computes a robust **Theil-Sen median slope** across half-bar beat buckets (`max(2, beatsPerBar / 2)` beats wide) over the active rolling window.
   - Stays `insufficient` (`—`) until `≥ 8` hits span `≥ 2` bars (`2 * beatsPerBar`).
   - Displays **`Steady`** in green (no noisy number) inside the noise floor (`|rate| < 5.0 ms/bar` **and** `|Δbpm| < 0.25 bpm` in `Standard`), switching to **`+0.5 bpm` `fast`** (blue) or **`−1.0 bpm` `slow`** (orange) when drifting.
   - On `DEMO_TAKE`, Bars 1–2 show `—`, and Bars 3–8 consistently flag **`rushing`** (`+0.4` to `+0.7 bpm` fast, `−9.7` to `−16.8 ms/bar`).
4. **Skill-level timing target presets (`src/core/timing/targetPresets.ts`):**
   - Persisted in `drums.practicePrefs.v1` as `targetPreset` (default `'standard'`, **first entry in `OptionsDrawer`** and quick `Level` toggle in `PostTakeAnalysisPanel`).
   - Keeps raw stored takes and core math identical while parameterizing pocket, outlier, and drift thresholds:
     - **`Beginner`:** `±25 ms` / `±20%` pocket, `> 65 ms` / `≥ 45%` outliers, `< 1.0 bpm` / `< 20 ms/bar` steady drift; simplified live cockpit (`Feel: Ahead / On / Behind`, `Within ±25 ms`, `Drift: Steady / Speeding up / Slowing down`, hides `Std dev`).
     - **`Standard`:** `±10 ms` / `±10%` pocket, `> 45 ms` / `≥ 40%` outliers, `< 0.25 bpm` / `< 5 ms/bar` steady drift.
     - **`Studio`:** `±6 ms` / `±6%` pocket (`±5 ms` headline metric), `> 25 ms` / `≥ 25%` outliers, `< 0.15 bpm` / `< 3 ms/bar` steady drift.

## 6. Bug Fixes Included

1. **Spurious `"Bar 0"` wrap-around warnings (`diagnostics.ts`):** `detectWrapAround` now skips pre-Bar-1 warmup hits (`barIndex < 0`), matching `transcribeTakeToBars`.
2. **Contradictory exit-edge wrap warnings (`diagnostics.ts`):** `detectWrapAround` now tracks `lastTransition` and suppresses opposite-direction jumps immediately leaving an isolated single-hit wrap, preventing a rushing wrap in Bar 6 from spawning a fake `dragging-wrap` flag in Bar 7.
3. **Histogram & scatter range truncation (`stats.ts`, `OutlierInspector.tsx`):**
   - `analyzeTimingHits` expands `histogramPct` range dynamically above `±50%` (up to `±90%`) when unwrapped hits exceed `±50%`.
   - `computeChartRangeMs` allows observed errors to grow the ms chart range up to `±160 ms` instead of clamping to `snapBoundaryMs * 1.08`.
   - `OutlierInspector` expands `%` scatter `yRange` dynamically when zoomed hits exceed `±55%`.

## 7. Tradeoffs & Guardrails

| Tradeoff                                   | Benefit                                                             | Risk                                                                                  | Mitigation                                                                                                                          |
| :----------------------------------------- | :------------------------------------------------------------------ | :------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------- |
| **Intentional syncopation / feel changes** | Recovers wrapped hits cleanly across rushing/dragging runs.         | An aggressive swung hit or sudden feel shift could be pulled onto a neighboring slot. | Mild `s = 0` prior, `90%` hard cap, `1.5×` stricter penalty on dense grids (`< 95 ms`), and one-click `Adaptive \| Raw` A/B toggle. |
| **Runaway phase slip**                     | Tracks continuous drift across barlines.                            | Unbounded unwrapping could hide being a full 16th ahead/behind the click.             | Shifts capped strictly to `s ∈ {-1, 0, +1}`; beyond `±90%`, hits remain wrapped/flagged as outliers.                                |
| **Live vs. Post-Take parity**              | Post-take DP sees both previous and next hits bidirectionally.      | Live practice is causal until the `150 ms` barline settle grace expires.              | Live strip re-evaluates the active bar as hits arrive and invalidates frozen cache when `adaptivePlacement` toggles.                |
| **Transparency (ADR-010)**                 | Eliminates distorted `meanMs`/`stdDevMs` and missing Kick/barlines. | Silently mutating grid slots would undermine trust.                                   | Raw `StoredTakeV1` stays immutable; `Unwrapped` badges show original vs. shifted error (`raw +68.3 ms → −81.7 ms`).                 |

## 8. Empirical Results on `DEMO_TAKE` (100 BPM, 4/4, `beatOffset: 4`)

Across Bars 1–7, `DEMO_TAKE` drifts smoothly early from `+18.3 ms` (Bar 1) to `-54.7 ms` (Bar 7). On the Bar 6 → Bar 7 downbeat, a 16th-note Kick pickup (`#79`, raw beat `23.8639`, `13.9 ms` before Bar 7 Beat 1 Hi-Hat, `121.1 ms` after the preceding `4a` Kick) crosses `-75 ms`:

| Metric                                    |      Raw (`adaptivePlacement: false`, `driftTolerant: false`)      |          Adaptive (`adaptivePlacement: true`, `driftTolerant: true`)          |
| :---------------------------------------- | :----------------------------------------------------------------: | :---------------------------------------------------------------------------: |
| Hit `#79` (Kick, `b = 23.8639`)           |                 Bar 6 `4a`, `+68.3 ms` (`+45.6%`)                  |          **Bar 7 Beat 1, `-81.7 ms` (`-54.5%`), `unwrapShift: +1`**           |
| Unwrapped hits                            |                                `0`                                 |                                    **`1`**                                    |
| Wrap-around flags (after Bug 1 & 2 fixes) |                     `[Bar 6]` (`rushing-wrap`)                     |                                **None (`[]`)**                                |
| Bar 6 hits / `stdDevMs`                   |          `16` hits / `29.2 ms` (with `4a` Kick collision)          |                **`15` hits / `13.5 ms`** (collision resolved)                 |
| Bar 7 hits / Beat 1                       |                      `10` hits (missing Kick)                      |                    **`11` hits (Kick + Hi-Hat restored)**                     |
| Notation transcription (Bars 1–8)         |  Bar 6 `[unknown: wrap-around]`, Bar 7 `[unknown: high-outliers]`  |            **8/8 transcribed · 0 unknown bars · 0 unknown beats**             |
| Drift-compensated pocket (Bars 1–8)       | Raw: `stdDev 24.5 ms`, `IQR 31.7 ms`, `±10 ms: 17%`, `15` outliers | **Compensated: `stdDev 11.7 ms`, `IQR 12.0 ms`, `±10 ms: 67%`, `0` outliers** |
| Detected drift segment                    |                                 —                                  |       **Bars 1–7 · rushed `-73.0 ms` (`-12.2 ms/bar` · `~100.5 BPM`)**        |

## 9. Live Cockpit, Trend Curve & Hardware Noise Refinements

- **4-bar live drift horizon (`LIVE_DRIFT_WINDOW_BARS = 4`):** `computeLiveDrift()` restricts its half-bar Theil-Sen median slope estimate to the last `4` bars (`4 * beatsPerBar` beats, overridable via `maxWindowBars`). Oscillating rushing/dragging waves no longer cancel out to `Steady` across a 30-second rolling window.
- **Hit-strip drift trend curve (`HitStripCanvas.tsx`):** A smoothed local-phase trend curve (`[0.25, 0.5, 0.25]` over 1-beat median anchors) renders behind hit dots on the scrolling 8 s strip, colored by local slope against the active preset's `driftSteadyMsPerBar` threshold (green = steady, blue = rushing down, orange = dragging up) and breaking across rests longer than `1.5` bars.
- **3-tile live cockpit (`ClockControlBar.tsx`):** Removes `Std dev` from the live hero row across all presets (`IQR` stays on the histogram and `Std dev` stays in Post-Take Analysis), leaving 3 hero tiles: `Median` (or `Feel` in Beginner mode), `Within ±X ms`, and `Drift`. `Within ±X ms` uses traffic-light quality tokens (`≥ 70%` green `--color-timing-on-time`, `40–69%` amber `--color-warning`, `< 40%` coral `--color-danger`), reserving blue/orange strictly for early/late direction.
- **Crosstalk velocity & flam-gap filtering (`minVelocity`, `flamMaxGapMs`):** `PhaseUnwrapOptions` adds persisted `minVelocity` (default `8`) so ultra-soft pad grazes stay unshifted (`s = 0`) and never disrupt Viterbi transitions between real hits, plus `flamMaxGapMs` (default `45` ms, raised from `35` ms) so `37 ms` flams are no longer treated as same-pad non-flam collisions. `IncrementalPhaseUnwrapper` maintains exact streaming parity via sequence-tagged two-pointer merging of bypassed hits.
- **Adaptive pocket reference mode (`timingReference: 'clock' | 'adaptive'`, default `'clock'`):** Persisted in `drums.practicePrefs.v1` and switchable via **Pocket reference (`Click | Adaptive`)** in `OptionsDrawer`. When set to `adaptive`, drummers intentionally sitting ahead of or behind the click see their observed bar offset neutrally (`Pocket +22.0 ms`, or neutral `Ahead / On / Behind` in Beginner mode), `Within ±X ms` evaluates against the piecewise-linear local bar phase (`computeAdaptivePctWithinMs`), `HitStripCanvas` wraps its green pocket ribbon along the smoothed observed phase curve while keeping every hit dot at its real clock `errorMs` (recoloring dots relative to local phase), and `TimingHistogramSvg` shifts its green pocket band and bin colors around the rolling median without moving bar counts.

## 10. Verification

- Pure unit suites: `src/core/timing/phaseUnwrap.test.ts`, `src/core/timing/driftAnalysis.test.ts`, `src/core/timing/diagnostics.test.ts`, `src/core/notation/notation.test.ts`, `src/core/storage/storage.test.ts`.
- End-to-end `DEMO_TAKE` before/after regression suite: `src/core/storage/demoTake.test.ts`.
