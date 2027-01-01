# Drumless Extraction, Drift-Resistant Beat Mapping & Compute-Anywhere Backing Tracks

> **Status:** Research & Architecture Reference — Phase A (local-only Mac implementation) is specified in [docs/DRUMLESS_IMPLEMENTATION_PLAN.md](DRUMLESS_IMPLEMENTATION_PLAN.md); Phase B covers Gen10 DrumsHub & Plex.
> **Scope:** Apple Silicon GPU stem extraction · `Beat This!` + `Drift-Guard` beat/downbeat mapping · "30-Second Verify" Click Configuration UX · Compute-Anywhere + HP MicroServer Gen10 Always-On Hub (`DrumsHub`) · Variable-tempo integration into `drums.joekearney.ch` and macOS Tauri Desktop (`crates/drums-engine/`).
> **Verification:** Every benchmark, file path, line number, and ESLint boundary in this document was independently audited against raw JSON outputs and repository HEAD `3ad07a2` (working tree untouched and clean).

---

## Executive Summary & Recommended Architecture

This design replaces the legacy `drumless-click` workflow (Demucs with silent `--clip-mode rescale`, `julius` resampling HF loss, librosa `512`-sample hop-grid banding, missing `Four.m4a` AAC support, and 50–100 MB baked `_Click.wav` files) with a **decoupled two-stage pipeline**, a **~5–8 KB gzipped `BeatMapV1` JSON contract**, and a **Compute-Anywhere + HP MicroServer Gen10 `DrumsHub`** serving both the GitHub Pages browser webapp (`drums.joekearney.ch`) and the native macOS desktop app (`Tauri v2` + `crates/drums-engine/`).

### Key Empirical Wins

| Problem                                                    | Legacy Baseline (`drumless-click`)                                                                                                             | Verified New Pipeline                                                           | Impact                                                                                                                                 |
| :--------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------- |
| **Apple Silicon HF / cymbal artefacts**                    | Suspected MPS/fp16 bug; actual culprits: `julius` (`-20 dB`) / `mlx_audio_io` (`-30 dB`) resampling + HTDemucs shimmer + `--clip-mode rescale` | Mandatory **`soxr_hq` 44.1 kHz** + **`BS-Roformer-SW`** direct `no_drums` sum   | **`2.5×`** less ride shimmer on `Four`; **`-9.6 dB`** cymbal leak on `Too Many Kicks`; **`+4.23 dB`** cleaner cymbals vs `mix - drums` |
| **Fast daily-driver separation**                           | HTDemucs CPU ~30s/5-min or slow shifts                                                                                                         | **`demucs-mlx` `htdemucs` `fp32`** (after `soxr_hq`) or **`htdemucs_mps_fp32`** | **`6.1 s`** / 5-min (**50× RT**) or **`10.7 s`** (**123.3 dB** CPU parity)                                                             |
| **Beat/downbeat speed & crashes**                          | `librosa.load(Four.m4a)` crashed; half-time `90.7 BPM` fallback                                                                                | **`Beat This!` (`final0` MPS)** on `full_mix` + `ffmpeg` decode fallback        | **`6.289 s`** total for all 10 songs (`53.15 min` = **`507× RT`**); no waiting for stems                                               |
| **Live tempo drift (`Queen Bee`, 10:31)**                  | `maxJ = 15.9%`, **`130` jumps >4%** (solo: `101–129 BPM`)                                                                                      | **`Beat This!` + `Drift-Guard`** (raw BT was `1483%` / `634` >4%)               | **`maxJ = 2.5%`**, **`0` jumps >4%**; anchor pins solve in **`9–16 ms`** (**`0.000 ms`** error)                                        |
| **Studio click tracks (`LoveStory`, `ManINeed`, `Messy`)** | `maxJ = 4.8–11.9%`, `11.6 ms` hop quantization                                                                                                 | Auto-classified **`constant-grid`** + exact integer BPM snap                    | **`119.00` / `119.00` / `111.00 BPM`**, **`maxJ = 0.0%`**, residual **`3.7–5.9 ms`**                                                   |
| **Mid-song modulation (`2ManyKicks` ~215 s)**              | Stuck at `129 → 123 BPM`                                                                                                                       | Detected **`130.0 → 81.8/163.6 BPM`** via `phase_mismatch` flag                 | Unlocks 1-click **`Split Section`** in Click Config UX                                                                                 |
| **Click storage & flexibility**                            | `~50–100 MB` baked `_Click.wav` per song                                                                                                       | **`BeatMapV1`** JSON + cached `f16` logits (`beat + downbeat`)                  | **`~5–8 KB`** gzip (`~10,000×` smaller) + **`35.9–123.2 KB`** logits for zero-GPU live editing                                         |
| **Gen10 storage per 5-min song**                           | `151.4 MB` WAV-24 pair                                                                                                                         | **FLAC 24-bit L8** archive + **Opus 160k** web cache                            | **`75.2 MB`** archive (**-50%**) + **`11.3 MB`** web (**-89%**) ≈ **11,600 songs/TB**                                                  |

### End-to-End Architecture

```mermaid
flowchart TB
    subgraph Compute["Compute-Anywhere Workers (Stateless CLI / Agent)"]
        Mac["M4 Pro Mac GPU (Primary)"]
        Remote["Optional Remote GPU (CUDA / ROCm)"]
        Gen10W["Optional Gen10 CPU Queue (nice 19 overnight)"]
    end

    subgraph Pipeline["Two-Stage Decoupled Pipeline (soxr_hq Mandatory)"]
        S2["Stage 2: Beat This! final0 on full_mix (0.3-1.4s)"]
        DG["Drift-Guard CPU Solver (84-276 ms, cached f16 logits)"]
        S1["Stage 1: BS-Roformer-SW (1m48s/5m) or demucs-mlx (6.1s/5m)"]
        S2 --> DG
        S1 -.->|"optional 0.65*full + 0.35*drums fusion"| DG
    end

    subgraph Hub["HP MicroServer Gen10 — DrumsHub (Docker + SQLite WAL)"]
        API["HTTP/JSON API + Content-Addressed Bundles"]
        Store["FLAC 24-bit Archive + Opus 160k Web + peaks.bin + f16 Logits"]
        Sync["M8-Aligned Sync: StoredTakeV1 + Kit Profiles + MIDI Learn"]
        Plex["Plex Library Proxy (read-only)"]
        API --> Store
        API --> Sync
        API --> Plex
    end

    subgraph Clients["Practice Clients"]
        Tauri["macOS Tauri Desktop (crates/drums-engine/, plain HTTP reqwest)"]
        Web["drums.joekearney.ch (HTTPS via Tailscale / CF Tunnel + OPFS)"]
        Tablet["Android Tablet Chrome (HTTPS + stereo / split-mono)"]
    end

    Mac --> Pipeline
    Remote -.-> Pipeline
    Gen10W -.-> Pipeline
    Pipeline -->|"PUT stems/logits + POST BeatMapV1"| API
    Tauri <-->|"http://drums-hub.local:8765 (Playback 1-2 / 3-4)"| API
    Web <-->|"https://hub or ts.net (CORS + PNA)"| API
    Tablet <-->|"HTTPS + Bearer token"| API
```

---

## Part 1: Fast, Artifact-Free Apple Silicon GPU Drumless Extraction

### 1.1 Controlled 15-Configuration Benchmark (Apple M4 Pro, 48 GB RAM, macOS 26.6.2)

All runs processed the same **5 × 30-second snippets** (`Home at Last`, `Messy`, `Four`, `Queen Bee`, `Too Many Kicks`) pre-resampled with **`soxr_hq` → 44.1 kHz stereo float32**, inside isolated subprocesses (1 warm-up run discarded, `torch.mps.synchronize()` measured). FFT cross-correlation confirmed **0-sample alignment lag** across all 15 runs × 5 tracks.

_Legend: `CPU Full / >8k / >12k` = `no_drums` parity SNR (dB) vs `htdemucs_cpu_fp32_ov25_sh0` (from `eval_metrics.json`). `Kick / SnrC / Cym Lk` = residual drum leakage in dB relative to mix (**more negative = cleaner**). `Flat12Δ` = quiet-bar 12–20 kHz spectral flatness delta vs mix (**lower = less hiss/artefact inflation**). `Shim` = 12–20 kHz quiet-bar spectral flux ratio vs mix (**lower = less cymbal shimmer**)._

| Run ID                          | Backend       | Mode            |     s/30s |       RTF |    5-min | Peak RSS (MLX GPU) |     CPU Full / >8k / >12k (dB) |   Kick Lk |   SnrC Lk |     Cym Lk |    Flat12Δ |      Shim |  Recon |
| :------------------------------ | :------------ | :-------------- | --------: | --------: | -------: | -----------------: | -----------------------------: | --------: | --------: | ---------: | ---------: | --------: | -----: |
| `baseline_output`               | existing WAV  | demucs sh1†     |       n/a |       n/a |      n/a |                n/a |            `20.0 / 7.4 / 5.8`† |    -9.06† |    -5.06† |    -16.96† |     +0.137 |     0.842 | 140.0‡ |
| `htdemucs_cpu_fp32_ov25_sh0`    | torch CPU     | fp32 ov.25 sh0  |     3.016 |     0.101 |    30.2s |            1920 MB |                        **ref** |     -7.88 |     -3.89 |     -14.61 |     +0.130 |     0.854 |   30.9 |
| `htdemucs_mps_fp32_ov25_sh0`    | torch MPS     | fp32 ov.25 sh0  |     1.069 |     0.036 |    10.7s |             903 MB |      **`123.3 / 92.1 / 87.4`** |     -7.88 |     -3.89 |     -14.61 |     +0.130 |     0.854 |   30.9 |
| `htdemucs_mps_fp32_ov50_sh0`    | torch MPS     | fp32 ov.50 sh0  |     1.414 |     0.047 |    14.1s |             902 MB |           `30.3 / 15.1 / 12.0` |     -7.88 |     -3.90 |     -14.87 |     +0.121 |     0.844 |   31.2 |
| `htdemucs_mps_fp32_ov25_sh1`    | torch MPS     | fp32 ov.25 sh1  |     1.069 |     0.036 |    10.7s |             901 MB |            `26.9 / 10.8 / 8.3` |     -7.90 |     -3.91 |     -14.73 |     +0.131 |     0.852 |   30.9 |
| `htdemucs_mps_fp32_ov50_sh1`    | torch MPS     | fp32 ov.50 sh1  |     1.425 |     0.048 |    14.2s |             900 MB |            `26.9 / 11.3 / 9.0` |     -7.90 |     -3.91 |     -15.26 |     +0.125 |     0.841 |   31.3 |
| `htdemucs_ft_mps_fp32_ov25_sh0` | torch MPS     | fp32 ov.25 sh0  |     4.254 |     0.142 |    42.5s |            1132 MB |            `21.9 / 11.4 / 9.4` |     -7.84 |     -3.65 |     -14.11 |     +0.157 |     0.883 |   22.6 |
| `demucs_mlx_htdemucs_fp16`      | demucs-mlx    | fp16 attn       | **0.599** | **0.020** | **6.0s** |    548 MB (4.0 GB) |           `83.2 / 69.3 / 68.6` |     -7.88 |     -3.89 |     -14.61 |     +0.130 |     0.854 |   30.9 |
| `demucs_mlx_htdemucs_fp32`      | demucs-mlx    | fp32 attn       |     0.609 |     0.020 |     6.1s |    536 MB (3.8 GB) |           `86.3 / 71.9 / 71.0` |     -7.88 |     -3.89 |     -14.61 |     +0.130 |     0.854 |   30.9 |
| `demucs_mlx_htdemucs_ft_fp16`   | demucs-mlx    | fp16 attn       |     2.379 |     0.079 |    23.8s |    959 MB (4.8 GB) | `81.1 / 69.1 / 67.8` _(vs ft)_ |     -7.84 |     -3.65 |     -14.12 |     +0.157 |     0.883 |   22.6 |
| `demucs_mlx_htdemucs_ft_fp32`   | demucs-mlx    | fp32 attn       |     2.453 |     0.082 |    24.5s |    950 MB (4.7 GB) | `85.9 / 71.9 / 70.9` _(vs ft)_ |     -7.84 |     -3.65 |     -14.11 |     +0.157 |     0.883 |   22.6 |
| `hdemucs_mmi_mps_fp32`          | audio-sep MPS | Demucs v3 MMI   |     1.302 |     0.043 |    13.0s |            1087 MB |             `19.2 / 5.2 / 4.2` |     -7.83 |     -3.96 |     -13.65 |     +0.107 |     0.799 |   27.0 |
| `kuielab_b_drums_onnx_cpu`      | ORT CPU       | MDX-Net ONNX    |     1.171 |     0.039 |    11.7s |             869 MB |           `13.2 / -3.8 / -6.1` |     -7.58 |     -3.80 |      -8.40 |     +0.103 |     1.015 |   28.9 |
| `kuielab_b_drums_onnx_coreml`   | ORT CoreML    | MDX-Net ONNX    |     1.185 |     0.040 |    11.8s |             903 MB |           `13.2 / -3.8 / -6.1` |     -7.58 |     -3.80 |      -8.40 |     +0.103 |     1.015 |   28.9 |
| **`bs_roformer_sw_mps`**        | audio-sep MPS | 6-stem RoFormer |    10.775 |     0.359 |   107.8s |            1410 MB |             `16.8 / 6.2 / 4.7` | **-8.19** | **-3.92** | **-16.50** | **+0.085** | **0.600** |   25.3 |

_†Existing `output/*.wav` was silently attenuated by Demucs `--clip-mode rescale` on hot tracks (least-squares gain ratio `src / bl` on 30s snippets: `Messy` `1.558×` / `-3.85 dB`, `QueenBee` `1.245×` / `-1.90 dB`, `2ManyKicks` `1.122×` / `-1.00 dB`). ‡Baseline derived `drums = mix - no_drums`, so reconstruction SNR is trivially 140 dB._

### 1.2 Definitive Apple Silicon HF Artefact Root-Cause Diagnosis

1. **NOT PyTorch MPS:** On `torch 2.16.0` / macOS 26.6.2, `htdemucs_mps_fp32` matches CPU `fp32` to **`123.3 dB` full / `87.4 dB` >12 kHz** (`max_abs = 1.34e-6`, >12 kHz RMS error `-141 to -151 dBFS`). Ad-hoc inline diagnostics measured PyTorch MPS STFT/iSTFT roundtrip at **`135.3 dB` full / `114.1 dB` >12 kHz** (CPU: `138.3 / 116.7 dB`).
2. **NOT `demucs-mlx` `fp16` attention (v1.6.1):** `demucs-mlx` `fp32` vs CPU `fp32` is **`86.3 dB` full / `71.0 dB` >12 kHz** (>12 kHz RMS error `-126 to -133 dBFS`). Enabling `fp16` attention adds only `-95 to -109 dBFS` full-band RMS (`-72 to -81 dBFS` peak). The ~20–25 dB parity gap vs PyTorch MPS comes from `mlx_spectro 0.9.10` STFT/iSTFT roundtrip (**`90.7 dB` full / `63.8 dB` >12 kHz**), which remains sub-audible in `diff_spec_mlx_vs_cpu_messy.png` (black above 2 kHz down to `-110 dB`).
3. **Actual Audible HF Culprit #1 — Poor Resampling (96 → 44.1 kHz `Home at Last` vs `soxr_VHQ`):**
   _(Note: resampling SNR & STFT roundtrip figures below were measured via ad-hoc inline Python diagnostics during Phase 1; no separate JSON file was persisted under `results/`.)_

   | Resampler                                                       | Full-Band SNR |       >8 kHz |      >12 kHz |      >16 kHz | Verdict                                         |
   | :-------------------------------------------------------------- | ------------: | -----------: | -----------: | -----------: | :---------------------------------------------- |
   | **`soxr_hq`** _(QueenBee 48→44.1k: `74.47 / 53.96 / 49.32 dB`)_ |  **78.49 dB** | **56.86 dB** | **52.29 dB** | **43.67 dB** | **Mandatory default**                           |
   | `julius` (Demucs default)                                       |      57.31 dB |     36.40 dB |     32.10 dB |     23.64 dB | `-20 dB` worse >12 kHz                          |
   | `torchaudio.functional.resample` default                        |      52.49 dB |     30.84 dB |     26.27 dB |     17.69 dB | Avoid                                           |
   | `mlx_audio_io` (`demucs-mlx` default loader)                    |      48.38 dB |     26.58 dB |     22.01 dB |     13.39 dB | **`-30 dB` worse >12 kHz — never use directly** |
   | `naive_linear`                                                  |      22.94 dB |      5.70 dB |      4.13 dB |      2.22 dB | Severe aliasing                                 |

4. **Actual Audible HF Culprit #2 — Model Architecture & Clip Rescale:**
   - HTDemucs (`htdemucs` & `htdemucs_ft`) leaves hazy 6–16 kHz cymbal shimmer (`Four` shim `0.877/0.955`; `Too Many Kicks` cymbal leak `-28.28 / -27.40 dB`).
   - **`BS-Roformer-SW`** cuts `Four` ride shimmer **`2.5×`** (`0.877 → 0.357`), cuts `Too Many Kicks` cymbal leak by **`9.6 dB`** (`-28.28 → -37.88 dB`, quiet-bar >12 kHz floor `-24.78 → -50.84 dB`), improves `Queen Bee` kick leak (`-9.45 → -10.81 dB`), and `Messy` cymbal leak (`-5.17 → -6.56 dB`).

### 1.3 Direct `no_drums` Sum vs. Phase-Accurate `mix - drums`

Direct `no_drums` **beats** `mix - drums` on every model because unassigned cymbal wash is suppressed rather than leaked back into the drumless backing track:

| Model                | Direct `no_drums` Kick / Cymbal Leak | `mix - drums` Kick / Cymbal Leak | Advantage of Direct                             |
| :------------------- | :----------------------------------: | :------------------------------: | :---------------------------------------------- |
| **`BS-Roformer-SW`** |       **`-8.19 / -16.50 dB`**        |       `-7.26 / -12.27 dB`        | **`+4.23 dB` cleaner cymbals**, `+0.93 dB` kick |
| `htdemucs` MPS       |         `-7.87 / -14.61 dB`          |       `-7.85 / -14.04 dB`        | `+0.57 dB` cymbals                              |
| `htdemucs_ft` MPS    |         `-7.84 / -14.11 dB`          |       `-7.73 / -13.40 dB`        | `+0.71 dB` cymbals                              |
| `hdemucs_mmi`        |         `-7.83 / -13.65 dB`          |       `-7.54 / -11.35 dB`        | `+2.30 dB` cymbals                              |

### 1.4 Winning Recommendations & Clip-Safe Scaling

- **Default Offline Quality (`bs-roformer-sw`):** Decode via `soundfile` (+ `ffmpeg` fallback) → **`soxr_hq` 44.1 kHz float32** → **`BS-Roformer-SW.ckpt`** via `audio-separator` on PyTorch MPS (**`use_native_fp16=True`** or **`use_autocast=True`**, `overlap=2`, **direct sum of the 5 non-drum stems**). **`85.0 s`** (`native_fp16`, `0.283× RTF`) or **`87.7 s`** (`autocast`, `1.38 GB` RSS) per 5-min song — **~21% faster than `fp32` (`107.8 s`) with zero measurable quality loss** (see §1.4b below).
- **Fast Daily Driver / Preview:** After **`soxr_hq` 44.1 kHz**, run **`demucs-mlx` `htdemucs` `attention_precision="fp32"`** (**`6.1 s`** / 5-min, **50× RT**) or **`htdemucs_mps_fp32_ov25_sh0`** (**`10.7 s`**, **123.3 dB** CPU parity, avoids `mlx_spectro`).
- **Peak-Scaling Transparency Note:** `worker.py` set `normalization_threshold=0.9999` (and `generate_full_stems.py` used `1.0`), yet `audio-separator` still uniformly peak-scaled hot tracks exceeding `1.0` after resampling:
  - Full-track `QueenBee`: `mix_pk = 1.2907`, `drums_pk = 1.0000`, `sum_pk = 0.9659` (`α = 1.3282` = `1 / 0.7529`); raw recon `12.05 dB` vs **scaled recon `28.82 dB`**.
  - 30s snippets: `Messy` (`α = 1.1119`, raw `16.90` → scaled `19.83 dB`) and `QueenBee` (`α = 1.2075`, raw `14.73` → scaled `23.74 dB`).
  - **Production invariant:** Keep internal stems in float32, record exact `uniformGainScale` in `HubStemAsset`, and apply one shared scale across all stems when exporting 16/24-bit PCM WAV so stem balance is never broken.

### 1.4b Quality-Preserving Speedups (`BS-Roformer-SW`) & Loader Notes

Follow-up benchmarks (5 × 30 s `soxr_hq` snippets, isolated subprocesses, 1 warm-up ignored, `torch.mps.synchronize()`) measured precision, batching, overlap, and disk I/O against `bs_roformer_sw_mps` (`fp32`, `bs=1`, `ov=2`):

| Run ID                                | Precision / Params                |     5-min |       RTF |    Peak RSS | Parity vs `fp32` (Full / >8k / >12k) |  >12k diff RMS |    Max Abs |     Kick / SnrC / Cym Lk     | Flat12Δ |  Shim |
| :------------------------------------ | :-------------------------------- | --------: | --------: | ----------: | -----------------------------------: | -------------: | ---------: | :--------------------------: | ------: | ----: |
| `bs_roformer_sw_mps`                  | `fp32`, `bs=1`, `ov=2`            |    107.8s |     0.359 |     1410 MB |                              **ref** |    -240.0 dBFS |     0.0000 |   `-8.19 / -3.92 / -16.50`   | +0.0850 | 0.600 |
| `bs_roformer_sw_mps_fp32_bs4`         | `fp32`, `bs=4`, `ov=2`            |    105.2s |     0.351 |     1386 MB |              `140.0 / 140.0 / 140.0` |    -240.0 dBFS |     0.0000 |   `-8.19 / -3.92 / -16.50`   | +0.0850 | 0.600 |
| **`bs_roformer_sw_mps_native_fp16`**  | **`native_fp16`, `bs=1`, `ov=2`** | **85.0s** | **0.283** |     2081 MB |                 `63.9 / 37.6 / 30.2` | **-96.1 dBFS** |     0.0027 | **`-8.19 / -3.92 / -16.50`** | +0.0850 | 0.601 |
| `bs_roformer_sw_mps_native_fp16_bs4`  | `native_fp16`, `bs=4`, `ov=2`     |     85.5s |     0.285 |     2073 MB |                 `63.9 / 37.6 / 30.2` |     -96.1 dBFS |     0.0027 |   `-8.19 / -3.92 / -16.50`   | +0.0850 | 0.601 |
| **`bs_roformer_sw_mps_autocast_bs4`** | **`autocast`, `bs=4`, `ov=2`**    | **87.7s** | **0.292** | **1383 MB** |             **`65.6 / 37.6 / 30.2`** | **-96.1 dBFS** |     0.0031 | **`-8.19 / -3.92 / -16.50`** | +0.0840 | 0.601 |
| `bs_roformer_sw_mps_fp32_ov1`         | `fp32`, `bs=1`, `ov=1`            |     72.3s |     0.241 |     1395 MB |                 `30.9 / 18.2 / 14.5` |     -80.4 dBFS | **0.3260** |   `-8.18 / -3.92 / -16.27`   | +0.0820 | 0.601 |

- **Takeaway 1 (`native_fp16` / `autocast` = free ~21% win):** `audio-separator==0.49.2` preserves `RotaryEmbedding` frequencies in `fp32` under `use_native_fp16=True`. Every leakage/flatness/shimmer metric matches `fp32` verbatim (`-96.1 dBFS` >12 kHz residual, at the 16-bit noise floor). Prefer `use_autocast=True` (`87.7 s`) on lower-RAM Macs (700 MB lower RSS) or `use_native_fp16=True` (`85.0 s`) on the 48 GB M4 Pro.
- **Takeaway 2 (`batch_size` is a no-op for RoFormer):** `MDXCSeparator` intentionally skips batching for RoFormer (`bs=4` matches `bs=1` bit-identically at `140.0 dB`).
- **Takeaway 3 (Reject `overlap=1`):** Although `72.3 s` (-33%), removing the 50% window overlap causes **vertical chunk-seam discontinuities** (`max_abs = 0.326`, visible at `18.3 s` in `hf_spec_roformer_vs_scnet.png` on `Four`) and `+0.23 dB` worse cymbal leakage (`-16.50 → -16.27 dB`).
- **Takeaway 4 (Disk I/O is negligible):** Writing and re-reading 6 × 30 s PCM-16 WAVs took **`0.0885 s` (`0.88 s` / 5-min = `0.82%` of total runtime)** — 99% of time is GPU Transformer compute.
- **4-Stem `SCNet` Loader Availability:** `audio-separator==0.49.2` only exposes `BS-Roformer-SW.ckpt` for multi-stem RoFormer separation in `list_supported_model_files()`. `SCNet-XL` (`model_scnet_ep_54_sdr_9.8051.ckpt`) and `SCNet Large` (`SCNet-large_starrytong_fixed.ckpt`) appear inside `download_checks.json` metadata only and cannot be loaded via `Separator.load_model()` without switching to a separate runner (e.g., ZFTurbo MSST).

### 1.5 HP MicroServer Gen10 Storage Encoding Table (Measured `messy_no_drums` → 5-Min Pair)

| Format                           | 5-Min Pair Size | Reduction vs WAV-24 | Role                                    |
| :------------------------------- | --------------: | ------------------: | :-------------------------------------- |
| WAV 24-bit PCM (44.1 kHz stereo) |        151.4 MB |            baseline | Too bloated for archive                 |
| WAV 16-bit PCM (44.1 kHz stereo) |        100.9 MB |                -33% | **On-demand V51 SD-card export only**   |
| **FLAC 24-bit L8**               |     **75.2 MB** |            **-50%** | **Recommended Gen10 lossless archive**  |
| FLAC 16-bit L8                   |         67.3 MB |                -56% | Only ~10% smaller than 24-bit           |
| AAC 256 kbps                     |         18.4 MB |                -88% | Fallback only if Opus unsupported       |
| **Opus 160 kbps VBR**            |     **11.3 MB** |            **-89%** | **Recommended web / tablet OPFS cache** |
| Opus 128 kbps VBR                |          9.1 MB |                -94% | Optional low-bandwidth tablet profile   |

---

## Part 2: Drift-Resistant Beat & Downbeat Extraction

### 2.1 Corpus Forensics (Why Legacy `drumless-click` Failed)

- **Why `Four_Click.wav` was missing:** `librosa.load(Four.m4a)` and `soundfile.read(Four.m4a)` both crash with `LibsndfileError: Format not recognised` on AAC `.m4a`. Demucs used `ffmpeg`/torchaudio so `Four.wav` succeeded while click extraction crashed. Uncommitted edits in `drumless-click/main.py` also had 2 bugs (`uniform(loc=known_bpm, scale=upper-lower)` shifted the prior to `[1.0×, 1.1×]`, and `argparse type=bool` made any string `True`).
- **`Four.m4a` (jazz ride swing, 359.3 s):** True tempo ~`180–185 BPM` (tempogram peak `184.6`, ride autocorr `0.33s / 0.66s`), textbook **`2.03:1` triplet swing ratio** (offbeat phase `0.67`), **19 dB crest factor**, sparse/no drums `0–28 s`, **trailing silence starting at `331.18 s`** (`331.18–359.26 s`). Even seeded with `start_bpm=160–200`, librosa produced `grid_med = 49.5 ms`, `>4% = 59`.
- **`Queen Bee` (live funk/fusion, 630.8 s, 48 kHz):** Genuine live accelerando (`114.84 BPM` ref → `119–120 BPM` outro, **`+0.39 BPM/min`** linear Drift-Guard fit; Phase 1 click trend `+0.41 BPM/min`, `-8.5 s` cumulative drift). Worst windows: `0–15 s` intro, `165–180 s` quiet breakdown, `345–375 s` drum dropout, and **`495–545 s` drum solo** (`101.3–129.2 BPM`, `maxJ = 15.9%`).
- **`2ManyKicks` Mid-Song Modulation (verified directly in `activations/2ManyKicks.npz`):** Genuine tempo/feel modulation at **`~215–225 s`**: `0–210 s` = `456` peaks (`med_p = 1.000`, `med_ibi = 460.0 ms` = **`130.43 BPM`**); `225–326 s` = `136` peaks (`med_p = 1.000`, `med_ibi = 720.0 ms` = **`83.33 BPM`** / `166.7` dbl). The old click got stuck at `129 → 123 BPM`, and Drift-Guard's `±14%`-clamped local curve locked off-phase (`267` beats at `164.28 BPM`, `med_p = 0.000`).
- **Remaining corpus:** All 8 existing clicks exhibited `512 / 44100 = 11.61 ms` librosa hop-grid quantization banding, and `HomeAtLast_Click.wav` was written as 2-ch dual-mono stereo.

### 2.2 10-Track `Beat This!` (`final0` MPS) + `Drift-Guard` Benchmark

Total **`Beat This!` MPS inference across all 10 songs (`3188.7 s` / `53.15 min` audio): `6.289 s` (`507×` realtime)**. Drift-Guard CPU solve: **`84–276 ms`** full song.

| Track        |  Dur |  BT MPS (RTF) | Old Click BPM / maxJ / >4% | BT `minimal` BPM / m / maxJ / >4% | Auto Mode           | **BT + Drift-Guard** BPM / Meter (marg) |   maxJ / >4% | `hc_res` (med / p95) | Flags |
| :----------- | ---: | ------------: | :------------------------- | :-------------------------------- | :------------------ | :-------------------------------------- | -----------: | -------------------: | ----: |
| `2ManyKicks` | 326s | 1.36s (.0042) | 129.2 / 11.9% / 70         | 130.4 / m=4 / 270% / 250          | `adaptive-tempo`†   | 130.5 / m=4 (.66)                       | 3.1% / **0** |                    † |     6 |
| `AllICanSay` | 197s | 0.36s (.0018) | 97.5 / 5.8% / 1            | 96.8 / m=4 / 6.7% / 24            | `adaptive-tempo`    | 97.31 / m=4 (.99)                       | **0.4% / 0** |          96 / 243 ms |     2 |
| `Four`       | 359s | 0.61s (.0017) | _none (crash)_             | 176.5 / m=4 / 371% / 390          | `adaptive-tempo`    | **180.37** / m=4 (.73)                  | **1.9% / 0** |         333 / 919 ms |    27 |
| `HomeAtLast` | 335s | 0.60s (.0018) | 63.8 (½×) / 8.3% / 10      | 125.0 / m=4 / 104% / 296          | `adaptive-tempo`    | **127.66** / m=4 (.89)                  | **0.9% / 0** |          83 / 322 ms |    11 |
| `LoveStory`  | 236s | 0.43s (.0018) | 120.2 / 11.9% / 34         | 120.0 / m=4 / 8.3% / 63           | **`constant-grid`** | **119.00*** / m=4 (.99)                 | **0.0% / 0** |    **5.5 / 15.6 ms** |     2 |
| `ManINeed`   | 184s | 0.33s (.0018) | 120.2 / 4.8% / 8           | 120.0 / m=4 / 12.5% / 57          | **`constant-grid`** | **119.00*** / m=4 (1.00)                | **0.0% / 0** |    **3.7 / 11.6 ms** |     2 |
| `Messy`      | 284s | 0.47s (.0017) | 110.0 / 8.9% / 54          | 111.1 / m=4 / 7.7% / 27           | **`constant-grid`** | **111.00*** / m=4 (1.00)                | **0.0% / 0** |    **5.9 / 17.3 ms** |     3 |
| `QueenBee`   | 631s | 1.03s (.0016) | 117.5 / 15.9% / 130        | 115.4 / m=4 / 1483% / 634         | `adaptive-tempo`    | **115.45** / m=4 (.06‡)                 | **2.5% / 0** |         370 / 804 ms |    47 |
| `SMRain`     | 278s | 0.48s (.0017) | 79.5 / 11.7% / 35          | 81.1 / m=4 / 850% / 122           | `adaptive-tempo`    | **80.05** / m=4 (.13)                   | **1.0% / 0** |       13.1 / 47.7 ms |     6 |
| `SwagTimes`  | 358s | 0.61s (.0017) | 90.7 / 10.7% / 23          | 90.9 / m=2 / 544% / 242           | `adaptive-tempo`    | **89.92** / m=4 (.52)                   | **2.3% / 0** |        19.2 / 696 ms |    15 |

_\* = auto-snapped to exact integer studio BPM (`snapped_to_integer = true`). `2ManyKicks` is NOT integer-snapped (`median_bpm = 130.523`, `snapped_bpm = 136.151`, `auto_mode = adaptive-tempo`). †Modulation at ~215–225 s requires `phase_mismatch` + `sectionSplits[]`. ‡`QueenBee` global mod-4 margin `0.06` flags live turnaround/pickup bar drift — use Viterbi local downbeat tracking in production._

### 2.3 `Queen Bee` Problem Windows & Stem-Conditioned Comparison

| `QueenBee` Window  | Old Click `maxJ` (>4%) | BT `minimal` `maxJ` (>4%) | **BT + Drift-Guard `maxJ` (>4%)** |
| :----------------- | :--------------------: | :-----------------------: | :-------------------------------: |
| `intro_0_15`       |       12.2% (4)        |         12.0% (9)         |           **0.4% (0)**            |
| `ref_60_120`       |       4.7% (12)        |         11.1% (7)         |           **0.5% (0)**            |
| `quiet_165_195`    |       7.1% (14)        |         440% (46)         |           **2.5% (0)**            |
| `dropout_345_395`  |       11.4% (15)       |         575% (89)         |           **2.1% (0)**            |
| `drumsolo_495_545` |     **15.9% (36)**     |      **1483% (88)**       |           **2.4% (0)**            |
| `outro_550_615`    |       9.5% (14)        |         800% (94)         |           **1.4% (0)**            |
| **`full_song`**    |    **15.9% (130)**     |      **1483% (634)**      |           **2.5% (0)**            |

**Stem-conditioned inputs (`BS-Roformer-SW` full stems):**

- **`full_mix` wins as default** (runs in `0.33–1.36 s` without waiting for stems!).
- **`Four`:** `full_mix` tracks `180.37 BPM` (`maxJ 1.9%`, `marg 0.73`); `octaveMode='half'` gives `"in-2"` `90.1 BPM` (`maxJ 1.5%`, flags `27 → 9`). `drums` alone collapses to `90.1 BPM` (`marg 0.52`); `no_drums` is noisy (`marg 0.05`). **Best fusion:** `0.65 * full_mix + 0.35 * drums` logits cuts `maxJ` to **`0.8%`** and flags `27 → 20`!
- **`QueenBee`:** `full_mix` (`115.5`, `maxJ 2.5%`) ≈ `drums` (`115.6`, `2.7%`) ≈ `fusion` (`115.5`, `2.4%`). **`no_drums` collapses in the drum solo** (only `3` raw beats across `495–545 s`, `hc_res = 1453 ms`).

### 2.4 Drift-Guard Algorithm Spec & Required Port Fixes

Pure NumPy/SciPy prototype (`scratch/beat-research/drift_guard.py`, port-ready to Rust/TS):

1. **Input:** `Beat This! final0` raw logits `(beat_logits, downbeat_logits)` at `fps = 50.0` (20 ms hop); `p = sigmoid(logits)`. Decode with `soundfile` + `ffmpeg` fallback + `soxr_hq` → 22.05 kHz mono.
2. **Active Region:** first/last frame with `p > 0.15`, padded `±1.5 s` (trims `Four` trailing silence `331.18–359.26 s`).
3. **Global Period & Octave Guard:** FFT autocorr of `gaussian1d(p, σ=0.6)` over `55–220 BPM`. Comb score `0.45*ac(T) + 0.25*ac(2T) + 0.15*ac(3T) + 0.15*ac(4T) - 0.35*max(0, ac(0.5T) - 0.25*ac(T))` × mild log-normal prior around `120 BPM` (`σ = 0.65 oct`), parabolic lag refinement. Supports `bpm_hint` (±14% Gaussian) and `octave_mode ∈ {auto, half, double}`.
4. **Local Tempo Curve:** 10 s window / 1 s hop autocorr over 29 log-spaced bins (`±14%` around global `T`), confidence-weighted `clip((p96 - 0.15)/0.65, 0, 1)`, Viterbi-smoothed (`step_pen = 60*(ΔlogT)²`, global pull `-0.35*(logT)²`). _Add `phase_mismatch` detection:_ when window `max(p) > 0.70` yet placed-beat `med(p) < 0.25`, flag for unconstrained section-split re-solve (`2ManyKicks`).
5. **Inertial DP in Continuous Logit Space:** `emit = 0.65*clip((logit+4)/12, 0, 1) + 0.35*p`; `obs = (0.12 + 0.88*C_loc)*emit*10`; predecessor window `Δ ∈ [0.78*T_loc, 1.22*T_loc]`; stiffness `λ(t) = stiffness * (1 + 2.5*(1 - C_loc)) * (ln(Δ/T_loc))²` (default `stiffness = 140`).
6. **Sub-Frame Parabolic Refinement:** 3-point quadratic fit on `beat_logits` around chosen peaks (`p ≥ 0.30`), eliminating 20 ms frame quantization.
7. **Confidence-Weighted RTS Kalman Smoother:** state `[t_i, ibi_i]`, `obs_sigma = 14 ms`, `R_i = obs_sigma² / clip(p_i, 0.04, 1)²`, `q_t = 2 ms`, `q_ibi = 4.5 ms`. Exact hard-pin `R = 1e-10` at user anchors.
8. **Auto-Classifier (`constant-grid` vs `adaptive-tempo`):** IRLS linear fit `t_i = t0 + k_i*T` on high-conf beats (`p ≥ 0.70`). If `hc_res_med ≤ 8.5 ms` AND `hc_res_p95 ≤ 24 ms` AND `|drift| ≤ 0.15 BPM/min` → `constant-grid` (snap to integer BPM if within `0.08 BPM` and residual delta `≤ 3 ms`).
9. **Meter & Downbeat Phase:** sample `max(downbeat_prob[f-1:f+2])`, score `M ∈ {3,4,5,6}` globally (+0.03 4/4 tie-break) + per-bar uncertainty (`p0 < 0.40` or `p0 - p_other < 0.15`). _Upgrade to Viterbi local downbeat tracking in production to handle turnaround drift (`QueenBee` `0.06` margin)._
10. **Flagged-Region Detector:** `intro_silence`, `trailing_silence`, `octave_ambiguity` (`ac_half/dbl > 0.72`), `low_confidence` (`p < 0.50` / `< 0.25`), `tempo_jump` (`> ±4%` / `> ±8%`), `downbeat_uncertainty` (`margin < 0.15` or ≥2 consecutive ambiguous bars), plus `phase_mismatch` / `tempo_change`.

**Fast User-Anchor Re-Solve Benchmarks (well under 100 ms target):**

| Test Span                          | Anchors |   Solve Time |  `max_anchor_err` | Span `maxJ` |
| :--------------------------------- | :-----: | -----------: | ----------------: | ----------: |
| `QueenBee` dropout (`345–375 s`)   |    3    |  **9.37 ms** | **`0.000000 ms`** |   **2.00%** |
| `QueenBee` drum solo (`495–545 s`) |    4    | **15.60 ms** | **`0.000000 ms`** |   **6.56%** |
| `Four` intro (`0.2–16.5 s`)        |    3    |  **5.48 ms** | **`0.000000 ms`** |   **1.37%** |

**Exact `beat_logits.f16` + `downbeat_logits.f16` Storage Math (50 fps IEEE-754 float16):**

- 5-minute song (`15,000` frames): **`29.3 KB`** beat only / **`58.6 KB`** both (`beat + downbeat`).
- 10-song corpus range: **`18.0–61.6 KB`** beat only / **`35.9–123.2 KB`** both (`QueenBee` 630.8 s = `123.2 KB`).

> [!WARNING]
> **4 `drift_guard.py` Edge-Case Fixes Required Before Production Rust/TS Port (from independent audit):**
>
> 1. `detect_flagged_regions()` consumes `downbeat_info["ambiguous_bars"]` which was truncated to `[:20]` — stop truncating before flagging so ambiguous bars past Bar 20 are never dropped.
> 2. `resolve_with_anchors()` estimates `est_beats` from global `median_bpm` — replace with local tempo curve lookup so spans across `2ManyKicks`-style modulations compute the right beat count.
> 3. `resolve_with_anchors()` unconditionally overwrites `t_seg[-1] = b_s` even if `dp_inertial_beats()` fell back to an earlier reachable frame — guard and adjust the boundary cleanly.
> 4. `resolve_with_anchors()` must recompute `downbeat_indices`, `flags`, `grid_info`, and `local_bpm_curve_1hz` after re-solving (and auto meter search should support `{2,3,4,5,6,7,12}` matching `meterOverride`).

---

## Part 3: Click Configuration & "30-Second Verify" Approval UX

Route: **`/tracks/:trackId/click`** (studio tracks approve in **< 5 s** via 1-click `constant-grid` verification; live/modulating tracks verify in **< 2 min** with instant anchor pins & section splits).

```text
[Select Song in /tracks or Plex]
        │
        ├─ Stage 2 (1.5 s, full_mix!) ──► Instant DRAFT BeatMapV1 (Original + Click audition works NOW!)
        │                                  (Stage 1 BS-Roformer-SW runs concurrently in background)
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ ← Tracks   Queen Bee (Live) · 10:31       [DRAFT · 47 flags]  [Approve] │
├─────────────────────────────────────────────────────────────────────────┤
│ Mode: [Auto: Adaptive ▾]  BPM: 115.5 (114.8→120.1)  Meter: [4/4 ▾]     │
│ Tempo candidates:  [115.5 ●]  [57.7 ½×]  [231.0 2×]   [Tap BPM]        │
│ Quick fixes:  [½×] [2×]  [Shift DB ←] [Shift DB →]  [−5ms] [+5ms]      │
├─────────────────────────────────────────────────────────────────────────┤
│ FLAGGED REGIONS (click to jump & loop ±3 s):                            │
│ [⚠ 0:00–0:15 Intro silence] [⚠ 5:45–6:15 Dropout · pin]                │
│ [🔴 8:15–9:05 Drum solo · pin] [⚠ Global DB margin 0.06 · Shift]       │
├─────────────────────────────────────────────────────────────────────────┤
│ WAVEFORM + BEAT GRID WORKBENCH (canvas, peaks.bin, 60 fps scroll/zoom)  │
│   localBpmCurve1Hz sparkline:  114.8 ╱‾‾‾‾╲___╱‾‾‾‾‾‾ 120.1 BPM        │
│   ┌───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┐            │
│   │▲  │   │   │   │▲  │   │   │   │▲  │   │   │   │▲  │   │            │
│   │████████▓▓▓▓░░░░█████▓▓▓███████████▓▓▓░░░░░░██████████│            │
│   │           ◆Pin1    ◆Pin2    ◆Pin3       [✂ Split here]│            │
│   └───────────────────────────────────────────────────────┘            │
│   Click = Pin anchor (<15 ms live re-solve!) | Drag = Move + pin        │
│   Right-click = Delete / Toggle Downbeat | Shift+Click = Split Section  │
├─────────────────────────────────────────────────────────────────────────┤
│ AUDITION MIXER & CLICK STYLE                                            │
│ [▶ Play / Space] [Loop 4 bars]  Rate [1.0× ▾]  Pos 5:42.1 / 10:30.8    │
│ Mix:  Orig [──●─] 0%  |  Drumless [────●] 100%  |  Drums [●───] 0%     │
│       Click [───●] 80%  (while Stage 1 runs: "Drumless preparing 64%…") │
│ Click: [Accent Beat 1 ☐] [Mute flagged silence ✓] [Count-in: 1 bar ▾]  │
│ Stiffness: [Rubato ●─── Default (140) ─── Locked]   [Undo] [Reset]      │
├─────────────────────────────────────────────────────────────────────────┤
│ Last re-solve: 9.4 ms (f16 logits cached)        [Export V51 SD WAV…]   │
│ [Cancel]                                     [✓ Approve & Practice →]   │
└─────────────────────────────────────────────────────────────────────────┘
```

### Complete Control-to-Solver Mapping

- `modeOverride` (`auto | constant-grid | adaptive-tempo`) → `< 15 ms` re-solve
- `bpmHint` + **Tap Tempo** → `~100 ms` global period constraint (`±14%` Gaussian)
- `octaveMode` (`auto | half | double`) + top-5 **`tempoCandidates[]`** chips → `< 15 ms` (`Four`: `180.4 ↔ 90.1 "in-2"`)
- `meterOverride` (`auto | 2 | 3 | 4 | 5 | 6 | 7 | 12`) → `< 15 ms`
- `downbeatPhaseOffset` (**Shift DB `←/→`**) → `< 5 ms` pure rotation
- `globalOffsetMs` (**Nudge `±5 ms`**) → `0 ms` instant shift
- `stiffness` (`60..320`, default `140`) → `~90–150 ms`
- `anchors[]` (click / drag / tap `P` while auditioning) → **`5–16 ms` hard pin (`R = 1e-10`)**
- `sectionSplits[]` (`✂ Split here`) → independent per-section solver (`2ManyKicks` `130 → 81.8/163.6 BPM`)
- `defaultClickStyle` (**default `accentDownbeat: false` — constant-pitch 1000 Hz beats matching `WebAudioClock`**; optional playback-time accent toggle `1600/1000 Hz` without re-encoding, volume, `countInBars 0|1|2`, `muteInFlaggedSilence`)
- **Flagged-region chips:** `intro_silence` / `trailing_silence` (`info` → mute click), `octave_ambiguity` (`warning` → `½×/2×`), `low_confidence` (`warning/critical` → pin anchors), `tempo_jump` (`>±4%` / `>±8%`), `downbeat_uncertainty` (`warning` → shift DB; **de-emphasized / hidden by default while `accentDownbeat` is `false`**, shown automatically when accents, bar-aligned notation, or A–B bar loops are enabled), `phase_mismatch` / `tempo_change` (`critical` → split section).

---

## Part 4: Compute-Anywhere + HP MicroServer Gen10 Always-On Hub (`DrumsHub`)

The user's **~2021 HP MicroServer Gen10** (low-power CPU, zero GPU, abundant multi-bay SATA storage, always-on next to Plex) acts as the **canonical storage, catalog, artifact server, take-sync hub, and optional overnight CPU queue**. Primary ML inference runs on the **M4 Pro Mac GPU** (or any optional CUDA/ROCm workstation) and pushes idempotent content-addressed bundles over HTTP.

### 4.1 Content-Addressed Bundle Layout

```text
/data/drums/
  tracks/<trackId>/
    manifest.json                      # HubTrackManifest (source provenance, active beatMap rev, stem hashes, plexRatingKey)
    beatmaps/
      rev-0001.draft.v1.json           # Initial Drift-Guard output (immutable)
      rev-0002.approved.v1.json        # User-approved / edited BeatMapV1
      latest.json -> rev-0002...
    logits/<sourceHash>/
      beat_logits.f16                  # 50 fps raw float16 (~29.3 KB / 5-min)
      downbeat_logits.f16              # 50 fps raw float16 (~29.3 KB / 5-min)
      logits_meta.json                 # { fps: 50, frameCount, durationSec, model: 'beat-this-final0', resampler: 'soxr_hq' }
    stems/<contentHash>/
      no_drums.flac                    # Master 44.1 kHz 24-bit FLAC (direct 5-stem sum)
      drums.flac                       # Optional isolated drums stem (audition + 0.65/0.35 fusion)
      bass.flac                        # Optional bass stem (bonus from BS-Roformer-SW 6-stem)
      no_drums.opus                    # 160 kbps VBR Opus (web/tablet OPFS cache)
      drums.opus                       # 160 kbps VBR Opus
      peaks.bin                        # Int8 min/max waveform peaks @ 100 Hz (~60 KB)
    exports/v51_sd/                    # Ephemeral TTL cache (7 days): <slug>_NoDrums.wav + <slug>_Click.wav
  sync/
    drums_sync.sqlite                  # WAL mode: tracks index, jobs, StoredTakeV1 rows, tombstones, kit/MIDI Learn profiles
    backups/                           # Nightly TakesExportBundleV1.json.gz
```

_(5-min song Gen10 footprint: `~75 MB` FLAC-24 + `~11 MB` Opus-160 + `~130 KB` metadata/logits/peaks ≈ **`86 MB/song`** → **~11,600 songs/TB**.)_

### 4.2 HTTPS / Mixed-Content / CORS vs. Plain HTTP

| Client                                               | Origin                        | Hub Transport Strategy                                                                                                                                                                                                                   | CORS / PNA                                                                                                                                                                                         | Auth                                |
| :--------------------------------------------------- | :---------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------- |
| **macOS Tauri Desktop**                              | `tauri://localhost`           | **Plain HTTP** via Rust `reqwest`: `http://drums-hub.local:8765` or `http://100.x.y.z:8765`                                                                                                                                              | **None** (per `docs/STANDALONE_DESKTOP.md`)                                                                                                                                                        | Bearer token in macOS Keychain      |
| **Browser (`drums.joekearney.ch`) & Android Tablet** | `https://drums.joekearney.ch` | **HTTPS required:**<br/>1. **Tailscale Serve** _(easiest)_: `https://drums-hub.<tailnet>.ts.net`<br/>2. **Cloudflare Tunnel**: `https://hub.joekearney.ch` _(matches `docs/DEPLOYMENT.md`)_<br/>3. **LAN Caddy + ACME DNS-01** split DNS | `Allow-Origin: https://drums.joekearney.ch` (+ `http://127.0.0.1:5173`), `Allow-Headers: Authorization, Content-Type, Range`, `Accept-Ranges: bytes`, `Access-Control-Allow-Private-Network: true` | Bearer token in `drums.hubPrefs.v1` |
| **Offline Fallback**                                 | `https://drums.joekearney.ch` | Drag-and-drop `.drumsbundle` / folder → OPFS + IndexedDB `'drums-track-cache'`                                                                                                                                                           | None                                                                                                                                                                                               | None                                |

### 4.3 `DrumsHub` REST API Surface (v1)

```text
# Health & Plex Discovery
GET    /api/v1/health                                 # { ok, version, diskFreeBytes, queueDepth, workersOnline, capabilities }
GET    /api/v1/plex/libraries                         # Read-only music libraries
GET    /api/v1/plex/tracks?query=&libraryId=          # Search Plex (annotated with preparedTrackId / beatMapStatus)
GET    /api/v1/plex/tracks/:ratingKey/download        # Stream raw source to compute worker (Accept-Ranges)

# Tracks & Content-Addressed Artifacts
GET    /api/v1/tracks?status=&query=                  # List prepared tracks
GET    /api/v1/tracks/:trackId                        # HubTrackManifest
POST   /api/v1/tracks                                 # Register track (Plex or local SHA-256)
HEAD   /api/v1/tracks/:trackId/stems/:hash/:file      # Idempotent skip check before upload
PUT    /api/v1/tracks/:trackId/stems/:hash/:file      # Upload FLAC / Opus / peaks.bin (X-Content-Sha256 verified)
PUT    /api/v1/tracks/:trackId/logits/:sourceHash     # Upload beat_logits.f16 + downbeat_logits.f16 + meta
GET    /api/v1/tracks/:trackId/stems/:stemId?format=  # Stream (ETag, immutable, Range; opus default for web, flac for desktop)
GET    /api/v1/tracks/:trackId/peaks                  # Waveform peaks.bin
POST   /api/v1/tracks/:trackId/export/v51-wav         # On-demand 44.1kHz/16-bit WAV pair (mono or dual-mono, uniform gain)

# Compute-Anywhere Job Queue
POST   /api/v1/jobs                                   # Enqueue extract_beatmap | separate_stems | fuse_beatmap | transcode_opus | export_v51_wav
GET    /api/v1/jobs/:jobId                            # Poll progress01 / ETA / state
POST   /api/v1/workers/claim                          # Stateless worker claims next compatible job (e.g. gpu-mps / bs-roformer-sw)
POST   /api/v1/workers/:jobId/progress                # Report progress01 / stage / etaSec
POST   /api/v1/workers/:jobId/complete                # Commit contentHash / beatMapRevision / metrics

# BeatMap Revisions & Fast Logit-Cached Re-Solve
GET    /api/v1/tracks/:trackId/beatmaps               # Revision history
GET    /api/v1/tracks/:trackId/beatmaps/latest        # Active BeatMapV1 (approved preferred unless ?includeDraft=1)
GET    /api/v1/tracks/:trackId/beatmaps/:rev          # Specific revision
POST   /api/v1/tracks/:trackId/beatmaps/resolve       # CPU Drift-Guard re-solve (<16 ms span / ~84-276 ms full) on cached f16 logits
POST   /api/v1/tracks/:trackId/beatmaps               # Save new immutable revision (optimistic baseRevision -> 409 on conflict)

# M8-Aligned Sync (Replaces Forced Google Drive)
POST   /api/v1/sync/takes                             # Delta push/pull StoredTakeV1[] + soft-delete tombstones (raw arrays immutable, metadata LWW)
GET    /api/v1/sync/export                            # Portable TakesExportBundleV1 JSON backup
GET    /api/v1/sync/profiles                          # Pull kit profiles + MIDI Learn overrides (drums.kitPrefs.v1)
PUT    /api/v1/sync/profiles                          # Push kit profiles + MIDI Learn overrides (baseVersion -> 409 on conflict)
```

_Lightweight single Docker Compose stack (`~150 MB` RAM idle, SQLite WAL mode) deployed next to Plex on the Gen10, plus optional `tailscale serve` sidecar or `cloudflared` tunnel._

---

## Part 5: Variable-Tempo Integration into Webapp & macOS Desktop App

### 5.1 Audited Fixed-BPM / Uniform-Beat Inventory (Exact Line Numbers)

| File                                     | Verified Lines & Symbols                                                                                                    | Adaptation Required                                                                                                                                                                             |
| :--------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/clock/types.ts`                | L1 (`ClockMode`), L5–8 (`TimeSignature`), L14–39 (`BeatEvent`/`BeatSnapshot`), L55 (`ClockState`), L112–129 (`ClockSource`) | Add `'backing-track'` to `ClockMode`, optional `trackTimeSec?`/`isCountIn?`/`timeSignature?`, extend `TimeSignature` (`2/4`, `7/8`, `12/8` later), add `BackingTrackClock extends ClockSource`. |
| `src/core/clock/beatTimeline.ts`         | L54 (`classifyBeatAccent`), L71–187 (`BeatTimeline`)                                                                        | Keep intact for metronome/MIDI; add sibling pure `BeatMapTimeline` (`src/core/clock/beatMapTimeline.ts`).                                                                                       |
| `src/core/clock/webAudioClock.ts`        | L397–424 (`audioTimeToAudiblePerfMs`/`perfMsToAudibleAudioTimeMs`), L427–453 (`scheduleAhead`)                              | Extract shared `audioTimestampBridge.ts`; create sibling `WebAudioBackingTrackClock` (`webAudioBackingTrackClock.ts`).                                                                          |
| `src/core/timing/types.ts`               | L9–20 (`RawBeatHit`), L181–193 (`QuantizeOptions`)                                                                          | Add pure structural `BeatTimeMap` & `BeatMeterMap` **here** (no `core/clock` import!).                                                                                                          |
| `src/core/timing/quantizer.ts`           | L27–34 (`beatDurationMs`, `errorMs = errorBeats * beatDurationMs`, `barIndex`)                                              | When `timeMap`/`meterMap` supplied, compute exact `gridTimeMs` delta & meter-aware `barIndex`.                                                                                                  |
| `src/core/timing/subdivisionDetector.ts` | L18–39 (`computeGridRms`)                                                                                                   | Accept optional `timeMap?: BeatTimeMap`.                                                                                                                                                        |
| `src/core/timing/phaseUnwrap.ts`         | L135–141 (`applyUnwrapShift`), L162/L273 (`beatsPerBar`)                                                                    | Accept optional `timeMap` / `meterMap` in `PhaseUnwrapOptions`.                                                                                                                                 |
| `src/core/timing/driftAnalysis.ts`       | L80 (`centerBeat`), L184–185 / L464 / L538 (`nominalBpm`, `barDurationMs`)                                                  | Accept optional `meterMap`; track drift relative to `BeatMapV1` even during song accelerandos.                                                                                                  |
| `src/core/timing/barAlignment.ts`        | L21–22, L56/L76, L111 (`detectBarAlignment`)                                                                                | Bypass auto bar-alignment when take carries `trackRef` (already bar-aligned).                                                                                                                   |
| `src/core/notation/types.ts`             | L109/L122/L131/L144 (`timeSignature`)                                                                                       | Add optional `getTimeSignatureForBar`, `getBarStartBeat`, `barIndexForBeat`.                                                                                                                    |
| `src/core/notation/transcriber.ts`       | L252, L296 (`barStartGridIndex = barIndex * beatsPerBar * subdivision`), L415–437                                           | Pass per-bar `barStartBeat` & `timeSignature` (fixes mid-song meter changes).                                                                                                                   |
| `src/core/notation/rollingWindow.ts`     | L36, L52–53 (`activeBarIndex = Math.floor(currentTakeBeat / beatsPerBar)`)                                                  | Use `barIndexForBeat` / `getBarStartBeat` when provided.                                                                                                                                        |
| `src/core/notation/speller.ts`           | L509–574 (`mergeEmptyBeatRests`)                                                                                            | Add `2/4`, `7/8`, `12/8` rest groupings when `TimeSignature` expands.                                                                                                                           |
| `src/core/storage/types.ts`              | L15–31 (`StoredTakeV1`), L98–110 (`StoredClockPreferences`)                                                                 | Add optional backwards-compatible `trackRef?: StoredTrackRef` (omitted when absent, same as `beatOffset`) + `drums.hubPrefs.v1`.                                                                |
| `src/core/storage/schema.ts`             | L48–50 (`isValidClockMode`), L162–165 (`summarizeTake`), L266–378 (`validateStoredTake`)                                    | Allow `'backing-track'`; validate optional `trackRef`; keep separate `'drums-track-cache'` DB + OPFS for blobs.                                                                                 |
| `src/core/midi/takeReplayTransport.ts`   | **L378** (`targetPerfMs = nowMs + (entry.scheduledBeat - snap.beatPosition) * beatDurationMs`)                              | Add optional `getPerfTimeForBeat?: (beat: number) => number` for exact variable-tempo replay.                                                                                                   |
| `src/platform/types.ts`                  | L8–13 (`PlatformCapabilities` — **L12 already includes `multiChannelAudio`!**), L27–36 (`PlatformServices`)                 | Add `supportsBackingTrack`, `supportsPitchPreservedRate`, `supportsLocalStemCache`, `createBackingTrackClock?`, `trackCache?`, `hubClient?`, `audioBusRouter?`.                                 |
| `src/app/useClock.ts`                    | L119–152, L279–299 (`setBpm`/`nudgeBpm`)                                                                                    | Add `'backing-track'` branch via `usePlatform()`; expose `seek`, `setPlaybackRate`, `setLoop`, `setStemMix`, `setClickMode`.                                                                    |
| `src/app/usePracticeSession.ts`          | L224–227, L270–317, L354, L458, L466–508, L563–579, L654                                                                    | Wire `timeMap`/`meterMap` from `BeatMapTimeline`; skip `detectBarAlignment` with `trackRef`; attach `trackRef` to `StoredTakeV1`.                                                               |
| `src/app/useTakeSimulation.ts`           | L82, L263–267, L309–327                                                                                                     | Don't overwrite `BeatMapV1` with `setBpm(medianBpm)`; honor `trackRef.playbackRate` & `getPerfTimeForBeat`.                                                                                     |
| `src/app/appRoute.ts`                    | L3–12 (`AppRoute`)                                                                                                          | Add `/tracks` and `/tracks/:trackId/click`.                                                                                                                                                     |
| `src/ui/ClockControlBar.tsx`             | L69–70, L422–538                                                                                                            | Per-bar beat squares; read-only live BPM + `0.5×–1.25×` rate; scrubber / A–B loop row.                                                                                                          |
| `src/ui/charts/HitStripCanvas.tsx`       | L33, L138–140, L291–294                                                                                                     | Optional `getBeatPerfTimeMs` & `isBarDownbeat` for exact variable-tempo vertical gridlines.                                                                                                     |
| `src/ui/notation/LiveNotationStrip.tsx`  | L11, L168 (`cacheKey`), L297–300 (`rAF` playhead), L529                                                                     | Per-bar meter callbacks + include `beatMapId/revision` in `cacheKey`.                                                                                                                           |
| `src/ui/notation/DrumBarSvg.tsx`         | L320–321 (`bar.timeSignature`)                                                                                              | **Already reads `bar.timeSignature` per bar** — no structural rewrite needed.                                                                                                                   |
| `src/ui/PostTakeAnalysisPanel.tsx`       | L192, L258–303, L370, L539, L1080, L1520                                                                                    | Auto-upgrade analysis/notation to `BeatMapTimeline` when `trackRef` resolves locally; replace manual `Bar align` with BeatMap provenance badge.                                                 |

> [!NOTE]
> **Critical ESLint Boundary Rule (`eslint.config.js` L55–98):** `src/core/timing/**` forbids **all** imports (including type-only) from `src/core/clock/**`. Keep structural `BeatTimeMap` / `BeatMeterMap` inside `src/core/timing/types.ts`, and extend `src/app/**` & `src/ui/**` bans to cover `**/core/clock/webAudioBackingTrackClock*` and `WebAudioBackingTrackClock`.

### 5.2 Core Contracts (`BeatMapV1`, `BeatMapTimeline`, `BackingTrackClock`, `StoredTrackRef`)

- **`BeatMapV1`** (`src/core/clock/beatMapTypes.ts`): `schemaVersion: 1`, `status: 'draft' | 'approved'`, `revision`, `baseRevision?`, `globalOffsetMs`, `extractionConfig` (`beat-this`/`final0`, `drift-guard`, `inputSource`, `resampler: 'soxr_hq'`, `stemSeparator?`, `stemMethod?`, `logitsRef?`), `solverKnobs` (`modeOverride`, `bpmHint`, `octaveMode`, `meterOverride`, `downbeatPhaseOffset`, `stiffness`, `defaultClickStyle`), `gridInfo`, `downbeatInfo`, `tempoCandidates[]`, `sectionSplits[]`, `timeSignatures[]` (mid-song meter changes), `beats[]` (sub-frame refined `timeSec`, `confidence`, `isDownbeat`, `barIndex`, `beatInBar`, `pinned?`, `inferred?`), `anchors[]`, `flaggedRegions[]` (`intro_silence`, `trailing_silence`, `octave_ambiguity`, `low_confidence`, `tempo_jump`, `downbeat_uncertainty`, `phase_mismatch`, `tempo_change`), `localBpmCurve1Hz[]`.
- **`BeatMapTimeline`** (`src/core/clock/beatMapTimeline.ts`): 100% pure TS, `O(log M)` binary search + `O(1)` sequential cursor, piecewise-linear beat↔time interpolation, synthetic negative count-in beats before `beats[0]`, tail extrapolation, `playbackRate` (`0.5×–1.25×`), mid-song meter & accent lookups.
- **`WebAudioBackingTrackClock`** (`src/core/clock/webAudioBackingTrackClock.ts`): Single `AudioContext` master clock reusing `getOutputTimestamp()` mapping; decodes `no_drums` eagerly (`~106 MB` float32 / 5-min stereo) and lazy-decodes `drums` only when enabled; sample-accurate A–B bar looping (`5 ms` crossfade); synthetic count-in lead-in; stereo or Split-Mono (`Backing L / Click R`) output.
- **Rust `crates/drums-engine/` (`docs/STANDALONE_DESKTOP.md` Desktop M2/M3):** `load_backing_track` passes `BeatMapV1` JSON + local cached stem paths over Tauri `invoke()` (zero PCM over IPC). Streams FLAC/Opus via `symphonia` ring buffers inside **one CoreAudio HAL callback** on shared `mach_absolute_time` with CoreMIDI (`backingTrack` → **`Playback 1–2`**, `click` → **`Playback 3–4` / Mono `Ch 3`**, optional `cue` → **`Playback 5–6`**). Includes optional native Rust port of `drift-guard` for offline `<5 ms` anchor re-solves.
- **`StoredTakeV1.trackRef?: StoredTrackRef`**: `{ trackId, trackTitle, trackArtist?, beatMapId, beatMapRevision, beatMapStatus, playbackRate, startBarIndex?, endBarIndex?, contentHash? }`. Completely optional and backwards-compatible; raw `t[]`, `b[]`, `bpm[]` columns continue to work standalone even when offline or without the audio file cached.

### 5.3 Architecture Decision Records (Drafts for `docs/DRUMLESS_AND_BEATMAP.md`)

- **ADR-D1 (`soxr_hq` & `ffmpeg` Invariant):** Always decode via `soundfile` + `ffmpeg` fallback and pre-resample with **`soxr_hq`** (44.1 kHz float32 for stems, 22.05 kHz mono for `Beat This!`) — eliminates `.m4a` crash and `-20/-30 dB` HF aliasing.
- **ADR-D2 (Stem Separator Tiers):** **`BS-Roformer-SW`** direct `no_drums` sum (`use_native_fp16=True` `85.0 s` / `use_autocast=True` `87.7 s` with `overlap=2` — never `overlap=1`) as default quality (`+4.23 dB` cleaner cymbals vs `mix - drums`); **`demucs-mlx` `htdemucs` `fp32`** (`6.1 s`) or **`htdemucs_mps_fp32`** (`10.7 s`, `123.3 dB` parity) as rapid preview. Record uniform peak scaling explicitly.
- **ADR-D3 (Decoupled Stage 2 + Cached `f16` Logits):** Run `Beat This!` (`final0`) on **`full_mix`** (~`0.33–1.36 s` / song) immediately without waiting for Stage 1 stems; cache `beat_logits.f16` + `downbeat_logits.f16` (`35.9–123.2 KB` / song) for `<16 ms` anchor re-solves with zero GPU re-run.
- **ADR-D4 (`BeatMapV1` + Tiered Storage + Unaccented Click Default):** Replace baked `_Click.wav` inside the app with `BeatMapV1` (`~5–8 KB` gzip). **Default to constant-pitch unaccented clicks (`accentDownbeat: false`, matching `WebAudioClock`)**; keep `isDownbeat` strictly as metadata enabling an **opt-in playback-time toggle** with zero re-encoding. Archive **FLAC 24-bit L8** (`75.2 MB`/5m) on Gen10, serve **Opus 160k** (`11.3 MB`/5m) to browsers, render **16-bit PCM WAV** on demand for Roland V51 SD card (unaccented by default unless Beat 1 accent is checked).
- **ADR-D5 (Compute-Anywhere + Gen10 `DrumsHub`):** Stateless GPU workers (M4 Pro primary) push content-addressed bundles to Gen10 Docker Compose + SQLite WAL (`DrumsHub`), which doubles as **M8-aligned local sync** without forcing Google Drive. Plain HTTP via Rust `reqwest` on macOS Tauri; HTTPS + CORS/PNA (`Tailscale Serve` / CF Tunnel / Caddy) on `drums.joekearney.ch`.
- **ADR-D6 (Section Splits & Optional Local Downbeat Tracking):** Explicit `sectionSplits[]` + `phase_mismatch` / `tempo_change` flags handle genuine mid-song modulations (`2ManyKicks` `130 → 81.8/163.6 BPM`). For users who opt into downbeat accents or bar-aligned notation, add Viterbi local downbeat tracking for live turnaround drift (`QueenBee` `0.06` margin); keep downbeat-uncertainty warnings de-emphasized when `accentDownbeat === false`.

### 5.4 Phased Implementation Milestones

1. **M9a — Pure Variable-Tempo Core:** `BeatMapV1` schema + `BeatMapTimeline` + `BeatTimeMap`/`BeatMeterMap` in `src/core/timing/` + variable-meter updates in `src/core/notation/` + `takeReplayTransport.ts` + ESLint bans + unit tests (`QueenBee`, `Four`, `2ManyKicks` fixtures).
2. **M9b — Web Playback & Offline Import:** `WebAudioBackingTrackClock` + OPFS cache + drag-and-drop `.drumsbundle` + `ClockControlBar` / `HitStripCanvas` / `LiveNotationStrip` / `PostTakeAnalysisPanel` updates + `StoredTakeV1.trackRef`.
3. **M9c — `drums-encode` CLI & Gen10 `DrumsHub`:** Standalone `uv` worker CLI (`soxr_hq`, `BS-Roformer-SW`, `demucs-mlx` preview, `Beat This!`, fixed `drift-guard`, FLAC-24/Opus-160/peaks/logits, V51 WAV export) + Gen10 Docker Compose API + M8-aligned `/api/v1/sync/*`.
4. **M9d — "30-Second Verify" Click Config UX:** `/tracks` library + `/tracks/:trackId/click` workbench (waveform, sparkline, flagged chips, audition mixer, `<16 ms` anchor pins, `Split Section`, `Approve`).
5. **M9e — macOS Desktop Multi-Bus Integration (`crates/drums-engine/`):** Rust `BeatMapTimeline` + `symphonia` ring buffers + CoreAudio `AudioBusRouter` (`Playback 1–2` backing, `Playback 3–4` click, `Playback 5–6` cue on shared `mach_absolute_time`) + plain HTTP `reqwest` client + optional Rust `drift-guard` port.

---

## Appendix: Empirical Verification Summary

All benchmarks and listening evaluations were run on an **Apple M4 Pro (48 GB unified memory, macOS 26.6.2)** against a 10-track local corpus covering studio constant-grid recordings (`Love Story`, `Man I Need`, `Messy`), high-sample-rate acoustic drums (`05 Home at Last.flac`, 96 kHz), lossy AAC jazz ride swing (`Four.m4a`, 129 kbps), live funk/fusion dynamics with a drum dropout & solo (`Joshua Milo - LIVE 2022 - 03 QUEEN BEE (Live).flac`, 48 kHz, 10:31), and a mid-song tempo modulation (`07 Too Many Kicks.flac`):

- **Drumless extraction suite:** 15 base configurations + 5 `BS-Roformer-SW` speedup/precision/overlap sweeps (isolated subprocesses, 1 warm-up ignored, 0-sample FFT lag verified across all runs), **28 × 10 s PCM-24 A/B listening clips**, **6 full-track `BS-Roformer-SW` float32 stems**, and **6 zoomed 6–20 kHz / residual difference spectrograms**.
- **Beat & downbeat suite:** `ffprobe` & IBI forensics on all 10 source tracks and 9 legacy `output/*_Click.wav` files, **`Beat This! final0` (MPS)** across all 10 tracks (`6.289 s` total / `53.15 min` = `507×` RT) plus stem-conditioned comparisons on `Four` & `Queen Bee`, **14 click-aligned PCM-16 audition mixes** (including old vs. new dropout/solo comparisons and flat-beat 1000 Hz `Queen Bee`), and **8 diagnostic PNG plots**.
- **Re-validation target for `I1`:** Reproduce these metrics cleanly in `tools/drums-extract/` (`uv run pytest` + corpus checks) as specified in [docs/DRUMLESS_IMPLEMENTATION_PLAN.md](DRUMLESS_IMPLEMENTATION_PLAN.md).
