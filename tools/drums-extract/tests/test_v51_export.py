from __future__ import annotations

from pathlib import Path

import numpy as np
import soundfile as sf

from drums_extract.bundle import save_beatmap, save_manifest
from drums_extract.v51_export import export_v51_wav, render_click_track, roland_safe_slug


def _dominant_freq_hz(seg: np.ndarray, sr: int = 44100) -> float:
    windowed = seg * np.hanning(seg.size)
    spec = np.abs(np.fft.rfft(windowed, n=16384))
    freqs = np.fft.rfftfreq(16384, d=1.0 / sr)
    return float(freqs[int(np.argmax(spec))])


def test_roland_safe_slug_max_10_chars() -> None:
    assert len(roland_safe_slug("Joshua Milo - LIVE 2022 - 03 QUEEN BEE (Live)")) <= 10
    assert roland_safe_slug("Love Story (Taylor’s version)") == "Love_Story"
    assert roland_safe_slug("!!!") == "TRACK"


def test_default_flat_1000hz_vs_opt_in_accent() -> None:
    bm = {
        "durationSec": 3.0,
        "globalOffsetMs": 0.0,
        "flaggedRegions": [],
        "beats": [
            {"timeSec": 0.5, "isDownbeat": True},
            {"timeSec": 1.0, "isDownbeat": False},
            {"timeSec": 1.5, "isDownbeat": False},
            {"timeSec": 2.0, "isDownbeat": False},
        ],
    }
    sr = 44100
    n = 3 * sr

    flat = render_click_track(bm, n, sr=sr, accent_downbeat=False)
    f_b1 = _dominant_freq_hz(flat[int(0.5 * sr) : int(0.5 * sr) + 1200], sr)
    f_b2 = _dominant_freq_hz(flat[int(1.0 * sr) : int(1.0 * sr) + 1200], sr)
    assert abs(f_b1 - 1000.0) < 20.0
    assert abs(f_b2 - 1000.0) < 20.0

    acc = render_click_track(bm, n, sr=sr, accent_downbeat=True)
    f_a1 = _dominant_freq_hz(acc[int(0.5 * sr) : int(0.5 * sr) + 1200], sr)
    f_a2 = _dominant_freq_hz(acc[int(1.0 * sr) : int(1.0 * sr) + 1200], sr)
    assert abs(f_a1 - 1600.0) < 20.0
    assert abs(f_a2 - 1000.0) < 20.0


def test_mute_in_flagged_silence() -> None:
    bm = {
        "durationSec": 4.0,
        "globalOffsetMs": 0.0,
        "flaggedRegions": [{"kind": "trailing_silence", "startSec": 2.5, "endSec": 4.0}],
        "beats": [
            {"timeSec": 1.0, "isDownbeat": True},
            {"timeSec": 3.0, "isDownbeat": False},
        ],
    }
    sr = 44100
    clk = render_click_track(bm, 4 * sr, sr=sr, mute_in_flagged_silence=True)
    assert float(np.max(np.abs(clk[sr : sr + 1000]))) > 0.5
    assert float(np.max(np.abs(clk[3 * sr : 3 * sr + 1000]))) == 0.0


def test_export_v51_wav_mono_and_dual_mono(tmp_path: Path) -> None:
    bundle = tmp_path / "bundle"
    save_manifest(bundle, {"schemaVersion": 1, "trackId": "trk-1", "title": "My Very Long Song Title"})
    save_beatmap(
        bundle,
        {
            "schemaVersion": 1,
            "id": "trk-1-rev-0001",
            "trackId": "trk-1",
            "revision": 1,
            "status": "draft",
            "durationSec": 2.0,
            "globalOffsetMs": 0.0,
            "solverKnobs": {"defaultClickStyle": {"accentDownbeat": False, "muteInFlaggedSilence": True}},
            "flaggedRegions": [],
            "beats": [{"timeSec": 0.5, "isDownbeat": True}],
        },
    )

    out_stereo = tmp_path / "out_stereo"
    files_st = export_v51_wav(bundle, out_stereo, mono_click=False)
    assert len(files_st) == 2
    assert Path(files_st[1]).name.endswith("_Click.wav")
    assert len(Path(files_st[0]).stem) <= 10
    assert sf.info(files_st[0]).subtype == "PCM_16"
    assert sf.info(files_st[1]).channels == 2

    out_mono = tmp_path / "out_mono"
    files_mo = export_v51_wav(bundle, out_mono, mono_click=True)
    assert sf.info(files_mo[1]).channels == 1
