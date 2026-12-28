# Hardware Reference — Roland TD516 (V51 Module)

Empirical findings verified directly against the connected Roland V51 over USB-C using Web MIDI (Chromium on macOS arm64, 2026-12-28) and cross-checked with Roland's official **V51 MIDI Implementation (Version 2.00, Nov. 11, 2025)**. Keep the vendor PDF local (`docs/*.pdf` is gitignored); record verified facts here.

## Connection & Required Settings (`[SETUP] → SYSTEM MIDI → [F1] BASIC`)

- **USB-C Web MIDI Port Name:** `V51` | Manufacturer: `Roland` (appears as both input and output).
- **`[SETUP] → USB AUDIO → Driver Mode`:** *(requires power cycle after changing)*
  - **`GENERIC`** — class-compliant USB MIDI + 2-ch stereo USB Audio. Works plug-and-play on **both macOS and Android** with zero downsides for this webapp.
  - **`VENDOR`** — enables 32-ch multitrack USB Audio + Roland's desktop V51 Editor, requires Roland's macOS/Windows driver, and **does not enumerate on Android**.
- **`MIDI Tx/Rx Sw`:** **`ON`** _(required for pad notes, CCs, clock, and SysEx; if `OFF`, the port still enumerates as `connected` in Web MIDI but emits/receives nothing)._
- **`Device ID`:** **`17`** (`10H`, default; range `17–32` / `10H–1FH`, broadcast `7FH`).
- **`Receive Exclusive`:** **`ON`** _(Roland's SysEx Rx switch — required for Universal Identity Inquiry and read-only `RQ1` kit queries)._
- **`Tx Edit Data`:** Optional (`OFF` is fine for `RQ1` queries, which still return `DT1` replies; set `ON` if you want the V51 to broadcast `DT1` live whenever parameters are edited on the module).
- **Global MIDI Channel:** Channel **10** (zero-indexed status nibble `0x9` / `0xB` / `0xA`).
- **Active Sensing (`0xFE`):** Transmitted by V51 roughly every **250 ms**. If received _by_ the V51, arms a ~500 ms watchdog triggering All Sounds Off / Reset All Controllers. Our parser silently drops incoming `0xFE`.

## Observed Channel 10 Note Map (Probe Capture)

Note naming follows Roland convention where Middle C = `C4` (note `60`), so Kick `36` = `C2`.

| MIDI Note | Note Name | Observed Pad / Articulation | Default Group | Observed Vel Range |  Default Included   |
| :-------: | :-------: | :-------------------------- | :------------ | :----------------: | :-----------------: |
|   `26`    |    D1     | Hi-Hat Edge (VH-14D stick)  | `hihat-stick` |       36–93        |         Yes         |
|   `28`    |    E1     | Cymbal / Aux Edge           | `cymbals`     |        115         |         Yes         |
|   `36`    |    C2     | Kick                        | `kick`        |       36–67        |         Yes         |
|   `38`    |    D2     | Snare Head                  | `snare`       |       4–118        |         Yes         |
|   `40`    |    E2     | Snare Rim                   | `snare`       |       78–117       |         Yes         |
|   `43`    |    G2     | Tom 3 (Floor)               | `toms`        |       58–109       |         Yes         |
|   `44`    |    G#2    | Hi-Hat Pedal (Foot Chick)   | `hihat-foot`  |       43–79        | **No** (toggleable) |
|   `45`    |    A2     | Tom 2                       | `toms`        |       84–103       |         Yes         |
|   `46`    |    A#2    | Hi-Hat Bow (VH-14D stick)   | `hihat-stick` |       59–61        |         Yes         |
|   `47`    |    B2     | Tom Mid / Rim               | `toms`        |         92         |         Yes         |
|   `48`    |    C3     | Tom 1                       | `toms`        |       98–126       |         Yes         |
|   `51`    |    D#3    | Ride Bow                    | `cymbals`     |       70–77        |         Yes         |
|   `52`    |    E3     | Crash 2 / China Edge        | `cymbals`     |         66         |         Yes         |
|   `53`    |    F3     | Ride Bell                   | `cymbals`     |       62–87        |         Yes         |
|   `55`    |    G3     | Crash 1 / Splash Edge       | `cymbals`     |      102–127       |         Yes         |

### Additional Standard Roland V-Drums Notes (M2 Preset Fallback)

- **Snare:** `37` (Cross-Stick), `23` (Brush)
- **Hi-Hat Stick:** `22` (Closed Edge), `42` (Closed Bow)
- **Toms:** `50` (High Tom), `41` (Low Floor Tom), `39`, `58`
- **Cymbals:** `49` (Crash 1 Bow), `57` (Crash 2 Bow), `59` (Ride Edge)

## Channel Message Behavior & Firmware Quirks (MIDI Implementation v2.00)

- **Note Off (`0x8n`):** Always transmitted with fixed velocity `64` (`40H`) after per-pad `Gate Time` (`0.1–8.0 s`).
- **Snare articulations:** Emits distinct configurable notes for Head, Rim, Brush, Cross-Stick, Strainer Throw On/Off, and Strainer Throw-Off Head/Rim/XStick/Brush.
- **Hi-Hat switching (VH-14D):** Open (`46`/`26`) ↔ Closed (`42`/`22`) switches at `[SETUP] → SYSTEM MIDI → CONTROL → Hi-Hat Note# Border` based on `CC#4`. Foot chicks emit note `44`.
- **Polyphonic Key Pressure (`0xAn`):** Emitted for rim chokes (`7FH` press / `00H` release) and digital pad continuous choke / hand-touch (`7FH..00H` on CY-18DR, VH-14D). Probe captured 22 messages (`val=0`) on notes `26, 28, 46, 51, 52, 53, 55`. **Critical rule:** Never treat `0xAn` as a drum hit.
- **Control Changes (transmitted immediately before Note-On):**
  - `CC#4` (`0–109` observed): Hi-Hat Pedal Position (`0` = open, higher = closed). Track latest value and attach to `NoteHitEvent.hiHatCc4`.
  - `CC#1, 2, 11, 16–19, 80–83`: Configurable pedal, snare strainer, and digital pad positional sensing (strike position center→edge / left→right). Logged in raw monitor.
  - `CC#88` (`00H–7FH`): **High Resolution Velocity Prefix (LSB)** sent before Note-On (vel `1–126`) on digital pads. Combine into `velocity14 = (vel7 << 7) | lsb7` for future dynamics analysis (M7). **Parser quirk (p. 3):** Any pending `CC#88` is reset if a **`Note Off`** arrives immediately after on the same channel _(implemented in `src/core/midi/parser.ts` in M2)_.

## Bidirectional MIDI Clock & Sync Behavior

Accessed via **`[SETUP]` → `SYSTEM MIDI` → `[F3] SYNC`**. Official MIDI Implementation Chart (v2.00, pp. 4, 7, 52–53):

| Message                 |      Transmitted      |          Recognized          | Notes                                                                         |
| :---------------------- | :-------------------: | :--------------------------: | :---------------------------------------------------------------------------- |
| **`0xF8` Timing Clock** | Yes (`Sync Out = ON`) | Yes (`Sync Mode = EXTERNAL`) | Applies to tempo while song is stopped                                        |
| **`0xFA` Start**        |    **No** (never)     | Yes (`Sync Mode = EXTERNAL`) | Resets click playback while song is stopped; does **not** start song playback |
| **`0xFC` Stop**         |        **No**         |            **No**            | Neither transmitted nor recognized                                            |

### 1. V51 as Clock Master (`Sync Mode = INTERNAL`, `Sync Out = ON`)

- **`Sync Mode` options:** Confirmed on hardware that the V51 has only `INTERNAL` and `EXTERNAL` (**no `AUTO` option**).
- Transmits `0xF8` (24 PPQN) continuously at very tight jitter:
  - Measured at ~120.72 BPM over 96 ticks: `mean = 20.69 ms`, **`stdDev = 0.49 ms`**, `min = 19.80 ms`, `max = 21.90 ms`.
- Toggling the V51 **`CLICK`** button emits **zero** `0xFA`/`0xFC` messages (free-running `0xF8` BPM clock only). Under our pure-MIDI, zero-calibration design, `MidiClockIn` (M6) shows live BPM only when `0xF8` arrives without `0xFA`.

### 2. Webapp as Clock Master (`Sync Mode = EXTERNAL` — optional M6 mode)

- Normal operation leaves the V51 in **`Sync Mode = INTERNAL`** using **`WebAudioClock`** (M3 default) so there is zero V51 menu switching.
- When opting into **`MidiClockOut`** (M6), browser sending lookahead `0xFA` (Start) + `0xF8` (24 PPQN) cleanly resets/locks the V51 click phase and controls tempo.
- **Quirks:** The V51's `CLICK` button must be armed first; tempo cannot be changed from the V51 knob while in `EXTERNAL` mode.
- **SysEx limitation confirmed:** **`Sync Mode` and `Click Switch` are NOT in the SysEx Parameter Address Map.** `[Setup]` (`01 00 00 00`) only contains `Output`, `Control` (Trig Bank #), `Click` (Sound / Pan / Level only), and `Misc` (USB/Mix gains & display).

### 3. GM Metronome Notes (Ruled Out)

- Sending Ch10 Note `33` (GM Metronome Click) and Note `34` (GM Metronome Bell) triggered **tom** and **tom-rim** kit sounds respectively — **not** click sounds.

## Verified SysEx Protocol & Parameter Address Map (`RQ1` Kit Reader)

Requires `requestMIDIAccess({ sysex: true })`, **standalone Chrome/Edge/Brave** (embedded webviews may drop SysEx frames even when permission resolves), and `Receive Exclusive = ON` on the V51.

### Framing & Identity

- **Manufacturer ID:** `41H` (Roland) | **Default Device ID:** `10H` (`17`, broadcast `7FH`) | **Model ID:** **`01H 06H 01H`** (3 bytes)
- **Commands:** `11H` (`RQ1` read-only request), `12H` (`DT1` data reply / write)
- **Checksum:** `(128 - (sum(addr + dataOrSize) % 128)) % 128` (returns `0` when remainder is `0`)
- **Multi-nibble fields (`#`):** Encoded as 4-bit nibbles (`0a 0b` = `a*16 + b`, or 4 nibbles `0a 0b 0c 0d`). Packets >256 bytes must be split with ≥20 ms spacing.
- **Universal Identity Request:** `F0 7E 7F 06 01 F7` (or `dev = 10H`)
- **Verified Live Identity Reply (2026-12-28):**
  `F0 7E 10 06 02 41 01 06 02 00 00 02 01 00 F7`
  _(Family `01 06`, Member `02 00`, Firmware `00 02 01 00` = v2.01 — vs PDF v2.00 example `00 02 00 00`.)_
- **Verified Live `RQ1` Round-Trip (11 ms):**
  - TX: `F0 41 10 01 06 01 11 00 00 00 00 00 00 00 04 7C F7` (`[Current]` Kit #)
  - RX: `F0 41 10 01 06 01 12 00 00 00 00 00 00 07 01 78 F7` (`0x0071` = `113` → Kit `#114`)
  - **Quirk observed:** Two identical `DT1` RX frames arrived at the same timestamp (`+02:13.910`). `V51KitReader` deduplicates incoming `DT1` frames by writing payloads into the target buffer by `(dt1AddrLinear - baseAddrLinear)`.

### Key Read-Only Addresses (Kit & Pad Note Discovery)

- **`[Current]`** (`00 00 00 00`, size `00 00 00 04`): `KitNum` (`0..199` = Kit `1–200`, 4 nibbles).
- **Kit Base Address:** `04 00 00 00 + kitIndex × 00 04 00 00` in **7-bit Roland address arithmetic** (Kit 1 = `04 00 00 00`, Kit 2 = `04 04 00 00`, …, Kit 200 = `0A 1C 00 00`).
- **`[KitCommon]`** (`KitBase + 00 00 00`):
  - `00 00..00 0F`: Kit Name (16 ASCII bytes)
  - `00 6C..00 6F`: Kit Tempo (`200..2600` = `20.0..260.0` BPM, 4 nibbles)
- **`[KitMidi]`** (`KitBase + 00 02 00`, total size `00 00 01 54` = **212 bytes** in 7-bit address math: 156 note bytes + 28 gate time bytes + 28 channel bytes):
  - **Pad MIDI Note Numbers (`00 00..01 1B`, 39 slots × 4 nibbles = 156 bytes, `0–127` or `128 = OFF`):**
    - `00 00` Kick | `00 04` Snare Head | `00 08` Snare Rim | `00 0C` Snare Brush | `00 10` Snare XStick
    - `00 14` Snare Throw On | `00 18` Snare Throw Off | `00 1C` Throw Off Head | `00 20` Throw Off Rim | `00 24` Throw Off XStick | `00 28` Throw Off Brush
    - `00 2C..00 48` Tom 1–4 Head/Rim
    - `00 4C` Hi-Hat Open Head | `00 50` Hi-Hat Open Rim | `00 54` Hi-Hat Close Head | `00 58` Hi-Hat Close Rim | `00 5C` Hi-Hat Closed Pedal
    - `00 60..00 64` Crash 1 Head/Rim | `00 68..00 6C` Crash 2 Head/Rim
    - `00 70` Ride Head | `00 74` Ride Rim | `00 78` Ride Bell
    - `00 7C..01 18` Aux 1–4 Head/Rim
  - **Per-Pad MIDI Channels (`01 38..01 53`, 1 byte each, `0–15` = Ch `1–16`, `16` = GLOBAL):**
    - 28 slots in order: Kick, Snare H/R, Tom 1–4 H/R, HH H/R, Crash 1–2 H/R, Ride H/R/B, Aux 1–4 H/R.
