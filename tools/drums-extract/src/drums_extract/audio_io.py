"""Audio decoding, mandatory soxr_hq resampling, clip-safe scaling, FLAC/WAV I/O, and peaks."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
import soxr


def sha256_file(path: Path) -> str:
    """Compute SHA-256 hex digest of a file without loading it fully into memory."""
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def probe_source_metadata(path: Path) -> dict[str, Any]:
    """Read basic audio metadata and tags using ffprobe, with graceful fallbacks."""
    meta: dict[str, Any] = {
        "title": path.stem,
        "artist": None,
        "album": None,
        "durationSec": None,
        "sampleRate": None,
        "channels": None,
    }
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-print_format",
                "json",
                "-show_format",
                "-show_streams",
                "-select_streams",
                "a:0",
                str(path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        data = json.loads(proc.stdout)
        streams = data.get("streams") or []
        if streams:
            s0 = streams[0]
            if s0.get("sample_rate") is not None:
                meta["sampleRate"] = int(s0["sample_rate"])
            if s0.get("channels") is not None:
                meta["channels"] = int(s0["channels"])
            if s0.get("duration") is not None:
                meta["durationSec"] = float(s0["duration"])
        fmt = data.get("format") or {}
        if meta["durationSec"] is None and fmt.get("duration") is not None:
            meta["durationSec"] = float(fmt["duration"])
        tags = {str(k).lower(): str(v) for k, v in (fmt.get("tags") or {}).items()}
        if tags.get("title"):
            meta["title"] = tags["title"].strip()
        if tags.get("artist"):
            meta["artist"] = tags["artist"].strip()
        if tags.get("album"):
            meta["album"] = tags["album"].strip()
    except (subprocess.SubprocessError, json.JSONDecodeError, FileNotFoundError, ValueError):
        pass
    return meta


def decode_audio(path: Path) -> tuple[np.ndarray, int]:
    """Decode audio file to float32 2D array (samples, channels) via soundfile with ffmpeg fallback."""
    try:
        audio, sr = sf.read(str(path), dtype="float32", always_2d=True)
        return np.ascontiguousarray(audio, dtype=np.float32), int(sr)
    except (sf.LibsndfileError, RuntimeError, OSError):
        pass

    meta = probe_source_metadata(path)
    sr = meta.get("sampleRate")
    channels = meta.get("channels")
    if not sr or not channels:
        raise RuntimeError(f"Failed to probe audio stream parameters for {path}")

    proc = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-vn",
            "-sn",
            "-dn",
            "-f",
            "f32le",
            "-acodec",
            "pcm_f32le",
            "-ac",
            str(channels),
            "-ar",
            str(sr),
            "pipe:1",
        ],
        check=True,
        capture_output=True,
    )
    if not proc.stdout:
        raise RuntimeError(f"ffmpeg produced empty PCM output for {path}")
    pcm = np.frombuffer(proc.stdout, dtype="<f4")
    if pcm.size % channels != 0:
        pcm = pcm[: (pcm.size // channels) * channels]
    audio = pcm.reshape(-1, int(channels))
    return np.ascontiguousarray(audio, dtype=np.float32), int(sr)


def to_mono(audio: np.ndarray) -> np.ndarray:
    """Convert (samples, channels) or (samples,) array to 1D float32 mono."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        return np.ascontiguousarray(arr, dtype=np.float32)
    if arr.shape[1] == 1:
        return np.ascontiguousarray(arr[:, 0], dtype=np.float32)
    return np.ascontiguousarray(np.mean(arr, axis=1, dtype=np.float32), dtype=np.float32)


def to_stereo(audio: np.ndarray) -> np.ndarray:
    """Convert (samples,) or (samples, channels) array to 2D float32 stereo (samples, 2)."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        return np.ascontiguousarray(np.stack([arr, arr], axis=1), dtype=np.float32)
    if arr.shape[1] == 1:
        return np.ascontiguousarray(np.repeat(arr, 2, axis=1), dtype=np.float32)
    if arr.shape[1] == 2:
        return np.ascontiguousarray(arr, dtype=np.float32)
    # Downmix >2 channels deterministically to stereo by averaging pairs / folding excess.
    left = np.mean(arr[:, 0::2], axis=1, dtype=np.float32)
    right = np.mean(arr[:, 1::2], axis=1, dtype=np.float32)
    return np.ascontiguousarray(np.stack([left, right], axis=1), dtype=np.float32)


def resample_soxr_hq(audio: np.ndarray, orig_sr: int, target_sr: int) -> np.ndarray:
    """Resample audio using mandatory soxr_hq quality to float32."""
    arr = np.asarray(audio, dtype=np.float32)
    if orig_sr == target_sr:
        return np.ascontiguousarray(arr, dtype=np.float32)
    out = soxr.resample(arr, orig_sr, target_sr, quality="HQ")
    return np.ascontiguousarray(out, dtype=np.float32)


def compute_uniform_gain_scale(
    arrays: Sequence[np.ndarray],
    ceiling: float = 0.9999,
) -> float:
    """Return a single shared scalar <= 1.0 so no array exceeds ceiling."""
    max_peak = 0.0
    for arr in arrays:
        if arr.size == 0:
            continue
        peak = float(np.max(np.abs(arr)))
        if peak > max_peak:
            max_peak = peak
    if max_peak <= ceiling or max_peak == 0.0:
        return 1.0
    return float(ceiling / max_peak)


def _atomic_write_via_temp(path: Path, write_fn: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=path.suffix, dir=str(path.parent))
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        write_fn(tmp_path)
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def write_flac_24(path: Path, audio: np.ndarray, sr: int = 44100) -> None:
    """Write 24-bit FLAC level 8 atomically, using soundfile with ffmpeg fallback."""
    arr = np.ascontiguousarray(np.clip(audio, -1.0, 1.0), dtype=np.float32)

    def _write(tmp: Path) -> None:
        try:
            sf.write(
                str(tmp),
                arr,
                sr,
                format="FLAC",
                subtype="PCM_24",
                compression_level=1.0,
            )
            return
        except (TypeError, sf.LibsndfileError, RuntimeError):
            pass

        channels = 1 if arr.ndim == 1 else int(arr.shape[1])
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-f",
                "f32le",
                "-acodec",
                "pcm_f32le",
                "-ar",
                str(sr),
                "-ac",
                str(channels),
                "-i",
                "pipe:0",
                "-c:a",
                "flac",
                "-compression_level",
                "8",
                "-sample_fmt",
                "s32",
                "-bits_per_raw_sample",
                "24",
                str(tmp),
            ],
            input=arr.astype("<f4", copy=False).tobytes(),
            check=True,
            capture_output=True,
        )

    _atomic_write_via_temp(path, _write)


def write_wav_16(path: Path, audio: np.ndarray, sr: int = 44100) -> None:
    """Write 16-bit PCM WAV atomically."""
    arr = np.ascontiguousarray(np.clip(audio, -1.0, 1.0), dtype=np.float32)

    def _write(tmp: Path) -> None:
        sf.write(str(tmp), arr, sr, format="WAV", subtype="PCM_16")

    _atomic_write_via_temp(path, _write)


def write_wav_32f(path: Path, audio: np.ndarray, sr: int = 44100) -> None:
    """Write 32-bit float WAV atomically (for lossless intermediate model input)."""
    arr = np.ascontiguousarray(audio, dtype=np.float32)

    def _write(tmp: Path) -> None:
        sf.write(str(tmp), arr, sr, format="WAV", subtype="FLOAT")

    _atomic_write_via_temp(path, _write)


def compute_peaks_100hz(audio: np.ndarray, sr: int, peaks_hz: float = 100.0) -> np.ndarray:
    """Compute interleaved Int8 (min, max) waveform peaks at 100 Hz."""
    mono = to_mono(audio)
    if mono.size == 0 or sr <= 0:
        return np.zeros((0,), dtype=np.int8)

    hop = sr / peaks_hz
    n_buckets = max(1, int(np.ceil(mono.size / hop)))
    peaks = np.empty(n_buckets * 2, dtype=np.int8)

    for i in range(n_buckets):
        start = int(np.floor(i * hop))
        end = int(np.floor((i + 1) * hop))
        if start >= mono.size:
            peaks[2 * i] = 0
            peaks[2 * i + 1] = 0
            continue
        seg = mono[start : min(end, mono.size)]
        if seg.size == 0:
            peaks[2 * i] = 0
            peaks[2 * i + 1] = 0
        else:
            lo = int(np.clip(np.round(float(np.min(seg)) * 127.0), -127, 127))
            hi = int(np.clip(np.round(float(np.max(seg)) * 127.0), -127, 127))
            peaks[2 * i] = lo
            peaks[2 * i + 1] = hi
    return peaks
