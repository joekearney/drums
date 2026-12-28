# Project Plan & Architecture Decision Records

This document is the living source of truth for milestones, progress, and design decisions. Update it at the end of every milestone or whenever a decision changes.

## Milestones (v1: M0–M6)

- [x] **M0 — Repo Foundation, Project-Local Toolchain & Living Docs**
  - Project-local Node.js `v22.14.0` (`scripts/setup-node.sh`, `scripts/dev`).
  - Vite + React 19 + TypeScript (strict) + Vitest + ESLint 9 boundary rules + Prettier _(initially scaffolded with Tailwind CSS v4, migrated to Vite CSS Modules + semantic theme tokens under ADR-009)_.
  - Living repo docs: `AGENTS.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/STYLE_GUIDE.md`, `docs/HARDWARE_V51.md`.
- [x] **M1 — Minimal MIDI Connection & Live Raw Monitor**
  - `src/core/midi/` (`MidiTransport`, `WebMidiTransport`, `MockMidiTransport`, `MidiMessageParser` with `CC#88` 14-bit velocity pairing, `CC#4` hi-hat tracking, `Poly Aftertouch` filtering, `0xFE` drop).
  - Minimal React live MIDI monitor UI + Vitest tests on recorded V51 byte sequences.
- [x] **M2 — Kit Profiles, V51 `RQ1` Auto-Derivation & MIDI Learn**
  - `src/core/kit/`: `Note → PadArticulation → InstrumentGroup`, built-in `roland-v51-td516` and `general-midi-drums` presets, `Hi-Hat Foot` excluded by default, interactive `MidiLearnController`, plus a 3-tier hardware reader: vendor-neutral **`HardwareKitReader`** interface, shared **`rolandSysex`** framing/checksum/7-bit-address/nibble helpers (reusable across Roland modules), and V51-specific **`V51KitReader`** (`Model ID 01 06 01` + `[Current]` Kit #, `[KitCommon]` Kit Name & Tempo, and `[KitMidi]` **39** pad note slots + 28 per-pad channels).
  - `src/core/midi/`: `note-off` (`0x8n` and `0x9n vel=0`) resets any pending `CC#88` hi-res velocity prefix (V51 v2.00 PDF p. 3), `SysexEvent` parsing (`0xF0..0xF7`), and opt-in `sysex?: boolean` on `MidiTransport.connect(options?)` + `isSysexEnabled()` (default `false`; enabled when user triggers hardware kit sync in standalone Chromium).
  - Collapsible MIDI Inspector & Learn drawer with persisted custom overrides and cached synced hardware profile (`localStorage`).
- [x] **M3 — Pluggable Clock Engine & `WebAudioClock` (Default, Zero Calibration Wizard)**
  - `src/core/clock/` (`ClockSource` interface, pure `BeatTimeline` with phase-preserving mid-session BPM changes, `HardwareSyncAdapter` / `NoopHardwareSyncAdapter`, `MockClock`, and `WebAudioClock` default mode leaving V51 `Sync Mode = INTERNAL` permanently).
  - Lookahead Web Audio scheduler, accented Beat 1 (plus secondary beat 4 accent in `6/8`), configurable time signatures (`3/4, 4/4, 5/4, 6/8`), optional subdivision click voices (`1/2/3/4`), `AudioContext.setSinkId()` routing to V51 USB audio, automatic latency compensation via `AudioContext.getOutputTimestamp()` / `baseLatency + outputLatency` (no calibration wizard; optional manual `ms` offset in Settings only).
  - High-contrast kit-side `ClockControlBar` with large beat pulse, Spacebar start/stop, persisted preferences (`localStorage`), and collapsible Audio & Latency settings.
- [x] **M4 — Timing Quantizer & Live Practice View**
  - `src/core/timing/` (100% pure TS beat-grid quantizer, auto-subdivision `4` vs `3`/`6` with mild Straight prior + manual override `1/2/3/4/6`, robust stats `mean/stdDev/median/IQR/±10ms/±20ms/outliers`, symmetric histograms, round axis ticks `computeNiceAxisTicks`, UK/US `NoteTerminology` with `1/32`, adaptive tempo-relative `computeChartRangeMs` + `computeMusicalBoundaries`, hit-driven `trimHitsToRecentWindow`, per-bar drift computation, and Vitest suite).
  - Live-sync & concurrency fixes: `WebAudioClock` awaits `setSinkId()`, anchors `BeatTimeline` directly on `AudioContext` time with live `getOutputTimestamp()` conversion, and defaults to a straight metronome (`accentDownbeat: false`); `WebMidiTransport` guards async `connect()` against React StrictMode duplicate-listener races.
  - Kit-side dark **Frameless Option B Cockpit Live Practice View** (`src/app/usePracticeSession.ts`, `src/ui/ClockControlBar.tsx`, `src/ui/LivePracticePanel.tsx`, `src/ui/charts/`): minimal header (device name pill + `Help` / `Options` / `Debug`), unified Start/Stop + flashing beat beacon on the left (no bar counter; numbered beats only when Beat 1 accent is enabled), hero **Median / Std dev / Within ±10 ms** (consistent lowercase units, no block capitals), editable **bpm** right + aligned `-5` / slider / `+5` / `Reset` row, Spacebar start/stop, optional 60 fps beat-grid `<canvas>` scrolling hit strip (`HitStripCanvas`, pauses scrolling 1 s after last hit, tempo-relative starting range including `1/32` bounds, early/late-matched boundaries, hover & tap/click hit inspection tooltips), **one single full-width round-axis histogram (`TimingHistogramSvg`, green `±10 ms` good band, `[Q1, Q3]` IQR horizontal interval bar + Median tick) + outliers % & read-time rolling window dropdown (`Last 15s/30s/60s/All hits`, default `30s`)**.
  - Separate collapsible **Help** (`HelpDrawer`, left of `Options`: colour/symbol legend including `Q1–Q3` IQR bar and `1/32` bounds, plus plain-English guide to every section), **Options** (`OptionsDrawer`, grouped into Metronome / Timing & Display / Drum Kit: Beat 1 accent, 1-bar count-in, conditional time signature, audible click subdivision, **click volume**, quantisation grid, Hit Strip toggle, UK/US terminology, included instrument groups, kit profile), and **Debug** (`DebugDrawer`: `Copy Debug`, `Simulate Hit`, `Sync V51 Kit`, `Reconnect MIDI`, Last Hit & Hi-Hat CC#4, Audio & Latency / `setSinkId`, and `MidiInspectorDrawer`).
  - **Sticky options (`localStorage`):** all user preferences (clock tempo, volume, click subdivision, beat-1 accent, time signature, manual latency offset, sinkId, count-in, terminology, quantisation mode, hit strip visibility, rolling window, kit profile, MIDI Learn overrides, and group inclusions) persist automatically across reloads in `localStorage`.
  - **Tablet & kit-side polish (Android Chrome + desktop):**
    - `useWakeLock` (`navigator.wakeLock.request('screen')`, re-acquiring on `visibilitychange`) while a practice session/clock is active so tablet screens do not dim mid-take.
    - Touch-friendly controls (`≥44px` tap targets) for Start/Stop, BPM, and option toggles, plus responsive portrait/landscape tablet layout.
    - Clean `AudioContext.setSinkId()` feature detection with Android `GENERIC` USB audio guidance in Debug → Audio & Latency.
- [x] **M5 — Post-Take Analysis, Session History & Local Storage**
  - `src/core/storage/` (`StorageRepository`, `IndexedDbSessionStore` storing columnar raw takes `schemaVersion: 1`, `id`, `createdAt`, `title`, `kitProfileId`, `clockMode`, `timeSignature`, `subdivisionOverride`, `t[]/b[]/bpm[]/n[]/v7[]/v14[]/hh[]`, `InMemorySessionStore` fallback, unified `LocalStorageSettingsStore` preserving existing `localStorage` keys, and strict schema validation + JSON single/bundle export/import helpers).
  - Pure diagnostics in `src/core/timing/diagnostics.ts` + enriched `DriftPoint`: `computeGroupBreakdowns` (per-group + per-pad drill-down), `computeGrooveFillDiagnostics` (core groove vs. toms/cymbals, inter-group median spread, high-drift fill bar detection), and `detectWrapAround` (snap-boundary phase-flip + bimodal bar edge heuristic, see ADR-010).
  - `DriftTimelineSvg` (`src/ui/charts/`): interactive bar-by-bar median + Q1–Q3 whisker timeline with `±10` pocket band, likely-fill highlights, wrap-around warning halos/indicators, and click-to-zoom.
  - **Session History & Post-Take Analysis UI** (`src/app/useSessionHistory.ts`, `src/ui/SessionHistoryView.tsx`, `src/ui/PostTakeAnalysisPanel.tsx`, `src/ui/OutlierInspector.tsx`): auto-saves completed takes (≥4 hits) on metronome stop, compact `History (N)` header button + stopped-state `Analyse` shortcut keeping the Live Practice View minimal, editable title, `ms` vs. `% of subdivision` toggle, live re-quantizing manual subdivision override, full stats (`Median/Mean/Std dev/IQR/±10 ms/±20 ms/Outliers`), wrap-around warning banner, groove-vs-fill diagnostics, outlier inspection with zoomed bar beat-position scatter + velocity/flags table, per-group histograms with expandable per-pad/articulation drill-down, JSON export/import, and two-step delete.
  - **Built-in Demo Take & Live Take Simulation:** seeds a default oldest demo entry (`DEMO_TAKE`, `demo-semiquaver-100-bpm`, 93 hits at 100 BPM derived from the recorded semiquaver groove with 4 leading empty bars trimmed and `beatOffset: 4` aligning Bar 1 Beat 1 to Kick + Hi-Hat) once via `drums.demoTakeSeeded.v1`, and ships a standalone `TakeReplayMidiTransport` + `CompositeMidiTransport` in `src/core/midi/` so the demo or any saved take can be replayed live through the full MIDI → Kit → Timing → Charts → Live Notation pipeline without physical MIDI hardware (via History `Simulate live`, Debug `Simulate Demo`, and a compact live simulation banner in `ClockControlBar`; includes a zero-sample Web Audio drum synth in `src/core/audio/drumSynth.ts` enabled by default with mute toggles; simulated runs suppress history auto-save and skip pre-Bar-1 warmup hits when `beatOffset !== 0`).
  - **Non-Destructive Bar Alignment (`beatOffset`):** pure `detectBarAlignment` / `applyBeatOffset` in `src/core/timing/barAlignment.ts` infers an integer beat shift (groove onset + snare backbeats + crashes + kick + final landing hit) that rotates barlines without changing timing errors, stats, or dynamics. Auto-applied on save for unaccented straight-click takes (`!accentDownbeat && !countInEnabled`, `high`/`medium` confidence) and editable per take via `‹ Beat` / `Auto` / `Beat ›` / `Reset` in `PostTakeAnalysisPanel`.
- [x] **M6 — Additional MIDI Clock Backends (`MidiClockOut` & Strict `MidiClockIn`)**
  - `src/core/clock/midiClockOut.ts` (`MidiClockOut`): lookahead `0xFA` (Start) + 24 PPQN `0xF8` (Timing Clock) + `0xFC` (Stop) anchored on `BeatTimeline` with phase-preserving mid-session BPM changes and auto-preferred V51/Roland output selection (respects V51 `EXTERNAL` sync constraints: user toggles `Sync Mode = EXTERNAL` and arms `CLICK`; V51 ignores `0xFC` and locks its tempo knob).
  - `src/core/clock/midiClockIn.ts` (`MidiClockIn`): strictly standard MIDI 1.0 (`0xFA` Start + 24 PPQN `0xF8` + `0xFC` Stop) using OLS linear regression with step-change detection and phase-locked correction to handle V51-like tick jitter cleanly; free-running `0xF8` without `0xFA` reports live BPM only without starting beat phase or enabling quantization.
  - Persisted clock mode switcher (`clockMode`: `'web-audio' | 'midi-clock-out' | 'midi-clock-in'` and `midiOutputId` in `drums.clockPrefs.v1` with backwards compatibility), MIDI output port selector & V51 setup hints in `OptionsDrawer`, cockpit sync status banner & read-only external BPM readout in `ClockControlBar`, redacted `enumerateDevices()` cleanup in `DebugDrawer`, and Vitest suites for both backends.

## Long-Term Roadmap (Deferred Past v1)

- [x] **M7 — Dynamics / Velocity Histogram**
  - `src/core/timing/dynamics.ts`: 100% pure 14-bit (`CC#88`) velocity dynamics engine (`effectiveVelocity`, `hasHiResVelocity`, `isOnBeatHit`, `computeDynamicsStats`, Otsu-style bimodal `detectDynamicLayers` with separation/variance/valley guards, `computeBeatPositionDynamics`, `buildVelocityHistogram`, and `analyzeDynamicsHits` with canonical group + per-pad drill-down and factual insights). Zero storage schema changes (`StoredTakeV1` already captures `v7[]` and `v14[]`).
  - `src/ui/charts/VelocityHistogramSvg.tsx`: isolated SVG velocity histogram (`0–127`, `pp..ff` captions) supporting `Dynamic layers` (bimodal ghost vs. accent colouring + split line + dual IQR whiskers), `Beats vs. off-beats` (stacked main-beat / subdivision bars), and `All` modes backed by semantic `--color-dynamics-*` tokens.
  - `Timing | Dynamics` view switcher inside `PostTakeAnalysisPanel` (keeping Live Practice View focused on timing per ADR-006) with full velocity stats grid (`Median/IQR/Std dev/Within ±10 vel/CV/Range/Beat contrast`), pattern-aware main-beat vs. off-beat comparison, ghost/accent layer summaries, and per-group velocity histograms with expandable per-pad drill-down.
- [ ] **M8 — Google Drive Sync**
  - Add `GoogleDriveStorageRepository` (client-side OAuth2 PKCE + Drive AppData/folder JSON sync) reusing the exact take/profile JSON schema from M5 — cross-machine sync with zero stateful backend.
- [ ] **M9 — Backing Tracks, Plex Integration & Drumless Stem Extraction**
  - Stream backing tracks (local files or Plex), align a tempo/beat map to the `AudioContext` clock so timing analysis works against real songs, and explore drumless stem separation (e.g., Demucs via local helper or pre-processed stems).
- [ ] **M10 — Played-Rhythm Sheet Music / Drum Notation Renderer (see [docs/NOTATION.md](NOTATION.md))**
  - [x] **M10a (Phase 1 — Post-Take Bar Transcription):** Pure `src/core/notation/` (ESLint purity matching `src/core/timing/**`, type-only `TimeSignature` from `src/core/clock`; PAS 5-line mapper for `roland-v51-td516` and `general-midi-drums`, ghost `< 35` / accent `> 105` / `hiHatCc4` inference, `12`-tick/beat exhaustive bitmask rhythm speller across `3/4, 4/4, 5/4, 6/8`, mid-bar-safe rest merging, chord merging, `10–35 ms` flam collapsing, `[?]` / `[untranscribed]` fallbacks) + lazy-loaded VexFlow v5 (`vexflow/core`) + locally bundled Leland SMuFL `.woff2` `<DrumBarSvg>` & expandable 2–4 bars/row `<NotationStrip>` in `src/ui/notation/`. Integrated into `OutlierInspector` and `PostTakeAnalysisPanel` with **timing-zone notehead coloring on by default** (plus monochrome toggle) and hover/tap tooltips. _No MusicXML export in Phase 1._
  - [x] **M10b (Phase 2 — Live-ish Rolling Bars):** Optional toggleable 2–4 bar rolling strip in Live Practice View (`showLiveNotation`, default **off** in `drums.practicePrefs.v1` per ADR-006). Pure `src/core/notation/rollingWindow.ts` (`computeRollingWindowBounds`, `buildRollingNotationWindow`) applies a `150 ms` settling grace window past each barline before freezing completed bars; `<LiveNotationStrip>` reuses memoized `<DrumBarSvg>` on a seamless continuous white paper sheet (collapsing empty bars to single-voice whole-bar rests anchored on `D5`), with exposed VexFlow `Stave` beat-anchor geometry, coalesced ~50 ms active-bar updates, count-in Beat 1 parking, a GPU-composited `translate3d` 60 fps `requestAnimationFrame` beat playhead, `1 s` idle pause after the last hit, live scroll-back via untrimmed `liveNotationHits`, and clickable raw-hit inspection on untranscribed bars in both live and post-take views. On-time noteheads render in black ink on white paper so color flags only early (blue) and late (orange) notes.
  - [ ] **M10c (Optional Future — MusicXML 4.0 Export):** Zero-dependency serializer (`<midi-unpitched> = GM + 1`) for opening transcribed takes in MuseScore 4.
- [ ] **Deployment (Deferred — see [docs/DEPLOYMENT.md](DEPLOYMENT.md))**
  - Static GitHub Pages hosting with HTTPS under `drums.joekearney.co.uk` (canonical) and `drums.joekearney.ch` (301 redirect).
- [ ] **Standalone Desktop & Multi-Channel Audio Routing (Deferred — see [docs/STANDALONE_DESKTOP.md](STANDALONE_DESKTOP.md))**
  - Optional Tauri + native CoreAudio backend for native 16-channel Focusrite Scarlett 16i16 routing (avoiding the macOS 7.1 speaker-layout browser hack), local GPU Demucs stems, and direct local Plex access.

---

## Architecture Decision Records (ADRs)

### ADR-001: Browser SPA (TypeScript + React + Vite + Vitest) targeting Chromium

- **Decision:** Build a static SPA targeting Chromium browsers (Chrome, Edge, Brave) using Web MIDI and Web Audio.
- **Rationale:** Web MIDI timestamps come directly from CoreMIDI on macOS (sub-ms precision), Web Audio schedules clicks sample-accurately, and `setSinkId()` allows audio routing to V51 USB audio. Zero backend and instant local/web access. Thin I/O adapters mean wrapping in Tauri/Electron later (only if local GPU stem extraction or CORS-free Plex requires it) won't affect core logic or UI.

### ADR-002: Project-Local Node.js Toolchain (`.tools/node/`)

- **Decision:** Install pinned Node.js LTS (`v22.14.0`) inside `.tools/node/` via `scripts/setup-node.sh` and run commands through `./scripts/dev`.
- **Rationale:** Keeps the developer machine clean with zero global Node/npm installs and guarantees reproducible builds across sessions.

### ADR-003: Pluggable `ClockSource` — `WebAudioClock` Default (M3), `MidiClockOut` & `MidiClockIn` (M6)

- **Decision:** Avoid audio-listening sync, musician-learned calibration, and any explicit calibration wizard. Define a single `ClockSource` contract with:
  1. `WebAudioClock` (M3 — **default**): leaves V51 `Sync Mode = INTERNAL` permanently (zero V51 menu switching), uses lookahead Web Audio scheduling routed to V51 USB audio via `setSinkId()`, compensates automatically with Chrome's `AudioContext.baseLatency + outputLatency` (optional manual `ms` tweak in Settings only), and aligns directly with future M9 backing tracks.
  2. `MidiClockOut` (M6): pure-MIDI lookahead `0xFA`/`0xF8` for V51 `EXTERNAL` sync (validated after `WebAudioClock`; requires toggling `EXTERNAL` on the V51 menu and arming `CLICK`).
  3. `MidiClockIn` (M6): strictly standard MIDI 1.0 (`0xFA` Start + `0xF8` 24 PPQN + `0xFC` Stop); if only free-running `0xF8` arrives without `0xFA`, displays live BPM only without guessing beat phase.
- **Rationale:** Official V51 MIDI Implementation v2.00 confirms: (a) `0xFA`/`0xFC` are never transmitted by the V51, (b) `Sync Mode` has only `INTERNAL`/`EXTERNAL` (no `AUTO`), and (c) `Sync Mode` and `Click Switch` are **not** exposed in the SysEx Parameter Address Map. Defaulting to `WebAudioClock` keeps the V51 permanently in `INTERNAL` mode with zero menu switching and matches the future backing-track clock architecture.

### ADR-005: Hierarchical Kit Mapping (`Note → PadArticulation → InstrumentGroup`) + MIDI Learn + Optional `RQ1` Reader

- **Decision:** Support both group-level aggregation (`snare`, `kick`, `hihat-stick`, `hihat-foot`, `toms`, `cymbals`, `other`) and per-pad/articulation drill-down (e.g., Snare Head vs. Snare Rim). Exclude `hihat-foot` by default (toggleable). Ship generalized `KitProfile` presets (`roland-v51-td516` and `general-midi-drums`), collapsible MIDI Inspector, one-time interactive hit-to-remap MIDI Learn for custom pads/kits, and a 3-tier pluggable kit reader: vendor-neutral `HardwareKitReader`, shared `rolandSysex` helpers (`RQ1`/`DT1`/checksum/7-bit address/nibble codec), and V51-specific `V51KitReader` (`Model ID 01 06 01` reading active kit name, tempo, 39 pad note slots, and 28 channels directly from the V51).

### ADR-006: Focused Live View vs. Deep Post-Take Analysis

- **Decision:** During live play, show **one aggregated histogram/stats readout** plus a large beat pulse and 60 fps scrolling hit strip. Defer per-group histograms, per-pad drill-down, `ms`/`%` unit toggle, and bar-by-bar drift timeline to the Post-Take Analysis view.
- **Rationale:** Keeps the UI legible from several feet behind the drum kit.

### ADR-007: IndexedDB Columnar Takes + `localStorage` Settings + JSON Export/Import

- **Decision:** Store raw takes in IndexedDB using compact versioned columnar JSON arrays (`schemaVersion`, `t[]`, `b[]`, `bpm[]`, `n[]`, `v7[]`, `v14[]`, `hh[]` — ~35 KB per 5-minute take), store preferences/profiles/calibration in `localStorage`, and support JSON export/import in the same format that future Google Drive sync (M8) will use.
- **Rationale:** Avoids `localStorage`'s ~5 MB cap while preserving full raw hit data for re-quantization and future dynamics analysis (M7).

### ADR-008: Isolated Lightweight Canvas/SVG Charts (`src/ui/charts/`)

- **Decision:** Use a dedicated HTML5 `<canvas>` (`requestAnimationFrame`) for the 60 fps live scrolling hit strip and purpose-built React SVG components for timing histograms and bar-by-bar drift timelines, isolated behind pure data props (`HistogramData`, `DriftPoint[]`).
- **Rationale:** General-purpose charting libraries struggle with 60 fps scrolling lanes and drum-specific overlays (`0 ms` center, mean marker, `±1σ` band). Keeping chart interfaces pure allows swapping in Recharts/uPlot later if needed for multi-session zoom views.

### ADR-009: Vite CSS Modules & Semantic Theme Tokens (`data-theme`)

- **Decision:** Use Vite's built-in CSS Modules (`*.module.css` co-located beside each component in `src/ui/`) backed by semantic CSS custom properties in `src/styles/tokens.css` under `:root, [data-theme='dark']`. Remove `tailwindcss` and `@tailwindcss/vite` so there is a single styling system.
- **Rationale:** Clean separation of layout/presentation from TSX, semantic class names instead of long utility strings, zero extra styling build plugin, and straightforward theme switching (`dark`, `light`, `high-contrast`) via a `data-theme` attribute on `<html>` without rewriting component markup.

### ADR-010: Snap-Boundary Wrap-Around Detection Heuristic

- **Decision:** Detect possible quantization wrap-around non-destructively (warning flags only — never silently mutating raw hits or grid slots) using two complementary pure checks in `src/core/timing/diagnostics.ts`:
  1. **Consecutive phase-flip:** adjacent hits within `2.0` beats that switch sign across `0` with linear jump `|Δ%| ≥ 65%` of a subdivision, at least one hit near the outer edge (`≥ 35%`), and the paired hit `≥ 22%`. `− → +` classifies as `rushing-wrap`; `+ → −` classifies as `dragging-wrap`.
  2. **Per-bar bimodal edge clustering:** bars with `≥ 4` hits containing both an early edge hit (`≤ −38%`) and a late edge hit (`≥ +38%`), catching wrap-around even when a steady limb (e.g., hi-hat) lands near `0` between wrapped fill hits.
- **Rationale:** Rushing past `−snapBoundary` (e.g. `−75 ms` at 100 BPM semiquavers) mathematically wraps onto the previous slot as `+60..+75 ms` late errors. Flagging these bars in `DriftTimelineSvg`, the Post-Take warning banner, and `OutlierInspector` (with dashed wrap connectors in the bar-zoom scatter) lets drummers immediately diagnose wrapped fills without risking false re-quantization on normal takes.

### ADR-011: Played-Rhythm Drum Notation (`VexFlow v5 + Leland SMuFL` & Pure Bitmask Speller)

- **Decision:** Implement M10 strictly as **played-rhythm transcription** (no pre-authored exercise library, MusicXML/GP import, or Phase 1 MusicXML export) using a 100% pure TypeScript `src/core/notation/` layer (exhaustive `12`-tick/beat bitmask rhythm speller + beat/bar `[unknown]` fallbacks) and a lazy-loaded `src/ui/notation/` per-bar `<DrumBarSvg>` adapter built on **VexFlow v5 (`vexflow/core`, MIT)** + MuseScore's **Leland SMuFL font (`.woff2`, SIL OFL 1.1)**. Show **timing-zone notehead colors (`early`/`on-time`/`late`) by default** with a monochrome toggle. Ship **M10a (Post-Take)** first and reuse `<DrumBarSvg>` for **M10b (Live-ish rolling bars)**; keep MusicXML 4.0 export as optional M10c.
- **Rationale:** Reusing VexFlow v5 (`~194 KB` gzip lazy `vexflow-core` chunk) + Leland (`36 KB` `leland.woff2`, SIL OFL 1.1) avoids GPLv3/WASM bloat (MuseScore WASM, Verovio) and unnecessary orchestral/chart engines (OSMD, alphaTab) while giving direct SVG DOM control for `data-theme` tokens, default timing-zone note coloring (on-time noteheads render in black ink on white paper so color flags only early/late notes), and a 60 fps beat cursor. See [docs/NOTATION.md](NOTATION.md) for full spec, PAS mapping, and fallback rules.
