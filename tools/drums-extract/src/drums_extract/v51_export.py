"""Roland V51 SD-card 44.1 kHz 16-bit PCM WAV pair export."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import numpy as np

from .audio_io import (
    compute_uniform_gain_scale,
    decode_audio,
    resample_soxr_hq,
    to_stereo,
    write_wav_16,
)
from .bundle import load_latest_beatmap, load_manifest, read_json

EXPORT_SR = 44100


def roland_safe_slug(title: str, max_len: int = 10) -> str:
    """Sanitize title to a Roland V51 SD-safe ASCII basename (max 10 chars)."""
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", title.replace(" ", "_"))
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    if not cleaned:
        cleaned = "TRACK"
    return cleaned[:max_len]


def _synth_click_pulse(sr: int, freq_hz: float, duration_ms: float = 28.0) -> np.ndarray:
    n = max(1, int(round(sr * duration_ms / 1000.0)))
    t = np.arange(n, dtype=np.float32) / float(sr)
    # Short attack + exponential decay sine pulse matching WebAudioClock crisp click.
    attack_n = max(1, int(round(sr * 0.001)))
    env = np.exp(-t * 140.0).astype(np.float32)
    env[:attack_n] *= np.linspace(0.0, 1.0, attack_n, dtype=np.float32)
    return (np.sin(2.0 * np.pi * freq_hz * t) * env).astype(np.float32)


def _is_in_muted_silence(time_sec: float, flagged_regions: list[dict[str, Any]]) -> bool:
    for region in flagged_regions:
        if region.get("kind") in ("intro_silence", "trailing_silence"):
            if float(region.get("startSec", 0.0)) <= time_sec <= float(region.get("endSec", 0.0)):
                return True
    return False


def render_click_track(
    beatmap: dict[str, Any],
    n_samples: int,
    *,
    sr: int = EXPORT_SR,
    accent_downbeat: bool = False,
    mute_in_flagged_silence: bool = True,
) -> np.ndarray:
    """Render 1D float32 click track. Constant-pitch 1000 Hz by default."""
    click = np.zeros(n_samples, dtype=np.float32)
    normal_pulse = _synth_click_pulse(sr, 1000.0)
    accent_pulse = _synth_click_pulse(sr, 1600.0)

    offset_sec = float(beatmap.get("globalOffsetMs", 0.0)) / 1000.0
    flagged = beatmap.get("flaggedRegions") or []

    for beat in beatmap.get("beats") or []:
        t_sec = float(beat["timeSec"]) + offset_sec
        if mute_in_flagged_silence and _is_in_muted_silence(t_sec, flagged):
            continue
        start = int(round(t_sec * sr))
        if start < 0 or start >= n_samples:
            continue
        pulse = accent_pulse if (accent_downbeat and beat.get("isDownbeat")) else normal_pulse
        end = min(n_samples, start + pulse.size)
        click[start:end] += pulse[: end - start]

    return click


def export_v51_wav(
    bundle_dir: Path,
    out_dir: Path,
    *,
    accent_downbeat: bool = False,
    mono_click: bool = False,
) -> list[str]:
    """Export <slug>.wav and <slug>_Click.wav (44.1 kHz 16-bit PCM, uniform gain)."""
    manifest = load_manifest(bundle_dir) or {}
    beatmap = load_latest_beatmap(bundle_dir)
    if beatmap is None:
        raise FileNotFoundError(f"No beatmaps/latest.json found in {bundle_dir}")

    title = str(manifest.get("title") or bundle_dir.name)
    slug = roland_safe_slug(title, max_len=10)

    # Locate drumless stem, or fall back to local source_ref.json.
    backing_path: Path | None = None
    no_drums_rel = ((manifest.get("stems") or {}).get("files") or {}).get("noDrums")
    if no_drums_rel:
        cand = bundle_dir / no_drums_rel
        if cand.exists():
            backing_path = cand
    if backing_path is None:
        src_ref = bundle_dir / "source_ref.json"
        if src_ref.exists():
            ref = read_json(src_ref)
            cand = Path(str(ref.get("localPath", "")))
            if cand.exists():
                backing_path = cand

    if backing_path is not None:
        raw, sr = decode_audio(backing_path)
        backing = resample_soxr_hq(to_stereo(raw), sr, EXPORT_SR)
        n_samples = backing.shape[0]
    else:
        n_samples = max(EXPORT_SR, int(round(float(beatmap.get("durationSec", 1.0)) * EXPORT_SR)))
        backing = np.zeros((n_samples, 2), dtype=np.float32)

    click_style = (beatmap.get("solverKnobs") or {}).get("defaultClickStyle") or {}
    mute_silence = bool(click_style.get("muteInFlaggedSilence", True))

    click_mono = render_click_track(
        beatmap,
        n_samples,
        sr=EXPORT_SR,
        accent_downbeat=accent_downbeat,
        mute_in_flagged_silence=mute_silence,
    )
    click_out = click_mono if mono_click else np.stack([click_mono, click_mono], axis=1)

    gain = compute_uniform_gain_scale([backing, click_out], ceiling=0.999)
    if gain < 1.0:
        backing = backing * gain
        click_out = click_out * gain

    out_dir.mkdir(parents=True, exist_ok=True)
    backing_wav = out_dir / f"{slug}.wav"
    click_wav = out_dir / f"{slug}_Click.wav"
    write_wav_16(backing_wav, backing, EXPORT_SR)
    write_wav_16(click_wav, click_out, EXPORT_SR)
    return [str(backing_wav), str(click_wav)]
