from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from drums_extract.bundle import (
    load_manifest,
    save_beatmap,
    save_manifest,
    save_source_ref,
    write_logits,
)
from drums_extract.cli import build_parser, main
from drums_extract.drift_guard import DEFAULT_FPS, solve_drift_guard


def test_source_ref_separated_from_manifest(tmp_path: Path) -> None:
    src = tmp_path / "song.flac"
    src.write_bytes(b"fake-audio")
    bundle = tmp_path / "bundle"
    save_source_ref(bundle, src, "abc123")
    save_manifest(bundle, {"schemaVersion": 1, "trackId": "trk-abc123", "title": "Song"})

    manifest_text = (bundle / "manifest.json").read_text(encoding="utf-8")
    assert str(src) not in manifest_text
    assert "localPath" not in manifest_text

    ref = json.loads((bundle / "source_ref.json").read_text(encoding="utf-8"))
    assert ref["localPath"] == str(src.resolve())
    assert ref["sha256"] == "abc123"


def test_cli_resolve_and_export_jsonl_stdout(tmp_path: Path, capsys) -> None:
    bundle = tmp_path / "bundle"
    dur = 20.0
    n = int(round(dur * DEFAULT_FPS))
    t_arr = np.arange(n, dtype=np.float32) / float(DEFAULT_FPS)
    beat_l = np.full(n, -6.0, dtype=np.float32)
    db_l = np.full(n, -6.0, dtype=np.float32)
    for i in range(36):
        bt = 1.0 + i * 0.5
        mask = np.abs(t_arr - bt) <= 0.1
        g = np.exp(-0.5 * ((t_arr[mask] - bt) / 0.03) ** 2).astype(np.float32)
        beat_l[mask] = np.maximum(beat_l[mask], -6.0 + 12.0 * g)
        if i % 4 == 0:
            db_l[mask] = np.maximum(db_l[mask], -6.0 + 11.0 * g)

    logits_ref = write_logits(bundle, "deadbeef", beat_l, db_l, {"fps": DEFAULT_FPS, "model": "synthetic"})
    bm = solve_drift_guard(
        beat_l,
        db_l,
        track_id="trk-deadbeef",
        revision=1,
        extraction_config={"logitsRef": logits_ref},
    )
    save_beatmap(bundle, bm)
    save_manifest(bundle, {"schemaVersion": 1, "trackId": "trk-deadbeef", "title": "Synth", "logitsRef": logits_ref})

    req_path = tmp_path / "req.json"
    out_path = tmp_path / "resolved.json"
    req_path.write_text(json.dumps({"anchors": [{"timeSec": 5.0}, {"timeSec": 5.5}]}), encoding="utf-8")

    rc = main(["resolve", "--bundle", str(bundle), "--request", str(req_path), "--out", str(out_path)])
    assert rc == 0
    lines = [json.loads(ln) for ln in capsys.readouterr().out.strip().splitlines()]
    assert lines[-1]["type"] == "complete"
    assert lines[-1]["stage"] == "resolve"
    assert lines[-1]["fastPath"] is True
    assert out_path.exists()

    exp_dir = tmp_path / "v51"
    rc2 = main(["export-v51-wav", "--bundle", str(bundle), "--out-dir", str(exp_dir)])
    assert rc2 == 0
    lines2 = [json.loads(ln) for ln in capsys.readouterr().out.strip().splitlines()]
    assert lines2[-1]["type"] == "complete"
    assert lines2[-1]["accentDownbeat"] is False
    assert len(lines2[-1]["files"]) == 2
    assert load_manifest(bundle) is not None


def test_cli_separate_stems_defaults_to_preview_tier() -> None:
    parser = build_parser()
    args = parser.parse_args(["separate-stems", "in.flac", "--out-dir", "out"])
    assert args.tier == "preview"
    args_q = parser.parse_args(["separate-stems", "in.flac", "--out-dir", "out", "--tier", "quality"])
    assert args_q.tier == "quality"
