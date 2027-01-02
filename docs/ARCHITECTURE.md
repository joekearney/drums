# Architecture & Module Boundaries

The codebase is organized into strictly layered, independently testable modules. One-way dependencies are enforced by ESLint (`eslint.config.js`).

## Dependency Graph

```mermaid
flowchart TD
    UI["src/ui (React + CSS Modules + Canvas/SVG Charts)"]
    Tokens["src/styles/tokens.css (Semantic data-theme CSS Tokens)"]
    App["src/app (Session Controller & State Hooks)"]
    Platform["src/platform (PlatformServices & Web Composition Root)"]
    MIDI["src/core/midi (Web MIDI Adapter & Parser)"]
    Audio["src/core/audio (Web Audio Simulation Drum Synth)"]
    Kit["src/core/kit (Profiles, V51 Preset, MIDI Learn)"]
    Clock["src/core/clock (ClockSource: WebAudio / MidiOut / MidiIn)"]
    Timing["src/core/timing (Pure Quantizer, Auto-Subdiv, Histograms & Stats)"]
    Notation["src/core/notation (Pure PAS Mapper, Bitmask Speller, Fallbacks)"]
    Storage["src/core/storage (StorageRepository: IndexedDB + LocalStorage + JSON)"]

    UI --> App
    UI --> Notation
    App --> Platform
    App --> MIDI
    App --> Audio
    App --> Kit
    App --> Clock
    App --> Timing
    App --> Storage
    Platform --> MIDI
    Platform --> Audio
    Platform --> Clock
    Platform --> Storage
    Kit -.->|types only| MIDI
    Audio -.->|types only| Kit
    Clock -.->|MIDI I/O| MIDI
    Timing -.->|pure TS, zero browser APIs| Kit
    Notation -.->|pure TS, types only from clock| Timing
```

## Enforced ESLint Boundaries

| Layer                  | May Import                                                                                       | Forbidden                                                                                                                                                                                                                                      |
| :--------------------- | :----------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/timing/**`   | Pure TS utilities, `src/core/kit` types                                                          | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `src/platform/**`, `core/midi/**`, `core/clock/**`, `core/storage/**`, browser globals (`window`, `document`, `navigator`, `AudioContext`, `indexedDB`, `localStorage`)                       |
| `src/core/notation/**` | Pure TS utilities, `src/core/kit`, `src/core/timing`, `TimeSignature` type from `src/core/clock` | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `src/platform/**`, `core/midi/**`, `core/storage/**`, runtime `core/clock/**`, browser globals (`window`, `document`, `navigator`, `AudioContext`, `indexedDB`, `localStorage`)               |
| `src/core/kit/**`      | Pure TS utilities, `src/core/midi` types                                                         | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `src/platform/**`, `core/clock/**`, `core/timing/**`, `core/storage/**`                                                                                                                       |
| `src/core/midi/**`     | Browser Web MIDI types (isolated in `webMidiTransport.ts`)                                       | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `src/platform/**`                                                                                                                                                                             |
| `src/core/clock/**`    | `core/midi` interfaces, Web Audio API (isolated in `webAudioClock.ts`)                           | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `src/platform/**`                                                                                                                                                                             |
| `src/core/storage/**`  | Pure schemas, IndexedDB/`localStorage` (isolated in adapter files)                               | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `src/platform/**`                                                                                                                                                                             |
| `src/platform/**`      | All `src/core/*` modules (including concrete browser adapters), React context                    | `src/ui/**`, `src/app/**`                                                                                                                                                                                                                      |
| `src/app/**`           | `src/platform` (`usePlatform`), `src/core/*` interfaces/pure helpers, React hooks                | Direct concrete browser adapters (`WebMidiTransport`, `WebAudioClock`, `WebAudioBackingTrackClock`, `WebAudioDrumSynth`, `IndexedDbSessionStore`, `LocalStorageSettingsStore`, `defaultSettingsStore`, `load*Preferences`, `save*Preferences`) |
| `src/ui/**`            | `src/app/` hooks, public types/constants from `src/core/*/index.ts`                              | `src/platform/**`, concrete I/O adapters (`webMidiTransport`, `indexedDb*`, `webAudioClock`, `webAudioBackingTrackClock*`, `midiClock*`, `core/audio/drumSynth*`)                                                                              |

## Module Contracts

### `src/platform` Runtime Composition Root

- `PlatformServices` (`src/platform/types.ts`): runtime-agnostic seam supplying `capabilities` (`kind: 'web' | 'desktop'`, `supportsAudioOutputSelection`, `supportsWakeLock`, `multiChannelAudio`, `supportsBackingTrack`, `supportsLocalStemCache`, `supportsPlexCatalog`), fresh-instance factories (`createMidiTransport`, `createAudioClock`, `createBackingTrackClock?`, `createDrumSynth`, `createTakeStorage`), `audioOutputs` (`AudioOutputProvider`), `trackLibrary` (`TrackLibraryService`), `plexCatalog` (`PlexCatalogService`), `settings` (`SettingsStore`), and `wakeLock` (`WakeLockAdapter`).
- `TrackLibraryService` (`src/platform/types.ts`): Phase A/B library seam (`listTracks`, `getTrack`, `pickAndImportLocalFile`, `importLocalFilePath?`, `getBeatMap`, `saveBeatMap`, `resolveBeatMap`, `startStemSeparation`, `subscribeJobs`, `exportV51Wav`, `getLocalStemPaths`, `readPeaks`, `clearCachedSource?`, `revealSourceInFinder?`). Implemented by `TauriLocalTrackLibrary` (`src/platform/tauriTrackLibrary.ts`, backed by `src-tauri/src/track_library.rs` subprocess runner over `~/Library/Application Support/Drums/tracks/<trackId>/` with `source_ref.json` kept separate from `manifest.json`, optional `plexSource` provenance on manifests, and `managedByApp: true` gating on `clearCachedSource`) and `WebLocalTrackLibrary` (`src/platform/webTrackLibrary.ts`, non-extracting browser fallback). Phase B2 can swap in `DrumsHubTrackLibrary` without touching `src/app/` or `src/ui/`.
- `PlexCatalogService` (`src/platform/types.ts`): Phase B1 desktop-only read-only Plex auth, discovery, search, Artist → Album → Track browse, thumbnail proxy, album Plex Web link (`openAlbumInWeb?`), and raw streaming import seam (`getConnectionState`, `startPinAuth`, `pollPinAuth`, `connectManual`, `disconnect`, `listServers`, `selectServer`, `setCustomServerUrl`, `setAllowRelay`, `listMusicLibraries`, `selectLibrary`, `search`, `listArtists`, `listArtistAlbums`, `listAlbumTracks`, `importTrack`, `getThumbDataUrl?`, `openAlbumInWeb?`). Implemented by `TauriPlexCatalog` (`src/platform/tauriPlexCatalog.ts`, code-split inside `tauriPlatform.ts`, backed by `src-tauri/src/plex.rs` using `reqwest` `native-tls`, atomic `chmod 0600` `FileSecretStore` at `plex_secrets.json` behind the `SecretStore` trait, and non-secret `plex_config.json`) and `WebPlexCatalog` (`src/platform/webPlexCatalog.ts`, `supported: false` stub).
- `createWebPlatform()` (`src/platform/webPlatform.ts`): web composition root wiring `WebMidiTransport`, `WebAudioClock`, `WebAudioBackingTrackClock`, `WebAudioDrumSynth`, `navigator.mediaDevices`, `IndexedDbSessionStore` (falling back to `InMemorySessionStore` when `indexedDB` is absent), `WebLocalTrackLibrary`, `WebPlexCatalog`, `LocalStorageSettingsStore`, and `navigator.wakeLock`.
- `createTauriPlatform()` (`src/platform/tauriPlatform.ts` + `src/platform/tauriIpc.ts`): dynamically imported desktop composition root selected in `src/main.tsx` only when `isTauriRuntime()` is true (code-split out of the static web bundle). Wires `ClockBridge` (RTT-minimized `mach_absolute_time` epoch alignment), `TauriCoreMidiTransport`, `TauriCoreAudioClock` (with optional `setClickChannelAssignment`, `playTestTone`, and `AudioBusRouter` fallback state), `TauriBackingTrackClock`, `TauriAudioOutputProvider`, `TauriLocalTrackLibrary`, `TauriPlexCatalog`, and `IOPMAssertion` wake lock over Tauri v2 in-process IPC (`invoke()` + `Channel<T>` + `listen()`) backed by `crates/drums-engine/` and `src-tauri/`.
- `PlatformProvider` / `usePlatform()` (`PlatformProvider.tsx`, `platformContext.ts`): React context injecting `PlatformServices` from `src/main.tsx` (with a lazy web fallback if a hook/component mounts standalone).

### `src/app` Routing & Session Coordination

- `appRoute.ts` / `useAppRoute.ts`: zero-dependency path-based router supporting `/` (live practice), `/simulate/:takeId` (armed live simulation — **never auto-starts**; pre-loads BPM & time signature and waits for Spacebar or Start/Replay click; works for `demo-semiquaver-100-bpm` even if deleted from history), `/tracks` (Phase A local Track Library + desktop-only Phase B1 Plex tab), `/tracks/:trackId/click` (Click Approval workbench route), `/history` (replaces to newest take or empty state), `/history/:takeId` (Timing tab, optional 1-based `?bar=N` query param), and `/history/:takeId/dynamics` (Dynamics tab). Drawers stay ephemeral (not in the URL). `vite.config.ts` sets `base: '/'` and copies `dist/index.html` → `dist/404.html` on build for static GitHub Pages deep links.
- `usePlexCatalog.ts` / `plexHelpers.ts`: lazy-booting desktop Plex controller (`enabled: tracksOpen`) consuming `usePlatform().plexCatalog` and re-exporting all `Plex*` types for `src/ui/tracks/`. `plexHelpers.ts` provides pure 3-tier pre-download deduplication (`(serverMachineId, ratingKey)` → `guid` → normalized `(title, artist, album)` + `±1.5 s`), `plex-<ratingKey>` download job priority lookup, Plex Web album URL construction (`buildPlexWebAlbumUrl`), and audio/connection label formatters.
- `useTrackLibrary.ts` / `trackLibraryHelpers.ts`: local track library controller preserving Prepared tab `viewMode` (`cards` | `list`) and `filterQuery` across route navigation. `trackLibraryHelpers.ts` provides pure duration/BPM/stem formatters and multi-token full-field filtering across title, artist, album, ID, status, tempo/mode, duration, flags, stems, source/codec, and timestamps for `TrackLibraryView` (Cards subgrid and List/table views).

### `src/core/midi` (Implemented in M1, extended in M2 & Live Simulation)

- `MidiTransport`: hardware-agnostic transport interface implemented by `WebMidiTransport`, `MockMidiTransport`, `TakeReplayMidiTransport`, and `CompositeMidiTransport`.
  - `connect(options?: { sysex?: boolean }) / disconnect()` _(opt-in `sysex`, default `false`; `connectGeneration` guard ignores stale async `requestMIDIAccess()` resolutions after `disconnect()`, preventing React StrictMode duplicate listeners)_
  - `isSysexEnabled(): boolean`
  - `getState() / getError()`
  - `getInputs() / getOutputs()`
  - `setEnabledInputIds(ids: ReadonlySet<string> | null)` (`null` = all inputs)
  - `send(outputId: string, bytes: readonly number[] | Uint8Array, timestampMs?: number)`
  - `subscribeEvents(cb) / subscribeState(cb)`
- `MidiMessageParser`: stateful per-`(portId, channel)` parser that converts `RawMidiFrame` into normalized `MidiEvent`:
  - `note-hit`: includes `velocity7`, `velocity14` (pairing preceding `CC#88` LSB if within 15 ms), and latest `hiHatCc4`.
  - `note-off` (resets any pending `CC#88` prefix on that `(portId, channel)`), `cc`, `poly-aftertouch`, `clock-tick` (`0xF8`), `transport` (`0xFA`/`0xFB`/`0xFC`), `sysex` (`0xF0..0xF7`), `other`.
  - Silently drops Active Sensing (`0xFE`) and never emits `poly-aftertouch` or `vel === 0` Note-On as `note-hit`.
- `TakeReplayMidiTransport`: standalone fake MIDI input source implementing `MidiTransport` with zero dependencies outside `src/core/midi`. Replays a `MidiReplaySequence` through `MidiMessageParser` (`CC#4` deduped, `CC#88` 14-bit velocity prefix, `Note-On` ch 10) in either clock-anchored mode (exact beat-aligned `timestampMs`, leading empty-bar trimming, count-in wait, tail completion) or standalone wall-clock mode. Supports `portVisibility: 'always' | 'while-playing'`, `setEnabledInputIds`, and replay status subscriptions.
- `CompositeMidiTransport`: multiplexes a primary `MidiTransport` (e.g. `WebMidiTransport`) with secondary transports (e.g. `TakeReplayMidiTransport`), aggregating ports/events, reporting `'connected'` while any child is connected, and routing `send()` to the owning child.

### `src/core/audio` (Live Simulation Synth)

- `drumSynth.ts`: zero-sample Web Audio drum synthesizer (`WebAudioDrumSynth`) driven by simulated MIDI `note-hit` events in `useTakeSimulation`, with pure voice resolution (`resolveDrumSynthVoice` mapping kit articulations and GM/V51 notes + `CC#4` hi-hat openness scaling with open-hat choke on closed/pedal hits) and `velocityToGain()`. Enabled by default during live simulation with a mute toggle in `ClockControlBar` and `DebugDrawer`.

### `src/core/kit` (Implemented in M2)

- Hierarchical resolution: `MidiNote → PadArticulation { id, label, groupId, defaultIncluded, channel? } → InstrumentGroup`.
- Groups: `kick | snare | hihat-stick | hihat-foot | toms | cymbals | other`.
- Built-in presets: `roland-v51-td516` and `general-midi-drums`; `hihat-foot` defaults to `defaultIncluded: false`.
- `MidiLearnController`: captures next `note-hit` (ignoring `poly-aftertouch`, `cc`, `note-off`, `clock-tick`, `sysex`) to bind/remap a MIDI note to an articulation (persisted in `localStorage` via `LocalStorageSettingsStore` in `src/core/storage/`).
- 3-tier hardware kit reader:
  - `HardwareKitReader`: vendor-neutral interface for deriving pad/group assignments from a connected module.
  - `rolandSysex`: shared Roland `RQ1`/`DT1` framing, checksum, 7-bit address math, ASCII decoder, and 2/4-nibble codec (reusable across V51, V71, TD-50X, TD-27).
  - `V51KitReader`: V51-specific implementation (`Model ID 01 06 01`) reading `[Current]` Kit #, `[KitCommon]` name & tempo, and `[KitMidi]` **39** pad note slots (`00 00..01 1B`) + 28 per-pad channels (`01 38..01 53`, total 212 bytes = `00 00 01 54`). Writes incoming `DT1` payloads into the target buffer by address offset to automatically deduplicate duplicate RX frames and reassemble split multi-packet responses. Falls back cleanly to presets + MIDI Learn when SysEx is unavailable or on non-Roland kits.

### `src/core/clock` (M3 & M6 Implemented)

- `ClockSource`:
  - `start() / stop() / setBpm(bpm) / setTimeSignature(ts) / setSubdivision(sub) / setAccentDownbeat(enabled) / setVolume(v) / setMuted(m) / setManualOffsetMs(ms)`
  - `getBeatAtTimestamp(tsMs: number): BeatSnapshot`
  - `getState(): ClockState` (includes `midiOutputId`, `resolvedMidiOutputName`, `externalSyncStatus: MidiClockInStatus`, `detectedBpm`)
  - Optional `setSinkId?(sinkId)`, `setClickChannelAssignment?(deviceId, assignment)`, `setBackingChannelAssignment?(deviceId, assignment)`, `playTestTone?(bus?: AudioTestToneBus)`, `getDiagnostics?(): ClockDiagnostics`, and `dispose?(): void`
  - `ClickChannelAssignment`: `{ mode: 'stereo', left, right } | { mode: 'mono', channel }` (persisted per device ID in `drums.clockPrefs.v1` under optional `clickChannelMappings` and `backingChannelMappings`).
  - `onBeat(cb: BeatListener) / onBpmChange(cb) / onStateChange(cb)`
- `MidiClockInStatus`: `'idle' | 'free-running' | 'locked'`.
- `BeatTimeline` (pure TS): piecewise-linear tempo segment timeline supporting live mid-session BPM changes without phase jumps, negative pre-downbeat hits, `3/4 | 4/4 | 5/4 | 6/8` time signatures, accent classification (`downbeat | secondary | beat | subdivision`), and manual latency offset.
- `BeatMapV1` / `BeatMapTimeline` (`beatMapTypes.ts`, `beatMapTimeline.ts`, pure TS, Phase A I2): variable-tempo, variable-meter timeline with `O(1)` sequential cursor + `O(log M)` binary search, synthetic negative count-in beats, tail extrapolation, `playbackRate` (`0.5×–1.25×`), `globalOffsetMs`, `validateBeatMapV1`, and `BackingTrackClock` / `BackingTrackStemMix` / `BackingTrackLoopRange` contracts (`ClockMode` includes `'backing-track'`). `WebAudioBackingTrackClock` supports optional `mediaUrls` via `HTMLMediaElement` (`preservesPitch = true`) routed through `MediaElementAudioSourceNode`, falling back to `AudioBufferSourceNode` when buffers are passed directly. Desktop (`crates/drums-engine/`) decodes the primary stem first with `symphonia` (`opt-level = 3` in dev) and secondary stems in parallel, then renders the summed stereo backing bus through a single-path vendored MIT `signalsmith-stretch` stretcher (`time_stretch.rs` + `stretch_bridge.cpp`) with `outputSeek` latency alignment to `mach_absolute_time` and click.
- `src/core/timing` variable-tempo support (I2): structural `BeatTimeMap` and `BeatMeterMap` live in `src/core/timing/types.ts` (zero `core/clock` imports) and are accepted optionally by `quantizer.ts`, `subdivisionDetector.ts`, `phaseUnwrap.ts`, `driftAnalysis.ts`, and `stats.ts`.
- `src/core/notation` variable-meter support (I2): optional `getTimeSignatureForBar`, `getBarStartBeat`, and `getBarIndexForBeat` callbacks in `transcriber.ts` and `rollingWindow.ts`.
- `StoredTakeV1.trackRef?: StoredTrackRef` (I2): optional backwards-compatible backing-track provenance validated in `schema.ts` and carried on `TakeSummary`.
- `HardwareSyncAdapter` (optional vendor-neutral hook; `NoopHardwareSyncAdapter` default — V51 MIDI Implementation v2.00 confirms `Sync Mode` is **not** exposed via SysEx).
- Clock implementations:
  - `WebAudioClock` (M3 — **primary/default**): lookahead Web Audio click scheduler (`25 ms` interval / `100 ms` lookahead) routed to V51 USB audio via `setSinkId()` (awaited before `resume()` on startup); V51 stays in `INTERNAL` mode permanently. Defaults to `accentDownbeat: false` (straight metronome sound without bar differentiation; toggleable in Options). Anchors `BeatTimeline` directly on `AudioContext` time (`audioTimeSec * 1000`) and converts incoming MIDI timestamps live via `AudioContext.getOutputTimestamp()` with fallback to `baseLatency + outputLatency` (no calibration wizard; optional manual `ms` tweak in Debug → Audio & Latency). Exposes read-only `getDiagnostics(): ClockDiagnostics`.
  - `MockClock` (M3): deterministic `BeatTimeline`-backed `ClockSource` for unit testing.
  - `MidiClockOut` (M6): lookahead MIDI 1.0 clock master (`20 ms` interval / `80 ms` lookahead / `40 ms` start lead) transmitting `0xFA` (Start) + 24 PPQN `0xF8` (Timing Clock) + `0xFC` (Stop) over a selected `MidiTransport` output (auto-preferring V51/Roland). Anchors `BeatTimeline` on exact scheduled MIDI timestamps and supports phase-preserving mid-session BPM changes.
  - `MidiClockIn` (M6): strictly standard MIDI 1.0 clock follower (`0xFA` Start + 24 PPQN `0xF8` + `0xFC` Stop; ignores `0xFB` Continue). Uses origin-shifted OLS linear regression with step-change detection and proportional phase-error correction over `BeatTimeline` to stay locked on jittered incoming ticks. When free-running `0xF8` arrives without `0xFA`, reports `externalSyncStatus = 'free-running'` and live `detectedBpm` only — never starts `BeatTimeline`, emits beats, or enables quantization.

### `src/core/timing` (Implemented in M4, extended in M5 & M7)

- 100% pure TypeScript (zero DOM/Web API globals, zero `midi`/`clock`/`storage` imports, enforced by ESLint).
- Input: `RawBeatHit` (`timestampMs`, `beatPosition`, `bpmAtHit`, `midiNote`, `velocity7`, `velocity14`, `hiHatCc4`, plus optional `groupId`, `padLabel`, `articulationId`).
- Quantizer (`quantizer.ts`): `quantizeHit` / `quantizeHits` snap to nearest slot on `SubdivisionGrid` (`1 | 2 | 3 | 4 | 6`), emitting signed `errorMs`, `errorPctOfSubdivision`, `subdivisionDurationMs`, snapped `barIndex` (early Beat 1 pickups stay in bar `0`), and `isOutlier`.
- Adaptive phase unwrapping (`phaseUnwrap.ts`): default-on 3-state Viterbi DP (`unwrapQuantizedHits` for batch post-take and `IncrementalPhaseUnwrapper` with exact Viterbi path coalescence + `UNWRAP_MAX_ACTIVE_TAIL = 128` cap for $O(1)$ amortized live DP work per hit, `s ∈ {-1, 0, +1}`) combining proximity-weighted error smoothness, `≤ 32 ms` cross-limb chord cohesion, `> flamMaxGapMs` (`UNWRAP_COLLISION_MIN_MS = 45 ms` default) same-pad non-flam collision avoidance, and `minVelocity = 8` crosstalk bypass (`±90%` hard cap, rest reset `> 2.5` beats). Shifted hits attach `unwrapShift`, `rawGridIndex`, and `rawErrorMs` without modifying raw takes. Invoked by `analyzeTimingHits` when `adaptivePlacement !== false` (`quantizeHits` remains purely nearest-slot).
- Target presets (`targetPresets.ts`): pure `TimingTargetPreset` configs (`beginner | standard | studio`, default `standard`) parameterizing green pocket bands (`onTimeHalfWidthMs`/`Pct`), headline `pocketTargetMs`, outlier limits, live drift `Steady` thresholds, and simplified Beginner cockpit formatting without modifying raw takes.
- Drift-compensated & live drift analysis (`driftAnalysis.ts`): `detectDriftSegments` finds sustained monotonic-ish rushing/dragging bar runs with implied effective BPM; `computeDriftCompensation` subtracts piecewise-linear bar-median phase to compare clock-relative vs. internal pocket stats and histograms (`compensatedHistogramMs` / `compensatedHistogramPct`); `computeLiveDrift` computes a robust Theil-Sen drift rate over half-bar buckets for the cockpit `Drift` tile (`Steady` when `< 5 ms/bar` and `< 0.25 bpm`, else `±bpm` `fast`/`slow`).
- Auto-subdivision (`subdivisionDetector.ts`): `detectSubdivision` compares Straight (`4`/beat) vs. Triplet (`3` or `6`/beat) using RMS error with a mild Straight prior (and `SEXTUPLET_MAX_PCT_RMS` guard so high-jitter straight fills stay on `4`), plus manual override (`1 | 2 | 3 | 4 | 6`).
- Stats & histograms (`stats.ts`):
  - `computeTimingStats` → `TimingStats`: `count`, `meanMs`, `stdDevMs`, `medianMs`, `q1Ms`, `q3Ms`, `iqrMs`, `pctWithin10ms`, `pctWithin20ms`, `outlierCount`, and matching `% of subdivision` metrics.
  - `buildTimingHistogram` → `HistogramData`: odd-count symmetric bins centered at `0` (Early ← `0` → Late) with `underflowCount`, `overflowCount`, `mean`, `stdDev`, `median`, `q1`, and `q3`. `analyzeTimingHits` dynamically expands `histogramPct` up to `±90%` when unwrapped hits exceed `±50%`.
  - `computeDriftByBar` → `DriftPoint[]`: per-bar `{ barIndex, meanMs, stdDevMs, medianMs, q1Ms, q3Ms, meanPct, stdDevPct, medianPct, q1Pct, q3Pct, outlierCount, count }`.
  - `analyzeTimingHits` / `buildTimingAnalysisFromQuantized` → `TimingAnalysis` orchestrating detection, quantization, optional adaptive unwrapping (`adaptivePlacement`, default `true`), stats, `ms`/`%` histograms, and drift (with `buildTimingAnalysisFromQuantized` reusing pre-unwrapped live streams without re-quantizing).
  - Display & window helpers (`stats.ts`): `computeChartRangeMs` (starts at a tempo-relative `±30–50 ms` and expands adaptively with wider hits up to `±160 ms`), `computeMusicalBoundaries` (UK/US `NoteTerminology`, keeping `1/32` concise), `computeNiceAxisTicks` (symmetric round x-axis ticks down to `10 ms` steps), `getSubdivisionLabel`, and `trimHitsToRecentWindow` (hit-driven rolling window that pauses when stopped).
- Post-take diagnostics (`diagnostics.ts`):
  - `computeGroupBreakdowns`: canonical group-order breakdown with stats, aligned `ms`/`%` histograms, and per-pad/articulation `PadBreakdown[]` drill-down.
  - `computeGrooveFillDiagnostics`: compares core groove (`kick`, `snare`, `hihat-stick`) vs. fills/accents (`toms`, `cymbals`), computes inter-group median spread, flags high-drift/likely-fill bars, and emits concise factual insights.
  - `detectWrapAround`: non-destructive snap-boundary wrap-around detector combining consecutive phase-flip checks (skipping `barIndex < 0` warmup hits and single-hit wrap exit edges) and per-bar bimodal edge clustering (see ADR-010 & ADR-012).
- Backwards bar alignment (`barAlignment.ts`):
  - `detectBarAlignment` / `applyBeatOffset`: infers a non-destructive integer `beatOffset` (subtracted from `beatPosition`) using groove onset density, snare backbeats, crash accents, kick placement, and final landing beat. Leaves `errorMs`, `% of subdivision`, histograms, stats, and dynamics completely unchanged while aligning Bar 1 Beat 1. Auto-applied on save only when `accentDownbeat === false && !countInEnabled` and confidence is `high` or `medium`.
- Velocity dynamics (`dynamics.ts`, M7):
  - `effectiveVelocity` / `hasHiResVelocity`: uses continuous 14-bit `CC#88` resolution (`velocity14 / 128`) with 7-bit fallback.
  - `computeDynamicsStats`: `min`, `max`, `mean`, `stdDev`, `median`, `q1`, `q3`, `iqr`, `cvPct`, `pctWithin10Vel`, and `hiResCount`.
  - `detectDynamicLayers`: 1D Otsu-style two-cluster split enforcing minimum separation (`≥ 24`), variance explained (`≥ 0.75`), and valley sparsity (`≤ 0.10`) to distinguish intentional ghost + accent layers without false positives on broad uniform rolls.
  - `computeBeatPositionDynamics`: compares main-beat hits (`gridIndex % subdivision === 0`) vs. off-beat subdivisions.
  - `buildVelocityHistogram` & `analyzeDynamicsHits`: 32-bin (`0..128`, width `4`) velocity histograms with per-bin beat-role & layer tags, canonical group breakdowns, expandable per-pad drill-down, and factual insights.

### `src/core/storage` (Implemented in M5)

- `StorageRepository` interface (`saveTake`, `getTake`, `listTakes`, `getAllTakes`, `updateTakeMeta`, `deleteTake`, `clearAllTakes`) — swappable later with `GoogleDriveStorageRepository` in M8.
- **IndexedDB** (`IndexedDbSessionStore`, DB `'drums-timing-coach'` v1, store `'takes'` keyed by `id` with `'by_createdAt'` index): stores saved takes using a compact, versioned **columnar JSON schema** (`StoredTakeV1`, with optional integer `beatOffset?: number` for non-destructive bar alignment; omitted when `0`).
- **`InMemorySessionStore`**: validation-compatible fallback repository if IndexedDB is blocked or unavailable in a browser session.
- **Schema & JSON Export/Import** (`schema.ts`): `createTakeId`, `encodeRawHitsToColumns`, `decodeColumnsToRawHits`, `summarizeTake`, `generateTakeTitle`, strict `validateStoredTake`, `exportTakeToJson`, `exportTakesBundleToJson`, and `importTakesFromJson` (accepts single take, `TakesExportBundleV1`, or array of takes while rejecting corrupt/incompatible payloads).

```json
{
  "schemaVersion": 1,
  "id": "uuid",
  "createdAt": "2026-12-28T13:30:00.000Z",
  "title": "16th groove @ 120 BPM",
  "kitProfileId": "roland-v51-td516",
  "clockMode": "web-audio",
  "timeSignature": [4, 4],
  "subdivisionOverride": null,
  "t": [1012.4, 1510.9],
  "b": [0.024, 1.021],
  "bpm": [120, 120],
  "n": [36, 38],
  "v7": [92, 108],
  "v14": [11812, 13864],
  "hh": [85, 85]
}
```

- **`localStorage`** (`LocalStorageSettingsStore`): unified preferences store preserving exact keys (`drums.clockPrefs.v1`, `drums.kitPrefs.v1`, `drums.practicePrefs.v1` including `targetPreset` defaulting to `'standard'`, `adaptivePlacement` defaulting to `true`, `timingReference` defaulting to `'clock'`, `minVelocity` defaulting to `8` clamped `0..40`, `flamMaxGapMs` defaulting to `45` clamped `15..80`, and `showLiveNotation` defaulting to `false`, plus `drums.demoTakeSeeded.v1` one-time seed flag) for clock mode/MIDI output/tempo/audio/latency (`clockMode` defaults to `'web-audio'`, `midiOutputId` defaults to `''` for backwards compatibility), kit profile/overrides, and practice display settings.
- **Built-in Demo Take** (`demoTake.ts`): `DEMO_TAKE` (`id: 'demo-semiquaver-100-bpm'`, `createdAt: '2020-01-01T00:00:00.000Z'`, 93 hits at 100 BPM in 4/4 under `roland-v51-td516`) with `ensureDemoTakeSeeded(repo, settingsStore)` seeding it once as the oldest history entry without re-seeding after user deletion.

### `src/ui/charts` (M4, M5 & M7 Implemented)

- `themeColors.ts`: reads semantic `--color-timing-*` and `--color-group-*` CSS tokens cleanly for canvas rendering.
- `HitStripCanvas` (M4): optional (default on) frameless HTML5 `<canvas>` driven by `requestAnimationFrame` while running (pauses scrolling `1 s` after last hit; static frame when stopped) with DPR scaling, `ResizeObserver`, `data-theme` `MutationObserver`, round vertical axis labels, beat-aligned vertical gridlines (bold bar lines only when `accentDownbeat` is enabled), early/late color-matched horizontal musical boundaries, a smoothed local-phase drift trend curve colored by local slope against `driftSteadyMsPerBar`, an optional `adaptiveReference` pocket ribbon following the smoothed observed phase while keeping hits at real clock positions, and hover/tap hit inspection tooltips.
- `TimingHistogramSvg` (M4, extended M5): purpose-built React SVG symmetric histogram (`0` center, green `±10` good band in both `ms` and `%` modes with optional `onTimeCenter` for Adaptive pocket reference mode, `[Q1, Q3]` IQR horizontal interval bar + Median tick, round axis ticks via `computeNiceAxisTicks`, early/late color-matched dashed musical boundaries, underflow/overflow edge pills, plus `compact`/`hideHeader`/`title` options for nested drill-down cards) accepting pure `HistogramData` props.
- `DriftTimelineSvg` (M5): React SVG bar-by-bar drift timeline (median polyline + `[Q1, Q3]` whiskers, `±10` pocket band, likely-fill highlights, wrap-around warning halos/triangles, click-to-zoom bar columns) accepting pure `DriftPoint[]` props.
- `VelocityHistogramSvg` (M7): React SVG `0–127` velocity distribution histogram with `pp..ff` markings supporting `'dynamic-layer'` (bimodal ghost vs. accent colouring, dashed split line, dual IQR whiskers), `'beat-role'` (stacked main-beat vs. off-beat bars), and `'default'` modes accepting pure `VelocityHistogramData` props.

### `src/core/notation` & `src/ui/notation` (M10a & M10b Implemented)

- `src/core/notation/` (100% pure TS, zero browser globals, type-only `TimeSignature` from `core/clock`):
  - `voiceMap.ts`: `DrumVoiceId` PAS 5-line mapping covering `roland-v51-td516` and `general-midi-drums`, ghost (`velocity7 < 35`), accent (`velocity7 > 105`), and hi-hat open/closed (`hiHatCc4`) inference.
  - `speller.ts`: integer 12-tick/beat exhaustive bitmask tables (`STRAIGHT_4_SLOT_TABLE`, `TRIPLET_3_SLOT_TABLE`, `HALF_BEAT_TRIPLET_3_SLOT_TABLE`, `SIX_EIGHT_3_SLOT_TABLE`, `EIGHTH_2_SLOT_TABLE`, `EIGHTH_4_SLOT_TABLE`), `spellQuarterBeat`, `spellSixEightGroup`, and mid-bar-safe `mergeEmptyBeatRests`.
  - `transcriber.ts`: `transcribeSingleBar()`, `createEmptyTranscribedBar()`, and `transcribeTakeToBars()` handling `3/4, 4/4, 5/4, 6/8`, two-voice (`hands`/`feet`) chord merging, configurable crosstalk velocity filtering (`minVelocity`, default `8`), tight same-pad flam collapse (`10–flamMaxGapMs`, default `45 ms`), beat-level `[?]` fallbacks (`3+` collisions / beat scatter), bar-level `unknown-bar` fallbacks (heavy wrap-around / `> 40%` outliers), and default-on `driftTolerant` relative-residual gating for coherently drifted bars/beats (`|medianMs| ≥ 20 ms`).
  - `rollingWindow.ts` (M10b): `computeRollingWindowBounds()` & `buildRollingNotationWindow()` partitioning live `QuantizedHit[]` into a 2–4 bar rolling window with a `150 ms` settling grace window past each barline, caching frozen completed `DrumBar` instances, forwarding `driftTolerant`/`minVelocity`/`flamMaxGapMs`, and supporting count-in negative beats.
- `src/ui/notation/`:
  - `vexflowLoader.ts`: cached dynamic `import('vexflow/core')` + bundled `@vexflow-fonts/leland/leland.woff2?url` loader.
  - `DrumBarSvg`: memoized per-bar SVG renderer on a seamless continuous white paper surface (`--color-notation-*` tokens; `Stave(0, 18, width)`, `BarlineType.NONE` on the right edge, cleared VexFlow inline SVG `width`/`height`; optional uniform `svgWidth` for dense 16th-note bars detected via `isDenseNotationBar`; on-time notes rendered in black ink so color flags only early/late notes). Collapses completely empty bars via `isWholeBarRest()` into a single-voice whole-bar rest (whole rest anchored on `D5`, half/dotted-half on `B4` to avoid double-stacked rests). Exposes `BarMeasureGeometry` (note start/end X + per-beat anchors) and an optional GPU-composited playhead slot.
  - `NotationStrip`: **Transcription** multi-bar view inside `PostTakeAnalysisPanel`, expanded by default (`1–4` bars/row, uniformly widening to `380 px` at `1–3` bars/row when any bar is dense) and synced with `OutlierInspector` bar zoom.
  - `LiveNotationStrip` (M10b): optional toggleable (default off via `showLiveNotation` in `drums.practicePrefs.v1`) rolling 2–4 bar strip in `LivePracticePanel` with memoized frozen bars (cache keyed on `minVelocity`/`flamMaxGapMs`), uniform `350 px` widening when dense, ~50 ms throttled active-bar updates, count-in Beat 1 parking, 60 fps `requestAnimationFrame` `translate3d` beat playhead, `1 s` idle pause after the last hit, live scroll-back (`startBarOverride` / `maxStartBarIndex` / `isFollowingLive` backed by untrimmed `liveNotationHits`), and an inline clickable raw-hit drawer for `unknown-bar` / `unknown-beat` bars.
