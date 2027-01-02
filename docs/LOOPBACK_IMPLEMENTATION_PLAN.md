# Loopback Audio Capture, Live Buffered Drumless & Retroactive Save — Implementation Plan

> **Status:** Planned (Local macOS Only — `L1`–`L3`)
> **Design References:** See [docs/DRUMLESS_IMPLEMENTATION_PLAN.md](DRUMLESS_IMPLEMENTATION_PLAN.md), [docs/DRUMLESS_AND_BEATMAP.md](DRUMLESS_AND_BEATMAP.md), and [docs/STANDALONE_DESKTOP.md](STANDALONE_DESKTOP.md).
> **Baseline:** Repository `HEAD b1b3de0` — Phase A (`I1`–`I6`), Desktop M1, and Desktop M2 are **already implemented**.

---

## 1. Goal & Architecture

Extend the macOS desktop app (`Tauri v2` + `crates/drums-engine/` + `tools/drums-extract/`) so drummers can capture audio directly from another external audio application or loopback input (a media player, web browser, DAW, or Focusrite Scarlett 16i16 `Loopback 1–2`) without manually exporting files first.

The work is split into three incremental, independently shippable milestones (**L1 → L2 → L3**) sharing one CoreAudio capture foundation:

1. **L1 — Loopback Record → Track Library:** Capture lossless audio from either a **macOS CoreAudio Process Tap** (macOS 14.2+, per-app or global system audio excluding this app) or a **CoreAudio Hardware Input** (Scarlett 16i16 `Loopback 1–2` or any virtual loopback audio driver), with live L/R level meters, optional auto-start/auto-stop on silence, and 1-click import into `captures/` + the existing `drums-extract` Stage 2 → Stage 1 + `/tracks` + `/tracks/:trackId/click` pipeline.
2. **L2 — Live Buffered Drumless Mode:** Stream captured loopback audio through a persistent warm `demucs-mlx` (`htdemucs`, `fp32` attention, `shifts=0`, `split=False`) overlap-add daemon using stateful `soxr.ResampleStream` and fixed headroom (zero per-hop gain pumping), routing delayed drumless audio (~5.5 s full-context or ~2.9 s low-latency) out through `AudioBusId::BackingTrack` (`Playback 1–2` or user-configured pair) while V51 drums remain 0-latency.
3. **L3 — Hybrid "Live + Retroactive Save to Library":** Continuously tee the live session's raw captured mix and separated stems (`no_drums`, `drums`, `bass`) into a bounded rolling staging directory on disk. Clicking **Save to Library** finalizes the stems to FLAC 24-bit L8 and runs **only Stage 2 (`Beat This!` + `Drift-Guard`, ~0.5–1.5 s)** — producing a full Track Library bundle with zero re-separation.

### High-Level Architecture

```mermaid
flowchart TB
    subgraph Sources["Audio Capture Sources (macOS CoreAudio)"]
        Tap["CoreAudio Process Tap (macOS 14.2+, single app or system excl. Drums)"]
        HwIn["Hardware Input Device (Scarlett Loopback 1-2 or virtual loopback driver)"]
    end

    subgraph Engine["crates/drums-engine/ (RT-Safe Rust + Obj-C/C Bridge)"]
        CapRing["Lock-Free Stereo f32 PcmRingBuffer"]
        RecThread["L1 Recorder Thread (Peak/RMS Meter + Pre-Roll Silence Gate + Float32 WAV)"]
        StreamBridge["L2/L3 Live Socket Bridge (Unix Socket IPC + Drift-Comp Output Ring)"]
        OutCallback["Existing CoreAudio Output Callback (BackingTrack Playback 1-2 / Click Playback 3-4)"]
    end

    subgraph Python["tools/drums-extract/ (uv Python 3.12)"]
        LiveDaemon["L2/L3 Persistent Streaming Daemon (soxr.ResampleStream + demucs-mlx OLA + Rolling Tee)"]
        BatchCLI["Existing CLI + L3 finalize-live-capture (Beat This! + Drift-Guard, ~1.5 s)"]
    end

    subgraph Storage["~/Library/Application Support/Drums/"]
        Captures["captures/ (timestamped lossless FLAC archive)"]
        Staging[".live-staging/ (bounded rolling chunks, auto-cleaned)"]
        Tracks["tracks/ (existing Phase A/B bundle layout)"]
    end

    Tap --> CapRing
    HwIn --> CapRing
    CapRing -->|"L1 Record"| RecThread
    RecThread --> Captures
    Captures -->|"L1 existing import flow"| BatchCLI
    CapRing -->|"L2/L3 Live"| StreamBridge
    StreamBridge <-->|"Framed f32 PCM (Unix Socket)"| LiveDaemon
    StreamBridge --> OutCallback
    LiveDaemon -.->|"L3 Rolling Tee"| Staging
    Staging -.->|"L3 SAVE_SNAPSHOT (skip Stage 1)"| BatchCLI
    BatchCLI --> Tracks
```

---

## 2. Verified SDK & DSP Findings, Permissions & Guardrails

### Verified Local SDK & Python APIs

- **CoreAudio Process Tap (`CATapDescription`):** Verified against the local macOS SDK (`<CoreAudio/CATapDescription.h>` and `<CoreAudio/AudioHardwareTapping.h>`). `CATapDescription` is an Objective-C `@interface` class, so the capture bridge (`crates/drums-engine/src/macos/capture_bridge.m`) must compile with `-fobjc-arc` and link `-framework Foundation` and `-framework AppKit` (for resolving running application display names via `NSRunningApplication`).
- **Process Tap mute & clock locking:** `CATapMuteBehavior` (`CATapMutedWhenTapped`) automatically mutes tapped external audio applications from system output while live mode reads the tap and unmutes when stopped or destroyed. Process Tap attaches to a private CoreAudio Aggregate Device using `kAudioAggregateDeviceTapListKey`, `kAudioAggregateDeviceTapAutoStartKey: @YES`, `kAudioSubTapDriftCompensationKey: @YES`, and optionally `kAudioAggregateDeviceMainSubDeviceKey` set to the active output device UID.
- **`demucs_mlx.Separator` streaming options:** Verified in `tools/drums-extract/.venv/.../demucs_mlx/api.py`: `Separator(model="htdemucs", shifts=0, split=False, attention_precision="fp32")` supports in-memory `separate_tensor(wav)` (`(channels, samples)` float32). Setting `shifts=0` prevents random shift jitter across hops, and `split=False` runs one single forward pass over the fixed window.
- **Stateful resampling:** Verified `soxr.ResampleStream(in_rate, out_rate, num_channels=2, dtype="float32", quality="HQ")` with `.resample_chunk(x, last=False)` preserves filter state across hop boundaries so resampling clicks are eliminated.

### macOS Privacy Permissions (`src-tauri/Info.plist`)

- **CoreAudio Process Tap** requires `NSAudioCaptureUsageDescription` ("System Audio Recording Only" permission on macOS 14.2+).
- **Hardware Input Capture** (Scarlett `Loopback 1–2` or any virtual loopback driver) requires `NSMicrophoneUsageDescription`.
- Unsigned dev builds (`cargo tauri dev`) may re-prompt after binary changes unless signed with a consistent local development identity.

### Feedback & Double-Monitoring Guardrails

- **Process Tap in Live Mode (L2):** `CATapMutedWhenTapped` is enabled by default so macOS automatically mutes the tapped application from speakers/headphones while live drumless plays (and unmutes unconditionally on stop, error, or drop) — zero Focusrite Control 2 changes required.
- **Scarlett Hardware Loopback in Live Mode (L2):** CoreAudio cannot auto-mute Focusrite's internal loopback feed. The UI displays a routing reminder: route macOS system audio to a different Scarlett playback pair than Drums' `BackingTrack` bus and mute the raw system playback pair in Focusrite Control 2's headphone Custom Mix.

### Scope Boundary for Live Mode (L2)

Live Mode deliberately delivers **drumless audio only** (no experimental live click/quantizer). V51 audio/MIDI monitoring remains 0-latency, and L3 (**Save to Library**) unlocks the full offline `Beat This!` + `Drift-Guard` + Click Approval + Timing Coach + `0.5×–1.25×` pitch-preserving stretch + A–B looping workflow in ~2–3 s.

---

## 3. Open Decisions (Defaults Proposed, Confirm Before Implementation)

1. **Default Capture Source:** Make **CoreAudio Process Tap** (per-app picker or `"All System Audio (excluding Drums)"`, with `Mute source while live` on by default) the primary source, with **Hardware Input** (device + stereo channel-pair picker, e.g. `Loopback 1–2`) as an adjacent tab. _(Recommended default.)_
2. **Live Latency Presets (L2):** Ship **Balanced** (~5.5 s delay, `L = 7.8 s`, `H = 2.0 s`, `0.4 s` Hann crossfade, ~8% M4 Pro GPU duty, offline-identical quality) as default plus **Low Latency** (~2.9 s delay, `L = 4.0 s`, `H = 1.0 s`, `0.25 s` Hann crossfade, ~8% GPU duty) as a selector. _(Recommended default.)_
3. **L3 Rolling Staging Cap:** Cap the retroactive live buffer at **15 minutes** (`900 s`, sliding ring of hop chunk files with O(1) oldest-chunk eviction, auto-cleaned on stop/exit) with `"Trim leading/trailing silence"` enabled by default on Save. _(Recommended default.)_
4. **Navigation / Entry Point:** Add a dedicated `/capture` route reachable via a **`Capture / Live…`** button in the `/tracks` header, plus a compact **"Live Drumless active"** pill in `KitPracticeShell` (Mute / Stop / Save actions) so the Live Practice View (`/`) stays uncluttered per ADR-006. _(Recommended default.)_

---

## 4. Detailed Milestone Plans (`L1` → `L3`)

### L1 — Loopback Record → Track Library

#### 1. Native CoreAudio Capture & Engine (`crates/drums-engine/`)

- **`[NEW]` `crates/drums-engine/src/pcm_ring.rs`**
  - Wait-free power-of-two SPSC bulk float32 ring buffer (`push_interleaved` / `pop_interleaved`, atomic overrun/underrun counters, zero allocation on the RT thread). Keeps `src/spsc.rs` untouched for control commands.
- **`[NEW]` `crates/drums-engine/src/macos/capture_bridge.m`**
  - Objective-C (`-fobjc-arc`) companion to `src/macos/bridge.c`:
    - `drums_audio_list_inputs`: enumerates CoreAudio devices with input streams (`kAudioDevicePropertyScopeInput`), exposing UID, label, default flag, channel count, `kAudioObjectPropertyElementName` channel names (e.g. `Loopback 1`, `Loopback 2`), and sample rate.
    - `drums_audio_list_processes`: enumerates `kAudioHardwarePropertyProcessObjectList` (`PID`, bundle ID, `kAudioProcessPropertyIsRunningOutput`, app display name via `NSRunningApplication`, excluding `getpid()`).
    - `drums_capture_start_hardware`: opens an `AudioDeviceIOProcID` on the selected input `AudioDeviceID`, reads the chosen 0-based stereo pair `(left_ch, right_ch)` from interleaved or non-interleaved `AudioBufferList` layouts, and passes stereo `f32` to the C capture callback.
    - `drums_capture_start_process_tap`: builds a `CATapDescription` (`initStereoMixdownOfProcesses:` or `initStereoGlobalTapButExcludeProcesses:` excluding our own process object), sets `privateTap = YES` and `muteBehavior = CATapMutedWhenTapped | CATapUnmuted`, calls `AudioHardwareCreateProcessTap`, attaches the tap UUID to a private Aggregate Device (`kAudioAggregateDeviceTapListKey`, `kAudioAggregateDeviceTapAutoStartKey: @YES`, `kAudioSubTapDriftCompensationKey: @YES`, main sub-device set to the active output device UID), and starts an IOProc.
    - `drums_capture_stop`: unconditionally stops/destroys IOProc, destroys Aggregate Device, and destroys Process Tap so tapped apps always unmute cleanly.
- **`[MODIFY]` `crates/drums-engine/build.rs`**
  - Compile `src/macos/capture_bridge.m` with `-fobjc-arc` and link `-framework Foundation` and `-framework AppKit`.
- **`[MODIFY]` `crates/drums-engine/src/macos/mod.rs` & `crates/drums-engine/src/macos/stub.rs`**
  - Expose safe Rust wrappers (`AudioInputDevice`, `AudioProcessInfo`, `NativeCaptureStreamHandle`, `list_audio_inputs`, `list_audio_processes`) plus no-op stubs on non-macOS hosts.
- **`[NEW]` `crates/drums-engine/src/capture.rs`**
  - Transport-agnostic capture controller owned by `DrumsEngine`:
    - `CaptureSourceSpec`: `ProcessTap { process_object_ids: Vec<u32>, mute_when_tapped: bool }` | `HardwareInput { device_id: String, left_channel: usize, right_channel: usize }`.
    - `CaptureRecordOptions`: `source`, `output_wav_path`, optional `auto_start_threshold_db`, `auto_stop_silence_sec`, `auto_stop_threshold_db`.
    - `CaptureMeterEventDto`: ~20 Hz peak L/R dBFS, RMS dBFS, clipped flag, elapsed seconds, sample rate, overrun count, state (`"armed" | "recording" | "live" | "stopped"`).
  - RT callback pushes stereo `f32` into `PcmRingBuffer` (zero heap allocation, zero locks, zero disk I/O).
  - Background writer thread drains every ~20 ms, computes meters, manages a 250 ms pre-roll ring for auto-start (preserving initial transients), trims trailing silence on auto-stop, and writes a lossless IEEE Float32 WAV (zero extra Cargo deps; preserves `> 0 dBFS` peaks for `drums-extract`'s `uniformGainScale`).
- **`[MODIFY]` `crates/drums-engine/src/engine.rs` & `crates/drums-engine/src/lib.rs`**
  - Expose `capture_list_inputs`, `capture_list_processes`, `capture_start_monitor`, `capture_start_record`, `capture_stop`, and `set_capture_listener`.

#### 2. Tauri Permissions, Storage & CLI Overrides (`src-tauri/`, `tools/drums-extract/`)

- **`[NEW]` `src-tauri/Info.plist`**
  - Registers `NSAudioCaptureUsageDescription` and `NSMicrophoneUsageDescription`.
- **`[MODIFY]` `tools/drums-extract/src/drums_extract/cli.py`**
  - Add optional `--title` and `--artist` flags to `extract-beatmap` so freshly captured tracks store user-supplied metadata instead of temporary filenames.
- **`[MODIFY]` `src-tauri/src/track_library.rs` & `src-tauri/src/lib.rs`**
  - Add `resolve_captures_root()` (`~/Library/Application Support/Drums/captures/`, sibling to `tracks/`, honoring `DRUMS_TRACKS_DIR` parent when overridden in tests).
  - Add `import_recorded_capture(app, wav_path, title, artist)` which archives the recording losslessly to `captures/<timestamp>_<slug>.flac` (keeping `manifest.json` free of local paths) and runs the existing Stage 2 → auto Stage 1 (`demucs-mlx` preview) pipeline.
  - Register commands: `capture_list_inputs`, `capture_list_processes`, `capture_subscribe`, `capture_start_monitor`, `capture_start_record`, `capture_stop`, and `capture_import_to_library`.

#### 3. Frontend Platform, Hooks & UI (`src/platform/`, `src/app/`, `src/ui/`)

- **`[MODIFY]` `src/platform/types.ts`, `src/platform/tauriPlatform.ts`, `src/platform/webPlatform.ts`**
  - Add `supportsAudioCapture` and `supportsLiveDrumless` to `PlatformCapabilities` (`true` on macOS desktop, `false` on web).
  - Add `AudioCaptureService` to `PlatformServices` with a zero-overhead no-op implementation on web.
- **`[NEW]` `src/platform/tauriAudioCapture.ts` & `src/app/useAudioCapture.ts`**
  - Thin IPC adapter and React controller hook managing device/process lists, live meter state, armed/recording/stopped lifecycle, silence-gate options, title/artist metadata, and handoff to `useTrackLibrary` + `/tracks/:trackId/click`.
- **`[MODIFY]` `src/app/appRoute.ts`, `src/App.tsx`, `src/ui/tracks/TrackLibraryView.tsx`**
  - Add `{ kind: 'capture' }` (`/capture`) route and a capability-gated `Capture / Live…` button in the `/tracks` header.
- **`[NEW]` `src/ui/capture/LoopbackCaptureView.tsx` & `LoopbackCaptureView.module.css`**
  - Semantic-token-styled (`src/styles/tokens.css`) view with source picker (Process Tap app list / System Audio excluding Drums vs. Hardware Input device + stereo channel-pair selector), real-time L/R dBFS peak meter + clip indicator, title/artist inputs, auto-start/auto-stop silence toggles, and Record / Stop → automatic import & click verification flow.

---

### L2 — Live Buffered Drumless Mode

#### 1. Persistent Streaming Separator (`tools/drums-extract/`)

- **`[NEW]` `tools/drums-extract/src/drums_extract/live_stream.py`**
  - Loads `demucs_mlx.Separator(model="htdemucs", shifts=0, split=False, attention_precision="fp32")` once on the dedicated worker thread and runs one silent warm-up tensor to compile Metal shaders before emitting `ready`. Includes `--backend stub` for deterministic Metal-free unit tests in `pytest`.
  - **Two latency presets (44.1 kHz model domain):**
    - `balanced` (default): `L = 7.8 s` (`343,980` samples), hop `H = 2.0 s` (`88,200` samples), center-cropped `[2.7 s .. 5.1 s]` with `0.4 s` complementary Hann crossfade → **~5.5 s total latency**, **~8% M4 Pro GPU duty**, offline-identical quality.
    - `low-latency`: `L = 4.0 s` (`176,400` samples), hop `H = 1.0 s` (`44,100` samples), center-cropped `[1.375 s .. 2.625 s]` with `0.25 s` complementary Hann crossfade → **~2.9 s total latency**, **~8% GPU duty**.
  - **Streaming DSP invariants:**
    - Stateful `soxr.ResampleStream(in_rate, 44100, num_channels=2, dtype="float32", quality="HQ")` on input and `soxr.ResampleStream(44100, out_rate, num_channels=2, dtype="float32", quality="HQ")` on output (bypassed when sample rate is already 44.1 kHz).
    - Fixed headroom (`0.85`, `-1.4 dB`) + stateless `tanh` soft ceiling above `0.95` — **no per-hop peak normalization** (prevents loudness pumping).
    - Real-time mix gains (`orig`, `noDrums`, `drums`) applied to the exact same time-aligned center crop so A/B toggling has zero jump.
  - **Transport:** Binary 16-byte framed Unix domain socket (`[magic: u32][msg_type: u16][flags: u16][payload_bytes: u32][seq: u32]`) carrying interleaved float32 PCM (`PCM_IN`, `PCM_OUT`) and JSON control messages (`SET_MIX`, `FLUSH`, `SAVE_SNAPSHOT`). `stdout` stays reserved strictly for JSONL status/telemetry (`ready`, `hop_metrics`, `error`).
- **`[MODIFY]` `tools/drums-extract/src/drums_extract/cli.py`**
  - Add `drums-extract live-daemon --socket <path> --in-sr <sr> --out-sr <sr> --preset balanced|low-latency [--staging-dir <dir>] [--max-staging-sec 900] [--backend auto|demucs-mlx|stub]`.

#### 2. Real-Time Playback, Drift Compensation & UI (`crates/drums-engine/`, `src-tauri/`, `src/`)

- **`[NEW]` `crates/drums-engine/src/live_drumless.rs`**
  - Manages output `PcmRingBuffer` (~10 s stereo float32), Unix socket I/O worker thread, and state machine (`WarmingModel → Buffering → Playing → UnderrunRecovering → Stopped`, with 20 ms fade-in and 10 ms underrun crossfade).
  - **PI varispeed clock-drift compensator** clamped to `±0.15%` (`±2.5 cents`, inaudible) driven by smoothed output-ring fill error so Process Tap / mismatched input-output clocks stay drift-free over multi-hour sessions, while staying at unity `1.0` on shared-clock Scarlett duplex.
- **`[MODIFY]` `crates/drums-engine/src/engine.rs`**
  - Add `RtCommand::LiveStart { backing_assignment }`, `RtCommand::LiveStop`, and `RtCommand::LiveSetGain(f32)`.
  - In `RtRenderState::process_block`, when `live_running` is active (mutually exclusive with `backing_running`, while allowing MIDI monitoring and metronome), pop stereo frames from `live_out_ring` and mix strictly onto `self.backing_assignment` (`Playback 1–2` default) via `mix_stereo_to_channels`. Zero allocation, zero syscalls, zero locks in `process_block`.
- **`[MODIFY]` `src-tauri/src/lib.rs`**
  - Supervise the `drums-extract live-daemon` child process with guaranteed kill-on-drop on app exit.
  - Register `live_drumless_start`, `live_drumless_stop`, `live_drumless_set_mix`, and `live_drumless_get_status`; emit `live-drumless-status` events.
- **`[MODIFY]` `src/platform/tauriAudioCapture.ts`, `src/app/useAudioCapture.ts`, `src/ui/capture/LoopbackCaptureView.tsx`, `src/ui/KitPracticeShell.tsx`**
  - Add **Live Drumless** tab in `LoopbackCaptureView` (latency preset selector, `Mute tapped app while live` checkbox, Scarlett routing hint when Hardware Input is selected, time-aligned `Drumless / Original / Drums` mix faders, live latency & inference ms pill).
  - Add compact **"Live Drumless active"** pill in `KitPracticeShell` (Mute / Stop / Save actions) so drummers can return to `/` and watch live V51 MIDI hits while jamming.

---

### L3 — Hybrid "Live + Retroactive Save to Library"

#### 1. Rolling Staging Tee & Stage-2-Only Finalizer (`tools/drums-extract/`)

- **`[MODIFY]` `tools/drums-extract/src/drums_extract/live_stream.py`**
  - When `--staging-dir` is set, write each finalized 44.1 kHz hop (`source`, `no_drums`, `drums`, `bass`, already aligned and crossfaded) as compact numbered chunk files under `<staging-dir>/chunks/`.
  - Enforce `--max-staging-sec` (default `900 s` / 15 min) via O(1) deletion of oldest chunk files.
  - Handle `SAVE_SNAPSHOT` control messages without interrupting live playback, freezing the current chunk list + sample count + non-silent bounds into `snapshot.json`.
- **`[NEW]` `tools/drums-extract/src/drums_extract/finalize_live.py` & `[MODIFY]` `tools/drums-extract/src/drums_extract/cli.py`**
  - Add `drums-extract finalize-live-capture --snapshot <path> --out-dir <bundleDir> --captures-dir <capturesDir> [--title ...] [--artist ...] [--trim-silence]`:
    1. Concatenates snapshotted `source`, `no_drums`, `drums`, `bass` chunks (optionally trimming leading/trailing silence with `±0.5 s` padding).
    2. Applies one shared clip-safe `uniformGainScale` across all four arrays (`ceiling = 0.9999`).
    3. Archives `captures/<timestamp>_<slug>.flac` (FLAC 24-bit L8), derives `sourceHash` & `trackId`, and writes `stems/<contentHash>/{no_drums.flac, drums.flac, bass.flac, peaks.bin}` tagged `separator: "demucs-mlx-htdemucs-live"`, `tier: "preview"` (so the existing `Re-separate (High Quality)` `BS-Roformer-SW` upgrade button works automatically!).
    4. Runs **only Stage 2** (`extract_logits_beat_this` + `solve_drift_guard`, **~0.5–1.5 s**), writing `logits/`, `peaks.bin`, `beatmaps/rev-0001.draft.v1.json`, `latest.json`, `manifest.json` (zero local paths), and `source_ref.json`.
    5. Emits standard `extract-beatmap` JSONL progress and `complete` events.

#### 2. Tauri IPC & UI (`src-tauri/`, `src/`)

- **`[MODIFY]` `src-tauri/src/track_library.rs` & `src-tauri/src/lib.rs`**
  - Clean stale `.live-staging/` directories on startup and on live stop.
  - Add `live_drumless_save_to_library(title, artist, last_sec, trim_silence)` command → sends `SAVE_SNAPSHOT`, runs `finalize-live-capture`, emits standard `track-extraction-job` events, and returns `TrackManifest`.
- **`[MODIFY]` `src/ui/capture/LoopbackCaptureView.tsx` & `src/ui/KitPracticeShell.tsx`**
  - Add **Save to Library** button (showing buffered duration, optional title input, and `"Trim leading/trailing silence"` toggle checked by default) and post-save toast with direct **`Verify Click →`** (`/tracks/:trackId/click`) and **`Practice Now →`** links.

### Documentation Maintenance (As L1–L3 Land)

- Update [docs/PLAN.md](PLAN.md) checkboxes and add an ADR documenting CoreAudio Process Tap vs. Scarlett Hardware Loopback and the persistent OLA streaming daemon.
- Update [docs/ARCHITECTURE.md](ARCHITECTURE.md) with `AudioCaptureService`, `CaptureSourceSpec`, and the Unix socket streaming contract.
- Update [docs/STANDALONE_DESKTOP.md](STANDALONE_DESKTOP.md) with Focusrite Control 2 routing guidance for Hardware Loopback vs. Process Tap.

---

## 5. Verification Plan

### Automated Tests (Run After Each Milestone `L1`, `L2`, `L3`)

```bash
# Rust engine (PCM ring, capture state machine, silence gate, WAV writer, drift compensator, routing isolation)
cargo test --manifest-path crates/drums-engine/Cargo.toml

# Tauri library & capture bundle tests
cargo test --manifest-path src-tauri/Cargo.toml

# Python streaming OLA, stateful resampling, fixed headroom, chunk eviction, finalize-live-capture
cd tools/drums-extract && uv run pytest

# TypeScript / React / ESLint boundary / Vitest / production Vite build gate
./scripts/dev npm run lint && ./scripts/dev npm run typecheck && ./scripts/dev npm test && ./scripts/dev npm run build
```

Key automated assertions:

- **Rust:** `pcm_ring.rs` wraparound/overrun integrity; `capture.rs` 250 ms auto-start pre-roll transient preservation, trailing silence trim, and Float32 WAV round-trip via `symphonia`; `live_drumless.rs` PI varispeed stability under simulated `±50 ppm` clock skew; `AudioBusId::BackingTrack` / `Click` channel isolation during live mode.
- **Python:** Identity/stub OLA unity-gain reconstruction (`> 110 dB` SNR across 10+ hops with zero seam clicks), `soxr.ResampleStream` 48 → 44.1 → 48 kHz continuity, fixed-headroom no-pumping check, rolling chunk eviction at cap, and `finalize-live-capture` Phase A/B bundle validation (`manifest.json` free of local paths).
- **TypeScript:** `/capture` route parsing, web capability gating (zero desktop leaks in static GitHub Pages build), and `useAudioCapture` state machine tests.

### Manual Verification (M4 Pro + Scarlett 16i16 + Roland V51)

1. **L1 (Process Tap):** Open `/capture`, select an external media player or web browser, play a 30 s clip, verify live L/R meters and auto-start/auto-stop recording, confirm automatic import creates a track in `/tracks`, opens `/tracks/:id/click`, and plays drumless on `Playback 1–2` + click on `Playback 3–4`.
2. **L1 (Scarlett Hardware Loopback):** Switch source to Scarlett `Loopback 1–2`, verify signal meter and recording cleanly captures system audio without feedback.
3. **L2 (Live Drumless):** Start Live Drumless (`Balanced` and `Low Latency`) tapping an external audio application with `Mute tapped app while live` enabled; confirm automatic source muting, click-free/pump-free drumless output after ~5.5 s / ~2.9 s, 0-latency V51 play-along with live MIDI hits on `/`, 10+ minute stability without underruns/drift, and automatic unmuting upon Stop and app quit.
4. **L3 (Retroactive Save):** After jamming for 1–2 minutes in Live Mode, click **Save to Library**; verify ~2–3 s Stage-2-only finalization, open `/tracks/:id/click` with ready drumless stems + BeatMap, verify optional `Re-separate (High Quality)` (`BS-Roformer-SW`) works from the archived `captures/*.flac`, and confirm `.live-staging/` cleanup on stop/exit.
