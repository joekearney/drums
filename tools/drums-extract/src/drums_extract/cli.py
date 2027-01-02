"""drums-extract CLI with structured JSONL progress on stdout."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from .audio_io import compute_peaks_100hz, decode_audio, probe_source_metadata, sha256_file
from .beat_tracker import extract_logits_beat_this
from .bundle import (
    atomic_write_json,
    derive_track_id,
    load_latest_beatmap,
    load_manifest,
    next_beatmap_revision,
    read_json,
    read_logits,
    save_beatmap,
    save_manifest,
    save_source_ref,
    utc_now_iso,
    write_logits,
    write_peaks,
)
from .drift_guard import DEFAULT_STIFFNESS, resolve_with_anchors, solve_drift_guard
from .stems import separate_stems
from .v51_export import export_v51_wav


def _emit(event: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _parse_meter(value: str) -> str | int:
    if value == "auto":
        return "auto"
    m = int(value)
    if m not in (2, 3, 4, 5, 6, 7, 12):
        raise ValueError(f"Unsupported meter {m}; expected auto or one of 2,3,4,5,6,7,12")
    return m


def _cmd_extract_beatmap(args: argparse.Namespace) -> int:
    source = Path(args.source).resolve()
    bundle_dir = Path(args.out_dir).resolve()
    if not source.exists():
        _emit({"type": "error", "stage": "extract-beatmap", "message": f"Source not found: {source}"})
        return 1

    _emit({"type": "progress", "stage": "extract-beatmap", "progress01": 0.05, "message": "Probing source"})
    source_hash = sha256_file(source)
    track_id = args.track_id or derive_track_id(source_hash)
    meta = probe_source_metadata(source)

    _emit({"type": "progress", "stage": "extract-beatmap", "progress01": 0.20, "message": "Running Beat This! final0"})
    beat_logits, db_logits, logits_meta = extract_logits_beat_this(source)

    logits_ref = write_logits(bundle_dir, source_hash, beat_logits, db_logits, logits_meta)

    _emit({"type": "progress", "stage": "extract-beatmap", "progress01": 0.65, "message": "Computing 100 Hz waveform peaks"})
    raw_audio, orig_sr = decode_audio(source)
    peaks = compute_peaks_100hz(raw_audio, orig_sr)
    write_peaks(bundle_dir / "peaks.bin", peaks)

    _emit({"type": "progress", "stage": "extract-beatmap", "progress01": 0.80, "message": "Running Drift-Guard solver"})
    rev = next_beatmap_revision(bundle_dir)
    beatmap = solve_drift_guard(
        beat_logits,
        db_logits,
        fps=float(logits_meta["fps"]),
        track_id=track_id,
        revision=rev,
        status="draft",
        bpm_hint=args.bpm_hint,
        octave_mode=args.octave,
        mode_override=args.mode,
        meter_override=_parse_meter(args.meter),
        stiffness=args.stiffness,
        extraction_config={
            "tracker": "beat-this-final0",
            "solver": "drift-guard-v1",
            "inputSource": "full_mix",
            "resampler": "soxr_hq",
            "logitsRef": logits_ref,
        },
    )
    rev_path = save_beatmap(bundle_dir, beatmap)

    # Keep source_ref.json strictly separate from manifest.json (no local paths in manifest.json).
    save_source_ref(bundle_dir, source, source_hash)
    manifest = load_manifest(bundle_dir) or {
        "schemaVersion": 1,
        "createdAt": utc_now_iso(),
    }
    manifest.update(
        {
            "trackId": track_id,
            "title": meta.get("title") or source.stem,
            "artist": meta.get("artist"),
            "album": meta.get("album"),
            "durationSec": round(float(logits_meta["durationSec"]), 6),
            "origSampleRate": meta.get("sampleRate") or orig_sr,
            "channels": meta.get("channels") or (1 if raw_audio.ndim == 1 else int(raw_audio.shape[1])),
            "sourceHash": source_hash,
            "logitsRef": logits_ref,
            "peaksPath": "peaks.bin",
            "activeBeatMapRevision": rev,
            "activeBeatMapStatus": "draft",
        }
    )
    save_manifest(bundle_dir, manifest)

    _emit(
        {
            "type": "complete",
            "stage": "extract-beatmap",
            "trackId": track_id,
            "bundleDir": str(bundle_dir),
            "beatMapPath": str(rev_path),
            "logitsRef": logits_ref,
            "medianBpm": beatmap["gridInfo"]["medianBpm"],
            "autoMode": beatmap["gridInfo"]["autoMode"],
            "snappedBpm": beatmap["gridInfo"]["snappedBpm"],
            "snappedToInteger": beatmap["gridInfo"]["snappedToInteger"],
            "meter": beatmap["downbeatInfo"]["meter"],
            "phaseMargin": beatmap["downbeatInfo"]["phaseMargin"],
            "flagCount": len(beatmap["flaggedRegions"]),
            "beatCount": len(beatmap["beats"]),
            "solveTimeMs": beatmap["solveTimeMs"],
            "inferenceSec": logits_meta["inferenceSec"],
        }
    )
    return 0


def _cmd_separate_stems(args: argparse.Namespace) -> int:
    source = Path(args.source).resolve()
    bundle_dir = Path(args.out_dir).resolve()
    if not source.exists():
        _emit({"type": "error", "stage": "separate-stems", "message": f"Source not found: {source}"})
        return 1

    source_hash = sha256_file(source)
    save_source_ref(bundle_dir, source, source_hash)

    def _on_progress(p01: float, msg: str) -> None:
        _emit({"type": "progress", "stage": "separate-stems", "progress01": round(p01, 3), "message": msg})

    info = separate_stems(
        source,
        bundle_dir,
        tier=args.tier,
        source_hash=source_hash,
        progress_cb=_on_progress,
    )
    _emit({"type": "complete", "stage": "separate-stems", "bundleDir": str(bundle_dir), **info})
    return 0


def _cmd_resolve(args: argparse.Namespace) -> int:
    bundle_dir = Path(args.bundle).resolve()
    req_path = Path(args.request).resolve()
    out_path = Path(args.out).resolve()

    req = read_json(req_path)
    existing = load_latest_beatmap(bundle_dir)
    if existing is None:
        _emit({"type": "error", "stage": "resolve", "message": f"No latest.json in {bundle_dir}"})
        return 1

    manifest = load_manifest(bundle_dir) or {}
    logits_ref = (
        req.get("logitsRef")
        or (existing.get("extractionConfig") or {}).get("logitsRef")
        or manifest.get("logitsRef")
    )
    if not logits_ref:
        _emit({"type": "error", "stage": "resolve", "message": "Bundle has no cached logitsRef"})
        return 1

    beat_logits, db_logits, logits_meta = read_logits(bundle_dir, logits_ref)
    fps = float(logits_meta.get("fps", 50.0))

    old_knobs = existing.get("solverKnobs") or {}
    old_splits = existing.get("sectionSplits") or []
    new_splits = req.get("sectionSplits", old_splits)

    global_changed = any(
        [
            "bpmHint" in req and req["bpmHint"] != old_knobs.get("bpmHint"),
            "octaveMode" in req and req["octaveMode"] != old_knobs.get("octaveMode"),
            "sectionSplits" in req and new_splits != old_splits,
            "modeOverride" in req
            and req["modeOverride"] != old_knobs.get("modeOverride")
            and req["modeOverride"] == "constant-grid",
        ]
    )

    anchors = req.get("anchors", existing.get("anchors") or [])
    if not global_changed:
        resolved = resolve_with_anchors(
            existing,
            beat_logits,
            db_logits,
            anchors,
            fps=fps,
            stiffness=req.get("stiffness"),
            meter_override=req.get("meterOverride"),
            downbeat_phase_offset=req.get("downbeatPhaseOffset"),
            mode_override=req.get("modeOverride"),
        )
    else:
        resolved = solve_drift_guard(
            beat_logits,
            db_logits,
            fps=fps,
            track_id=str(existing.get("trackId", "trk-local")),
            beatmap_id=existing.get("id"),
            revision=int(existing.get("revision", 1)),
            base_revision=existing.get("baseRevision"),
            status=str(existing.get("status", "draft")),
            bpm_hint=req.get("bpmHint", old_knobs.get("bpmHint")),
            octave_mode=str(req.get("octaveMode", old_knobs.get("octaveMode", "auto"))),
            mode_override=str(req.get("modeOverride", old_knobs.get("modeOverride", "auto"))),
            meter_override=req.get("meterOverride", old_knobs.get("meterOverride", "auto")),
            downbeat_phase_offset=int(
                req.get("downbeatPhaseOffset", old_knobs.get("downbeatPhaseOffset", 0))
            ),
            stiffness=float(req.get("stiffness", old_knobs.get("stiffness", DEFAULT_STIFFNESS))),
            global_offset_ms=float(req.get("globalOffsetMs", existing.get("globalOffsetMs", 0.0))),
            section_splits=new_splits,
            anchors=anchors,
            default_click_style=old_knobs.get("defaultClickStyle"),
            extraction_config=existing.get("extractionConfig"),
        )

    if "globalOffsetMs" in req:
        resolved["globalOffsetMs"] = float(req["globalOffsetMs"])

    atomic_write_json(out_path, resolved)
    _emit(
        {
            "type": "complete",
            "stage": "resolve",
            "outPath": str(out_path),
            "solveTimeMs": resolved.get("solveTimeMs", 0.0),
            "beatCount": len(resolved.get("beats") or []),
            "flagCount": len(resolved.get("flaggedRegions") or []),
            "fastPath": not global_changed,
        }
    )
    return 0


def _cmd_export_v51_wav(args: argparse.Namespace) -> int:
    bundle_dir = Path(args.bundle).resolve()
    out_dir = Path(args.out_dir).resolve()
    files = export_v51_wav(
        bundle_dir,
        out_dir,
        accent_downbeat=bool(args.accent_downbeat),
        mono_click=bool(args.mono_click),
    )
    _emit(
        {
            "type": "complete",
            "stage": "export-v51-wav",
            "files": files,
            "accentDownbeat": bool(args.accent_downbeat),
            "monoClick": bool(args.mono_click),
        }
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="drums-extract")
    sub = parser.add_subparsers(dest="command", required=True)

    p_bm = sub.add_parser("extract-beatmap", help="Extract Beat This! f16 logits and draft BeatMapV1.")
    p_bm.add_argument("source", help="Input audio file (.flac, .m4a, .wav, .mp3, etc.)")
    p_bm.add_argument("--out-dir", required=True, help="Bundle directory")
    p_bm.add_argument("--track-id", default=None, help="Explicit track ID override")
    p_bm.add_argument("--bpm-hint", type=float, default=None, help="Optional BPM prior (±14%)")
    p_bm.add_argument("--octave", choices=("auto", "half", "double"), default="auto")
    p_bm.add_argument("--meter", default="auto", help="auto or one of 2,3,4,5,6,7,12")
    p_bm.add_argument("--mode", choices=("auto", "constant-grid", "adaptive-tempo"), default="auto")
    p_bm.add_argument("--stiffness", type=float, default=DEFAULT_STIFFNESS)
    p_bm.set_defaults(func=_cmd_extract_beatmap)

    p_sep = sub.add_parser("separate-stems", help="Separate drumless stems to FLAC 24-bit L8.")
    p_sep.add_argument("source", help="Input audio file")
    p_sep.add_argument("--out-dir", required=True, help="Bundle directory")
    p_sep.add_argument(
        "--tier",
        choices=("preview", "quality"),
        default="preview",
        help=(
            "preview (default): fast demucs-mlx htdemucs fp32 on Apple Silicon "
            "(falls back to PyTorch htdemucs on non-Mac hosts); "
            "quality: slower BS-Roformer-SW native fp16"
        ),
    )
    p_sep.set_defaults(func=_cmd_separate_stems)

    p_res = sub.add_parser("resolve", help="Pure CPU re-solve using cached f16 logits.")
    p_res.add_argument("--bundle", required=True, help="Bundle directory")
    p_res.add_argument("--request", required=True, help="JSON request file")
    p_res.add_argument("--out", required=True, help="Output BeatMapV1 JSON path")
    p_res.set_defaults(func=_cmd_resolve)

    p_exp = sub.add_parser("export-v51-wav", help="Export 44.1 kHz 16-bit PCM WAV pair for Roland V51 SD.")
    p_exp.add_argument("--bundle", required=True, help="Bundle directory")
    p_exp.add_argument("--out-dir", required=True, help="Output directory")
    p_exp.add_argument("--accent-downbeat", action="store_true", help="Opt-in 1600 Hz Beat 1 accent")
    p_exp.add_argument("--mono-click", action="store_true", help="Write mono click WAV instead of dual-mono")
    p_exp.set_defaults(func=_cmd_export_v51_wav)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except Exception as exc:
        _emit({"type": "error", "stage": getattr(args, "command", "unknown"), "message": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
