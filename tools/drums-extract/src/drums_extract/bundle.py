"""Content-addressed local bundle storage (Phase A/B compatible layout)."""

from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def derive_track_id(source_hash: str) -> str:
    return f"trk-{source_hash[:16]}"


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def atomic_write_json(path: Path, obj: Any) -> None:
    text = json.dumps(obj, indent=2, ensure_ascii=False) + "\n"
    atomic_write_bytes(path, text.encode("utf-8"))


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_manifest(bundle_dir: Path) -> dict[str, Any] | None:
    p = bundle_dir / "manifest.json"
    if not p.exists():
        return None
    return read_json(p)


def save_manifest(bundle_dir: Path, manifest: dict[str, Any]) -> None:
    """Save HubTrackManifest. Must NEVER contain local filesystem paths."""
    manifest["updatedAt"] = utc_now_iso()
    atomic_write_json(bundle_dir / "manifest.json", manifest)


def save_source_ref(
    bundle_dir: Path,
    source_path: Path,
    source_hash: str,
) -> dict[str, Any]:
    """Save local-only source provenance separately from manifest.json."""
    st = source_path.stat()
    ref = {
        "schemaVersion": 1,
        "localPath": str(source_path.resolve()),
        "fileName": source_path.name,
        "sha256": source_hash,
        "sizeBytes": int(st.st_size),
        "mtimeMs": int(st.st_mtime * 1000),
        "updatedAt": utc_now_iso(),
    }
    atomic_write_json(bundle_dir / "source_ref.json", ref)
    return ref


def write_logits(
    bundle_dir: Path,
    source_hash: str,
    beat_logits: np.ndarray,
    downbeat_logits: np.ndarray,
    meta: dict[str, Any],
) -> str:
    """Save raw 50 fps float16 logits under logits/<sourceHash>/ and return relative logitsRef."""
    logits_dir = bundle_dir / "logits" / source_hash
    logits_dir.mkdir(parents=True, exist_ok=True)
    beat_f16 = np.asarray(beat_logits, dtype="<f2")
    db_f16 = np.asarray(downbeat_logits, dtype="<f2")
    atomic_write_bytes(logits_dir / "beat_logits.f16", beat_f16.tobytes())
    atomic_write_bytes(logits_dir / "downbeat_logits.f16", db_f16.tobytes())
    logits_meta = {
        **meta,
        "fps": float(meta.get("fps", 50.0)),
        "frameCount": int(beat_f16.size),
        "dtype": "float16",
    }
    atomic_write_json(logits_dir / "logits_meta.json", logits_meta)
    return f"logits/{source_hash}"


def read_logits(
    bundle_dir: Path,
    logits_ref: str,
) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
    """Read float16 logits from bundle and return as float32 arrays + metadata."""
    logits_dir = bundle_dir / logits_ref
    meta = read_json(logits_dir / "logits_meta.json")
    beat_bytes = (logits_dir / "beat_logits.f16").read_bytes()
    db_bytes = (logits_dir / "downbeat_logits.f16").read_bytes()
    beat_logits = np.frombuffer(beat_bytes, dtype="<f2").astype(np.float32)
    downbeat_logits = np.frombuffer(db_bytes, dtype="<f2").astype(np.float32)
    return beat_logits, downbeat_logits, meta


def write_peaks(path: Path, peaks: np.ndarray) -> None:
    atomic_write_bytes(path, np.asarray(peaks, dtype=np.int8).tobytes())


def next_beatmap_revision(bundle_dir: Path) -> int:
    bm_dir = bundle_dir / "beatmaps"
    if not bm_dir.exists():
        return 1
    pat = re.compile(r"^rev-(\d+)\.(?:draft|approved)\.v1\.json$")
    max_rev = 0
    for entry in bm_dir.iterdir():
        m = pat.match(entry.name)
        if m:
            max_rev = max(max_rev, int(m.group(1)))
    return max_rev + 1


def save_beatmap(bundle_dir: Path, beatmap: dict[str, Any]) -> Path:
    """Save immutable beatmaps/rev-NNNN.<status>.v1.json and atomically update latest.json."""
    bm_dir = bundle_dir / "beatmaps"
    bm_dir.mkdir(parents=True, exist_ok=True)
    rev = int(beatmap["revision"])
    status = beatmap.get("status", "draft")
    if status not in ("draft", "approved"):
        status = "draft"
    filename = f"rev-{rev:04d}.{status}.v1.json"
    rev_path = bm_dir / filename
    if rev_path.exists():
        raise FileExistsError(f"Immutable beatmap revision already exists: {rev_path}")
    atomic_write_json(rev_path, beatmap)
    atomic_write_json(bm_dir / "latest.json", beatmap)
    return rev_path


def load_latest_beatmap(bundle_dir: Path) -> dict[str, Any] | None:
    latest = bundle_dir / "beatmaps" / "latest.json"
    if latest.exists():
        return read_json(latest)
    return None
