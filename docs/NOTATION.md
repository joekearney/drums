# Played-Rhythm Drum Notation

> **Status:** M10a (Post-Take Bar Transcription) and M10b (Live-ish Rolling Bars) **implemented**; M10c (MusicXML 4.0 export) remains planned.

## Scope & Non-Goals

M10 renders **what was actually played** as 5-line PAS drum notation, built directly on top of the existing `core/timing` quantizer, `core/kit` profiles (`PadArticulation` / `InstrumentGroup`), and `core/clock` `BeatTimeline`.

**In scope:**

- **Phase 1 (M10a):** Post-take bar transcription inside `OutlierInspector` and `PostTakeAnalysisPanel`.
- **Phase 2 (M10b):** Optional "live-ish" rolling 2–4 bar notation strip during live practice with a smooth 60 fps beat playhead.
- **Timing-zone notehead color enabled by default** (`early` / `on-time` / `late`), with a toggle for monochrome notation.
- **Graceful `[unknown]` / `[?]` fallbacks** at beat or bar level when a passage cannot be cleanly transcribed.

**Explicitly out of scope (M10a / M10b):**

- Pre-authored groove/exercise libraries or chart readers.
- MusicXML (`.musicxml` / `.mxl`) or Guitar Pro (`.gp`) **import**, repeats/voltas/codas, and expected-vs-actual live scoring.
- **MusicXML export** (deferred past Phase 1; see M10c below).

## Rendering Engine Decision

**Chosen stack:** **VexFlow v5 (`vexflow/core`, MIT)** + MuseScore's **Leland SMuFL font (`.woff2`, SIL OFL 1.1)**, lazy-loaded via dynamic `import()` inside `src/ui/notation/` behind a pure per-bar `<DrumBarSvg>` component interface.

- **Lightweight:** `vexflow-core` (`~645 KB` minified / `~194 KB` gzipped lazy chunk) + `leland.woff2` (`36 KB`); zero impact on the initial app bundle when notation is closed.
- **Full SVG DOM control:** Clean `<g>` elements per note allow instant `data-theme` (`dark` / `light` / `high-contrast`) theming via `var(--color-...)` tokens and direct per-note timing-zone coloring without re-engraving.
- **Permissive licensing:** MIT engine + SIL OFL 1.1 font (zero copyleft obligations).
- **Per-bar isolation:** Rendering one self-contained `<DrumBarSvg>` per measure lets both Post-Take Analysis (memoized multi-bar strip) and Live-ish Practice (re-engraving only the active bar) share the exact same renderer.

### Rejected Alternatives (Summary)

| Alternative                                 | Reason Rejected                                                                                                                                                                                                              |
| :------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MuseScore 4 engine (`webmscore` / WASM)** | C++/Qt fork under **GPLv3** copyleft, ~7–10 MB WASM + data payload, static page SVGs awkward for live per-note timing overlays. Only its open-source **Leland** font (SIL OFL 1.1) and desktop MusicXML workflow are reused. |
| **OpenSheetMusicDisplay (OSMD)**            | Orchestral MusicXML engine (~1.5–2.5+ MB min) we don't need; drum MusicXML edge cases need workarounds and its discrete note cursor resists smooth `BeatTimeline` interpolation.                                             |
| **alphaTab (`@coderline/alphatab`)**        | Strong runner-up (~300 KB gzip, MPL-2.0), but optimized around Guitar Pro / AlphaTex import and its own internal tick player rather than live per-note timing coloring over an external `BeatTimeline`.                      |
| **Verovio (C++ WASM)**                      | Publication-grade engraving, but ~7 MB raw (~1.5–2 MB gzip) WASM binary and LGPL-3.0 licensing are disproportionate for single-staff 5-line drum bars.                                                                       |
| **Custom SVG + SMuFL from scratch**         | Zero runtime deps and best fit for proportional tape views, but duplicating VexFlow's beaming, tuplet, and two-voice collision layout carries higher upfront maintenance cost.                                               |

## Module Boundaries (ESLint-Enforced)

Consistent with [docs/ARCHITECTURE.md](ARCHITECTURE.md) and ADR-008:

- **`src/core/notation/**`** — **100% pure TypeScript** (same ESLint restrictions as `src/core/timing/**`: zero React, zero browser globals, zero `midi`/`clock`/`storage` imports; imports types only from `src/core/kit`, `src/core/timing`, and `TimeSignature` from `src/core/clock`). Fully unit-tested in Node Vitest.
- **`src/ui/notation/**`** — React + CSS Modules + isolated VexFlow v5 / Leland adapter consuming pure `DrumBar` view-models and semantic `--color-*` tokens from [src/styles/tokens.css](../src/styles/tokens.css).

## Canonical Data Model & Kit-to-PAS Mapping

### Integer Grid & `6/8` Normalization

To avoid floating-point drift across straight and triplet grids, internal rhythmic slots use **`12` integer ticks per `BeatTimeline` beat** (LCM of `1, 2, 3, 4, 6`).

Important `BeatTimeline` convention (see [src/core/clock/beatTimeline.ts](../src/core/clock/beatTimeline.ts)):

- In `3/4`, `4/4`, and `5/4`, `1.0` `beatPosition` = **1 quarter note** (`barIndex = floor(beatPosition / numerator)`).
- In `6/8`, `1.0` `beatPosition` = **1 eighth note** (`6` pulses per bar, downbeat on `1`, secondary accent on `4`). Beaming groups `6/8` into **two dotted-quarter groups of 3 eighth notes** (`[0..2]`, `[3..5]`).

### `DrumBar` Discriminated Union

Each bar transcribes to either a complete two-voice measure or an explicit bar-level fallback:

- **`kind: 'transcribed'`:** `barIndex`, `timeSignature`, `subdivision`, `hands` (`DrumBeatSlot[]`, stem up), `feet` (`DrumBeatSlot[]`, stem down), optional `isWrapFlagged` / `outlierRatio`. Each `DrumBeatSlot` is either spelled notation events (notes, mixed-notehead chords, rests) carrying `QuantizedHit` metadata (`errorMs`, `errorPctOfSubdivision`, `velocity7`, `hiHatCc4`, `zone`, `isOutlier`, `padLabel`) or a beat-level **`kind: 'unknown-beat'`** placeholder (`beatStart`, `hitCount`, `reason`).
- **`kind: 'unknown-bar'`:** `barIndex`, `timeSignature`, `hitCount`, `reason` (`'wrap-around' | 'high-outliers' | 'unresolvable'`).

### `DrumVoiceId` PAS 5-Line Staff Mapping

Under the neutral percussion clef (`<sign>percussion</sign>`), staff positions follow **treble-clef reference coordinates** (bottom line = `E4`, middle line = `B4`, top line = `F5`, above top line = `G5`).

| `DrumVoiceId`   | Staff Pos (Treble Ref) |      Notehead / Mark      |  Stem Voice   | `src/core/kit` `PadArticulation.id`s       | GM Note / MusicXML `<midi-unpitched>` |
| :-------------- | :--------------------: | :-----------------------: | :-----------: | :----------------------------------------- | :-----------------------------------: |
| `kick`          |  `F4` (bottom space)   |         `normal`          | `feet` (down) | `kick`, `kick-acoustic`                    |              `36` / `37`              |
| `hihat-pedal`   |   `D4` (below staff)   |            `x`            | `feet` (down) | `hihat-pedal`                              |              `44` / `45`              |
| `snare`         |    `C5` (3rd space)    | `normal` (`()` if ghost)  | `hands` (up)  | `snare-head`, `snare-brush`                |              `38` / `39`              |
| `snare-xstick`  |          `C5`          |     `circle-x` or `x`     | `hands` (up)  | `snare-xstick`                             |              `37` / `38`              |
| `snare-rim`     |          `C5`          |     `diamond` / slash     | `hands` (up)  | `snare-rim`                                |              `40` / `41`              |
| `tom-high`      |    `E5` (4th space)    |         `normal`          | `hands` (up)  | `tom1-head`, `tom-high`                    |              `48` / `49`              |
| `tom-mid`       |    `D5` (4th line)     |         `normal`          | `hands` (up)  | `tom2-head`, `tom-low`                     |              `45` / `46`              |
| `tom-floor`     |    `A4` (2nd space)    |         `normal`          | `hands` (up)  | `tom3-head`, `tom-high-floor`              |              `43` / `44`              |
| `tom-low-floor` |    `G4` (2nd line)     |         `normal`          | `hands` (up)  | `tom4-head`, `tom-low-floor`               |              `41` / `42`              |
| `hihat-closed`  | `G5` (above top line)  |            `x`            | `hands` (up)  | `hihat-closed-bow/edge`                    |              `42` / `43`              |
| `hihat-open`    |          `G5`          | `x` + `o` (or `circle-x`) | `hands` (up)  | `hihat-open-bow/edge` (or `hiHatCc4` open) |              `46` / `47`              |
| `ride`          |    `F5` (top line)     |            `x`            | `hands` (up)  | `ride-bow`, `ride-edge`                    |              `51` / `52`              |
| `ride-bell`     |          `F5`          |         `diamond`         | `hands` (up)  | `ride-bell`                                |              `53` / `54`              |
| `crash-1`       |  `A5` (ledger above)   |    `x` (or `circle-x`)    | `hands` (up)  | `crash1-bow/edge`                          |              `49` / `50`              |
| `crash-2`       |          `B5`          |            `x`            | `hands` (up)  | `crash2-bow/edge`                          |              `57` / `58`              |

**Velocity & CC inference (from existing `StoredTakeV1` columns):**

- **Ghost notes:** Soft snare hits (`velocity7 < 35`) render parenthesized `()`.
- **Accents:** Loud hits (`velocity7 > 105`) render with an accent mark (`>`).
- **Open vs. closed hi-hat:** Derived from articulation ID and `hiHatCc4` pedal position when present.
- **Unmapped notes:** Fall back cleanly to `other` (or ignored if excluded by kit group inclusions).

## Beat-Bitmask Rhythm Speller & `[unknown]` Fallback Rules

Because drum hits are impulses (zero sustain) and `src/core/timing` already snaps hits onto `SubdivisionGrid` (`1 | 2 | 3 | 4 | 6`), each beat group is spelled from a small, exhaustive **bitmask lookup table**:

- **Two-voice split:** `hands` (stem up) and `feet` (stem down) each receive complete, bar-filling durations. Simultaneous hits in the same voice merge into a single mixed-notehead chord (e.g., hi-hat `x` + snare `normal`).
- **Bitmask tables:**
  - Straight 16ths (`subdivision = 4`, 4 slots/beat): **`16` patterns** (`0000` → quarter rest, `1000` → quarter note, `1010` → two 8ths, `1001` → dotted 8th + 16th, `1111` → four beamed 16ths, etc.).
  - Triplets (`subdivision = 3`) or a `6/8` dotted-quarter group (3 eighths): **`8` patterns**.
  - Sextuplets (`subdivision = 6`): split into two 3-slot sub-groups (or a 64-entry table).
  - Adjacent empty beats merge into half/whole rests without crossing the mid-bar boundary (beat 3 in `4/4`).
- **Invariant:** Every bitmask entry sums to the exact beat tick count so VexFlow never encounters duration mismatches across `3/4, 4/4, 5/4, 6/8`.

### `[unknown]` / `[?]` Fallback Triggers

- **Same-pad slot collisions:** Tight pairs (`10–35 ms` apart on the same pad) collapse cleanly (or mark as a flam); `3+` same-pad hits crammed onto one slot or severely scattered beat clusters emit a beat-level **`[?]`** (`unknown-beat`) placeholder while keeping the rest of the bar legible.
- **Bar-level fallback (`[untranscribed · N hits]`):** Emitted as `unknown-bar` when `detectWrapAround()` ([diagnostics.ts](../src/core/timing/diagnostics.ts)) flags heavy wrap-around for that bar or when bar outlier density exceeds a configurable threshold (default `> 40%`). Clicking an `unknown-bar` opens its raw hits in `OutlierInspector` (in `PostTakeAnalysisPanel`), opens an inline raw-hit drawer in `LiveNotationStrip`, and shows a static `"Raw hits shown below"` hint when already inside `OutlierInspector`.
- **Drift-tolerant coherent-drift gating (default on, synced with `adaptivePlacement`):** When a bar or beat sits coherently offset from the click (`|medianMs| ≥ 20 ms`), `high-outliers` and `scatter` checks evaluate residual spread around the local median instead of absolute `0 ms` while preserving clock-relative `outlierRatio` and notehead timing-zone colors (so coherently rushed bars render legibly in blue/early ink). Truly scattered bars centered near `0 ms`, collisions, and heavy wrap-around bars still emit fallbacks. See [docs/ADAPTIVE_PLACEMENT.md](ADAPTIVE_PLACEMENT.md).

## Styling & Interaction

- **Timing-zone coloring enabled by default:** Early notes render blue (`--color-notation-early`), **on-time notes render black ink (`--color-notation-on-time: #0f172a`)** so color only flags timing deviations, and late notes render orange (`--color-notation-late`), plus dashed outlier rings and a toggle to switch to **Monochrome** sheet music.
- **Paper surface default (M10a):** Sheet music renders on a seamless continuous white paper surface (`--color-notation-paper: #ffffff`) across multi-bar rows (`Stave(0, 18, width)`, `BarlineType.NONE` on the right edge, cleared VexFlow inline SVG widths) with dark ink, high-contrast timing-zone notehead colors, and collapsed whole-bar rests anchored on `D5` by default; dark-mode sheet music styling is deferred for a follow-up pass. Note that VexFlow v5 renders Leland SMuFL glyphs as SVG `<text>` elements, so CSS rules apply `fill` to both `text` and `path` (keeping `stroke: none` on `<text>`).
- **Tooltips / inspection:** Hovering or tapping a notehead displays exact `±ms`, `% of subdivision`, `velocity7`, pad label, and `hiHatCc4` (matching `HitStripCanvas` inspection behavior).
- **Theme safety:** Zero hardcoded palette hex values in `src/ui/notation/*.module.css` or SVG attributes; adapts automatically via semantic `--color-notation-*` tokens in [src/styles/tokens.css](../src/styles/tokens.css).

## Phased Milestones

- **M10a — Phase 1: Post-Take Bar Transcription**
  - Add pure `src/core/notation/` (`DrumVoiceId` PAS mapper, bitmask rhythm speller, `[unknown]` bar/beat classifier, `transcribeTakeToBars()`).
  - Add ESLint purity rules for `src/core/notation/**` matching `src/core/timing/**`.
  - Add lazy-loaded `src/ui/notation/` (`<DrumBarSvg>` with VexFlow v5 `vexflow/core` + `Leland.woff2`, timing-zone coloring on by default + monochrome toggle, hover/tap tooltips).
  - Integrate single-bar notation into **`OutlierInspector`** (alongside the zoomed beat-position scatter) and a memoized expandable **Notation Strip** (2–4 bars/row, responsive for desktop & Android tablets) into **`PostTakeAnalysisPanel`**.
  - **No MusicXML export in Phase 1.**
- **M10b — Phase 2: Live-ish Rolling Notation**
  - Add an optional toggleable 2–4 bar rolling notation strip in the Live Practice View (default **off** in Options, keeping the live view minimal per ADR-006).
  - Completed bars freeze `~150 ms` after the barline (allowing late Beat 4 hits to settle) and remain memoized with zero re-render.
  - Only the active bar re-engraves as hits arrive (~1–5 ms per single VexFlow bar).
  - Smooth 60 fps `requestAnimationFrame` CSS-transform beat playhead tracks `takeBeatPosition` (holding parked at Bar 1 Beat 1 during count-in) via `getBeatAtTimeMs(perfMs)` — zero React churn.
  - Automatically pauses `1 s` after the last hit (matching `HitStripCanvas`) so finished phrases stay on screen instead of scrolling off into empty rests, collapses completely empty measures to a single centered rest (no double hands/feet rests), and allows scrolling back through earlier bars of the take (`‹` / `›` / `Live` / horizontal swipe or Shift+wheel) using untrimmed `liveNotationHits`.
  - **Crosstalk filtering (`minVelocity`, default `8`):** Persisted in `drums.practicePrefs.v1` and editable in `OptionsDrawer`. Hits with `velocity7 < minVelocity` are excluded from notation spelling (and bypassed in adaptive phase unwrapping) so ultra-soft pad grazes do not add phantom notes while real ghost notes (`velocity7` typically `20–34`) remain visible.
  - **Configurable flam gap (`flamMaxGapMs`, default `45 ms`):** Persisted option raised from `35 ms` to `45 ms` so slightly wider same-pad flams (e.g. `37 ms`) collapse cleanly as flams instead of triggering beat-level `[?:scatter]` placeholders.
  - **Dense 16th-note bar spacing (`isDenseNotationBar`):** When any visible bar contains `≥ 10` spelled events in a voice, `NotationStrip` widens every bar in the strip uniformly to `380 px` (capping rows to `1–3` bars via `pickBarsPerRow(widthPx, dense)`) and `LiveNotationStrip` widens uniformly to `350 px`, keeping staff lines vertically aligned and tightening ghost-note `()` parentheses (`11px`, `±2 px` offset) so beamed semiquavers stay legible.
- **M10c — Optional Future: MusicXML 4.0 Export**
  - Zero-dependency MusicXML 4.0 serializer (`<clef><sign>percussion</sign>`, `<unpitched>`, `<display-step>/<display-octave>`, `<notehead>`, 2-voice `<backup>`, and 1-indexed `<midi-unpitched> = GM + 1`) for opening transcribed takes in MuseScore 4.

## Verification Plan

- **Unit tests (Node Vitest in `src/core/notation/`):**
  - Every bitmask entry sums to exact beat ticks across `3/4, 4/4, 5/4, 6/8` (including `6/8` 2×3 eighth-note grouping).
  - `PadArticulation.id` → `DrumVoiceId` PAS mapping for both `roland-v51-td516` and `general-midi-drums` presets.
  - Two-voice split and mixed-notehead chord merging (e.g., hi-hat + snare).
  - Ghost note (`velocity7 < 35`), accent (`velocity7 > 105`), and open/closed hi-hat (`hiHatCc4`) inference.
  - Beat-level `[?]` collision fallbacks and bar-level `[unknown]` wrap-around / high-outlier fallbacks.
- **Full repo gate:**
  ```bash
  ./scripts/dev npm run lint && ./scripts/dev npm run typecheck && ./scripts/dev npm test && ./scripts/dev npm run build
  ```
