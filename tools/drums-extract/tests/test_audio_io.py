from __future__ import annotations

import subprocess
from pathlib import Path

import numpy as np
import soundfile as sf

from drums_extract.audio_io import (
    compute_peaks_100hz,
    compute_uniform_gain_scale,
    decode_audio,
    resample_soxr_hq,
    to_mono,
    to_stereo,
    write_flac_24,
    write_wav_16,
)


def _sine_stereo(sr: int, duration_sec: float, freq_hz: float = 440.0, amp: float = 0.5) -> np.ndarray:
    t = np.arange(int(round(sr * duration_sec)), dtype=np.float32) / float(sr)
    sig = amp * np.sin(2.0 * np.pi * freq_hz * t).astype(np.float32)
    return np.stack([sig, sig * 0.8], axis=1)


def test_soxr_hq_resampling_96k_to_44k_and_48k_to_22k() -> None:
    sig_96 = _sine_stereo(96000, 0.5, freq_hz=1000.0)
    out_44 = resample_soxr_hq(sig_96, 96000, 44100)
    assert out_44.dtype == np.float32
    assert out_44.shape == (22050, 2)
    assert np.max(np.abs(out_44)) > 0.45

    sig_48 = to_mono(_sine_stereo(48000, 0.5, freq_hz=500.0))
    out_22 = resample_soxr_hq(sig_48, 48000, 22050)
    assert out_22.dtype == np.float32
    assert abs(out_22.shape[0] - 11025) <= 2


def test_ffmpeg_decode_fallback_on_m4a(tmp_path: Path) -> None:
    wav_path = tmp_path / "src.wav"
    m4a_path = tmp_path / "src.m4a"
    sig = _sine_stereo(44100, 0.4, freq_hz=880.0, amp=0.4)
    write_wav_16(wav_path, sig, 44100)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(wav_path), "-c:a", "aac", "-b:a", "128k", str(m4a_path)],
        check=True,
    )

    decoded, sr = decode_audio(m4a_path)
    assert sr == 44100
    assert decoded.ndim == 2 and decoded.shape[1] == 2
    assert decoded.dtype == np.float32
    assert decoded.shape[0] >= 17000
    assert float(np.max(np.abs(decoded))) > 0.25


def test_flac_24_archive_roundtrip(tmp_path: Path) -> None:
    flac_path = tmp_path / "stem.flac"
    sig = _sine_stereo(44100, 0.25, freq_hz=1200.0, amp=0.6)
    write_flac_24(flac_path, sig, 44100)

    info = sf.info(str(flac_path))
    assert info.format == "FLAC"
    assert info.subtype == "PCM_24"
    assert info.samplerate == 44100
    assert info.channels == 2

    read_back, sr = decode_audio(flac_path)
    assert sr == 44100
    assert np.allclose(read_back, sig, atol=1e-4)


def test_compute_peaks_100hz_interleaved_int8() -> None:
    sig = _sine_stereo(44100, 1.0, freq_hz=100.0, amp=1.0)
    peaks = compute_peaks_100hz(sig, 44100)
    assert peaks.dtype == np.int8
    assert peaks.size == 200  # 100 Hz * 1.0 s * (min, max)
    assert np.min(peaks[0::2]) < -90
    assert np.max(peaks[1::2]) > 90


def test_uniform_gain_scale_preserves_stem_ratios() -> None:
    hot_a = np.array([1.25, -0.5], dtype=np.float32)
    hot_b = np.array([0.625, 0.25], dtype=np.float32)
    scale = compute_uniform_gain_scale([hot_a, hot_b], ceiling=0.9999)
    assert abs(scale - (0.9999 / 1.25)) < 1e-6

    scaled_a = hot_a * scale
    scaled_b = hot_b * scale
    assert float(np.max(np.abs(scaled_a))) <= 0.99991
    assert np.isclose(scaled_a[0] / scaled_b[0], hot_a[0] / hot_b[0])

    quiet = np.array([0.5, -0.4], dtype=np.float32)
    assert compute_uniform_gain_scale([quiet], ceiling=0.9999) == 1.0


def test_to_stereo_handles_mono_and_multichannel() -> None:
    m = np.array([0.1, 0.2, 0.3], dtype=np.float32)
    st = to_stereo(m)
    assert st.shape == (3, 2)
    assert np.allclose(st[:, 0], m)
    assert np.allclose(st[:, 1], m)

    mc = np.ones((4, 4), dtype=np.float32) * 0.5
    st2 = to_stereo(mc)
    assert st2.shape == (4, 2)
