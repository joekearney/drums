# Architecture & Module Boundaries

The codebase is organized into strictly layered, independently testable modules. One-way dependencies are enforced by ESLint (`eslint.config.js`).

## Dependency Graph

```mermaid
flowchart TD
    UI["src/ui (React + Tailwind + Canvas/SVG Charts)"]
    App["src/app (Session Controller & State Hooks)"]
    MIDI["src/core/midi (Web MIDI Adapter & Parser)"]
    Kit["src/core/kit (Profiles, V51 Preset, MIDI Learn)"]
    Clock["src/core/clock (ClockSource: WebAudio / MidiOut / MidiIn)"]
    Timing["src/core/timing (Pure Quantizer, Auto-Subdiv, Histograms & Stats)"]
    Storage["src/core/storage (StorageRepository: IndexedDB + LocalStorage + JSON)"]

    UI --> App
    App --> MIDI
    App --> Kit
    App --> Clock
    App --> Timing
    App --> Storage
    Kit -.->|types only| MIDI
    Clock -.->|MIDI I/O| MIDI
    Timing -.->|pure TS, zero browser APIs| Kit
```

## Enforced ESLint Boundaries

| Layer | May Import | Forbidden |
| :--- | :--- | :--- |
| `src/core/timing/**` | Pure TS utilities, `src/core/kit` types | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `core/midi/**`, `core/clock/**`, `core/storage/**`, browser globals (`window`, `document`, `navigator`, `AudioContext`, `indexedDB`, `localStorage`) |
| `src/core/kit/**` | Pure TS utilities, `src/core/midi` types | `react`, `react-dom`, `src/ui/**`, `src/app/**`, `core/clock/**`, `core/timing/**`, `core/storage/**` |
| `src/core/midi/**` | Browser Web MIDI types (isolated in `webMidiTransport.ts`) | `react`, `react-dom`, `src/ui/**`, `src/app/**` |
| `src/core/clock/**` | `core/midi` interfaces, Web Audio API (isolated in `webAudioClock.ts`) | `react`, `react-dom`, `src/ui/**`, `src/app/**` |
| `src/core/storage/**` | Pure schemas, IndexedDB/`localStorage` (isolated in adapter files) | `react`, `react-dom`, `src/ui/**`, `src/app/**` |
| `src/app/**` | All `src/core/*` modules, React hooks | Direct DOM rendering |
| `src/ui/**` | `src/app/` hooks, public types/constants from `src/core/*/index.ts` | Concrete I/O adapters (`webMidiTransport`, `indexedDb*`, `webAudioClock`) |

## Module Contracts

### `src/core/midi` (Implemented in M1)

- `MidiTransport`: hardware-agnostic transport interface implemented by `WebMidiTransport` and `MockMidiTransport`.
  - `connect() / disconnect()`
  - `getState() / getError()`
  - `getInputs() / getOutputs()`
  - `setEnabledInputIds(ids: ReadonlySet<string> | null)` (`null` = all inputs)
  - `send(outputId: string, bytes: readonly number[] | Uint8Array, timestampMs?: number)`
  - `subscribeEvents(cb) / subscribeState(cb)`
- `MidiMessageParser`: stateful per-`(portId, channel)` parser that converts `RawMidiFrame` into normalized `MidiEvent`:
  - `note-hit`: includes `velocity7`, `velocity14` (pairing preceding `CC#88` LSB if within 15 ms), and latest `hiHatCc4`.
  - `note-off`, `cc`, `poly-aftertouch`, `clock-tick` (`0xF8`), `transport` (`0xFA`/`0xFB`/`0xFC`), `other`.
  - Silently drops Active Sensing (`0xFE`) and never emits `poly-aftertouch` or `vel === 0` Note-On as `note-hit`.

### `src/core/kit` (Planned — M2)

- Hierarchical resolution: `MidiNote → PadArticulation { id, label, groupId, defaultIncluded } → InstrumentGroup`.
- Groups: `snare | kick | hihat-stick | hihat-foot | toms | cymbals | other`.
- Built-in presets: `roland-v51-td516` and `general-midi-drums`; `hihat-foot` defaults to `defaultIncluded: false`.
- `MidiLearnController`: captures next pad hit to bind/remap a MIDI note to an articulation (persisted in `localStorage` for custom pads/kits).
- Optional pluggable `HardwareKitReader` interface: clean hook point for querying a module's active kit pad-to-note map over SysEx `RQ1` without coupling kit resolution to any vendor.

### `src/core/clock` (Planned — M3 & M6)

- `ClockSource`:
  - `start() / stop() / setBpm(bpm)`
  - `getBeatAtTimestamp(tsMs: number): BeatSnapshot`
  - `onBeat(cb) / onBpmChange(cb)`
- `HardwareSyncAdapter` (M3 — pluggable, vendor-neutral):
  - `id`, `matchesDevice(portInfo, identityReply?)`, `prepareExternalSync(transport, outputId)`, `restoreInternalSync(transport, outputId)`
  - `NoopHardwareSyncAdapter` (default for generic kits).
  - `RolandV51SyncAdapter` (opt-in, requires Web MIDI `sysex: true`): identifies V51 via port match / Universal MIDI Identity Inquiry (`F0 7E 7F 06 01 F7`), sends Roland `DT1` to switch to `EXTERNAL` when the click starts, and restores `INTERNAL` on click stop, `pagehide`, and `beforeunload`.
- Clock implementations:
  - `MidiClockOut` (M3 — primary): lookahead `0xFA`/`0xF8`/`0xFC` for `EXTERNAL` sync — pure MIDI, exact Beat-1 phase, zero audio latency, zero calibration phase.
  - `WebAudioClock` (M6): lookahead Web Audio click scheduler for kits without MIDI Clock In and future M9 backing tracks; uses Chrome's built-in `AudioContext.baseLatency + outputLatency` automatically (no calibration wizard; optional manual `ms` tweak in Settings only).
  - `MidiClockIn` (M6): strictly standard MIDI 1.0 (`0xFA` Start + `0xF8` 24 PPQN + `0xFC` Stop); reports live BPM only if `0xF8` arrives without `0xFA`.

### `src/core/timing` (Planned — M4)

- Input: raw beat-relative hits (`timestampMs`, `beatPosition`, `bpmAtHit`, `midiNote`, `velocity7`, `velocity14`, `hiHatCc4`).
- Auto-subdivision: compares Straight (`4`/beat) vs Triplet (`3` or `6`/beat) using RMS error with a mild Straight prior; manual override supports `1 | 2 | 3 | 4 | 6`.
- Output:
  - `TimingStats`: `count`, `meanMs`, `stdDevMs`, `medianMs`, `iqrMs`, `pctWithin10ms`, `pctWithin20ms`, `outlierCount` (plus `% of subdivision`).
  - `HistogramData`: symmetric bins centered at `0` (Early ← `0` → Late).
  - `DriftPoint[]`: per-bar `{ barIndex, meanMs, stdDevMs, count }`.

### `src/core/storage` (Planned — M5)

- `StorageRepository` interface (swappable later with `GoogleDriveStorageRepository` in M8).
- **IndexedDB** (`IndexedDbSessionStore`): stores saved takes using a compact, versioned **columnar JSON schema**:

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

- **`localStorage`** (`LocalStorageSettingsStore`): active kit profile, custom remappings, per-device latency calibration offset, default subdivision mode, group visibility toggles.
- **JSON Export / Import**: uses the exact same `schemaVersion: 1` payload format.

### `src/ui/charts` (Planned — M4 & M5)

- `HitStripCanvas`: HTML5 `<canvas>` driven by `requestAnimationFrame` for 60 fps scrolling feedback.
- `TimingHistogramSvg` & `DriftTimelineSvg`: purpose-built React SVG components accepting pure `HistogramData` / `DriftPoint[]` props.
