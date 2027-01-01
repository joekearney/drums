# Standalone macOS Desktop App & Multi-Channel Audio Routing

> **Status:** Plan of Record — Native **macOS Desktop App** alongside the **GitHub Pages Web App** (see [docs/DEPLOYMENT.md](DEPLOYMENT.md)). Desktop Chromium and Android tablets remain fully supported via the same shared React/TypeScript frontend.

## Motivation & Capabilities

The macOS desktop app unlocks capabilities that browsers intentionally restrict while reusing the existing web frontend (~94% of the codebase) through the `PlatformServices` seam (`src/platform/`, ADR-013):

1. **Native multi-channel audio output** — routing Click, Backing Tracks, Cue, and extracted Stems to discrete channels of a **Focusrite Scarlett 16i16 (4th Gen)** (up to 16 playback channels) without changing global macOS speaker settings.
2. **Tight hardware-clocked MIDI + Audio** — running CoreMIDI (Roland V51) and CoreAudio (Scarlett 16i16) in the same native process on macOS's `mach_absolute_time` monotonic clock, eliminating browser `getOutputTimestamp()` jitter and tab throttling.
3. **Location-independent Plex & drumless stem extraction (M3)** — talking to a plain HTTP `MediaStemService` (running on the home server next to Plex, or locally on the Mac) without HTTPS mixed-content or CORS friction.

## Architecture: Two-Service Split & Tauri v2 (`drums-engine`)

### Module Communication

```mermaid
flowchart LR
    subgraph UI["Shared Frontend (src/ — React + TS + Vite)"]
        App["src/app + src/ui"]
        Platform["src/platform/ (PlatformServices)"]
        App --> Platform
    end

    subgraph Mac["Kit Mac — Native Process (src-tauri/ + crates/drums-engine/)"]
        Tauri["Tauri v2 Shell (in-process invoke + Channel<T>)"]
        Engine["crates/drums-engine/ (transport-agnostic Rust)"]
        CoreMIDI["CoreMIDI Thread (V51)"]
        CoreAudio["CoreAudio HAL Thread (Scarlett 16i16)"]
        Tauri --> Engine
        Engine --> CoreMIDI
        Engine --> CoreAudio
    end

    subgraph Media["Media & Stem Service (Desktop M3, location-independent)"]
        HTTP["HTTP/JSON + File Download API (Home Server or Localhost)"]
        Plex["Plex Library"]
        Demucs["Demucs Stem Extractor & Cache"]
        HTTP --> Plex
        HTTP --> Demucs
    end

    Platform -.->|tauriPlatform.ts (no TCP port)| Tauri
    Engine -.->|optional future axum WS for remote tablet UI| Tablet["Remote Tablet Browser"]
    Platform -.->|Desktop M3 base-URL config| HTTP
```

- **Shared Frontend (`src/`):** Existing React/TypeScript/Vite codebase stays in this single repository. `npm run build` continues to produce the exact GitHub Pages static bundle using `createWebPlatform()`; desktop builds select `src/platform/tauriPlatform.ts` behind `PlatformServices`.
- **Service 1 — Kit I/O Engine (`crates/drums-engine/` + `src-tauri/`):**
  - **Runtime Choice: Tauri v2 + Native Rust CoreAudio/CoreMIDI (Not Plain Electron).** Plain Electron's renderer uses the same Chromium Web Audio stack and hits the exact same macOS CoreAudio / `Audio MIDI Setup` limitations.
  - **In-Process IPC (No TCP Port Required):** `tauriPlatform.ts` uses Tauri's `invoke()` for async commands (start/stop, BPM, routing, settings, diagnostics) and `Channel<T>` / events for low-overhead push streams (MIDI frames, beat ticks, device changes). Zero CORS, zero mixed-content errors, and zero exposed localhost ports.
  - **Shared Hardware Clock (`mach_absolute_time`):** Both CoreMIDI input stamping and CoreAudio output rendering run inside `drums-engine` on macOS's `mach_absolute_time` timebase. Audio PCM never crosses IPC, and every MIDI hit carries its exact hardware timestamp so timing math (`errorMs`) is unaffected by IPC latency.
  - **Transport-Agnostic Engine Crate:** Keeping all CoreMIDI, CoreAudio, and bus-routing logic in a plain Rust library crate (`crates/drums-engine/`) decoupled from Tauri macros allows an optional future `axum` HTTP/WebSocket adapter to expose the exact same engine over LAN for a rack-mounted tablet remote UI (with periodic WS ping/pong clock-offset sync keeping visual playheads smooth while timing stats stay exact on the Mac's hardware clock).
- **Service 2 — Media & Stem Service (`MediaStemService`, Desktop M3):**
  - Non-real-time Plex browsing/fetching, Demucs stem separation & caching, and beat-map detection sit behind a plain HTTP/JSON + file-download API.
  - Moving it between localhost on the Mac and the home server next to Plex is purely a base-URL configuration change — no Python, PyTorch, or Demucs weights bundled inside the `.app`. When playing a track, the Mac engine caches the separated audio files locally on disk before playback begins so CoreAudio never blocks on the network.

## Desktop Milestone Plan (Plan of Record)

### Desktop M1 — Feature Parity with Current Web App in Native macOS App

- Scaffold `crates/drums-engine/` (Rust library) and `src-tauri/` (Tauri v2 macOS wrapper) in this repository without altering the static GitHub Pages `npm run build` output.
- Implement native CoreMIDI transport (`TauriCoreMidiTransport` implementing `MidiTransport`) stamping every incoming frame with `mach_absolute_time`, supporting raw MIDI events + SysEx so existing `MidiMessageParser`, `V51KitReader`, `MidiClockOut`, and `MidiClockIn` work unchanged.
- Implement native CoreAudio click clock (`TauriCoreAudioClock` implementing `ClockSource`) on the same `mach_absolute_time` timebase, initially targeting the macOS default output device with full feature parity vs. `WebAudioClock` (BPM, time signatures `3/4 | 4/4 | 5/4 | 6/8`, subdivisions `1–4`, downbeat accent, volume, mute, manual offset, diagnostics).
- Implement `src/platform/tauriPlatform.ts` (`PlatformServices` with `capabilities.kind: 'desktop'`), including native macOS sleep-assertion wake lock and `DrumSynth` for Take Simulation. Keep IndexedDB and `localStorage` for takes & settings initially (WKWebView supports both).
- Verify full parity in macOS WKWebView: live practice, scrolling hit strip, histograms, live & post-take notation, dynamics, session history, V51 kit sync, and live take simulation.

### Desktop M2 — Configurable Audio Output & Channel Routing for Click

- Enumerate CoreAudio output devices natively, including full physical playback channel counts (e.g., all 16 channels on Focusrite Scarlett 16i16 while macOS system audio stays Stereo) and live device connect/disconnect notifications.
- Add persistent per-device routing for the `click` bus in `drums-engine` (`AudioBusRouter` foundation): select output device + target channel(s) (stereo pair such as `Playback 3–4` or mono channel such as `Ch 3`), plus a per-bus **Test Tone** trigger to confirm meters in Focusrite Control 2.
- Expose a capability-gated Audio Output & Click Routing UI (e.g., `capabilities.multiChannelAudio`) so the web app stays clean while macOS gets native device + channel selection.

### Desktop M3 (Later) — Backing Tracks, Home-Server Plex, Drumless Stems & Optional Remote Tablet UI

- Expand `AudioBusRouter` into a full multi-bus CoreAudio mixer (`backingTrack`, `click`, optional `cue`, optional `stems`) running on one shared hardware clock, aligned to song beat maps.
- Add the location-independent `MediaStemService` HTTP client for browsing Plex, requesting/caching Demucs stems, and downloading audio locally prior to playback.
- Optionally add an `axum` HTTP/WebSocket endpoint around `drums-engine` so a tablet mounted on the drum kit can drive the Mac wirelessly via a `remotePlatform.ts` adapter.

## Why Native CoreAudio (Instead of the macOS "7.1 Surround" Browser Hack)

In Chrome on macOS, `AudioContext.destination.maxChannelCount` typically stays stuck at **`2`** even on a 16-channel interface unless you reconfigure the device in **Audio MIDI Setup → Configure Speakers** as a **7.1 Surround (8-channel)** speaker layout.

We intentionally reject that workaround for real multi-channel use because of its downsides:

- **Global side effects across macOS:** Every other app that respects system speaker layouts (Apple Music / Dolby Atmos, movies, video players, games) treats the Scarlett as a 7.1 rig — scattering dialogue/center to Ch 3, LFE to Ch 4, and surrounds to Ch 5–8 so normal stereo monitors miss audio.
- **Brittle browser behavior:** Changing `Audio MIDI Setup` requires restarting Chrome; calling `setSinkId()` after creating an `AudioContext` can leave `maxChannelCount` frozen at `2`; practical layouts cap out around 8 channels anyway.
- **Manual, desktop-only friction:** Does not apply to Android tablets (where Chrome generally exposes stereo `2 ch` only).

By contrast, native CoreAudio HAL access (the same API used by Logic Pro and Ableton Live) opens all **16 Scarlett 16i16 Playback channels** directly while leaving macOS system audio strictly **Stereo**.

## Target Multi-Channel Routing Design (`AudioBusRouter` + Focusrite Control 2)

### Single Interface / Shared Clock Rule

Always route **Click, Backing Tracks, Cue, and Stems** to **one** audio interface (the Scarlett 16i16). Splitting Click onto V51 USB Audio and Backing Track onto the Scarlett uses two independent hardware clocks and will drift out of sync.

### Logical App Buses (`AudioBusRouter`)

| Logical Bus          | Default Focusrite Target        | Notes                                                         |
| :------------------- | :------------------------------ | :------------------------------------------------------------ |
| `backingTrack`       | `Playback 1–2` (Stereo)         | Music / backing track (Desktop M3)                            |
| `click`              | `Playback 3–4` (or Mono `Ch 3`) | Metronome click isolated from room monitors & recordings (M2) |
| `cue` _(optional)_   | `Playback 5–6`                  | Count-in / verbal cues (Desktop M3)                           |
| `stems` _(optional)_ | `Playback 7–8`                  | Extracted drumless / individual stems (Desktop M3)            |

- Persist bus → channel mappings per audio device ID.
- Include a per-bus **Test Tone** button in Audio Settings to verify meters light up in Focusrite Control 2.
- Keep an automatic **stereo fallback** for Android tablets and laptop speakers (optional Split-Mono `Backing L / Click R` if ever needed).

### Focusrite Control 2 Mixer Setup

1. **Drummer Headphones Custom Mix (`Mixer` tab):** Combine Hardware Inputs (**V51 L/R**) + **Playback 1–2** (Backing Track) + **Playback 3–4** (Click) → independent hardware-DSP faders and mute for drums, music, and click.
2. **Main Monitors / Recording Mix (`Routing` tab):** Route **V51 L/R + Playback 1–2 only** (omit **Playback 3–4**) → zero click bleed in room monitors or recordings.
3. _(If sending mono Click to `Ch 3`, unlink the `Playback 3–4` stereo pair in Focusrite Control 2's Routing tab so `Ch 3` and `Ch 4` can be routed independently.)_

## Tradeoffs Summary

| Aspect                      | Browser Web App (GitHub Pages)      | macOS Desktop (`Tauri v2` + `drums-engine`)             | Optional Localhost/LAN WS (`axum`)           |
| :-------------------------- | :---------------------------------- | :------------------------------------------------------ | :------------------------------------------- |
| **Install & updates**       | Zero-install on GitHub Pages        | `.app` bundle (Rust toolchain + signing if distributed) | Extra daemon/LaunchAgent alongside browser   |
| **Android tablet support**  | Full (Web MIDI + stereo Web Audio)  | macOS only (keep web build for tablet)                  | Can remote-control Mac wirelessly over LAN   |
| **Scarlett 16i16 channels** | Stereo (`2 ch`) cleanly             | All **16 channels** natively (macOS stays Stereo)       | All **16 channels** natively via Mac engine  |
| **Clock / MIDI sync**       | Web Audio + Web MIDI timestamps     | Shared `mach_absolute_time` in one native process       | Exact stats on Mac; WS ping/pong for visuals |
| **CORS / ports / HTTPS**    | HTTPS required; Plex needs CORS/TLS | Zero open TCP ports; no CORS or mixed-content friction  | Needs origin check + pairing token (+ TLS)   |
| **Browser rendering**       | Chromium                            | WKWebView (test WebKit CSS/Canvas/VexFlow parity)       | Chromium                                     |
| **Media / Demucs (M3)**     | External helper / HTTPS home server | HTTP `MediaStemService` (home server or localhost)      | Same HTTP `MediaStemService`                 |
