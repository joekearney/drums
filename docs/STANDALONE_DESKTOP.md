# Standalone Desktop App & Multi-Channel Audio Routing

> **Status:** Deferred (post-v1 / M9+). v1 (M0–M6) stays a zero-install static browser SPA served via GitHub Pages (see [docs/DEPLOYMENT.md](DEPLOYMENT.md)) and works on both desktop Chromium and Android tablets.

## Motivation & When to Revisit

A standalone desktop wrapper becomes worthwhile once the project needs capabilities that browsers intentionally restrict:

1. **Native multi-channel audio output** — routing Click, Backing Tracks, Cue, and extracted Stems to discrete channels of a **Focusrite Scarlett 16i16 (4th Gen)** (up to 16 playback channels) without changing global macOS speaker settings.
2. **Local GPU stem extraction** (e.g., Demucs) for drumless backing tracks without running a separate helper server.
3. **Direct local Plex streaming** without HTTPS mixed-content or CORS friction.

### Runtime Choice: Tauri + Native CoreAudio (Not Plain Electron)

- **Plain Electron (Chromium Web Audio only) does not solve multi-channel routing:** Electron's renderer uses the same Chromium Web Audio stack and hits the exact same macOS CoreAudio / `Audio MIDI Setup` limitations.
- **Recommended architecture when ready:** **Tauri** wrapping the existing React/TypeScript frontend, paired with a thin **Rust native audio engine** over **CoreAudio** (`cpal` / `coreaudio-rs`). *(Electron + a native C++ CoreAudio addon is the equivalent heavier alternative.)*
- **Why our current architecture stays ready:** Because `src/core/timing`, `src/core/kit`, and `src/ui/` are decoupled from concrete I/O adapters (`ClockSource`, `MidiTransport`, future `AudioBusRouter`), a desktop build swaps only the thin audio/MIDI backend adapter over IPC — zero rewrites to timing math, kit resolution, or UI components.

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

| Logical Bus | Default Focusrite Target | Notes |
| :--- | :--- | :--- |
| `backingTrack` | `Playback 1–2` (Stereo) | Music / backing track (M9) |
| `click` | `Playback 3–4` (or Mono `Ch 3`) | Metronome click isolated from room monitors & recordings |
| `cue` *(optional)* | `Playback 5–6` | Count-in / verbal cues |
| `stems` *(optional)* | `Playback 7–8` | Extracted drumless / individual stems (M9) |

- Persist bus → channel mappings per audio device ID.
- Include a per-bus **Test Tone** button in Audio Settings to verify meters light up in Focusrite Control 2.
- Keep an automatic **stereo fallback** for Android tablets and laptop speakers (optional Split-Mono `Backing L / Click R` if ever needed).

### Focusrite Control 2 Mixer Setup

1. **Drummer Headphones Custom Mix (`Mixer` tab):** Combine Hardware Inputs (**V51 L/R**) + **Playback 1–2** (Backing Track) + **Playback 3–4** (Click) → independent hardware-DSP faders and mute for drums, music, and click.
2. **Main Monitors / Recording Mix (`Routing` tab):** Route **V51 L/R + Playback 1–2 only** (omit **Playback 3–4**) → zero click bleed in room monitors or recordings.
3. *(If sending mono Click to `Ch 3`, unlink the `Playback 3–4` stereo pair in Focusrite Control 2's Routing tab so `Ch 3` and `Ch 4` can be routed independently.)*

## Tradeoffs Summary

| Aspect | Browser Web App (v1) | Standalone Desktop (Tauri + Native Audio) |
| :--- | :--- | :--- |
| **Install & updates** | Zero-install on GitHub Pages | Per-OS builds & signing |
| **Android tablet support** | Full (Web MIDI + stereo Web Audio) | Desktop only (keep browser build for tablet) |
| **Scarlett 16i16 channels** | Stereo (`2 ch`) cleanly | All **16 channels** natively (macOS stays Stereo) |
| **Audio engine complexity** | Simple Web Audio | Rust/C++ CoreAudio mixer + IPC |
| **Local Plex & Demucs** | Needs HTTPS/CORS or external helper | Direct local access & GPU stems possible |
