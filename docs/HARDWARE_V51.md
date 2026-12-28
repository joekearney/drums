# Hardware Reference — Roland TD516 (V51 Module)

Empirical findings verified directly against the connected Roland V51 over USB-C using Web MIDI (Chromium on macOS arm64, 2026-12-28). Update this file whenever new pads, firmware settings, or MIDI behaviors are observed.

## Connection & Prerequisite Settings

- **USB-C Web MIDI Port Name:** `V51` | Manufacturer: `Roland` (appears as both input and output).
- **Required V51 setting for MIDI output:**
  - Press **`[SETUP]` → `SYSTEM MIDI` → `[F1] BASIC` → `MIDI Tx/Rx Sw = ON`**
  - *(Factory/default or altered state may have this `OFF`, in which case the port still enumerates as `connected` in Web MIDI but emits zero events.)*
- **Global MIDI Channel:** Channel **10** (zero-indexed status nibble `0x9` / `0xB` / `0xA`).
- **Active Sensing (`0xFE`):** Not observed during probes; parser still silently drops `0xFE` for compatibility with other Roland modules.
- **SysEx (`0xF0`):** Not required for standard pad/CC/clock monitoring (`requestMIDIAccess({ sysex: false })`).

## Observed Channel 10 Note Map (Probe Capture)

Note naming follows Roland convention where Middle C = `C4` (note `60`), so Kick `36` = `C2`.

| MIDI Note | Note Name | Observed Pad / Articulation | Default Group | Observed Vel Range | Default Included |
| :---: | :---: | :--- | :--- | :---: | :---: |
| `26` | D1 | Hi-Hat Edge (VH-14D stick) | `hihat-stick` | 36–93 | Yes |
| `28` | E1 | Cymbal / Aux Edge | `cymbals` | 115 | Yes |
| `36` | C2 | Kick | `kick` | 36–67 | Yes |
| `38` | D2 | Snare Head | `snare` | 4–118 | Yes |
| `40` | E2 | Snare Rim | `snare` | 78–117 | Yes |
| `43` | G2 | Tom 3 (Floor) | `toms` | 58–109 | Yes |
| `44` | G#2 | Hi-Hat Pedal (Foot Chick) | `hihat-foot` | 43–79 | **No** (toggleable) |
| `45` | A2 | Tom 2 | `toms` | 84–103 | Yes |
| `46` | A#2 | Hi-Hat Bow (VH-14D stick) | `hihat-stick` | 59–61 | Yes |
| `47` | B2 | Tom Mid / Rim | `toms` | 92 | Yes |
| `48` | C3 | Tom 1 | `toms` | 98–126 | Yes |
| `51` | D#3 | Ride Bow | `cymbals` | 70–77 | Yes |
| `52` | E3 | Crash 2 / China Edge | `cymbals` | 66 | Yes |
| `53` | F3 | Ride Bell | `cymbals` | 62–87 | Yes |
| `55` | G3 | Crash 1 / Splash Edge | `cymbals` | 102–127 | Yes |

### Additional Standard Roland V-Drums Notes (to include in M2 preset fallback)

- **Snare:** `37` (Cross-Stick), `23` (Brush)
- **Hi-Hat Stick:** `22` (Closed Edge), `42` (Closed Bow)
- **Toms:** `50` (High Tom), `41` (Low Floor Tom), `39`, `58`
- **Cymbals:** `49` (Crash 1 Bow), `57` (Crash 2 Bow), `59` (Ride Edge)

> **Hi-Hat note behavior (VH-14D):** Stick hits on the digital VH-14D emitted notes `26` (edge) and `46` (bow) rather than switching to `22`/`42` when closed; openness is carried continuously via `CC#4`. Foot chicks emit note `44`.

## Observed Control Changes (Channel 10)

| CC# | Observed Range | Meaning | App Handling |
| :---: | :---: | :--- | :--- |
| `4` | 0–109 | Hi-Hat Pedal Position (`0` = open, higher = closed) | Track latest value; attach to subsequent `NoteHitEvent.hiHatCc4` |
| `16` | 0–127 | Digital pad positional sensing / articulation | Logged in raw monitor; reserved for future analysis |
| `17` | 4–82 | Digital pad positional sensing / articulation | Logged in raw monitor |
| `18` | 0–127 | Digital pad positional sensing / articulation | Logged in raw monitor |
| `19` | 64–118 | Digital pad positional sensing / articulation | Logged in raw monitor |
| `80` | 32–96 | Digital pad auxiliary control | Logged in raw monitor |
| `81` | 36–46 | Digital pad auxiliary control | Logged in raw monitor |
| `83` | 64–100 | Digital pad auxiliary control | Logged in raw monitor |
| `88` | 13–127 | **Hi-Res Velocity Prefix (LSB)** | Combine with next Note-On (within 15 ms) into 14-bit `velocity14 = (vel7 << 7) \| lsb7` for future dynamics analysis (M7) |

## Poly Aftertouch (`0xAn`)

Observed `22` Poly Aftertouch messages on notes `26, 28, 46, 51, 52, 53, 55` (all `val=0`, digital cymbal/hi-hat touch/release/choke events).

- **Critical rule:** Never treat `0xAn` as a drum hit. Emit as `poly-aftertouch` only.

## Bidirectional MIDI Clock & Sync Behavior

Accessed via **`[SETUP]` → `SYSTEM MIDI` → `[F3] SYNC`**.

### 1. V51 as Clock Master (`Sync Mode = INTERNAL`, `Sync Out = ON`)

- **`Sync Mode` options:** Confirmed on hardware that the V51 has only `INTERNAL` and `EXTERNAL` (**no `AUTO` option**).
- Transmits `0xF8` (Timing Clock, 24 PPQN) continuously at very tight jitter:
  - Measured at ~120.72 BPM over 96 ticks: `mean = 20.69 ms`, **`stdDev = 0.49 ms`**, `min = 19.80 ms`, `max = 21.90 ms`.
- **Confirmed quirk (re-verified in M1 app):** Toggling the V51's **`CLICK`** button ON/OFF emits **zero** `Start (0xFA)`, `Continue (0xFB)`, `Stop (0xFC)`, or `SPP (0xF2)` messages — only a free-running `0xF8` BPM clock.
- **Revised strategy:** Primary mode is **`MidiClockOut` (`Sync Mode = EXTERNAL`)** so beat phase is exact over pure MIDI with zero calibration and no audio-based or musician-learned sync. `MidiClockIn` (M6) will show live BPM only when `0xF8` arrives without `0xFA`.

### 2. Webapp as Clock Master (`Sync Mode = EXTERNAL`)

- Browser sending lookahead `0xFA` (Start), `0xF8` (24 PPQN), and `0xFC` (Stop) cleanly starts, stops, and updates the V51 click tempo.
- **Quirk:** The V51's `CLICK` button must be armed first before the webapp Start/Stop buttons take effect. Tempo cannot be changed from the V51 knob while in `EXTERNAL` mode.
- In `Sync Mode = INTERNAL`, outgoing `0xFA`/`0xF8` from the webapp is ignored (expected).
- **Planned auto-switching (M3):** Opt-in `RolandV51SyncAdapter` (behind vendor-neutral `HardwareSyncAdapter`) will switch `Sync Mode` to `EXTERNAL` via Roland SysEx `DT1` when the click starts and restore `INTERNAL` on click stop or tab exit (`pagehide` / `beforeunload`).

### 3. GM Metronome Notes (Ruled Out)

- Sending Ch10 Note `33` (GM Metronome Click) and Note `34` (GM Metronome Bell) triggered **tom** and **tom-rim** kit sounds respectively — **not** internal click sounds. Do not use Notes 33/34 for click output.

### 4. SysEx Reference (Pending Official PDF Lookup)

- Official documentation: <https://www.roland.com/global/support/by_product/v51/owners_manuals/> (`[English] V51 MIDI Implementation [PDF]`).
- Before enabling any `DT1` write (requiring `requestMIDIAccess({ sysex: true })`), we will confirm and verify **read-only via `RQ1` first**:
  - Exact V51 **Model ID** bytes (also cross-checked with Universal MIDI Identity Inquiry `F0 7E 7F 06 01 F7`).
  - Exact 4-byte Parameter Address and value encoding for **`Sync Mode`** (`INTERNAL` / `EXTERNAL`).
  - Optional: active kit **pad-slot → MIDI note table** addresses for a future `HardwareKitReader`.
