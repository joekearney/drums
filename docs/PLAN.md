# Project Plan & Architecture Decision Records

This document is the living source of truth for milestones, progress, and design decisions. Update it at the end of every milestone or whenever a decision changes.

## Milestones (v1: M0–M6)

- [x] **M0 — Repo Foundation, Project-Local Toolchain & Living Docs**
  - Project-local Node.js `v22.14.0` (`scripts/setup-node.sh`, `scripts/dev`).
  - Vite + React 19 + TypeScript (strict) + Tailwind CSS v4 + Vitest + ESLint 9 boundary rules + Prettier.
  - Living repo docs: `AGENTS.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/STYLE_GUIDE.md`, `docs/HARDWARE_V51.md`.
- [x] **M1 — Minimal MIDI Connection & Live Raw Monitor**
  - `src/core/midi/` (`MidiTransport`, `WebMidiTransport`, `MockMidiTransport`, `MidiMessageParser` with `CC#88` 14-bit velocity pairing, `CC#4` hi-hat tracking, `Poly Aftertouch` filtering, `0xFE` drop).
  - Minimal React live MIDI monitor UI + Vitest tests on recorded V51 byte sequences.
- [ ] **M2 — Kit Profiles, V51 Preset & MIDI Learn**
  - `src/core/kit/` (`Note → PadArticulation → InstrumentGroup`, built-in `roland-v51-td516` and `general-midi-drums` presets, `Hi-Hat Foot` excluded by default, interactive `MidiLearnController`, and optional opt-in `RolandV51KitReader` over read-only SysEx `RQ1` reading `[Current]`, `[KitCommon]`, and `[KitMidi]` per v2.00 spec).
  - Small `src/core/midi/parser.ts` fix from V51 v2.00 PDF (p. 3): `note-off` resets any pending `CC#88` hi-res velocity prefix.
  - Collapsible MIDI Inspector & Learn drawer with persisted custom remaps (`localStorage`).
- [ ] **M3 — Pluggable Clock Engine & `MidiClockOut` (Pure MIDI, Zero Calibration)**
  - `src/core/clock/` (`ClockSource` interface + `MidiClockOut` lookahead `0xFA`/`0xF8`/`0xFC` scheduler for V51 `EXTERNAL` sync — zero audio latency, exact Beat-1 phase, zero calibration phase).
  - Note: Official V51 MIDI Implementation v2.00 confirms `Sync Mode` (`INTERNAL`/`EXTERNAL`) and `Click Switch` are **not** exposed over SysEx; toggling `EXTERNAL` sync on the V51 is done on the module (keep a generic `HardwareSyncAdapter` hook only for future hardware that supports it).
- [ ] **M4 — Timing Quantizer & Live Practice View**
  - `src/core/timing/` (pure TS beat-grid quantizer, bar/take-level auto-subdivision `4` vs `3/6` + manual override `1/2/3/4/6`, robust stats & symmetric histograms).
  - Kit-side dark **Live Practice View**: large beat pulse, Spacebar start/stop, optional 1-bar count-in, 60 fps `<canvas>` scrolling early/late hit strip, and **one single aggregated live histogram + summary stats**.
- [ ] **M5 — Post-Take Analysis, Session History & Local Storage**
  - `src/core/storage/` (`StorageRepository`, IndexedDB columnar raw takes `t[]/b[]/bpm[]/n[]/v7[]/v14[]/hh[]`, `localStorage` settings/profiles/calibration, JSON export/import).
  - **Post-Take Analysis View**: per-group histograms with **expandable per-pad/articulation drill-down**, `ms` vs `% of subdivision` toggle, manual subdivision override re-quantizing saved takes, Mean / Std Dev / Median / IQR / `% ±10ms / ±20ms`, bar-by-bar drift timeline, and session history list.
- [ ] **M6 — Additional Clock Backends (`WebAudioClock` & Strict `MidiClockIn`)**
  - `WebAudioClock` (for kits without MIDI Clock In and foundation for M9 backing tracks) using Chrome's built-in `AudioContext.baseLatency + outputLatency` automatically (no calibration wizard; optional manual `ms` tweak in Settings only).
  - `MidiClockIn`: strictly standard MIDI 1.0 (`0xFA` Start + `0xF8` 24 PPQN + `0xFC` Stop); if only free-running `0xF8` arrives without `0xFA`, displays live BPM only without guessing beat phase from audio or the musician.
  - Clock mode switcher (`V51 External Sync` | `Web Audio Click` | `MIDI Clock In`).

## Long-Term Roadmap (Deferred Past v1)

- [ ] **M7 — Dynamics / Velocity Histogram**
  - Use the 14-bit velocities (`CC#88` + Note-On) captured since M1 to assess hit-to-hit volume evenness, with pattern-aware grouping (e.g., accented downbeats vs. quieter off-beats / ghost notes).
- [ ] **M8 — Google Drive Sync**
  - Add `GoogleDriveStorageRepository` (client-side OAuth2 PKCE + Drive AppData/folder JSON sync) reusing the exact take/profile JSON schema from M5 — cross-machine sync with zero stateful backend.
- [ ] **M9 — Backing Tracks, Plex Integration & Drumless Stem Extraction**
  - Stream backing tracks (local files or Plex), align a tempo/beat map to the `AudioContext` clock so timing analysis works against real songs, and explore drumless stem separation (e.g., Demucs via local helper or pre-processed stems).

---

## Architecture Decision Records (ADRs)

### ADR-001: Browser SPA (TypeScript + React + Vite + Vitest) targeting Chromium
- **Decision:** Build a static SPA targeting Chromium browsers (Chrome, Edge, Brave) using Web MIDI and Web Audio.
- **Rationale:** Web MIDI timestamps come directly from CoreMIDI on macOS (sub-ms precision), Web Audio schedules clicks sample-accurately, and `setSinkId()` allows audio routing to V51 USB audio. Zero backend and instant local/web access. Thin I/O adapters mean wrapping in Tauri/Electron later (only if local GPU stem extraction or CORS-free Plex requires it) won't affect core logic or UI.

### ADR-002: Project-Local Node.js Toolchain (`.tools/node/`)
- **Decision:** Install pinned Node.js LTS (`v22.14.0`) inside `.tools/node/` via `scripts/setup-node.sh` and run commands through `./scripts/dev`.
- **Rationale:** Keeps the developer machine clean with zero global Node/npm installs and guarantees reproducible builds across sessions.

### ADR-003: Pure-MIDI-First, Zero-Calibration Pluggable `ClockSource`
- **Decision:** Avoid audio-based sync, musician-learned calibration, and any explicit calibration phase. Define a single `ClockSource` contract with:
  1. `MidiClockOut` (M3) — browser drives V51 in `EXTERNAL` sync mode via lookahead `0xFA`/`0xF8`/`0xFC`, giving exact Beat-1 phase and zero audio buffer latency over pure MIDI.
  2. `WebAudioClock` (M6) — for kits without MIDI Clock In and future M9 backing tracks; uses Chrome's built-in `AudioContext.baseLatency + outputLatency` automatically (no calibration wizard; optional manual `ms` tweak in Settings only).
  3. `MidiClockIn` (M6) — strictly standard MIDI 1.0 (`0xFA` Start + `0xF8` 24 PPQN + `0xFC` Stop); if only free-running `0xF8` arrives without `0xFA`, displays live BPM only without guessing beat phase.
- **Rationale:** Official V51 MIDI Implementation v2.00 confirms: (a) `0xFA`/`0xFC` are never transmitted by the V51, (b) `Sync Mode` has only `INTERNAL`/`EXTERNAL` (no `AUTO`), and (c) `Sync Mode` and `Click Switch` are **not** exposed in the SysEx Parameter Address Map (so automatic SysEx `Sync Mode` toggling is impossible on V51; keep `HardwareSyncAdapter` only as an optional no-op hook for other vendors). Human-hit calibration is unreliable for beginners and corrupts true early/late mean.

### ADR-005: Hierarchical Kit Mapping (`Note → PadArticulation → InstrumentGroup`) + MIDI Learn + Optional `RQ1` Reader
- **Decision:** Support both group-level aggregation (`snare`, `kick`, `hihat-stick`, `hihat-foot`, `toms`, `cymbals`, `other`) and per-pad/articulation drill-down (e.g., Snare Head vs. Snare Rim). Exclude `hihat-foot` by default (toggleable). Ship generalized `KitProfile` presets (`roland-v51-td516` and `general-midi-drums`), collapsible MIDI Inspector, one-time interactive hit-to-remap MIDI Learn for custom pads/kits, and an optional pluggable `HardwareKitReader` (`RolandV51KitReader` using read-only SysEx `RQ1` on Model ID `01 06 01` to load active kit name, 34 pad notes, and 28 channels directly from the V51).

### ADR-006: Focused Live View vs. Deep Post-Take Analysis
- **Decision:** During live play, show **one aggregated histogram/stats readout** plus a large beat pulse and 60 fps scrolling hit strip. Defer per-group histograms, per-pad drill-down, `ms`/`%` unit toggle, and bar-by-bar drift timeline to the Post-Take Analysis view.
- **Rationale:** Keeps the UI legible from several feet behind the drum kit.

### ADR-007: IndexedDB Columnar Takes + `localStorage` Settings + JSON Export/Import
- **Decision:** Store raw takes in IndexedDB using compact versioned columnar JSON arrays (`schemaVersion`, `t[]`, `b[]`, `bpm[]`, `n[]`, `v7[]`, `v14[]`, `hh[]` — ~35 KB per 5-minute take), store preferences/profiles/calibration in `localStorage`, and support JSON export/import in the same format that future Google Drive sync (M8) will use.
- **Rationale:** Avoids `localStorage`'s ~5 MB cap while preserving full raw hit data for re-quantization and future dynamics analysis (M7).

### ADR-008: Isolated Lightweight Canvas/SVG Charts (`src/ui/charts/`)
- **Decision:** Use a dedicated HTML5 `<canvas>` (`requestAnimationFrame`) for the 60 fps live scrolling hit strip and purpose-built React SVG components for timing histograms and bar-by-bar drift timelines, isolated behind pure data props (`HistogramData`, `DriftPoint[]`).
- **Rationale:** General-purpose charting libraries struggle with 60 fps scrolling lanes and drum-specific overlays (`0 ms` center, mean marker, `±1σ` band). Keeping chart interfaces pure allows swapping in Recharts/uPlot later if needed for multi-session zoom views.
