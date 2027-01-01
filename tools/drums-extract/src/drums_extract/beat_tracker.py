"""Beat This! final0 neural logit extraction (MPS/CPU) with mandatory soxr_hq 22.05 kHz mono."""

from __future__ import annotations

import contextlib
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

from .audio_io import decode_audio, resample_soxr_hq, to_mono

BEAT_THIS_SR = 22050
BEAT_THIS_FPS = 50.0


def extract_logits_beat_this(
    source_path: Path,
    *,
    device: str | None = None,
    checkpoint: str = "final0",
) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
    """Run Beat This! on full_mix decoded via soundfile+ffmpeg and resampled with soxr_hq."""
    import torch
    from beat_this.inference import Audio2Frames

    t0 = time.perf_counter()
    audio, orig_sr = decode_audio(source_path)
    mono = to_mono(audio)
    mono_22k = resample_soxr_hq(mono, orig_sr, BEAT_THIS_SR)
    duration_sec = float(mono_22k.size / BEAT_THIS_SR)
    t_decode = time.perf_counter() - t0

    if device is None:
        device = "mps" if torch.backends.mps.is_available() else "cpu"

    t_inf0 = time.perf_counter()
    with contextlib.redirect_stdout(sys.stderr):
        model = Audio2Frames(checkpoint_path=checkpoint, device=device, float16=False)
        beat_t, db_t = model(mono_22k, BEAT_THIS_SR)
        if device == "mps" and torch.backends.mps.is_available():
            torch.mps.synchronize()
    t_inf = time.perf_counter() - t_inf0

    beat_logits = np.ascontiguousarray(beat_t.detach().cpu().numpy().reshape(-1), dtype=np.float32)
    db_logits = np.ascontiguousarray(db_t.detach().cpu().numpy().reshape(-1), dtype=np.float32)

    meta: dict[str, Any] = {
        "fps": BEAT_THIS_FPS,
        "frameCount": int(beat_logits.size),
        "durationSec": round(duration_sec, 6),
        "origSampleRate": int(orig_sr),
        "modelSampleRate": BEAT_THIS_SR,
        "model": f"beat-this-{checkpoint}",
        "resampler": "soxr_hq",
        "device": device,
        "decodeSec": round(t_decode, 4),
        "inferenceSec": round(t_inf, 4),
    }
    return beat_logits, db_logits, meta


def fuse_logits(
    full_beat_logits: np.ndarray,
    full_db_logits: np.ndarray,
    drums_beat_logits: np.ndarray,
    drums_db_logits: np.ndarray,
    full_weight: float = 0.65,
) -> tuple[np.ndarray, np.ndarray]:
    """Optional post-stem fusion: default 0.65 * full_mix + 0.35 * drums."""
    w = float(np.clip(full_weight, 0.0, 1.0))
    n = min(
        full_beat_logits.size,
        full_db_logits.size,
        drums_beat_logits.size,
        drums_db_logits.size,
    )
    beat = w * full_beat_logits[:n] + (1.0 - w) * drums_beat_logits[:n]
    db = w * full_db_logits[:n] + (1.0 - w) * drums_db_logits[:n]
    return np.ascontiguousarray(beat, dtype=np.float32), np.ascontiguousarray(db, dtype=np.float32)
