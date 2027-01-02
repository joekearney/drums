"""Stem separation (demucs-mlx htdemucs fp32 default / BS-Roformer-SW native_fp16 quality).

`demucs-mlx` is Apple Silicon–only (installed via a PEP 508 platform marker). On non-Mac
hosts where `demucs_mlx` is unavailable, the default `preview` tier falls back cleanly to
PyTorch `htdemucs_ft` via `audio-separator`.
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from .audio_io import (
    compute_peaks_100hz,
    compute_uniform_gain_scale,
    decode_audio,
    resample_soxr_hq,
    to_stereo,
    write_flac_24,
    write_wav_32f,
)
from .bundle import load_manifest, save_manifest, write_peaks

TARGET_SR = 44100
ROFORMER_MODEL = "BS-Roformer-SW.ckpt"
PYTORCH_DEMUCS_MODEL = "htdemucs_ft.yaml"
NON_DRUM_STEMS = ("bass", "other", "vocals", "guitar", "piano")
DEMUCS_NON_DRUM_STEMS = ("bass", "other", "vocals")


def _match_stem_name(filename: str) -> str | None:
    low = filename.lower()
    for name in ("drums", "bass", "vocals", "guitar", "piano", "other"):
        if f"({name})" in low or f"_{name}." in low or low.startswith(f"{name}."):
            return name
    return None


def _hash_stems_key(source_hash: str, separator: str, method: str) -> str:
    h = hashlib.sha256(f"{source_hash}:{separator}:{method}".encode("utf-8")).hexdigest()
    return h[:16]


def _separate_with_audio_separator(
    mix_scaled: np.ndarray,
    *,
    model_filename: str,
    expected_stems: tuple[str, ...],
    use_native_fp16: bool,
) -> dict[str, np.ndarray]:
    from audio_separator.separator import Separator

    stems: dict[str, np.ndarray] = {}
    with tempfile.TemporaryDirectory(prefix="drums-sep-") as tmp_dir:
        tmp_path = Path(tmp_dir)
        in_wav = tmp_path / "input_44k.wav"
        out_dir = tmp_path / "out"
        out_dir.mkdir(parents=True, exist_ok=True)
        write_wav_32f(in_wav, mix_scaled, TARGET_SR)

        model_dir = os.environ.get(
            "DRUMS_SEPARATOR_MODEL_DIR",
            str(Path.home() / ".cache" / "drums-extract" / "models"),
        )
        Path(model_dir).mkdir(parents=True, exist_ok=True)

        extra_kwargs: dict[str, Any] = {}
        if model_filename == ROFORMER_MODEL:
            extra_kwargs["mdxc_params"] = {
                "segment_size": 256,
                "override_model_segment_size": False,
                "batch_size": 1,
                "overlap": 2,  # MANDATORY — never overlap=1!
                "pitch_shift": 0,
            }

        with contextlib.redirect_stdout(sys.stderr):
            sep = Separator(
                model_file_dir=model_dir,
                output_dir=str(out_dir),
                output_format="WAV",
                normalization_threshold=1.0,
                sample_rate=TARGET_SR,
                use_native_fp16=use_native_fp16,
                **extra_kwargs,
            )
            sep.load_model(model_filename=model_filename)
            output_files = sep.separate(str(in_wav))

        for f in output_files:
            fp = Path(f)
            if not fp.is_absolute():
                fp = out_dir / fp
            stem_name = _match_stem_name(fp.name)
            if stem_name is None:
                continue
            data, sr_out = sf.read(str(fp), dtype="float32", always_2d=True)
            if sr_out != TARGET_SR:
                data = resample_soxr_hq(data, int(sr_out), TARGET_SR)
            stems[stem_name] = to_stereo(data)

    missing = [s for s in expected_stems if s not in stems]
    if missing:
        raise RuntimeError(f"Expected stems {expected_stems} from {model_filename}, missing: {missing}")
    return stems


def separate_stems(
    source_path: Path,
    bundle_dir: Path,
    *,
    tier: str = "preview",
    source_hash: str | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    """Separate stems after mandatory soxr_hq 44.1 kHz resampling and archive FLAC 24-bit L8."""
    t_total0 = time.perf_counter()
    if tier not in ("quality", "preview"):
        raise ValueError(f"Unsupported stem tier: {tier!r} (expected 'preview' or 'quality')")

    if progress_cb:
        progress_cb(0.05, "Decoding source audio")

    audio, orig_sr = decode_audio(source_path)
    stereo_orig = to_stereo(audio)
    mix_44k = resample_soxr_hq(stereo_orig, orig_sr, TARGET_SR)

    # Record uniform pre-scale if resampled mix exceeds 0.9999 so stems share exact balance.
    input_scale = compute_uniform_gain_scale([mix_44k], ceiling=0.9999)
    mix_scaled = mix_44k * input_scale if input_scale < 1.0 else mix_44k

    if source_hash is None:
        manifest = load_manifest(bundle_dir)
        source_hash = (manifest or {}).get("sourceHash") or hashlib.sha256(
            str(source_path.name).encode("utf-8")
        ).hexdigest()

    separator_id = ""
    t_sep0 = time.perf_counter()

    if tier == "quality":
        separator_id = "bs-roformer-sw"
        if progress_cb:
            progress_cb(0.15, "Running BS-Roformer-SW (High Quality, native fp16, overlap=2)")

        stems = _separate_with_audio_separator(
            mix_scaled,
            model_filename=ROFORMER_MODEL,
            expected_stems=("drums",) + NON_DRUM_STEMS,
            use_native_fp16=True,
        )

        # Direct 5-stem sum (beats mix - drums by +4.23 dB on cymbals).
        n_samples = min(stems[s].shape[0] for s in ("drums",) + NON_DRUM_STEMS)
        no_drums = np.zeros((n_samples, 2), dtype=np.float32)
        for s in NON_DRUM_STEMS:
            no_drums += stems[s][:n_samples]
        drums = stems["drums"][:n_samples]
        bass = stems["bass"][:n_samples]

    else:
        try:
            import demucs_mlx  # type: ignore[import-not-found]
        except ImportError:
            # Non-Apple-Silicon fallback: run PyTorch htdemucs_ft on our soxr_hq 44.1 kHz array.
            separator_id = "htdemucs-pytorch"
            if progress_cb:
                progress_cb(0.15, "Running PyTorch htdemucs_ft (fallback)")
            stems = _separate_with_audio_separator(
                mix_scaled,
                model_filename=PYTORCH_DEMUCS_MODEL,
                expected_stems=("drums",) + DEMUCS_NON_DRUM_STEMS,
                use_native_fp16=False,
            )
            n_samples = min(stems[s].shape[0] for s in ("drums",) + DEMUCS_NON_DRUM_STEMS)
            no_drums = np.zeros((n_samples, 2), dtype=np.float32)
            for s in DEMUCS_NON_DRUM_STEMS:
                no_drums += stems[s][:n_samples]
            drums = stems["drums"][:n_samples]
            bass = stems["bass"][:n_samples]
        else:
            separator_id = "demucs-mlx-htdemucs"
            if progress_cb:
                progress_cb(0.15, "Running demucs-mlx htdemucs (fp32 attention)")
            # Run demucs-mlx directly on our soxr_hq 44.1 kHz array (never mlx_audio_io loader).
            # `separate_tensor` expects shape (channels, samples) already at sep.samplerate (44.1 kHz).
            mix_ch_first = np.ascontiguousarray(mix_scaled.T, dtype=np.float32)
            with contextlib.redirect_stdout(sys.stderr):
                sep = demucs_mlx.Separator(model="htdemucs", attention_precision="fp32")
                _, separated = sep.separate_tensor(mix_ch_first)
            missing = [s for s in ("drums",) + DEMUCS_NON_DRUM_STEMS if s not in separated]
            if missing:
                raise RuntimeError(f"Expected 4 htdemucs stems from demucs-mlx, missing: {missing}")
            drums = np.ascontiguousarray(np.asarray(separated["drums"], dtype=np.float32).T)
            bass = np.ascontiguousarray(np.asarray(separated["bass"], dtype=np.float32).T)
            n_samples = min(
                np.asarray(separated[s]).shape[-1] for s in ("drums",) + DEMUCS_NON_DRUM_STEMS
            )
            no_drums = np.zeros((n_samples, 2), dtype=np.float32)
            for s in DEMUCS_NON_DRUM_STEMS:
                no_drums += np.asarray(separated[s], dtype=np.float32).T[:n_samples]
            drums = drums[:n_samples]
            bass = bass[:n_samples]

    t_sep = time.perf_counter() - t_sep0

    if progress_cb:
        progress_cb(0.82, "Applying clip-safe uniform gain and encoding FLAC 24-bit L8")

    # Apply one shared post-scale across all output stems so relative balance is preserved.
    post_scale = compute_uniform_gain_scale([no_drums, drums, bass], ceiling=0.9999)
    uniform_gain_scale = float(input_scale * post_scale)
    if post_scale < 1.0:
        no_drums = no_drums * post_scale
        drums = drums * post_scale
        bass = bass * post_scale

    content_hash = _hash_stems_key(source_hash, separator_id, "direct_sum")
    stem_dir = bundle_dir / "stems" / content_hash
    stem_dir.mkdir(parents=True, exist_ok=True)

    write_flac_24(stem_dir / "no_drums.flac", no_drums, TARGET_SR)
    write_flac_24(stem_dir / "drums.flac", drums, TARGET_SR)
    write_flac_24(stem_dir / "bass.flac", bass, TARGET_SR)

    peaks = compute_peaks_100hz(no_drums, TARGET_SR)
    write_peaks(stem_dir / "peaks.bin", peaks)

    stem_info = {
        "contentHash": content_hash,
        "separator": separator_id,
        "tier": tier,
        "method": "direct_sum",
        "resampler": "soxr_hq",
        "sampleRate": TARGET_SR,
        "format": "flac-24-l8",
        "uniformGainScale": round(uniform_gain_scale, 6),
        "inputPeak": round(float(np.max(np.abs(mix_44k))), 6),
        "separationSec": round(t_sep, 2),
        "totalSec": round(time.perf_counter() - t_total0, 2),
        "files": {
            "noDrums": f"stems/{content_hash}/no_drums.flac",
            "drums": f"stems/{content_hash}/drums.flac",
            "bass": f"stems/{content_hash}/bass.flac",
            "peaks": f"stems/{content_hash}/peaks.bin",
        },
    }

    manifest = load_manifest(bundle_dir) or {"schemaVersion": 1}
    manifest["stems"] = stem_info
    manifest["activeContentHash"] = content_hash
    save_manifest(bundle_dir, manifest)

    if progress_cb:
        progress_cb(1.0, "Stem separation complete")

    return stem_info
