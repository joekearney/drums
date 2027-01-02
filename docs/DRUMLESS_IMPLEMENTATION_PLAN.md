# Local-First Drumless Extraction & Variable-Tempo Implementation Plan

> **Status:** Handoff-Ready Plan (Phase A — **Local macOS Only**, no Gen10 `DrumsHub`, no Plex yet).
> **Design Reference:** See [docs/DRUMLESS_AND_BEATMAP.md](DRUMLESS_AND_BEATMAP.md) for full empirical benchmark tables, HF artefact root-cause diagnosis, Drift-Guard math, and Phase B (`DrumsHub`/Plex) architecture.
> **Baseline:** Repository `HEAD 3ad07a2` — Desktop M1 (`Tauri v2` + `crates/drums-engine/` parity) and Desktop M2 (CoreAudio output device + channel routing for `AudioBusId::Click`) are **already implemented**.
> **Next Phases (Deferred):** Phase B adds optional Gen10 `DrumsHub` sync (reusing the exact on-disk bundle format below), Plex discovery/streaming, and optional `axum` LAN tablet remote.

---

## 1. Goal, Scope & Delta vs. Remote-Hub Architecture

This plan takes you from **local audio files on your Mac** (`.flac`, `.m4a`, `.wav`, `.mp3`, etc., e.g. `/Users/joe/Music/drumless/source/`) to:

1. **Fast, artifact-free local GPU drumless extraction** (`BS-Roformer-SW` native `fp16` on Apple M4 Pro MPS after mandatory `soxr_hq` 44.1 kHz resampling).
2. **Reliable variable-tempo beat tracking** (`Beat This! final0` MPS on `full_mix` + pure `Drift-Guard` CPU solver + `<16 ms` cached-logit anchor re-solves).
3. **Click Configuration & "30-Second Verify" Approval UX** (`/tracks/:trackId/click`) with **constant-pitch unaccented clicks by default (`accentDownbeat: false`)**.
4. **Synchronized multi-bus playback on macOS** (`crates/drums-engine/` CoreAudio on shared `mach_absolute_time`: backing track → `Playback 1–2`, variable click → `Playback 3–4` / mono `Ch 3`) plus a matching **Web Audio fallback** for browser dev / offline `.drumsbundle` import.

### How This Differs from the Full Gen10 / Plex Architecture

| Concern                 | Phase A (This Plan — Local Mac Only)                            | Phase B (Deferred — Gen10 + Plex)                         |
| :---------------------- | :-------------------------------------------------------------- | :-------------------------------------------------------- |
| **Source audio**        | Local Finder file picker / drag-and-drop                        | Plex library search & HTTP stream                         |
| **Compute worker**      | Local `tools/drums-extract/` (`uv` Python CLI) spawned by Tauri | Same CLI running on any machine, pushing over HTTP        |
| **Storage location**    | `~/Library/Application Support/Drums/tracks/<trackId>/`         | Exact same bundle layout mirrored on HP MicroServer Gen10 |
| **Take / profile sync** | Existing local IndexedDB + `localStorage` (+ JSON export)       | Gen10 SQLite `/api/v1/sync/*` (M8-aligned)                |
| **Abstraction seam**    | `TrackLibraryService` (`src/platform/types.ts`)                 | Swap/add `DrumsHubTrackLibrary` behind the same seam      |

Designing the **local directory layout** and **`TrackLibraryService` interface** identically to Phase B means adding Gen10 and Plex later requires **zero rewrites** to `src/core/`, `src/app/`, `src/ui/`, or `crates/drums-engine/`.

---

## 2. Landed Repository Baseline (`HEAD 3ad07a2`)

Do **not** re-scaffold these — extend them directly:

- `crates/drums-engine/src/`:
  - `router.rs` — already defines `AudioBusId::{Click, BackingTrack, Cue, Stems}` (L9–14), `ChannelAssignment::{Stereo, Mono}`, `AudioOutputDevice`, `BusRouteResolution`, and `AudioBusRouter`.
  - `timeline.rs` — already has allocation-free `BeatTimeline`, `TimeSignature`, `BeatAccent`, `classify_beat_accent`.
  - `click_synth.rs`, `engine.rs`, `spsc.rs`, `timebase.rs`, `midi_framing.rs`, `macos/` — working CoreMIDI + CoreAudio on `mach_absolute_time`.
- `src-tauri/src/lib.rs` — already exposes `engine_ping`, `midi_*`, `audio_*`, `clock_*`, and `wake_lock_*` Tauri commands.
- `src/platform/types.ts` — already defines `PlatformCapabilities.multiChannelAudio` (L12) and `PlatformServices`.
- `src/platform/tauriPlatform.ts` — already implements `ClockBridge` calibrating `mach_absolute_time` ↔ `performance.now()`.

---

## 3. Locked Technical Decisions (Verified Empirically on M4 Pro)

### 3.1 Stem Extraction Decisions

- **Mandatory pre-resampling:** Decode via `soundfile` with **`ffmpeg` fallback** (handles AAC `.m4a` files like `Four.m4a`, where `soundfile`/`librosa` throw `LibsndfileError`). Always pre-resample to **44.1 kHz stereo float32 using `soxr_hq`**. Never pass 96 kHz / 48 kHz sources directly into `julius` (`-20 dB` loss >12 kHz) or `mlx_audio_io` (`-30 dB` loss >12 kHz).
- **Default quality separator:** **`BS-Roformer-SW.ckpt`** via `audio-separator` on PyTorch MPS with:
  - **`use_native_fp16=True`** (keeps `RotaryEmbedding` frequencies in `fp32`; **`85.0 s`** per 5-min song, `0.283×` RTF, **`-96.1 dBFS` >12 kHz diff vs `fp32`**, identical leakage/flatness/shimmer metrics; fallback `use_autocast=True` = `87.7 s` with `700 MB` lower RSS).
  - **`overlap=2` mandatory** — **never** use `overlap=1` (`72.3 s` introduces vertical chunk-seam discontinuities, `max_abs = 0.326`, `+0.23 dB` worse cymbal leak).
  - **Direct sum of the 5 non-drum stems** (`bass + other + vocals + guitar + piano`), NOT `mix - drums` (beats `mix - drums` by **`+4.23 dB` on cymbals** and `+0.93 dB` on kick).
  - Note: `batch_size` is ignored for RoFormer in `audio-separator`, and 6-stem WAV disk round-trip overhead is negligible (`0.88 s` / 5-min = `0.82%`).
- **Optional rapid preview mode:** `soxr_hq` 44.1 kHz → **`demucs-mlx` `htdemucs` `attention_precision="fp32"`** (`6.1 s` / 5-min, `50×` RT) or **`htdemucs_mps_fp32`** (`10.7 s` / 5-min, `123.3 dB` CPU parity).
- **Clip-safe uniform scaling:** Store internal working stems as float32 before archiving to **FLAC 24-bit L8** (`~75 MB` / 5-min pair). Hot tracks exceeding `1.0` peak after resampling (e.g. `Queen Bee`: `mix_pk = 1.2907`, `α = 1.3282`) are uniformly scaled by one shared `uniformGainScale` recorded in `manifest.json` so relative stem balance is never broken.
- **No `SCNet` in `audio-separator==0.49.2`:** `BS-Roformer-SW.ckpt` is the only multi-stem RoFormer exposed in `list_supported_model_files()`.

### 3.2 Beat & Downbeat Tracking Decisions

- **Neural tracker:** **`Beat This! final0`** (CP-JKU, ISMIR 2024) on PyTorch MPS running on **`full_mix`** (decoded via `ffmpeg` fallback + `soxr_hq` → 22.05 kHz mono). Takes **`0.33–1.36 s` per song** (`507×` RT across 53 min) — so Stage 2 runs **immediately without waiting for Stage 1 stems**. (Optional post-stem upgrade: `0.65 * full_mix + 0.35 * drums` logit fusion cut `Four` `maxJ` from `1.9%` to `0.8%`.)
- **Cached raw logits:** Save `beat_logits.f16` + `downbeat_logits.f16` (`50 fps`, IEEE-754 float16): **`29.3 KB` beat / `58.6 KB` both** for a 5-min song (`35.9–123.2 KB` across 10 tracks). Enables **`5.5–15.6 ms` anchor re-solves** with zero GPU re-run.
- **Pure `Drift-Guard` CPU solver (84–276 ms full song):**
  1. Active region: first/last frame `p > 0.15`, padded `±1.5 s`.
  2. Global period + octave guard: FFT autocorrelation of `gaussian1d(p, σ=0.6)` over `55–220 BPM`, comb score `0.45*ac(T)+0.25*ac(2T)+0.15*ac(3T)+0.15*ac(4T)-0.35*max(0, ac(0.5T)-0.25*ac(T))` × log-normal prior around `120 BPM` (`σ=0.65 oct`). Supports `bpmHint` (`±14%` Gaussian) and `octaveMode ∈ {auto, half, double}`.
  3. Local tempo curve: 10 s win / 1 s hop autocorr over 29 log-spaced bins (`±14%`), confidence-weighted, Viterbi-smoothed (`step_pen = 60*(ΔlogT)²`, global pull `-0.35*(logT)²`). Emit **`phase_mismatch`** flag when window `max(p) > 0.70` yet placed-beat `med(p) < 0.25` (catches `2ManyKicks` ~215–225 s modulation: `130.0 → 83.3/163.6 BPM`).
  4. Inertial DP in continuous logit space: `emit = 0.65*clip((logit+4)/12, 0, 1) + 0.35*p`; `obs = (0.12 + 0.88*C_loc)*emit*10`; predecessor window `Δ ∈ [0.78*T_loc, 1.22*T_loc]`; stiffness `λ(t) = stiffness * (1 + 2.5*(1 - C_loc)) * (ln(Δ/T_loc))²` (default `stiffness = 140`).
  5. Sub-frame parabolic refinement on 3-point `beat_logits` around chosen peaks (`p ≥ 0.30`).
  6. Confidence-weighted RTS Kalman smoother: state `[t_i, ibi_i]`, `obs_sigma = 14 ms`, `R_i = obs_sigma² / clip(p_i, 0.04, 1)²`, `q_t = 2 ms`, `q_ibi = 4.5 ms`; hard pins `R = 1e-10`.
  7. Auto-classifier: IRLS linear fit on high-conf beats (`p ≥ 0.70`). If `hc_res_med ≤ 8.5 ms` AND `hc_res_p95 ≤ 24 ms` AND `|drift| ≤ 0.15 BPM/min` → **`constant-grid`** (snap to integer BPM if within `0.08 BPM` & residual delta `≤ 3 ms`).
  8. Meter & downbeat phase: score `M ∈ {2,3,4,5,6,7,12}` (tie-break `+0.03` for `4/4`) + Viterbi local downbeat option for live turnaround drift (`Queen Bee` global margin `0.06`).
  9. Flagged-region detector: `intro_silence`, `trailing_silence`, `octave_ambiguity` (`ac_half/dbl > 0.72`), `low_confidence` (`p < 0.50 / < 0.25`), `tempo_jump` (`>±4% / >±8%`), `downbeat_uncertainty`, `phase_mismatch`, `tempo_change`.
- **4 Mandatory Audit Fixes (Do Not Port Blindly):**
  1. Do **not** truncate `downbeat_info["ambiguous_bars"]` to `[:20]` before flagging.
  2. In `resolve_with_anchors()`, estimate `est_beats` from the **local tempo curve**, not global `median_bpm`.
  3. In `resolve_with_anchors()`, guard against overwriting `t_seg[-1] = b_s` when `dp_inertial_beats()` falls back to an earlier reachable frame.
  4. After anchor re-solving, recompute `downbeat_indices`, `flags`, `grid_info`, and `local_bpm_curve_1hz`.

### 3.3 Click Defaults

- **Default click is unaccented (constant-pitch 1000 Hz on every beat, `accentDownbeat: false`)**, matching existing `WebAudioClock`.
- `isDownbeat` / `barIndex` remain in `BeatMapV1` metadata so Beat 1 accent is strictly an **opt-in playback-time toggle** (zero re-encoding).
- De-emphasize/hide `downbeat_uncertainty` chips while `accentDownbeat === false` (unless bar-aligned notation or A–B bar loops are active).
- On-demand Roland V51 SD-card WAV export (`44.1 kHz` 16-bit PCM mono/dual-mono) also defaults to constant-pitch clicks unless accented Beat 1 is checked.

---

## 4. Local Architecture & On-Disk Bundle Layout

```mermaid
flowchart TB
    subgraph Mac["macOS Desktop App (Tauri v2 — Phase A Local-Only)"]
        UI["Shared React UI (/tracks, /tracks/:id/click, Live Practice)"]
        App["src/app/ (useClock, usePracticeSession, useTrackLibrary)"]
        Core["src/core/ (BeatMapV1, BeatMapTimeline, timing, notation, storage)"]
        Platform["src/platform/ (tauriPlatform.ts + TrackLibraryService)"]
        Rust["crates/drums-engine/ + src-tauri/ (CoreAudio + CoreMIDI on mach_absolute_time)"]
        Worker["tools/drums-extract/ (uv Python: soxr_hq, BS-Roformer-SW native_fp16, Beat This!, Drift-Guard)"]
        Disk["~/Library/Application Support/Drums/tracks/<trackId>/"]
    end

    UI --> App
    App --> Core
    App --> Platform
    Platform -->|"Tauri invoke() + Channel<T>"| Rust
    Rust -->|"symphonia FLAC ring buffers (Playback 1-2 backing, 3-4 click)"| Disk
    Rust -.->|"spawn subprocess + JSONL progress"| Worker
    Worker -->|"write manifest, beatmaps, f16 logits, FLAC stems, peaks.bin"| Disk
```

### Content-Addressed Local Directory Tree

```text
~/Library/Application Support/Drums/
  tracks/<trackId>/
    manifest.json                      # HubTrackManifest (reusable verbatim by Phase B Gen10)
    beatmaps/
      rev-0001.draft.v1.json           # Immutable initial Drift-Guard output
      rev-0002.approved.v1.json        # User-approved / edited BeatMapV1
      latest.json                      # Atomic pointer (or copied JSON on platforms without symlinks)
    logits/<sourceHash>/
      beat_logits.f16                  # 50 fps float16 (~29.3 KB / 5-min)
      downbeat_logits.f16              # 50 fps float16 (~29.3 KB / 5-min)
      logits_meta.json                 # { fps, frameCount, durationSec, model, resampler }
    stems/<contentHash>/
      no_drums.flac                    # 44.1 kHz 24-bit FLAC L8 (direct 5-stem sum)
      drums.flac                       # Optional isolated drums (audition + fusion)
      bass.flac                        # Optional bass stem
      peaks.bin                        # Int8 min/max waveform peaks @ 100 Hz (~60 KB)
    source_ref.json                    # Local path + sha256 + mtime (never copies large FLAC unnecessarily)
    exports/v51_sd/                    # Optional 16-bit PCM WAV pair export
```

_(Keep `source_ref.json` separate from `manifest.json` so Phase B can upload the exact `manifest.json` + `beatmaps/` + `logits/` + `stems/` tree to Gen10 without leaking local macOS paths.)_

---

## 5. Key Interface Contracts & ESLint Guardrails

> **ESLint Rule (`eslint.config.js` L55–98):** `src/core/timing/**` forbids **all** imports (including type-only) from `src/core/clock/**`. Put structural `BeatTimeMap` and `BeatMeterMap` interfaces inside `src/core/timing/types.ts`. Also ban `**/core/clock/webAudioBackingTrackClock*` and `WebAudioBackingTrackClock` inside `src/app/**` and `src/ui/**`.

### `BeatMapV1` (`src/core/clock/beatMapTypes.ts`)

- `schemaVersion: 1`, `id`, `trackId`, `revision`, `baseRevision?`, `status: 'draft' | 'approved'`
- `durationSec`, `globalOffsetMs`
- `extractionConfig`: `{ tracker: 'beat-this-final0', solver: 'drift-guard-v1', inputSource: 'full_mix' | 'fusion_65_35' | 'drums', resampler: 'soxr_hq', stemSeparator?: 'bs-roformer-sw' | 'demucs-mlx-htdemucs' | 'htdemucs-mps', stemMethod?: 'direct_sum', uniformGainScale?: number, logitsRef?: string }`
- `solverKnobs`: `{ modeOverride: 'auto' | 'constant-grid' | 'adaptive-tempo', bpmHint: number | null, octaveMode: 'auto' | 'half' | 'double', meterOverride: 'auto' | 2 | 3 | 4 | 5 | 6 | 7 | 12, downbeatPhaseOffset: number, stiffness: number, defaultClickStyle: { accentDownbeat: false, countInBars: 0 | 1 | 2, muteInFlaggedSilence: true, volume: number } }`
- `gridInfo`: `{ autoMode, chosenMode, snappedBpm, snappedToInteger, medianBpm, hcResMedMs, hcResP95Ms, driftBpmPerMin }`
- `downbeatInfo`: `{ meter, phase, phaseMargin, meterScores, ambiguousBars: number[] }`
- `tempoCandidates`: `{ bpm: number, label: string, octaveFactor: number }[]`
- `sectionSplits`: `{ timeSec: number, bpmHint?: number, modeOverride?: ... }[]`
- `timeSignatures`: `{ startBeatIndex: number, numerator: number, denominator: 4 | 8 }[]`
- `beats`: `{ timeSec: number, confidence: number, isDownbeat: boolean, barIndex: number, beatInBar: number, pinned?: boolean, inferred?: boolean }[]`
- `anchors`: `{ timeSec: number, beatIndex?: number, isDownbeat?: boolean }[]`
- `flaggedRegions`: `{ id, kind, severity: 'info' | 'warning' | 'critical', startSec, endSec, reason, metric? }[]`
- `localBpmCurve1Hz`: `number[]`

### `BeatMapTimeline` (`src/core/clock/beatMapTimeline.ts` — 100% pure TS)

- `O(log M)` binary search + `O(1)` sequential cursor for `getBeatAtTimeSec(t)` and `getTimeSecForBeat(b)` (piecewise-linear between adjacent beats).
- Synthetic negative count-in beats before `beats[0]` at opening beat duration; tail extrapolation past `beats[last]`.
- `playbackRate` scaling (`0.5×`–`1.25×`).
- Per-beat instantaneous `bpm` and `beatDurationMs`; per-bar `timeSignature` lookups supporting mid-song meter changes.

### `StoredTakeV1.trackRef` (`src/core/storage/types.ts`)

Optional backwards-compatible field:

```ts
export interface StoredTrackRef {
  readonly trackId: string;
  readonly trackTitle: string;
  readonly trackArtist?: string;
  readonly beatMapId: string;
  readonly beatMapRevision: number;
  readonly beatMapStatus: 'draft' | 'approved';
  readonly playbackRate: number;
  readonly startBarIndex?: number;
  readonly endBarIndex?: number;
  readonly contentHash?: string;
}
```

Existing raw `t[]`, `b[]`, `bpm[]` columns continue to work standalone even when the backing track audio file is absent.

### `TrackLibraryService` (`src/platform/types.ts`)

```ts
export interface TrackLibraryService {
  listTracks(): Promise<readonly TrackSummary[]>;
  getTrack(trackId: string): Promise<TrackManifest | null>;
  pickAndImportLocalFile(): Promise<TrackManifest | null>; // Finder dialog (macOS) or file input (web)
  getBeatMap(trackId: string, rev?: number | 'latest'): Promise<BeatMapV1 | null>;
  saveBeatMap(beatMap: BeatMapV1): Promise<BeatMapV1>;
  resolveBeatMap(req: ResolveBeatMapRequest): Promise<BeatMapV1>; // <16 ms via cached f16 logits
  startStemSeparation(trackId: string, tier: 'quality' | 'preview'): Promise<string>;
  subscribeJobs(listener: (job: ExtractionJobEvent) => void): () => void;
  exportV51Wav(
    trackId: string,
    opts: { accentDownbeat: boolean; outDir: string },
  ): Promise<string[]>;
  getLocalStemPaths(
    trackId: string,
  ): Promise<{ sourcePath: string | null; noDrumsPath: string | null; drumsPath: string | null }>;
  readPeaks(trackId: string): Promise<Int8Array | null>;
}
```

Phase A implements `TauriLocalTrackLibrary` (backed by Rust subprocess + local filesystem) and optional `WebLocalTrackLibrary` (OPFS drag-and-drop `.drumsbundle`). Phase B implements `DrumsHubTrackLibrary` without touching UI/app hooks.

---

## 6. Iterative Local-First Milestones (I1 → I6)

Execute in order. Each milestone is independently testable and shippable.

### I1 — Local Extraction & Drift-Guard CLI (`tools/drums-extract/`) ✅

- Create a self-contained `uv` Python project (`pyproject.toml`, Python 3.12, zero global installs, never touch `drumless-click/.venv`):
  - Dependencies: `torch`, `torchaudio`, `audio-separator[cpu]` (includes `onnxruntime`, imported unconditionally by `audio-separator==0.49.2`), `beat-this`, `demucs-mlx` (Apple Silicon–only via PEP 508 marker `sys_platform == 'darwin' and platform_machine == 'arm64'`; non-Mac hosts fall back cleanly to PyTorch `htdemucs_ft` via `audio-separator`), `soxr`, `soundfile`, `numpy>=2.0,<2.4` (avoids `numba==0.63.0b1` crash on removed `np.row_stack` in NumPy 2.6), `scipy`.
- Implement subcommands emitting structured JSONL progress on stdout:
  1. `drums-extract extract-beatmap <source> --out-dir <bundleDir> [--bpm-hint F] [--octave auto|half|double] [--meter auto|2..12]`
     - Decodes via `soundfile` + `ffmpeg` fallback, resamples with `soxr_hq` to `22.05 kHz` mono, runs `Beat This! final0` (MPS), writes `beat_logits.f16` + `downbeat_logits.f16` + `logits_meta.json`, writes `peaks.bin` (`Int8` min/max @ 100 Hz), runs fixed `Drift-Guard`, writes `beatmaps/rev-0001.draft.v1.json` + `latest.json` (`defaultClickStyle.accentDownbeat = false`).
  2. `drums-extract separate-stems <source> --out-dir <bundleDir> [--tier preview|quality]`
     - `preview` (**default**): `soxr_hq` 44.1 kHz → `demucs-mlx htdemucs fp32` on Apple Silicon (falls back cleanly to PyTorch `htdemucs_ft` via `audio-separator` on non-Mac hosts), direct 3-stem `no_drums` sum (`bass + other + vocals`). Verified on `05 Home at Last.flac` (5:35, 96 kHz): `9.32 s` separation / `12.68 s` total.
     - `quality` (**optional High Quality**): `soxr_hq` 44.1 kHz → `BS-Roformer-SW.ckpt` MPS `use_native_fp16=True`, `overlap=2`, direct 5-stem `no_drums` sum → FLAC 24-bit L8 (`no_drums.flac`, `drums.flac`, `bass.flac`) + records `uniformGainScale` in `manifest.json`.
     - Note: pass `normalization_threshold=1.0`, capture exact peak scale `α` if resampled mix exceeds `1.0`.
  3. `drums-extract resolve --bundle <bundleDir> --request <json> --out <json>`
     - Pure CPU re-solve using cached `.f16` logits (`<16 ms` anchor spans, `~84–276 ms` full song). Supports `anchors[]`, `sectionSplits[]`, `modeOverride`, `octaveMode`, `meterOverride`, `downbeatPhaseOffset`, `stiffness`, `bpmHint`.
  4. `drums-extract export-v51-wav --bundle <bundleDir> --out-dir <dir> [--accent-downbeat] [--mono-click]`
     - Renders 44.1 kHz 16-bit PCM WAV pair (`<slug>.wav` + `<slug>_Click.wav`), **flat 1000 Hz by default**, uniform clip-safe gain, max 10-char Roland-safe basename.
- Implement all **4 `drift_guard.py` audit fixes** from §3.2 and `pytest` unit tests (`20 passed`).
- **Verified Empirical Results (M4 Pro MPS, `numpy==2.3.5`, `audio-separator==0.49.2`, `torch==2.16.0`):**
  - `Four.m4a`: decodes cleanly via `ffmpeg` fallback, `180.350 BPM`, `maxJ = 1.19%` (`0` jumps `> 4%`), `trailing_silence` flagged `330.2–359.26 s`, `solve = 63.55 ms`, `17` flags.
  - `Queen Bee` (10:31): `115.963 BPM`, full `maxJ = 2.48%` (`0` jumps `> 4%`, RTS `q_ibi = 0.002`), dropout `345–375 s` `maxJ = 1.22%`, drum solo `495–545 s` `maxJ = 1.53%`, 3-anchor re-solve `8.93 ms` (`0.000000 ms` error), 4-anchor re-solve `11.47 ms` (`0.000000 ms` error).
  - `Love Story`: auto-classified `constant-grid`, snapped `119.00 BPM` (`snappedToInteger = true`), `0.00%` jitter, `3` flags.
  - `05 Home at Last.flac` (96 kHz): clean `soxr_hq` resampling, `127.632 BPM`, `maxJ = 0.55%`, `3` flags. `BS-Roformer-SW` `use_native_fp16=True` `overlap=2` completed in `100.12 s` (`0.299×` RTF); `no_drums.flac` `23.84 MB`, `drums.flac` `23.77 MB`, `bass.flac` `8.41 MB` (all 44.1 kHz 24-bit 2ch FLAC); `export-v51-wav` produced `Home_at_La.wav` + `Home_at_La_Click.wav` (`56.36 MB` each, `PCM_16`, flat `1001.3 Hz`).
  - `07 Too Many Kicks.flac`: `130.352 BPM`, `maxJ = 2.26%`, emits `phase_mismatch` flags starting at `220.0–228.0 s` (`med p = 0.0001`).

### I2 — Pure Variable-Tempo Core (`src/core/`) ✅

Add/modify with zero React/DOM/I/O dependencies:

- **New:** `src/core/clock/beatMapTypes.ts`, `src/core/clock/beatMapTimeline.ts`, `src/core/clock/beatMapTimeline.test.ts`
- **Modify (audited line numbers from `HEAD 3ad07a2`):**
  - `src/core/timing/types.ts` — add structural `BeatTimeMap` / `BeatMeterMap` (no `core/clock` import!).
  - `src/core/timing/quantizer.ts` (L27–34) — compute `errorMs` from true adjacent beat duration & `barIndex` from `BeatMeterMap` when supplied.
  - `src/core/timing/phaseUnwrap.ts` (L135–141) — use local `bpmAtHit` / `subdivisionDurationMs` for dense-grid & chord checks.
  - `src/core/timing/driftAnalysis.ts` (L80, L184–185, L464, L538) — interpret drift **relative to** the `BeatMapTimeline`, never confusing song tempo changes with drummer rushing/dragging.
  - `src/core/notation/transcriber.ts` (L296) — replace `barStartGridIndex = barIndex * beatsPerBar * subdivision` with cumulative bar start grid indices for variable-meter songs.
  - `src/core/notation/rollingWindow.ts` (L36, L52–53) — accept optional `BeatMeterMap`.
  - `src/core/midi/takeReplayTransport.ts` (**L378**) — use timeline `getPerfTimeForBeat` when replaying backing-track takes.
  - `src/core/storage/types.ts` (L15–31) & `schema.ts` — optional `trackRef?: StoredTrackRef` validation & serialization.
  - `eslint.config.js` (L55–98) — extend bans for `webAudioBackingTrackClock*` / `WebAudioBackingTrackClock`.
- **Verification:** `./scripts/dev npm run lint && ./scripts/dev npm run typecheck && ./scripts/dev npm test && ./scripts/dev npm run build` (include synthetic tests using `Queen Bee`, `Four`, and `2ManyKicks` beat-map fixtures).

### I3 — Multi-Bus Backing Track + Variable Click (`crates/drums-engine/`, `src-tauri/`, `src/platform/`) ✅

- **Rust (`crates/drums-engine/`):**
  - Add `crates/drums-engine/src/beat_map.rs` mirroring TS `BeatMapTimeline` (`O(log M)` + cursor, negative synthetic count-in, `playback_rate`).
  - Add FLAC/WAV/AAC decoding stream (`symphonia`) feeding lock-free `spsc.rs` ring buffers on a background decoder thread — **zero allocation / zero disk I/O in the CoreAudio callback**.
  - Activate `AudioBusId::BackingTrack` (**default `Playback 1–2` stereo**) alongside `AudioBusId::Click` (**default `Playback 3–4` or mono `Ch 3`**) inside the single CoreAudio render callback on shared `mach_absolute_time` with CoreMIDI.
  - Per-stem gain (`orig` / `drumless` / `drums` / `click`), `accent_downbeat` (default `false`), seek, A–B bar loop (`5 ms` crossfade), `playback_rate` (`0.5×`–`1.25×`, optional pitch-preserving stretcher later).
  - Add Tauri commands in `src-tauri/src/lib.rs`: `backing_load`, `backing_unload`, `backing_seek`, `backing_set_loop`, `backing_set_rate`, `backing_set_stem_mix`, `backing_set_click_style`.
- **TypeScript (`src/platform/` & `src/core/clock/`):**
  - Add `src/platform/tauriBackingTrackClock.ts` (thin IPC adapter on `ClockBridge`).
  - Add `src/core/clock/webAudioBackingTrackClock.ts` (single `AudioContext` `AudioBufferSourceNode` + variable-time click oscillators reusing `getOutputTimestamp()` for browser dev & offline `.drumsbundle` mode).
  - Add capability flags in `src/platform/types.ts`: `supportsBackingTrack`, `supportsLocalStemCache`.
- **Verification:** `cargo test --manifest-path crates/drums-engine/Cargo.toml` + Vitest clock/timeline tests + manual Scarlett 16i16 check (backing on `Playback 1–2`, click isolated on `Playback 3–4` in Focusrite Control 2).

### I4 — Variable-Tempo Practice & Analysis UI (`src/app/`, `src/ui/`) ✅

- `src/app/useClock.ts` (L119–152, L279–299) — add `'backing-track'` mode via `usePlatform()`, expose `seek`, `setPlaybackRate`, `setLoop`, `setStemMix`, `setAccentDownbeat`.
- `src/app/usePracticeSession.ts` (L224–227, L270–317, L354, L458, L466–508, L563–579, L654) — wire `BeatTimeMap`/`BeatMeterMap`, skip `detectBarAlignment` when `trackRef` exists, attach `trackRef` to saved `StoredTakeV1`.
- `src/app/useTakeSimulation.ts` (L82, L263–267, L309–327) — honor `trackRef.playbackRate` instead of overwriting with `setBpm(medianBpm)`.
- `src/ui/ClockControlBar.tsx` (L69–70, L422–538) — live instantaneous BPM readout, scrubber, A–B loop, rate selector, stem level popover; keep `accentDownbeat: false` default.
- `src/ui/charts/HitStripCanvas.tsx` (L33, L138–140, L291–294) — optional `getBeatPerfTimeMs` & `isBarDownbeat` for exact variable-tempo vertical gridlines.
- `src/ui/notation/LiveNotationStrip.tsx` (L11, L168, L297–300, L529) — include `beatMapId/revision` in `cacheKey` (`DrumBarSvg.tsx` L320–321 already reads `bar.timeSignature` per bar).
- `src/ui/PostTakeAnalysisPanel.tsx` (L192, L258–303, L370, L539, L1080, L1520) — show BeatMap provenance badge and re-analyze against `BeatMapTimeline` when local audio/map resolves.
- **Verification:** Repo gate (`lint`, `typecheck`, `test`, `build`) + manual play-along on `Queen Bee` and `Four`.

### I5 — Local Track Library (`/tracks`) & Subprocess Extraction ✅

- Added `TrackLibraryService` and DTO types (`TrackSummary`, `TrackManifest`, `TrackStemInfo`, `TrackStemFiles`, `ResolveBeatMapRequest`, `ExtractionJobEvent`, `LocalStemPaths`) in `src/platform/types.ts` (re-exported from `src/platform/index.ts` and `src/app/useTrackLibrary.ts`).
- Added `src-tauri/src/track_library.rs` (zero extra Cargo deps; pure-Rust SHA-256 matching Python `derive_track_id`, UTC ISO-8601, path validation, `DRUMS_TRACKS_DIR`/`DRUMS_EXTRACT_BIN` overrides, atomic writes, macOS `osascript` Finder picker, streaming JSONL subprocess runner emitting `track-extraction-job` events, immutable `save_beatmap` revisions keeping `source_ref.json` separate from `manifest.json`, auto-launching default `preview` / `demucs-mlx` separation after Stage 2 BeatMap extraction with `stemTier`/`stemSeparator` surfaced on `TrackSummaryDto`) and registered 11 async `library_*` Tauri commands in `src-tauri/src/lib.rs`.
- Added `TauriLocalTrackLibrary` (`src/platform/tauriTrackLibrary.ts`) and non-extracting `WebLocalTrackLibrary` fallback (`src/platform/webTrackLibrary.ts`), wired into `createTauriPlatform()` / `createWebPlatform()` with mock unit tests.
- Added `/tracks` and `/tracks/:trackId/click` routes in `src/app/appRoute.ts`, `useTrackLibrary()` hook (`src/app/useTrackLibrary.ts`, `startStemSeparation` defaulting to `'preview'`), `Tracks` toolbar button in `KitPracticeShell.tsx`, `<TrackLibraryView />` (`src/ui/tracks/TrackLibraryView.tsx` + CSS Module using semantic tokens only, showing active stem tier badge and a `Re-separate (High Quality)` button for `BS-Roformer-SW`), and a `<ClickApprovalStubView />` placeholder on `/tracks/:trackId/click` pending I6 layout iteration. Wired `resolveBeatMap={trackLibrary.getBeatMap}` into `SessionHistoryView`.

### I6 — Click Configuration & "30-Second Verify" Workbench (`/tracks/:trackId/click`) ✅

- Built Option A (**Compact + Collapsible Adjust Drawer**) in `src/ui/tracks/ClickApprovalView.tsx` + `ClickApprovalView.module.css` and `src/ui/tracks/WaveformBeatCanvas.tsx` (CSS Modules + semantic `src/styles/tokens.css` variables only, theme-aware canvas redrawing via `MutationObserver` + `ResizeObserver`).
- Added instant live BeatMap hot-swap without re-decoding stems: `RtCommand::BackingUpdateTimeline` + `DrumsEngine::backing_update_beatmap` (`crates/drums-engine/src/engine.rs`), `backing_update_beatmap` Tauri command (`src-tauri/src/lib.rs`), `updateBeatMap` on `TauriBackingTrackClock` & `WebAudioBackingTrackClock`, and `useClock.updateActiveTrackBeatMap`.
- Added pure, tested helpers in `src/app/clickApprovalHelpers.ts` (`clickApprovalHelpers.test.ts`): `computeTapBpm`, `filterVisibleFlags` (hides `downbeat_uncertainty` while `accentDownbeat === false`), `hasWarningFlags` (auto-expands Adjust drawer only for warning/critical non-downbeat flags), `computeFlagZoomWindow`, `clampViewWindow`, `toggleAnchorList`, `deleteAnchorNear`, and `computeAuditionPresetMix`.
- Features: Mode (`Auto | Constant | Adaptive`), top tempo candidates (`½× / 2×`), `Click: Seek | Pin Mode`, collapsible `Adjust` drawer (`±5 ms` offset nudge, `Stiffness`, Meter + `Shift Beat 1` muted unless `Accent Beat 1` is on, `Split Section`, `Tap BPM` 4–8 tap prior, `Undo`, `Clear Pins`), flagged-region jump+zoom+loop chips, wheel zoom/pan waveform + `localBpmCurve1Hz` sparkline + anchor diamonds + split markers, live Stage 1 stem reload, keyboard shortcuts (`Space`, `L`, `P`, `[`, `]`, `Cmd/Ctrl+Z`), and bottom audition mixer (`Orig+Click` / `Drumless+Click` / `Drums+Click`, BPM/`%` speed steppers, `Accent Beat 1` unchecked by default, `Mute in silence` checked, `Count-in: 0|1|2`).

---

## 7. Deferred Phase B Roadmap (Do Not Build Yet)

1. **Gen10 `DrumsHub` (Docker Compose + SQLite WAL):** Upload the exact `tracks/<trackId>/{manifest.json,beatmaps/,logits/,stems/}` bundles over HTTP (`HEAD`/`PUT` content-addressed); add Opus 160k transcoding (`~11 MB`/5-min) for browser/tablet streaming; add M8-aligned `/api/v1/sync/{takes,profiles,export}`.
2. **Plex Integration (Phase B1 — planned):** See [docs/PLEX_IMPLEMENTATION_PLAN.md](PLEX_IMPLEMENTATION_PLAN.md) for the handoff-ready Direct Desktop → Plex plan (`P0`–`P3`, Rust/Tauri only, no Gen10 proxy or browser Plex reads required). Gen10 `/api/v1/plex/*` proxy moves to optional Phase B2.
3. **Browser/Tablet Remote Access:** HTTPS via Tailscale Serve / Cloudflare Tunnel + CORS/PNA for `drums.joekearney.ch`, or optional `axum` WS around `crates/drums-engine/`.

---

## 8. Verification Gate & Docs Maintenance (For Executing Sessions)

Run before committing each milestone:

```bash
# TypeScript / React / ESLint / Vitest / Vite build
./scripts/dev npm run lint && ./scripts/dev npm run typecheck && ./scripts/dev npm test && ./scripts/dev npm run build

# Rust engine (I3+)
cargo test --manifest-path crates/drums-engine/Cargo.toml

# Python extraction CLI (I1+)
cd tools/drums-extract && uv run pytest
```

Update `docs/PLAN.md` (checkboxes + ADRs), `docs/ARCHITECTURE.md` (new `BeatMapTimeline` / `TrackLibraryService` contracts), and `docs/STANDALONE_DESKTOP.md` (Desktop M3 progress) as milestones land, using conventional commits (`feat(i1): ...`, `feat(i2): ...`).
